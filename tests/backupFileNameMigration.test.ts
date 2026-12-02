import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKUP_APP_NAME,
  BACKUP_FILE_NAME,
  BACKUP_MODULES_REGISTRY,
  BACKUP_SCHEMA_VERSION,
  LEGACY_BACKUP_FILE_NAME,
  LEGACY_DRIVE_BACKUP_FILE_NAME,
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
import type { SyncBaseSnapshotRecord } from '../src/utils/syncBaseStorage';
import {
  createUidWorkspaceManager,
  type UidWorkspaceVaultRecord,
} from '../src/utils/uidWorkspaceService';
import {
  createGoogleDriveClient,
  type DriveFileMetadata,
} from '../src/services/googleDriveService';
import {
  migrateLegacyDriveBackupFile,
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

async function createV23Payload(overrides: {
  completedDays?: string[];
  scheduleNotes?: Record<string, string>;
  customMaterials?: Record<string, any>;
} = {}): Promise<CompleteBackupPayload> {
  const modulesData: Record<string, unknown> = {
    edital_verticalizado: {},
    caderno_erros: [],
    caderno_areas_custom: {},
    material_estudo_custom: overrides.customMaterials ?? {},
    material_links: [],
    cronograma_notas: overrides.scheduleNotes ?? {},
    foco_logs: [],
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
    [STORAGE_KEYS.ACTIVE_TAB]: null,
  };

  const legacyData: Record<string, unknown> = {
    legado_completed_days: overrides.completedDays ?? [],
    legado_completed_blocks: [],
    legado_banca_notes: {},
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
      errorNotebook: [],
      verticalSyllabusProgress: {},
      customMaterials: modulesData.material_estudo_custom as Record<string, any>,
      materialLinks: [],
      scheduleDayNotes: modulesData.cronograma_notas as Record<string, string>,
      bancaNotes: {},
      pomodoroFocusLogs: [],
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

interface MigrationMockState {
  driveEmail: string;
  files: Array<{ meta: DriveFileMetadata; content: string }>;
  nextVersion: number;
  forceRename500?: boolean;
  tamperOnRename?: boolean;
  createCalls: number;
  uploadPatchCalls: number;
  metadataPatchCalls: number;
  metadataPatchUrls: string[];
  searchQueries: string[];
}

function createMigrationMockServer(initial: Partial<MigrationMockState>) {
  const state: MigrationMockState = {
    driveEmail: initial.driveEmail ?? 'aluno@petro.test',
    files: initial.files ? initial.files.map((f) => ({ meta: { ...f.meta }, content: f.content })) : [],
    nextVersion: initial.nextVersion ?? 2,
    forceRename500: initial.forceRename500,
    tamperOnRename: initial.tamperOnRename,
    createCalls: 0,
    uploadPatchCalls: 0,
    metadataPatchCalls: 0,
    metadataPatchUrls: [],
    searchQueries: [],
  };

  const jsonRes = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method || 'GET').toUpperCase();

    if (url.pathname === '/drive/v3/about') {
      return jsonRes({
        user: { emailAddress: state.driveEmail, displayName: 'Aluno', permissionId: 'perm-1' },
      });
    }

    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      state.searchQueries.push(q);
      const nameMatch = q.match(/name='([^']+)'/);
      const matched = state.files.filter((f) => {
        if (f.meta.trashed) return false;
        if (nameMatch && f.meta.name !== nameMatch[1]) return false;
        return true;
      });
      return jsonRes({ files: matched.map((f) => f.meta) });
    }

    if (url.pathname.startsWith('/drive/v3/files/') && method === 'PATCH') {
      if (state.forceRename500) {
        return jsonRes({ error: { message: 'Rename 500 error' } }, 500);
      }
      const id = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length));
      const found = state.files.find((f) => f.meta.id === id && !f.meta.trashed);
      if (!found) return jsonRes({ error: { message: 'Not found' } }, 404);
      const body = JSON.parse(String(init?.body || '{}')) as { name?: string };
      const ver = state.nextVersion++;
      found.meta = {
        ...found.meta,
        name: body.name || found.meta.name,
        modifiedTime: new Date(1796212800000 + ver * 1000).toISOString(),
        version: String(ver),
        headRevisionId: `rev-${ver}`,
      };
      if (state.tamperOnRename) {
        found.content = `${found.content} `;
      }
      state.metadataPatchCalls += 1;
      state.metadataPatchUrls.push(`${url.pathname}${url.search}`);
      return jsonRes(found.meta);
    }

    if (url.pathname.startsWith('/drive/v3/files/') && method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length));
      const found = state.files.find((f) => f.meta.id === id && !f.meta.trashed);
      if (!found) return jsonRes({ error: { message: 'Not found' } }, 404);
      if (url.searchParams.get('alt') === 'media') {
        return new Response(found.content, { status: 200 });
      }
      return jsonRes(found.meta);
    }

    if (url.pathname.startsWith('/upload/drive/v3/files') && (method === 'POST' || method === 'PATCH')) {
      const rawBody = String(init?.body || '');
      const boundary = rawBody.match(/^--([^\r\n]+)\r\n/)?.[1] || '';
      const parts = rawBody.split(`--${boundary}`).slice(1, -1);
      const metaPart = JSON.parse(parts[0].slice(parts[0].indexOf('\r\n\r\n') + 4).replace(/\r\n$/, ''));
      const jsonContent = parts[1].slice(parts[1].indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
      const ver = state.nextVersion++;

      if (method === 'POST') {
        const meta: DriveFileMetadata = {
          id: `created-${ver}`,
          name: metaPart.name || BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: new Date(1796212800000 + ver * 1000).toISOString(),
          version: String(ver),
          headRevisionId: `rev-${ver}`,
          size: jsonContent.length,
          md5Checksum: `md5-${ver}`,
          trashed: false,
        };
        state.files.push({ meta, content: jsonContent });
        state.createCalls += 1;
        return jsonRes(meta);
      } else {
        const id = decodeURIComponent(url.pathname.slice('/upload/drive/v3/files/'.length));
        const found = state.files.find((f) => f.meta.id === id && !f.meta.trashed)!;
        found.meta = {
          ...found.meta,
          modifiedTime: new Date(1796212800000 + ver * 1000).toISOString(),
          version: String(ver),
          headRevisionId: `rev-${ver}`,
          size: jsonContent.length,
          md5Checksum: `md5-${ver}`,
        };
        found.content = jsonContent;
        state.uploadPatchCalls += 1;
        return jsonRes(found.meta);
      }
    }

    return jsonRes({ error: { message: 'Unhandled route' } }, 404);
  };

  return { state, fetchImpl };
}

