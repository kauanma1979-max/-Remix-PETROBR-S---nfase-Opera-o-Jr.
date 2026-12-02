import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKUP_APP_NAME,
  BACKUP_FILE_NAME,
  BACKUP_MODULES_REGISTRY,
  BACKUP_SCHEMA_VERSION,
  STORAGE_KEYS,
} from '../src/utils/backupRegistry';
import type { CompleteBackupPayload } from '../src/utils/backupMigration';
import {
  buildIntegrityCanonicalTarget,
  computeSha256Hex,
  computeSyncDigest,
  validateBackupPayloadStructure,
  verifyChecksumIntegrity,
} from '../src/utils/backupValidator';
import { inspectBackupFromJsonString } from '../src/utils/backupRestoreService';
import { SyncBaseStorageError, type SyncBaseSnapshotRecord } from '../src/utils/syncBaseStorage';
import { applyConflictResolutions } from '../src/utils/syncConflictResolution';
import {
  createUidWorkspaceManager,
  WORKSPACE_META_STORAGE_KEY,
  type UidWorkspaceVaultRecord,
} from '../src/utils/uidWorkspaceService';
import {
  createGoogleDriveClient,
  DriveServiceError,
  type DriveFileMetadata,
} from '../src/services/googleDriveService';
import {
  finalizeSyncWithResolvedConflicts,
  runGoogleDriveSync,
  type SyncOrchestratorDeps,
} from '../src/services/googleDriveSyncOrchestrator';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}

interface FixtureOverrides {
  edital?: Record<string, any>;
  errors?: any[];
  customMaterials?: Record<string, any>;
  materialLinks?: any[];
  scheduleNotes?: Record<string, string>;
  focusLogs?: any[];
  completedDays?: string[];
  bancaNotes?: Record<string, any>;
  activeTab?: string | null;
}

async function createV23Payload(overrides: FixtureOverrides = {}): Promise<CompleteBackupPayload> {
  const modulesData: Record<string, unknown> = {
    edital_verticalizado: overrides.edital ?? {},
    caderno_erros: overrides.errors ?? [],
    caderno_areas_custom: {},
    material_estudo_custom: overrides.customMaterials ?? {},
    material_links: overrides.materialLinks ?? [],
    cronograma_notas: overrides.scheduleNotes ?? {},
    foco_logs: overrides.focusLogs ?? [],
    pomodoro_ativo: null,
    retomada_estudo: null,
  };

  const settingsData: Record<string, unknown> = {
    [STORAGE_KEYS.ERROR_NOTEBOOK_CUSTOMIZED]: null,
    [STORAGE_KEYS.ERROR_NOTEBOOK_SIMULATOR]: null,
    [STORAGE_KEYS.CALENDAR_SELECTED_DATE]: null,
    [STORAGE_KEYS.VERTICAL_FILTER_MACRO]: null,
    [STORAGE_KEYS.VERTICAL_FILTER_ORIGEM]: null,
    [STORAGE_KEYS.VERTICAL_FILTER_PRIORIDADE]: null,
    [STORAGE_KEYS.VERTICAL_FILTER_STATUS]: null,
    [STORAGE_KEYS.MATERIAL_SELECTED_MODULO]: null,
    [STORAGE_KEYS.ACTIVE_TAB]: overrides.activeTab ?? null,
  };

  const legacyData: Record<string, unknown> = {
    legado_completed_days: overrides.completedDays ?? [],
    legado_completed_blocks: [],
    legado_banca_notes: overrides.bancaNotes ?? {},
  };

  const localStorageMap: Record<string, unknown> = {};
  const recordCounts: Record<string, number> = {};

  for (const mod of BACKUP_MODULES_REGISTRY) {
    let val: unknown;
    if (mod.category === 'data') val = modulesData[mod.id];
    else if (mod.category === 'settings') val = settingsData[mod.primaryKey];
    else val = legacyData[mod.id];

    recordCounts[mod.id] = mod.countRecords(val);
    if (mod.isRawString) {
      if (typeof val === 'string' && val.trim() !== '') localStorageMap[mod.primaryKey] = val;
    } else if (
      mod.id === 'pomodoro_ativo' ||
      mod.id === 'retomada_estudo' ||
      mod.id === 'caderno_simulador'
    ) {
      if (val !== null && val !== undefined) localStorageMap[mod.primaryKey] = val;
    } else {
      localStorageMap[mod.primaryKey] = val;
    }
  }

  const registeredIds = BACKUP_MODULES_REGISTRY.map((m) => m.id);
  const totalRecords = Object.values(recordCounts).reduce((a, b) => a + b, 0);
  const nowIso = '2026-12-02T12:00:00.000Z';

  const payload: CompleteBackupPayload = {
    version: BACKUP_SCHEMA_VERSION,
    app: BACKUP_APP_NAME,
    exportTimestamp: nowIso,
    exportDateFormatted: '02/12/2026, 12:00:00',
    metadata: {
      application: BACKUP_APP_NAME,
      backupVersion: BACKUP_SCHEMA_VERSION,
      createdAt: nowIso,
      createdAtFormatted: '02/12/2026, 12:00:00',
      applicationVersion: '2027.1',
      format: 'complete-backup',
      complete: true,
    },
    manifest: {
      modules: registeredIds,
      registeredModules: registeredIds,
      storageSources: ['localStorage', 'sessionStorage', 'indexedDB'],
      exportedKeys: Object.keys(localStorageMap).sort(),
      unregisteredKeys: [],
      recordCounts,
      totalRecords,
      validation: { valid: true, complete: true, warnings: [], errors: [] },
    },
    data: {
      localStorage: localStorageMap,
      sessionStorage: {},
      indexedDB: {},
      modules: modulesData,
      settings: settingsData,
      legacy: legacyData,
      completedDays: legacyData.legado_completed_days as string[],
      completedBlocks: [],
      errorNotebook: modulesData.caderno_erros as any[],
      verticalSyllabusProgress: modulesData.edital_verticalizado as Record<string, any>,
      customMaterials: modulesData.material_estudo_custom as Record<string, any>,
      materialLinks: modulesData.material_links as any[],
      scheduleDayNotes: modulesData.cronograma_notas as Record<string, string>,
      bancaNotes: legacyData.legado_banca_notes as Record<string, any>,
      pomodoroFocusLogs: modulesData.foco_logs as any[],
      pomodoroActiveState: null,
      studyResumeState: null,
      otherStorageKeys: {},
    },
  };

  const canonical = buildIntegrityCanonicalTarget(payload);
  payload.integrity = {
    algorithm: 'SHA-256',
    sha256: await computeSha256Hex(canonical),
    syncDigest: computeSyncDigest(canonical),
    sizeBytes: JSON.stringify(payload).length,
  };
  const report = validateBackupPayloadStructure(payload, recordCounts, Object.keys(localStorageMap).length);
  payload.metadata.complete = report.complete;
  payload.manifest.validation = {
    valid: report.valid,
    complete: report.complete,
    warnings: report.warnings,
    errors: report.errors,
  };
  return payload;
}

