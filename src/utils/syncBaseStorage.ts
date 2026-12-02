/**
 * Armazenamento local em IndexedDB da última BASE sincronizada (3-way sync foundation).
 * Isolado estritamente por Firebase UID e deviceId persistente.
 * Não altera o schema do backup v2.3 e nunca armazena tokens OAuth ou credenciais.
 */

import { BACKUP_SCHEMA_VERSION, EXCLUDED_STORAGE_KEYS } from './backupRegistry';
import type { CompleteBackupPayload } from './backupMigration';
import { validateBackupPayloadStructure, verifyChecksumIntegrity } from './backupValidator';

export const SYNC_BASE_DB_NAME = 'petro_pareto_sync_v1';
export const SYNC_BASE_DB_VERSION = 1;
export const SYNC_BASE_SNAPSHOTS_STORE = 'sync_base_snapshots';
export const SYNC_METADATA_STORE = 'sync_metadata';
export const SYNC_DEVICE_ID_STORAGE_KEY = 'google_drive_sync_device_id_v1';

export type SyncBaseSource = 'drive_sync' | 'initial_bootstrap';

export interface SyncBaseSnapshotRecord {
  key: string;
  firebaseUid: string;
  deviceId: string;
  schemaVersion: string;
  payload: CompleteBackupPayload;
  payloadSha256: string;
  driveFileId: string | null;
  driveRevisionId: string | null;
  driveVersion: string | null;
  driveModifiedTime: string | null;
  syncedAt: string;
  source: SyncBaseSource;
}

export type SaveSyncBaseSnapshotInput = Omit<SyncBaseSnapshotRecord, 'key' | 'syncedAt'>;
export type SyncBaseSnapshotMetadata = Omit<SyncBaseSnapshotRecord, 'payload'>;

export type SyncBaseStorageErrorCode =
  | 'idb_unavailable'
  | 'quota_exceeded'
  | 'corrupted_base'
  | 'invalid_payload'
  | 'checksum_mismatch'
  | 'security_violation'
  | 'storage_error'
  | 'invalid_argument';

export class SyncBaseStorageError extends Error {
  readonly code: SyncBaseStorageErrorCode;
  readonly causeDetail?: unknown;

  constructor(code: SyncBaseStorageErrorCode, message: string, causeDetail?: unknown) {
    super(message);
    this.name = 'SyncBaseStorageError';
    this.code = code;
    this.causeDetail = causeDetail;
  }
}

interface SyncMetadataEntry {
  key: string;
  value: string;
  updatedAt: string;
}

const SENSITIVE_CREDENTIAL_KEYS = new Set<string>([
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'authorization',
  'password',
  'apikey',
  'api_key',
  'cookie',
  'privatekey',
  'private_key',
  'clientsecret',
  'client_secret',
  'idtoken',
  'id_token',
  'oauthtoken',
  'oauth_token',
  'googlecredential',
  'googlecredentials',
  'authcredential',
  'authcredentials',
  'firebasecredential',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertNonEmptyIdentifier(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SyncBaseStorageError(
      'invalid_argument',
      `O identificador "${fieldName}" é obrigatório e não pode ser vazio.`
    );
  }
  return value.trim();
}

function normalizeNullableString(value: unknown, fieldName: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new SyncBaseStorageError(
      'invalid_argument',
      `O campo "${fieldName}" deve ser uma string ou null.`
    );
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function assertValidSource(value: unknown): SyncBaseSource {
  if (value !== 'drive_sync' && value !== 'initial_bootstrap') {
    throw new SyncBaseStorageError(
      'invalid_argument',
      'A origem do snapshot BASE deve ser "drive_sync" ou "initial_bootstrap".'
    );
  }
  return value;
}

function isQuotaExceededDomError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errObj = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof errObj.name === 'string' ? errObj.name : '';
  const message = typeof errObj.message === 'string' ? errObj.message : '';
  const code = typeof errObj.code === 'number' ? errObj.code : -1;

  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 ||
    code === 1014 ||
    /QuotaExceededError|quota/i.test(message)
  );
}

