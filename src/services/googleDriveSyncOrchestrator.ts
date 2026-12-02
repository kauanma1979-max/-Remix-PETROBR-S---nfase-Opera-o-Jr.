/**
 * Orquestrador da Sincronização Segura Google Drive — PETROBRAS PARETO RECURSIVO
 * Executa exatamente o fluxo de 17 etapas:
 * 1. Confirmar Firebase UID
 * 2. Confirmar autorização Google Drive (token em RAM)
 * 3. Confirmar identidade Google & isolamento por UID
 * 4. Obter deviceId persistente
 * 5. Carregar BASE do IndexedDB (modo conservador se corrompida)
 * 6. Capturar snapshot LOCAL v2.3
 * 7. Localizar arquivo único REMOTO (`Petrobras_Enfase_Operacao_Jr.json`) e detectar migração segura se existir legado
 * 8. Validar schema e integridade SHA-256 remota
 * 9. Executar mergeBackupPayloads(BASE, LOCAL, REMOTO)
 * 10. Interromper e abrir resolução de conflitos se houver conflitos
 * 11. Preparar payload mesclado / aplicar decisões confirmadas
 * 12. Revalidar payload final v2.3 + SHA-256
 * 13. Aplicar localmente via mecanismo transacional com rollback
 * 14. Gravar no Drive com verificação prévia de revisão
 * 15. Confirmar conteúdo gravado no Drive (leitura pós-gravação + SHA-256)
 * 16. Atualizar BASE no IndexedDB SOMENTE após confirmação local e remota
 * 17. Emitir relatório final
 */

import {
  BACKUP_FILE_NAME,
  BACKUP_SCHEMA_VERSION,
  LEGACY_DRIVE_BACKUP_FILE_NAME,
} from '../utils/backupRegistry';
import type { CompleteBackupPayload } from '../utils/backupMigration';
import { generateValidatedBackupAsync } from '../utils/backupSerializer';
import {
  applyBackupRestoreSync,
  inspectBackupFromJsonString,
  type BackupInspectionResult,
  type RestoreExecutionResult,
} from '../utils/backupRestoreService';
import {
  buildIntegrityCanonicalTarget,
  validateBackupPayloadStructure,
  verifyChecksumIntegrity,
  type BackupIntegrityReport,
} from '../utils/backupValidator';
import {
  mergeBackupPayloads,
  type ThreeWayConflict,
  type ThreeWayDiagnostic,
  type ThreeWayMergeResult,
} from '../utils/threeWayBackupMergeService';
import {
  getOrCreateSyncDeviceId,
  loadBaseSnapshot,
  saveBaseSnapshot,
  SyncBaseStorageError,
  type SaveSyncBaseSnapshotInput,
  type SyncBaseSnapshotRecord,
} from '../utils/syncBaseStorage';
import {
  applyConflictResolutions,
  type ConflictResolutionChoice,
} from '../utils/syncConflictResolution';
import {
  createUidWorkspaceManager,
  type UidSyncStatusMeta,
  type WorkspaceEvaluationResult,
} from '../utils/uidWorkspaceService';
import {
  clearDriveAccessToken,
  getCurrentAuthUser,
  getDriveAccessToken,
  type AuthUserProfile,
} from './googleAuthService';
import {
  createGoogleDriveClient,
  DriveServiceError,
  extractRevisionSnapshot,
  hasRevisionDiverged,
  type DriveFileMetadata,
  type DriveFileRevisionSnapshot,
  type DriveUserIdentity,
  type GoogleDriveClient,
} from './googleDriveService';

export type SyncStepId =
  | 'checking_auth'
  | 'checking_drive_identity'
  | 'checking_uid_isolation'
  | 'getting_device_id'
  | 'loading_base'
  | 'capturing_local'
  | 'locating_remote'
  | 'migrating_remote_name'
  | 'verifying_remote_rename'
  | 'downloading_remote'
  | 'validating_remote'
  | 'merging'
  | 'awaiting_conflicts'
  | 'validating_merged'
  | 'applying_local'
  | 'uploading_remote'
  | 'verifying_remote_write'
  | 'updating_base'
  | 'completed'
  | 'failed';

export const SYNC_STEP_LABELS: Record<SyncStepId, string> = {
  checking_auth: '1. Confirmando sessão Firebase e autorização Google Drive...',
  checking_drive_identity: '2. Verificando identidade da conta Google vinculada...',
  checking_uid_isolation: '3. Validando isolamento local por Firebase UID...',
  getting_device_id: '4. Identificando dispositivo persistente (deviceId)...',
  loading_base: '5. Carregando última BASE confirmada do IndexedDB...',
  capturing_local: '6. Capturando snapshot LOCAL v2.3 e SHA-256...',
  locating_remote: `7. Localizando "${BACKUP_FILE_NAME}" no Google Drive...`,
  migrating_remote_name: `7b. Renomeando arquivo legado no Drive para "${BACKUP_FILE_NAME}" (somente metadados)...`,
  verifying_remote_rename: `7c. Confirmando "${BACKUP_FILE_NAME}", File ID original e integridade SHA-256...`,
  downloading_remote: '8. Baixando arquivo remoto do Google Drive...',
  validating_remote: '9. Validando schema e integridade SHA-256 do arquivo remoto...',
  merging: '10. Executando motor de merge de três vias (BASE × LOCAL × REMOTO)...',
  awaiting_conflicts: '11. Conflitos detectados: aguardando decisão manual...',
  validating_merged: '12. Validando payload final e recalculando SHA-256...',
  applying_local: '13. Aplicando alterações localmente com proteção transacional...',
  uploading_remote: '14. Enviando versão sincronizada ao Google Drive (com checagem de revisão)...',
  verifying_remote_write: '15. Confirmando conteúdo gravado no Google Drive...',
  updating_base: '16. Atualizando BASE confirmada no IndexedDB...',
  completed: '17. Sincronização concluída com integridade verificada.',
  failed: 'Sincronização interrompida.',
};

export interface PendingSyncConflictSession {
  firebaseUid: string;
  googleEmail: string | null;
  deviceId: string;
  hasBase: boolean;
  corruptedBaseDetected: boolean;
  baseRecord: SyncBaseSnapshotRecord | null;
  localPayload: CompleteBackupPayload;
  remotePayload: CompleteBackupPayload;
  remoteFileMeta: DriveFileMetadata;
  expectedRevision: DriveFileRevisionSnapshot;
  mergeResult: ThreeWayMergeResult;
  diagnostics: ThreeWayDiagnostic[];
}

export interface LegacyMigrationDiagnosticReport {
  migrated: boolean;
  previousFileName: string;
  newFileName: string;
  preservedFileId: string;
  preRenameSha256: string;
  postRenameSha256: string;
  idPreserved: boolean;
  nameConfirmed: boolean;
  integrityConfirmed: boolean;
  migratedAt: string;
}

