/**
 * Cliente Google Drive API v3 — PETROBRAS PARETO RECURSIVO
 * - Opera exclusivamente com o escopo mínimo `https://www.googleapis.com/auth/drive.file`
 * - Nunca persiste tokens OAuth (recebe Bearer token em memória por chamada)
 * - Utiliza um único arquivo visível no Drive do usuário (`Petrobras_Enfase_Operacao_Jr.json`)
 * - Não utiliza `appDataFolder` e não cria arquivos auxiliares/tombstones
 * - Suporta migração segura de nome por atualização exclusiva de metadados (preservando File ID e conteúdo)
 * - Implementa detecção de duplicatas e verificação de revisão pré/pós-gravação
 *   (Google Drive API v3 não garante atomicidade condicional absoluta via If-Match/ETag)
 */

import { BACKUP_FILE_NAME, LEGACY_DRIVE_BACKUP_FILE_NAME } from '../utils/backupRegistry';

export const DRIVE_API_BASE_URL = 'https://www.googleapis.com/drive/v3';
export const DRIVE_UPLOAD_BASE_URL = 'https://www.googleapis.com/upload/drive/v3';

export interface DriveUserIdentity {
  emailAddress: string | null;
  displayName: string | null;
  permissionId: string | null;
}

export interface DriveFileMetadata {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string | null;
  version: string | null;
  headRevisionId: string | null;
  size: number | null;
  md5Checksum: string | null;
  trashed: boolean;
}

export interface DriveFileRevisionSnapshot {
  fileId: string;
  version: string | null;
  headRevisionId: string | null;
  modifiedTime: string | null;
  md5Checksum: string | null;
}

export interface DriveLocateResult {
  status: 'missing' | 'found' | 'duplicates';
  file: DriveFileMetadata | null;
  duplicates: DriveFileMetadata[];
}

export type DriveMigrationLocateSituation =
  | 'only_official'
  | 'only_legacy'
  | 'neither'
  | 'both_exist'
  | 'duplicates_official'
  | 'duplicates_legacy';

export interface DriveMigrationLocateResult {
  situation: DriveMigrationLocateSituation;
  officialFile: DriveFileMetadata | null;
  legacyFile: DriveFileMetadata | null;
  duplicates: DriveFileMetadata[];
}

export type DriveServiceErrorCode =
  | 'auth_expired'
  | 'insufficient_scope'
  | 'forbidden'
  | 'drive_quota_exceeded'
  | 'not_found'
  | 'duplicate_files'
  | 'concurrent_modification'
  | 'account_mismatch'
  | 'rate_limited'
  | 'server_error'
  | 'offline'
  | 'network_error'
  | 'invalid_response'
  | 'invalid_argument';

export class DriveServiceError extends Error {
  readonly code: DriveServiceErrorCode;
  readonly httpStatus?: number;
  readonly recoverable: boolean;
  readonly details?: unknown;

  constructor(
    code: DriveServiceErrorCode,
    message: string,
    options?: {
      httpStatus?: number;
      recoverable?: boolean;
      details?: unknown;
    }
  ) {
    super(message);
    this.name = 'DriveServiceError';
    this.code = code;
    this.httpStatus = options?.httpStatus;
    this.recoverable = options?.recoverable ?? true;
    this.details = options?.details;
  }
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function getDefaultFetch(customFetch?: FetchLike): FetchLike {
  if (customFetch) return customFetch;
  if (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function') {
    return globalThis.fetch.bind(globalThis);
  }
  throw new DriveServiceError(
    'network_error',
    'API fetch indisponível neste ambiente para comunicação com o Google Drive.'
  );
}

function assertToken(accessToken: string | null | undefined): string {
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
    throw new DriveServiceError(
      'auth_expired',
      'Token de acesso do Google Drive ausente em memória. Reconecte sua conta Google.',
      { httpStatus: 401, recoverable: true }
    );
  }
  return accessToken.trim();
}

function isBrowserOffline(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  } catch {
    return false;
  }
}

