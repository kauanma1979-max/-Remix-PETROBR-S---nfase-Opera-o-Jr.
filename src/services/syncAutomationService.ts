/**
 * Serviço Central de Automação Inteligente de Sincronização & Encerramento Seguro
 * PETROBRAS — PARETO RECURSIVO
 *
 * Coordena as 4 modalidades sobre a infraestrutura validada:
 * 1. Manual ("Sincronizar agora")
 * 2. Autosave periódico a cada 20 minutos (somente quando há alterações pendentes)
 * 3. Melhor esforço ao ocultar/fechar aba (visibilitychange / pagehide / beforeunload condicional)
 * 4. Botão ENCERRAR SESSÃO com sincronização obrigatória prévia e confirmação remota SHA-256
 *
 * Garantias:
 * - Nunca mantém tokens OAuth fora da RAM
 * - Nunca executa duas sincronizações simultaneamente (single-flight lock)
 * - Nunca atualiza BASE antes da confirmação remota + SHA-256
 * - Preserva alterações feitas durante uma sincronização em andamento (localMutationSeq)
 * - Isola e limpa temporizadores/estados ao trocar Firebase UID ou sair
 */

import {
  EXCLUDED_STORAGE_KEYS,
  isKnownAppKeyPrefix,
  REGISTERED_KEY_TO_MODULE,
} from '../utils/backupRegistry';
import type { CompleteBackupPayload } from '../utils/backupMigration';
import { generateCompleteBackupSync } from '../utils/backupSerializer';
import {
  buildIntegrityCanonicalTarget,
  computeSyncDigest,
} from '../utils/backupValidator';
import type { ConflictResolutionChoice } from '../utils/syncConflictResolution';
import {
  getOrCreateSyncDeviceId,
  loadBaseSnapshot,
  SyncBaseStorageError,
  type SyncBaseSnapshotRecord,
} from '../utils/syncBaseStorage';
import {
  auditActiveLocalStudyStorage,
  createUidWorkspaceManager,
  type WorkspaceEvaluationResult,
} from '../utils/uidWorkspaceService';
import type { DriveFileMetadata } from './googleDriveService';
import {
  createDefaultSyncOrchestratorDeps,
  finalizeSyncWithResolvedConflicts,
  runGoogleDriveSync,
  SYNC_STEP_LABELS,
  type PendingSyncConflictSession,
  type RunSyncOptions,
  type SyncExecutionReport,
  type SyncOrchestrationOutcome,
  type SyncOrchestratorDeps,
  type SyncStepId,
} from './googleDriveSyncOrchestrator';

export const DEFAULT_AUTOSAVE_INTERVAL_MS = 20 * 60 * 1000;
export const DEFAULT_RECONNECT_COOLDOWN_MS = 15 * 1000;
export const DEFAULT_MIN_RETRY_GAP_MS = 30 * 1000;

/**
 * Chave de preferências de automação em localStorage.
 * Propositalmente NÃO começa com `transpetro_` para nunca entrar no JSON de backup v2.3.
 */
export const SYNC_AUTOMATION_PREFS_STORAGE_KEY = 'petro_pareto_sync_automation_prefs_v1';

export type SyncTriggerKind =
  | 'manual'
  | 'autosave'
  | 'reconnect'
  | 'close_visibility'
  | 'close_pagehide'
  | 'safe_signout'
  | 'conflict_resolution';

export type SyncChangeState =
  | 'synchronized'
  | 'pending_changes'
  | 'syncing'
  | 'interrupted'
  | 'conflicts_pending'
  | 'paused_auth'
  | 'offline_pending';

export type SyncPausedReason =
  | 'auth_expired'
  | 'offline'
  | 'conflicts'
  | 'confirmation_required'
  | 'uid_isolation'
  | 'duplicate_files'
  | 'both_files_exist'
  | null;

export interface SyncAutomationPreferences {
  manualEnabled: boolean;
  autosaveEnabled: boolean;
  syncOnCloseEnabled: boolean;
}

export type SafeSignOutStep =
  | 'idle'
  | 'confirming'
  | 'checking_changes'
  | 'preparing_sync'
  | 'syncing_drive'
  | 'verifying_integrity'
  | 'awaiting_confirmation'
  | 'awaiting_conflicts'
  | 'finalizing_session'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface SafeSignOutState {
  isOpen: boolean;
  step: SafeSignOutStep;
  errorCode: string | null;
  errorMessage: string | null;
  canReconnectDrive: boolean;
  canRetry: boolean;
  hadPendingChanges: boolean;
}

export interface SyncAutomationSnapshot {
  firebaseUid: string | null;
  deviceId: string | null;
  isAuthenticated: boolean;
  hasDriveAuthorization: boolean;
  isOnline: boolean;
  preferences: SyncAutomationPreferences;
  changeState: SyncChangeState;
  hasPendingChanges: boolean;
  localTotalRecords: number;
  localMutationSeq: number;
  lastLocalMutationAt: string | null;
  isSyncing: boolean;
  activeTrigger: SyncTriggerKind | null;
  syncProgress: { step: SyncStepId; label: string } | null;
  lastSyncAt: string | null;
  lastAutosaveAttemptAt: string | null;
  nextAutosaveAt: string | null;
  pausedReason: SyncPausedReason;
  lastReport: SyncExecutionReport | null;
  lastError: { step: SyncStepId; code: string; message: string } | null;
  pendingConflictSession: PendingSyncConflictSession | null;
  pendingConfirmation: {
    kind: 'create_first_remote' | 'recreate_missing_remote' | 'rename_legacy_remote';
    message: string;
    localTotalRecords: number;
    localSha256: string;
    legacyFile?: DriveFileMetadata;
    targetFileName?: string;
  } | null;
  duplicateFiles: DriveFileMetadata[];
  bothFilesConflict: {
    officialFile: DriveFileMetadata;
    legacyFile: DriveFileMetadata;
    message: string;
  } | null;
  uidIsolationEval: WorkspaceEvaluationResult | null;
  baseStatus: {
    status: 'loading' | 'absent' | 'present' | 'corrupted';
    record: SyncBaseSnapshotRecord | null;
    message?: string;
  };
  remoteStatus: {
    status: 'unchecked' | 'missing' | 'found' | 'duplicates' | 'both_exist' | 'legacy_only';
    file: DriveFileMetadata | null;
    duplicates: DriveFileMetadata[];
  };
  safeSignOut: SafeSignOutState;
}