export interface SyncExecutionReport {
  status: 'completed';
  firebaseUid: string;
  googleEmail: string | null;
  deviceId: string;
  syncedAt: string;
  scenario: '5A_first_upload' | '5B_conservative_no_base' | '5C_three_way' | '5D_recreated_remote' | '5E_corrupted_base_fallback';
  hadConflicts: boolean;
  conflictsResolvedCount: number;
  appliedLocally: boolean;
  uploadedToDrive: boolean;
  skippedRedundantUpload: boolean;
  remoteFile: DriveFileMetadata;
  payloadSha256: string;
  totalRecords: number;
  baseUpdated: boolean;
  corruptedBaseDetected: boolean;
  migrationReport?: LegacyMigrationDiagnosticReport;
  diagnostics: ThreeWayDiagnostic[];
  concurrencyNote: string;
}

export type SyncOrchestrationOutcome =
  | SyncExecutionReport
  | {
      status: 'conflicts_pending';
      session: PendingSyncConflictSession;
      message: string;
    }
  | {
      status: 'confirmation_required';
      confirmationKind: 'create_first_remote' | 'recreate_missing_remote' | 'rename_legacy_remote';
      firebaseUid: string;
      googleEmail: string | null;
      deviceId: string;
      localTotalRecords: number;
      localSha256: string;
      hasExistingBase: boolean;
      legacyFile?: DriveFileMetadata;
      targetFileName?: string;
      message: string;
    }
  | {
      status: 'blocked_duplicate_files';
      duplicates: DriveFileMetadata[];
      duplicateFileName?: string;
      message: string;
    }
  | {
      status: 'blocked_both_files_exist';
      officialFile: DriveFileMetadata;
      legacyFile: DriveFileMetadata;
      message: string;
    }
  | {
      status: 'blocked_uid_isolation';
      evaluation: WorkspaceEvaluationResult;
      message: string;
    }
  | {
      status: 'failed';
      failedStep: SyncStepId;
      errorCode: string;
      recoverable: boolean;
      message: string;
      basePreserved: boolean;
      remotePreserved: boolean;
      localPreserved: boolean;
      corruptedBaseDetected: boolean;
      diagnostics: ThreeWayDiagnostic[];
    };

export interface SyncOrchestratorDeps {
  getCurrentAuthUser: () => AuthUserProfile | null;
  getDriveAccessToken: () => string | null;
  clearDriveAccessToken: () => void;
  drive: GoogleDriveClient;
  getOrCreateDeviceId: () => Promise<string>;
  loadBase: (uid: string, deviceId?: string) => Promise<SyncBaseSnapshotRecord | null>;
  saveBase: (input: SaveSyncBaseSnapshotInput) => Promise<SyncBaseSnapshotRecord>;
  captureLocalBackup: () => Promise<{ payload: CompleteBackupPayload; report: BackupIntegrityReport }>;
  inspectRemoteJson: (jsonStr: string) => Promise<BackupInspectionResult>;
  applyLocalRestore: (
    payload: CompleteBackupPayload,
    options?: { preserveCurrentStateInStorage?: boolean }
  ) => RestoreExecutionResult;
  evaluateUidWorkspace: (uid: string | null) => Promise<WorkspaceEvaluationResult>;
  persistUidVault: (uid: string, payload: CompleteBackupPayload) => Promise<void>;
  getUidSyncStatus: (uid: string) => UidSyncStatusMeta;
  updateUidSyncStatus: (uid: string, patch: Partial<UidSyncStatusMeta>) => UidSyncStatusMeta;
}

export interface RunSyncOptions {
  confirmFirstUpload?: boolean;
  confirmRecreateMissingRemote?: boolean;
  confirmRenameLegacyRemote?: boolean;
  onProgress?: (step: SyncStepId, label: string) => void;
}

const CONCURRENCY_HONEST_NOTE =
  'Proteção por verificação de revisão (headRevisionId/version/modifiedTime) antes da gravação e leitura pós-gravação com conferência SHA-256. A Google Drive API v3 não garante bloqueio atômico condicional ETag/If-Match; qualquer alteração concorrente detectada interrompe a gravação e preserva os dados para nova mesclagem.';

export function createDefaultSyncOrchestratorDeps(): SyncOrchestratorDeps {
  const workspace = createUidWorkspaceManager();
  const drive = createGoogleDriveClient({
    onAuthExpired: () => clearDriveAccessToken(),
  });

  return {
    getCurrentAuthUser,
    getDriveAccessToken,
    clearDriveAccessToken,
    drive,
    getOrCreateDeviceId: getOrCreateSyncDeviceId,
    loadBase: loadBaseSnapshot,
    saveBase: saveBaseSnapshot,
    captureLocalBackup: async () => {
      const bundle = await generateValidatedBackupAsync();
      return { payload: bundle.payload, report: bundle.report };
    },
    inspectRemoteJson: inspectBackupFromJsonString,
    applyLocalRestore: (payload, options) => applyBackupRestoreSync(payload, options),
    evaluateUidWorkspace: workspace.evaluateWorkspaceForUid,
    persistUidVault: workspace.persistActiveUidVaultSnapshot,
    getUidSyncStatus: workspace.getUidSyncStatus,
    updateUidSyncStatus: workspace.updateUidSyncStatus,
  };
}

function makeFailureOutcome(params: {
  failedStep: SyncStepId;
  error: unknown;
  fallbackCode?: string;
  corruptedBaseDetected?: boolean;
  diagnostics?: ThreeWayDiagnostic[];
}): SyncOrchestrationOutcome {
  const err = params.error;
  let errorCode = params.fallbackCode || 'sync_error';
  let recoverable = true;
  let message = 'Falha durante a sincronização com o Google Drive.';

  if (err instanceof DriveServiceError) {
    errorCode = err.code;
    recoverable = err.recoverable;
    message = err.message;
  } else if (err instanceof SyncBaseStorageError) {
    errorCode = err.code;
    recoverable = err.code !== 'security_violation';
    message = err.message;
  } else if (err instanceof Error) {
    message = err.message || message;
  }

  return {
    status: 'failed',
    failedStep: params.failedStep,
    errorCode,
    recoverable,
    message,
    basePreserved: true,
    remotePreserved: true,
    localPreserved: true,
    corruptedBaseDetected: Boolean(params.corruptedBaseDetected),
    diagnostics: params.diagnostics || [],
  };
}