function createHarness(opts: {
  initialLocal: CompleteBackupPayload;
  initialBase?: SyncBaseSnapshotRecord | null;
  server: ReturnType<typeof createMigrationMockServer>;
  expectedEmail?: string;
}) {
  let local = structuredClone(opts.initialLocal);
  let base = opts.initialBase ? structuredClone(opts.initialBase) : null;
  let token: string | null = 'ram-oauth-token';
  const storage = new MemoryStorage();
  const vaults = new Map<string, UidWorkspaceVaultRecord>();
  let rollback: UidWorkspaceVaultRecord | null = null;
  const uid = 'uid-mig-1';
  const email = opts.expectedEmail ?? 'aluno@petro.test';

  const workspace = createUidWorkspaceManager({
    localStorage: storage,
    captureSnapshot: async () => structuredClone(local),
    applyRestore: (p) => {
      local = structuredClone(p);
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

  const deps: SyncOrchestratorDeps = {
    getCurrentAuthUser: () => ({ uid, email, displayName: 'Aluno', photoURL: null }),
    getDriveAccessToken: () => token,
    clearDriveAccessToken: () => {
      token = null;
    },
    drive: createGoogleDriveClient({ fetchImpl: opts.server.fetchImpl }),
    getOrCreateDeviceId: async () => 'device-mig-01',
    loadBase: async () => (base ? structuredClone(base) : null),
    saveBase: async (input) => {
      base = {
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
        syncedAt: '2026-12-02T12:15:00.000Z',
        updatedAt: '2026-12-02T12:15:00.000Z',
        source: input.source,
      };
      return structuredClone(base);
    },
    captureLocalBackup: async () => ({
      payload: structuredClone(local),
      report: validateBackupPayloadStructure(local),
    }),
    inspectRemoteJson: inspectBackupFromJsonString,
    applyLocalRestore: (p) => {
      local = structuredClone(p);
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
    getLocal: () => local,
    getBase: () => base,
    getToken: () => token,
  };
}

test('01. Constantes centrais definem Petrobras_Enfase_Operacao_Jr.json como oficial e PLATAFORMA TRANSPETRO.json apenas como legado', () => {
  assert.equal(BACKUP_FILE_NAME, 'Petrobras_Enfase_Operacao_Jr.json');
  assert.equal(LEGACY_DRIVE_BACKUP_FILE_NAME, 'PLATAFORMA TRANSPETRO.json');
  assert.equal(LEGACY_BACKUP_FILE_NAME, 'PLATAFORMA TRANSPETRO.json');
  assert.equal(BACKUP_SCHEMA_VERSION, '2.3');
});

test('02. Caso B — Busca prioriza Petrobras_Enfase_Operacao_Jr.json e executa download/upload normais no novo nome', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const server = createMigrationMockServer({
    files: [
      {
        meta: {
          id: 'official-id-1',
          name: 'Petrobras_Enfase_Operacao_Jr.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T11:00:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 1000,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(base),
      },
    ],
  });

  const h = createHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-mig-1::device-mig-01',
      firebaseUid: 'uid-mig-1',
      deviceId: 'device-mig-01',
      schemaVersion: '2.3',
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: 'official-id-1',
      driveRevisionId: 'rev-1',
      driveVersion: '1',
      driveModifiedTime: '2026-12-02T11:00:00.000Z',
      syncedAt: '2026-12-02T11:00:00.000Z',
      updatedAt: '2026-12-02T11:00:00.000Z',
      source: 'drive_sync',
    },
    server,
  });

  const res = await runGoogleDriveSync({}, h.deps);
  assert.equal(res.status, 'completed');
  if (res.status === 'completed') {
    assert.equal(res.remoteFile.id, 'official-id-1');
    assert.equal(res.remoteFile.name, 'Petrobras_Enfase_Operacao_Jr.json');
    assert.equal(res.migrationReport, undefined);
  }
  assert.equal(server.state.metadataPatchCalls, 0);
  assert.equal(server.state.uploadPatchCalls, 1);
  assert.equal(server.state.createCalls, 0);
  assert.ok(server.state.searchQueries[0].includes("name='Petrobras_Enfase_Operacao_Jr.json'"));
});

test('03. Caso C — Quando nenhum dos arquivos existe, cria o primeiro backup com nome Petrobras_Enfase_Operacao_Jr.json após confirmação', async () => {
  const local = await createV23Payload({ completedDays: ['day-1'] });
  const server = createMigrationMockServer({ files: [] });
  const h = createHarness({ initialLocal: local, server });

  const prompt = await runGoogleDriveSync({}, h.deps);
  assert.equal(prompt.status, 'confirmation_required');
  if (prompt.status === 'confirmation_required') {
    assert.equal(prompt.confirmationKind, 'create_first_remote');
    assert.equal(prompt.targetFileName, 'Petrobras_Enfase_Operacao_Jr.json');
  }
  assert.equal(server.state.createCalls, 0);

  const created = await runGoogleDriveSync({ confirmFirstUpload: true }, h.deps);
  assert.equal(created.status, 'completed');
  if (created.status === 'completed') {
    assert.equal(created.remoteFile.name, 'Petrobras_Enfase_Operacao_Jr.json');
  }
  assert.equal(server.state.createCalls, 1);
  assert.equal(server.state.files[0].meta.name, 'Petrobras_Enfase_Operacao_Jr.json');
});

test('04. Caso A — Migração dedicada renomeia PLATAFORMA TRANSPETRO.json via PATCH somente metadados, preservando ID, Base64 e SHA-256', async () => {
  const largeBase64 = `data:image/png;base64,${'X'.repeat(120_000)}`;
  const legacyPayload = await createV23Payload({
    completedDays: ['day-1', 'day-2'],
    scheduleNotes: { 'day-1': 'Nota importante' },
    customMaterials: {
      sec1: {
        notes: 'Resumo',
        mindMaps: [{ id: 'img-1', name: 'Fluxo', dataUrl: largeBase64, createdAt: '2026-12-01' }],
      },
    },
  });
  const exactPreJson = JSON.stringify(legacyPayload, null, 2);
  const preSha = legacyPayload.integrity!.sha256!;
  const originalFileId = '1A_PRESERVED_DRIVE_FILE_ID_999';

  const server = createMigrationMockServer({
    files: [
      {
        meta: {
          id: originalFileId,
          name: 'PLATAFORMA TRANSPETRO.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-01T15:00:00.000Z',
          version: '7',
          headRevisionId: 'rev-7',
          size: exactPreJson.length,
          md5Checksum: 'm7',
          trashed: false,
        },
        content: exactPreJson,
      },
    ],
  });

  const h = createHarness({ initialLocal: legacyPayload, server });

  // 1) Sem confirmação explícita: valida schema/SHA-256 e pede confirmação sem alterar nada no Drive
  const ask = await migrateLegacyDriveBackupFile({}, h.deps);
  assert.equal(ask.status, 'confirmation_required');
  if (ask.status === 'confirmation_required') {
    assert.equal(ask.legacyFile.id, originalFileId);
    assert.equal(ask.targetFileName, 'Petrobras_Enfase_Operacao_Jr.json');
    assert.equal(ask.remoteSha256, preSha);
  }
  assert.equal(server.state.metadataPatchCalls, 0);
  assert.equal(server.state.files[0].meta.name, 'PLATAFORMA TRANSPETRO.json');

  // 2) Com confirmação explícita: renomeia somente metadados via /drive/v3/files/{id}
  const done = await migrateLegacyDriveBackupFile({ confirmRename: true }, h.deps);
  assert.equal(done.status, 'migrated');
  if (done.status === 'migrated') {
    assert.equal(done.remoteFile.id, originalFileId);
    assert.equal(done.remoteFile.name, 'Petrobras_Enfase_Operacao_Jr.json');
    assert.equal(done.migrationReport.preservedFileId, originalFileId);
    assert.equal(done.migrationReport.idPreserved, true);
    assert.equal(done.migrationReport.nameConfirmed, true);
    assert.equal(done.migrationReport.integrityConfirmed, true);
    assert.equal(done.migrationReport.preRenameSha256, preSha);
    assert.equal(done.migrationReport.postRenameSha256, preSha);
  }

  // Confirma que não houve criação nem reupload de conteúdo — apenas PATCH de metadados
  assert.equal(server.state.files.length, 1);
  assert.equal(server.state.createCalls, 0);
  assert.equal(server.state.uploadPatchCalls, 0);
  assert.equal(server.state.metadataPatchCalls, 1);
  assert.ok(server.state.metadataPatchUrls[0].startsWith(`/drive/v3/files/${originalFileId}`));
  assert.equal(server.state.files[0].meta.id, originalFileId);
  assert.equal(server.state.files[0].meta.name, 'Petrobras_Enfase_Operacao_Jr.json');
  assert.equal(server.state.files[0].content, exactPreJson);

  const postParsed = JSON.parse(server.state.files[0].content) as CompleteBackupPayload;
  assert.equal(postParsed.version, '2.3');
  assert.equal(await verifyChecksumIntegrity(postParsed), 'verified');
  assert.equal(postParsed.data.modules.material_estudo_custom.sec1.mindMaps[0].dataUrl, largeBase64);
});

test('05. Caso A integrado — runGoogleDriveSync migra arquivo legado com confirmação e continua mesclagem preservando File ID', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-local'] });
  const remote = await createV23Payload({ completedDays: ['day-1', 'day-remote'] });
  const legacyId = '1B_LEGACY_FILE_INTEGRATED';

  const server = createMigrationMockServer({
    files: [
      {
        meta: {
          id: legacyId,
          name: 'PLATAFORMA TRANSPETRO.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-01T10:00:00.000Z',
          version: '3',
          headRevisionId: 'rev-3',
          size: 1000,
          md5Checksum: 'm3',
          trashed: false,
        },
        content: JSON.stringify(remote),
      },
    ],
  });

  const h = createHarness({
    initialLocal: local,
    initialBase: {
      key: 'uid-mig-1::device-mig-01',
      firebaseUid: 'uid-mig-1',
      deviceId: 'device-mig-01',
      schemaVersion: '2.3',
      payload: base,
      payloadSha256: base.integrity!.sha256!,
      driveFileId: legacyId,
      driveRevisionId: 'rev-3',
      driveVersion: '3',
      driveModifiedTime: '2026-12-01T10:00:00.000Z',
      syncedAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
      source: 'drive_sync',
    },
    server,
  });

  const prompt = await runGoogleDriveSync({}, h.deps);
  assert.equal(prompt.status, 'confirmation_required');
  if (prompt.status === 'confirmation_required') {
    assert.equal(prompt.confirmationKind, 'rename_legacy_remote');
    assert.equal(prompt.legacyFile?.id, legacyId);
  }
  assert.equal(server.state.metadataPatchCalls, 0);

  const synced = await runGoogleDriveSync({ confirmRenameLegacyRemote: true }, h.deps);
  assert.equal(synced.status, 'completed');
  if (synced.status === 'completed') {
    assert.equal(synced.remoteFile.id, legacyId);
    assert.equal(synced.remoteFile.name, 'Petrobras_Enfase_Operacao_Jr.json');
    assert.equal(synced.migrationReport?.migrated, true);
    assert.equal(synced.migrationReport?.preservedFileId, legacyId);
    assert.equal(synced.migrationReport?.idPreserved, true);
    assert.equal(synced.migrationReport?.nameConfirmed, true);
    assert.equal(synced.migrationReport?.integrityConfirmed, true);
  }
  assert.equal(server.state.files.length, 1);
  assert.equal(server.state.createCalls, 0);
  assert.equal(server.state.metadataPatchCalls, 1);
  assert.deepEqual(
    h.getBase()?.payload.data.legacy.legado_completed_days,
    ['day-1', 'day-local', 'day-remote']
  );
  assert.equal(h.getBase()?.driveFileId, legacyId);
});