export interface AutomationAuthStateInput {
  isAuthenticated: boolean;
  firebaseUid: string | null;
  email: string | null;
  hasDriveAuthorization: boolean;
  isOnline: boolean;
}

export interface SyncAutomationControllerDeps {
  autosaveIntervalMs?: number;
  reconnectCooldownMs?: number;
  minRetryGapMs?: number;
  storage?: Storage | null;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  orchestratorDeps?: SyncOrchestratorDeps;
  runSyncImpl?: (
    options?: RunSyncOptions,
    deps?: SyncOrchestratorDeps
  ) => Promise<SyncOrchestrationOutcome>;
  finalizeConflictsImpl?: typeof finalizeSyncWithResolvedConflicts;
  captureLocalDigestSync?: () => { digest: string; totalRecords: number; hasStudyData: boolean };
  loadBaseImpl?: (uid: string, deviceId?: string) => Promise<SyncBaseSnapshotRecord | null>;
  getOrCreateDeviceIdImpl?: () => Promise<string>;
  evaluateUidWorkspaceImpl?: (uid: string | null) => Promise<WorkspaceEvaluationResult>;
  getUidLastSyncAtImpl?: (uid: string) => string | null;
  signOutFirebaseImpl: () => Promise<void>;
  clearDriveTokenImpl: () => void;
}

export const DEFAULT_AUTOMATION_PREFS: SyncAutomationPreferences = {
  manualEnabled: true,
  autosaveEnabled: false,
  syncOnCloseEnabled: false,
};

function getSafeStorage(custom?: Storage | null): Storage | null {
  if (custom !== undefined) return custom;
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    return null;
  }
  return null;
}

export function isSyncedStudyStorageKey(key: string | null | undefined): boolean {
  if (!key) return false;
  if (EXCLUDED_STORAGE_KEYS.has(key)) return false;
  return REGISTERED_KEY_TO_MODULE.has(key) || isKnownAppKeyPrefix(key);
}

// Interceptador global único com contagem de assinantes (evita empilhar wrappers em StrictMode)
const globalStorageSubscribers = new Set<(key: string | undefined) => void>();
let isGlobalStorageHookInstalled = false;
let originalSetItem: ((key: string, value: string) => void) | null = null;
let originalRemoveItem: ((key: string) => void) | null = null;

function ensureGlobalStorageHook(): void {
  if (isGlobalStorageHookInstalled) return;
  if (typeof Storage === 'undefined' || typeof window === 'undefined') return;

  try {
    const proto = Storage.prototype;
    originalSetItem = proto.setItem;
    originalRemoveItem = proto.removeItem;

    proto.setItem = function (this: Storage, key: string, value: string) {
      const result = originalSetItem!.call(this, key, value);
      try {
        if (this === window.localStorage && isSyncedStudyStorageKey(key)) {
          globalStorageSubscribers.forEach((cb) => cb(key));
        }
      } catch {
        // ignore
      }
      return result;
    };

    proto.removeItem = function (this: Storage, key: string) {
      const result = originalRemoveItem!.call(this, key);
      try {
        if (this === window.localStorage && isSyncedStudyStorageKey(key)) {
          globalStorageSubscribers.forEach((cb) => cb(key));
        }
      } catch {
        // ignore
      }
      return result;
    };

    isGlobalStorageHookInstalled = true;
  } catch {
    // Ambiente sem suporte a patch em Storage.prototype
  }
}

export function subscribeGlobalLocalStorageStudyWrites(
  listener: (key: string | undefined) => void
): () => void {
  ensureGlobalStorageHook();
  globalStorageSubscribers.add(listener);
  return () => {
    globalStorageSubscribers.delete(listener);
  };
}

function readPreferencesForUid(
  storage: Storage | null,
  uid: string | null
): SyncAutomationPreferences {
  if (!storage || !uid) return { ...DEFAULT_AUTOMATION_PREFS };
  try {
    const raw = storage.getItem(SYNC_AUTOMATION_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_AUTOMATION_PREFS };
    const map = JSON.parse(raw) as Record<string, Partial<SyncAutomationPreferences>>;
    const entry = map?.[uid];
    if (!entry || typeof entry !== 'object') return { ...DEFAULT_AUTOMATION_PREFS };
    return {
      manualEnabled: entry.manualEnabled !== undefined ? Boolean(entry.manualEnabled) : true,
      autosaveEnabled: Boolean(entry.autosaveEnabled),
      syncOnCloseEnabled: Boolean(entry.syncOnCloseEnabled),
    };
  } catch {
    return { ...DEFAULT_AUTOMATION_PREFS };
  }
}