function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function normalizeDriveMetadata(raw: unknown): DriveFileMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DriveServiceError(
      'invalid_response',
      'Metadados de arquivo retornados pelo Google Drive são inválidos.'
    );
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!id) {
    throw new DriveServiceError(
      'invalid_response',
      'Resposta do Google Drive sem identificador "id" de arquivo.'
    );
  }

  const parsedSize =
    obj.size !== undefined && obj.size !== null && obj.size !== ''
      ? Number(obj.size)
      : null;

  return {
    id,
    name: typeof obj.name === 'string' ? obj.name : BACKUP_FILE_NAME,
    mimeType: typeof obj.mimeType === 'string' ? obj.mimeType : 'application/json',
    modifiedTime: typeof obj.modifiedTime === 'string' && obj.modifiedTime.trim() ? obj.modifiedTime.trim() : null,
    version:
      obj.version !== undefined && obj.version !== null && String(obj.version).trim() !== ''
        ? String(obj.version).trim()
        : null,
    headRevisionId:
      typeof obj.headRevisionId === 'string' && obj.headRevisionId.trim()
        ? obj.headRevisionId.trim()
        : null,
    size: parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null,
    md5Checksum:
      typeof obj.md5Checksum === 'string' && obj.md5Checksum.trim()
        ? obj.md5Checksum.trim()
        : null,
    trashed: Boolean(obj.trashed),
  };
}

export function extractRevisionSnapshot(meta: DriveFileMetadata): DriveFileRevisionSnapshot {
  return {
    fileId: meta.id,
    version: meta.version,
    headRevisionId: meta.headRevisionId,
    modifiedTime: meta.modifiedTime,
    md5Checksum: meta.md5Checksum,
  };
}

export function hasRevisionDiverged(
  expected: DriveFileRevisionSnapshot,
  current: DriveFileMetadata
): boolean {
  if (expected.fileId !== current.id) return true;
  if (
    expected.headRevisionId !== null &&
    current.headRevisionId !== null &&
    expected.headRevisionId !== current.headRevisionId
  ) {
    return true;
  }
  if (
    expected.version !== null &&
    current.version !== null &&
    expected.version !== current.version
  ) {
    return true;
  }
  if (
    expected.modifiedTime !== null &&
    current.modifiedTime !== null &&
    expected.modifiedTime !== current.modifiedTime
  ) {
    return true;
  }
  if (
    expected.md5Checksum !== null &&
    current.md5Checksum !== null &&
    expected.md5Checksum !== current.md5Checksum
  ) {
    return true;
  }
  return false;
}

async function parseDriveErrorBody(response: Response): Promise<{
  reason: string;
  message: string;
}> {
  try {
    const text = await response.text();
    if (!text) {
      return { reason: '', message: response.statusText || `HTTP ${response.status}` };
    }
    try {
      const parsed = JSON.parse(text) as {
        error?: {
          message?: string;
          errors?: Array<{ reason?: string; message?: string }>;
        };
      };
      const reason = parsed?.error?.errors?.[0]?.reason || '';
      const message =
        parsed?.error?.message ||
        parsed?.error?.errors?.[0]?.message ||
        response.statusText ||
        `HTTP ${response.status}`;
      return { reason, message };
    } catch {
      return { reason: '', message: text.slice(0, 240) };
    }
  } catch {
    return { reason: '', message: response.statusText || `HTTP ${response.status}` };
  }
}