async function revalidateFinalPayload(
  payload: CompleteBackupPayload
): Promise<BackupIntegrityReport> {
  if (!payload || payload.version !== BACKUP_SCHEMA_VERSION) {
    throw new Error(
      `Versão incompatível no payload final (${String(payload?.version ?? 'ausente')}). Esperado v${BACKUP_SCHEMA_VERSION}.`
    );
  }
  const report = validateBackupPayloadStructure(payload);
  if (!report.valid || !report.complete || report.errors.length > 0) {
    throw new Error(
      report.errors[0] || 'O payload mesclado final falhou na validação estrutural v2.3.'
    );
  }
  const checksumStatus = await verifyChecksumIntegrity(payload);
  if (checksumStatus !== 'verified') {
    throw new Error(
      checksumStatus === 'mismatch'
        ? 'Checksum SHA-256 do payload final não confere.'
        : 'Checksum SHA-256 ausente no payload final.'
    );
  }
  return report;
}

async function commitSynchronizedState(params: {
  deps: SyncOrchestratorDeps;
  firebaseUid: string;
  googleEmail: string | null;
  deviceId: string;
  finalPayload: CompleteBackupPayload;
  localPayload: CompleteBackupPayload;
  remotePayload: CompleteBackupPayload | null;
  remoteFileMeta: DriveFileMetadata | null;
  expectedRevision: DriveFileRevisionSnapshot | null;
  scenario: SyncExecutionReport['scenario'];
  hadConflicts: boolean;
  conflictsResolvedCount: number;
  corruptedBaseDetected: boolean;
  migrationReport?: LegacyMigrationDiagnosticReport;
  diagnostics: ThreeWayDiagnostic[];
  onProgress?: (step: SyncStepId, label: string) => void;
}): Promise<SyncOrchestrationOutcome> {
  const { deps } = params;
  let currentStep: SyncStepId = 'validating_merged';
  const step = (s: SyncStepId) => {
    currentStep = s;
    params.onProgress?.(s, SYNC_STEP_LABELS[s]);
  };

  try {
    // 12. Validar novamente o payload final
    step('validating_merged');
    const finalReport = await revalidateFinalPayload(params.finalPayload);
    const finalCanonical = buildIntegrityCanonicalTarget(params.finalPayload);
    const localCanonical = buildIntegrityCanonicalTarget(params.localPayload);
    const remoteCanonical = params.remotePayload
      ? buildIntegrityCanonicalTarget(params.remotePayload)
      : null;

    const needsLocalApply = finalCanonical !== localCanonical;
    const needsRemoteUpload = !params.remoteFileMeta || !remoteCanonical || finalCanonical !== remoteCanonical;

    // 13-pre: se vamos atualizar um arquivo remoto existente, verificar revisão antes de alterar localStorage
    if (params.remoteFileMeta && params.expectedRevision) {
      const token = deps.getDriveAccessToken();
      if (!token) {
        throw new DriveServiceError(
          'auth_expired',
          'Token Google Drive ausente antes de aplicar sincronização. Reconecte e tente novamente.',
          { httpStatus: 401 }
        );
      }
      const preCheckMeta = await deps.drive.getFileMetadata(token, params.remoteFileMeta.id);
      if (hasRevisionDiverged(params.expectedRevision, preCheckMeta)) {
        throw new DriveServiceError(
          'concurrent_modification',
          'O arquivo remoto no Google Drive foi alterado por outro dispositivo antes da aplicação. Inicie nova sincronização para ler e mesclar a versão mais recente.',
          { recoverable: true }
        );
      }
    }

    // 13. Aplicar localmente usando o mecanismo transacional existente
    let appliedLocally = false;
    if (needsLocalApply) {
      step('applying_local');
      const restoreResult = deps.applyLocalRestore(params.finalPayload, {
        preserveCurrentStateInStorage: true,
      });
      if (!restoreResult.success) {
        return makeFailureOutcome({
          failedStep: 'applying_local',
          fallbackCode: 'local_restore_failed',
          error: new Error(restoreResult.message),
          corruptedBaseDetected: params.corruptedBaseDetected,
          diagnostics: params.diagnostics,
        });
      }
      appliedLocally = true;
    }

    // 14. Gravar no Drive com proteção contra concorrência (quando necessário)
    const token = deps.getDriveAccessToken();
    if (!token) {
      throw new DriveServiceError(
        'auth_expired',
        'Autorização do Google Drive indisponível para gravação remota.',
        { httpStatus: 401 }
      );
    }

    let finalRemoteMeta: DriveFileMetadata;
    let persistedPayload: CompleteBackupPayload = params.finalPayload;
    let uploadedToDrive = false;
    let skippedRedundantUpload = false;

    if (needsRemoteUpload) {
      step('uploading_remote');
      const jsonContent = JSON.stringify(params.finalPayload, null, 2);

      if (!params.remoteFileMeta || !params.expectedRevision) {
        finalRemoteMeta = await deps.drive.createBackupFile(token, {
          fileName: BACKUP_FILE_NAME,
          jsonContent,
        });
      } else {
        finalRemoteMeta = await deps.drive.updateBackupFile(token, {
          fileId: params.remoteFileMeta.id,
          jsonContent,
          expectedRevision: params.expectedRevision,
        });
      }
      uploadedToDrive = true;

      // 15. Confirmar que o conteúdo remoto gravado corresponde ao payload esperado
      step('verifying_remote_write');
      const verifiedText = await deps.drive.downloadBackupFileContent(token, finalRemoteMeta.id);
      const verifiedInspection = await deps.inspectRemoteJson(verifiedText);

      if (!verifiedInspection.canRestore || !verifiedInspection.migratedPayload) {
        throw new DriveServiceError(
          'concurrent_modification',
          'O arquivo lido de volta do Google Drive após a gravação falhou na verificação de integridade. A BASE anterior foi preservada.',
          { recoverable: true }
        );
      }

      const expectedSha = params.finalPayload.integrity?.sha256 || '';
      const remoteWrittenSha = verifiedInspection.migratedPayload.integrity?.sha256 || '';
      const remoteWrittenCanonical = buildIntegrityCanonicalTarget(verifiedInspection.migratedPayload);

      if (
        verifiedInspection.checksumStatus === 'mismatch' ||
        (expectedSha && remoteWrittenSha && expectedSha !== remoteWrittenSha) ||
        remoteWrittenCanonical !== finalCanonical
      ) {
        throw new DriveServiceError(
          'concurrent_modification',
          'Divergência detectada após gravação no Google Drive (possível gravação concorrente de outro dispositivo). A BASE local NÃO foi atualizada para garantir segurança; sincronize novamente.',
          { recoverable: true }
        );
      }

      persistedPayload = verifiedInspection.migratedPayload;
    } else {
      skippedRedundantUpload = true;
      finalRemoteMeta = params.remoteFileMeta!;
      persistedPayload = params.remotePayload!;
    }

    // 16. Atualizar a BASE no IndexedDB SOMENTE após confirmação local e remota
    step('updating_base');
    const baseSha = persistedPayload.integrity?.sha256 || '';
    await deps.saveBase({
      firebaseUid: params.firebaseUid,
      deviceId: params.deviceId,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      payload: persistedPayload,
      payloadSha256: baseSha,
      driveFileId: finalRemoteMeta.id,
      driveRevisionId: finalRemoteMeta.headRevisionId,
      driveVersion: finalRemoteMeta.version,
      driveModifiedTime: finalRemoteMeta.modifiedTime,
      source: 'drive_sync',
    });

    try {
      await deps.persistUidVault(params.firebaseUid, persistedPayload);
    } catch {
      // Cofre auxiliar por UID não invalida a BASE confirmada no IndexedDB
    }

    const syncedAt = new Date().toISOString();
    deps.updateUidSyncStatus(params.firebaseUid, {
      lastSyncAt: syncedAt,
      lastSyncResult: 'success',
      lastSyncMessage: 'Sincronização concluída com integridade verificada.',
      lastDriveFileId: finalRemoteMeta.id,
      lastDriveFileName: finalRemoteMeta.name,
      lastGoogleEmail: params.googleEmail,
    });

    // 17. Exibir relatório final
    step('completed');
    return {
      status: 'completed',
      firebaseUid: params.firebaseUid,
      googleEmail: params.googleEmail,
      deviceId: params.deviceId,
      syncedAt,
      scenario: params.scenario,
      hadConflicts: params.hadConflicts,
      conflictsResolvedCount: params.conflictsResolvedCount,
      appliedLocally,
      uploadedToDrive,
      skippedRedundantUpload,
      remoteFile: finalRemoteMeta,
      payloadSha256: baseSha,
      totalRecords: finalReport.totalRecords,
      baseUpdated: true,
      corruptedBaseDetected: params.corruptedBaseDetected,
      ...(params.migrationReport ? { migrationReport: params.migrationReport } : {}),
      diagnostics: params.diagnostics,
      concurrencyNote: CONCURRENCY_HONEST_NOTE,
    };
  } catch (error) {
    deps.updateUidSyncStatus(params.firebaseUid, {
      lastSyncResult: 'error',
      lastSyncMessage: error instanceof Error ? error.message : 'Erro durante a sincronização.',
    });
    return makeFailureOutcome({
      failedStep: currentStep,
      error,
      corruptedBaseDetected: params.corruptedBaseDetected,
      diagnostics: params.diagnostics,
    });
  }
}

