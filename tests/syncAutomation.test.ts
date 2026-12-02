import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKUP_APP_NAME,
  BACKUP_FILE_NAME,
  BACKUP_MODULES_REGISTRY,
  BACKUP_SCHEMA_VERSION,
  LEGACY_DRIVE_BACKUP_FILE_NAME,
  STORAGE_KEYS,
} from '../src/utils/backupRegistry';
import type { CompleteBackupPayload } from '../src/utils/backupMigration';
import {
  buildIntegrityCanonicalTarget,
  computeSha256Hex,
  computeSyncDigest,
  validateBackupPayloadStructure,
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
import type { SyncOrchestratorDeps } from '../src/services/googleDriveSyncOrchestrator';
import {
  createSyncAutomationController,
  DEFAULT_AUTOSAVE_INTERVAL_MS,
  SYNC_AUTOMATION_PREFS_STORAGE_KEY,
} from '../src/services/syncAutomationService';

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

function createFakeClockAndTimers() {
  let currentMs = 1796212800000;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; runAt: number; ms: number }>();

  return {
    now: () => currentMs,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, runAt: currentMs + ms, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    },
    activeTimerCount: () => timers.size,
    getNextTimerMs: () => {
      const list = Array.from(timers.values());
      return list.length > 0 ? list[0].ms : null;
    },
    advanceBy: async (deltaMs: number) => {
      currentMs += deltaMs;
      for (const [id, entry] of Array.from(timers.entries())) {
        if (entry.runAt <= currentMs) {
          timers.delete(id);
          entry.fn();
          await Promise.resolve();
          await Promise.resolve();
        }
      }
    },
  };
}

interface MockDriveState {
  files: Array<{ meta: DriveFileMetadata; content: string }>;
  nextVersion: number;
  forceAuth401?: boolean;
  forceUpload500?: boolean;
  forceRename500?: boolean;
  tamperPostWrite?: boolean;
  uploadDelayMs?: number;
  patchCount: number;
  metadataPatchCount: number;
  createCount: number;
  listCount: number;
  searchQueries: string[];
}

function createMockFetch(state: MockDriveState, driveEmail = 'aluno@petro.test'): typeof fetch {
  const jsonRes = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method || 'GET').toUpperCase();

    if (state.forceAuth401) {
      return jsonRes({ error: { message: 'Invalid Credentials' } }, 401);
    }

    if (url.pathname === '/drive/v3/about') {
      return jsonRes({
        user: { emailAddress: driveEmail, displayName: 'Aluno', permissionId: 'p-1' },
      });
    }

    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      state.listCount += 1;
      const q = url.searchParams.get('q') || '';
      state.searchQueries.push(q);
      const nameMatch = q.match(/name='([^']+)'/);
      const filtered = state.files.filter((f) => {
        if (f.meta.trashed) return false;
        if (nameMatch && f.meta.name !== nameMatch[1]) return false;
        return true;
      });
      return jsonRes({ files: filtered.map((f) => f.meta) });
    }

    if (url.pathname.startsWith('/drive/v3/files/') && method === 'PATCH') {
      if (state.forceRename500 || state.forceUpload500) {
        return jsonRes({ error: { message: 'Rename Error' } }, 500);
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
      state.metadataPatchCount += 1;
      return jsonRes(found.meta);
    }

    if (url.pathname.startsWith('/drive/v3/files/') && method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length));
      const found = state.files.find((f) => f.meta.id === id);
      if (!found) return jsonRes({ error: { message: 'Not found' } }, 404);
      if (url.searchParams.get('alt') === 'media') {
        return new Response(found.content, { status: 200 });
      }
      return jsonRes(found.meta);
    }

    if (url.pathname.startsWith('/upload/drive/v3/files') && (method === 'PATCH' || method === 'POST')) {
      if (state.uploadDelayMs) {
        await new Promise((r) => setTimeout(r, state.uploadDelayMs));
      }
      if (state.forceUpload500) {
        return jsonRes({ error: { message: 'Server Error' } }, 500);
      }
      const rawBody = String(init?.body || '');
      const boundary = rawBody.match(/^--([^\r\n]+)\r\n/)?.[1] || '';
      const parts = rawBody.split(`--${boundary}`).slice(1, -1);
      const bodyPart = parts[1].slice(parts[1].indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
      const ver = state.nextVersion++;
      let stored = bodyPart;
      if (state.tamperPostWrite) {
        const parsed = JSON.parse(bodyPart);
        parsed.integrity.sha256 = 'a'.repeat(64);
        stored = JSON.stringify(parsed);
      }

      if (method === 'POST') {
        const meta: DriveFileMetadata = {
          id: `file-${ver}`,
          name: BACKUP_FILE_NAME,
          mimeType: 'application/json',
          modifiedTime: new Date(1796212800000 + ver * 1000).toISOString(),
          version: String(ver),
          headRevisionId: `rev-${ver}`,
          size: stored.length,
          md5Checksum: `md5-${ver}`,
          trashed: false,
        };
        state.files.push({ meta, content: stored });
        state.createCount += 1;
        return jsonRes(meta);
      } else {
        const id = decodeURIComponent(url.pathname.slice('/upload/drive/v3/files/'.length));
        const found = state.files.find((f) => f.meta.id === id)!;
        found.meta = {
          ...found.meta,
          modifiedTime: new Date(1796212800000 + ver * 1000).toISOString(),
          version: String(ver),
          headRevisionId: `rev-${ver}`,
          size: stored.length,
          md5Checksum: `md5-${ver}`,
        };
        found.content = stored;
        state.patchCount += 1;
        return jsonRes(found.meta);
      }
    }

    return jsonRes({ error: { message: 'Unhandled' } }, 404);
  };
}

