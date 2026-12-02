import test from 'node:test';
import assert from 'node:assert/strict';

// --- Mock Browser Storage & Window Globals (sem polyfill falso de IndexedDB) ---
class MockStorage implements Storage {
  private store = new Map<string, string>();
  public failOnSet = false;
  public failOnGet = false;
  public failError: Error = new Error('QuotaExceededError');

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    if (this.failOnGet) {
      throw this.failError;
    }
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  key(index: number): string | null {
    const keys = Array.from(this.store.keys());
    return keys[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    if (this.failOnSet) {
      throw this.failError;
    }
    this.store.set(key, String(value));
  }
}

const mockLocalStorage = new MockStorage();
const mockSessionStorage = new MockStorage();
const eventListeners = new Map<string, Set<(ev: any) => void>>();

class MockCustomEvent {
  public type: string;
  public detail: any;
  constructor(type: string, init?: { detail?: any }) {
    this.type = type;
    this.detail = init?.detail;
  }
}

if (typeof (globalThis as any).localStorage === 'undefined') {
  (globalThis as any).localStorage = mockLocalStorage;
}
if (typeof (globalThis as any).sessionStorage === 'undefined') {
  (globalThis as any).sessionStorage = mockSessionStorage;
}
if (typeof (globalThis as any).CustomEvent === 'undefined') {
  (globalThis as any).CustomEvent = MockCustomEvent;
}
if (typeof (globalThis as any).window === 'undefined') {
  (globalThis as any).window = {
    crypto: globalThis.crypto,
    localStorage: mockLocalStorage,
    sessionStorage: mockSessionStorage,
    location: { origin: 'https://transpetro-test.local' },
    addEventListener(type: string, cb: (ev: any) => void) {
      if (!eventListeners.has(type)) eventListeners.set(type, new Set());
      eventListeners.get(type)!.add(cb);
    },
    removeEventListener(type: string, cb: (ev: any) => void) {
      eventListeners.get(type)?.delete(cb);
    },
    dispatchEvent(ev: any) {
      const set = eventListeners.get(ev.type);
      if (set) {
        for (const cb of Array.from(set)) {
          cb(ev);
        }
      }
      return true;
    },
  };
}

import { EXCLUDED_STORAGE_KEYS, STORAGE_KEYS } from '../src/utils/backupRegistry';
import { generateValidatedBackupAsync } from '../src/utils/backupSerializer';
import type { CompleteBackupPayload } from '../src/utils/backupMigration';
import {
  buildSyncBaseCompositeKey,
  clearBaseSnapshot,
  getOrCreateSyncDeviceId,
  isIndexedDbAvailable,
  listBaseSnapshotsMetadata,
  loadBaseSnapshot,
  saveBaseSnapshot,
  SYNC_BASE_DB_NAME,
  SYNC_BASE_SNAPSHOTS_STORE,
  SYNC_DEVICE_ID_STORAGE_KEY,
  SyncBaseStorageError,
} from '../src/utils/syncBaseStorage';

function resetStorageState(): void {
  mockLocalStorage.failOnGet = false;
  mockLocalStorage.failOnSet = false;
  mockLocalStorage.failError = new Error('QuotaExceededError');
  mockLocalStorage.clear();
  mockSessionStorage.clear();
  eventListeners.clear();
}

function seedMinimalStudyData(marker = 'padrao'): void {
  mockLocalStorage.setItem(
    STORAGE_KEYS.VERTICAL_SYLLABUS,
    JSON.stringify({
      'TP-01': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 20,
        questoesAcertos: 17,
        notas: `Nota ${marker}`,
      },
    })
  );
  mockLocalStorage.setItem(
    STORAGE_KEYS.ERROR_NOTEBOOK,
    JSON.stringify([
      {
        id: `err-${marker}`,
        data: '01/12/2026',
        disciplina: 'Instrumentação e Controle de Processos',
        origem: 'transpetro',
        subtopico: `Subtópico ${marker}`,
        enunciadoResumido: 'Resumo da questão.',
        motivoErro: 'Erro de sinal.',
        regraCorreta: 'Regra correta.',
        revisado: false,
      },
    ])
  );
  mockLocalStorage.setItem(
    STORAGE_KEYS.CUSTOM_MATERIALS,
    JSON.stringify({
      'sec-1': {
        notes: `Anotação ${marker}`,
        mindMaps: [
          {
            id: `mm-${marker}`,
            title: 'Mapa 1',
            dataUrl: 'data:image/png;base64,AAAA',
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        ],
      },
    })
  );
  mockLocalStorage.setItem(STORAGE_KEYS.MATERIAL_LINKS, JSON.stringify([]));
  mockLocalStorage.setItem(STORAGE_KEYS.SCHEDULE_DAY_NOTES, JSON.stringify({}));
  mockLocalStorage.setItem(STORAGE_KEYS.FOCUS_LOGS, JSON.stringify([]));
}

async function createValidBackupPayload(marker = 'padrao'): Promise<CompleteBackupPayload> {
  seedMinimalStudyData(marker);
  const bundle = await generateValidatedBackupAsync();
  return bundle.payload;
}

async function resetBrowserIndexedDbIfAvailable(): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  await new Promise<void>((resolve, reject) => {
    const req = globalThis.indexedDB.deleteDatabase(SYNC_BASE_DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB bloqueado ao resetar banco de teste.'));
  });
}

test('Teste 1 — Chave composta (firebaseUid, deviceId) sem colisão e validação de identificadores', () => {
  const k1 = buildSyncBaseCompositeKey('user:dev', '1');
  const k2 = buildSyncBaseCompositeKey('user', 'dev:1');
  const k3 = buildSyncBaseCompositeKey('uid/abc', 'dev');
  const k4 = buildSyncBaseCompositeKey('uid', 'abc/dev');

  assert.notEqual(k1, k2);
  assert.notEqual(k3, k4);
  assert.equal(k1, buildSyncBaseCompositeKey('user:dev', '1'));

  assert.throws(
    () => buildSyncBaseCompositeKey('', 'dev-1'),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'invalid_argument'
  );
  assert.throws(
    () => buildSyncBaseCompositeKey('uid-1', '   '),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'invalid_argument'
  );
});

test('Teste 2 — Gravação e leitura de snapshot BASE completo v2.3 no IndexedDB', async (t) => {
  resetStorageState();
  if (!isIndexedDbAvailable()) {
    t.skip('Requer IndexedDB nativo do navegador (ambiente Node atual não possui window.indexedDB).');
    return;
  }

  await resetBrowserIndexedDbIfAvailable();
  const payload = await createValidBackupPayload('t2');
  const saved = await saveBaseSnapshot({
    firebaseUid: 'uid-user-1',
    deviceId: 'device-1',
    schemaVersion: '2.3',
    payload,
    payloadSha256: payload.integrity!.sha256,
    driveFileId: 'drive-file-123',
    driveRevisionId: 'rev-1',
    driveVersion: '10',
    driveModifiedTime: '2026-12-01T12:00:00.000Z',
    source: 'drive_sync',
  });

  const loaded = await loadBaseSnapshot('uid-user-1', 'device-1');
  assert.ok(loaded);
  assert.equal(loaded.key, saved.key);
  assert.equal(loaded.firebaseUid, 'uid-user-1');
  assert.equal(loaded.deviceId, 'device-1');
  assert.equal(loaded.payloadSha256, payload.integrity!.sha256);
  assert.deepEqual(loaded.payload, payload);
});

test('Teste 3 — Retorno null quando não há BASE prévia armazenada', async (t) => {
  resetStorageState();
  if (!isIndexedDbAvailable()) {
    t.skip('Requer IndexedDB nativo do navegador (ambiente Node atual não possui window.indexedDB).');
    return;
  }

  await resetBrowserIndexedDbIfAvailable();
  const loaded = await loadBaseSnapshot('uid-inexistente', 'device-inexistente');
  assert.equal(loaded, null);
});

test('Teste 4 — Geração, persistência estável do deviceId, exclusão no backup v2.3 e erro ao falhar armazenamento', async () => {
  resetStorageState();

  assert.equal(SYNC_DEVICE_ID_STORAGE_KEY, 'google_drive_sync_device_id_v1');
  assert.equal(EXCLUDED_STORAGE_KEYS.has(SYNC_DEVICE_ID_STORAGE_KEY), true);

  const firstId = await getOrCreateSyncDeviceId();
  assert.match(
    firstId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  );
  assert.equal(mockLocalStorage.getItem(SYNC_DEVICE_ID_STORAGE_KEY), firstId);

  // Chamadas subsequentes (simulando reloads) devem manter exatamente o mesmo deviceId
  const secondId = await getOrCreateSyncDeviceId();
  assert.equal(secondId, firstId);

  // Fallback com crypto.getRandomValues quando randomUUID não existir
  mockLocalStorage.clear();
  const originalRandomUUID = globalThis.crypto.randomUUID;
  try {
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      value: undefined,
      configurable: true,
    });
    const fallbackId = await getOrCreateSyncDeviceId();
    assert.match(
      fallbackId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
  } finally {
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      value: originalRandomUUID,
      configurable: true,
    });
  }

  // Verificar que deviceId nunca entra no payload exportado do backup v2.3
  seedMinimalStudyData('device-check');
  const bundle = await generateValidatedBackupAsync();
  assert.equal(SYNC_DEVICE_ID_STORAGE_KEY in bundle.payload.data.localStorage, false);
  assert.equal(SYNC_DEVICE_ID_STORAGE_KEY in (bundle.payload.data.otherStorageKeys || {}), false);

  // Se o armazenamento falhar sem IndexedDB disponível, deve falhar explicitamente (sem ID efêmero)
  if (!isIndexedDbAvailable()) {
    mockLocalStorage.clear();
    mockLocalStorage.failOnSet = true;
    await assert.rejects(
      () => getOrCreateSyncDeviceId(),
      (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'quota_exceeded'
    );

    mockLocalStorage.failError = new Error('Storage access denied');
    await assert.rejects(
      () => getOrCreateSyncDeviceId(),
      (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'storage_error'
    );
  }
});

