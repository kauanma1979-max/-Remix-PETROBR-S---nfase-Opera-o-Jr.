import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cloud,
  FileSearch,
  GitMerge,
  HardDrive,
  Loader2,
  Power,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Timer,
  UserCheck,
  X,
} from 'lucide-react';
import { BACKUP_FILE_NAME, LEGACY_DRIVE_BACKUP_FILE_NAME } from '../utils/backupRegistry';
import {
  createUidWorkspaceManager,
  type UidSyncStatusMeta,
} from '../utils/uidWorkspaceService';
import type { ConflictResolutionChoice } from '../utils/syncConflictResolution';
import type { SyncChangeState } from '../services/syncAutomationService';
import {
  migrateLegacyDriveBackupFile,
  type LegacyMigrationOutcome,
} from '../services/googleDriveSyncOrchestrator';
import { useAuth } from '../contexts/AuthContext';
import { useSyncAutomation } from '../contexts/SyncAutomationContext';
import { Button } from './ui/Button';
import { SyncConflictModal } from './SyncConflictModal';

interface GoogleDriveSyncPanelProps {
  isModalOpen: boolean;
  onDataChanged?: () => void;
}

const EXPECTED_LEGACY_DRIVE_FILE_ID = '1RscIaWoLAbjBWpoJsEicMpzKWv5iiXKA';

function formatPtBrDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toLocaleString('pt-BR');
}

function formatPendingStatusLabel(changeState: SyncChangeState, hasPending: boolean): string {
  switch (changeState) {
    case 'syncing':
      return 'Sincronização em andamento...';
    case 'conflicts_pending':
      return 'Conflitos aguardando decisão';
    case 'paused_auth':
      return 'Pausada (reconexão Google necessária)';
    case 'offline_pending':
      return 'Offline · Alterações pendentes salvas localmente';
    case 'interrupted':
      return 'Interrompida · Alterações pendentes preservadas';
    case 'pending_changes':
      return 'Alterações locais aguardando sincronização';
    default:
      return hasPending
        ? 'Alterações pendentes'
        : 'Tudo sincronizado com a última BASE';
  }
}

interface SwitchRowProps {
  id: string;
  title: string;
  description: string;
  checked: boolean;
  statusText: string;
  icon: React.ReactNode;
  onToggle: (next: boolean) => void;
}

const AutomationModalityCard: React.FC<SwitchRowProps> = ({
  id,
  title,
  description,
  checked,
  statusText,
  icon,
  onToggle,
}) => (
  <div className="bg-white border border-slate-200 rounded-lg p-3 flex flex-col justify-between gap-2.5">
    <div className="flex items-start justify-between gap-2.5">
      <div className="flex items-start gap-2 min-w-0">
        <div className="mt-0.5 text-[#006837] shrink-0" aria-hidden="true">
          {icon}
        </div>
        <div className="min-w-0">
          <label
            htmlFor={id}
            className="text-xs font-bold text-slate-900 block cursor-pointer"
          >
            {title}
          </label>
          <p className="text-[11px] text-slate-600 leading-relaxed mt-0.5">{description}</p>
        </div>
      </div>

      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onToggle(!checked)}
        className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#008542] ${
          checked
            ? 'bg-[#008542] border-[#006837]'
            : 'bg-slate-200 border-slate-300'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
            checked ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </button>
    </div>

    <div className="text-[11px] text-slate-600 border-t border-slate-100 pt-2 flex items-center justify-between gap-2">
      <span className={checked ? 'text-[#006837] font-semibold' : 'text-slate-500'}>
        {checked ? 'Ativada' : 'Desativada'}
      </span>
      <span className="truncate text-right text-slate-600" title={statusText}>
        {statusText}
      </span>
    </div>
  </div>
);