interface MockDriveServerState {
  driveEmail: string;
  files: Array<{ meta: DriveFileMetadata; content: string }>;
  nextVersion: number;
  forceAuth401?: boolean;
  force403Reason?: string;
  forceUpload500?: boolean;
  forceRenameFail500?: boolean;
  tamperRevisionBeforeUpdate?: boolean;
  tamperContentAfterUpload?: boolean;
  tamperContentOnRename?: boolean;
  createCount: number;
  patchCount: number;
  metadataPatchCount: number;
  searchQueries: string[];
}

function extractMultipartJsonBody(rawBody: string): { metadata: any; jsonContent: string } {
  const boundaryMatch = rawBody.match(/^--([^\r\n]+)\r\n/);
  assert.ok(boundaryMatch, 'Multipart body deve iniciar com boundary');
  const boundary = boundaryMatch[1];
  const parts = rawBody.split(`--${boundary}`).slice(1, -1);
  assert.equal(parts.length, 2, 'Multipart body deve conter 2 partes (metadata + content)');
  const extractPartBody = (part: string) => {
    const idx = part.indexOf('\r\n\r\n');
    assert.ok(idx !== -1);
    return part.slice(idx + 4).replace(/\r\n$/, '');
  };
  return {
    metadata: JSON.parse(extractPartBody(parts[0])),
    jsonContent: extractPartBody(parts[1]),
  };
}

function createMockDriveServer(initial?: Partial<MockDriveServerState>): {
  state: MockDriveServerState;
  fetchImpl: typeof fetch;
} {
  const state: MockDriveServerState = {
    driveEmail: initial?.driveEmail ?? 'aluno@petro.test',
    files: initial?.files ? initial.files.map((f) => ({ meta: { ...f.meta }, content: f.content })) : [],
    nextVersion: initial?.nextVersion ?? 2,
    forceAuth401: initial?.forceAuth401,
    force403Reason: initial?.force403Reason,
    forceUpload500: initial?.forceUpload500,
    forceRenameFail500: initial?.forceRenameFail500,
    tamperRevisionBeforeUpdate: initial?.tamperRevisionBeforeUpdate,
    tamperContentAfterUpload: initial?.tamperContentAfterUpload,
    tamperContentOnRename: initial?.tamperContentOnRename,
    createCount: 0,
    patchCount: 0,
    metadataPatchCount: 0,
    searchQueries: [],
  };

  const jsonRes = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const url = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();

    if (state.forceAuth401) {
      return jsonRes({ error: { message: 'Invalid Credentials' } }, 401);
    }
    if (state.force403Reason) {
      return jsonRes(
        {
          error: {
            message: state.force403Reason,
            errors: [{ reason: state.force403Reason, message: state.force403Reason }],
          },
        },
        403
      );
    }

    // /drive/v3/about
    if (url.pathname === '/drive/v3/about' && method === 'GET') {
      return jsonRes({
        user: {
          emailAddress: state.driveEmail,
          displayName: 'Aluno Teste',
          permissionId: 'perm-1',
        },
      });
    }

    // /drive/v3/files (list)
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      state.searchQueries.push(q);
      const nameMatch = q.match(/name='([^']+)'/);
      const filtered = state.files.filter((f) => {
        if (f.meta.trashed) return false;
        if (nameMatch && f.meta.name !== nameMatch[1]) return false;
        return true;
      });
      return jsonRes({
        files: filtered.map((f) => f.meta),
      });
    }

    // /drive/v3/files/:id (metadata-only PATCH rename)
    if (url.pathname.startsWith('/drive/v3/files/') && method === 'PATCH') {
      if (state.forceRenameFail500 || state.forceUpload500) {
        return jsonRes({ error: { message: 'Rename Metadata Error' } }, 500);
      }
      const id = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length));
      const found = state.files.find((f) => f.meta.id === id && !f.meta.trashed);
      if (!found) {
        return jsonRes({ error: { message: 'File not found' } }, 404);
      }
      const bodyJson = JSON.parse(String(init?.body || '{}')) as { name?: string };
      if (typeof bodyJson.name !== 'string' || !bodyJson.name.trim()) {
        return jsonRes({ error: { message: 'Invalid name' } }, 400);
      }
      const ver = state.nextVersion++;
      found.meta = {
        ...found.meta,
        name: bodyJson.name,
        modifiedTime: new Date(1796212800000 + ver * 1000).toISOString(),
        version: String(ver),
        headRevisionId: `rev-${ver}`,
      };
      if (state.tamperContentOnRename) {
        found.content = `${found.content}\n`;
      }
      state.metadataPatchCount += 1;
      return jsonRes(found.meta);
    }

    // /drive/v3/files/:id (content or metadata)
    if (url.pathname.startsWith('/drive/v3/files/') && method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length));
      const found = state.files.find((f) => f.meta.id === id && !f.meta.trashed);
      if (!found) {
        return jsonRes({ error: { message: 'File not found' } }, 404);
      }
      if (url.searchParams.get('alt') === 'media') {
        return new Response(found.content, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (state.tamperRevisionBeforeUpdate) {
        found.meta.headRevisionId = `rev-tampered-${Date.now()}`;
        found.meta.version = String(++state.nextVersion);
      }
      return jsonRes(found.meta);
    }

    // /upload/drive/v3/files (create)
    if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
      if (state.forceUpload500) {
        return jsonRes({ error: { message: 'Internal Server Error' } }, 500);
      }
      const { metadata, jsonContent } = extractMultipartJsonBody(String(init?.body || ''));
      const ver = state.nextVersion++;
      const newMeta: DriveFileMetadata = {
        id: `drive-file-${ver}`,
        name: metadata.name || BACKUP_FILE_NAME,
        mimeType: metadata.mimeType || 'application/json',
        modifiedTime: new Date(1796212800000 + ver * 1000).toISOString(),
        version: String(ver),
        headRevisionId: `rev-${ver}`,
        size: jsonContent.length,
        md5Checksum: `md5-${ver}`,
        trashed: false,
      };
      let storedContent = jsonContent;
      if (state.tamperContentAfterUpload) {
        const parsed = JSON.parse(jsonContent);
        parsed.integrity.sha256 = '0'.repeat(64);
        storedContent = JSON.stringify(parsed);
      }
      state.files.push({ meta: newMeta, content: storedContent });
      state.createCount += 1;
      return jsonRes(newMeta);
    }

    // /upload/drive/v3/files/:id (patch)
    if (url.pathname.startsWith('/upload/drive/v3/files/') && method === 'PATCH') {
      if (state.forceUpload500) {
        return jsonRes({ error: { message: 'Backend Error' } }, 500);
      }
      const id = decodeURIComponent(url.pathname.slice('/upload/drive/v3/files/'.length));
      const found = state.files.find((f) => f.meta.id === id && !f.meta.trashed);
      if (!found) {
        return jsonRes({ error: { message: 'File not found' } }, 404);
      }
      const { jsonContent } = extractMultipartJsonBody(String(init?.body || ''));
      const ver = state.nextVersion++;
      found.meta = {
        ...found.meta,
        modifiedTime: new Date(1796212800000 + ver * 1000).toISOString(),
        version: String(ver),
        headRevisionId: `rev-${ver}`,
        size: jsonContent.length,
        md5Checksum: `md5-${ver}`,
      };
      if (state.tamperContentAfterUpload) {
        const parsed = JSON.parse(jsonContent);
        parsed.integrity.sha256 = 'f'.repeat(64);
        found.content = JSON.stringify(parsed);
      } else {
        found.content = jsonContent;
      }
      state.patchCount += 1;
      return jsonRes(found.meta);
    }

    return jsonRes({ error: { message: `Unhandled route ${method} ${url.pathname}` } }, 404);
  };

  return { state, fetchImpl };
}