async function performDriveFetch(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  options?: { onAuthExpired?: () => void }
): Promise<Response> {
  if (isBrowserOffline()) {
    throw new DriveServiceError(
      'offline',
      'Você está offline. Conecte-se à internet para sincronizar com o Google Drive.',
      { recoverable: true }
    );
  }

  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch (err: any) {
    throw new DriveServiceError(
      'network_error',
      `Falha de rede ao acessar o Google Drive (${err?.message || 'erro de conexão'}).`,
      { recoverable: true, details: err }
    );
  }

  if (response.ok) {
    return response;
  }

  const { reason, message } = await parseDriveErrorBody(response);

  if (response.status === 401) {
    options?.onAuthExpired?.();
    throw new DriveServiceError(
      'auth_expired',
      'A autorização do Google Drive expirou ou foi revogada. Reconecte sua conta Google e tente novamente.',
      { httpStatus: 401, recoverable: true, details: { reason, message } }
    );
  }

  if (response.status === 403) {
    if (reason === 'insufficientPermissions' || /insufficient/i.test(message)) {
      throw new DriveServiceError(
        'insufficient_scope',
        'Permissão insuficiente para acessar o arquivo no Google Drive. Reconecte autorizando o acesso solicitado.',
        { httpStatus: 403, recoverable: true, details: { reason, message } }
      );
    }
    if (reason === 'storageQuotaExceeded' || /quota/i.test(message)) {
      throw new DriveServiceError(
        'drive_quota_exceeded',
        'Armazenamento do Google Drive sem espaço disponível para gravar o backup.',
        { httpStatus: 403, recoverable: true, details: { reason, message } }
      );
    }
    throw new DriveServiceError(
      'forbidden',
      `Acesso negado pelo Google Drive (${message}).`,
      { httpStatus: 403, recoverable: true, details: { reason, message } }
    );
  }

  if (response.status === 404) {
    throw new DriveServiceError(
      'not_found',
      'O arquivo no Google Drive não foi encontrado (pode ter sido removido ou movido para a lixeira).',
      { httpStatus: 404, recoverable: true, details: { reason, message } }
    );
  }

  if (response.status === 429) {
    throw new DriveServiceError(
      'rate_limited',
      'Limite temporário de requisições ao Google Drive atingido. Aguarde alguns instantes e tente novamente.',
      { httpStatus: 429, recoverable: true, details: { reason, message } }
    );
  }

  if (response.status >= 500) {
    throw new DriveServiceError(
      'server_error',
      `Erro temporário nos servidores do Google Drive (HTTP ${response.status}). Tente novamente em instantes.`,
      { httpStatus: response.status, recoverable: true, details: { reason, message } }
    );
  }

  throw new DriveServiceError(
    'invalid_response',
    `Erro inesperado do Google Drive (HTTP ${response.status}): ${message}`,
    { httpStatus: response.status, recoverable: true, details: { reason, message } }
  );
}

function buildMultipartRelatedBody(
  metadata: Record<string, unknown>,
  jsonContent: string
): { contentType: string; body: string } {
  const boundary = `petro_pareto_sync_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 10)}`;

  const delimiter = `--${boundary}\r\n`;
  const closeDelimiter = `\r\n--${boundary}--`;

  const body =
    delimiter +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) +
    '\r\n' +
    delimiter +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    jsonContent +
    closeDelimiter;

  return {
    contentType: `multipart/related; boundary=${boundary}`,
    body,
  };
}

export interface GoogleDriveClientOptions {
  fetchImpl?: FetchLike;
  onAuthExpired?: () => void;
}