function writePreferencesForUid(
  storage: Storage | null,
  uid: string,
  prefs: SyncAutomationPreferences
): void {
  if (!storage || !uid) return;
  try {
    const raw = storage.getItem(SYNC_AUTOMATION_PREFS_STORAGE_KEY);
    const map: Record<string, SyncAutomationPreferences> = raw ? JSON.parse(raw) : {};
    map[uid] = { ...prefs };
    storage.setItem(SYNC_AUTOMATION_PREFS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

function computePayloadDigestSync(payload: CompleteBackupPayload): string {
  return computeSyncDigest(buildIntegrityCanonicalTarget(payload));
}

function defaultCaptureLocalDigestSync(storage: Storage | null): {
  digest: string;
  totalRecords: number;
  hasStudyData: boolean;
} {
  const bundle = generateCompleteBackupSync();
  const digest = computePayloadDigestSync(bundle.payload);
  const audit = auditActiveLocalStudyStorage(storage);
  return {
    digest,
    totalRecords: bundle.report.totalRecords,
    hasStudyData: audit.hasStudyData || bundle.report.totalRecords > 0,
  };
}

function createInitialSafeSignOutState(): SafeSignOutState {
  return {
    isOpen: false,
    step: 'idle',
    errorCode: null,
    errorMessage: null,
    canReconnectDrive: false,
    canRetry: false,
    hadPendingChanges: false,
  };
}

export function createSyncAutomationController(deps: SyncAutomationControllerDeps) {
  const autosaveIntervalMs = deps.autosaveIntervalMs ?? DEFAULT_AUTOSAVE_INTERVAL_MS;
  const reconnectCooldownMs = deps.reconnectCooldownMs ?? DEFAULT_RECONNECT_COOLDOWN_MS;
  const minRetryGapMs = deps.minRetryGapMs ?? DEFAULT_MIN_RETRY_GAP_MS;
  const storage = getSafeStorage(deps.storage);
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));

  const workspaceMgr = createUidWorkspaceManager({ localStorage: storage });
  const orchestratorDeps = deps.orchestratorDeps ?? createDefaultSyncOrchestratorDeps();
  const runSyncImpl = deps.runSyncImpl ?? runGoogleDriveSync;
  const finalizeConflictsImpl = deps.finalizeConflictsImpl ?? finalizeSyncWithResolvedConflicts;
  const loadBaseImpl = deps.loadBaseImpl ?? loadBaseSnapshot;
  const getOrCreateDeviceIdImpl = deps.getOrCreateDeviceIdImpl ?? getOrCreateSyncDeviceId;
  const evaluateUidWorkspaceImpl =
    deps.evaluateUidWorkspaceImpl ?? workspaceMgr.evaluateWorkspaceForUid;
  const getUidLastSyncAtImpl =
    deps.getUidLastSyncAtImpl ?? ((uid: string) => workspaceMgr.getUidSyncStatus(uid).lastSyncAt);
  const captureLocalDigest =
    deps.captureLocalDigestSync ?? (() => defaultCaptureLocalDigestSync(storage));

  let authState: AutomationAuthStateInput = {
    isAuthenticated: false,
    firebaseUid: null,
    email: null,
    hasDriveAuthorization: false,
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  };

  let deviceId: string | null = null;
  let preferences: SyncAutomationPreferences = { ...DEFAULT_AUTOMATION_PREFS };
  let baseStatus: SyncAutomationSnapshot['baseStatus'] = { status: 'absent', record: null };
  let remoteStatus: SyncAutomationSnapshot['remoteStatus'] = {
    status: 'unchecked',
    file: null,
    duplicates: [],
  };
  let baseDigest: string | null = null;

  let localMutationSeq = 0;
  let confirmedSyncedSeq = 0;
  let lastLocalMutationAt: string | null = null;
  let hasPendingChanges = false;
  let localTotalRecords = 0;

  let isSyncing = false;
  let activeTrigger: SyncTriggerKind | null = null;
  let syncProgress: { step: SyncStepId; label: string } | null = null;
  let activeSyncPromise: Promise<SyncOrchestrationOutcome> | null = null;
  let isShuttingDown = false;
  let isApplyingInternalSyncRestore = false;
  let sessionEpoch = 0;

  let lastSyncAt: string | null = null;
  let lastAutosaveAttemptAt: string | null = null;
  let nextAutosaveAt: string | null = null;
  let lastAutoAttemptTimestamp = 0;

  let pausedReason: SyncPausedReason = null;
  let lastReport: SyncExecutionReport | null = null;
  let lastError: SyncAutomationSnapshot['lastError'] = null;
  let pendingConflictSession: PendingSyncConflictSession | null = null;
  let pendingConfirmation: SyncAutomationSnapshot['pendingConfirmation'] = null;
  let duplicateFiles: DriveFileMetadata[] = [];
  let bothFilesConflict: SyncAutomationSnapshot['bothFilesConflict'] = null;
  let uidIsolationEval: WorkspaceEvaluationResult | null = null;
  let safeSignOut: SafeSignOutState = createInitialSafeSignOutState();

  let autosaveTimerId: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimerId: ReturnType<typeof setTimeout> | null = null;
  let signOutCancelled = false;

  const listeners = new Set<(snapshot: SyncAutomationSnapshot) => void>();

  function computeChangeState(): SyncChangeState {
    if (isSyncing) return 'syncing';
    if (pendingConflictSession) return 'conflicts_pending';
    if (pausedReason === 'auth_expired') return 'paused_auth';
    if (!authState.isOnline && hasPendingChanges) return 'offline_pending';
    if (lastError && hasPendingChanges) return 'interrupted';
    if (hasPendingChanges) return 'pending_changes';
    return 'synchronized';
  }

  function getSnapshot(): SyncAutomationSnapshot {
    return {
      firebaseUid: authState.firebaseUid,
      deviceId,
      isAuthenticated: authState.isAuthenticated,
      hasDriveAuthorization: authState.hasDriveAuthorization,
      isOnline: authState.isOnline,
      preferences: { ...preferences },
      changeState: computeChangeState(),
      hasPendingChanges,
      localTotalRecords,
      localMutationSeq,
      lastLocalMutationAt,
      isSyncing,
      activeTrigger,
      syncProgress: syncProgress ? { ...syncProgress } : null,
      lastSyncAt,
      lastAutosaveAttemptAt,
      nextAutosaveAt,
      pausedReason,
      lastReport,
      lastError: lastError ? { ...lastError } : null,
      pendingConflictSession,
      pendingConfirmation: pendingConfirmation ? { ...pendingConfirmation } : null,
      duplicateFiles: [...duplicateFiles],
      bothFilesConflict: bothFilesConflict ? { ...bothFilesConflict } : null,
      uidIsolationEval,
      baseStatus: { ...baseStatus },
      remoteStatus: { ...remoteStatus },
      safeSignOut: { ...safeSignOut },
    };
  }

  function emit(): void {
    const snap = getSnapshot();
    listeners.forEach((fn) => {
      try {
        fn(snap);
      } catch {
        // ignore listener errors
      }
    });
  }

  function clearAutosaveTimer(): void {
    if (autosaveTimerId !== null) {
      clearTimer(autosaveTimerId);
      autosaveTimerId = null;
    }
    nextAutosaveAt = null;
  }

  function clearReconnectTimer(): void {
    if (reconnectTimerId !== null) {
      clearTimer(reconnectTimerId);
      reconnectTimerId = null;
    }
  }

  function clearAllTimers(): void {
    clearAutosaveTimer();
    clearReconnectTimer();
  }

  function evaluatePendingChangesInternal(): boolean {
    try {
      const localSnap = captureLocalDigest();
      localTotalRecords = localSnap.totalRecords;

      if (baseStatus.status === 'present' && baseDigest) {
        hasPendingChanges =
          localSnap.digest !== baseDigest || localMutationSeq > confirmedSyncedSeq;
      } else {
        // Sem BASE confirmada: há pendência se existem dados locais de estudo ou mutação após limpeza
        hasPendingChanges = localSnap.hasStudyData || localMutationSeq > confirmedSyncedSeq;
      }
    } catch {
      hasPendingChanges = localMutationSeq > confirmedSyncedSeq;
    }
    return hasPendingChanges;
  }

  function canRunAutomaticBackgroundSync(): boolean {
    if (!authState.isAuthenticated || !authState.firebaseUid) return false;
    if (!authState.hasDriveAuthorization) return false;
    if (!authState.isOnline) return false;
    if (isShuttingDown || isSyncing) return false;
    if (pendingConflictSession || pendingConfirmation) return false;
    if (pausedReason === 'auth_expired' || pausedReason === 'conflicts') return false;
    if (
      pausedReason === 'uid_isolation' ||
      pausedReason === 'duplicate_files' ||
      pausedReason === 'both_files_exist'
    ) {
      return false;
    }
    return true;
  }

  function scheduleNextAutosave(): void {
    clearAutosaveTimer();

    if (
      !preferences.autosaveEnabled ||
      !authState.isAuthenticated ||
      !authState.firebaseUid ||
      isShuttingDown
    ) {
      return;
    }

    const nextMs = now() + autosaveIntervalMs;
    nextAutosaveAt = new Date(nextMs).toISOString();

    const scheduledUid = authState.firebaseUid;
    const scheduledEpoch = sessionEpoch;

    autosaveTimerId = setTimer(() => {
      autosaveTimerId = null;
      if (scheduledEpoch !== sessionEpoch || authState.firebaseUid !== scheduledUid) {
        return;
      }
      void handleAutosaveTick();
    }, autosaveIntervalMs);
  }

  async function refreshInspectionForActiveUid(epochSnapshot: number): Promise<void> {
    const uid = authState.firebaseUid;
    if (!uid) {
      deviceId = null;
      baseStatus = { status: 'absent', record: null };
      baseDigest = null;
      uidIsolationEval = null;
      lastSyncAt = null;
      evaluatePendingChangesInternal();
      emit();
      return;
    }

    lastSyncAt = getUidLastSyncAtImpl(uid);

    try {
      const resolvedDeviceId = await getOrCreateDeviceIdImpl();
      if (epochSnapshot !== sessionEpoch) return;
      deviceId = resolvedDeviceId;

      const evalRes = await evaluateUidWorkspaceImpl(uid);
      if (epochSnapshot !== sessionEpoch) return;
      uidIsolationEval = evalRes;

      baseStatus = { status: 'loading', record: null };
      emit();

      try {
        const rec = await loadBaseImpl(uid, resolvedDeviceId);
        if (epochSnapshot !== sessionEpoch) return;
        if (rec) {
          baseStatus = { status: 'present', record: rec };
          baseDigest = computePayloadDigestSync(rec.payload);
          if (!lastSyncAt) lastSyncAt = rec.syncedAt;
        } else {
          baseStatus = { status: 'absent', record: null };
          baseDigest = null;
        }
      } catch (err) {
        if (epochSnapshot !== sessionEpoch) return;
        if (err instanceof SyncBaseStorageError && err.code === 'corrupted_base') {
          baseStatus = { status: 'corrupted', record: null, message: err.message };
        } else {
          baseStatus = { status: 'absent', record: null };
        }
        baseDigest = null;
      }
    } catch {
      // Falhas passivas de leitura não bloqueiam o estudo offline
    }

    if (epochSnapshot !== sessionEpoch) return;
    evaluatePendingChangesInternal();
    emit();
  }

  function applyOutcomeToState(
    outcome: SyncOrchestrationOutcome,
    seqAtStart: number,
    epochAtStart: number
  ): void {
    if (epochAtStart !== sessionEpoch) return;

    if (outcome.status === 'completed') {
      lastReport = outcome;
      lastError = null;
      pausedReason = null;
      pendingConflictSession = null;
      pendingConfirmation = null;
      duplicateFiles = [];
      bothFilesConflict = null;
      lastSyncAt = outcome.syncedAt;
      remoteStatus = {
        status: 'found',
        file: outcome.remoteFile,
        duplicates: [],
      };
      confirmedSyncedSeq = seqAtStart;
      // Atualiza baseDigest em memória caso o carregamento assíncrono demore
      if (outcome.baseUpdated) {
        lastSyncAt = outcome.syncedAt;
      }
      return;
    }

    if (outcome.status === 'conflicts_pending') {
      pendingConflictSession = outcome.session;
      bothFilesConflict = null;
      remoteStatus = {
        status: 'found',
        file: outcome.session.remoteFileMeta,
        duplicates: [],
      };
      pausedReason = 'conflicts';
      lastError = null;
      pendingConfirmation = null;
      return;
    }

    if (outcome.status === 'confirmation_required') {
      bothFilesConflict = null;
      remoteStatus =
        outcome.confirmationKind === 'rename_legacy_remote' && outcome.legacyFile
          ? { status: 'legacy_only', file: outcome.legacyFile, duplicates: [] }
          : { status: 'missing', file: null, duplicates: [] };
      pendingConfirmation = {
        kind: outcome.confirmationKind,
        message: outcome.message,
        localTotalRecords: outcome.localTotalRecords,
        localSha256: outcome.localSha256,
        ...(outcome.legacyFile ? { legacyFile: outcome.legacyFile } : {}),
        ...(outcome.targetFileName ? { targetFileName: outcome.targetFileName } : {}),
      };
      pausedReason = 'confirmation_required';
      lastError = null;
      return;
    }

    if (outcome.status === 'blocked_duplicate_files') {
      bothFilesConflict = null;
      duplicateFiles = [...outcome.duplicates];
      remoteStatus = {
        status: 'duplicates',
        file: null,
        duplicates: outcome.duplicates,
      };
      pausedReason = 'duplicate_files';
      lastError = {
        step: 'locating_remote',
        code: 'duplicate_files',
        message: outcome.message,
      };
      return;
    }

    if (outcome.status === 'blocked_both_files_exist') {
      duplicateFiles = [];
      bothFilesConflict = {
        officialFile: outcome.officialFile,
        legacyFile: outcome.legacyFile,
        message: outcome.message,
      };
      remoteStatus = {
        status: 'both_exist',
        file: outcome.officialFile,
        duplicates: [outcome.officialFile, outcome.legacyFile],
      };
      pausedReason = 'both_files_exist';
      lastError = {
        step: 'locating_remote',
        code: 'both_files_exist',
        message: outcome.message,
      };
      return;
    }

    if (outcome.status === 'blocked_uid_isolation') {
      uidIsolationEval = outcome.evaluation;
      pausedReason = 'uid_isolation';
      lastError = {
        step: 'checking_uid_isolation',
        code: 'uid_isolation_required',
        message: outcome.message,
      };
      return;
    }

    // failed
    lastError = {
      step: outcome.failedStep,
      code: outcome.errorCode,
      message: outcome.message,
    };

    if (
      outcome.errorCode === 'auth_expired' ||
      outcome.errorCode === 'drive_token_required' ||
      outcome.errorCode === 'insufficient_scope' ||
      outcome.errorCode === 'account_mismatch'
    ) {
      pausedReason = 'auth_expired';
      if (
        outcome.errorCode === 'auth_expired' ||
        outcome.errorCode === 'drive_token_required'
      ) {
        authState = { ...authState, hasDriveAuthorization: false };
      }
    } else if (outcome.errorCode === 'offline' || outcome.errorCode === 'network_error') {
      pausedReason = 'offline';
    }
  }

  async function executeSingleFlightSync(
    trigger: SyncTriggerKind,
    options?: RunSyncOptions
  ): Promise<SyncOrchestrationOutcome> {
    if (activeSyncPromise) {
      return activeSyncPromise;
    }

    const epochAtStart = sessionEpoch;
    const seqAtStart = localMutationSeq;

    isSyncing = true;
    activeTrigger = trigger;
    syncProgress = { step: 'checking_auth', label: SYNC_STEP_LABELS.checking_auth };
    if (trigger === 'autosave' || trigger === 'reconnect') {
      lastAutosaveAttemptAt = new Date(now()).toISOString();
      lastAutoAttemptTimestamp = now();
    }
    emit();

    const wrappedDeps: SyncOrchestratorDeps = {
      ...orchestratorDeps,
      applyLocalRestore: (payload, restoreOpts) => {
        isApplyingInternalSyncRestore = true;
        try {
          return orchestratorDeps.applyLocalRestore(payload, restoreOpts);
        } finally {
          isApplyingInternalSyncRestore = false;
        }
      },
    };

    const runPromise = (async () => {
      try {
        const outcome = await runSyncImpl(
          {
            confirmFirstUpload: options?.confirmFirstUpload,
            confirmRecreateMissingRemote: options?.confirmRecreateMissingRemote,
            confirmRenameLegacyRemote: options?.confirmRenameLegacyRemote,
            onProgress: (step, label) => {
              if (epochAtStart !== sessionEpoch) return;
              syncProgress = { step, label };
              options?.onProgress?.(step, label);
              emit();
            },
          },
          wrappedDeps
        );

        applyOutcomeToState(outcome, seqAtStart, epochAtStart);
        await refreshInspectionForActiveUid(epochAtStart);
        return outcome;
      } finally {
        if (epochAtStart === sessionEpoch) {
          isSyncing = false;
          activeTrigger = null;
          syncProgress = null;
          activeSyncPromise = null;
          evaluatePendingChangesInternal();
          emit();
        } else {
          activeSyncPromise = null;
        }
      }
    })();

    activeSyncPromise = runPromise;
    return runPromise;
  }

  async function handleAutosaveTick(): Promise<SyncOrchestrationOutcome | null> {
    if (!preferences.autosaveEnabled) {
      clearAutosaveTimer();
      emit();
      return null;
    }

    lastAutosaveAttemptAt = new Date(now()).toISOString();
    evaluatePendingChangesInternal();

    if (!hasPendingChanges) {
      // Nada mudou localmente -> evita requisição/upload desnecessário
      scheduleNextAutosave();
      emit();
      return null;
    }

    if (!authState.isOnline) {
      pausedReason = 'offline';
      scheduleNextAutosave();
      emit();
      return null;
    }

    if (!authState.hasDriveAuthorization && authState.isAuthenticated) {
      pausedReason = 'auth_expired';
      scheduleNextAutosave();
      emit();
      return null;
    }

    if (!canRunAutomaticBackgroundSync()) {
      scheduleNextAutosave();
      emit();
      return null;
    }

    const outcome = await executeSingleFlightSync('autosave');
    scheduleNextAutosave();
    emit();
    return outcome;
  }

  async function triggerManualSync(
    options?: RunSyncOptions
  ): Promise<SyncOrchestrationOutcome | null> {
    if (!preferences.manualEnabled) {
      return null;
    }
    if (isSyncing && activeSyncPromise) {
      return activeSyncPromise;
    }
    const outcome = await executeSingleFlightSync('manual', options);
    if (preferences.autosaveEnabled && !isShuttingDown) {
      scheduleNextAutosave();
    }
    emit();
    return outcome;
  }

  async function resolvePendingConflicts(
    resolutions: Record<string, ConflictResolutionChoice>,
    onProgress?: (step: SyncStepId, label: string) => void
  ): Promise<SyncOrchestrationOutcome> {
    if (!pendingConflictSession) {
      throw new Error('Não há sessão de conflitos pendente para confirmar.');
    }
    if (activeSyncPromise) {
      return activeSyncPromise;
    }

    const session = pendingConflictSession;
    const epochAtStart = sessionEpoch;
    const seqAtStart = localMutationSeq;

    isSyncing = true;
    activeTrigger = 'conflict_resolution';
    syncProgress = { step: 'validating_merged', label: SYNC_STEP_LABELS.validating_merged };
    emit();

    const wrappedDeps: SyncOrchestratorDeps = {
      ...orchestratorDeps,
      applyLocalRestore: (payload, restoreOpts) => {
        isApplyingInternalSyncRestore = true;
        try {
          return orchestratorDeps.applyLocalRestore(payload, restoreOpts);
        } finally {
          isApplyingInternalSyncRestore = false;
        }
      },
    };

    const promise = (async () => {
      try {
        const outcome = await finalizeConflictsImpl({
          session,
          resolutions,
          deps: wrappedDeps,
          onProgress: (step, label) => {
            if (epochAtStart !== sessionEpoch) return;
            syncProgress = { step, label };
            onProgress?.(step, label);
            emit();
          },
        });
        applyOutcomeToState(outcome, seqAtStart, epochAtStart);
        await refreshInspectionForActiveUid(epochAtStart);
        return outcome;
      } finally {
        if (epochAtStart === sessionEpoch) {
          isSyncing = false;
          activeTrigger = null;
          syncProgress = null;
          activeSyncPromise = null;
          evaluatePendingChangesInternal();
          emit();
        } else {
          activeSyncPromise = null;
        }
      }
    })();

    activeSyncPromise = promise;
    const outcome = await promise;
    if (preferences.autosaveEnabled && !isShuttingDown) {
      scheduleNextAutosave();
    }
    return outcome;
  }

  function dismissConflictsWithoutApplying(): void {
    // Mantém session de conflitos disponível se o usuário apenas fechou o modal,
    // ou limpa apenas estado modal; dados locais, BASE e Drive não são tocados.
    emit();
  }

  function dismissConfirmationPrompt(): void {
    pendingConfirmation = null;
    if (pausedReason === 'confirmation_required') {
      pausedReason = null;
    }
    emit();
  }

  function notifyLocalMutation(sourceKey?: string): void {
    if (isApplyingInternalSyncRestore) return;
    if (sourceKey && !isSyncedStudyStorageKey(sourceKey)) return;

    localMutationSeq += 1;
    lastLocalMutationAt = new Date(now()).toISOString();
    evaluatePendingChangesInternal();
    emit();
  }

  function setModalityPreference(
    modality: keyof SyncAutomationPreferences,
    enabled: boolean
  ): void {
    preferences = {
      ...preferences,
      [modality]: Boolean(enabled),
    };
    if (authState.firebaseUid) {
      writePreferencesForUid(storage, authState.firebaseUid, preferences);
    }

    if (modality === 'autosaveEnabled') {
      if (enabled && !isShuttingDown && authState.isAuthenticated) {
        scheduleNextAutosave();
      } else {
        clearAutosaveTimer();
      }
    }
    emit();
  }

  function updateAuthAndNetworkState(next: AutomationAuthStateInput): void {
    const prevUid = authState.firebaseUid;
    const prevToken = authState.hasDriveAuthorization;
    const prevOnline = authState.isOnline;
    const uidChanged = prevUid !== next.firebaseUid;

    authState = { ...next };

    if (uidChanged) {
      const preserveCompletedSignOutModal =
        !next.firebaseUid &&
        (safeSignOut.step === 'finalizing_session' || safeSignOut.step === 'completed');
      const preservedSignOut = preserveCompletedSignOutModal
        ? { ...safeSignOut }
        : createInitialSafeSignOutState();

      // Troca de Firebase UID ou logout: interrompe automações anteriores e limpa estado transitório
      sessionEpoch += 1;
      clearAllTimers();
      isShuttingDown = false;
      isSyncing = false;
      activeTrigger = null;
      syncProgress = null;
      activeSyncPromise = null;
      pausedReason = null;
      lastError = null;
      lastReport = null;
      pendingConflictSession = null;
      pendingConfirmation = null;
      duplicateFiles = [];
      bothFilesConflict = null;
      remoteStatus = { status: 'unchecked', file: null, duplicates: [] };
      safeSignOut = preservedSignOut;
      confirmedSyncedSeq = localMutationSeq;

      preferences = readPreferencesForUid(storage, next.firebaseUid);

      const currentEpoch = sessionEpoch;
      void refreshInspectionForActiveUid(currentEpoch).then(() => {
        if (currentEpoch !== sessionEpoch) return;
        if (preferences.autosaveEnabled && next.isAuthenticated && !isShuttingDown) {
          scheduleNextAutosave();
        }
      });
      emit();
      return;
    }

    // Mesma conta: verifica retomada após reconexão OAuth
    if (next.hasDriveAuthorization && (!prevToken || pausedReason === 'auth_expired')) {
      if (pausedReason === 'auth_expired') {
        pausedReason = null;
        lastError = null;
      }
      if (safeSignOut.isOpen && safeSignOut.step === 'failed' && safeSignOut.canReconnectDrive) {
        safeSignOut = {
          ...safeSignOut,
          canReconnectDrive: false,
          errorMessage: 'Conta Google reconectada. Clique em tentar novamente para concluir.',
        };
      }
    } else if (prevToken && !next.hasDriveAuthorization && next.isAuthenticated) {
      if (preferences.autosaveEnabled) {
        pausedReason = 'auth_expired';
      }
    }

    // Retomada após volta da internet
    if (!prevOnline && next.isOnline) {
      if (pausedReason === 'offline') {
        pausedReason = null;
        lastError = null;
      }
      evaluatePendingChangesInternal();
      if (
        hasPendingChanges &&
        preferences.autosaveEnabled &&
        canRunAutomaticBackgroundSync() &&
        now() - lastAutoAttemptTimestamp >= minRetryGapMs
      ) {
        clearReconnectTimer();
        const epochAtOnline = sessionEpoch;
        reconnectTimerId = setTimer(() => {
          reconnectTimerId = null;
          if (epochAtOnline !== sessionEpoch) return;
          if (hasPendingChanges && canRunAutomaticBackgroundSync()) {
            void executeSingleFlightSync('reconnect').then(() => {
              if (preferences.autosaveEnabled && !isShuttingDown) {
                scheduleNextAutosave();
              }
            });
          }
        }, reconnectCooldownMs);
      }
    } else if (prevOnline && !next.isOnline) {
      clearReconnectTimer();
      evaluatePendingChangesInternal();
    }

    emit();
  }

  /**
   * Opção 3: tentativa de melhor esforço em visibilitychange === 'hidden' ou pagehide.
   * Nunca afirma que a gravação remota concluiu sem confirmação efetiva.
   */
  function handleAppClosingSignal(
    eventType: 'visibility_hidden' | 'pagehide'
  ): Promise<SyncOrchestrationOutcome | null> {
    if (!preferences.syncOnCloseEnabled || isShuttingDown) {
      return Promise.resolve(null);
    }
    evaluatePendingChangesInternal();
    if (!hasPendingChanges || !canRunAutomaticBackgroundSync()) {
      return Promise.resolve(null);
    }
    const trigger: SyncTriggerKind =
      eventType === 'visibility_hidden' ? 'close_visibility' : 'close_pagehide';
    return executeSingleFlightSync(trigger);
  }

  /**
   * Avalia se deve ativar o alerta nativo `beforeunload`.
   * Nunca exibe alerta desnecessário quando tudo já está sincronizado.
   */
  function shouldWarnBeforeUnload(): boolean {
    if (isSyncing) return true;
    if (!preferences.syncOnCloseEnabled) return false;
    evaluatePendingChangesInternal();
    return hasPendingChanges || Boolean(pendingConflictSession);
  }

  // =========================================================================
  // 4ª MODALIDADE — BOTÃO ENCERRAR SESSÃO COM SINCRONIZAÇÃO OBRIGATÓRIA PRÉVIA
  // =========================================================================

  function openSafeSignOutDialog(): void {
    if (!authState.isAuthenticated || !authState.firebaseUid) return;
    signOutCancelled = false;
    evaluatePendingChangesInternal();
    safeSignOut = {
      isOpen: true,
      step: 'confirming',
      errorCode: null,
      errorMessage: null,
      canReconnectDrive: !authState.hasDriveAuthorization,
      canRetry: false,
      hadPendingChanges: hasPendingChanges || Boolean(pendingConflictSession),
    };
    emit();
  }

  async function finalizeFirebaseSignOutAfterVerifiedSync(epochAtStart: number): Promise<void> {
    if (signOutCancelled || epochAtStart !== sessionEpoch) return;

    safeSignOut = {
      ...safeSignOut,
      step: 'finalizing_session',
      errorCode: null,
      errorMessage: null,
    };
    emit();

    // Limpa temporizadores antes de encerrar sessão e limpa token OAuth apenas após sync confirmado
    clearAllTimers();
    deps.clearDriveTokenImpl();
    await deps.signOutFirebaseImpl();

    isShuttingDown = false;
    safeSignOut = {
      isOpen: true,
      step: 'completed',
      errorCode: null,
      errorMessage: null,
      canReconnectDrive: false,
      canRetry: false,
      hadPendingChanges: safeSignOut.hadPendingChanges,
    };
    emit();
  }

  async function confirmAndRunSafeSignOut(confirmOpts?: {
    confirmFirstUpload?: boolean;
    confirmRecreateMissingRemote?: boolean;
    confirmRenameLegacyRemote?: boolean;
  }): Promise<'completed' | 'awaiting_conflicts' | 'awaiting_confirmation' | 'failed' | 'cancelled'> {
    if (!authState.isAuthenticated || !authState.firebaseUid) {
      return 'cancelled';
    }

    const epochAtStart = sessionEpoch;
    signOutCancelled = false;
    isShuttingDown = true;
    // Impede que autosave seja iniciado novamente durante o encerramento
    clearAllTimers();

    safeSignOut = {
      isOpen: true,
      step: 'checking_changes',
      errorCode: null,
      errorMessage: null,
      canReconnectDrive: false,
      canRetry: false,
      hadPendingChanges: hasPendingChanges,
    };
    emit();

    try {
      // Se já houver sincronização em andamento, aguarda antes de decidir
      if (activeSyncPromise) {
        safeSignOut = { ...safeSignOut, step: 'syncing_drive' };
        emit();
        const inFlightOutcome = await activeSyncPromise;
        if (signOutCancelled || epochAtStart !== sessionEpoch) {
          isShuttingDown = false;
          return 'cancelled';
        }
        if (inFlightOutcome.status === 'conflicts_pending') {
          safeSignOut = {
            ...safeSignOut,
            step: 'awaiting_conflicts',
            errorMessage: inFlightOutcome.message,
          };
          emit();
          return 'awaiting_conflicts';
        }
      }

      if (signOutCancelled || epochAtStart !== sessionEpoch) {
        isShuttingDown = false;
        return 'cancelled';
      }

      await refreshInspectionForActiveUid(epochAtStart);
      if (signOutCancelled || epochAtStart !== sessionEpoch) {
        isShuttingDown = false;
        return 'cancelled';
      }

      if (pendingConflictSession) {
        safeSignOut = {
          ...safeSignOut,
          step: 'awaiting_conflicts',
          hadPendingChanges: true,
        };
        emit();
        return 'awaiting_conflicts';
      }

      const pendingNow = evaluatePendingChangesInternal();
      safeSignOut = { ...safeSignOut, hadPendingChanges: pendingNow };

      if (!pendingNow) {
        // Sem alterações pendentes: encerra diretamente sem upload desnecessário
        await finalizeFirebaseSignOutAfterVerifiedSync(epochAtStart);
        return 'completed';
      }

      // Existem alterações pendentes -> preparar sincronização obrigatória prévia
      safeSignOut = { ...safeSignOut, step: 'preparing_sync' };
      emit();

      if (!authState.isOnline) {
        isShuttingDown = false;
        safeSignOut = {
          ...safeSignOut,
          step: 'failed',
          errorCode: 'offline',
          errorMessage:
            'Sem conexão com a internet. Você possui alterações locais pendentes; sua sessão e seus dados locais foram preservados.',
          canReconnectDrive: false,
          canRetry: true,
        };
        emit();
        return 'failed';
      }

      if (!authState.hasDriveAuthorization) {
        isShuttingDown = false;
        safeSignOut = {
          ...safeSignOut,
          step: 'failed',
          errorCode: 'auth_expired',
          errorMessage:
            'A autorização do Google Drive expirou ou ainda não está ativa nesta sessão. Reconecte sua conta Google antes de encerrar para proteger seus dados.',
          canReconnectDrive: true,
          canRetry: true,
        };
        emit();
        return 'failed';
      }

      safeSignOut = { ...safeSignOut, step: 'syncing_drive' };
      emit();

      const outcome = await executeSingleFlightSync('safe_signout', {
        confirmFirstUpload: confirmOpts?.confirmFirstUpload,
        confirmRecreateMissingRemote: confirmOpts?.confirmRecreateMissingRemote,
        confirmRenameLegacyRemote: confirmOpts?.confirmRenameLegacyRemote,
        onProgress: (step) => {
          if (signOutCancelled || epochAtStart !== sessionEpoch) return;
          if (
            step === 'validating_merged' ||
            step === 'verifying_remote_write' ||
            step === 'verifying_remote_rename' ||
            step === 'updating_base'
          ) {
            safeSignOut = { ...safeSignOut, step: 'verifying_integrity' };
            emit();
          }
        },
      });

      if (signOutCancelled || epochAtStart !== sessionEpoch) {
        isShuttingDown = false;
        return 'cancelled';
      }

      if (outcome.status === 'conflicts_pending') {
        safeSignOut = {
          ...safeSignOut,
          step: 'awaiting_conflicts',
          errorCode: null,
          errorMessage: outcome.message,
        };
        emit();
        return 'awaiting_conflicts';
      }

      if (outcome.status === 'confirmation_required') {
        safeSignOut = {
          ...safeSignOut,
          step: 'awaiting_confirmation',
          errorCode: null,
          errorMessage: outcome.message,
        };
        emit();
        return 'awaiting_confirmation';
      }

      if (outcome.status !== 'completed') {
        isShuttingDown = false;
        const code = outcome.status === 'failed' ? outcome.errorCode : outcome.status;
        safeSignOut = {
          ...safeSignOut,
          step: 'failed',
          errorCode: code,
          errorMessage: outcome.message,
          canReconnectDrive:
            code === 'auth_expired' ||
            code === 'drive_token_required' ||
            code === 'insufficient_scope' ||
            code === 'account_mismatch',
          canRetry: true,
        };
        if (preferences.autosaveEnabled && authState.isAuthenticated) {
          scheduleNextAutosave();
        }
        emit();
        return 'failed';
      }

      // Garantia final antes de signOut: BASE foi confirmada e não houve nova mutação concorrente
      if (!outcome.baseUpdated || evaluatePendingChangesInternal()) {
        isShuttingDown = false;
        safeSignOut = {
          ...safeSignOut,
          step: 'failed',
          errorCode: 'pending_after_sync',
          errorMessage:
            'Foram detectadas novas alterações locais ou a BASE não pôde ser confirmada. Tente encerrar novamente.',
          canReconnectDrive: false,
          canRetry: true,
        };
        emit();
        return 'failed';
      }

      await finalizeFirebaseSignOutAfterVerifiedSync(epochAtStart);
      return 'completed';
    } catch (err: any) {
      isShuttingDown = false;
      safeSignOut = {
        ...safeSignOut,
        step: 'failed',
        errorCode: 'unexpected_error',
        errorMessage:
          err?.message ||
          'A sincronização não foi concluída. Sua sessão e seus dados locais foram preservados.',
        canReconnectDrive: false,
        canRetry: true,
      };
      if (preferences.autosaveEnabled && authState.isAuthenticated) {
        scheduleNextAutosave();
      }
      emit();
      return 'failed';
    }
  }

  async function resolveConflictsAndFinishSafeSignOut(
    resolutions: Record<string, ConflictResolutionChoice>
  ): Promise<'completed' | 'failed' | 'cancelled'> {
    const epochAtStart = sessionEpoch;
    signOutCancelled = false;
    isShuttingDown = true;
    clearAllTimers();

    safeSignOut = {
      ...safeSignOut,
      step: 'syncing_drive',
      errorCode: null,
      errorMessage: null,
    };
    emit();

    try {
      const outcome = await resolvePendingConflicts(resolutions, (step) => {
        if (signOutCancelled || epochAtStart !== sessionEpoch) return;
        if (
          step === 'validating_merged' ||
          step === 'verifying_remote_write' ||
          step === 'updating_base'
        ) {
          safeSignOut = { ...safeSignOut, step: 'verifying_integrity' };
          emit();
        }
      });

      if (signOutCancelled || epochAtStart !== sessionEpoch) {
        isShuttingDown = false;
        return 'cancelled';
      }

      if (outcome.status !== 'completed') {
        isShuttingDown = false;
        const code = outcome.status === 'failed' ? outcome.errorCode : outcome.status;
        safeSignOut = {
          ...safeSignOut,
          step: 'failed',
          errorCode: code,
          errorMessage: outcome.message,
          canReconnectDrive: code === 'auth_expired' || code === 'insufficient_scope',
          canRetry: true,
        };
        emit();
        return 'failed';
      }

      if (!outcome.baseUpdated) {
        isShuttingDown = false;
        safeSignOut = {
          ...safeSignOut,
          step: 'failed',
          errorCode: 'base_update_failed',
          errorMessage: 'A BASE local no IndexedDB não pôde ser atualizada após a resolução.',
          canReconnectDrive: false,
          canRetry: true,
        };
        emit();
        return 'failed';
      }

      await finalizeFirebaseSignOutAfterVerifiedSync(epochAtStart);
      return 'completed';
    } catch (err: any) {
      isShuttingDown = false;
      safeSignOut = {
        ...safeSignOut,
        step: 'failed',
        errorCode: 'conflict_commit_failed',
        errorMessage: err?.message || 'Falha ao confirmar conflitos antes de encerrar.',
        canReconnectDrive: false,
        canRetry: true,
      };
      emit();
      return 'failed';
    }
  }

  function cancelSafeSignOut(): void {
    signOutCancelled = true;
    isShuttingDown = false;
    safeSignOut = createInitialSafeSignOutState();
    if (preferences.autosaveEnabled && authState.isAuthenticated) {
      scheduleNextAutosave();
    }
    emit();
  }

  function closeCompletedSafeSignOutModal(): void {
    safeSignOut = createInitialSafeSignOutState();
    emit();
  }

  function subscribe(listener: (snapshot: SyncAutomationSnapshot) => void): () => void {
    listeners.add(listener);
    listener(getSnapshot());
    return () => {
      listeners.delete(listener);
    };
  }

  function dispose(): void {
    sessionEpoch += 1;
    clearAllTimers();
    isShuttingDown = false;
    listeners.clear();
  }

  return {
    getSnapshot,
    subscribe,
    updateAuthAndNetworkState,
    notifyLocalMutation,
    refreshInspection: () => refreshInspectionForActiveUid(sessionEpoch),
    setModalityPreference,
    triggerManualSync,
    handleAutosaveTick,
    resolvePendingConflicts,
    dismissConflictsWithoutApplying,
    dismissConfirmationPrompt,
    handleAppClosingSignal,
    shouldWarnBeforeUnload,
    openSafeSignOutDialog,
    confirmAndRunSafeSignOut,
    resolveConflictsAndFinishSafeSignOut,
    cancelSafeSignOut,
    closeCompletedSafeSignOutModal,
    dispose,
  };
}

export type SyncAutomationController = ReturnType<typeof createSyncAutomationController>;