export const GoogleDriveSyncPanel: React.FC<GoogleDriveSyncPanelProps> = ({
  isModalOpen,
  onDataChanged,
}) => {
  const {
    user: authUser,
    isAuthenticated,
    hasDriveAuthorization,
    needsDriveReconnect,
    isFirebaseAvailable,
    isAuthActionPending,
    signInWithGoogle,
    reconnectGoogleDrive,
  } = useAuth();

  const {
    snapshot,
    setModalityPreference,
    triggerManualSync,
    resolvePendingConflicts,
    dismissConfirmationPrompt,
    refreshInspection,
  } = useSyncAutomation();

  const workspaceManager = useMemo(() => createUidWorkspaceManager(), []);

  const [uidSyncStatus, setUidSyncStatus] = useState<UidSyncStatusMeta | null>(null);
  const [isConflictModalOpen, setIsConflictModalOpen] = useState<boolean>(false);
  const [isApplyingConflicts, setIsApplyingConflicts] = useState<boolean>(false);
  const [isDiagnosticsOpen, setIsDiagnosticsOpen] = useState<boolean>(false);
  const [isSwitchingWorkspace, setIsSwitchingWorkspace] = useState<boolean>(false);
  const [workspaceFeedback, setWorkspaceFeedback] = useState<string | null>(null);
  const [isMigratingMetadataOnly, setIsMigratingMetadataOnly] = useState<boolean>(false);
  const [isRenameConfirmOpen, setIsRenameConfirmOpen] = useState<boolean>(false);
  const [metadataMigrationStep, setMetadataMigrationStep] = useState<string | null>(null);
  const [metadataMigrationOutcome, setMetadataMigrationOutcome] =
    useState<LegacyMigrationOutcome | null>(null);

  const refreshLocalMeta = useCallback(async () => {
    if (authUser?.uid) {
      setUidSyncStatus(workspaceManager.getUidSyncStatus(authUser.uid));
    } else {
      setUidSyncStatus(null);
    }
    await refreshInspection();
  }, [authUser?.uid, workspaceManager, refreshInspection]);

  useEffect(() => {
    setWorkspaceFeedback(null);
    setMetadataMigrationOutcome(null);
    setMetadataMigrationStep(null);
    setIsRenameConfirmOpen(false);
    setIsConflictModalOpen(false);
    if (authUser?.uid) {
      setUidSyncStatus(workspaceManager.getUidSyncStatus(authUser.uid));
    } else {
      setUidSyncStatus(null);
    }
  }, [authUser?.uid, workspaceManager]);

  useEffect(() => {
    if (isModalOpen) {
      void refreshLocalMeta();
    }
  }, [isModalOpen, refreshLocalMeta]);

  const handleTriggerSync = async (confirmOptions?: {
    confirmFirstUpload?: boolean;
    confirmRecreateMissingRemote?: boolean;
    confirmRenameLegacyRemote?: boolean;
  }) => {
    setWorkspaceFeedback(null);
    const outcome = await triggerManualSync(confirmOptions);
    if (!outcome) return;

    if (outcome.status === 'completed') {
      await refreshLocalMeta();
      if (outcome.appliedLocally) {
        onDataChanged?.();
      }
      return;
    }

    if (outcome.status === 'conflicts_pending') {
      setIsConflictModalOpen(true);
      await refreshLocalMeta();
      return;
    }

    await refreshLocalMeta();
  };

  const handleMetadataOnlyRename = async (expectedFileId = EXPECTED_LEGACY_DRIVE_FILE_ID) => {
    if (isMigratingMetadataOnly || isSyncing) return;
    setIsMigratingMetadataOnly(true);
    setMetadataMigrationOutcome(null);
    setMetadataMigrationStep('Iniciando validação prévia do arquivo legado no Google Drive...');

    try {
      const result = await migrateLegacyDriveBackupFile({
        confirmRename: true,
        expectedFileId,
        onProgress: (_step, label) => {
          setMetadataMigrationStep(label);
        },
      });
      setMetadataMigrationOutcome(result);
      if (result.status === 'migrated' || result.status === 'already_migrated') {
        dismissConfirmationPrompt();
      }
      await refreshLocalMeta();
    } finally {
      setIsMigratingMetadataOnly(false);
      setMetadataMigrationStep(null);
    }
  };

  const handleConfirmConflicts = async (resolutions: Record<string, ConflictResolutionChoice>) => {
    if (!snapshot.pendingConflictSession || isApplyingConflicts) return;
    setIsApplyingConflicts(true);
    try {
      const outcome = await resolvePendingConflicts(resolutions);
      if (outcome.status === 'completed') {
        setIsConflictModalOpen(false);
        await refreshLocalMeta();
        if (outcome.appliedLocally) {
          onDataChanged?.();
        }
      }
    } finally {
      setIsApplyingConflicts(false);
    }
  };

  const handleApproveUidWorkspace = async (
    mode: 'adopt_current_local_data' | 'use_isolated_profile'
  ) => {
    if (!authUser?.uid || isSwitchingWorkspace) return;
    setIsSwitchingWorkspace(true);
    setWorkspaceFeedback(null);

    try {
      await workspaceManager.approveAndSwitchWorkspace({
        targetUid: authUser.uid,
        mode,
      });
      setWorkspaceFeedback(
        mode === 'adopt_current_local_data'
          ? 'Dados locais vinculados com segurança a esta conta (backup de rollback gravado).'
          : 'Perfil isolado ativado para esta conta (dados anteriores preservados em cofre separado com rollback).'
      );
      await refreshLocalMeta();
      onDataChanged?.();
    } finally {
      setIsSwitchingWorkspace(false);
    }
  };

  const handleRollbackWorkspace = async () => {
    if (isSwitchingWorkspace) return;
    setIsSwitchingWorkspace(true);
    setWorkspaceFeedback(null);
    try {
      const res = await workspaceManager.rollbackLastWorkspaceSwitch();
      setWorkspaceFeedback(res.message);
      await refreshLocalMeta();
      if (res.success) {
        onDataChanged?.();
      }
    } finally {
      setIsSwitchingWorkspace(false);
    }
  };

  const {
    isOnline,
    deviceId,
    baseStatus,
    remoteStatus,
    uidIsolationEval,
    isSyncing,
    syncProgress,
    lastReport,
    lastError,
    pendingConfirmation,
    pendingConflictSession,
    duplicateFiles,
    bothFilesConflict,
    preferences,
    hasPendingChanges,
    changeState,
    lastSyncAt,
    nextAutosaveAt,
    pausedReason,
  } = snapshot;

  const pendingConflictsCount = pendingConflictSession?.mergeResult.conflicts.length || 0;
  const authorizedGoogleEmail = uidSyncStatus?.lastGoogleEmail || authUser?.email || null;

  const baseStatusLabel = (() => {
    switch (baseStatus.status) {
      case 'loading':
        return 'Verificando IndexedDB...';
      case 'present':
        return baseStatus.record
          ? `Presente · ${formatPtBrDate(baseStatus.record.syncedAt)}`
          : 'Presente';
      case 'corrupted':
        return 'Corrompida (modo conservador)';
      default:
        return 'Ausente (1ª sincronização)';
    }
  })();

  const remoteStatusLabel = (() => {
    switch (remoteStatus.status) {
      case 'found':
        return remoteStatus.file
          ? `${remoteStatus.file.name} · Atualizado ${formatPtBrDate(remoteStatus.file.modifiedTime)}`
          : BACKUP_FILE_NAME;
      case 'legacy_only':
        return remoteStatus.file
          ? `${remoteStatus.file.name} (aguardando renomeação para ${BACKUP_FILE_NAME})`
          : `Arquivo anterior aguardando renomeação para ${BACKUP_FILE_NAME}`;
      case 'both_exist':
        return `2 arquivos no Drive (${BACKUP_FILE_NAME} e nome antigo)`;
      case 'missing':
        return `${BACKUP_FILE_NAME} não encontrado no Drive`;
      case 'duplicates':
        return `${duplicateFiles.length} arquivos duplicados no Drive (bloqueado)`;
      default:
        return uidSyncStatus?.lastDriveFileId
          ? `${BACKUP_FILE_NAME} (verifique ao sincronizar)`
          : `${BACKUP_FILE_NAME} (não verificado nesta sessão)`;
    }
  })();

  const effectiveLastSyncAt = lastSyncAt || uidSyncStatus?.lastSyncAt || null;

  return (
    <>
      <section
        aria-labelledby="drive-sync-section-title"
        className="bg-[#F6F8F7] border border-slate-200 rounded-xl p-4 space-y-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cloud className="w-4 h-4 text-[#008542] shrink-0" aria-hidden="true" />
            <h4
              id="drive-sync-section-title"
              className="text-xs font-display font-bold tracking-wider text-slate-700"
            >
              SINCRONIZAÇÃO GOOGLE DRIVE
            </h4>
          </div>
          <span className="text-[11px] font-medium text-slate-600">
            {!isOnline
              ? 'Offline · Somente modo local'
              : !isAuthenticated
              ? 'Desconectado'
              : hasDriveAuthorization
              ? 'Online · Drive autorizado'
              : 'Online · Reconexão Drive necessária'}
          </span>
        </div>

        {/* Grade de estados obrigatórios */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 text-[11px]">
          <div className="bg-white rounded-lg p-2.5 border border-slate-200">
            <div className="text-slate-500">Conta Firebase</div>
            <div className="font-semibold text-slate-900 truncate mt-0.5">
              {authUser ? authUser.email || authUser.displayName || authUser.uid : 'Não conectada'}
            </div>
          </div>

          <div className="bg-white rounded-lg p-2.5 border border-slate-200">
            <div className="text-slate-500">Conta Google Drive</div>
            <div className="font-semibold text-slate-900 truncate mt-0.5">
              {!isAuthenticated
                ? 'Não autorizada'
                : hasDriveAuthorization
                ? authorizedGoogleEmail || 'Autorizada nesta sessão'
                : `${authorizedGoogleEmail || 'Sessão ativa'} (token pendente)`}
            </div>
          </div>

          <div className="bg-white rounded-lg p-2.5 border border-slate-200">
            <div className="text-slate-500">Última Sincronização</div>
            <div className="font-mono tabular-nums font-semibold text-slate-900 truncate mt-0.5">
              {effectiveLastSyncAt ? formatPtBrDate(effectiveLastSyncAt) : 'Ainda não realizada'}
            </div>
          </div>

          <div className="bg-white rounded-lg p-2.5 border border-slate-200">
            <div className="text-slate-500">BASE Local (IndexedDB)</div>
            <div
              className={`font-semibold truncate mt-0.5 ${
                baseStatus.status === 'corrupted' ? 'text-amber-800' : 'text-slate-900'
              }`}
              title={baseStatusLabel}
            >
              {baseStatusLabel}
            </div>
          </div>

          <div className="bg-white rounded-lg p-2.5 border border-slate-200">
            <div className="text-slate-500">Arquivo Remoto</div>
            <div
              className={`font-semibold truncate mt-0.5 ${
                remoteStatus.status === 'duplicates' ? 'text-rose-700' : 'text-slate-900'
              }`}
              title={remoteStatusLabel}
            >
              {remoteStatusLabel}
            </div>
          </div>

          <div className="bg-white rounded-lg p-2.5 border border-slate-200">
            <div className="text-slate-500">Alterações / Conflitos</div>
            <div className="font-semibold text-slate-900 truncate mt-0.5">
              {pendingConflictsCount > 0
                ? `${pendingConflictsCount} conflito(s) pendente(s)`
                : formatPendingStatusLabel(changeState, hasPendingChanges)}
            </div>
          </div>
        </div>

        {/* AUTOMAÇÃO DE SINCRONIZAÇÃO */}
        <div
          aria-labelledby="sync-automation-title"
          className="border-t border-slate-200 pt-3.5 space-y-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h5
              id="sync-automation-title"
              className="text-xs font-display font-bold tracking-wider text-slate-700"
            >
              AUTOMAÇÃO DE SINCRONIZAÇÃO
            </h5>
            <div className="text-[11px] text-slate-600 font-mono tabular-nums flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <span>
                Pendências:{' '}
                <strong className={hasPendingChanges ? 'text-amber-800' : 'text-[#006837]'}>
                  {hasPendingChanges ? 'Sim' : 'Não'}
                </strong>
              </span>
              {preferences.autosaveEnabled && nextAutosaveAt && (
                <span>Próxima automática: {formatPtBrDate(nextAutosaveAt)}</span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            <AutomationModalityCard
              id="switch-sync-manual"
              title="1. Manual"
              description="Sincronizar somente quando eu clicar no botão abaixo."
              checked={preferences.manualEnabled}
              icon={<RefreshCw className="w-3.5 h-3.5" />}
              statusText={
                isSyncing && snapshot.activeTrigger === 'manual'
                  ? 'Em execução'
                  : preferences.manualEnabled
                  ? 'Pronta para disparo'
                  : 'Botão manual pausado'
              }
              onToggle={(next) => setModalityPreference('manualEnabled', next)}
            />

            <AutomationModalityCard
              id="switch-sync-autosave"
              title="2. Automática (20 min)"
              description="Verifica alterações pendentes a cada 20 min e sincroniza em segundo plano."
              checked={preferences.autosaveEnabled}
              icon={<Timer className="w-3.5 h-3.5" />}
              statusText={
                !preferences.autosaveEnabled
                  ? 'Inativa'
                  : pausedReason === 'auth_expired'
                  ? 'Pausada · Reconectar Google'
                  : pausedReason === 'conflicts'
                  ? 'Pausada · Conflitos pendentes'
                  : !isOnline
                  ? 'Aguardando internet'
                  : !isAuthenticated
                  ? 'Aguardando login'
                  : nextAutosaveAt
                  ? `Próx.: ${formatPtBrDate(nextAutosaveAt)}`
                  : 'Monitorando alterações'
              }
              onToggle={(next) => setModalityPreference('autosaveEnabled', next)}
            />

            <AutomationModalityCard
              id="switch-sync-on-close"
              title="3. Ao fechar"
              description="Tenta sincronizar alterações pendentes ao ocultar ou encerrar a aba."
              checked={preferences.syncOnCloseEnabled}
              icon={<Power className="w-3.5 h-3.5" />}
              statusText={
                !preferences.syncOnCloseEnabled
                  ? 'Inativa'
                  : hasPendingChanges
                  ? 'Proteção beforeunload ativa'
                  : 'Sem pendências no momento'
              }
              onToggle={(next) => setModalityPreference('syncOnCloseEnabled', next)}
            />
          </div>

          <div className="text-[11px] text-slate-600 flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true" />
              <span>
                Última sincronização:{' '}
                <strong className="font-mono tabular-nums text-slate-800">
                  {effectiveLastSyncAt ? formatPtBrDate(effectiveLastSyncAt) : 'Ainda não realizada'}
                </strong>
              </span>
            </span>
            {preferences.syncOnCloseEnabled && (
              <span className="text-slate-500">
                Nota: navegadores podem interromper requisições em fechamentos abruptos; pendências permanecem salvas localmente.
              </span>
            )}
          </div>
        </div>

        {/* Progresso em execução */}
        {(syncProgress || metadataMigrationStep) && (
          <div className="bg-[#E6F4EC]/70 border border-[#008542]/30 rounded-lg p-3 flex items-center gap-2.5 text-xs text-[#071F14] font-medium">
            <Loader2 className="w-4 h-4 animate-spin text-[#008542] shrink-0" aria-hidden="true" />
            <span>{metadataMigrationStep || syncProgress?.label}</span>
          </div>
        )}

        {/* Isolamento por Firebase UID / Aprovação explícita de migração */}
        {isAuthenticated &&
          authUser &&
          uidIsolationEval &&
          (uidIsolationEval.status === 'needs_initial_migration_approval' ||
            uidIsolationEval.status === 'needs_account_switch_confirmation') && (
            <div
              role="region"
              aria-label="Aprovação de isolamento por conta Firebase"
              className="bg-amber-50 border border-amber-300 rounded-lg p-3.5 space-y-2.5 text-xs text-amber-950"
            >
              <div className="flex items-start gap-2 font-bold">
                <UserCheck className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {uidIsolationEval.status === 'needs_initial_migration_approval'
                    ? 'Aprovação necessária: vincular dados locais existentes a esta conta?'
                    : 'Troca de conta Firebase detectada: confirmar isolamento de perfil'}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-amber-900">
                {uidIsolationEval.status === 'needs_initial_migration_approval'
                  ? `Este navegador possui ${uidIsolationEval.localStudyKeyCount} grupo(s) de dados locais ainda não vinculados a uma conta. Para evitar mistura de dados, nenhuma migração é feita sem sua aprovação (um backup completo com rollback será criado antes).`
                  : `Os dados locais atuais pertencem a outra conta (${uidIsolationEval.activeOwnerUid?.slice(
                      0,
                      10
                    )}...). Ao confirmar a troca, o progresso da conta anterior será salvo em cofre isolado com rollback antes de abrir o perfil de ${
                      authUser.email || authUser.uid
                    }.`}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {uidIsolationEval.status === 'needs_initial_migration_approval' && (
                  <Button
                    id="btn-uid-adopt-local"
                    variant="primary"
                    size="sm"
                    isLoading={isSwitchingWorkspace}
                    onClick={() => void handleApproveUidWorkspace('adopt_current_local_data')}
                  >
                    Vincular dados locais a esta conta
                  </Button>
                )}
                <Button
                  id="btn-uid-isolated-profile"
                  variant={
                    uidIsolationEval.status === 'needs_account_switch_confirmation'
                      ? 'primary'
                      : 'outline'
                  }
                  size="sm"
                  isLoading={isSwitchingWorkspace}
                  onClick={() => void handleApproveUidWorkspace('use_isolated_profile')}
                >
                  {uidIsolationEval.targetHasSavedVault
                    ? 'Carregar perfil isolado desta conta'
                    : 'Iniciar perfil vazio isolado para esta conta'}
                </Button>
              </div>
            </div>
          )}

        {workspaceFeedback && (
          <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3 text-xs text-emerald-900 flex items-center justify-between gap-2">
            <span>{workspaceFeedback}</span>
            <button
              type="button"
              onClick={() => setWorkspaceFeedback(null)}
              aria-label="Dispensar aviso"
              className="p-0.5 text-emerald-700 hover:text-emerald-950 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Confirmação explícita 5A (primeiro arquivo), 5D (remoto desapareceu) ou Migração de Nome */}
        {pendingConfirmation && (
          <div
            role="region"
            aria-label="Confirmação necessária para operar no Google Drive"
            className="bg-amber-50 border border-amber-300 rounded-lg p-3.5 space-y-2.5 text-xs text-amber-950"
          >
            <div className="font-bold flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0" aria-hidden="true" />
              <span>
                {pendingConfirmation.kind === 'rename_legacy_remote'
                  ? `Confirmar renomeação segura para ${BACKUP_FILE_NAME}`
                  : pendingConfirmation.kind === 'create_first_remote'
                  ? `Confirmar criação do primeiro arquivo (${BACKUP_FILE_NAME})`
                  : `Arquivo remoto ausente: confirmar reenvio de ${BACKUP_FILE_NAME}`}
              </span>
            </div>
            <p className="text-[11px] leading-relaxed text-amber-900">
              {pendingConfirmation.message}
            </p>
            <div className="text-[11px] font-mono tabular-nums text-slate-700 bg-white rounded-md p-2 border border-amber-200 space-y-0.5">
              <div>
                Arquivo oficial: {pendingConfirmation.targetFileName || BACKUP_FILE_NAME} · Registros:{' '}
                {pendingConfirmation.localTotalRecords} · SHA-256:{' '}
                {pendingConfirmation.localSha256
                  ? pendingConfirmation.localSha256.slice(0, 16) + '...'
                  : '—'}
              </div>
              {pendingConfirmation.legacyFile && (
                <div>
                  Arquivo anterior: {pendingConfirmation.legacyFile.name} · File ID preservado:{' '}
                  {pendingConfirmation.legacyFile.id}
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={isSyncing || isMigratingMetadataOnly}
                onClick={dismissConfirmationPrompt}
              >
                Cancelar
              </Button>
              {pendingConfirmation.kind === 'rename_legacy_remote' && (
                <Button
                  id="btn-confirm-drive-metadata-only-rename"
                  variant="secondary"
                  size="sm"
                  isLoading={isMigratingMetadataOnly}
                  disabled={isSyncing}
                  onClick={() =>
                    void handleMetadataOnlyRename(pendingConfirmation.legacyFile?.id)
                  }
                >
                  Somente Renomear Metadados (Preserva BASE)
                </Button>
              )}
              <Button
                id="btn-confirm-drive-initial-upload"
                variant="primary"
                size="sm"
                isLoading={isSyncing}
                disabled={isMigratingMetadataOnly}
                onClick={() =>
                  void handleTriggerSync(
                    pendingConfirmation.kind === 'rename_legacy_remote'
                      ? { confirmRenameLegacyRemote: true }
                      : pendingConfirmation.kind === 'create_first_remote'
                      ? { confirmFirstUpload: true }
                      : { confirmRecreateMissingRemote: true }
                  )
                }
              >
                {pendingConfirmation.kind === 'rename_legacy_remote'
                  ? 'Renomear e Sincronizar Agora'
                  : 'Confirmar e Enviar ao Google Drive'}
              </Button>
            </div>
          </div>
        )}

        {/* Migração direta de nome no Google Drive (sempre visível quando autenticado e autorizado) */}
        {isAuthenticated && hasDriveAuthorization && (
          <div
            role="region"
            aria-label="Renomeação do backup no Google Drive"
            className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-3"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <div className="text-xs font-bold text-slate-900">
                  Migração oficial do arquivo no Google Drive
                </div>
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  Renomeia o arquivo de backup existente para o novo nome oficial, preservando o conteúdo e o identificador original.
                </p>
                <div className="text-[11px] font-mono text-slate-600 flex flex-wrap gap-x-3 gap-y-0.5">
                  <span>Atual: {LEGACY_DRIVE_BACKUP_FILE_NAME}</span>
                  <span>Novo: {BACKUP_FILE_NAME}</span>
                  <span>File ID esperado: {EXPECTED_LEGACY_DRIVE_FILE_ID}</span>
                </div>
              </div>

              <Button
                id="btn-rename-backup-google-drive"
                variant="secondary"
                size="sm"
                isLoading={isMigratingMetadataOnly}
                disabled={isSyncing || isMigratingMetadataOnly || !isOnline}
                onClick={() => {
                  setMetadataMigrationOutcome(null);
                  setIsRenameConfirmOpen(true);
                }}
                className="shrink-0"
              >
                RENOMEAR BACKUP NO GOOGLE DRIVE
              </Button>
            </div>

            {isRenameConfirmOpen && (
              <div
                role="alertdialog"
                aria-label="Confirmar renomeação do arquivo de backup no Google Drive"
                className="bg-amber-50 border border-amber-300 rounded-lg p-3 space-y-2.5 text-xs text-amber-950"
              >
                <p className="leading-relaxed font-medium">
                  Você está prestes a renomear o arquivo {LEGACY_DRIVE_BACKUP_FILE_NAME} para {BACKUP_FILE_NAME}. O conteúdo e o ID original serão preservados. Nenhum novo arquivo será criado. Deseja continuar?
                </p>
                <div className="bg-white border border-amber-200 rounded-md p-2 text-[11px] font-mono space-y-0.5 text-slate-800">
                  <div>Nome atual: {LEGACY_DRIVE_BACKUP_FILE_NAME}</div>
                  <div>Novo nome: {BACKUP_FILE_NAME}</div>
                  <div>File ID esperado: {EXPECTED_LEGACY_DRIVE_FILE_ID}</div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    id="btn-cancel-rename-backup-drive"
                    variant="outline"
                    size="sm"
                    disabled={isMigratingMetadataOnly}
                    onClick={() => setIsRenameConfirmOpen(false)}
                  >
                    Cancelar
                  </Button>
                  <Button
                    id="btn-confirm-rename-backup-drive"
                    variant="primary"
                    size="sm"
                    isLoading={isMigratingMetadataOnly}
                    onClick={() => {
                      setIsRenameConfirmOpen(false);
                      void handleMetadataOnlyRename(EXPECTED_LEGACY_DRIVE_FILE_ID);
                    }}
                  >
                    Confirmar e Renomear
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Relatório da migração isolada de metadados (sem upload / sem alterar BASE) */}
        {metadataMigrationOutcome && (
          <div
            role="region"
            aria-label="Relatório de migração de metadados no Google Drive"
            className={`rounded-lg p-3.5 border text-xs space-y-1.5 ${
              metadataMigrationOutcome.status === 'migrated' ||
              metadataMigrationOutcome.status === 'already_migrated'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                : 'bg-rose-50 border-rose-300 text-rose-950'
            }`}
          >
            <div className="flex items-center justify-between gap-2 font-bold">
              <span>
                {metadataMigrationOutcome.status === 'migrated'
                  ? 'RENOMEAÇÃO CONCLUÍDA'
                  : metadataMigrationOutcome.status === 'already_migrated'
                  ? `Arquivo oficial já ativo: ${BACKUP_FILE_NAME}`
                  : `Falha ou bloqueio na renomeação (${metadataMigrationOutcome.status})`}
              </span>
              <button
                type="button"
                onClick={() => setMetadataMigrationOutcome(null)}
                aria-label="Fechar relatório de migração"
                className="p-0.5 opacity-70 hover:opacity-100 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
            {metadataMigrationOutcome.status === 'migrated' ? (
              <div className="font-mono text-[11px] space-y-1">
                <div>Nome anterior: {metadataMigrationOutcome.migrationReport.previousFileName}</div>
                <div>Nome novo: {metadataMigrationOutcome.migrationReport.newFileName}</div>
                <div>
                  File ID preservado: {metadataMigrationOutcome.migrationReport.preservedFileId} (
                  {metadataMigrationOutcome.migrationReport.idPreserved ? 'idêntico' : 'divergente'})
                </div>
                <div className="break-all">
                  SHA-256 anterior: {metadataMigrationOutcome.migrationReport.preRenameSha256}
                </div>
                <div className="break-all">
                  SHA-256 posterior: {metadataMigrationOutcome.migrationReport.postRenameSha256}
                </div>
                <div className="font-sans text-emerald-900 pt-0.5 font-medium">
                  Resultado da validação:{' '}
                  {metadataMigrationOutcome.migrationReport.nameConfirmed &&
                  metadataMigrationOutcome.migrationReport.idPreserved &&
                  metadataMigrationOutcome.migrationReport.integrityConfirmed
                    ? 'Aprovada — nome oficial confirmado no Drive, File ID idêntico, conteúdo integral e schema v2.3 válidos, SHA-256 idêntico. Nenhum arquivo criado, nenhum upload realizado, nenhuma exclusão e BASE IndexedDB preservada.'
                    : 'Divergência detectada na validação pós-renomeação.'}
                </div>
              </div>
            ) : (
              <div className="text-[11px] leading-relaxed space-y-1">
                <div>
                  {'message' in metadataMigrationOutcome
                    ? metadataMigrationOutcome.message
                    : 'Operação finalizada.'}
                </div>
                {metadataMigrationOutcome.status !== 'already_migrated' && (
                  <div className="font-medium">
                    Nenhum novo arquivo foi criado e nenhum conteúdo existente foi alterado ou excluído.
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Conflitos pendentes */}
        {pendingConflictSession && (
          <div className="bg-amber-50 border border-amber-300 rounded-lg p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs text-amber-950">
            <div className="flex items-start gap-2">
              <GitMerge className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <div className="font-bold">
                  {pendingConflictsCount} conflito(s) aguardando resolução manual
                </div>
                <div className="text-[11px] text-amber-900">
                  Os dados locais, a BASE e o arquivo remoto foram preservados sem alterações até você confirmar.
                </div>
              </div>
            </div>
            <Button
              id="btn-open-conflict-resolver"
              variant="primary"
              size="sm"
              onClick={() => setIsConflictModalOpen(true)}
              leftIcon={<GitMerge className="w-3.5 h-3.5" />}
            >
              Resolver conflitos ({pendingConflictsCount})
            </Button>
          </div>
        )}

        {/* Caso D — Arquivo antigo e arquivo novo encontrados simultaneamente */}
        {bothFilesConflict && (
          <div
            role="region"
            aria-label="Diagnóstico de dois arquivos de backup no Google Drive"
            className="bg-rose-50 border border-rose-300 rounded-lg p-3.5 space-y-2 text-xs text-rose-950"
          >
            <div className="font-bold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" aria-hidden="true" />
              <span>Dois arquivos de backup encontrados no Google Drive — sincronização pausada</span>
            </div>
            <p className="text-[11px] leading-relaxed text-rose-900">
              {bothFilesConflict.message}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] font-mono">
              <div className="bg-white border border-rose-200 rounded-md p-2 space-y-0.5">
                <div className="font-bold text-slate-900">Arquivo Oficial</div>
                <div className="truncate">Nome: {bothFilesConflict.officialFile.name}</div>
                <div className="truncate">ID: {bothFilesConflict.officialFile.id}</div>
                <div>Modificado: {formatPtBrDate(bothFilesConflict.officialFile.modifiedTime)}</div>
              </div>
              <div className="bg-white border border-rose-200 rounded-md p-2 space-y-0.5">
                <div className="font-bold text-slate-900">Arquivo Anterior (Legado)</div>
                <div className="truncate">Nome: {bothFilesConflict.legacyFile.name}</div>
                <div className="truncate">ID: {bothFilesConflict.legacyFile.id}</div>
                <div>Modificado: {formatPtBrDate(bothFilesConflict.legacyFile.modifiedTime)}</div>
              </div>
            </div>
            <p className="text-[11px] text-rose-800">
              Nenhum arquivo foi escolhido, sobrescrito ou excluído. Remova ou mova a cópia excedente no Google Drive e clique em &ldquo;Sincronizar agora&rdquo;.
            </p>
          </div>
        )}

        {/* Duplicatas no Drive */}
        {remoteStatus.status === 'duplicates' && (
          <div className="bg-rose-50 border border-rose-200 rounded-lg p-3 space-y-1.5 text-xs text-rose-900">
            <div className="font-bold">
              Arquivos duplicados detectados no Google Drive ({duplicateFiles.length})
            </div>
            <ul className="list-disc pl-4 text-[11px] font-mono space-y-0.5">
              {duplicateFiles.map((f) => (
                <li key={f.id}>
                  {f.name} · ID: {f.id} · Modificado: {formatPtBrDate(f.modifiedTime)}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Mensagem clara de erro e recuperação */}
        {lastError && (
          <div
            role="alert"
            className="bg-rose-50 border border-rose-200 rounded-lg p-3 text-xs text-rose-900 flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1 leading-relaxed">
              <div className="font-bold">
                Falha na etapa &ldquo;{lastError.step}&rdquo; ({lastError.code})
              </div>
              <div>{lastError.message}</div>
              <div className="text-[11px] text-rose-800">
                BASE anterior, backup remoto e dados locais preservados sem perda. Você pode tentar novamente após corrigir.
              </div>
            </div>
          </div>
        )}

        {/* Relatório final de sucesso */}
        {lastReport && !hasPendingChanges && (
          <div className="bg-white border border-emerald-200 rounded-lg p-3 space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[#071F14] font-bold">
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-[#008542]" aria-hidden="true" />
                Sincronização concluída e verificada (SHA-256)
              </span>
              <span className="text-[11px] font-mono tabular-nums text-[#006837]">
                {lastReport.totalRecords} registros · {formatPtBrDate(lastReport.syncedAt)}
              </span>
            </div>
            <div className="text-[11px] text-slate-600 flex flex-wrap gap-x-3 gap-y-1">
              <span>Aplicação local: {lastReport.appliedLocally ? 'Atualizada' : 'Já sincronizada'}</span>
              <span aria-hidden="true">·</span>
              <span>
                Envio ao Drive:{' '}
                {lastReport.uploadedToDrive ? 'Nova revisão gravada e verificada' : 'Arquivo já idêntico'}
              </span>
              <span aria-hidden="true">·</span>
              <span>BASE IndexedDB: {lastReport.baseUpdated ? 'Atualizada' : 'Preservada'}</span>
            </div>
          </div>
        )}

        {/* Botões principais de ação */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {!isFirebaseAvailable ? (
            <span className="text-[11px] text-slate-600">
              Serviço Firebase indisponível neste ambiente.
            </span>
          ) : !isAuthenticated ? (
            <Button
              id="btn-drive-connect"
              variant="primary"
              size="sm"
              isLoading={isAuthActionPending}
              onClick={() => void signInWithGoogle()}
              leftIcon={<HardDrive className="w-3.5 h-3.5" />}
            >
              Conectar Google Drive
            </Button>
          ) : (
            <>
              <Button
                id="btn-drive-sync-now"
                variant="primary"
                size="sm"
                isLoading={isSyncing}
                disabled={
                  !preferences.manualEnabled ||
                  isSyncing ||
                  isApplyingConflicts ||
                  !hasDriveAuthorization ||
                  !isOnline
                }
                onClick={() => void handleTriggerSync()}
                leftIcon={!isSyncing ? <RefreshCw className="w-3.5 h-3.5" /> : undefined}
              >
                {isSyncing
                  ? 'Sincronizando...'
                  : !preferences.manualEnabled
                  ? 'Sincronização manual desativada'
                  : 'Sincronizar agora'}
              </Button>

              {needsDriveReconnect && (
                <Button
                  id="btn-drive-reconnect"
                  variant="secondary"
                  size="sm"
                  isLoading={isAuthActionPending}
                  onClick={() => void reconnectGoogleDrive()}
                  leftIcon={!isAuthActionPending ? <RefreshCw className="w-3.5 h-3.5" /> : undefined}
                >
                  Reconectar Google
                </Button>
              )}

              {pendingConflictSession && (
                <Button
                  variant="orange"
                  size="sm"
                  onClick={() => setIsConflictModalOpen(true)}
                  leftIcon={<GitMerge className="w-3.5 h-3.5" />}
                >
                  Resolver conflitos ({pendingConflictsCount})
                </Button>
              )}
            </>
          )}

          <Button
            id="btn-drive-diagnostics"
            variant="outline"
            size="sm"
            onClick={() => setIsDiagnosticsOpen((prev) => !prev)}
            leftIcon={<FileSearch className="w-3.5 h-3.5" />}
          >
            {isDiagnosticsOpen ? 'Ocultar diagnóstico' : 'Consultar diagnóstico'}
          </Button>
        </div>

        {/* Painel de diagnóstico detalhado */}
        {isDiagnosticsOpen && (
          <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-2 text-[11px] text-slate-700">
            <div className="font-bold text-slate-900 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-[#008542]" aria-hidden="true" />
              <span>Diagnóstico da Sincronização e Isolamento</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 font-mono">
              <div className="truncate">Nome oficial: {BACKUP_FILE_NAME}</div>
              <div className="truncate">
                Arquivo atual no Drive:{' '}
                {remoteStatus.file?.name || uidSyncStatus?.lastDriveFileName || BACKUP_FILE_NAME}
              </div>
              <div className="truncate">Firebase UID: {authUser?.uid || '—'}</div>
              <div className="truncate">
                Dono do workspace local: {uidIsolationEval?.activeOwnerUid || 'não vinculado'}
              </div>
              <div className="truncate">deviceId: {deviceId || '—'}</div>
              <div className="truncate">
                BASE SHA-256:{' '}
                {baseStatus.status === 'present' && baseStatus.record
                  ? baseStatus.record.payloadSha256.slice(0, 20) + '...'
                  : baseStatus.status}
              </div>
              <div className="truncate">
                Drive File ID:{' '}
                {remoteStatus.status === 'found' && remoteStatus.file
                  ? remoteStatus.file.id
                  : baseStatus.status === 'present' && baseStatus.record
                  ? baseStatus.record.driveFileId || '—'
                  : '—'}
              </div>
              <div className="truncate">
                Revisão / Versão Drive:{' '}
                {remoteStatus.status === 'found' && remoteStatus.file
                  ? `${remoteStatus.file.headRevisionId || '—'} (v${remoteStatus.file.version || '—'})`
                  : baseStatus.status === 'present' && baseStatus.record
                  ? `${baseStatus.record.driveRevisionId || '—'} (v${baseStatus.record.driveVersion || '—'})`
                  : '—'}
              </div>
            </div>
            {lastReport?.migrationReport?.migrated && (
              <div className="bg-emerald-50 border border-emerald-200 rounded p-2 text-emerald-950 font-mono space-y-0.5">
                <div className="font-bold font-sans">
                  Migração segura de nome registrada:
                </div>
                <div>
                  {lastReport.migrationReport.previousFileName} → {lastReport.migrationReport.newFileName}
                </div>
                <div>
                  File ID preservado: {lastReport.migrationReport.preservedFileId} · SHA-256 idêntico:{' '}
                  {lastReport.migrationReport.postRenameSha256.slice(0, 20)}...
                </div>
              </div>
            )}
            <p className="text-slate-600 leading-relaxed pt-1 border-t border-slate-100">
              Controle de concorrência: leitura de revisão antes da gravação e conferência SHA-256 após gravação. A API Google Drive v3 não garante bloqueio atômico condicional ETag/If-Match no servidor; divergências detectadas interrompem a operação sem sobrescrever.
            </p>
            {baseStatus.status === 'corrupted' && (
              <div className="text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
                Registro BASE corrompido mantido no IndexedDB para inspeção: {baseStatus.message}
              </div>
            )}
            {uidIsolationEval?.canRollbackLastSwitch && (
              <div className="pt-1">
                <Button
                  variant="outline"
                  size="sm"
                  isLoading={isSwitchingWorkspace}
                  onClick={() => void handleRollbackWorkspace()}
                  leftIcon={<RotateCcw className="w-3.5 h-3.5 text-amber-700" />}
                >
                  Reverter última troca/migração de perfil
                </Button>
              </div>
            )}
          </div>
        )}
      </section>

      <SyncConflictModal
        isOpen={isConflictModalOpen && Boolean(pendingConflictSession)}
        conflicts={pendingConflictSession?.mergeResult.conflicts || []}
        hasBase={Boolean(pendingConflictSession?.hasBase)}
        isApplying={isApplyingConflicts}
        onConfirmResolutions={(resolutions) => {
          void handleConfirmConflicts(resolutions);
        }}
        onCancel={() => setIsConflictModalOpen(false)}
      />
    </>
  );
};