interface HarnessOptions {
  uid?: string;
  email?: string;
  token?: string | null;
  initialLocal: CompleteBackupPayload;
  initialBase?: SyncBaseSnapshotRecord | null;
  corruptedBaseError?: boolean;
  saveBaseError?: Error | null;
  localRestoreFailure?: boolean;
  server?: ReturnType<typeof createMockDriveServer>;
}

function createSyncHarness(opts: HarnessOptions) {
  const uid = opts.uid ?? 'uid-user-1';
  const email = opts.email ?? 'aluno@petro.test';
  let ramToken: string | null = opts.token === undefined ? 'ram-oauth-token-123' : opts.token;
  let currentLocal = structuredClone(opts.initialLocal);
  let baseRecord: SyncBaseSnapshotRecord | null = opts.initialBase
    ? structuredClone(opts.initialBase)
    : null;
  let applyLocalCalls = 0;
  let saveBaseCalls = 0;
  const storage = new MemoryStorage();
  const vaultMap = new Map<string, UidWorkspaceVaultRecord>();
  let rollbackRecord: UidWorkspaceVaultRecord | null = null;

  const server = opts.server ?? createMockDriveServer({ driveEmail: email });
  const drive = createGoogleDriveClient({
    fetchImpl: server.fetchImpl,
    onAuthExpired: () => {
      ramToken = null;
    },
  });

  const workspace = createUidWorkspaceManager({
    localStorage: storage,
    captureSnapshot: async () => structuredClone(currentLocal),
    applyRestore: (payload) => {
      currentLocal = structuredClone(payload);
      return { success: true, message: 'OK' };
    },
    vaultStore: {
      get: async (k) => vaultMap.get(k) ?? null,
      put: async (rec) => {
        vaultMap.set(rec.uidKey, structuredClone(rec));
      },
      getRollback: async () => rollbackRecord,
      putRollback: async (rec) => {
        rollbackRecord = structuredClone(rec);
      },
    },
  });

  const deps: SyncOrchestratorDeps = {
    getCurrentAuthUser: () => ({
      uid,
      email,
      displayName: 'Aluno Teste',
      photoURL: null,
    }),
    getDriveAccessToken: () => ramToken,
    clearDriveAccessToken: () => {
      ramToken = null;
    },
    drive,
    getOrCreateDeviceId: async () => 'device-test-01',
    loadBase: async (reqUid) => {
      assert.equal(reqUid, uid);
      if (opts.corruptedBaseError) {
        throw new SyncBaseStorageError('corrupted_base', 'Snapshot BASE corrompido no IndexedDB.');
      }
      return baseRecord ? structuredClone(baseRecord) : null;
    },
    saveBase: async (input) => {
      saveBaseCalls += 1;
      if (opts.saveBaseError) {
        throw opts.saveBaseError;
      }
      baseRecord = {
        key: `${input.firebaseUid}::${input.deviceId}`,
        firebaseUid: input.firebaseUid,
        deviceId: input.deviceId,
        schemaVersion: input.schemaVersion,
        payload: structuredClone(input.payload),
        payloadSha256: input.payloadSha256,
        driveFileId: input.driveFileId ?? null,
        driveRevisionId: input.driveRevisionId ?? null,
        driveVersion: input.driveVersion ?? null,
        driveModifiedTime: input.driveModifiedTime ?? null,
        syncedAt: '2026-12-02T12:10:00.000Z',
        updatedAt: '2026-12-02T12:10:00.000Z',
        source: input.source,
      };
      return structuredClone(baseRecord);
    },
    captureLocalBackup: async () => {
      const report = validateBackupPayloadStructure(currentLocal);
      return { payload: structuredClone(currentLocal), report };
    },
    inspectRemoteJson: inspectBackupFromJsonString,
    applyLocalRestore: (payload) => {
      applyLocalCalls += 1;
      if (opts.localRestoreFailure) {
        return {
          success: false,
          message: 'Falha simulada ao gravar no localStorage.',
          restoredKeysCount: 0,
          warnings: [],
          errors: ['Quota excedida simulada'],
          hadRollbackSnapshot: true,
        };
      }
      currentLocal = structuredClone(payload);
      return {
        success: true,
        message: 'Restaurado',
        restoredKeysCount: 10,
        warnings: [],
        errors: [],
        hadRollbackSnapshot: true,
      };
    },
    evaluateUidWorkspace: workspace.evaluateWorkspaceForUid,
    persistUidVault: workspace.persistActiveUidVaultSnapshot,
    getUidSyncStatus: workspace.getUidSyncStatus,
    updateUidSyncStatus: workspace.updateUidSyncStatus,
  };

  return {
    deps,
    server,
    drive,
    workspace,
    storage,
    getToken: () => ramToken,
    setToken: (t: string | null) => {
      ramToken = t;
    },
    getLocal: () => currentLocal,
    setLocal: (p: CompleteBackupPayload) => {
      currentLocal = structuredClone(p);
    },
    getBase: () => baseRecord,
    setBase: (b: SyncBaseSnapshotRecord | null) => {
      baseRecord = b ? structuredClone(b) : null;
    },
    getApplyLocalCalls: () => applyLocalCalls,
    getSaveBaseCalls: () => saveBaseCalls,
  };
}

