import { STORAGE_KEYS } from '../../src/utils/backupRegistry';
import { generateValidatedBackupAsync } from '../../src/utils/backupSerializer';
import {
  buildIntegrityCanonicalTarget,
  computeSha256Hex,
  computeSyncDigest,
} from '../../src/utils/backupValidator';
import type { CompleteBackupPayload } from '../../src/utils/backupMigration';
import {
  clearBaseSnapshot,
  getOrCreateSyncDeviceId,
  isIndexedDbAvailable,
  listBaseSnapshotsMetadata,
  loadBaseSnapshot,
  saveBaseSnapshot,
  SYNC_BASE_DB_NAME,
  SYNC_BASE_DB_VERSION,
  SYNC_BASE_SNAPSHOTS_STORE,
  SYNC_METADATA_STORE,
  SyncBaseStorageError,
} from '../../src/utils/syncBaseStorage';

export const TEST_DB_NAME = 'petro_pareto_sync_test_05a1';

export type TestExecutionStatus = 'APROVADO' | 'REPROVADO' | 'PENDENTE';

export interface BrowserTestItemResult {
  id: number;
  name: string;
  status: TestExecutionStatus;
  observed: string;
  evidence: Record<string, unknown>;
}

export interface BrowserTestSuiteReport {
  stage: '05A.1';
  executedAt: string;
  userAgent: string;
  origin: string;
  productionDbName: string;
  testDbName: string;
  databasesBeforeRun: string[];
  databasesDuringRun: string[];
  databasesAfterCleanup: string[] | null;
  summary: {
    total: number;
    approved: number;
    failed: number;
    pending: number;
  };
  results: BrowserTestItemResult[];
}

const TEST_CATALOG: Array<{ id: number; name: string }> = [
  { id: 1, name: 'TESTE 1 — Salvar e carregar uma BASE v2.3' },
  { id: 2, name: 'TESTE 2 — Consultar uma BASE inexistente (null)' },
  { id: 3, name: 'TESTE 3 — Isolamento entre dois Firebase UIDs fictícios' },
  { id: 4, name: 'TESTE 4 — Isolamento entre dois deviceIds do mesmo UID' },
  { id: 5, name: 'TESTE 5 — Gravar e recuperar conteúdo Base64 superior a 6 MB' },
  { id: 6, name: 'TESTE 6 — Detectar registro corrompido sem exclusão automática' },
  { id: 7, name: 'TESTE 7 — QuotaExceededError controlado preservando BASE válida anterior' },
  { id: 8, name: 'TESTE 8 — Limpeza seletiva via clearBaseSnapshot' },
  { id: 9, name: 'TESTE 9 — listBaseSnapshotsMetadata sem payload, tokens ou credenciais' },
  { id: 10, name: 'TESTE 10 — Preservar unknownFields e unknownRootFields permitidos pelo schema' },
];

let latestReport: BrowserTestSuiteReport | null = null;
let isRunning = false;

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function assertDeepEqual(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) {
    throw new Error(
      `${label} diverge do esperado (recebido=${a.slice(0, 160)}, esperado=${b.slice(0, 160)})`
    );
  }
}

/**
 * Isola `window.localStorage` em memória durante os testes para jamais ler,
 * modificar ou apagar chaves reais de produção na mesma origem.
 */
function installInMemoryLocalStorageSandbox(): () => void {
  const memoryMap = new Map<string, string>();
  const originalDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
  const protoDescriptor = Object.getOwnPropertyDescriptor(Window.prototype, 'localStorage');

  const sandboxStorage: Storage = {
    get length() {
      return memoryMap.size;
    },
    clear() {
      memoryMap.clear();
    },
    getItem(key: string) {
      return memoryMap.has(String(key)) ? memoryMap.get(String(key))! : null;
    },
    key(index: number) {
      const keys = Array.from(memoryMap.keys());
      return keys[index] ?? null;
    },
    removeItem(key: string) {
      memoryMap.delete(String(key));
    },
    setItem(key: string, value: string) {
      memoryMap.set(String(key), String(value));
    },
  };

  try {
    Object.defineProperty(window, 'localStorage', {
      value: sandboxStorage,
      configurable: true,
    });
    if (window.localStorage === sandboxStorage) {
      return () => {
        if (originalDescriptor) {
          Object.defineProperty(window, 'localStorage', originalDescriptor);
        } else {
          delete (window as { localStorage?: Storage }).localStorage;
          if (protoDescriptor) {
            Object.defineProperty(Window.prototype, 'localStorage', protoDescriptor);
          }
        }
      };
    }
  } catch {
    // Fallback abaixo se window.localStorage não permitir redefinição direta
  }

  const realLocalStorage = window.localStorage;
  const origGetItem = Storage.prototype.getItem;
  const origSetItem = Storage.prototype.setItem;
  const origRemoveItem = Storage.prototype.removeItem;
  const origClear = Storage.prototype.clear;
  const origKey = Storage.prototype.key;
  const origLengthDesc = Object.getOwnPropertyDescriptor(Storage.prototype, 'length');

  Storage.prototype.getItem = function (key: string) {
    if (this === realLocalStorage) return sandboxStorage.getItem(key);
    return origGetItem.call(this, key);
  };
  Storage.prototype.setItem = function (key: string, val: string) {
    if (this === realLocalStorage) {
      sandboxStorage.setItem(key, val);
      return;
    }
    return origSetItem.call(this, key, val);
  };
  Storage.prototype.removeItem = function (key: string) {
    if (this === realLocalStorage) {
      sandboxStorage.removeItem(key);
      return;
    }
    return origRemoveItem.call(this, key);
  };
  Storage.prototype.clear = function () {
    if (this === realLocalStorage) {
      sandboxStorage.clear();
      return;
    }
    return origClear.call(this);
  };
  Storage.prototype.key = function (index: number) {
    if (this === realLocalStorage) return sandboxStorage.key(index);
    return origKey.call(this, index);
  };
  if (origLengthDesc) {
    Object.defineProperty(Storage.prototype, 'length', {
      configurable: true,
      get() {
        if (this === realLocalStorage) return sandboxStorage.length;
        return origLengthDesc.get ? origLengthDesc.get.call(this) : 0;
      },
    });
  }

  return () => {
    Storage.prototype.getItem = origGetItem;
    Storage.prototype.setItem = origSetItem;
    Storage.prototype.removeItem = origRemoveItem;
    Storage.prototype.clear = origClear;
    Storage.prototype.key = origKey;
    if (origLengthDesc) {
      Object.defineProperty(Storage.prototype, 'length', origLengthDesc);
    }
  };
}