async function createAutomationTestHarness(opts?: {
  uid?: string;
  email?: string;
  initialLocal?: CompleteBackupPayload;
  initialBasePayload?: CompleteBackupPayload | null;
  initialRemotePayload?: CompleteBackupPayload | null;
  hasDriveAuth?: boolean;
  isOnline?: boolean;
  autosaveIntervalMs?: number;
  reconnectCooldownMs?: number;
  uploadDelayMs?: number;
}) {
  const uid = opts?.uid ?? 'uid-auto-1';
  const email = opts?.email ?? 'aluno@petro.test';
  let currentUid: string | null = uid;
  let ramToken: string | null = opts?.hasDriveAuth === false ? null : 'ram-token-abc';
  let signOutCalls = 0;
  let clearTokenCalls = 0;
  let isOnline = opts?.isOnline ?? true;

  let currentLocal = structuredClone(
    opts?.initialLocal ?? (await createV23Payload({ completedDays: ['day-1'] }))
  );

  const remoteFiles: MockDriveState['files'] = [];
  if (opts?.initialRemotePayload) {
    const json = JSON.stringify(opts.initialRemotePayload);
    remoteFiles.push({
      meta: {
        id: 'drive-file-1',
        name: BACKUP_FILE_NAME,
        mimeType: 'application/json',
        modifiedTime: '2026-12-02T11:00:00.000Z',
        version: '1',
        headRevisionId: 'rev-1',
        size: json.length,
        md5Checksum: 'm1',
        trashed: false,
      },
      content: json,
    });
  }

  const driveState: MockDriveState = {
    files: remoteFiles,
    nextVersion: 2,
    uploadDelayMs: opts?.uploadDelayMs,
    patchCount: 0,
    metadataPatchCount: 0,
    createCount: 0,
    listCount: 0,
    searchQueries: [],
  };

  let baseRecord: SyncBaseSnapshotRecord | null = opts?.initialBasePayload
    ? {
        key: `${uid}::device-1`,
        firebaseUid: uid,
        deviceId: 'device-1',
        schemaVersion: BACKUP_SCHEMA_VERSION,
        payload: structuredClone(opts.initialBasePayload),
        payloadSha256: opts.initialBasePayload.integrity!.sha256!,
        driveFileId: 'drive-file-1',
        driveRevisionId: 'rev-1',
        driveVersion: '1',
        driveModifiedTime: '2026-12-02T11:00:00.000Z',
        syncedAt: '2026-12-02T11:00:00.000Z',
        updatedAt: '2026-12-02T11:00:00.000Z',
        source: 'drive_sync',
      }
    : null;

  const storage = new MemoryStorage();
  const vaults = new Map<string, UidWorkspaceVaultRecord>();
  let rollback: UidWorkspaceVaultRecord | null = null;

  const workspaceMgr = createUidWorkspaceManager({
    localStorage: storage,
    captureSnapshot: async () => structuredClone(currentLocal),
    applyRestore: (p) => {
      currentLocal = structuredClone(p);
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

  const clock = createFakeClockAndTimers();
  const drive = createGoogleDriveClient({
    fetchImpl: createMockFetch(driveState, email),
    onAuthExpired: () => {
      ramToken = null;
    },
  });

  const orchestratorDeps: SyncOrchestratorDeps = {
    getCurrentAuthUser: () =>
      currentUid
        ? { uid: currentUid, email, displayName: 'Aluno', photoURL: null }
        : null,
    getDriveAccessToken: () => ramToken,
    clearDriveAccessToken: () => {
      ramToken = null;
      clearTokenCalls += 1;
    },
    drive,
    getOrCreateDeviceId: async () => 'device-1',
    loadBase: async (reqUid) => (reqUid === uid && baseRecord ? structuredClone(baseRecord) : null),
    saveBase: async (input) => {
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
        syncedAt: new Date(clock.now()).toISOString(),
        updatedAt: new Date(clock.now()).toISOString(),
        source: input.source,
      };
      return structuredClone(baseRecord);
    },
    captureLocalBackup: async () => ({
      payload: structuredClone(currentLocal),
      report: validateBackupPayloadStructure(currentLocal),
    }),
    inspectRemoteJson: inspectBackupFromJsonString,
    applyLocalRestore: (p) => {
      currentLocal = structuredClone(p);
      return {
        success: true,
        message: 'Restaurado',
        restoredKeysCount: 5,
        warnings: [],
        errors: [],
        hadRollbackSnapshot: true,
      };
    },
    evaluateUidWorkspace: workspaceMgr.evaluateWorkspaceForUid,
    persistUidVault: workspaceMgr.persistActiveUidVaultSnapshot,
    getUidSyncStatus: workspaceMgr.getUidSyncStatus,
    updateUidSyncStatus: workspaceMgr.updateUidSyncStatus,
  };

  let controller!: ReturnType<typeof createSyncAutomationController>;
  controller = createSyncAutomationController({
    autosaveIntervalMs: opts?.autosaveIntervalMs ?? DEFAULT_AUTOSAVE_INTERVAL_MS,
    reconnectCooldownMs: opts?.reconnectCooldownMs ?? 50,
    minRetryGapMs: 0,
    storage,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    orchestratorDeps,
    captureLocalDigestSync: () => {
      const digest = computeSyncDigest(buildIntegrityCanonicalTarget(currentLocal));
      const rc = currentLocal.manifest.totalRecords;
      return { digest, totalRecords: rc, hasStudyData: rc > 0 };
    },
    loadBaseImpl: async (reqUid) =>
      reqUid === uid && baseRecord ? structuredClone(baseRecord) : null,
    getOrCreateDeviceIdImpl: async () => 'device-1',
    evaluateUidWorkspaceImpl: workspaceMgr.evaluateWorkspaceForUid,
    getUidLastSyncAtImpl: (reqUid) => workspaceMgr.getUidSyncStatus(reqUid).lastSyncAt,
    clearDriveTokenImpl: () => {
      ramToken = null;
      clearTokenCalls += 1;
    },
    signOutFirebaseImpl: async () => {
      signOutCalls += 1;
      currentUid = null;
      controller.updateAuthAndNetworkState({
        isAuthenticated: false,
        firebaseUid: null,
        email: null,
        hasDriveAuthorization: false,
        isOnline,
      });
    },
  });

  controller.updateAuthAndNetworkState({
    isAuthenticated: true,
    firebaseUid: uid,
    email,
    hasDriveAuthorization: ramToken !== null,
    isOnline,
  });
  await controller.refreshInspection();

  return {
    controller,
    clock,
    driveState,
    storage,
    getLocal: () => currentLocal,
    setLocal: async (next: CompleteBackupPayload, notifyKey = STORAGE_KEYS.SCHEDULE_DAY_NOTES) => {
      currentLocal = structuredClone(next);
      controller.notifyLocalMutation(notifyKey);
    },
    getBase: () => baseRecord,
    setToken: (t: string | null) => {
      ramToken = t;
      controller.updateAuthAndNetworkState({
        isAuthenticated: Boolean(currentUid),
        firebaseUid: currentUid,
        email,
        hasDriveAuthorization: t !== null,
        isOnline,
      });
    },
    setOnline: (online: boolean) => {
      isOnline = online;
      controller.updateAuthAndNetworkState({
        isAuthenticated: Boolean(currentUid),
        firebaseUid: currentUid,
        email,
        hasDriveAuthorization: ramToken !== null,
        isOnline,
      });
    },
    switchUid: (nextUid: string | null) => {
      currentUid = nextUid;
      controller.updateAuthAndNetworkState({
        isAuthenticated: Boolean(nextUid),
        firebaseUid: nextUid,
        email: nextUid ? `${nextUid}@petro.test` : null,
        hasDriveAuthorization: ramToken !== null && Boolean(nextUid),
        isOnline,
      });
    },
    getSignOutCalls: () => signOutCalls,
    getClearTokenCalls: () => clearTokenCalls,
  };
}

// ============================================================================
// PARTE A — TESTES DAS 3 MODALIDADES DE AUTOMAÇÃO (1 a 20)
// ============================================================================

test('01. Sincronização manual preservada mesmo com autosave e ao-fechar desativados', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });

  assert.equal(h.controller.getSnapshot().preferences.manualEnabled, true);
  assert.equal(h.controller.getSnapshot().preferences.autosaveEnabled, false);
  const res = await h.controller.triggerManualSync();
  assert.equal(res?.status, 'completed');
  assert.equal(h.driveState.patchCount, 1);
  assert.equal(h.controller.getSnapshot().hasPendingChanges, false);
});