// 1. Criação do primeiro arquivo remoto (Cenário 5A)
test('01. Criação do primeiro arquivo remoto exige confirmação explícita e verifica SHA-256 antes de gravar BASE', async () => {
  const local = await createV23Payload({
    edital: { 'top-1': { teoria: true, questoes: false, revisao: false, questoesFeitas: 10, questoesAcertos: 8, status: 'em_andamento', notas: 'Revisar P1' } },
  });
  const h = createSyncHarness({ initialLocal: local });

  const firstAttempt = await runGoogleDriveSync({}, h.deps);
  assert.equal(firstAttempt.status, 'confirmation_required');
  if (firstAttempt.status === 'confirmation_required') {
    assert.equal(firstAttempt.confirmationKind, 'create_first_remote');
  }
  assert.equal(h.server.state.createCount, 0);
  assert.equal(h.getSaveBaseCalls(), 0);

  const confirmed = await runGoogleDriveSync({ confirmFirstUpload: true }, h.deps);
  assert.equal(confirmed.status, 'completed');
  if (confirmed.status === 'completed') {
    assert.equal(confirmed.scenario, '5A_first_upload');
    assert.equal(confirmed.uploadedToDrive, true);
    assert.equal(confirmed.baseUpdated, true);
    assert.equal(confirmed.remoteFile.name, BACKUP_FILE_NAME);
  }
  assert.equal(h.server.state.createCount, 1);
  assert.equal(h.server.state.files.length, 1);
  assert.ok(h.getBase()?.payloadSha256);
});

// 2. Localização de arquivo existente
test('02. Localização de arquivo remoto único existente no Drive retorna encontrado com revisão', async () => {
  const payload = await createV23Payload({ completedDays: ['day-1'] });
  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-unique-1',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T11:00:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'abc',
          trashed: false,
        },
        content: JSON.stringify(payload),
      },
    ],
  });
  const client = createGoogleDriveClient({ fetchImpl: server.fetchImpl });
  const res = await client.locateBackupFile('ram-token', BACKUP_FILE_NAME);
  assert.equal(res.status, 'found');
  assert.equal(res.file?.id, 'file-unique-1');
  assert.equal(res.file?.headRevisionId, 'rev-1');
});

// 3. Detecção de arquivos duplicados
test('03. Detecção de arquivos duplicados no Google Drive bloqueia sincronização sem escolha arbitrária', async () => {
  const p = await createV23Payload();
  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'dup-1',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:00:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 500,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(p),
      },
      {
        meta: {
          id: 'dup-2',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T11:00:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 500,
          md5Checksum: 'm2',
          trashed: false,
        },
        content: JSON.stringify(p),
      },
    ],
  });
  const h = createSyncHarness({ initialLocal: p, server });
  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'blocked_duplicate_files');
  if (outcome.status === 'blocked_duplicate_files') {
    assert.equal(outcome.duplicates.length, 2);
  }
  assert.equal(h.server.state.patchCount, 0);
  assert.equal(h.getApplyLocalCalls(), 0);
  assert.equal(h.getSaveBaseCalls(), 0);
});

// 4. Download e validação do JSON
test('04. Download e validação rejeitam JSON remoto adulterado (SHA-256 inválido) preservando dados locais e BASE', async () => {
  const local = await createV23Payload({ completedDays: ['day-local'] });
  const tamperedRemote = await createV23Payload({ completedDays: ['day-remote'] });
  tamperedRemote.integrity!.sha256 = 'deadbeef'.repeat(8);

  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-tampered',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T11:00:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(tamperedRemote),
      },
    ],
  });
  const h = createSyncHarness({ initialLocal: local, server });
  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'failed');
  if (outcome.status === 'failed') {
    assert.equal(outcome.failedStep, 'validating_remote');
    assert.equal(outcome.errorCode, 'invalid_remote_backup');
    assert.equal(outcome.localPreserved, true);
  }
  assert.deepEqual(h.getLocal().data.legacy.legado_completed_days, ['day-local']);
  assert.equal(h.getSaveBaseCalls(), 0);
});

// 5. Upload de nova versão com verificação pré/pós-gravação
test('05. Upload de nova versão executa PATCH multipart e confirma integridade lendo de volta do Drive', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const remote = await createV23Payload({ completedDays: ['day-1'] });

  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-1',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });

  const h = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-1',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    server,
  });

  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'completed');
  if (outcome.status === 'completed') {
    assert.equal(outcome.uploadedToDrive, true);
    assert.equal(outcome.remoteFile.headRevisionId, 'rev-2');
    assert.deepEqual(
      h.getBase()?.payload.data.legacy.legado_completed_days,
      ['day-1', 'day-2']
    );
  }
  assert.equal(h.server.state.patchCount, 1);
});