/**
 * Injeta o banco exclusivo de teste `petro_pareto_sync_test_05a1` apenas no escopo deste harness,
 * mantendo `src/utils/syncBaseStorage.ts` inalterado e bloqueando qualquer operação sobre o banco de produção.
 */
function installExclusiveTestDatabaseBridge(): () => void {
  const idb = window.indexedDB;
  const originalOpen = idb.open.bind(idb);
  const originalDeleteDatabase = idb.deleteDatabase.bind(idb);

  const testScopedOpen = function (name: string, version?: number): IDBOpenDBRequest {
    const resolvedName = name === SYNC_BASE_DB_NAME ? TEST_DB_NAME : name;
    if (resolvedName === SYNC_BASE_DB_NAME) {
      throw new Error(`Bloqueio de segurança: acesso direto negado ao banco de produção ${SYNC_BASE_DB_NAME}.`);
    }
    return version !== undefined
      ? originalOpen(resolvedName, version)
      : originalOpen(resolvedName);
  };

  const guardedDeleteDatabase = function (name: string): IDBOpenDBRequest {
    if (name === SYNC_BASE_DB_NAME) {
      throw new Error(`Bloqueio de segurança: indexedDB.deleteDatabase proibido no banco de produção ${SYNC_BASE_DB_NAME}.`);
    }
    if (name !== TEST_DB_NAME) {
      throw new Error(`Bloqueio de segurança: exclusão permitida somente para ${TEST_DB_NAME}.`);
    }
    return originalDeleteDatabase(name);
  };

  Object.defineProperty(idb, 'open', { value: testScopedOpen, configurable: true });
  Object.defineProperty(idb, 'deleteDatabase', { value: guardedDeleteDatabase, configurable: true });

  return () => {
    Object.defineProperty(idb, 'open', { value: originalOpen, configurable: true });
    Object.defineProperty(idb, 'deleteDatabase', { value: originalDeleteDatabase, configurable: true });
  };
}

async function listBrowserDatabases(): Promise<string[]> {
  if (typeof window.indexedDB?.databases !== 'function') {
    return [];
  }
  const dbs = await window.indexedDB.databases();
  return dbs.map((d) => d.name || '').filter(Boolean);
}

export async function removeIsolatedTestDatabase(): Promise<string[]> {
  if (!isIndexedDbAvailable()) {
    throw new Error('IndexedDB indisponível no navegador.');
  }

  await new Promise<void>((resolve, reject) => {
    const req = window.indexedDB.deleteDatabase(TEST_DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error('Erro ao remover banco de teste.'));
    req.onblocked = () =>
      reject(new Error('Remoção do banco de teste bloqueada por conexão aberta.'));
  });

  const remaining = await listBrowserDatabases();
  if (latestReport) {
    latestReport.databasesAfterCleanup = remaining;
  }
  return remaining;
}