test('02. Autosave respeita intervalo padrão de 20 minutos e dispara quando habilitado', async () => {
  assert.equal(DEFAULT_AUTOSAVE_INTERVAL_MS, 20 * 60 * 1000);
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });

  h.controller.setModalityPreference('autosaveEnabled', true);
  assert.equal(h.clock.getNextTimerMs(), 20 * 60 * 1000);
  await h.clock.advanceBy(20 * 60 * 1000);
  // Aguarda conclusão da promise assíncrona do tick
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(h.driveState.patchCount, 1);
  assert.equal(h.controller.getSnapshot().hasPendingChanges, false);
});

test('03. Ausência de alterações não dispara upload nem requisição ao Drive durante autosave', async () => {
  const synced = await createV23Payload({ completedDays: ['day-1'] });
  const h = await createAutomationTestHarness({
    initialLocal: synced,
    initialBasePayload: synced,
    initialRemotePayload: synced,
  });

  assert.equal(h.controller.getSnapshot().hasPendingChanges, false);
  h.controller.setModalityPreference('autosaveEnabled', true);
  const outcome = await h.controller.handleAutosaveTick();
  assert.equal(outcome, null);
  assert.equal(h.driveState.listCount, 0);
  assert.equal(h.driveState.patchCount, 0);
});