// 6. Erro de autorização (403 insufficient scope / quota)
test('06. Erro de autorização HTTP 403 retorna insufficient_scope/drive_quota_exceeded sem corromper estado', async () => {
  const local = await createV23Payload();
  const serverScope = createMockDriveServer({ force403Reason: 'insufficientPermissions' });
  const h1 = createSyncHarness({ initialLocal: local, server: serverScope });
  const res1 = await runGoogleDriveSync({}, h1.deps);
  assert.equal(res1.status, 'failed');
  if (res1.status === 'failed') {
    assert.equal(res1.errorCode, 'insufficient_scope');
    assert.equal(res1.recoverable, true);
  }

  const serverQuota = createMockDriveServer({ force403Reason: 'storageQuotaExceeded' });
  const h2 = createSyncHarness({ initialLocal: local, server: serverQuota });
  const res2 = await runGoogleDriveSync({}, h2.deps);
  assert.equal(res2.status, 'failed');
  if (res2.status === 'failed') {
    assert.equal(res2.errorCode, 'drive_quota_exceeded');
  }
});

// 7. Token expirado (401)
test('07. Token expirado (HTTP 401) limpa token em RAM automaticamente e preserva BASE e dados locais', async () => {
  const local = await createV23Payload({ completedDays: ['day-safe'] });
  const server = createMockDriveServer({ forceAuth401: true });
  const h = createSyncHarness({ initialLocal: local, server });

  assert.ok(h.getToken());
  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'failed');
  if (outcome.status === 'failed') {
    assert.equal(outcome.errorCode, 'auth_expired');
    assert.equal(outcome.basePreserved, true);
    assert.equal(outcome.localPreserved, true);
  }
  assert.equal(h.getToken(), null);
});

// 8. Troca de conta Google / divergência de e-mail
test('08. Divergência de conta Google bloqueia sincronização e limpa token em memória', async () => {
  const local = await createV23Payload();
  const server = createMockDriveServer({ driveEmail: 'outra.conta@gmail.com' });
  const h = createSyncHarness({ initialLocal: local, email: 'conta.esperada@gmail.com', server });

  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'failed');
  if (outcome.status === 'failed') {
    assert.equal(outcome.failedStep, 'checking_drive_identity');
    assert.equal(outcome.errorCode, 'account_mismatch');
  }

  // Também detecta mudança em relação ao último e-mail sincronizado neste UID
  const server2 = createMockDriveServer({ driveEmail: 'segunda.conta@gmail.com' });
  const h2 = createSyncHarness({ initialLocal: local, email: 'segunda.conta@gmail.com', server: server2 });
  h2.deps.updateUidSyncStatus('uid-user-1', { lastGoogleEmail: 'primeira.conta@gmail.com' });
  const outcome2 = await runGoogleDriveSync({}, h2.deps);
  assert.equal(outcome2.status, 'failed');
  if (outcome2.status === 'failed') {
    assert.equal(outcome2.errorCode, 'account_mismatch');
  }
  assert.equal(h2.getToken(), null);
});

// 9. Troca de UID Firebase com isolamento estrito + backup pré-migração + rollback
test('09. Troca de UID Firebase isola perfis, exige aprovação explícita e permite rollback completo', async () => {
  const storage = new MemoryStorage();
  const activeData: Record<string, string> = {
    [STORAGE_KEYS.SCHEDULE_DAY_NOTES]: JSON.stringify({ 'day-1': 'Nota do Usuário A' }),
  };
  storage.setItem(STORAGE_KEYS.SCHEDULE_DAY_NOTES, activeData[STORAGE_KEYS.SCHEDULE_DAY_NOTES]);

  const vaults = new Map<string, UidWorkspaceVaultRecord>();
  let rollback: UidWorkspaceVaultRecord | null = null;

  const manager = createUidWorkspaceManager({
    localStorage: storage,
    captureSnapshot: async () =>
      createV23Payload({
        scheduleNotes: JSON.parse(storage.getItem(STORAGE_KEYS.SCHEDULE_DAY_NOTES) || '{}'),
      }),
    applyRestore: (payload) => {
      const notes = payload.data.modules.cronograma_notas || {};
      if (Object.keys(notes).length > 0) {
        storage.setItem(STORAGE_KEYS.SCHEDULE_DAY_NOTES, JSON.stringify(notes));
      } else {
        storage.removeItem(STORAGE_KEYS.SCHEDULE_DAY_NOTES);
      }
      return { success: true, message: 'OK' };
    },
    vaultStore: {
      get: async (k) => vaults.get(k) ?? null,
      put: async (r) => {
        vaults.set(r.uidKey, structuredClone(r));
      },
      getRollback: async () => rollback,
      putRollback: async (r) => {
        rollback = structuredClone(r);
      },
    },
  });

  // Dados locais não reivindicados -> não migra automaticamente sem aprovação
  const evalA = await manager.evaluateWorkspaceForUid('uid-A');
  assert.equal(evalA.status, 'needs_initial_migration_approval');
  assert.ok(storage.getItem(STORAGE_KEYS.SCHEDULE_DAY_NOTES)?.includes('Nota do Usuário A'));

  // Usuário A aprova vincular dados locais
  const readyA = await manager.approveAndSwitchWorkspace({
    targetUid: 'uid-A',
    mode: 'adopt_current_local_data',
  });
  assert.equal(readyA.status, 'ready_for_uid');
  assert.equal(readyA.activeOwnerUid, 'uid-A');

  // Entra Usuário B -> exige confirmação de troca e isolamento
  const evalB = await manager.evaluateWorkspaceForUid('uid-B');
  assert.equal(evalB.status, 'needs_account_switch_confirmation');

  // Usuário B escolhe perfil isolado vazio -> dados de A NÃO vazam para B e ficam no cofre de A
  const readyB = await manager.approveAndSwitchWorkspace({
    targetUid: 'uid-B',
    mode: 'use_isolated_profile',
  });
  assert.equal(readyB.status, 'ready_for_uid');
  assert.equal(storage.getItem(STORAGE_KEYS.SCHEDULE_DAY_NOTES), null);
  assert.equal(
    vaults.get('uid-A')?.payload.data.modules.cronograma_notas['day-1'],
    'Nota do Usuário A'
  );

  // Rollback restaura integralmente estado pré-troca
  const rbRes = await manager.rollbackLastWorkspaceSwitch();
  assert.equal(rbRes.success, true);
  assert.ok(storage.getItem(STORAGE_KEYS.SCHEDULE_DAY_NOTES)?.includes('Nota do Usuário A'));
});