test('Teste 5 — Isolamento estrito entre usuários Firebase no mesmo deviceId', async (t) => {
  resetStorageState();
  if (!isIndexedDbAvailable()) {
    t.skip('Requer IndexedDB nativo do navegador (ambiente Node atual não possui window.indexedDB).');
    return;
  }

  await resetBrowserIndexedDbIfAvailable();
  const payloadA = await createValidBackupPayload('userA');
  const payloadB = await createValidBackupPayload('userB');

  await saveBaseSnapshot({
    firebaseUid: 'uid-A',
    deviceId: 'shared-device',
    schemaVersion: '2.3',
    payload: payloadA,
    payloadSha256: payloadA.integrity!.sha256,
    driveFileId: 'file-A',
    driveRevisionId: 'rev-A',
    driveVersion: '1',
    driveModifiedTime: '2026-12-01T10:00:00.000Z',
    source: 'drive_sync',
  });

  await saveBaseSnapshot({
    firebaseUid: 'uid-B',
    deviceId: 'shared-device',
    schemaVersion: '2.3',
    payload: payloadB,
    payloadSha256: payloadB.integrity!.sha256,
    driveFileId: 'file-B',
    driveRevisionId: 'rev-B',
    driveVersion: '1',
    driveModifiedTime: '2026-12-01T11:00:00.000Z',
    source: 'drive_sync',
  });

  const loadedA = await loadBaseSnapshot('uid-A', 'shared-device');
  const loadedB = await loadBaseSnapshot('uid-B', 'shared-device');

  assert.equal(loadedA?.payload.data.errorNotebook[0].id, 'err-userA');
  assert.equal(loadedB?.payload.data.errorNotebook[0].id, 'err-userB');
});