export async function runGoogleDriveSync(
  options?: RunSyncOptions,
  customDeps?: SyncOrchestratorDeps
): Promise<SyncOrchestrationOutcome> {
  const deps = customDeps ?? createDefaultSyncOrchestratorDeps();
  const diagnostics: ThreeWayDiagnostic[] = [];
  let currentStep: SyncStepId = 'checking_auth';
  let corruptedBaseDetected = false;
  let activeUid: string | null = null;

  const step = (s: SyncStepId) => {
    currentStep = s;
    options?.onProgress?.(s, SYNC_STEP_LABELS[s]);
  };

  try {
    // 1. Confirmar Firebase UID autenticado + 2. Confirmar autorização Google Drive
    step('checking_auth');
    const authUser = deps.getCurrentAuthUser();
    if (!authUser || !authUser.uid) {
      return makeFailureOutcome({
        failedStep: 'checking_auth',
        fallbackCode: 'auth_required',
        error: new Error('Conecte uma conta Google antes de iniciar a sincronização.'),
      });
    }
    activeUid = authUser.uid;

    const accessToken = deps.getDriveAccessToken();
    if (!accessToken) {
      return makeFailureOutcome({
        failedStep: 'checking_auth',
        fallbackCode: 'drive_token_required',
        error: new DriveServiceError(
          'auth_expired',
          'A autorização do Google Drive não está ativa nesta sessão. Clique em "Reconectar Google" para autorizar.',
          { httpStatus: 401 }
        ),
      });
    }

    // 3. Confirmar identidade da conta Google vinculada à sincronização
    step('checking_drive_identity');
    const driveIdentity: DriveUserIdentity = await deps.drive.verifyGoogleAccountIdentity(
      accessToken,
      authUser.email
    );
    const googleEmail = driveIdentity.emailAddress || authUser.email || null;

    const prevSyncStatus = deps.getUidSyncStatus(authUser.uid);
    if (
      prevSyncStatus.lastGoogleEmail &&
      googleEmail &&
      prevSyncStatus.lastGoogleEmail.toLowerCase() !== googleEmail.toLowerCase()
    ) {
      deps.clearDriveAccessToken();
      return makeFailureOutcome({
        failedStep: 'checking_drive_identity',
        fallbackCode: 'account_mismatch',
        error: new DriveServiceError(
          'account_mismatch',
          `A conta Google autorizada (${googleEmail}) difere da conta vinculada anteriormente a este perfil (${prevSyncStatus.lastGoogleEmail}). O token anterior foi limpo por segurança.`
        ),
      });
    }

    // Verificar isolamento estrito por Firebase UID antes de ler ou gravar dados
    step('checking_uid_isolation');
    const workspaceEval = await deps.evaluateUidWorkspace(authUser.uid);
    if (workspaceEval.status !== 'ready_for_uid') {
      return {
        status: 'blocked_uid_isolation',
        evaluation: workspaceEval,
        message:
          workspaceEval.status === 'needs_initial_migration_approval'
            ? 'Existem dados locais prévios neste navegador. Aprove como vinculá-los ou inicie um perfil isolado para esta conta antes de sincronizar.'
            : 'Este navegador contém dados locais de outro usuário Firebase. Confirme a troca para o perfil isolado desta conta antes de sincronizar.',
      };
    }

    // 4. Obter deviceId
    step('getting_device_id');
    const deviceId = await deps.getOrCreateDeviceId();

    // 5. Carregar BASE do IndexedDB (tratando BASE corrompida conforme 5E)
    step('loading_base');
    let baseRecord: SyncBaseSnapshotRecord | null = null;
    try {
      baseRecord = await deps.loadBase(authUser.uid, deviceId);
    } catch (baseErr) {
      if (baseErr instanceof SyncBaseStorageError && baseErr.code === 'corrupted_base') {
        corruptedBaseDetected = true;
        baseRecord = null;
        diagnostics.push({
          id: `corrupted_base::${diagnostics.length}`,
          severity: 'warning',
          moduleId: 'sync_engine',
          code: 'corrupted_base_preserved',
          message:
            'BASE anterior no IndexedDB apresentou inconsistência e foi preservada para diagnóstico. A sincronização seguirá em modo conservador sem descartar dados.',
        });
      } else {
        throw baseErr;
      }
    }

    // 6. Capturar snapshot LOCAL v2.3
    step('capturing_local');
    const localBundle = await deps.captureLocalBackup();
    const localPayload = localBundle.payload;

    // 7. Localizar arquivo oficial (`Petrobras_Enfase_Operacao_Jr.json`) e verificar existência de legado para migração
    step('locating_remote');
    const locateBundle = await deps.drive.locateBackupAndLegacyFiles(accessToken);

    if (
      locateBundle.situation === 'duplicates_official' ||
      locateBundle.situation === 'duplicates_legacy'
    ) {
      const dupName =
        locateBundle.situation === 'duplicates_official'
          ? BACKUP_FILE_NAME
          : LEGACY_DRIVE_BACKUP_FILE_NAME;
      const idsList = locateBundle.duplicates.map((f) => f.id).join(', ');
      return {
        status: 'blocked_duplicate_files',
        duplicates: locateBundle.duplicates,
        duplicateFileName: dupName,
        message: `Foram encontrados ${locateBundle.duplicates.length} arquivos "${dupName}" no Google Drive (IDs: ${idsList}). A sincronização foi interrompida para não escolher nem excluir arbitrariamente; mantenha apenas um arquivo válido e tente novamente.`,
      };
    }

    if (locateBundle.situation === 'both_exist' && locateBundle.officialFile && locateBundle.legacyFile) {
      return {
        status: 'blocked_both_files_exist',
        officialFile: locateBundle.officialFile,
        legacyFile: locateBundle.legacyFile,
        message: `Foram encontrados dois arquivos no Google Drive: o oficial "${BACKUP_FILE_NAME}" (ID: ${locateBundle.officialFile.id}) e o antigo "${LEGACY_DRIVE_BACKUP_FILE_NAME}" (ID: ${locateBundle.legacyFile.id}). Nenhuma gravação ou exclusão foi executada; avalie os dois arquivos e decida qual manter antes de sincronizar.`,
      };
    }

    if (locateBundle.situation === 'neither') {
      // Cenário 5D: existe BASE, mas o arquivo remoto desapareceu
      if (baseRecord !== null) {
        if (!options?.confirmRecreateMissingRemote) {
          return {
            status: 'confirmation_required',
            confirmationKind: 'recreate_missing_remote',
            firebaseUid: authUser.uid,
            googleEmail,
            deviceId,
            localTotalRecords: localBundle.report.totalRecords,
            localSha256: localPayload.integrity?.sha256 || '',
            hasExistingBase: true,
            targetFileName: BACKUP_FILE_NAME,
            message: `O arquivo remoto "${BACKUP_FILE_NAME}" não foi encontrado no Google Drive, embora exista uma BASE sincronizada anteriormente. Confirme se deseja reenviar os dados locais para recriar o arquivo remoto (seus dados locais permanecem preservados).`,
          };
        }

        return commitSynchronizedState({
          deps,
          firebaseUid: authUser.uid,
          googleEmail,
          deviceId,
          finalPayload: localPayload,
          localPayload,
          remotePayload: null,
          remoteFileMeta: null,
          expectedRevision: null,
          scenario: '5D_recreated_remote',
          hadConflicts: false,
          conflictsResolvedCount: 0,
          corruptedBaseDetected,
          diagnostics,
          onProgress: options?.onProgress,
        });
      }

      // Cenário 5A: não existe arquivo remoto e não existe BASE
      if (!options?.confirmFirstUpload) {
        return {
          status: 'confirmation_required',
          confirmationKind: 'create_first_remote',
          firebaseUid: authUser.uid,
          googleEmail,
          deviceId,
          localTotalRecords: localBundle.report.totalRecords,
          localSha256: localPayload.integrity?.sha256 || '',
          hasExistingBase: false,
          targetFileName: BACKUP_FILE_NAME,
          message: `Nenhum arquivo "${BACKUP_FILE_NAME}" encontrado no Google Drive. Confirme a criação do primeiro backup remoto com os ${localBundle.report.totalRecords} registro(s) deste dispositivo.`,
        };
      }

      return commitSynchronizedState({
        deps,
        firebaseUid: authUser.uid,
        googleEmail,
        deviceId,
        finalPayload: localPayload,
        localPayload,
        remotePayload: null,
        remoteFileMeta: null,
        expectedRevision: null,
        scenario: '5A_first_upload',
        hadConflicts: false,
        conflictsResolvedCount: 0,
        corruptedBaseDetected,
        diagnostics,
        onProgress: options?.onProgress,
      });
    }

    let remoteFileMeta: DriveFileMetadata;
    let expectedRevision: DriveFileRevisionSnapshot;
    let remotePayload: CompleteBackupPayload;
    let migrationReport: LegacyMigrationDiagnosticReport | undefined;

    if (locateBundle.situation === 'only_legacy' && locateBundle.legacyFile) {
      // Caso A — Somente arquivo antigo (`PLATAFORMA TRANSPETRO.json`) encontrado:
      // Baixa, valida schema v2.3 + SHA-256, exige confirmação explícita e renomeia somente metadados preservando ID e conteúdo.
      const legacyFile = locateBundle.legacyFile;
      const legacyRevision = extractRevisionSnapshot(legacyFile);

      step('downloading_remote');
      const legacyJsonText = await deps.drive.downloadBackupFileContent(accessToken, legacyFile.id);

      step('validating_remote');
      const legacyInspection = await deps.inspectRemoteJson(legacyJsonText);
      if (
        !legacyInspection.canRestore ||
        !legacyInspection.migratedPayload ||
        legacyInspection.detectedVersion !== BACKUP_SCHEMA_VERSION ||
        legacyInspection.checksumStatus !== 'verified'
      ) {
        return makeFailureOutcome({
          failedStep: 'validating_remote',
          fallbackCode: 'invalid_remote_backup',
          error: new Error(
            legacyInspection.errors[0] ||
              `O arquivo legado "${LEGACY_DRIVE_BACKUP_FILE_NAME}" no Google Drive falhou na validação de schema v${BACKUP_SCHEMA_VERSION} ou integridade SHA-256. Nenhuma renomeação foi executada.`
          ),
          corruptedBaseDetected,
          diagnostics,
        });
      }

      const preRenameSha = legacyInspection.migratedPayload.integrity?.sha256 || '';
      const preRenameCanonical = buildIntegrityCanonicalTarget(legacyInspection.migratedPayload);

      if (!options?.confirmRenameLegacyRemote) {
        return {
          status: 'confirmation_required',
          confirmationKind: 'rename_legacy_remote',
          firebaseUid: authUser.uid,
          googleEmail,
          deviceId,
          localTotalRecords: legacyInspection.totalRecords,
          localSha256: preRenameSha,
          hasExistingBase: baseRecord !== null,
          legacyFile,
          targetFileName: BACKUP_FILE_NAME,
          message: `Arquivo anterior "${LEGACY_DRIVE_BACKUP_FILE_NAME}" (ID: ${legacyFile.id}) encontrado e validado (schema v${BACKUP_SCHEMA_VERSION}, SHA-256 verificado). Confirme a renomeação segura de metadados para "${BACKUP_FILE_NAME}", preservando o mesmo File ID e 100% do conteúdo sem criar novo arquivo.`,
        };
      }

      step('migrating_remote_name');
      const renamedMeta = await deps.drive.renameBackupFileMetadata(accessToken, {
        fileId: legacyFile.id,
        newName: BACKUP_FILE_NAME,
        expectedRevision: legacyRevision,
      });

      step('verifying_remote_rename');
      const postMeta = await deps.drive.getFileMetadata(accessToken, legacyFile.id);
      if (postMeta.id !== legacyFile.id || postMeta.name !== BACKUP_FILE_NAME || renamedMeta.id !== legacyFile.id) {
        throw new DriveServiceError(
          'invalid_response',
          `Falha na confirmação pós-renomeação: esperado ID "${legacyFile.id}" e nome "${BACKUP_FILE_NAME}", obtido ID "${postMeta.id}" e nome "${postMeta.name}".`,
          { recoverable: true }
        );
      }

      const postRenameJsonText = await deps.drive.downloadBackupFileContent(accessToken, postMeta.id);
      const postInspection = await deps.inspectRemoteJson(postRenameJsonText);
      if (
        !postInspection.canRestore ||
        !postInspection.migratedPayload ||
        postInspection.checksumStatus !== 'verified'
      ) {
        throw new DriveServiceError(
          'invalid_response',
          `O arquivo "${BACKUP_FILE_NAME}" falhou na validação de integridade após a renomeação.`,
          { recoverable: true }
        );
      }

      const postRenameSha = postInspection.migratedPayload.integrity?.sha256 || '';
      const postRenameCanonical = buildIntegrityCanonicalTarget(postInspection.migratedPayload);
      if (
        postRenameSha !== preRenameSha ||
        postRenameCanonical !== preRenameCanonical ||
        postRenameJsonText !== legacyJsonText
      ) {
        throw new DriveServiceError(
          'concurrent_modification',
          `O conteúdo de "${BACKUP_FILE_NAME}" divergiu após a renomeação de metadados. Operação interrompida sem alterar BASE nem dados locais.`,
          { recoverable: true }
        );
      }

      migrationReport = {
        migrated: true,
        previousFileName: legacyFile.name,
        newFileName: postMeta.name,
        preservedFileId: postMeta.id,
        preRenameSha256: preRenameSha,
        postRenameSha256: postRenameSha,
        idPreserved: postMeta.id === legacyFile.id,
        nameConfirmed: postMeta.name === BACKUP_FILE_NAME,
        integrityConfirmed: true,
        migratedAt: new Date().toISOString(),
      };

      diagnostics.push({
        id: `legacy_drive_file_renamed::${postMeta.id}`,
        severity: 'info',
        moduleId: 'sync_engine',
        code: 'legacy_drive_file_renamed',
        message: `Migração segura concluída: "${legacyFile.name}" renomeado apenas em metadados para "${postMeta.name}" com preservação integral do File ID (${postMeta.id}) e SHA-256 (${postRenameSha.slice(0, 16)}...).`,
      });

      deps.updateUidSyncStatus(authUser.uid, {
        lastDriveFileId: postMeta.id,
        lastDriveFileName: postMeta.name,
        lastGoogleEmail: googleEmail,
      });

      remoteFileMeta = postMeta;
      expectedRevision = extractRevisionSnapshot(postMeta);
      remotePayload = postInspection.migratedPayload;
    } else {
      // Caso B — Somente arquivo oficial (`Petrobras_Enfase_Operacao_Jr.json`) encontrado
      remoteFileMeta = locateBundle.officialFile!;
      expectedRevision = extractRevisionSnapshot(remoteFileMeta);

      // Baixar conteúdo do REMOTO
      step('downloading_remote');
      const remoteJsonText = await deps.drive.downloadBackupFileContent(
        accessToken,
        remoteFileMeta.id
      );

      // 8. Validar schema e integridade remota antes de qualquer merge ou restauração
      step('validating_remote');
      const inspection = await deps.inspectRemoteJson(remoteJsonText);
      if (
        !inspection.canRestore ||
        !inspection.migratedPayload ||
        inspection.checksumStatus === 'mismatch'
      ) {
        return makeFailureOutcome({
          failedStep: 'validating_remote',
          fallbackCode: 'invalid_remote_backup',
          error: new Error(
            inspection.errors[0] ||
              `O arquivo remoto "${BACKUP_FILE_NAME}" no Google Drive falhou na validação de integridade ou schema.`
          ),
          corruptedBaseDetected,
          diagnostics,
        });
      }

      remotePayload = inspection.migratedPayload;
    }

    // 9. Executar merge de três vias (ou modo conservador sem BASE — cenários 5B / 5E)
    step('merging');
    const mergeResult = await mergeBackupPayloads(
      baseRecord ? baseRecord.payload : null,
      localPayload,
      remotePayload
    );

    const combinedDiagnostics = [...diagnostics, ...mergeResult.diagnostics];

    // 10. Se existirem conflitos, interromper aplicação automática e abrir tela de conflitos
    if (mergeResult.conflicts.length > 0 || !mergeResult.canApply || !mergeResult.payload) {
      step('awaiting_conflicts');
      deps.updateUidSyncStatus(authUser.uid, {
        lastSyncResult: 'conflicts',
        lastSyncMessage: `${mergeResult.conflicts.length} conflito(s) aguardando decisão manual.`,
        lastDriveFileId: remoteFileMeta.id,
        lastDriveFileName: remoteFileMeta.name,
        lastGoogleEmail: googleEmail,
      });

      return {
        status: 'conflicts_pending',
        session: {
          firebaseUid: authUser.uid,
          googleEmail,
          deviceId,
          hasBase: mergeResult.hasBase,
          corruptedBaseDetected,
          baseRecord,
          localPayload,
          remotePayload,
          remoteFileMeta,
          expectedRevision,
          mergeResult,
          diagnostics: combinedDiagnostics,
        },
        message: `Foram detectados ${mergeResult.conflicts.length} conflito(s) que exigem confirmação manual antes da aplicação e gravação no Google Drive.`,
      };
    }

    const scenario: SyncExecutionReport['scenario'] = corruptedBaseDetected
      ? '5E_corrupted_base_fallback'
      : baseRecord
      ? '5C_three_way'
      : '5B_conservative_no_base';

    return commitSynchronizedState({
      deps,
      firebaseUid: authUser.uid,
      googleEmail,
      deviceId,
      finalPayload: mergeResult.payload,
      localPayload,
      remotePayload,
      remoteFileMeta,
      expectedRevision,
      scenario,
      hadConflicts: false,
      conflictsResolvedCount: 0,
      corruptedBaseDetected,
      migrationReport,
      diagnostics: combinedDiagnostics,
      onProgress: options?.onProgress,
    });
  } catch (error) {
    if (activeUid) {
      deps.updateUidSyncStatus(activeUid, {
        lastSyncResult: 'error',
        lastSyncMessage: error instanceof Error ? error.message : 'Falha na sincronização.',
      });
    }
    return makeFailureOutcome({
      failedStep: currentStep,
      error,
      corruptedBaseDetected,
      diagnostics,
    });
  }
}