function mapIndexedDbError(error: unknown, fallbackMessage: string): SyncBaseStorageError {
  if (error instanceof SyncBaseStorageError) return error;
  if (isQuotaExceededDomError(error)) {
    return new SyncBaseStorageError(
      'quota_exceeded',
      'Espaço de armazenamento local (IndexedDB) insuficiente para salvar o snapshot BASE de sincronização.',
      error
    );
  }
  const detail =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message?: unknown }).message || '')
      : '';
  return new SyncBaseStorageError(
    'storage_error',
    detail ? `${fallbackMessage} (${detail})` : fallbackMessage,
    error
  );
}

function getIndexedDbFactory(): IDBFactory | null {
  try {
    if (typeof globalThis !== 'undefined') {
      const candidate = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      if (candidate && typeof candidate.open === 'function') {
        return candidate;
      }
    }
    if (typeof window !== 'undefined') {
      const candidate = (window as { indexedDB?: IDBFactory }).indexedDB;
      if (candidate && typeof candidate.open === 'function') {
        return candidate;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function isIndexedDbAvailable(): boolean {
  return getIndexedDbFactory() !== null;
}

/**
 * Constrói uma chave composta inequívoca e livre de colisões para (firebaseUid, deviceId),
 * mesmo quando os identificadores contêm ":", "/" ou outros delimitadores.
 */
export function buildSyncBaseCompositeKey(firebaseUid: string, deviceId: string): string {
  const normalizedUid = assertNonEmptyIdentifier(firebaseUid, 'firebaseUid');
  const normalizedDeviceId = assertNonEmptyIdentifier(deviceId, 'deviceId');
  return JSON.stringify([normalizedUid, normalizedDeviceId]);
}

function generateSyncDeviceUuid(): string {
  const cryptoObj =
    (typeof globalThis !== 'undefined' ? globalThis.crypto : undefined) ??
    (typeof window !== 'undefined' ? window.crypto : undefined);

  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }

  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
    return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
  }

  throw new SyncBaseStorageError(
    'storage_error',
    'API criptográfica indisponível para gerar um deviceId único com segurança.'
  );
}

function getLocalStorageSafely(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      const ls = (globalThis as { localStorage?: Storage }).localStorage;
      if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
        return ls;
      }
    }
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function clonePayloadPreservingBase64(payload: CompleteBackupPayload): CompleteBackupPayload {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(payload);
    } catch {
      // Fallback para ambientes onde objetos possuem protótipos ou proxies não clonáveis diretamente
    }
  }
  return JSON.parse(JSON.stringify(payload)) as CompleteBackupPayload;
}

function assertNoSensitiveCredentials(root: unknown): void {
  const visited = new WeakSet<object>();
  const stack: Array<{ value: unknown; path: string }> = [{ value: root, path: 'root' }];

  while (stack.length > 0) {
    const current = stack.pop()!;
    const { value, path } = current;

    if (!value || typeof value !== 'object') {
      continue;
    }

    if (visited.has(value)) {
      continue;
    }
    visited.add(value);

    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (item && typeof item === 'object') {
          stack.push({ value: item, path: `${path}[${i}]` });
        }
      }
      continue;
    }

    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, propValue] of entries) {
      const normalizedKey = key.toLowerCase();
      if (SENSITIVE_CREDENTIAL_KEYS.has(normalizedKey)) {
        throw new SyncBaseStorageError(
          'security_violation',
          `Dado sensível proibido ("${key}") detectado em "${path}". Tokens OAuth e credenciais não podem ser gravados na BASE.`
        );
      }

      if (EXCLUDED_STORAGE_KEYS.has(key)) {
        throw new SyncBaseStorageError(
          'security_violation',
          `Chave interna excluída ("${key}") detectada em "${path}". Chaves de sessão ou rollback não podem compor a BASE.`
        );
      }

      if (propValue && typeof propValue === 'object') {
        stack.push({ value: propValue, path: `${path}.${key}` });
      }
    }
  }
}