test('06. Caso D — Existência simultânea do arquivo novo e antigo interrompe imediatamente sem gravar ou excluir nenhum arquivo', async () => {
  const payload = await createV23Payload({ completedDays: ['day-1'] });
  const raw = JSON.stringify(payload);
  const server = createMigrationMockServer({
    files: [
      {
        meta: {
          id: 'id-official-both',
          name: 'Petrobras_Enfase_Operacao_Jr.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-02T10:00:00.000Z',
          version: '2',
          headRevisionId: 'rev-2',
          size: raw.length,
          md5Checksum: 'mo',
          trashed: false,
        },
        content: raw,
      },
      {
        meta: {
          id: 'id-legacy-both',
          name: 'PLATAFORMA TRANSPETRO.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-01T10:00:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: raw.length,
          md5Checksum: 'ml',
          trashed: false,
        },
        content: raw,
      },
    ],
  });

  const h = createHarness({ initialLocal: payload, server });
  const syncRes = await runGoogleDriveSync({ confirmRenameLegacyRemote: true }, h.deps);
  assert.equal(syncRes.status, 'blocked_both_files_exist');
  if (syncRes.status === 'blocked_both_files_exist') {
    assert.equal(syncRes.officialFile.id, 'id-official-both');
    assert.equal(syncRes.legacyFile.id, 'id-legacy-both');
  }

  const migRes = await migrateLegacyDriveBackupFile({ confirmRename: true }, h.deps);
  assert.equal(migRes.status, 'blocked_both_files_exist');
  assert.equal(server.state.files.length, 2);
  assert.equal(server.state.createCalls, 0);
  assert.equal(server.state.uploadPatchCalls, 0);
  assert.equal(server.state.metadataPatchCalls, 0);
});