// 10. Sincronização sem conflitos
test('10. Sincronização sem conflitos mescla 3 vias (BASE x LOCAL x REMOTO), aplica local, envia Drive e atualiza BASE', async () => {
  const base = await createV23Payload({
    completedDays: ['day-1'],
    scheduleNotes: { 'day-1': 'Base' },
  });
  const local = await createV23Payload({
    completedDays: ['day-1', 'day-2'],
    scheduleNotes: { 'day-1': 'Base', 'day-2': 'Nota Local' },
  });
  const remote = await createV23Payload({
    completedDays: ['day-1', 'day-3'],
    scheduleNotes: { 'day-1': 'Base', 'day-3': 'Nota Remota' },
  });

  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-sync-ok',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });

  const h = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-sync-ok',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    server,
  });

  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'completed');
  if (outcome.status === 'completed') {
    assert.equal(outcome.scenario, '5C_three_way');
    assert.equal(outcome.appliedLocally, true);
    assert.equal(outcome.uploadedToDrive, true);
    assert.equal(outcome.baseUpdated, true);
  }
  assert.deepEqual(h.getLocal().data.modules.cronograma_notas, {
    'day-1': 'Base',
    'day-2': 'Nota Local',
    'day-3': 'Nota Remota',
  });
  assert.deepEqual(h.getLocal().data.legacy.legado_completed_days, ['day-1', 'day-2', 'day-3']);
  assert.equal(await verifyChecksumIntegrity(h.getBase()!.payload), 'verified');
});

// 11. Sincronização com conflitos (LOCAL, REMOTO e combinação manual)
test('11. Sincronização com conflitos interrompe antes de gravar e finaliza após keep_local, keep_remote e manual_combine', async () => {
  const base = await createV23Payload({
    scheduleNotes: { 'day-1': 'Original', 'day-2': 'Base 2', 'day-3': 'Base 3' },
  });
  const local = await createV23Payload({
    scheduleNotes: { 'day-1': 'Local 1', 'day-2': 'Local 2', 'day-3': 'Local 3' },
  });
  const remote = await createV23Payload({
    scheduleNotes: { 'day-1': 'Remoto 1', 'day-2': 'Remoto 2', 'day-3': 'Remoto 3' },
  });

  const remoteOriginalJson = JSON.stringify(remote);
  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-conflicts',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: remoteOriginalJson.length,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: remoteOriginalJson,
      },
    ],
  });

  const h = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-conflicts',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    server,
  });

  const pending = await runGoogleDriveSync({}, h.deps);
  assert.equal(pending.status, 'conflicts_pending');
  assert.equal(h.getApplyLocalCalls(), 0);
  assert.equal(h.server.state.patchCount, 0);
  assert.equal(h.getSaveBaseCalls(), 0);
  assert.equal(h.server.state.files[0].content, remoteOriginalJson);

  if (pending.status !== 'conflicts_pending') return;
  assert.equal(pending.session.mergeResult.conflicts.length, 3);

  const resolutions: Record<string, any> = {};
  for (const c of pending.session.mergeResult.conflicts) {
    if (c.recordKey === 'day-1') {
      resolutions[c.id] = { conflictId: c.id, decision: 'keep_local' };
    } else if (c.recordKey === 'day-2') {
      resolutions[c.id] = { conflictId: c.id, decision: 'keep_remote' };
    } else {
      resolutions[c.id] = {
        conflictId: c.id,
        decision: 'manual_combine',
        manualValue: 'Local 3 + Remoto 3 combinados',
      };
    }
  }

  const finalOutcome = await finalizeSyncWithResolvedConflicts({
    session: pending.session,
    resolutions,
    deps: h.deps,
  });

  assert.equal(finalOutcome.status, 'completed');
  if (finalOutcome.status === 'completed') {
    assert.equal(finalOutcome.hadConflicts, true);
    assert.equal(finalOutcome.conflictsResolvedCount, 3);
  }
  assert.deepEqual(h.getLocal().data.modules.cronograma_notas, {
    'day-1': 'Local 1',
    'day-2': 'Remoto 2',
    'day-3': 'Local 3 + Remoto 3 combinados',
  });
  assert.equal(h.server.state.patchCount, 1);
  assert.equal(h.getSaveBaseCalls(), 1);
  assert.equal(await verifyChecksumIntegrity(h.getBase()!.payload), 'verified');
});

// 12. Cancelamento da resolução de conflitos
test('12. Cancelamento da resolução de conflitos mantém LOCAL, REMOTO e BASE inalterados', async () => {
  const base = await createV23Payload({ scheduleNotes: { 'day-1': 'B' } });
  const local = await createV23Payload({ scheduleNotes: { 'day-1': 'L' } });
  const remote = await createV23Payload({ scheduleNotes: { 'day-1': 'R' } });
  const remoteJson = JSON.stringify(remote);

  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-cancel',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: remoteJson.length,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: remoteJson,
      },
    ],
  });

  const h = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-cancel',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    server,
  });

  const pending = await runGoogleDriveSync({}, h.deps);
  assert.equal(pending.status, 'conflicts_pending');
  // Usuário cancela antes de chamar finalizeSyncWithResolvedConflicts:
  // valida também que applyConflictResolutions rejeita submissão incompleta
  if (pending.status === 'conflicts_pending') {
    await assert.rejects(
      () =>
        applyConflictResolutions({
          candidatePayload: pending.session.mergeResult.candidatePayload,
          conflicts: pending.session.mergeResult.conflicts,
          resolutions: {},
        }),
      /sem decisão explícita/i
    );
  }
  assert.equal(h.getLocal().data.modules.cronograma_notas['day-1'], 'L');
  assert.equal(h.server.state.files[0].content, remoteJson);
  assert.equal(h.getBase()?.payload.data.modules.cronograma_notas['day-1'], 'B');
  assert.equal(h.getApplyLocalCalls(), 0);
  assert.equal(h.server.state.patchCount, 0);
  assert.equal(h.getSaveBaseCalls(), 0);
});