async function validatePayloadForBase(
  payload: unknown,
  expectedSchemaVersion: string,
  expectedPayloadSha256: string,
  errorCodeOnStructuralFailure: 'invalid_payload' | 'corrupted_base'
): Promise<void> {
  if (!isPlainObject(payload)) {
    throw new SyncBaseStorageError(
      errorCodeOnStructuralFailure,
      'O payload do snapshot BASE deve ser um objeto JSON válido.'
    );
  }

  if (expectedSchemaVersion !== BACKUP_SCHEMA_VERSION) {
    throw new SyncBaseStorageError(
      errorCodeOnStructuralFailure,
      `Versão de schema incompatível no registro BASE ("${expectedSchemaVersion}"). Esperado: "${BACKUP_SCHEMA_VERSION}".`
    );
  }

  if (payload.version !== BACKUP_SCHEMA_VERSION) {
    throw new SyncBaseStorageError(
      errorCodeOnStructuralFailure,
      `Versão de payload incompatível ("${String(payload.version ?? 'ausente')}"). Apenas backups v${BACKUP_SCHEMA_VERSION} são aceitos.`
    );
  }

  const metadata = payload.metadata as Record<string, unknown> | undefined;
  if (!isPlainObject(metadata) || metadata.backupVersion !== BACKUP_SCHEMA_VERSION) {
    throw new SyncBaseStorageError(
      errorCodeOnStructuralFailure,
      `Metadados de versão incompatíveis no payload. Esperado backupVersion "${BACKUP_SCHEMA_VERSION}".`
    );
  }

  assertNoSensitiveCredentials(payload);

  const typedPayload = payload as unknown as CompleteBackupPayload;
  const report = validateBackupPayloadStructure(typedPayload);
  if (!report.valid || !report.complete || report.errors.length > 0) {
    throw new SyncBaseStorageError(
      errorCodeOnStructuralFailure,
      report.errors[0] || 'Estrutura do payload v2.3 inválida ou incompleta para armazenamento BASE.'
    );
  }

  const normalizedExpectedSha = assertNonEmptyIdentifier(expectedPayloadSha256, 'payloadSha256');
  const embeddedSha =
    isPlainObject(typedPayload.integrity) && typeof typedPayload.integrity.sha256 === 'string'
      ? typedPayload.integrity.sha256.trim()
      : '';

  if (!embeddedSha) {
    throw new SyncBaseStorageError(
      errorCodeOnStructuralFailure === 'corrupted_base' ? 'corrupted_base' : 'checksum_mismatch',
      'O payload v2.3 não possui checksum SHA-256 em "integrity.sha256".'
    );
  }

  if (embeddedSha.toLowerCase() !== normalizedExpectedSha.toLowerCase()) {
    throw new SyncBaseStorageError(
      errorCodeOnStructuralFailure === 'corrupted_base' ? 'corrupted_base' : 'checksum_mismatch',
      'O campo "payloadSha256" diverge do checksum SHA-256 registrado no payload.'
    );
  }

  const checksumStatus = await verifyChecksumIntegrity(typedPayload);
  if (checksumStatus !== 'verified') {
    throw new SyncBaseStorageError(
      errorCodeOnStructuralFailure === 'corrupted_base' ? 'corrupted_base' : 'checksum_mismatch',
      checksumStatus === 'mismatch'
        ? 'Falha na verificação de integridade SHA-256: o payload foi alterado ou corrompido.'
        : 'Checksum de integridade ausente no payload de backup v2.3.'
    );
  }
}

function openSyncDatabase(): Promise<IDBDatabase> {
  const idb = getIndexedDbFactory();
  if (!idb) {
    return Promise.reject(
      new SyncBaseStorageError(
        'idb_unavailable',
        'IndexedDB não está disponível neste ambiente para armazenar a BASE de sincronização.'
      )
    );
  }

  return new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    let request: IDBOpenDBRequest;
    try {
      request = idb.open(SYNC_BASE_DB_NAME, SYNC_BASE_DB_VERSION);
    } catch (error) {
      settled = true;
      reject(mapIndexedDbError(error, 'Falha ao abrir o banco IndexedDB de sincronização.'));
      return;
    }

    const closeSafely = (db: IDBDatabase | null | undefined) => {
      if (!db) return;
      try {
        db.close();
      } catch {
        // ignore
      }
    };

    request.onupgradeneeded = () => {
      const db = request.result;
      if (settled) {
        closeSafely(db);
        return;
      }
      if (!db.objectStoreNames.contains(SYNC_BASE_SNAPSHOTS_STORE)) {
        const snapshotStore = db.createObjectStore(SYNC_BASE_SNAPSHOTS_STORE, {
          keyPath: 'key',
        });
        snapshotStore.createIndex('by_firebaseUid', 'firebaseUid', { unique: false });
        snapshotStore.createIndex('by_deviceId', 'deviceId', { unique: false });
        snapshotStore.createIndex('by_syncedAt', 'syncedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(SYNC_METADATA_STORE)) {
        db.createObjectStore(SYNC_METADATA_STORE, {
          keyPath: 'key',
        });
      }
    };

    request.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(
        new SyncBaseStorageError(
          'storage_error',
          'A abertura do banco local de sincronização foi bloqueada por outra aba aberta.'
        )
      );
    };

    request.onerror = () => {
      if (settled) return;
      settled = true;
      reject(
        mapIndexedDbError(
          request.error,
          'Não foi possível abrir o banco IndexedDB de sincronização.'
        )
      );
    };

    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        closeSafely(db);
        return;
      }
      settled = true;
      db.onversionchange = () => {
        closeSafely(db);
      };
      resolve(db);
    };
  });
}