export async function finalizeSyncWithResolvedConflicts(params: {
  session: PendingSyncConflictSession;
  resolutions: Record<string, ConflictResolutionChoice>;
  onProgress?: (step: SyncStepId, label: string) => void;
  deps?: SyncOrchestratorDeps;
}): Promise<SyncOrchestrationOutcome> {
  const deps = params.deps ?? createDefaultSyncOrchestratorDeps();
  const { session } = params;

  try {
    params.onProgress?.('validating_merged', SYNC_STEP_LABELS.validating_merged);

    const resolved = await applyConflictResolutions({
      candidatePayload: session.mergeResult.candidatePayload,
      conflicts: session.mergeResult.conflicts,
      resolutions: params.resolutions,
    });

    const scenario: SyncExecutionReport['scenario'] = session.corruptedBaseDetected
      ? '5E_corrupted_base_fallback'
      : session.baseRecord
      ? '5C_three_way'
      : '5B_conservative_no_base';

    return commitSynchronizedState({
      deps,
      firebaseUid: session.firebaseUid,
      googleEmail: session.googleEmail,
      deviceId: session.deviceId,
      finalPayload: resolved.payload,
      localPayload: session.localPayload,
      remotePayload: session.remotePayload,
      remoteFileMeta: session.remoteFileMeta,
      expectedRevision: session.expectedRevision,
      scenario,
      hadConflicts: true,
      conflictsResolvedCount: session.mergeResult.conflicts.length,
      corruptedBaseDetected: session.corruptedBaseDetected,
      diagnostics: session.diagnostics,
      onProgress: params.onProgress,
    });
  } catch (error) {
    return makeFailureOutcome({
      failedStep: 'validating_merged',
      error,
      corruptedBaseDetected: session.corruptedBaseDetected,
      diagnostics: session.diagnostics,
    });
  }
}