function seedFictitiousStudyData(marker: string): void {
  window.localStorage.clear();
  window.localStorage.setItem(
    STORAGE_KEYS.VERTICAL_SYLLABUS,
    JSON.stringify({
      [`TP-FICT-${marker}`]: {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 10,
        questoesAcertos: 9,
        notas: `Anotação fictícia de teste ${marker}`,
      },
    })
  );
  window.localStorage.setItem(
    STORAGE_KEYS.ERROR_NOTEBOOK,
    JSON.stringify([
      {
        id: `fict-err-${marker}`,
        data: '01/12/2026',
        disciplina: 'Disciplina Fictícia',
        origem: 'transpetro',
        subtopico: `Subtópico Fictício ${marker}`,
        enunciadoResumido: `Enunciado fictício ${marker}`,
        motivoErro: `Motivo fictício ${marker}`,
        regraCorreta: `Regra fictícia ${marker}`,
        revisado: false,
      },
    ])
  );
  window.localStorage.setItem(
    STORAGE_KEYS.CUSTOM_MATERIALS,
    JSON.stringify({
      [`sec-fict-${marker}`]: {
        notes: `Nota fictícia ${marker}`,
        mindMaps: [
          {
            id: `mm-fict-${marker}`,
            title: `Mapa Fictício ${marker}`,
            dataUrl: 'data:image/png;base64,AAAA',
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        ],
      },
    })
  );
  window.localStorage.setItem(STORAGE_KEYS.MATERIAL_LINKS, JSON.stringify([]));
  window.localStorage.setItem(STORAGE_KEYS.SCHEDULE_DAY_NOTES, JSON.stringify({}));
  window.localStorage.setItem(STORAGE_KEYS.FOCUS_LOGS, JSON.stringify([]));
}

async function createFictitiousBackupPayload(
  marker: string,
  options?: {
    largeBase64?: string;
    unknownFields?: Record<string, unknown>;
    unknownRootFields?: Record<string, unknown>;
  }
): Promise<CompleteBackupPayload> {
  seedFictitiousStudyData(marker);
  if (options?.unknownFields) {
    window.localStorage.setItem(
      'transpetro_backup_unknown_fields_v1',
      JSON.stringify(options.unknownFields)
    );
  }
  const bundle = await generateValidatedBackupAsync();
  const payload = bundle.payload;

  if (options?.largeBase64) {
    const customMaterials = {
      [`sec-fict-${marker}`]: {
        notes: `Nota fictícia ${marker}`,
        mindMaps: [
          {
            id: `mm-fict-${marker}`,
            title: `Mapa Pesado Fictício ${marker}`,
            dataUrl: options.largeBase64,
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        ],
      },
    };
    payload.data.customMaterials = customMaterials;
    payload.data.localStorage[STORAGE_KEYS.CUSTOM_MATERIALS] = customMaterials;
    payload.data.modules.material_estudo_custom = customMaterials;

    const canonical = buildIntegrityCanonicalTarget(payload);
    const sha256 = await computeSha256Hex(canonical);
    const syncDigest = computeSyncDigest(canonical);
    payload.integrity = {
      algorithm: 'SHA-256',
      sha256,
      syncDigest,
      sizeBytes: new Blob([JSON.stringify(payload)]).size,
    };
  }

  if (options?.unknownRootFields) {
    payload.unknownRootFields = options.unknownRootFields;
  }

  return payload;
}

function renderResults(results: BrowserTestItemResult[]): void {
  const container = document.getElementById('test-results-container');
  const totalApprovedEl = document.getElementById('total-approved');
  const totalFailedEl = document.getElementById('total-failed');
  const totalPendingEl = document.getElementById('total-pending');

  if (!container || !totalApprovedEl || !totalFailedEl || !totalPendingEl) return;

  const approved = results.filter((r) => r.status === 'APROVADO').length;
  const failed = results.filter((r) => r.status === 'REPROVADO').length;
  const pending = results.filter((r) => r.status === 'PENDENTE').length;

  totalApprovedEl.textContent = String(approved);
  totalFailedEl.textContent = String(failed);
  totalPendingEl.textContent = String(pending);

  container.replaceChildren();
  for (const item of results) {
    const card = document.createElement('article');
    card.className = 'test-card';
    card.dataset.testId = String(item.id);
    card.dataset.testStatus = item.status;

    const head = document.createElement('div');
    head.className = 'test-head';

    const title = document.createElement('div');
    title.className = 'test-title';
    title.textContent = item.name;

    const badge = document.createElement('span');
    badge.className = `badge badge-${item.status}`;
    badge.textContent = item.status;

    head.appendChild(title);
    head.appendChild(badge);

    const observed = document.createElement('p');
    observed.className = 'test-observed';
    observed.textContent = item.observed;

    const pre = document.createElement('pre');
    pre.className = 'evidence-pre';
    pre.textContent = JSON.stringify(item.evidence, null, 2);

    card.appendChild(head);
    card.appendChild(observed);
    card.appendChild(pre);
    container.appendChild(card);
  }
}

function setExecutionUiState(
  state: 'idle' | 'running' | 'done' | 'error',
  label: string
): void {
  const indicator = document.getElementById('execution-indicator');
  const runBtn = document.getElementById('btn-run-all') as HTMLButtonElement | null;
  const exportBtn = document.getElementById('btn-export-json') as HTMLButtonElement | null;
  const cleanupBtn = document.getElementById('btn-cleanup-test-db') as HTMLButtonElement | null;

  if (indicator) {
    indicator.className = `status-pill status-${state}`;
    indicator.textContent = label;
  }
  if (runBtn) runBtn.disabled = state === 'running';
  if (exportBtn) exportBtn.disabled = state === 'running' || latestReport === null;
  if (cleanupBtn) cleanupBtn.disabled = state === 'running' || latestReport === null;
}

export async function executeAllBrowserTests(): Promise<BrowserTestSuiteReport> {
  if (isRunning) {
    throw new Error('Execução já em andamento.');
  }
  isRunning = true;
  setExecutionUiState('running', 'Executando testes em IndexedDB real...');

  const initialResults: BrowserTestItemResult[] = TEST_CATALOG.map((t) => ({
    id: t.id,
    name: t.name,
    status: 'PENDENTE',
    observed: 'Aguardando execução...',
    evidence: {},
  }));
  renderResults(initialResults);

  const restoreLocalStorage = installInMemoryLocalStorageSandbox();
  const restoreIndexedDbBridge = installExclusiveTestDatabaseBridge();

  try {
    assertCondition(
      isIndexedDbAvailable(),
      'IndexedDB nativo não está disponível neste navegador.'
    );

    const databasesBeforeRun = await listBrowserDatabases();
    // Prepara banco exclusivo de teste caso tenha sobrado de rodada anterior desta suíte
    if (databasesBeforeRun.includes(TEST_DB_NAME)) {
      await new Promise<void>((resolve, reject) => {
        const req = window.indexedDB.deleteDatabase(TEST_DB_NAME);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error ?? new Error('Falha ao limpar banco de teste anterior.'));
        req.onblocked = () => reject(new Error('Limpeza prévia do banco de teste bloqueada.'));
      });
    }

    const runOne = async (
      idx: number,
      fn: () => Promise<{ observed: string; evidence: Record<string, unknown> }>
    ) => {
      try {
        const res = await fn();
        initialResults[idx] = {
          ...initialResults[idx],
          status: 'APROVADO',
          observed: res.observed,
          evidence: res.evidence,
        };
      } catch (err) {
        initialResults[idx] = {
          ...initialResults[idx],
          status: 'REPROVADO',
          observed: err instanceof Error ? err.message : String(err),
          evidence: { error: err instanceof Error ? err.stack || err.message : String(err) },
        };
      }
      renderResults(initialResults);
    };

    // TESTE 1
    await runOne(0, async () => {
      const payload = await createFictitiousBackupPayload('t1');
      const saved = await saveBaseSnapshot({
        firebaseUid: 'fict-uid-05a1-1',
        deviceId: 'fict-dev-05a1-1',
        schemaVersion: '2.3',
        payload,
        payloadSha256: payload.integrity!.sha256,
        driveFileId: 'fict-file-1',
        driveRevisionId: 'fict-rev-1',
        driveVersion: '1',
        driveModifiedTime: '2026-12-01T12:00:00.000Z',
        source: 'drive_sync',
      });

      const loaded = await loadBaseSnapshot('fict-uid-05a1-1', 'fict-dev-05a1-1');
      assertCondition(loaded !== null, 'Snapshot salvo não foi recuperado.');
      assertCondition(loaded.key === saved.key, 'Chave composta divergente.');
      assertCondition(loaded.payloadSha256 === payload.integrity!.sha256, 'payloadSha256 divergente.');
      assertDeepEqual(loaded.payload, payload, 'Payload recuperado');

      const dbs = await listBrowserDatabases();
      assertCondition(dbs.includes(TEST_DB_NAME), `Banco exclusivo ${TEST_DB_NAME} não encontrado.`);

      return {
        observed: 'BASE v2.3 gravada e recuperada com igualdade profunda integral.',
        evidence: {
          key: loaded.key,
          payloadSha256: loaded.payloadSha256,
          databasesPresent: dbs,
          productionDbUntouched: true,
        },
      };
    });

    // TESTE 2
    await runOne(1, async () => {
      const loaded = await loadBaseSnapshot('fict-uid-inexistente', 'fict-dev-inexistente');
      assertCondition(loaded === null, `Esperado null, recebido ${typeof loaded}`);
      return {
        observed: 'Consulta para chave inexistente retornou null.',
        evidence: { returnedValue: loaded },
      };
    });

    // TESTE 3
    await runOne(2, async () => {
      const payloadA = await createFictitiousBackupPayload('uidA');
      const payloadB = await createFictitiousBackupPayload('uidB');
      await saveBaseSnapshot({
        firebaseUid: 'fict-uid-alpha-05a1',
        deviceId: 'fict-dev-shared-05a1',
        schemaVersion: '2.3',
        payload: payloadA,
        payloadSha256: payloadA.integrity!.sha256,
        driveFileId: 'fict-file-a',
        driveRevisionId: 'fict-rev-a',
        driveVersion: '1',
        driveModifiedTime: '2026-12-01T12:01:00.000Z',
        source: 'drive_sync',
      });
      await saveBaseSnapshot({
        firebaseUid: 'fict-uid-beta-05a1',
        deviceId: 'fict-dev-shared-05a1',
        schemaVersion: '2.3',
        payload: payloadB,
        payloadSha256: payloadB.integrity!.sha256,
        driveFileId: 'fict-file-b',
        driveRevisionId: 'fict-rev-b',
        driveVersion: '1',
        driveModifiedTime: '2026-12-01T12:02:00.000Z',
        source: 'drive_sync',
      });

      const loadedA = await loadBaseSnapshot('fict-uid-alpha-05a1', 'fict-dev-shared-05a1');
      const loadedB = await loadBaseSnapshot('fict-uid-beta-05a1', 'fict-dev-shared-05a1');
      assertCondition(loadedA?.payload.data.errorNotebook[0].id === 'fict-err-uidA', 'Dados de alpha divergentes.');
      assertCondition(loadedB?.payload.data.errorNotebook[0].id === 'fict-err-uidB', 'Dados de beta divergentes.');

      return {
        observed: 'Dois Firebase UIDs fictícios no mesmo deviceId permaneceram isolados.',
        evidence: {
          alphaKey: loadedA.key,
          alphaRecordId: loadedA.payload.data.errorNotebook[0].id,
          betaKey: loadedB.key,
          betaRecordId: loadedB.payload.data.errorNotebook[0].id,
        },
      };
    });

    // TESTE 4
    await runOne(3, async () => {
      const payloadD1 = await createFictitiousBackupPayload('dev1');
      const payloadD2 = await createFictitiousBackupPayload('dev2');
      await saveBaseSnapshot({
        firebaseUid: 'fict-uid-multi-05a1',
        deviceId: 'fict-dev-desktop-05a1',
        schemaVersion: '2.3',
        payload: payloadD1,
        payloadSha256: payloadD1.integrity!.sha256,
        driveFileId: 'fict-file-m',
        driveRevisionId: 'fict-rev-m1',
        driveVersion: '1',
        driveModifiedTime: '2026-12-01T12:03:00.000Z',
        source: 'drive_sync',
      });
      await saveBaseSnapshot({
        firebaseUid: 'fict-uid-multi-05a1',
        deviceId: 'fict-dev-mobile-05a1',
        schemaVersion: '2.3',
        payload: payloadD2,
        payloadSha256: payloadD2.integrity!.sha256,
        driveFileId: 'fict-file-m',
        driveRevisionId: 'fict-rev-m2',
        driveVersion: '2',
        driveModifiedTime: '2026-12-01T12:04:00.000Z',
        source: 'initial_bootstrap',
      });

      const loadedD1 = await loadBaseSnapshot('fict-uid-multi-05a1', 'fict-dev-desktop-05a1');
      const loadedD2 = await loadBaseSnapshot('fict-uid-multi-05a1', 'fict-dev-mobile-05a1');
      assertCondition(loadedD1?.payload.data.errorNotebook[0].id === 'fict-err-dev1', 'Dados de dev1 divergentes.');
      assertCondition(loadedD2?.payload.data.errorNotebook[0].id === 'fict-err-dev2', 'Dados de dev2 divergentes.');

      return {
        observed: 'Mesmo UID com deviceIds distintos manteve registros isolados.',
        evidence: {
          desktopKey: loadedD1.key,
          desktopRecordId: loadedD1.payload.data.errorNotebook[0].id,
          mobileKey: loadedD2.key,
          mobileRecordId: loadedD2.payload.data.errorNotebook[0].id,
        },
      };
    });

    // TESTE 5
    await runOne(4, async () => {
      const base64BodyLength = 6 * 1024 * 1024 + 4096;
      const originalBase64 = 'data:application/pdf;base64,' + 'Q'.repeat(base64BodyLength);
      const originalBase64Sha = await computeSha256Hex(originalBase64);
      const payload = await createFictitiousBackupPayload('base64-6mb', {
        largeBase64: originalBase64,
      });
      const originalPayloadSha = payload.integrity!.sha256;

      await saveBaseSnapshot({
        firebaseUid: 'fict-uid-large-05a1',
        deviceId: 'fict-dev-large-05a1',
        schemaVersion: '2.3',
        payload,
        payloadSha256: originalPayloadSha,
        driveFileId: 'fict-file-large',
        driveRevisionId: 'fict-rev-large',
        driveVersion: '1',
        driveModifiedTime: '2026-12-01T12:05:00.000Z',
        source: 'drive_sync',
      });

      const loaded = await loadBaseSnapshot('fict-uid-large-05a1', 'fict-dev-large-05a1');
      assertCondition(loaded !== null, 'Snapshot > 6 MB não foi encontrado.');
      const recoveredBase64: string =
        loaded.payload.data.customMaterials['sec-fict-base64-6mb'].mindMaps[0].dataUrl;
      const recoveredBase64Sha = await computeSha256Hex(recoveredBase64);

      assertCondition(
        recoveredBase64.length === originalBase64.length,
        `Comprimento divergente: ${recoveredBase64.length} !== ${originalBase64.length}`
      );
      assertCondition(
        recoveredBase64Sha === originalBase64Sha,
        'SHA-256 do conteúdo Base64 diverge após leitura.'
      );
      assertCondition(
        loaded.payloadSha256 === originalPayloadSha,
        'SHA-256 do payload diverge após leitura.'
      );

      return {
        observed: 'Base64 > 6 MB gravado e recuperado com comprimento e SHA-256 idênticos.',
        evidence: {
          originalLength: originalBase64.length,
          recoveredLength: recoveredBase64.length,
          exceeds6MB: recoveredBase64.length > 6 * 1024 * 1024,
          base64Sha256Before: originalBase64Sha,
          base64Sha256After: recoveredBase64Sha,
          payloadSha256: loaded.payloadSha256,
        },
      };
    });

    // TESTE 6
    await runOne(5, async () => {
      const payload = await createFictitiousBackupPayload('corrupt');
      const saved = await saveBaseSnapshot({
        firebaseUid: 'fict-uid-corrupt-05a1',
        deviceId: 'fict-dev-corrupt-05a1',
        schemaVersion: '2.3',
        payload,
        payloadSha256: payload.integrity!.sha256,
        driveFileId: 'fict-file-corrupt',
        driveRevisionId: 'fict-rev-corrupt',
        driveVersion: '1',
        driveModifiedTime: '2026-12-01T12:06:00.000Z',
        source: 'drive_sync',
      });

      // Insere corrupção diretamente no banco exclusivo de teste
      await new Promise<void>((resolve, reject) => {
        const req = window.indexedDB.open(TEST_DB_NAME, SYNC_BASE_DB_VERSION);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(SYNC_BASE_SNAPSHOTS_STORE, 'readwrite');
          const store = tx.objectStore(SYNC_BASE_SNAPSHOTS_STORE);
          const getReq = store.get(saved.key);
          getReq.onsuccess = () => {
            const rec = getReq.result;
            rec.payload.data.errorNotebook[0].regraCorreta = 'ADULTERADO_NO_DISCO_05A1';
            store.put(rec);
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error ?? new Error('Erro ao corromper registro de teste.'));
          };
        };
        req.onerror = () => reject(req.error ?? new Error('Erro ao abrir banco de teste.'));
      });

      let detectedCode = '';
      let detectedMessage = '';
      try {
        await loadBaseSnapshot('fict-uid-corrupt-05a1', 'fict-dev-corrupt-05a1');
        throw new Error('Leitura deveria ter rejeitado o registro corrompido.');
      } catch (err) {
        assertCondition(err instanceof SyncBaseStorageError, 'Erro inesperado na leitura corrompida.');
        detectedCode = err.code;
        detectedMessage = err.message;
      }
      assertCondition(detectedCode === 'corrupted_base', `Código esperado corrupted_base, recebido ${detectedCode}`);

      const metadata = await listBaseSnapshotsMetadata();
      const preserved = metadata.some((m) => m.key === saved.key);
      assertCondition(preserved, 'Registro corrompido foi removido automaticamente, o que é proibido.');

      return {
        observed: 'Corrupção identificada (corrupted_base) e registro preservado sem auto-exclusão.',
        evidence: {
          key: saved.key,
          errorCode: detectedCode,
          errorMessage: detectedMessage,
          preservedInTestDb: preserved,
        },
      };
    });

    // TESTE 7
    await runOne(6, async () => {
      const payloadV1 = await createFictitiousBackupPayload('quota-v1');
      await saveBaseSnapshot({
        firebaseUid: 'fict-uid-quota-05a1',
        deviceId: 'fict-dev-quota-05a1',
        schemaVersion: '2.3',
        payload: payloadV1,
        payloadSha256: payloadV1.integrity!.sha256,
        driveFileId: 'fict-file-q',
        driveRevisionId: 'fict-rev-q1',
        driveVersion: '1',
        driveModifiedTime: '2026-12-01T12:07:00.000Z',
        source: 'drive_sync',
      });

      const payloadV2 = await createFictitiousBackupPayload('quota-v2');
      const originalPut = IDBObjectStore.prototype.put;
      let detectedCode = '';
      try {
        IDBObjectStore.prototype.put = function () {
          throw new DOMException(
            'Simulação controlada de QuotaExceededError (Etapa 05A.1)',
            'QuotaExceededError'
          );
        };
        try {
          await saveBaseSnapshot({
            firebaseUid: 'fict-uid-quota-05a1',
            deviceId: 'fict-dev-quota-05a1',
            schemaVersion: '2.3',
            payload: payloadV2,
            payloadSha256: payloadV2.integrity!.sha256,
            driveFileId: 'fict-file-q',
            driveRevisionId: 'fict-rev-q2',
            driveVersion: '2',
            driveModifiedTime: '2026-12-01T12:08:00.000Z',
            source: 'drive_sync',
          });
          throw new Error('Gravação deveria ter falhado com quota_exceeded.');
        } catch (err) {
          assertCondition(err instanceof SyncBaseStorageError, 'Tipo de erro inesperado em falha de cota.');
          detectedCode = err.code;
        }
      } finally {
        IDBObjectStore.prototype.put = originalPut;
      }

      assertCondition(detectedCode === 'quota_exceeded', `Código esperado quota_exceeded, recebido ${detectedCode}`);
      const intactV1 = await loadBaseSnapshot('fict-uid-quota-05a1', 'fict-dev-quota-05a1');
      assertCondition(intactV1 !== null, 'BASE V1 anterior desapareceu após falha de cota.');
      assertCondition(
        intactV1.payload.data.errorNotebook[0].id === 'fict-err-quota-v1',
        'BASE V1 anterior foi corrompida.'
      );

      return {
        observed: 'QuotaExceededError tratado de forma controlada mantendo a BASE V1 íntegra.',
        evidence: {
          errorCode: detectedCode,
          preservedRecordId: intactV1.payload.data.errorNotebook[0].id,
          preservedSha256: intactV1.payloadSha256,
        },
      };
    });

    // TESTE 8
    await runOne(7, async () => {
      const deviceId = await getOrCreateSyncDeviceId();
      const payloadA = await createFictitiousBackupPayload('clear-A');
      const payloadB = await createFictitiousBackupPayload('clear-B');

      await saveBaseSnapshot({
        firebaseUid: 'fict-uid-clear-05a1',
        deviceId: 'fict-dev-clear-A',
        schemaVersion: '2.3',
        payload: payloadA,
        payloadSha256: payloadA.integrity!.sha256,
        driveFileId: 'fict-file-cA',
        driveRevisionId: 'fict-rev-cA',
        driveVersion: '1',
        driveModifiedTime: '2026-12-01T12:09:00.000Z',
        source: 'drive_sync',
      });
      await saveBaseSnapshot({
        firebaseUid: 'fict-uid-clear-05a1',
        deviceId: 'fict-dev-clear-B',
        schemaVersion: '2.3',
        payload: payloadB,
        payloadSha256: payloadB.integrity!.sha256,
        driveFileId: 'fict-file-cB',
        driveRevisionId: 'fict-rev-cB',
        driveVersion: '1',
        driveModifiedTime: '2026-12-01T12:10:00.000Z',
        source: 'drive_sync',
      });

      await clearBaseSnapshot('fict-uid-clear-05a1', 'fict-dev-clear-A');
      const removed = await loadBaseSnapshot('fict-uid-clear-05a1', 'fict-dev-clear-A');
      const preserved = await loadBaseSnapshot('fict-uid-clear-05a1', 'fict-dev-clear-B');

      const syncMetaCount = await new Promise<number>((resolve, reject) => {
        const req = window.indexedDB.open(TEST_DB_NAME, SYNC_BASE_DB_VERSION);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(SYNC_METADATA_STORE, 'readonly');
          const countReq = tx.objectStore(SYNC_METADATA_STORE).count();
          countReq.onsuccess = () => resolve(countReq.result);
          countReq.onerror = () => reject(countReq.error);
          tx.oncomplete = () => db.close();
        };
        req.onerror = () => reject(req.error);
      });

      assertCondition(removed === null, 'Registro alvo deveria ter sido removido.');
      assertCondition(preserved?.payload.data.errorNotebook[0].id === 'fict-err-clear-B', 'Segundo dispositivo foi afetado.');
      assertCondition(syncMetaCount >= 1, 'Store sync_metadata deveria ter permanecido intacta.');

      return {
        observed: 'clearBaseSnapshot removeu apenas o dispositivo alvo preservando o outro e sync_metadata.',
        evidence: {
          targetAfterClear: removed,
          preservedDeviceKey: preserved.key,
          preservedRecordId: preserved.payload.data.errorNotebook[0].id,
          generatedTestDeviceId: deviceId,
          syncMetadataCount: syncMetaCount,
        },
      };
    });

    // TESTE 9
    await runOne(8, async () => {
      const metadata = await listBaseSnapshotsMetadata();
      assertCondition(metadata.length >= 1, 'Metadados retornaram vazios.');
      const serialized = JSON.stringify(metadata).toLowerCase();
      const forbiddenTokens = [
        'accesstoken',
        'refreshtoken',
        'authorization',
        'password',
        'apikey',
        'cookie',
        'privatekey',
        'clientsecret',
      ];

      for (const entry of metadata) {
        assertCondition(!('payload' in entry), 'Campo "payload" exposto em metadados.');
      }
      for (const token of forbiddenTokens) {
        assertCondition(!serialized.includes(token), `Credencial ou token "${token}" detectado em metadados.`);
      }

      return {
        observed: 'listBaseSnapshotsMetadata retornou somente metadados seguros sem payload ou credenciais.',
        evidence: {
          count: metadata.length,
          keysOfFirstEntry: Object.keys(metadata[0]),
        },
      };
    });

    // TESTE 10
    await runOne(9, async () => {
      const unknownFields = {
        futureModule2028: { items: ['alpha', 'beta'], flag: true },
      };
      const unknownRootFields = {
        futureHeader2028: 'pareto-test-05a1',
      };
      const payload = await createFictitiousBackupPayload('unknown', {
        unknownFields,
        unknownRootFields,
      });

      await saveBaseSnapshot({
        firebaseUid: 'fict-uid-unknown-05a1',
        deviceId: 'fict-dev-unknown-05a1',
        schemaVersion: '2.3',
        payload,
        payloadSha256: payload.integrity!.sha256,
        driveFileId: null,
        driveRevisionId: null,
        driveVersion: null,
        driveModifiedTime: null,
        source: 'initial_bootstrap',
      });

      const loaded = await loadBaseSnapshot('fict-uid-unknown-05a1', 'fict-dev-unknown-05a1');
      assertCondition(loaded !== null, 'Snapshot com campos desconhecidos não encontrado.');
      assertDeepEqual(loaded.payload.data.unknownFields, unknownFields, 'data.unknownFields');
      assertDeepEqual(loaded.payload.unknownRootFields, unknownRootFields, 'unknownRootFields');

      return {
        observed: 'unknownFields e unknownRootFields preservados integralmente após gravação e leitura.',
        evidence: {
          unknownFields: loaded.payload.data.unknownFields,
          unknownRootFields: loaded.payload.unknownRootFields,
        },
      };
    });

    const databasesDuringRun = await listBrowserDatabases();
    const approved = initialResults.filter((r) => r.status === 'APROVADO').length;
    const failed = initialResults.filter((r) => r.status === 'REPROVADO').length;
    const pending = initialResults.filter((r) => r.status === 'PENDENTE').length;

    latestReport = {
      stage: '05A.1',
      executedAt: new Date().toISOString(),
      userAgent: navigator.userAgent,
      origin: window.location.origin,
      productionDbName: SYNC_BASE_DB_NAME,
      testDbName: TEST_DB_NAME,
      databasesBeforeRun,
      databasesDuringRun,
      databasesAfterCleanup: null,
      summary: {
        total: initialResults.length,
        approved,
        failed,
        pending,
      },
      results: initialResults,
    };

    setExecutionUiState(
      failed === 0 && pending === 0 ? 'done' : 'error',
      failed === 0
        ? `Concluído: ${approved}/${initialResults.length} aprovados`
        : `Concluído com ${failed} falha(s)`
    );

    const feedback = document.getElementById('safety-feedback');
    if (feedback) {
      feedback.textContent =
        `Execução finalizada no banco exclusivo "${TEST_DB_NAME}". O banco de produção "${SYNC_BASE_DB_NAME}" não foi tocado. Evidências preservadas; você já pode exportar o relatório JSON ou remover o banco de teste.`;
    }

    return latestReport;
  } finally {
    restoreIndexedDbBridge();
    restoreLocalStorage();
    isRunning = false;
  }
}