test('04. Alteração local em módulo sincronizado é detectada imediatamente e marca pendência', async () => {
  const synced = await createV23Payload({ completedDays: ['day-1'] });
  const h = await createAutomationTestHarness({
    initialLocal: synced,
    initialBasePayload: synced,
    initialRemotePayload: synced,
  });

  assert.equal(h.controller.getSnapshot().hasPendingChanges, false);
  const modified = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  await h.setLocal(modified, STORAGE_KEYS.COMPLETED_DAYS);

  const snap = h.controller.getSnapshot();
  assert.equal(snap.hasPendingChanges, true);
  assert.equal(snap.changeState, 'pending_changes');
});

test('05. Sincronização automática concluída atualiza BASE, lastSyncAt e limpa estado pendente', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const h = await createAutomationTestHarness({
    initialLocal: base,
    initialBasePayload: base,
    initialRemotePayload: base,
  });
  h.controller.setModalityPreference('autosaveEnabled', true);

  await h.setLocal(await createV23Payload({ completedDays: ['day-1', 'day-new'] }));
  const outcome = await h.controller.handleAutosaveTick();
  assert.equal(outcome?.status, 'completed');

  const snap = h.controller.getSnapshot();
  assert.equal(snap.hasPendingChanges, false);
  assert.equal(snap.changeState, 'synchronized');
  assert.ok(snap.lastSyncAt);
  assert.deepEqual(h.getBase()?.payload.data.legacy.legado_completed_days, ['day-1', 'day-new']);
});

test('06. Conflito durante autosave interrompe gravação, preserva versões e pausa novas tentativas', async () => {
  const base = await createV23Payload({ scheduleNotes: { d1: 'Base' } });
  const local = await createV23Payload({ scheduleNotes: { d1: 'Local' } });
  const remote = await createV23Payload({ scheduleNotes: { d1: 'Remoto' } });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: remote,
  });

  h.controller.setModalityPreference('autosaveEnabled', true);
  const res = await h.controller.handleAutosaveTick();
  assert.equal(res?.status, 'conflicts_pending');
  assert.equal(h.driveState.patchCount, 0);
  assert.equal(h.controller.getSnapshot().changeState, 'conflicts_pending');
  assert.equal(h.controller.getSnapshot().pausedReason, 'conflicts');

  // Próximo tick não tenta sobrescrever enquanto conflito estiver aberto
  const nextTick = await h.controller.handleAutosaveTick();
  assert.equal(nextTick, null);
});

test('07. Token expirado pausa automação, preserva alterações locais e retoma após reconexão', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });
  h.driveState.forceAuth401 = true;
  h.controller.setModalityPreference('autosaveEnabled', true);

  const failed = await h.controller.handleAutosaveTick();
  assert.equal(failed?.status, 'failed');
  assert.equal(h.controller.getSnapshot().pausedReason, 'auth_expired');
  assert.equal(h.controller.getSnapshot().changeState, 'paused_auth');
  assert.deepEqual(h.getLocal().data.legacy.legado_completed_days, ['day-1', 'day-2']);

  // Token restaurado -> pausa é limpa e autosave funciona
  h.driveState.forceAuth401 = false;
  h.setToken('new-ram-token');
  assert.equal(h.controller.getSnapshot().pausedReason, null);
  const ok = await h.controller.handleAutosaveTick();
  assert.equal(ok?.status, 'completed');
});

test('08. Ausência de internet preserva dados locais e marca pendência offline sem upload', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-offline'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
    isOnline: false,
  });

  h.controller.setModalityPreference('autosaveEnabled', true);
  const res = await h.controller.handleAutosaveTick();
  assert.equal(res, null);
  assert.equal(h.controller.getSnapshot().changeState, 'offline_pending');
  assert.equal(h.driveState.patchCount, 0);
});

test('09. Retomada automática após retorno da internet respeita cooldown e conclui sincronização', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-offline'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
    isOnline: false,
    reconnectCooldownMs: 500,
  });

  h.controller.setModalityPreference('autosaveEnabled', true);
  h.setOnline(true);
  // Antes do cooldown não dispara ainda
  assert.equal(h.driveState.patchCount, 0);

  await h.clock.advanceBy(500);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.driveState.patchCount, 1);
  assert.equal(h.controller.getSnapshot().hasPendingChanges, false);
});

test('10. Prevenção de sincronizações simultâneas via single-flight lock', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
    uploadDelayMs: 30,
  });

  h.controller.setModalityPreference('autosaveEnabled', true);
  h.controller.setModalityPreference('syncOnCloseEnabled', true);

  const [rManual1, rManual2, rAutosave, rClose] = await Promise.all([
    h.controller.triggerManualSync(),
    h.controller.triggerManualSync(),
    h.controller.handleAutosaveTick(),
    h.controller.handleAppClosingSignal('visibility_hidden'),
  ]);

  assert.equal(rManual1?.status, 'completed');
  assert.equal(rManual2?.status, 'completed');
  assert.equal(rAutosave, null);
  assert.equal(rClose, null);
  assert.equal(h.driveState.patchCount, 1);
});