test('Teste 6 — Isolamento estrito entre dispositivos diferentes do mesmo usuário', async (t) => {
  resetStorageState();
  if (!isIndexedDbAvailable()) {
    t.skip('Requer IndexedDB nativo do navegador (ambiente Node atual não possui window.indexedDB).');
    return;
  }

  await resetBrowserIndexedDbIfAvailable();
  const payloadDev1 = await createValidBackupPayload('dev1');
  const payloadDev2 = await createValidBackupPayload('dev2');

  await saveBaseSnapshot({
    firebaseUid: 'uid-same',
    deviceId: 'device-1',
    schemaVersion: '2.3',
    payload: payloadDev1,
    payloadSha256: payloadDev1.integrity!.sha256,
    driveFileId: 'file-1',
    driveRevisionId: 'rev-1',
    driveVersion: '1',
    driveModifiedTime: '2026-12-01T10:00:00.000Z',
    source: 'drive_sync',
  });

  await saveBaseSnapshot({
    firebaseUid: 'uid-same',
    deviceId: 'device-2',
    schemaVersion: '2.3',
    payload: payloadDev2,
    payloadSha256: payloadDev2.integrity!.sha256,
    driveFileId: 'file-1',
    driveRevisionId: 'rev-2',
    driveVersion: '2',
    driveModifiedTime: '2026-12-01T11:00:00.000Z',
    source: 'initial_bootstrap',
  });

  const loaded1 = await loadBaseSnapshot('uid-same', 'device-1');
  const loaded2 = await loadBaseSnapshot('uid-same', 'device-2');

  assert.equal(loaded1?.payload.data.errorNotebook[0].id, 'err-dev1');
  assert.equal(loaded2?.payload.data.errorNotebook[0].id, 'err-dev2');
});