// 13. Falha no upload
test('13. Falha no upload para o Drive (HTTP 500) preserva BASE anterior e arquivo remoto anterior', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const remote = await createV23Payload({ completedDays: ['day-1'] });
  const remoteJson = JSON.stringify(remote);

  const server = createMockDriveServer({
    forceUpload500: true,
    files: [
      {
        meta: {
          id: 'file-upload-fail',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: remoteJson.length,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: remoteJson,
      },
    ],
  });

  const h = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-upload-fail',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    server,
  });

  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'failed');
  if (outcome.status === 'failed') {
    assert.equal(outcome.failedStep, 'uploading_remote');
    assert.equal(outcome.errorCode, 'server_error');
    assert.equal(outcome.basePreserved, true);
    assert.equal(outcome.remotePreserved, true);
  }
  assert.equal(h.getSaveBaseCalls(), 0);
  assert.equal(h.getBase()?.payloadSha256, base.integrity!.sha256);
  assert.equal(h.server.state.files[0].content, remoteJson);
});

// 14. Falha na restauração local
test('14. Falha na restauração local aborta antes do upload no Drive e preserva BASE anterior', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1'] });
  const remote = await createV23Payload({ completedDays: ['day-1', 'day-remote'] });

  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-local-fail',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });

  const h = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-local-fail',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    localRestoreFailure: true,
    server,
  });

  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'failed');
  if (outcome.status === 'failed') {
    assert.equal(outcome.failedStep, 'applying_local');
    assert.equal(outcome.errorCode, 'local_restore_failed');
  }
  assert.equal(h.server.state.patchCount, 0);
  assert.equal(h.getSaveBaseCalls(), 0);
  assert.equal(h.getBase()?.payloadSha256, base.integrity!.sha256);
});

// 15. Falha ao atualizar BASE
test('15. Falha ao atualizar BASE no IndexedDB (QuotaExceeded) falha na etapa updating_base mantendo BASE anterior', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const remote = await createV23Payload({ completedDays: ['day-1'] });

  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-base-fail',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });

  const h = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-base-fail',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    saveBaseError: new SyncBaseStorageError('quota_exceeded', 'Cota do IndexedDB atingida.'),
    server,
  });

  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'failed');
  if (outcome.status === 'failed') {
    assert.equal(outcome.failedStep, 'updating_base');
    assert.equal(outcome.errorCode, 'quota_exceeded');
    assert.equal(outcome.basePreserved, true);
  }
  assert.equal(h.getBase()?.payloadSha256, base.integrity!.sha256);
});

// 16. Concorrência remota (divergência pré-gravação e divergência pós-gravação)
test('16. Alteração concorrente no Drive é detectada tanto antes quanto após gravação sem atualizar BASE nem sobrescrever', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const remote = await createV23Payload({ completedDays: ['day-1'] });

  // 16A: Divergência de revisão antes de gravar
  const serverRev = createMockDriveServer({
    tamperRevisionBeforeUpdate: true,
    files: [
      {
        meta: {
          id: 'file-race-1',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });
  const h1 = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-race-1',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    server: serverRev,
  });
  const res1 = await runGoogleDriveSync({}, h1.deps);
  assert.equal(res1.status, 'failed');
  if (res1.status === 'failed') {
    assert.equal(res1.errorCode, 'concurrent_modification');
  }
  assert.equal(serverRev.state.patchCount, 0);
  assert.equal(h1.getSaveBaseCalls(), 0);

  // 16B: Divergência SHA-256 na leitura pós-gravação
  const serverPost = createMockDriveServer({
    tamperContentAfterUpload: true,
    files: [
      {
        meta: {
          id: 'file-race-2',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });
  const h2 = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-race-2',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    server: serverPost,
  });
  const res2 = await runGoogleDriveSync({}, h2.deps);
  assert.equal(res2.status, 'failed');
  if (res2.status === 'failed') {
    assert.equal(res2.failedStep, 'verifying_remote_write');
    assert.equal(res2.errorCode, 'concurrent_modification');
  }
  assert.equal(h2.getSaveBaseCalls(), 0);
});

// 17. Recuperação após interrupção
test('17. Recuperação após interrupção: segunda tentativa retoma da BASE preservada sem duplicar arquivo', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const remote = await createV23Payload({ completedDays: ['day-1', 'day-3'] });

  const server = createMockDriveServer({
    forceUpload500: true,
    files: [
      {
        meta: {
          id: 'file-recover',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });

  const h = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-recover',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    server,
  });

  const failAttempt = await runGoogleDriveSync({}, h.deps);
  assert.equal(failAttempt.status, 'failed');
  assert.equal(h.getBase()?.payloadSha256, base.integrity!.sha256);

  // Restabelece rede/servidor e reexecuta
  server.state.forceUpload500 = false;
  const retryAttempt = await runGoogleDriveSync({}, h.deps);
  assert.equal(retryAttempt.status, 'completed');
  assert.equal(server.state.files.length, 1);
  assert.deepEqual(
    h.getBase()?.payload.data.legacy.legado_completed_days,
    ['day-1', 'day-2', 'day-3']
  );
});

// 18. Preservação de Base64 > 6 MB
test('18. Preservação integral de arquivos Base64 > 6 MB durante merge, upload Drive, leitura SHA-256 e gravação da BASE', async () => {
  const largeBase64Payload = 'A'.repeat(6_600_000);
  const largeImageUrl = `data:image/png;base64,${largeBase64Payload}`;

  const base = await createV23Payload({
    customMaterials: {
      sec1: {
        notes: 'Base note',
        mindMaps: [],
      },
    },
  });
  const local = await createV23Payload({
    customMaterials: {
      sec1: {
        notes: 'Local note',
        mindMaps: [
          {
            id: 'map-6mb',
            name: 'Mapa Mental Grande',
            dataUrl: largeImageUrl,
            createdAt: '2026-12-02T11:00:00.000Z',
          },
        ],
      },
    },
  });
  const remote = await createV23Payload({
    customMaterials: {
      sec1: {
        notes: 'Base note',
        mindMaps: [],
      },
    },
    completedDays: ['day-remote-1'],
  });

  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-6mb',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 2000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });

  const h = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'file-6mb',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
    server,
  });

  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'completed');
  const uploadedParsed = JSON.parse(server.state.files[0].content) as CompleteBackupPayload;
  const savedMap = uploadedParsed.data.modules.material_estudo_custom.sec1.mindMaps[0];
  assert.equal(savedMap.id, 'map-6mb');
  assert.equal(savedMap.dataUrl.length, largeImageUrl.length);
  assert.equal(savedMap.dataUrl, largeImageUrl);
  assert.equal(h.getBase()?.payload.data.modules.material_estudo_custom.sec1.mindMaps[0].dataUrl, largeImageUrl);
});