test('11. Alterações feitas DURANTE uma sincronização em andamento não são perdidas', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local1 = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local1,
    initialBasePayload: base,
    initialRemotePayload: base,
    uploadDelayMs: 40,
  });

  const syncPromise = h.controller.triggerManualSync();
  // Aguarda entrar no upload e então realiza nova edição local
  await new Promise((r) => setTimeout(r, 10));
  const localDuringUpload = await createV23Payload({ completedDays: ['day-1', 'day-2', 'day-3'] });
  await h.setLocal(localDuringUpload);

  const res = await syncPromise;
  assert.equal(res?.status, 'completed');
  // Como houve mutação durante o upload de day-2, day-3 continua marcado como pendente!
  assert.equal(h.controller.getSnapshot().hasPendingChanges, true);
  assert.equal(h.controller.getSnapshot().changeState, 'pending_changes');
});

test('12. Troca de Firebase UID interrompe automações anteriores e limpa temporizadores/estados', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const h = await createAutomationTestHarness({
    uid: 'uid-A',
    initialLocal: base,
    initialBasePayload: base,
    initialRemotePayload: base,
  });

  h.controller.setModalityPreference('autosaveEnabled', true);
  assert.ok(h.clock.activeTimerCount() > 0);

  h.switchUid('uid-B');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.controller.getSnapshot().firebaseUid, 'uid-B');
  assert.equal(h.controller.getSnapshot().preferences.autosaveEnabled, false);
  assert.equal(h.clock.activeTimerCount(), 0);
});

test('13. Logout interrompe temporizadores ativos e não dispara sincronização com a conta anterior', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });

  h.controller.setModalityPreference('autosaveEnabled', true);
  h.switchUid(null);
  await h.clock.advanceBy(20 * 60 * 1000);
  assert.equal(h.driveState.patchCount, 0);
  assert.deepEqual(h.getLocal().data.legacy.legado_completed_days, ['day-1', 'day-2']);
});

test('14. Tentativa de sincronização ao ocultar/fechar aba (visibilitychange e pagehide)', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-close'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });

  // Desativada -> não dispara
  assert.equal(await h.controller.handleAppClosingSignal('visibility_hidden'), null);
  assert.equal(h.driveState.patchCount, 0);

  // Ativada -> dispara melhor esforço e conclui quando há rede/sessão
  h.controller.setModalityPreference('syncOnCloseEnabled', true);
  const res = await h.controller.handleAppClosingSignal('pagehide');
  assert.equal(res?.status, 'completed');
  assert.equal(h.driveState.patchCount, 1);
});

test('15. Aviso beforeunload só é ativado quando há pendência real (nunca quando sincronizado)', async () => {
  const synced = await createV23Payload({ completedDays: ['day-1'] });
  const h = await createAutomationTestHarness({
    initialLocal: synced,
    initialBasePayload: synced,
    initialRemotePayload: synced,
  });

  h.controller.setModalityPreference('syncOnCloseEnabled', true);
  assert.equal(h.controller.shouldWarnBeforeUnload(), false);

  await h.setLocal(await createV23Payload({ completedDays: ['day-1', 'day-pending'] }));
  assert.equal(h.controller.shouldWarnBeforeUnload(), true);
});

test('16. Navegação para outra página / pagehide interrompido preserva estado pendente para retomada', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-nav'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });
  h.driveState.forceUpload500 = true;
  h.controller.setModalityPreference('syncOnCloseEnabled', true);

  const attempt = await h.controller.handleAppClosingSignal('pagehide');
  assert.equal(attempt?.status, 'failed');
  assert.equal(h.controller.getSnapshot().hasPendingChanges, true);
  assert.equal(h.getBase()?.payloadSha256, base.integrity!.sha256);
});

test('17. Recuperação na próxima abertura detecta pendência comparando LOCAL x BASE', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const localUnflushed = await createV23Payload({ completedDays: ['day-1', 'day-next-open'] });
  const h = await createAutomationTestHarness({
    initialLocal: localUnflushed,
    initialBasePayload: base,
    initialRemotePayload: base,
  });

  assert.equal(h.controller.getSnapshot().hasPendingChanges, true);
  const res = await h.controller.triggerManualSync();
  assert.equal(res?.status, 'completed');
  assert.equal(h.controller.getSnapshot().hasPendingChanges, false);
});

test('18. Preservação da BASE anterior quando autosave falha no upload', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });
  h.driveState.forceUpload500 = true;
  h.controller.setModalityPreference('autosaveEnabled', true);

  const res = await h.controller.handleAutosaveTick();
  assert.equal(res?.status, 'failed');
  assert.equal(h.getBase()?.payloadSha256, base.integrity!.sha256);
});