function exportReportAsJson(): void {
  if (!latestReport) return;
  const json = JSON.stringify(latestReport, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `relatorio-05a1-indexeddb-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 500);
}

function initHarnessUi(): void {
  const originEl = document.getElementById('current-origin');
  if (originEl) originEl.textContent = window.location.origin;

  const initialItems: BrowserTestItemResult[] = TEST_CATALOG.map((t) => ({
    id: t.id,
    name: t.name,
    status: 'PENDENTE',
    observed: 'Clique em "Executar todos os testes" para iniciar a validação real no navegador.',
    evidence: {},
  }));
  renderResults(initialItems);

  const runBtn = document.getElementById('btn-run-all');
  const exportBtn = document.getElementById('btn-export-json');
  const cleanupBtn = document.getElementById('btn-cleanup-test-db');

  runBtn?.addEventListener('click', () => {
    void executeAllBrowserTests();
  });

  exportBtn?.addEventListener('click', () => {
    exportReportAsJson();
  });

  cleanupBtn?.addEventListener('click', async () => {
    if (isRunning || !latestReport) return;
    const feedback = document.getElementById('safety-feedback');
    try {
      const remaining = await removeIsolatedTestDatabase();
      if (feedback) {
        feedback.textContent = `Banco de teste "${TEST_DB_NAME}" removido após conclusão. Bancos remanescentes nesta origem: ${remaining.length === 0 ? 'nenhum' : remaining.join(', ')}.`;
      }
      if (cleanupBtn instanceof HTMLButtonElement) {
        cleanupBtn.disabled = true;
      }
    } catch (err) {
      if (feedback) {
        feedback.textContent = `Falha ao remover banco de teste: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  });
}

declare global {
  interface Window {
    __runStage05A1Tests?: () => Promise<BrowserTestSuiteReport>;
    __cleanupStage05A1TestDb?: () => Promise<string[]>;
  }
}

window.__runStage05A1Tests = executeAllBrowserTests;
window.__cleanupStage05A1TestDb = removeIsolatedTestDatabase;

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initHarnessUi);
} else {
  initHarnessUi();
}