export type LegacyMigrationOutcome =
  | {
      status: 'migrated';
      remoteFile: DriveFileMetadata;
      migrationReport: LegacyMigrationDiagnosticReport;
      diagnostics: ThreeWayDiagnostic[];
    }
  | {
      status: 'already_migrated';
      remoteFile: DriveFileMetadata;
      message: string;
    }
  | {
      status: 'not_found';
      message: string;
    }
  | {
      status: 'confirmation_required';
      legacyFile: DriveFileMetadata;
      targetFileName: string;
      remoteSha256: string;
      totalRecords: number;
      googleEmail: string | null;
      message: string;
    }
  | {
      status: 'blocked_both_files_exist';
      officialFile: DriveFileMetadata;
      legacyFile: DriveFileMetadata;
      message: string;
    }
  | {
      status: 'blocked_duplicate_files';
      duplicates: DriveFileMetadata[];
      duplicateFileName: string;
      message: string;
    }
  | {
      status: 'failed';
      failedStep: SyncStepId;
      errorCode: string;
      recoverable: boolean;
      legacyPreserved: true;
      message: string;
      diagnostics: ThreeWayDiagnostic[];
    };

/**
 * Executa o procedimento dedicado de migração de nome (somente metadados) no Google Drive:
 * `PLATAFORMA TRANSPETRO.json` -> `Petrobras_Enfase_Operacao_Jr.json`,
 * preservando File ID, conteúdo JSON, schema v2.3, Base64 e SHA-256.
 * Nunca altera conteúdo nem executa sem confirmação explícita.
 */