test('19. Preservação integral de Base64 em sincronização automática', async () => {
  const imgUrl = `data:image/png;base64,${'B'.repeat(250_000)}`;
  const base = await createV23Payload({ customMaterials: { sec1: { notes: '', mindMaps: [] } } });
  const local = await createV23Payload({
    customMaterials: {
      sec1: {
        notes: 'Com imagem',
        mindMaps: [{ id: 'm-1', name: 'Mapa', dataUrl: imgUrl, createdAt: '2026-12-02' }],
      },
    },
  });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });
  h.controller.setModalityPreference('autosaveEnabled', true);

  const res = await h.controller.handleAutosaveTick();
  assert.equal(res?.status, 'completed');
  assert.equal(
    h.getBase()?.payload.data.modules.material_estudo_custom.sec1.mindMaps[0].dataUrl,
    imgUrl
  );
});

test('20. Preferências das 3 modalidades persistem por UID sem prefixo transpetro_', async () => {
  const synced = await createV23Payload({ completedDays: ['day-1'] });
  const h = await createAutomationTestHarness({
    initialLocal: synced,
    initialBasePayload: synced,
    initialRemotePayload: synced,
  });

  h.controller.setModalityPreference('manualEnabled', true);
  h.controller.setModalityPreference('autosaveEnabled', true);
  h.controller.setModalityPreference('syncOnCloseEnabled', true);

  assert.equal(SYNC_AUTOMATION_PREFS_STORAGE_KEY.startsWith('transpetro_'), false);
  const raw = h.storage.getItem(SYNC_AUTOMATION_PREFS_STORAGE_KEY);
  assert.ok(raw);
  const parsed = JSON.parse(raw!);
  assert.deepEqual(parsed['uid-auto-1'], {
    manualEnabled: true,
    autosaveEnabled: true,
    syncOnCloseEnabled: true,
  });
});

// ============================================================================
// PARTE B — TESTES DA 4ª MODALIDADE: BOTÃO ENCERRAR SESSÃO (21 a 32)
// ============================================================================

test('21. ENCERRAR SESSÃO sem alterações pendentes encerra sem upload desnecessário', async () => {
  const synced = await createV23Payload({ completedDays: ['day-1'] });
  const h = await createAutomationTestHarness({
    initialLocal: synced,
    initialBasePayload: synced,
    initialRemotePayload: synced,
  });

  h.controller.openSafeSignOutDialog();
  assert.equal(h.controller.getSnapshot().safeSignOut.step, 'confirming');
  assert.equal(h.controller.getSnapshot().safeSignOut.hadPendingChanges, false);

  const result = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(result, 'completed');
  assert.equal(h.driveState.patchCount, 0);
  assert.equal(h.getClearTokenCalls(), 1);
  assert.equal(h.getSignOutCalls(), 1);
  assert.equal(h.controller.getSnapshot().safeSignOut.step, 'completed');
  assert.equal(h.controller.getSnapshot().safeSignOut.isOpen, true);
});

test('22. ENCERRAR SESSÃO com alterações pendentes sincroniza, verifica SHA-256, atualiza BASE e faz signOut', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-before-exit'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });

  h.controller.openSafeSignOutDialog();
  const result = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(result, 'completed');
  assert.equal(h.driveState.patchCount, 1);
  assert.deepEqual(
    h.getBase()?.payload.data.legacy.legado_completed_days,
    ['day-1', 'day-before-exit']
  );
  assert.equal(h.getClearTokenCalls(), 1);
  assert.equal(h.getSignOutCalls(), 1);
  assert.equal(h.controller.getSnapshot().safeSignOut.step, 'completed');
});

test('23. ENCERRAR SESSÃO sem internet não faz signOut e preserva dados locais', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-offline-exit'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
    isOnline: false,
  });

  const result = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(result, 'failed');
  assert.equal(h.getSignOutCalls(), 0);
  assert.equal(h.getClearTokenCalls(), 0);
  assert.equal(h.controller.getSnapshot().safeSignOut.canRetry, true);
  assert.deepEqual(
    h.getLocal().data.legacy.legado_completed_days,
    ['day-1', 'day-offline-exit']
  );
});

test('24. ENCERRAR SESSÃO com token OAuth expirado solicita reconexão e não encerra sessão', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
    hasDriveAuth: false,
  });

  const result = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(result, 'failed');
  assert.equal(h.getSignOutCalls(), 0);
  assert.equal(h.controller.getSnapshot().safeSignOut.canReconnectDrive, true);
});

test('25. ENCERRAR SESSÃO com conflito aguarda decisão e só encerra após resolução e confirmação remota', async () => {
  const base = await createV23Payload({ scheduleNotes: { d1: 'Base' } });
  const local = await createV23Payload({ scheduleNotes: { d1: 'Local' } });
  const remote = await createV23Payload({ scheduleNotes: { d1: 'Remoto' } });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: remote,
  });

  const step1 = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(step1, 'awaiting_conflicts');
  assert.equal(h.getSignOutCalls(), 0);
  assert.equal(h.driveState.patchCount, 0);

  const conflict = h.controller.getSnapshot().pendingConflictSession!.mergeResult.conflicts[0];
  const step2 = await h.controller.resolveConflictsAndFinishSafeSignOut({
    [conflict.id]: { conflictId: conflict.id, decision: 'keep_local' },
  });

  assert.equal(step2, 'completed');
  assert.equal(h.driveState.patchCount, 1);
  assert.equal(h.getSignOutCalls(), 1);
  assert.equal(h.getBase()?.payload.data.modules.cronograma_notas.d1, 'Local');
});