async function runIdbTransaction<T>(
  storeNames: string[],
  mode: IDBTransactionMode,
  executor: (tx: IDBTransaction) => Promise<T> | T
): Promise<T> {
  const db = await openSyncDatabase();

  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      let tx: IDBTransaction;

      try {
        tx = db.transaction(storeNames, mode);
      } catch (error) {
        reject(
          mapIndexedDbError(
            error,
            'Falha ao iniciar transação no banco IndexedDB de sincronização.'
          )
        );
        return;
      }

      let resultValue: T;
      let hasResultValue = false;

      const fail = (error: unknown, fallback: string) => {
        if (settled) return;
        settled = true;
        reject(mapIndexedDbError(error, fallback));
      };

      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(hasResultValue ? resultValue : (undefined as T));
      };

      tx.onerror = () => {
        fail(tx.error, 'Erro durante transação no banco IndexedDB de sincronização.');
      };

      tx.onabort = () => {
        fail(
          tx.error ?? new Error('Transação abortada.'),
          'A transação no banco IndexedDB foi abortada.'
        );
      };

      Promise.resolve()
        .then(() => executor(tx))
        .then((res) => {
          resultValue = res;
          hasResultValue = true;
        })
        .catch((err) => {
          try {
            tx.abort();
          } catch {
            // Transação pode já ter encerrado
          }
          fail(err, 'Falha ao executar operação no banco IndexedDB de sincronização.');
        });
    });
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Erro na requisição IndexedDB.'));
  });
}

async function readDeviceIdFromIndexedDb(): Promise<string | null> {
  if (!isIndexedDbAvailable()) return null;

  try {
    const entry = await runIdbTransaction<SyncMetadataEntry | undefined>(
      [SYNC_METADATA_STORE],
      'readonly',
      async (tx) => {
        const store = tx.objectStore(SYNC_METADATA_STORE);
        return requestToPromise(store.get(SYNC_DEVICE_ID_STORAGE_KEY));
      }
    );

    if (entry && typeof entry.value === 'string' && entry.value.trim().length > 0) {
      return entry.value.trim();
    }
    return null;
  } catch {
    return null;
  }
}