export async function migrateLegacyDriveBackupFile(
  options?: {
    confirmRename?: boolean;
    expectedFileId?: string;
    onProgress?: (step: SyncStepId, label: string) => void;
  },
  customDeps?: SyncOrchestratorDeps
): Promise<LegacyMigrationOutcome> {
  const deps = customDeps ?? createDefaultSyncOrchestratorDeps();
  const diagnostics: ThreeWayDiagnostic[] = [];
  let currentStep: SyncStepId = 'checking_auth';

  const step = (s: SyncStepId) => {
    currentStep = s;
    options?.onProgress?.(s, SYNC_STEP_LABELS[s]);
  };

  try {
    step('checking_auth');
    const authUser = deps.getCurrentAuthUser();
    if (!authUser || !authUser.uid) {
      return {
        status: 'failed',
        failedStep: 'checking_auth',
        errorCode: 'auth_required',
        recoverable: true,
        legacyPreserved: true,
        message: 'Conecte uma conta Google antes de migrar o nome do arquivo.',
        diagnostics,
      };
    }

    const accessToken = deps.getDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'failed',
        failedStep: 'checking_auth',
        errorCode: 'drive_token_required',
        recoverable: true,
        legacyPreserved: true,
        message: 'Token Google Drive ausente em memória. Reconecte antes de migrar.',
        diagnostics,
      };
    }

    step('checking_drive_identity');
    const identity = await deps.drive.verifyGoogleAccountIdentity(accessToken, authUser.email);
    const googleEmail = identity.emailAddress || authUser.email || null;

    step('locating_remote');
    const locateBundle = await deps.drive.locateBackupAndLegacyFiles(accessToken);

    if (
      locateBundle.situation === 'duplicates_official' ||
      locateBundle.situation === 'duplicates_legacy'
    ) {
      const dupName =
        locateBundle.situation === 'duplicates_official'
          ? BACKUP_FILE_NAME
          : LEGACY_DRIVE_BACKUP_FILE_NAME;
      return {
        status: 'blocked_duplicate_files',
        duplicates: locateBundle.duplicates,
        duplicateFileName: dupName,
        message: `Duplicidade detectada para "${dupName}" (IDs: ${locateBundle.duplicates
          .map((f) => f.id)
          .join(', ')}). Migração interrompida sem exclusão ou alteração.`,
      };
    }

    if (locateBundle.situation === 'both_exist' && locateBundle.officialFile && locateBundle.legacyFile) {
      return {
        status: 'blocked_both_files_exist',
        officialFile: locateBundle.officialFile,
        legacyFile: locateBundle.legacyFile,
        message: `Ambos os arquivos "${BACKUP_FILE_NAME}" (ID: ${locateBundle.officialFile.id}) e "${LEGACY_DRIVE_BACKUP_FILE_NAME}" (ID: ${locateBundle.legacyFile.id}) existem no Drive. Migração interrompida para decisão do usuário.`,
      };
    }

    if (locateBundle.situation === 'only_official' && locateBundle.officialFile) {
      return {
        status: 'already_migrated',
        remoteFile: locateBundle.officialFile,
        message: `O arquivo oficial "${BACKUP_FILE_NAME}" (ID: ${locateBundle.officialFile.id}) já está ativo no Google Drive.`,
      };
    }

    if (locateBundle.situation === 'neither' || !locateBundle.legacyFile) {
      return {
        status: 'not_found',
        message: `Nenhum arquivo "${BACKUP_FILE_NAME}" ou "${LEGACY_DRIVE_BACKUP_FILE_NAME}" encontrado no Google Drive.`,
      };
    }

    const legacyFile = locateBundle.legacyFile;
    if (legacyFile.name !== LEGACY_DRIVE_BACKUP_FILE_NAME) {
      return {
        status: 'failed',
        failedStep: 'locating_remote',
        errorCode: 'unexpected_file_name',
        recoverable: true,
        legacyPreserved: true,
        message: `O nome atual encontrado (${legacyFile.name}) difere do arquivo legado esperado (${LEGACY_DRIVE_BACKUP_FILE_NAME}). Nenhuma alteração foi executada.`,
        diagnostics,
      };
    }

    if (
      options?.expectedFileId &&
      options.expectedFileId.trim() &&
      legacyFile.id !== options.expectedFileId.trim()
    ) {
      return {
        status: 'failed',
        failedStep: 'locating_remote',
        errorCode: 'unexpected_file_id',
        recoverable: true,
        legacyPreserved: true,
        message: `O File ID localizado para "${LEGACY_DRIVE_BACKUP_FILE_NAME}" (${legacyFile.id}) difere do File ID esperado (${options.expectedFileId.trim()}). Nenhuma alteração foi executada.`,
        diagnostics,
      };
    }

    const expectedRevision = extractRevisionSnapshot(legacyFile);

    step('downloading_remote');
    const preJsonText = await deps.drive.downloadBackupFileContent(accessToken, legacyFile.id);

    step('validating_remote');
    const preInspection = await deps.inspectRemoteJson(preJsonText);
    if (
      !preInspection.canRestore ||
      !preInspection.migratedPayload ||
      preInspection.detectedVersion !== BACKUP_SCHEMA_VERSION ||
      preInspection.checksumStatus !== 'verified'
    ) {
      return {
        status: 'failed',
        failedStep: 'validating_remote',
        errorCode: 'invalid_remote_backup',
        recoverable: true,
        legacyPreserved: true,
        message:
          preInspection.errors[0] ||
          `O arquivo "${LEGACY_DRIVE_BACKUP_FILE_NAME}" não passou na validação de schema v${BACKUP_SCHEMA_VERSION} ou SHA-256.`,
        diagnostics,
      };
    }

    const preSha256 = preInspection.migratedPayload.integrity?.sha256 || '';
    const preCanonical = buildIntegrityCanonicalTarget(preInspection.migratedPayload);

    if (!options?.confirmRename) {
      return {
        status: 'confirmation_required',
        legacyFile,
        targetFileName: BACKUP_FILE_NAME,
        remoteSha256: preSha256,
        totalRecords: preInspection.totalRecords,
        googleEmail,
        message: `Arquivo "${LEGACY_DRIVE_BACKUP_FILE_NAME}" (ID: ${legacyFile.id}) validado com schema v${BACKUP_SCHEMA_VERSION} e SHA-256 íntegro. Confirme para renomear apenas os metadados para "${BACKUP_FILE_NAME}".`,
      };
    }

    step('migrating_remote_name');
    const renamedMeta = await deps.drive.renameBackupFileMetadata(accessToken, {
      fileId: legacyFile.id,
      newName: BACKUP_FILE_NAME,
      expectedRevision,
    });

    step('verifying_remote_rename');
    const postMeta = await deps.drive.getFileMetadata(accessToken, legacyFile.id);
    if (postMeta.id !== legacyFile.id || postMeta.name !== BACKUP_FILE_NAME || renamedMeta.id !== legacyFile.id) {
      return {
        status: 'failed',
        failedStep: 'verifying_remote_rename',
        errorCode: 'rename_verification_failed',
        recoverable: true,
        legacyPreserved: true,
        message: `Falha ao confirmar nome "${BACKUP_FILE_NAME}" ou preservação do File ID "${legacyFile.id}" após renomeação.`,
        diagnostics,
      };
    }

    const postJsonText = await deps.drive.downloadBackupFileContent(accessToken, postMeta.id);
    const postInspection = await deps.inspectRemoteJson(postJsonText);
    const postSha256 = postInspection.migratedPayload?.integrity?.sha256 || '';
    const postCanonical = postInspection.migratedPayload
      ? buildIntegrityCanonicalTarget(postInspection.migratedPayload)
      : '';

    if (
      !postInspection.canRestore ||
      postInspection.detectedVersion !== BACKUP_SCHEMA_VERSION ||
      postInspection.checksumStatus !== 'verified' ||
      postSha256 !== preSha256 ||
      postCanonical !== preCanonical ||
      postJsonText !== preJsonText
    ) {
      return {
        status: 'failed',
        failedStep: 'verifying_remote_rename',
        errorCode: 'post_rename_integrity_mismatch',
        recoverable: true,
        legacyPreserved: true,
        message: 'Divergência de conteúdo ou SHA-256 detectada após a renomeação.',
        diagnostics,
      };
    }

    const migrationReport: LegacyMigrationDiagnosticReport = {
      migrated: true,
      previousFileName: legacyFile.name,
      newFileName: postMeta.name,
      preservedFileId: postMeta.id,
      preRenameSha256: preSha256,
      postRenameSha256: postSha256,
      idPreserved: true,
      nameConfirmed: true,
      integrityConfirmed: true,
      migratedAt: new Date().toISOString(),
    };

    diagnostics.push({
      id: `legacy_drive_file_renamed::${postMeta.id}`,
      severity: 'info',
      moduleId: 'sync_engine',
      code: 'legacy_drive_file_renamed',
      message: `Migração de metadados concluída: "${legacyFile.name}" -> "${postMeta.name}" (File ID preservado: ${postMeta.id}, SHA-256: ${postSha256}).`,
    });

    deps.updateUidSyncStatus(authUser.uid, {
      lastDriveFileId: postMeta.id,
      lastDriveFileName: postMeta.name,
      lastGoogleEmail: googleEmail,
      lastSyncMessage: `Arquivo renomeado com segurança para "${BACKUP_FILE_NAME}" preservando ID e integridade.`,
    });

    step('completed');
    return {
      status: 'migrated',
      remoteFile: postMeta,
      migrationReport,
      diagnostics,
    };
  } catch (error) {
    const code =
      error instanceof DriveServiceError ? error.code : 'migration_error';
    const recoverable = error instanceof DriveServiceError ? error.recoverable : true;
    const message =
      error instanceof Error ? error.message : 'Falha durante a renomeação segura do arquivo no Drive.';
    return {
      status: 'failed',
      failedStep: currentStep,
      errorCode: code,
      recoverable,
      legacyPreserved: true,
      message,
      diagnostics,
    };
  }
}