export function createGoogleDriveClient(clientOptions?: GoogleDriveClientOptions) {
  const fetchImpl = getDefaultFetch(clientOptions?.fetchImpl);
  const onAuthExpired = clientOptions?.onAuthExpired;

  async function verifyGoogleAccountIdentity(
    accessToken: string,
    expectedEmail?: string | null
  ): Promise<DriveUserIdentity> {
    const token = assertToken(accessToken);
    const url = `${DRIVE_API_BASE_URL}/about?fields=${encodeURIComponent(
      'user(displayName,emailAddress,permissionId)'
    )}`;

    const res = await performDriveFetch(
      fetchImpl,
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      { onAuthExpired }
    );

    const data = (await res.json()) as {
      user?: {
        displayName?: string;
        emailAddress?: string;
        permissionId?: string;
      };
    };

    if (!data || !data.user || typeof data.user !== 'object') {
      throw new DriveServiceError(
        'invalid_response',
        'Não foi possível confirmar a identidade da conta Google vinculada ao Drive.'
      );
    }

    const identity: DriveUserIdentity = {
      emailAddress:
        typeof data.user.emailAddress === 'string' && data.user.emailAddress.trim()
          ? data.user.emailAddress.trim()
          : null,
      displayName:
        typeof data.user.displayName === 'string' && data.user.displayName.trim()
          ? data.user.displayName.trim()
          : null,
      permissionId:
        typeof data.user.permissionId === 'string' && data.user.permissionId.trim()
          ? data.user.permissionId.trim()
          : null,
    };

    if (
      expectedEmail &&
      identity.emailAddress &&
      expectedEmail.trim().toLowerCase() !== identity.emailAddress.toLowerCase()
    ) {
      throw new DriveServiceError(
        'account_mismatch',
        `A conta autorizada no Google Drive (${identity.emailAddress}) diverge da conta conectada (${expectedEmail}). Saia e reconecte utilizando a mesma conta Google.`,
        {
          recoverable: true,
          details: {
            expectedEmail,
            driveEmail: identity.emailAddress,
          },
        }
      );
    }

    return identity;
  }

  async function locateBackupFile(
    accessToken: string,
    fileName = BACKUP_FILE_NAME
  ): Promise<DriveLocateResult> {
    const token = assertToken(accessToken);
    const escaped = escapeDriveQueryLiteral(fileName);
    const query = `name='${escaped}' and trashed=false`;
    const fields = 'files(id,name,mimeType,modifiedTime,version,headRevisionId,size,md5Checksum,trashed)';
    const url = `${DRIVE_API_BASE_URL}/files?q=${encodeURIComponent(
      query
    )}&spaces=drive&fields=${encodeURIComponent(fields)}&pageSize=20`;

    const res = await performDriveFetch(
      fetchImpl,
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      { onAuthExpired }
    );

    const data = (await res.json()) as { files?: unknown[] };
    if (!data || !Array.isArray(data.files)) {
      throw new DriveServiceError(
        'invalid_response',
        'Resposta inválida ao pesquisar o arquivo de backup no Google Drive.'
      );
    }

    const activeFiles = data.files
      .map((item) => normalizeDriveMetadata(item))
      .filter((item) => !item.trashed && item.name === fileName);

    if (activeFiles.length === 0) {
      return { status: 'missing', file: null, duplicates: [] };
    }

    if (activeFiles.length > 1) {
      return { status: 'duplicates', file: null, duplicates: activeFiles };
    }

    return { status: 'found', file: activeFiles[0], duplicates: [] };
  }

  async function getFileMetadata(
    accessToken: string,
    fileId: string
  ): Promise<DriveFileMetadata> {
    const token = assertToken(accessToken);
    if (!fileId || !fileId.trim()) {
      throw new DriveServiceError('invalid_argument', 'ID do arquivo do Google Drive inválido.');
    }
    const fields = 'id,name,mimeType,modifiedTime,version,headRevisionId,size,md5Checksum,trashed';
    const url = `${DRIVE_API_BASE_URL}/files/${encodeURIComponent(
      fileId.trim()
    )}?fields=${encodeURIComponent(fields)}`;

    const res = await performDriveFetch(
      fetchImpl,
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      { onAuthExpired }
    );

    const meta = normalizeDriveMetadata(await res.json());
    if (meta.trashed) {
      throw new DriveServiceError(
        'not_found',
        'O arquivo no Google Drive foi movido para a lixeira.',
        { httpStatus: 404, recoverable: true }
      );
    }
    return meta;
  }

  async function downloadBackupFileContent(
    accessToken: string,
    fileId: string
  ): Promise<string> {
    const token = assertToken(accessToken);
    if (!fileId || !fileId.trim()) {
      throw new DriveServiceError('invalid_argument', 'ID do arquivo do Google Drive inválido.');
    }

    const url = `${DRIVE_API_BASE_URL}/files/${encodeURIComponent(fileId.trim())}?alt=media`;
    const res = await performDriveFetch(
      fetchImpl,
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      { onAuthExpired }
    );

    return res.text();
  }

  async function createBackupFile(
    accessToken: string,
    params: {
      fileName?: string;
      jsonContent: string;
    }
  ): Promise<DriveFileMetadata> {
    const token = assertToken(accessToken);
    const fileName = params.fileName || BACKUP_FILE_NAME;

    // Verificação prévia obrigatória para evitar duplicação concorrente
    const preCheck = await locateBackupFile(token, fileName);
    if (preCheck.status === 'duplicates') {
      throw new DriveServiceError(
        'duplicate_files',
        `Foram encontrados ${preCheck.duplicates.length} arquivos "${fileName}" no Google Drive. Remova ou renomeie as cópias excedentes antes de continuar.`,
        { details: preCheck.duplicates }
      );
    }
    if (preCheck.status === 'found' && preCheck.file) {
      throw new DriveServiceError(
        'concurrent_modification',
        `Outro dispositivo criou "${fileName}" no Google Drive antes da gravação. Execute a sincronização novamente para mesclar com segurança.`,
        { details: preCheck.file }
      );
    }

    const fields = 'id,name,mimeType,modifiedTime,version,headRevisionId,size,md5Checksum,trashed';
    const url = `${DRIVE_UPLOAD_BASE_URL}/files?uploadType=multipart&fields=${encodeURIComponent(
      fields
    )}`;

    const { contentType, body } = buildMultipartRelatedBody(
      {
        name: fileName,
        mimeType: 'application/json',
        description: 'Backup completo sincronizado — PETROBRAS PARETO RECURSIVO',
      },
      params.jsonContent
    );

    const res = await performDriveFetch(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
        },
        body,
      },
      { onAuthExpired }
    );

    return normalizeDriveMetadata(await res.json());
  }

  async function updateBackupFile(
    accessToken: string,
    params: {
      fileId: string;
      jsonContent: string;
      expectedRevision: DriveFileRevisionSnapshot;
    }
  ): Promise<DriveFileMetadata> {
    const token = assertToken(accessToken);
    if (!params.fileId || !params.fileId.trim()) {
      throw new DriveServiceError('invalid_argument', 'ID do arquivo remoto ausente para atualização.');
    }

    // Verificação pré-gravação obrigatória: comparar revisão atual no Drive com a lida no início do sync
    const latestMeta = await getFileMetadata(token, params.fileId);
    if (hasRevisionDiverged(params.expectedRevision, latestMeta)) {
      throw new DriveServiceError(
        'concurrent_modification',
        'O arquivo remoto no Google Drive foi modificado por outro dispositivo após o início desta sincronização. A gravação foi interrompida para evitar sobrescrita silenciosa; inicie nova leitura e mesclagem.',
        {
          recoverable: true,
          details: {
            expected: params.expectedRevision,
            current: extractRevisionSnapshot(latestMeta),
          },
        }
      );
    }

    const fields = 'id,name,mimeType,modifiedTime,version,headRevisionId,size,md5Checksum,trashed';
    const url = `${DRIVE_UPLOAD_BASE_URL}/files/${encodeURIComponent(
      params.fileId.trim()
    )}?uploadType=multipart&fields=${encodeURIComponent(fields)}`;

    const { contentType, body } = buildMultipartRelatedBody(
      {
        mimeType: 'application/json',
      },
      params.jsonContent
    );

    const res = await performDriveFetch(
      fetchImpl,
      url,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
        },
        body,
      },
      { onAuthExpired }
    );

    return normalizeDriveMetadata(await res.json());
  }

  /**
   * Busca primeiro o arquivo oficial (`BACKUP_FILE_NAME`) e, exclusivamente para
   * detecção de migração e compatibilidade, verifica se existe arquivo com o nome antigo.
   */
  async function locateBackupAndLegacyFiles(
    accessToken: string
  ): Promise<DriveMigrationLocateResult> {
    const officialRes = await locateBackupFile(accessToken, BACKUP_FILE_NAME);
    if (officialRes.status === 'duplicates') {
      return {
        situation: 'duplicates_official',
        officialFile: null,
        legacyFile: null,
        duplicates: officialRes.duplicates,
      };
    }

    const legacyRes = await locateBackupFile(accessToken, LEGACY_DRIVE_BACKUP_FILE_NAME);
    if (legacyRes.status === 'duplicates') {
      return {
        situation: 'duplicates_legacy',
        officialFile: null,
        legacyFile: null,
        duplicates: legacyRes.duplicates,
      };
    }

    if (officialRes.status === 'found' && legacyRes.status === 'found') {
      return {
        situation: 'both_exist',
        officialFile: officialRes.file,
        legacyFile: legacyRes.file,
        duplicates: [],
      };
    }

    if (officialRes.status === 'missing' && legacyRes.status === 'found') {
      return {
        situation: 'only_legacy',
        officialFile: null,
        legacyFile: legacyRes.file,
        duplicates: [],
      };
    }

    if (officialRes.status === 'found') {
      return {
        situation: 'only_official',
        officialFile: officialRes.file,
        legacyFile: null,
        duplicates: [],
      };
    }

    return {
      situation: 'neither',
      officialFile: null,
      legacyFile: null,
      duplicates: [],
    };
  }

  /**
   * Atualiza EXCLUSIVAMENTE os metadados (campo `name`) na Google Drive API v3,
   * sem reenviar ou alterar o conteúdo do arquivo e preservando o mesmo File ID.
   */
  async function renameBackupFileMetadata(
    accessToken: string,
    params: {
      fileId: string;
      newName?: string;
      expectedRevision?: DriveFileRevisionSnapshot;
    }
  ): Promise<DriveFileMetadata> {
    const token = assertToken(accessToken);
    const trimmedId = typeof params.fileId === 'string' ? params.fileId.trim() : '';
    if (!trimmedId) {
      throw new DriveServiceError(
        'invalid_argument',
        'ID do arquivo remoto ausente para renomeação de metadados.'
      );
    }

    const targetName = (params.newName || BACKUP_FILE_NAME).trim();
    if (!targetName) {
      throw new DriveServiceError(
        'invalid_argument',
        'Novo nome de arquivo inválido para renomeação.'
      );
    }

    // 1. Verificar revisão atual antes de alterar metadados
    const currentMeta = await getFileMetadata(token, trimmedId);
    if (
      params.expectedRevision &&
      hasRevisionDiverged(params.expectedRevision, currentMeta)
    ) {
      throw new DriveServiceError(
        'concurrent_modification',
        'O arquivo no Google Drive foi modificado externamente antes da renomeação. Nenhum arquivo foi alterado ou criado; tente novamente.',
        {
          recoverable: true,
          details: {
            expected: params.expectedRevision,
            current: extractRevisionSnapshot(currentMeta),
          },
        }
      );
    }

    // 2. Garantir que não exista outro arquivo com o nome de destino
    const collisionCheck = await locateBackupFile(token, targetName);
    if (collisionCheck.status === 'duplicates') {
      throw new DriveServiceError(
        'duplicate_files',
        `Existem ${collisionCheck.duplicates.length} arquivos "${targetName}" no Google Drive. A renomeação foi interrompida para evitar colisão.`,
        { recoverable: true, details: collisionCheck.duplicates }
      );
    }
    if (collisionCheck.status === 'found' && collisionCheck.file && collisionCheck.file.id !== trimmedId) {
      throw new DriveServiceError(
        'duplicate_files',
        `Já existe outro arquivo "${targetName}" (ID: ${collisionCheck.file.id}) no Google Drive. Nenhum arquivo foi sobrescrito ou excluído.`,
        { recoverable: true, details: collisionCheck.file }
      );
    }

    // 3. PATCH somente metadados (/drive/v3/files/{fileId}, sem /upload)
    const fields = 'id,name,mimeType,modifiedTime,version,headRevisionId,size,md5Checksum,trashed';
    const url = `${DRIVE_API_BASE_URL}/files/${encodeURIComponent(
      trimmedId
    )}?fields=${encodeURIComponent(fields)}`;

    const res = await performDriveFetch(
      fetchImpl,
      url,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({
          name: targetName,
        }),
      },
      { onAuthExpired }
    );

    const renamedMeta = normalizeDriveMetadata(await res.json());
    if (renamedMeta.id !== trimmedId) {
      throw new DriveServiceError(
        'invalid_response',
        `Divergência inesperada de File ID após renomeação (esperado ${trimmedId}, retornado ${renamedMeta.id}).`
      );
    }
    if (renamedMeta.name !== targetName) {
      throw new DriveServiceError(
        'invalid_response',
        `O nome retornado pelo Google Drive após renomeação ("${renamedMeta.name}") difere do nome oficial esperado ("${targetName}").`
      );
    }

    return renamedMeta;
  }

  return {
    verifyGoogleAccountIdentity,
    locateBackupFile,
    locateBackupAndLegacyFiles,
    getFileMetadata,
    downloadBackupFileContent,
    createBackupFile,
    updateBackupFile,
    renameBackupFileMetadata,
  };
}

export type GoogleDriveClient = ReturnType<typeof createGoogleDriveClient>;