test('07. Caso E — Duplicatas com nome oficial ou antigo bloqueiam sem escolha arbitrária e listam os IDs', async () => {
  const payload = await createV23Payload({ completedDays: ['day-1'] });
  const raw = JSON.stringify(payload);

  // Duplicata do nome antigo
  const serverDupLegacy = createMigrationMockServer({
    files: [
      {
        meta: {
          id: 'dup-leg-1',
          name: 'PLATAFORMA TRANSPETRO.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-01T09:00:00.000Z',
          version: '1',
          headRevisionId: 'r1',
          size: raw.length,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: raw,
      },
      {
        meta: {
          id: 'dup-leg-2',
          name: 'PLATAFORMA TRANSPETRO.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-01T10:00:00.000Z',
          version: '1',
          headRevisionId: 'r2',
          size: raw.length,
          md5Checksum: 'm2',
          trashed: false,
        },
        content: raw,
      },
    ],
  });
  const h1 = createHarness({ initialLocal: payload, server: serverDupLegacy });
  const res1 = await runGoogleDriveSync({ confirmRenameLegacyRemote: true }, h1.deps);
  assert.equal(res1.status, 'blocked_duplicate_files');
  if (res1.status === 'blocked_duplicate_files') {
    assert.equal(res1.duplicateFileName, 'PLATAFORMA TRANSPETRO.json');
    assert.deepEqual(res1.duplicates.map((d) => d.id), ['dup-leg-1', 'dup-leg-2']);
  }
  assert.equal(serverDupLegacy.state.metadataPatchCalls, 0);
});

test('08. Caso F — Falha durante renomeação não cria novo arquivo, preserva arquivo legado intacto e permite retry seguro', async () => {
  const payload = await createV23Payload({ completedDays: ['day-1'] });
  const raw = JSON.stringify(payload);
  const legacyId = 'id-retry-safe';
  const server = createMigrationMockServer({
    forceRename500: true,
    files: [
      {
        meta: {
          id: legacyId,
          name: 'PLATAFORMA TRANSPETRO.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-01T10:00:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: raw.length,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: raw,
      },
    ],
  });

  const h = createHarness({ initialLocal: payload, server });
  const failed = await migrateLegacyDriveBackupFile({ confirmRename: true }, h.deps);
  assert.equal(failed.status, 'failed');
  if (failed.status === 'failed') {
    assert.equal(failed.failedStep, 'migrating_remote_name');
    assert.equal(failed.errorCode, 'server_error');
    assert.equal(failed.legacyPreserved, true);
  }
  assert.equal(server.state.files.length, 1);
  assert.equal(server.state.createCalls, 0);
  assert.equal(server.state.files[0].meta.name, 'PLATAFORMA TRANSPETRO.json');
  assert.equal(server.state.files[0].content, raw);

  // Nova tentativa após recuperação do erro
  server.state.forceRename500 = false;
  const recovered = await migrateLegacyDriveBackupFile({ confirmRename: true }, h.deps);
  assert.equal(recovered.status, 'migrated');
  if (recovered.status === 'migrated') {
    assert.equal(recovered.remoteFile.id, legacyId);
    assert.equal(recovered.remoteFile.name, 'Petrobras_Enfase_Operacao_Jr.json');
  }
  assert.equal(server.state.files.length, 1);
  assert.equal(server.state.createCalls, 0);
});

test('09. Divergência pós-renomeação no conteúdo é detectada sem atualizar BASE', async () => {
  const payload = await createV23Payload({ completedDays: ['day-1'] });
  const raw = JSON.stringify(payload);
  const server = createMigrationMockServer({
    tamperOnRename: true,
    files: [
      {
        meta: {
          id: 'id-tamper-rename',
          name: 'PLATAFORMA TRANSPETRO.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-01T10:00:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: raw.length,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: raw,
      },
    ],
  });

  const h = createHarness({ initialLocal: payload, server });
  const res = await migrateLegacyDriveBackupFile({ confirmRename: true }, h.deps);
  assert.equal(res.status, 'failed');
  if (res.status === 'failed') {
    assert.equal(res.failedStep, 'verifying_remote_rename');
    assert.equal(res.errorCode, 'post_rename_integrity_mismatch');
  }
  assert.equal(h.getBase(), null);
});

test('10. Conta Google divergente bloqueia migração antes mesmo de localizar ou renomear arquivo legado', async () => {
  const payload = await createV23Payload({ completedDays: ['day-1'] });
  const server = createMigrationMockServer({
    driveEmail: 'conta.errada@gmail.com',
    files: [
      {
        meta: {
          id: 'id-account-guard',
          name: 'PLATAFORMA TRANSPETRO.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-01T10:00:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: 500,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: JSON.stringify(payload),
      },
    ],
  });

  const h = createHarness({
    initialLocal: payload,
    expectedEmail: 'conta.certa@gmail.com',
    server,
  });

  const res = await migrateLegacyDriveBackupFile({ confirmRename: true }, h.deps);
  assert.equal(res.status, 'failed');
  if (res.status === 'failed') {
    assert.equal(res.failedStep, 'checking_drive_identity');
    assert.equal(res.errorCode, 'account_mismatch');
  }
  assert.equal(server.state.metadataPatchCalls, 0);
  assert.equal(server.state.files[0].meta.name, 'PLATAFORMA TRANSPETRO.json');
});

test('11. expectedFileId impede renomeação se File ID divergir e confirma migração exata quando corresponder', async () => {
  const payload = await createV23Payload({ completedDays: ['day-1'] });
  const raw = JSON.stringify(payload, null, 2);
  const targetId = '1RscIaWoLAbjBWpoJsEicMpzKWv5iiXKA';
  const server = createMigrationMockServer({
    files: [
      {
        meta: {
          id: targetId,
          name: 'PLATAFORMA TRANSPETRO.json',
          mimeType: 'application/json',
          modifiedTime: '2026-12-01T10:00:00.000Z',
          version: '1',
          headRevisionId: 'rev-1',
          size: raw.length,
          md5Checksum: 'm1',
          trashed: false,
        },
        content: raw,
      },
    ],
  });

  const h = createHarness({ initialLocal: payload, server });

  const mismatch = await migrateLegacyDriveBackupFile(
    { confirmRename: true, expectedFileId: 'ID_DIFERENTE_QUALQUER' },
    h.deps
  );
  assert.equal(mismatch.status, 'failed');
  if (mismatch.status === 'failed') {
    assert.equal(mismatch.errorCode, 'unexpected_file_id');
  }
  assert.equal(server.state.metadataPatchCalls, 0);

  const ok = await migrateLegacyDriveBackupFile(
    { confirmRename: true, expectedFileId: targetId },
    h.deps
  );
  assert.equal(ok.status, 'migrated');
  if (ok.status === 'migrated') {
    assert.equal(ok.remoteFile.id, targetId);
    assert.equal(ok.remoteFile.name, 'Petrobras_Enfase_Operacao_Jr.json');
  }
  assert.equal(server.state.metadataPatchCalls, 1);
  assert.equal(server.state.createCalls, 0);
  assert.equal(server.state.uploadPatchCalls, 0);
  assert.equal(h.getBase(), null);
});