test('26. ENCERRAR SESSÃO com falha no upload preserva BASE e dados e não executa signOut', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });
  h.driveState.forceUpload500 = true;

  const result = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(result, 'failed');
  assert.equal(h.getSignOutCalls(), 0);
  assert.equal(h.getBase()?.payloadSha256, base.integrity!.sha256);
});

test('27. ENCERRAR SESSÃO com falha na verificação SHA-256 pós-gravação não faz signOut nem atualiza BASE', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });
  h.driveState.tamperPostWrite = true;

  const result = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(result, 'failed');
  assert.equal(h.getSignOutCalls(), 0);
  assert.equal(h.getBase()?.payloadSha256, base.integrity!.sha256);
});

test('28. Cancelamento pelo usuário durante ENCERRAR SESSÃO mantém autenticação e todos os dados', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
    uploadDelayMs: 40,
  });

  h.controller.setModalityPreference('autosaveEnabled', true);
  h.controller.openSafeSignOutDialog();
  const pendingExit = h.controller.confirmAndRunSafeSignOut();
  await new Promise((r) => setTimeout(r, 10));
  h.controller.cancelSafeSignOut();

  const res = await pendingExit;
  assert.equal(res, 'cancelled');
  assert.equal(h.getSignOutCalls(), 0);
  assert.equal(h.controller.getSnapshot().isAuthenticated, true);
  assert.equal(h.controller.getSnapshot().safeSignOut.step, 'idle');
});

test('29. ENCERRAR SESSÃO com sincronização já em andamento aguarda a mesma operação sem duplicar upload', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
    uploadDelayMs: 35,
  });

  const manualPromise = h.controller.triggerManualSync();
  const signOutPromise = h.controller.confirmAndRunSafeSignOut();

  const [mRes, sRes] = await Promise.all([manualPromise, signOutPromise]);
  assert.equal(mRes?.status, 'completed');
  assert.equal(sRes, 'completed');
  assert.equal(h.driveState.patchCount, 1);
  assert.equal(h.getSignOutCalls(), 1);
});

test('30. Autosave é impedido de iniciar durante o encerramento de sessão', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-2'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
    uploadDelayMs: 40,
  });
  h.controller.setModalityPreference('autosaveEnabled', true);

  const exitPromise = h.controller.confirmAndRunSafeSignOut();
  // Durante o encerramento, um tick de autosave não pode disparar segunda operação
  const autoDuringExit = await h.controller.handleAutosaveTick();
  assert.equal(autoDuringExit, null);
  assert.equal(await exitPromise, 'completed');
  assert.equal(h.driveState.patchCount, 1);
});

test('31. Temporizadores de automação são limpos integralmente ao concluir ENCERRAR SESSÃO', async () => {
  const synced = await createV23Payload({ completedDays: ['day-1'] });
  const h = await createAutomationTestHarness({
    initialLocal: synced,
    initialBasePayload: synced,
    initialRemotePayload: synced,
  });

  h.controller.setModalityPreference('autosaveEnabled', true);
  assert.ok(h.clock.activeTimerCount() > 0);

  const res = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(res, 'completed');
  assert.equal(h.clock.activeTimerCount(), 0);
});

test('32. Dados locais e BASE IndexedDB permanecem preservados após logout concluído', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-keep'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });

  const res = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(res, 'completed');
  assert.equal(h.controller.getSnapshot().isAuthenticated, false);
  assert.deepEqual(
    h.getLocal().data.legacy.legado_completed_days,
    ['day-1', 'day-keep']
  );
  assert.deepEqual(
    h.getBase()?.payload.data.legacy.legado_completed_days,
    ['day-1', 'day-keep']
  );
});

// ============================================================================
// PARTE C — TESTES DO NOVO NOME OFICIAL & MIGRAÇÃO NA AUTOMAÇÃO (33 a 36)
// ============================================================================

test('33. Sincronização manual, autosave 20min e ao-fechar operam com o novo nome Petrobras_Enfase_Operacao_Jr.json', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-manual'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });

  // 1) Manual
  const r1 = await h.controller.triggerManualSync();
  assert.equal(r1?.status, 'completed');
  if (r1?.status === 'completed') {
    assert.equal(r1.remoteFile.name, 'Petrobras_Enfase_Operacao_Jr.json');
  }
  assert.ok(h.driveState.searchQueries.some((q) => q.includes("name='Petrobras_Enfase_Operacao_Jr.json'")));

  // 2) Autosave (20 min)
  h.controller.setModalityPreference('autosaveEnabled', true);
  await h.setLocal(await createV23Payload({ completedDays: ['day-1', 'day-manual', 'day-auto'] }));
  await h.clock.advanceBy(20 * 60 * 1000);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.driveState.patchCount, 2);
  assert.equal(h.controller.getSnapshot().remoteStatus.file?.name, 'Petrobras_Enfase_Operacao_Jr.json');

  // 3) Ao fechar
  h.controller.setModalityPreference('syncOnCloseEnabled', true);
  await h.setLocal(await createV23Payload({ completedDays: ['day-1', 'day-manual', 'day-auto', 'day-close'] }));
  const r3 = await h.controller.handleAppClosingSignal('pagehide');
  assert.equal(r3?.status, 'completed');
  assert.equal(h.driveState.patchCount, 3);
  assert.equal(h.driveState.files[0].meta.name, BACKUP_FILE_NAME);
});