async function writeDeviceIdToIndexedDb(deviceId: string): Promise<boolean> {
  if (!isIndexedDbAvailable()) return false;

  try {
    const entry: SyncMetadataEntry = {
      key: SYNC_DEVICE_ID_STORAGE_KEY,
      value: deviceId,
      updatedAt: new Date().toISOString(),
    };
    await runIdbTransaction<void>([SYNC_METADATA_STORE], 'readwrite', async (tx) => {
      const store = tx.objectStore(SYNC_METADATA_STORE);
      await requestToPromise(store.put(entry));
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Obtém ou gera de forma persistente o identificador único deste dispositivo.
 * Usa a chave excluída de backup `google_drive_sync_device_id_v1` e espelha em `sync_metadata`
 * quando IndexedDB estiver disponível, nunca gerando IDs efêmeros se a persistência falhar.
 */
export async function getOrCreateSyncDeviceId(): Promise<string> {
  const ls = getLocalStorageSafely();
  let localValue: string | null = null;
  let localReadError: unknown = null;

  if (ls) {
    try {
      const raw = ls.getItem(SYNC_DEVICE_ID_STORAGE_KEY);
      if (typeof raw === 'string' && raw.trim().length > 0) {
        localValue = raw.trim();
      }
    } catch (error) {
      localReadError = error;
    }
  }

  if (localValue) {
    const idbValue = await readDeviceIdFromIndexedDb();
    if (idbValue !== localValue) {
      await writeDeviceIdToIndexedDb(localValue);
    }
    return localValue;
  }

  const existingIdbValue = await readDeviceIdFromIndexedDb();
  if (existingIdbValue) {
    if (ls) {
      try {
        ls.setItem(SYNC_DEVICE_ID_STORAGE_KEY, existingIdbValue);
      } catch {
        // IndexedDB já mantém persistência durável para este deviceId
      }
    }
    return existingIdbValue;
  }

  const newDeviceId = generateSyncDeviceUuid();
  let persistedInLocalStorage = false;
  let localWriteError: unknown = null;

  if (ls) {
    try {
      ls.setItem(SYNC_DEVICE_ID_STORAGE_KEY, newDeviceId);
      const verify = ls.getItem(SYNC_DEVICE_ID_STORAGE_KEY);
      if (verify === newDeviceId) {
        persistedInLocalStorage = true;
      }
    } catch (error) {
      localWriteError = error;
    }
  }

  const persistedInIdb = await writeDeviceIdToIndexedDb(newDeviceId);

  if (!persistedInLocalStorage && !persistedInIdb) {
    throw mapIndexedDbError(
      localWriteError ?? localReadError,
      'Não foi possível persistir o identificador único deste dispositivo (deviceId).'
    );
  }

  return newDeviceId;
}

async function resolveDeviceId(deviceId?: string): Promise<string> {
  if (deviceId !== undefined) {
    return assertNonEmptyIdentifier(deviceId, 'deviceId');
  }
  return getOrCreateSyncDeviceId();
}

function validateLoadedRecordEnvelope(
  rawRecord: unknown,
  expectedKey: string,
  expectedUid: string,
  expectedDeviceId: string
): SyncBaseSnapshotRecord {
  if (!isPlainObject(rawRecord)) {
    throw new SyncBaseStorageError(
      'corrupted_base',
      'Registro BASE corrompido no IndexedDB: estrutura principal inválida.'
    );
  }

  assertNoSensitiveCredentials(rawRecord);

  const key = typeof rawRecord.key === 'string' ? rawRecord.key : '';
  const firebaseUid = typeof rawRecord.firebaseUid === 'string' ? rawRecord.firebaseUid : '';
  const deviceId = typeof rawRecord.deviceId === 'string' ? rawRecord.deviceId : '';
  const schemaVersion =
    typeof rawRecord.schemaVersion === 'string' ? rawRecord.schemaVersion : '';
  const payloadSha256 =
    typeof rawRecord.payloadSha256 === 'string' ? rawRecord.payloadSha256 : '';
  const syncedAt = typeof rawRecord.syncedAt === 'string' ? rawRecord.syncedAt : '';
  const source = rawRecord.source;

  if (key !== expectedKey || firebaseUid !== expectedUid || deviceId !== expectedDeviceId) {
    throw new SyncBaseStorageError(
      'corrupted_base',
      'Registro BASE corrompido: divergência de isolamento entre firebaseUid, deviceId e chave composta.'
    );
  }

  if (source !== 'drive_sync' && source !== 'initial_bootstrap') {
    throw new SyncBaseStorageError(
      'corrupted_base',
      'Registro BASE corrompido: campo "source" inválido.'
    );
  }

  if (!syncedAt.trim() || Number.isNaN(Date.parse(syncedAt))) {
    throw new SyncBaseStorageError(
      'corrupted_base',
      'Registro BASE corrompido: timestamp "syncedAt" inválido.'
    );
  }

  const checkNullable = (val: unknown, label: string): string | null => {
    if (val === null) return null;
    if (typeof val === 'string') return val;
    throw new SyncBaseStorageError(
      'corrupted_base',
      `Registro BASE corrompido: campo "${label}" com tipo inválido.`
    );
  };

  return {
    key,
    firebaseUid,
    deviceId,
    schemaVersion,
    payload: rawRecord.payload as CompleteBackupPayload,
    payloadSha256,
    driveFileId: checkNullable(rawRecord.driveFileId, 'driveFileId'),
    driveRevisionId: checkNullable(rawRecord.driveRevisionId, 'driveRevisionId'),
    driveVersion: checkNullable(rawRecord.driveVersion, 'driveVersion'),
    driveModifiedTime: checkNullable(rawRecord.driveModifiedTime, 'driveModifiedTime'),
    syncedAt,
    source,
  };
}

/**
 * Carrega e revalida integralmente a última BASE sincronizada para `(firebaseUid, deviceId)`.
 * Retorna `null` se não houver BASE armazenada.
 * Em caso de corrupção, lança erro explícito e PRESERVA o registro corrompido no IndexedDB para diagnóstico.
 */
export async function loadBaseSnapshot(
  firebaseUid: string,
  deviceId?: string
): Promise<SyncBaseSnapshotRecord | null> {
  const normalizedUid = assertNonEmptyIdentifier(firebaseUid, 'firebaseUid');
  const resolvedDeviceId = await resolveDeviceId(deviceId);
  const compositeKey = buildSyncBaseCompositeKey(normalizedUid, resolvedDeviceId);

  if (!isIndexedDbAvailable()) {
    throw new SyncBaseStorageError(
      'idb_unavailable',
      'IndexedDB não está disponível neste ambiente para carregar a BASE de sincronização.'
    );
  }

  const rawRecord = await runIdbTransaction<unknown>(
    [SYNC_BASE_SNAPSHOTS_STORE],
    'readonly',
    async (tx) => {
      const store = tx.objectStore(SYNC_BASE_SNAPSHOTS_STORE);
      return requestToPromise(store.get(compositeKey));
    }
  );

  if (rawRecord === undefined || rawRecord === null) {
    return null;
  }

  const record = validateLoadedRecordEnvelope(
    rawRecord,
    compositeKey,
    normalizedUid,
    resolvedDeviceId
  );

  await validatePayloadForBase(
    record.payload,
    record.schemaVersion,
    record.payloadSha256,
    'corrupted_base'
  );

  return {
    ...record,
    payload: clonePayloadPreservingBase64(record.payload),
  };
}

/**
 * Valida integralmente e persiste no IndexedDB a nova BASE sincronizada.
 * Qualquer falha de validação, checksum, segurança ou QuotaExceededError aborta a operação
 * sem sobrescrever eventual BASE válida anterior.
 */
export async function saveBaseSnapshot(
  input: SaveSyncBaseSnapshotInput
): Promise<SyncBaseSnapshotRecord> {
  if (!isPlainObject(input)) {
    throw new SyncBaseStorageError(
      'invalid_argument',
      'Entrada inválida para salvar o snapshot BASE.'
    );
  }

  assertNoSensitiveCredentials(input);

  const firebaseUid = assertNonEmptyIdentifier(input.firebaseUid, 'firebaseUid');
  const deviceId = assertNonEmptyIdentifier(input.deviceId, 'deviceId');
  const schemaVersion = assertNonEmptyIdentifier(input.schemaVersion, 'schemaVersion');
  const payloadSha256 = assertNonEmptyIdentifier(input.payloadSha256, 'payloadSha256');
  const source = assertValidSource(input.source);

  const driveFileId = normalizeNullableString(input.driveFileId, 'driveFileId');
  const driveRevisionId = normalizeNullableString(input.driveRevisionId, 'driveRevisionId');
  const driveVersion = normalizeNullableString(input.driveVersion, 'driveVersion');
  const driveModifiedTime = normalizeNullableString(
    input.driveModifiedTime,
    'driveModifiedTime'
  );

  await validatePayloadForBase(input.payload, schemaVersion, payloadSha256, 'invalid_payload');

  if (!isIndexedDbAvailable()) {
    throw new SyncBaseStorageError(
      'idb_unavailable',
      'IndexedDB não está disponível neste ambiente para salvar a BASE de sincronização.'
    );
  }

  const key = buildSyncBaseCompositeKey(firebaseUid, deviceId);
  const clonedPayload = clonePayloadPreservingBase64(input.payload);
  const record: SyncBaseSnapshotRecord = {
    key,
    firebaseUid,
    deviceId,
    schemaVersion,
    payload: clonedPayload,
    payloadSha256,
    driveFileId,
    driveRevisionId,
    driveVersion,
    driveModifiedTime,
    syncedAt: new Date().toISOString(),
    source,
  };

  await runIdbTransaction<void>([SYNC_BASE_SNAPSHOTS_STORE], 'readwrite', async (tx) => {
    const store = tx.objectStore(SYNC_BASE_SNAPSHOTS_STORE);
    await requestToPromise(store.put(record));
  });

  return {
    ...record,
    payload: clonePayloadPreservingBase64(record.payload),
  };
}

/**
 * Remove exclusivamente o snapshot BASE correspondente à chave composta `(firebaseUid, deviceId)`.
 * Não remove snapshots de outros usuários/dispositivos nem altera o deviceId em `sync_metadata`.
 */
export async function clearBaseSnapshot(
  firebaseUid: string,
  deviceId?: string
): Promise<void> {
  const normalizedUid = assertNonEmptyIdentifier(firebaseUid, 'firebaseUid');
  const resolvedDeviceId = await resolveDeviceId(deviceId);
  const compositeKey = buildSyncBaseCompositeKey(normalizedUid, resolvedDeviceId);

  if (!isIndexedDbAvailable()) {
    throw new SyncBaseStorageError(
      'idb_unavailable',
      'IndexedDB não está disponível neste ambiente para limpar a BASE de sincronização.'
    );
  }

  await runIdbTransaction<void>([SYNC_BASE_SNAPSHOTS_STORE], 'readwrite', async (tx) => {
    const store = tx.objectStore(SYNC_BASE_SNAPSHOTS_STORE);
    await requestToPromise(store.delete(compositeKey));
  });
}

/**
 * Lista os metadados de todos os snapshots BASE armazenados, omitindo `payload`
 * e qualquer dado sensível.
 */
export async function listBaseSnapshotsMetadata(): Promise<SyncBaseSnapshotMetadata[]> {
  if (!isIndexedDbAvailable()) {
    throw new SyncBaseStorageError(
      'idb_unavailable',
      'IndexedDB não está disponível neste ambiente para listar metadados da BASE.'
    );
  }

  const rows = await runIdbTransaction<SyncBaseSnapshotMetadata[]>(
    [SYNC_BASE_SNAPSHOTS_STORE],
    'readonly',
    async (tx) => {
      const store = tx.objectStore(SYNC_BASE_SNAPSHOTS_STORE);
      const metadataList: SyncBaseSnapshotMetadata[] = [];

      await new Promise<void>((resolve, reject) => {
        const cursorReq = store.openCursor();
        cursorReq.onerror = () => {
          reject(cursorReq.error ?? new Error('Falha ao percorrer snapshots BASE no IndexedDB.'));
        };
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            resolve();
            return;
          }

          const raw = cursor.value as Partial<SyncBaseSnapshotRecord> | null;
          if (raw && typeof raw === 'object') {
            metadataList.push({
              key: typeof raw.key === 'string' ? raw.key : '',
              firebaseUid: typeof raw.firebaseUid === 'string' ? raw.firebaseUid : '',
              deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : '',
              schemaVersion: typeof raw.schemaVersion === 'string' ? raw.schemaVersion : '',
              payloadSha256: typeof raw.payloadSha256 === 'string' ? raw.payloadSha256 : '',
              driveFileId: typeof raw.driveFileId === 'string' ? raw.driveFileId : null,
              driveRevisionId:
                typeof raw.driveRevisionId === 'string' ? raw.driveRevisionId : null,
              driveVersion: typeof raw.driveVersion === 'string' ? raw.driveVersion : null,
              driveModifiedTime:
                typeof raw.driveModifiedTime === 'string' ? raw.driveModifiedTime : null,
              syncedAt: typeof raw.syncedAt === 'string' ? raw.syncedAt : '',
              source:
                raw.source === 'initial_bootstrap' ? 'initial_bootstrap' : 'drive_sync',
            });
          }
          cursor.continue();
        };
      });

      return metadataList;
    }
  );

  return rows.sort((a, b) => {
    const timeDiff = Date.parse(b.syncedAt || '') - Date.parse(a.syncedAt || '');
    if (!Number.isNaN(timeDiff) && timeDiff !== 0) {
      return timeDiff;
    }
    return a.key.localeCompare(b.key);
  });
}