test('Teste 7 — Preservação integral de payload com Base64 grande (~6 MB em customMaterials)', async (t) => {
  resetStorageState();
  if (!isIndexedDbAvailable()) {
    t.skip('Requer IndexedDB nativo do navegador (ambiente Node atual não possui window.indexedDB).');
    return;
  }

  await resetBrowserIndexedDbIfAvailable();
  seedMinimalStudyData('large-base64');
  const largeBase64 = 'data:application/pdf;base64,' + 'Q'.repeat(6 * 1024 * 1024);
  mockLocalStorage.setItem(
    STORAGE_KEYS.CUSTOM_MATERIALS,
    JSON.stringify({
      'sec-large': {
        notes: 'Mapa mental pesado',
        mindMaps: [
          {
            id: 'mm-6mb',
            title: 'PDF 6MB',
            dataUrl: largeBase64,
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        ],
      },
    })
  );

  const bundle = await generateValidatedBackupAsync();
  await saveBaseSnapshot({
    firebaseUid: 'uid-large',
    deviceId: 'device-large',
    schemaVersion: '2.3',
    payload: bundle.payload,
    payloadSha256: bundle.payload.integrity!.sha256,
    driveFileId: 'file-large',
    driveRevisionId: 'rev-large',
    driveVersion: '1',
    driveModifiedTime: '2026-12-01T12:00:00.000Z',
    source: 'drive_sync',
  });

  const loaded = await loadBaseSnapshot('uid-large', 'device-large');
  assert.equal(
    loaded?.payload.data.customMaterials['sec-large'].mindMaps[0].dataUrl.length,
    largeBase64.length
  );
  assert.equal(
    loaded?.payload.data.customMaterials['sec-large'].mindMaps[0].dataUrl,
    largeBase64
  );
});

test('Teste 8 — Rejeição de schema incompatível e estrutura inválida antes de gravar', async () => {
  resetStorageState();
  const validPayload = await createValidBackupPayload('schema');

  await assert.rejects(
    () =>
      saveBaseSnapshot({
        firebaseUid: 'uid-1',
        deviceId: 'device-1',
        schemaVersion: '2.2',
        payload: validPayload,
        payloadSha256: validPayload.integrity!.sha256,
        driveFileId: null,
        driveRevisionId: null,
        driveVersion: null,
        driveModifiedTime: null,
        source: 'initial_bootstrap',
      }),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'invalid_payload'
  );

  const wrongVersionPayload: CompleteBackupPayload = {
    ...structuredClone(validPayload),
    version: '2.2',
  };

  await assert.rejects(
    () =>
      saveBaseSnapshot({
        firebaseUid: 'uid-1',
        deviceId: 'device-1',
        schemaVersion: '2.3',
        payload: wrongVersionPayload,
        payloadSha256: wrongVersionPayload.integrity!.sha256,
        driveFileId: null,
        driveRevisionId: null,
        driveVersion: null,
        driveModifiedTime: null,
        source: 'initial_bootstrap',
      }),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'invalid_payload'
  );

  const wrongMetadataVersionPayload: CompleteBackupPayload = structuredClone(validPayload);
  wrongMetadataVersionPayload.metadata.backupVersion = '2.0';

  await assert.rejects(
    () =>
      saveBaseSnapshot({
        firebaseUid: 'uid-1',
        deviceId: 'device-1',
        schemaVersion: '2.3',
        payload: wrongMetadataVersionPayload,
        payloadSha256: wrongMetadataVersionPayload.integrity!.sha256,
        driveFileId: null,
        driveRevisionId: null,
        driveVersion: null,
        driveModifiedTime: null,
        source: 'initial_bootstrap',
      }),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'invalid_payload'
  );
});

test('Teste 9 — Rejeição de payload com checksum SHA-256 adulterado ou divergente', async () => {
  resetStorageState();
  const validPayload = await createValidBackupPayload('tamper');
  const validSha = validPayload.integrity!.sha256;

  // Caso A: payload alterado sem atualizar integrity.sha256
  const tamperedPayload = structuredClone(validPayload);
  tamperedPayload.data.errorNotebook[0].regraCorreta = 'ADULTERADO';

  await assert.rejects(
    () =>
      saveBaseSnapshot({
        firebaseUid: 'uid-1',
        deviceId: 'device-1',
        schemaVersion: '2.3',
        payload: tamperedPayload,
        payloadSha256: validSha,
        driveFileId: null,
        driveRevisionId: null,
        driveVersion: null,
        driveModifiedTime: null,
        source: 'drive_sync',
      }),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'checksum_mismatch'
  );

  // Caso B: payloadSha256 informado diverge do checksum do payload
  await assert.rejects(
    () =>
      saveBaseSnapshot({
        firebaseUid: 'uid-1',
        deviceId: 'device-1',
        schemaVersion: '2.3',
        payload: validPayload,
        payloadSha256: '0'.repeat(64),
        driveFileId: null,
        driveRevisionId: null,
        driveVersion: null,
        driveModifiedTime: null,
        source: 'drive_sync',
      }),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'checksum_mismatch'
  );

  // Caso C: payload sem integrity.sha256
  const payloadWithoutIntegrity = structuredClone(validPayload);
  delete payloadWithoutIntegrity.integrity;

  await assert.rejects(
    () =>
      saveBaseSnapshot({
        firebaseUid: 'uid-1',
        deviceId: 'device-1',
        schemaVersion: '2.3',
        payload: payloadWithoutIntegrity,
        payloadSha256: validSha,
        driveFileId: null,
        driveRevisionId: null,
        driveVersion: null,
        driveModifiedTime: null,
        source: 'drive_sync',
      }),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'checksum_mismatch'
  );
});

test('Teste 10 — Detecção de BASE corrompida na leitura e preservação do registro corrompido sem auto-exclusão', async (t) => {
  resetStorageState();
  if (!isIndexedDbAvailable()) {
    t.skip('Requer IndexedDB nativo do navegador (ambiente Node atual não possui window.indexedDB).');
    return;
  }

  await resetBrowserIndexedDbIfAvailable();
  const payload = await createValidBackupPayload('corrupt');
  const saved = await saveBaseSnapshot({
    firebaseUid: 'uid-corrupt',
    deviceId: 'device-corrupt',
    schemaVersion: '2.3',
    payload,
    payloadSha256: payload.integrity!.sha256,
    driveFileId: 'f1',
    driveRevisionId: 'r1',
    driveVersion: '1',
    driveModifiedTime: '2026-12-01T12:00:00.000Z',
    source: 'drive_sync',
  });

  // Corromper payload diretamente no IndexedDB simulando falha de disco/adulteração externa
  await new Promise<void>((resolve, reject) => {
    const req = globalThis.indexedDB.open(SYNC_BASE_DB_NAME, 1);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(SYNC_BASE_SNAPSHOTS_STORE, 'readwrite');
      const store = tx.objectStore(SYNC_BASE_SNAPSHOTS_STORE);
      const corrupted = structuredClone(saved);
      corrupted.payload.data.errorNotebook[0].regraCorreta = 'CORROMPIDO_NO_DISCO';
      store.put(corrupted);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
    req.onerror = () => reject(req.error);
  });

  await assert.rejects(
    () => loadBaseSnapshot('uid-corrupt', 'device-corrupt'),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'corrupted_base'
  );

  // Verificar que o registro corrompido NÃO foi auto-excluído e permanece para diagnóstico
  const stillExists = await listBaseSnapshotsMetadata();
  assert.equal(stillExists.some((m) => m.key === saved.key), true);
});

test('Teste 11 — Comportamento quando indexedDB está indisponível (erro explícito e sem fallback no localStorage)', async () => {
  resetStorageState();
  if (isIndexedDbAvailable()) {
    assert.equal(isIndexedDbAvailable(), true);
    return;
  }

  assert.equal(isIndexedDbAvailable(), false);
  const validPayload = await createValidBackupPayload('no-idb');
  const lsKeysBefore = mockLocalStorage.length;

  await assert.rejects(
    () => loadBaseSnapshot('uid-1', 'dev-1'),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'idb_unavailable'
  );

  await assert.rejects(
    () =>
      saveBaseSnapshot({
        firebaseUid: 'uid-1',
        deviceId: 'dev-1',
        schemaVersion: '2.3',
        payload: validPayload,
        payloadSha256: validPayload.integrity!.sha256,
        driveFileId: null,
        driveRevisionId: null,
        driveVersion: null,
        driveModifiedTime: null,
        source: 'initial_bootstrap',
      }),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'idb_unavailable'
  );

  await assert.rejects(
    () => clearBaseSnapshot('uid-1', 'dev-1'),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'idb_unavailable'
  );

  await assert.rejects(
    () => listBaseSnapshotsMetadata(),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'idb_unavailable'
  );

  // Garantir que nenhuma cópia da BASE foi gravada em fallback no localStorage
  assert.equal(mockLocalStorage.length, lsKeysBefore);
  for (let i = 0; i < mockLocalStorage.length; i++) {
    const key = mockLocalStorage.key(i)!;
    assert.equal(key.includes('sync_base'), false);
    assert.equal(key.includes('petro_pareto_sync'), false);
  }
});

test('Teste 12 — Tratamento de erro de cota (QuotaExceededError) e preservação da BASE válida anterior', async (t) => {
  resetStorageState();
  if (!isIndexedDbAvailable()) {
    t.skip('Requer IndexedDB nativo do navegador (ambiente Node atual não possui window.indexedDB).');
    return;
  }

  await resetBrowserIndexedDbIfAvailable();
  const payloadV1 = await createValidBackupPayload('v1-safe');
  await saveBaseSnapshot({
    firebaseUid: 'uid-quota',
    deviceId: 'device-quota',
    schemaVersion: '2.3',
    payload: payloadV1,
    payloadSha256: payloadV1.integrity!.sha256,
    driveFileId: 'file-1',
    driveRevisionId: 'rev-1',
    driveVersion: '1',
    driveModifiedTime: '2026-12-01T10:00:00.000Z',
    source: 'drive_sync',
  });

  // Simular falha de QuotaExceededError durante IDBObjectStore.prototype.put
  const payloadV2 = await createValidBackupPayload('v2-quota-fail');
  const originalPut = IDBObjectStore.prototype.put;
  try {
    IDBObjectStore.prototype.put = function () {
      const domErr = new DOMException('Quota exceeded', 'QuotaExceededError');
      throw domErr;
    };

    await assert.rejects(
      () =>
        saveBaseSnapshot({
          firebaseUid: 'uid-quota',
          deviceId: 'device-quota',
          schemaVersion: '2.3',
          payload: payloadV2,
          payloadSha256: payloadV2.integrity!.sha256,
          driveFileId: 'file-1',
          driveRevisionId: 'rev-2',
          driveVersion: '2',
          driveModifiedTime: '2026-12-01T12:00:00.000Z',
          source: 'drive_sync',
        }),
      (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'quota_exceeded'
    );
  } finally {
    IDBObjectStore.prototype.put = originalPut;
  }

  // A BASE válida anterior deve permanecer intacta
  const loaded = await loadBaseSnapshot('uid-quota', 'device-quota');
  assert.equal(loaded?.payload.data.errorNotebook[0].id, 'err-v1-safe');
});

test('Teste 13 — clearBaseSnapshot remove apenas a chave composta alvo', async (t) => {
  resetStorageState();
  if (!isIndexedDbAvailable()) {
    t.skip('Requer IndexedDB nativo do navegador (ambiente Node atual não possui window.indexedDB).');
    return;
  }

  await resetBrowserIndexedDbIfAvailable();
  const payloadA = await createValidBackupPayload('clearA');
  const payloadB = await createValidBackupPayload('clearB');

  await saveBaseSnapshot({
    firebaseUid: 'uid-1',
    deviceId: 'dev-A',
    schemaVersion: '2.3',
    payload: payloadA,
    payloadSha256: payloadA.integrity!.sha256,
    driveFileId: 'fA',
    driveRevisionId: 'rA',
    driveVersion: '1',
    driveModifiedTime: null,
    source: 'drive_sync',
  });
  await saveBaseSnapshot({
    firebaseUid: 'uid-1',
    deviceId: 'dev-B',
    schemaVersion: '2.3',
    payload: payloadB,
    payloadSha256: payloadB.integrity!.sha256,
    driveFileId: 'fB',
    driveRevisionId: 'rB',
    driveVersion: '1',
    driveModifiedTime: null,
    source: 'drive_sync',
  });

  await clearBaseSnapshot('uid-1', 'dev-A');

  assert.equal(await loadBaseSnapshot('uid-1', 'dev-A'), null);
  const remaining = await loadBaseSnapshot('uid-1', 'dev-B');
  assert.equal(remaining?.payload.data.errorNotebook[0].id, 'err-clearB');
});

test('Teste 14 — listBaseSnapshotsMetadata retorna metadados sem payload e sem tokens', async (t) => {
  resetStorageState();
  if (!isIndexedDbAvailable()) {
    t.skip('Requer IndexedDB nativo do navegador (ambiente Node atual não possui window.indexedDB).');
    return;
  }

  await resetBrowserIndexedDbIfAvailable();
  const payload = await createValidBackupPayload('meta');
  await saveBaseSnapshot({
    firebaseUid: 'uid-meta',
    deviceId: 'dev-meta',
    schemaVersion: '2.3',
    payload,
    payloadSha256: payload.integrity!.sha256,
    driveFileId: 'drive-meta-1',
    driveRevisionId: 'rev-meta-1',
    driveVersion: '7',
    driveModifiedTime: '2026-12-01T14:00:00.000Z',
    source: 'drive_sync',
  });

  const list = await listBaseSnapshotsMetadata();
  assert.equal(list.length, 1);
  assert.equal('payload' in list[0], false);
  assert.equal(list[0].firebaseUid, 'uid-meta');
  assert.equal(list[0].deviceId, 'dev-meta');
  assert.equal(list[0].driveFileId, 'drive-meta-1');
});

test('Teste 15 — Preservação de campos desconhecidos (unknownFields e unknownRootFields)', async (t) => {
  resetStorageState();
  if (!isIndexedDbAvailable()) {
    t.skip('Requer IndexedDB nativo do navegador (ambiente Node atual não possui window.indexedDB).');
    return;
  }

  await resetBrowserIndexedDbIfAvailable();
  const basePayload = await createValidBackupPayload('unknown');
  basePayload.unknownRootFields = { futureMeta: { enabled: true } };
  basePayload.data.unknownFields = { futureModule: ['x', 'y'] };

  // Recalcular checksum após ajuste de unknownFields dentro de data?
  // Note que buildIntegrityCanonicalTarget usa payload.data (que inclui unknownFields!)
  // Re-geramos a partir do storage para garantir checksum válido com unknownFields:
  mockLocalStorage.setItem(
    'transpetro_backup_unknown_fields_v1',
    JSON.stringify({ futureModule: ['x', 'y'] })
  );
  const bundleWithUnknown = await generateValidatedBackupAsync();
  bundleWithUnknown.payload.unknownRootFields = { futureMeta: { enabled: true } };

  await saveBaseSnapshot({
    firebaseUid: 'uid-unknown',
    deviceId: 'dev-unknown',
    schemaVersion: '2.3',
    payload: bundleWithUnknown.payload,
    payloadSha256: bundleWithUnknown.payload.integrity!.sha256,
    driveFileId: null,
    driveRevisionId: null,
    driveVersion: null,
    driveModifiedTime: null,
    source: 'initial_bootstrap',
  });

  const loaded = await loadBaseSnapshot('uid-unknown', 'dev-unknown');
  assert.deepEqual(loaded?.payload.data.unknownFields, { futureModule: ['x', 'y'] });
  assert.deepEqual(loaded?.payload.unknownRootFields, { futureMeta: { enabled: true } });
});

test('Teste 16 (Segurança) — Rejeição de credenciais sensíveis sem falsos positivos em campos legítimos', async () => {
  resetStorageState();

  const forbiddenFields = [
    'accessToken',
    'refreshToken',
    'authorization',
    'password',
    'apiKey',
    'cookie',
    'privateKey',
    'clientSecret',
  ];

  const basePayload = await createValidBackupPayload('sec');

  for (const fieldName of forbiddenFields) {
    const payloadWithSecret = structuredClone(basePayload);
    payloadWithSecret.unknownRootFields = { [fieldName]: 'valor-sensivel-teste' };

    await assert.rejects(
      () =>
        saveBaseSnapshot({
          firebaseUid: 'uid-sec',
          deviceId: 'dev-sec',
          schemaVersion: '2.3',
          payload: payloadWithSecret,
          payloadSha256: payloadWithSecret.integrity!.sha256,
          driveFileId: null,
          driveRevisionId: null,
          driveVersion: null,
          driveModifiedTime: null,
          source: 'drive_sync',
        }),
      (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'security_violation',
      `Campo sensível "${fieldName}" deveria ter sido rejeitado.`
    );
  }

  const payloadWithExcludedKey = structuredClone(basePayload);
  payloadWithExcludedKey.data.localStorage['transpetro_google_drive_oauth_token_v1'] = {
    refreshToken: 'secret',
  };

  await assert.rejects(
    () =>
      saveBaseSnapshot({
        firebaseUid: 'uid-sec',
        deviceId: 'dev-sec',
        schemaVersion: '2.3',
        payload: payloadWithExcludedKey,
        payloadSha256: payloadWithExcludedKey.integrity!.sha256,
        driveFileId: null,
        driveRevisionId: null,
        driveVersion: null,
        driveModifiedTime: null,
        source: 'drive_sync',
      }),
    (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'security_violation'
  );

  // Campos legítimos com palavras semelhantes não devem gerar falso positivo
  mockLocalStorage.setItem(
    'transpetro_backup_unknown_fields_v1',
    JSON.stringify({
      author: 'Cesgranrio',
      authorNotes: 'Observações sobre norma API',
      dateKey: '2026-12-01',
      primaryKey: 'tp-01',
      cookiePolicyAccepted: true,
      passwordTopicNote: 'Segurança da informação',
      apiVersion: '2.3',
      privateNotes: 'Resumo privado de estudo',
      tokenBucketSummary: 'Algoritmo de controle de fluxo',
    })
  );
  const legitimateBundle = await generateValidatedBackupAsync();
  legitimateBundle.payload.unknownRootFields = {
    authorName: 'Estudante',
    keySummary: 'Pareto Recursivo',
  };

  // Deve passar na validação de segurança/schema/checksum (parando apenas em idb_unavailable se Node)
  try {
    await saveBaseSnapshot({
      firebaseUid: 'uid-sec-ok',
      deviceId: 'dev-sec-ok',
      schemaVersion: '2.3',
      payload: legitimateBundle.payload,
      payloadSha256: legitimateBundle.payload.integrity!.sha256,
      driveFileId: null,
      driveRevisionId: null,
      driveVersion: null,
      driveModifiedTime: null,
      source: 'initial_bootstrap',
    });
  } catch (err: unknown) {
    assert.ok(
      err instanceof SyncBaseStorageError && err.code === 'idb_unavailable',
      `Campos legítimos não deveriam falhar na validação de segurança: ${String(err)}`
    );
  }
});

test('Teste 17 (Ciclo de Vida) — Conexão tardia após onblocked é fechada imediatamente (não vaza)', async () => {
  resetStorageState();
  if (isIndexedDbAvailable()) {
    // Em navegador real, este caso específico de corrida de onblocked + onsuccess tardio é testado com stub isolado apenas fora do navegador.
    return;
  }

  let closedCount = 0;
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    close: () => {
      closedCount += 1;
    },
    onversionchange: null as any,
  };
  const fakeRequest: any = {
    result: fakeDb,
    error: null,
    onupgradeneeded: null,
    onblocked: null,
    onerror: null,
    onsuccess: null,
  };

  (globalThis as any).indexedDB = {
    open: () => {
      queueMicrotask(() => {
        fakeRequest.onblocked?.(new Event('blocked'));
        // Simula onsuccess disparando tardiamente após a Promise já ter sido rejeitada
        queueMicrotask(() => {
          fakeRequest.onsuccess?.(new Event('success'));
        });
      });
      return fakeRequest;
    },
  };

  try {
    await assert.rejects(
      () => loadBaseSnapshot('uid-blocked', 'dev-blocked'),
      (err: unknown) => err instanceof SyncBaseStorageError && err.code === 'storage_error'
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(closedCount, 1);
  } finally {
    delete (globalThis as any).indexedDB;
  }
});