test('34. Autosave com apenas arquivo legado PLATAFORMA TRANSPETRO.json pausa sem renomear automaticamente e aceita confirmação manual', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-new'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });
  h.driveState.files[0].meta.name = LEGACY_DRIVE_BACKUP_FILE_NAME;
  h.driveState.files[0].meta.id = 'legacy-auto-id-99';

  h.controller.setModalityPreference('autosaveEnabled', true);
  const autoRes = await h.controller.handleAutosaveTick();
  assert.equal(autoRes?.status, 'confirmation_required');
  assert.equal(h.driveState.metadataPatchCount, 0);
  assert.equal(h.driveState.files[0].meta.name, LEGACY_DRIVE_BACKUP_FILE_NAME);
  assert.equal(h.controller.getSnapshot().pendingConfirmation?.kind, 'rename_legacy_remote');

  // Confirmação explícita do usuário
  const confirmed = await h.controller.triggerManualSync({ confirmRenameLegacyRemote: true });
  assert.equal(confirmed?.status, 'completed');
  assert.equal(h.driveState.metadataPatchCount, 1);
  assert.equal(h.driveState.createCount, 0);
  assert.equal(h.driveState.files[0].meta.id, 'legacy-auto-id-99');
  assert.equal(h.driveState.files[0].meta.name, 'Petrobras_Enfase_Operacao_Jr.json');
  if (confirmed?.status === 'completed') {
    assert.equal(confirmed.migrationReport?.migrated, true);
    assert.equal(confirmed.migrationReport?.preservedFileId, 'legacy-auto-id-99');
  }
});

test('35. ENCERRAR SESSÃO com arquivo legado exige confirmação explícita antes de renomear e concluir logout', async () => {
  const base = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-exit'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: base,
    initialRemotePayload: base,
  });
  h.driveState.files[0].meta.name = LEGACY_DRIVE_BACKUP_FILE_NAME;
  h.driveState.files[0].meta.id = 'legacy-exit-id-77';

  const firstExit = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(firstExit, 'awaiting_confirmation');
  assert.equal(h.getSignOutCalls(), 0);
  assert.equal(h.driveState.metadataPatchCount, 0);

  const confirmedExit = await h.controller.confirmAndRunSafeSignOut({ confirmRenameLegacyRemote: true });
  assert.equal(confirmedExit, 'completed');
  assert.equal(h.driveState.metadataPatchCount, 1);
  assert.equal(h.driveState.createCount, 0);
  assert.equal(h.driveState.files[0].meta.id, 'legacy-exit-id-77');
  assert.equal(h.driveState.files[0].meta.name, 'Petrobras_Enfase_Operacao_Jr.json');
  assert.equal(h.getSignOutCalls(), 1);
});

test('36. Existência simultânea de arquivo novo e legado bloqueia automação e ENCERRAR SESSÃO sem excluir nenhum arquivo', async () => {
  const synced = await createV23Payload({ completedDays: ['day-1'] });
  const local = await createV23Payload({ completedDays: ['day-1', 'day-local'] });
  const h = await createAutomationTestHarness({
    initialLocal: local,
    initialBasePayload: synced,
    initialRemotePayload: synced,
  });

  // Adiciona também o arquivo legado simultaneamente
  const legacyJson = JSON.stringify(synced);
  h.driveState.files.push({
    meta: {
      id: 'legacy-coexist-2',
      name: LEGACY_DRIVE_BACKUP_FILE_NAME,
      mimeType: 'application/json',
      modifiedTime: '2026-12-01T10:00:00.000Z',
      version: '1',
      headRevisionId: 'rev-legacy',
      size: legacyJson.length,
      md5Checksum: 'm-leg',
      trashed: false,
    },
    content: legacyJson,
  });

  const exitRes = await h.controller.confirmAndRunSafeSignOut();
  assert.equal(exitRes, 'failed');
  assert.equal(h.getSignOutCalls(), 0);
  assert.equal(h.driveState.files.length, 2);
  assert.equal(h.driveState.patchCount, 0);
  assert.equal(h.driveState.metadataPatchCount, 0);
  assert.equal(h.controller.getSnapshot().pausedReason, 'both_files_exist');
  assert.ok(h.controller.getSnapshot().bothFilesConflict?.officialFile.id === 'drive-file-1');
  assert.ok(h.controller.getSnapshot().bothFilesConflict?.legacyFile.id === 'legacy-coexist-2');
});