// 19. Primeiro acesso sem BASE quando arquivo remoto já existe (Cenário 5B)
test('19. Primeiro acesso sem BASE com arquivo remoto existente aplica união conservadora sem descartar dados locais ou remotos', async () => {
  const local = await createV23Payload({
    completedDays: ['day-local-only'],
    errors: [
      {
        id: 'err-local',
        data: '2026-12-01',
        area: 'Engenharia',
        subtopico: 'Termodinâmica',
        erro: 'Errou sinal do trabalho',
        regraCorreta: 'Convenção IUPAC',
        acao: 'Revisar',
        revisado: false,
      },
    ],
  });
  const remote = await createV23Payload({
    completedDays: ['day-remote-only'],
    errors: [
      {
        id: 'err-remote',
        data: '2026-12-01',
        area: 'Matemática',
        subtopico: 'Probabilidade',
        erro: 'Confundiu Bayes',
        regraCorreta: 'Aplicar teorema de Bayes',
        acao: 'Refazer',
        revisado: false,
      },
    ],
  });

  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-5b',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });

  const h = createSyncHarness({ initialLocal: local, initialBase: null, server });
  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'completed');
  if (outcome.status === 'completed') {
    assert.equal(outcome.scenario, '5B_conservative_no_base');
  }
  assert.deepEqual(
    h.getLocal().data.legacy.legado_completed_days,
    ['day-local-only', 'day-remote-only']
  );
  assert.equal(h.getLocal().data.modules.caderno_erros.length, 2);
});

// 20. Arquivo remoto ausente quando existe BASE (Cenário 5D)
test('20. Arquivo remoto ausente quando existe BASE pede confirmação explícita sem criar vazio nem apagar dados locais', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });

  const h = createSyncHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-user-1::device-test-01',
      firebaseUid: 'uid-user-1',
      deviceId: 'device-test-01',
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'old-deleted-id',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T10:30:00.000Z',
      syncedAt: '2026-12-02T10:30:00.000Z',
      updatedAt: '2026-12-02T10:30:00.000Z',
      source: 'drive_sync',
    },
  });

  const promptOutcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(promptOutcome.status, 'confirmation_required');
  if (promptOutcome.status === 'confirmation_required') {
    assert.equal(promptOutcome.confirmationKind, 'recreate_missing_remote');
    assert.equal(promptOutcome.hasExistingBase, true);
  }
  assert.equal(h.server.state.createCount, 0);
  assert.deepEqual(h.getLocal().data.legacy.legado_completed_days, ['day-1', 'day-2']);

  const recreated = await runGoogleDriveSync({ confirmRecreateMissingRemote: true }, h.deps);
  assert.equal(recreated.status, 'completed');
  if (recreated.status === 'completed') {
    assert.equal(recreated.scenario, '5D_recreated_remote');
  }
  assert.equal(h.server.state.createCount, 1);
});

// 21. BASE corrompida (Cenário 5E)
test('21. BASE corrompida no IndexedDB segue em modo conservador (5E), preserva BASE para diagnóstico e sincroniza com segurança', async () => {
  const local = await createV23Payload({ completedDays: ['day-local'] });
  const remote = await createV23Payload({ completedDays: ['day-remote'] });

  const server = createMockDriveServer({
    files: [
      {
        meta: {
          id: 'file-5e',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });

  const h = createSyncHarness({
    initialLocal: local,
    corruptedBaseError: true,
    server,
  });

  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'completed');
  if (outcome.status === 'completed') {
    assert.equal(outcome.scenario, '5E_corrupted_base_fallback');
    assert.equal(outcome.corruptedBaseDetected, true);
    assert.ok(outcome.diagnostics.some((d) => d.code === 'corrupted_base_preserved'));
  }
  assert.deepEqual(
    h.getLocal().data.legacy.legado_completed_days,
    ['day-local', 'day-remote']
  );
});

// 22. Preservação do arquivo remoto anterior em falhas e bloqueios
test('22. Arquivo remoto anterior permanece 100% intacto diante de qualquer falha, bloqueio ou erro de rede', async () => {
  const local = await createV23Payload({ completedDays: ['day-local'] });
  const remote = await createV23Payload({ completedDays: ['day-remote'] });
  const remoteRaw = JSON.stringify(remote);

  const server = createMockDriveServer({
    forceUpload500: true,
    files: [
      {
        meta: {
          id: 'file-intact',
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:30:00.000Z',
          version: '4',
          headRevisionId: 'rev-4',
          size: remoteRaw.length,
          md5Checksum: 'm4',
          trashed: false,
        },
        content: remoteRaw,
      },
    ],
  });

  const h = createSyncHarness({ initialLocal: local, server });
  const outcome = await runGoogleDriveSync({}, h.deps);
  assert.equal(outcome.status, 'failed');
  assert.equal(server.state.files[0].content, remoteRaw);
  assert.equal(server.state.files[0].meta.headRevisionId, 'rev-4');
});

// 23. Segurança: zero tokens OAuth persistidos em JSON, localStorage, workspace meta ou BASE; prefixo seguro
test('23. Nenhum token OAuth é gravado em payloads de backup, localStorage, workspace meta ou BASE IndexedDB', async () => {
  const secretToken = 'ya29.super-secret-oauth-token-never-persist';
  const local = await createV23Payload({ completedDays: ['day-1'] });
  const h = createSyncHarness({ initialLocal: local, token: secretToken });

  const res = await runGoogleDriveSync({ confirmFirstUpload: true }, h.deps);
  assert.equal(res.status, 'completed');

  const remoteSerialized = h.server.state.files[0].content;
  const baseSerialized = JSON.stringify(h.getBase());
  const workspaceMetaRaw = h.storage.getItem(WORKSPACE_META_STORAGE_KEY) || '';

  assert.equal(remoteSerialized.includes(secretToken), false);
  assert.equal(baseSerialized.includes(secretToken), false);
  assert.equal(workspaceMetaRaw.includes(secretToken), false);
  assert.equal(WORKSPACE_META_STORAGE_KEY.startsWith('transpetro_'), false);
  assert.ok(DriveServiceError);
});
