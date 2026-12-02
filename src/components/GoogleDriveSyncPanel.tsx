import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  FileSearch,
  GitMerge,
  HardDrive,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import { BACKUP_FILE_NAME } from '../utils/backupRegistry';
import {
  getOrCreateSyncDeviceId,
  loadBaseSnapshot,
  SyncBaseStorageError,
  type SyncBaseSnapshotRecord,
} from '../utils/syncBaseStorage';
import {
  createUidWorkspaceManager,
  type UidSyncStatusMeta,
  type WorkspaceEvaluationResult,
} from '../utils/uidWorkspaceService';
import type { ConflictResolutionChoice } from '../utils/syncConflictResolution';
import {
  finalizeSyncWithResolvedConflicts,
  runGoogleDriveSync,
  type PendingSyncConflictSession,
  type SyncExecutionReport,
  type SyncOrchestrationOutcome,
  type SyncStepId,
} from '../services/googleDriveSyncOrchestrator';
import type { DriveFileMetadata } from '../services/googleDriveService';
import { useAuth } from '../contexts/AuthContext';
import { Button } from './ui/Button';
import { SyncConflictModal } from './SyncConflictModal';

interface GoogleDriveSyncPanelProps {
  isModalOpen: boolean;
  onDataChanged?: () => void;
}

type RemoteStateSummary =
  | { status: 'unchecked' }
  | { status: 'missing' }
  | { status: 'found'; file: DriveFileMetadata }
  | { status: 'duplicates'; duplicates: DriveFileMetadata[] };

type BaseStateSummary =
  | { status: 'loading' }
  | { status: 'absent' }
  | { status: 'present'; record: SyncBaseSnapshotRecord }
  | { status: 'corrupted'; message: string };

type ConfirmationPromptState =
  | null
  | {
      kind: 'create_first_remote' | 'recreate_missing_remote';
      message: string;
      localTotalRecords: number;
      localSha256: string;
    };

function formatPtBrDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toLocaleString('pt-BR');
}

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

  const workspaceManager = useMemo(() => createUidWorkspaceManager(), []);

  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  );
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [baseState, setBaseState] = useState<BaseStateSummary>({ status: 'absent' });
  const [remoteState, setRemoteState] = useState<RemoteStateSummary>({ status: 'unchecked' });
  const [uidSyncStatus, setUidSyncStatus] = useState<UidSyncStatusMeta | null>(null);
  const [workspaceEval, setWorkspaceEval] = useState<WorkspaceEvaluationResult | null>(null);

  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [syncProgress, setSyncProgress] = useState<{ step: SyncStepId; label: string } | null>(null);
  const [lastReport, setLastReport] = useState<SyncExecutionReport | null>(null);
  const [syncError, setSyncError] = useState<{
    step: SyncStepId;
    code: string;
    message: string;
  } | null>(null);
  const [confirmationPrompt, setConfirmationPrompt] = useState<ConfirmationPromptState>(null);

  const [pendingConflictSession, setPendingConflictSession] =
    useState<PendingSyncConflictSession | null>(null);
  const [isConflictModalOpen, setIsConflictModalOpen] = useState<boolean>(false);
  const [isApplyingConflicts, setIsApplyingConflicts] = useState<boolean>(false);

  const [isDiagnosticsOpen, setIsDiagnosticsOpen] = useState<boolean>(false);
  const [isSwitchingWorkspace, setIsSwitchingWorkspace] = useState<boolean>(false);
  const [workspaceFeedback, setWorkspaceFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Limpa estados transitórios de sincronização quando a conta Firebase muda
  useEffect(() => {
    setLastReport(null);
    setSyncError(null);
    setConfirmationPrompt(null);
    setPendingConflictSession(null);
    setIsConflictModalOpen(false);
    setRemoteState({ status: 'unchecked' });
    setWorkspaceFeedback(null);
  }, [authUser?.uid]);

  const refreshInspectionState = useCallback(async () => {
    if (!authUser?.uid) {
      setUidSyncStatus(null);
      setBaseState({ status: 'absent' });
      setWorkspaceEval(null);
      return;
    }

    setUidSyncStatus(workspaceManager.getUidSyncStatus(authUser.uid));

    try {
      const resolvedDeviceId = await getOrCreateSyncDeviceId();
      setDeviceId(resolvedDeviceId);

      const evalRes = await workspaceManager.evaluateWorkspaceForUid(authUser.uid);
      setWorkspaceEval(evalRes);

      setBaseState({ status: 'loading' });
      try {
        const baseRec = await loadBaseSnapshot(authUser.uid, resolvedDeviceId);
        if (baseRec) {
          setBaseState({ status: 'present', record: baseRec });
        } else {
          setBaseState({ status: 'absent' });
        }
      } catch (err) {
        if (err instanceof SyncBaseStorageError && err.code === 'corrupted_base') {
          setBaseState({ status: 'corrupted', message: err.message });
        } else {
          setBaseState({ status: 'absent' });
        }
      }
    } catch {
      // Erros de leitura passiva não bloqueiam uso local
    }
  }, [authUser?.uid, workspaceManager]);

  useEffect(() => {
    if (isModalOpen) {
      void refreshInspectionState();
    }
  }, [isModalOpen, refreshInspectionState]);

  const handleSyncOutcome = useCallback(
    async (outcome: SyncOrchestrationOutcome) => {
      if (outcome.status === 'completed') {
        setLastReport(outcome);
        setSyncError(null);
        setConfirmationPrompt(null);
        setPendingConflictSession(null);
        setIsConflictModalOpen(false);
        setRemoteState({ status: 'found', file: outcome.remoteFile });
        await refreshInspectionState();
        if (outcome.appliedLocally) {
          onDataChanged?.();
        }
        return;
      }

      if (outcome.status === 'conflicts_pending') {
        setPendingConflictSession(outcome.session);
        setRemoteState({ status: 'found', file: outcome.session.remoteFileMeta });
        setSyncError(null);
        setConfirmationPrompt(null);
        setIsConflictModalOpen(true);
        await refreshInspectionState();
        return;
      }

      if (outcome.status === 'confirmation_required') {
        setRemoteState({ status: 'missing' });
        setConfirmationPrompt({
          kind: outcome.confirmationKind,
          message: outcome.message,
          localTotalRecords: outcome.localTotalRecords,
          localSha256: outcome.localSha256,
        });
        setSyncError(null);
        return;
      }

      if (outcome.status === 'blocked_duplicate_files') {
        setRemoteState({ status: 'duplicates', duplicates: outcome.duplicates });
        setSyncError({
          step: 'locating_remote',
          code: 'duplicate_files',
          message: outcome.message,
        });
        return;
      }

      if (outcome.status === 'blocked_uid_isolation') {
        setWorkspaceEval(outcome.evaluation);
        setSyncError({
          step: 'checking_uid_isolation',
          code: 'uid_isolation_required',
          message: outcome.message,
        });
        return;
      }

      // failed
      setSyncError({
        step: outcome.failedStep,
        code: outcome.errorCode,
        message: outcome.message,
      });
      await refreshInspectionState();
    },
    [onDataChanged, refreshInspectionState]
  );

  const handleTriggerSync = async (confirmOptions?: {
    confirmFirstUpload?: boolean;
    confirmRecreateMissingRemote?: boolean;
  }) => {
    if (isSyncing) return;
    setIsSyncing(true);
    setSyncError(null);
    setLastReport(null);
    setWorkspaceFeedback(null);

    try {
      const outcome = await runGoogleDriveSync({
        confirmFirstUpload: confirmOptions?.confirmFirstUpload,
        confirmRecreateMissingRemote: confirmOptions?.confirmRecreateMissingRemote,
        onProgress: (step, label) => {
          setSyncProgress({ step, label });
        },
      });
      await handleSyncOutcome(outcome);
    } finally {
      setIsSyncing(false);
      setSyncProgress(null);
    }
  };

  const handleConfirmConflicts = async (resolutions: Record<string, ConflictResolutionChoice>) => {
    if (!pendingConflictSession || isApplyingConflicts) return;
    setIsApplyingConflicts(true);
    setSyncError(null);

    try {
      const outcome = await finalizeSyncWithResolvedConflicts({
        session: pendingConflictSession,
        resolutions,
        onProgress: (step, label) => {
          setSyncProgress({ step, label });
        },
      });
      await handleSyncOutcome(outcome);
    } finally {
      setIsApplyingConflicts(false);
      setSyncProgress(null);
    }
  };

  const handleCancelConflicts = () => {
    // Preserva integralmente LOCAL, REMOTO e BASE; nenhum upload ou restauração ocorre
    setIsConflictModalOpen(false);
  };

  const handleApproveUidWorkspace = async (
    mode: 'adopt_current_local_data' | 'use_isolated_profile'
  ) => {
    if (!authUser?.uid || isSwitchingWorkspace) return;
    setIsSwitchingWorkspace(true);
    setSyncError(null);
    setWorkspaceFeedback(null);

    try {
      const nextEval = await workspaceManager.approveAndSwitchWorkspace({
        targetUid: authUser.uid,
        mode,
      });
      setWorkspaceEval(nextEval);
      setWorkspaceFeedback(
        mode === 'adopt_current_local_data'
          ? 'Dados locais vinculados com segurança a esta conta (backup de rollback gravado).'
          : 'Perfil isolado ativado para esta conta (dados anteriores preservados em cofre separado com rollback).'
      );
      await refreshInspectionState();
      onDataChanged?.();
    } catch (err: any) {
      setSyncError({
        step: 'checking_uid_isolation',
        code: 'workspace_migration_failed',
        message: err?.message || 'Não foi possível preparar o isolamento da conta.',
      });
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
      await refreshInspectionState();
      if (res.success) {
        onDataChanged?.();
      }
    } finally {
      setIsSwitchingWorkspace(false);
    }
  };

  const pendingConflictsCount = pendingConflictSession?.mergeResult.conflicts.length || 0;
  const authorizedGoogleEmail = uidSyncStatus?.lastGoogleEmail || authUser?.email || null;

  const baseStatusLabel = (() => {
    switch (baseState.status) {
      case 'loading':
        return 'Verificando IndexedDB...';
      case 'present':
        return `Presente · ${formatPtBrDate(baseState.record.syncedAt)}`;
      case 'corrupted':
        return 'Corrompida (modo conservador)';
      default:
        return 'Ausente (1ª sincronização)';
    }
  })();

  const remoteStatusLabel = (() => {
    switch (remoteState.status) {
      case 'found':
        return `${remoteState.file.name} · Atualizado ${formatPtBrDate(
          remoteState.file.modifiedTime
        )}`;
      case 'missing':
        return `${BACKUP_FILE_NAME} não encontrado no Drive`;
      case 'duplicates':
        return `${remoteState.duplicates.length} arquivos duplicados no Drive (bloqueado)`;
      default:
        return uidSyncStatus?.lastDriveFileId
          ? `${BACKUP_FILE_NAME} (verifique ao sincronizar)`
          : `${BACKUP_FILE_NAME} (não verificado nesta sessão)`;
    }
  })();

  return (
    <>
      <section
        aria-labelledby="drive-sync-section-title"
        className="bg-[#F6F8F7] border border-slate-200 rounded-xl p-4 space-y-3"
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
              {uidSyncStatus?.lastSyncAt ? formatPtBrDate(uidSyncStatus.lastSyncAt) : 'Ainda não realizada'}
            </div>
          </div>

          <div className="bg-white rounded-lg p-2.5 border border-slate-200">
            <div className="text-slate-500">BASE Local (IndexedDB)</div>
            <div
              className={`font-semibold truncate mt-0.5 ${
                baseState.status === 'corrupted' ? 'text-amber-800' : 'text-slate-900'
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
                remoteState.status === 'duplicates' ? 'text-rose-700' : 'text-slate-900'
              }`}
              title={remoteStatusLabel}
            >
              {remoteStatusLabel}
            </div>
          </div>

          <div className="bg-white rounded-lg p-2.5 border border-slate-200">
            <div className="text-slate-500">Conflitos / Resultado</div>
            <div className="font-mono tabular-nums font-semibold text-slate-900 truncate mt-0.5">
              {pendingConflictsCount > 0
                ? `${pendingConflictsCount} conflito(s) pendente(s)`
                : lastReport
                ? `Concluída (${lastReport.totalRecords} reg.)`
                : syncError
                ? `Interrompida (${syncError.step})`
                : uidSyncStatus?.lastSyncResult === 'success'
                ? 'Sincronizado'
                : 'Pronto (manual)'}
            </div>
          </div>
        </div>

        {/* Progresso em execução */}
        {syncProgress && (
          <div className="bg-[#E6F4EC]/70 border border-[#008542]/30 rounded-lg p-3 flex items-center gap-2.5 text-xs text-[#071F14] font-medium">
            <Loader2 className="w-4 h-4 animate-spin text-[#008542] shrink-0" aria-hidden="true" />
            <span>{syncProgress.label}</span>
          </div>
        )}

        {/* Isolamento por Firebase UID / Aprovação explícita de migração */}
        {isAuthenticated &&
          authUser &&
          workspaceEval &&
          (workspaceEval.status === 'needs_initial_migration_approval' ||
            workspaceEval.status === 'needs_account_switch_confirmation') && (
            <div
              role="region"
              aria-label="Aprovação de isolamento por conta Firebase"
              className="bg-amber-50 border border-amber-300 rounded-lg p-3.5 space-y-2.5 text-xs text-amber-950"
            >
              <div className="flex items-start gap-2 font-bold">
                <UserCheck className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {workspaceEval.status === 'needs_initial_migration_approval'
                    ? 'Aprovação necessária: vincular dados locais existentes a esta conta?'
                    : 'Troca de conta Firebase detectada: confirmar isolamento de perfil'}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-amber-900">
                {workspaceEval.status === 'needs_initial_migration_approval'
                  ? `Este navegador possui ${workspaceEval.localStudyKeyCount} grupo(s) de dados locais ainda não vinculados a uma conta. Para evitar mistura de dados, nenhuma migração é feita sem sua aprovação (um backup completo com rollback será criado antes).`
                  : `Os dados locais atuais pertencem a outra conta (${workspaceEval.activeOwnerUid?.slice(
                      0,
                      10
                    )}...). Ao confirmar a troca, o progresso da conta anterior será salvo em cofre isolado com rollback antes de abrir o perfil de ${
                      authUser.email || authUser.uid
                    }.`}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {workspaceEval.status === 'needs_initial_migration_approval' && (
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
                    workspaceEval.status === 'needs_account_switch_confirmation'
                      ? 'primary'
                      : 'outline'
                  }
                  size="sm"
                  isLoading={isSwitchingWorkspace}
                  onClick={() => void handleApproveUidWorkspace('use_isolated_profile')}
                >
                  {workspaceEval.targetHasSavedVault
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

        {/* Confirmação explícita 5A (primeiro arquivo) ou 5D (remoto desapareceu) */}
        {confirmationPrompt && (
          <div
            role="region"
            aria-label="Confirmação necessária para gravar no Google Drive"
            className="bg-amber-50 border border-amber-300 rounded-lg p-3.5 space-y-2.5 text-xs text-amber-950"
          >
            <div className="font-bold flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0" aria-hidden="true" />
              <span>
                {confirmationPrompt.kind === 'create_first_remote'
                  ? 'Confirmar criação do primeiro arquivo no Google Drive'
                  : 'Arquivo remoto ausente: confirmar reenvio para o Google Drive'}
              </span>
            </div>
            <p className="text-[11px] leading-relaxed text-amber-900">{confirmationPrompt.message}</p>
            <div className="text-[11px] font-mono tabular-nums text-slate-700 bg-white rounded-md p-2 border border-amber-200">
              Arquivo: {BACKUP_FILE_NAME} · Registros locais: {confirmationPrompt.localTotalRecords} · SHA-256:{' '}
              {confirmationPrompt.localSha256 ? confirmationPrompt.localSha256.slice(0, 16) + '...' : '—'}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={isSyncing}
                onClick={() => setConfirmationPrompt(null)}
              >
                Cancelar
              </Button>
              <Button
                id="btn-confirm-drive-initial-upload"
                variant="primary"
                size="sm"
                isLoading={isSyncing}
                onClick={() =>
                  void handleTriggerSync(
                    confirmationPrompt.kind === 'create_first_remote'
                      ? { confirmFirstUpload: true }
                      : { confirmRecreateMissingRemote: true }
                  )
                }
              >
                Confirmar e Enviar ao Google Drive
              </Button>
            </div>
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

        {/* Duplicatas no Drive */}
        {remoteState.status === 'duplicates' && (
          <div className="bg-rose-50 border border-rose-200 rounded-lg p-3 space-y-1.5 text-xs text-rose-900">
            <div className="font-bold">
              Arquivos duplicados detectados no Google Drive ({remoteState.duplicates.length})
            </div>
            <ul className="list-disc pl-4 text-[11px] font-mono space-y-0.5">
              {remoteState.duplicates.map((f) => (
                <li key={f.id}>
                  ID: {f.id} · Modificado: {formatPtBrDate(f.modifiedTime)}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Mensagem clara de erro e recuperação */}
        {syncError && (
          <div
            role="alert"
            className="bg-rose-50 border border-rose-200 rounded-lg p-3 text-xs text-rose-900 flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1 leading-relaxed">
              <div className="font-bold">
                Falha na etapa &ldquo;{syncError.step}&rdquo; ({syncError.code})
              </div>
              <div>{syncError.message}</div>
              <div className="text-[11px] text-rose-800">
                BASE anterior, backup remoto e dados locais preservados sem perda. Você pode tentar novamente após corrigir.
              </div>
            </div>
          </div>
        )}

        {/* Relatório final de sucesso */}
        {lastReport && (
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
                disabled={isSyncing || isApplyingConflicts || !hasDriveAuthorization || !isOnline}
                onClick={() => void handleTriggerSync()}
                leftIcon={!isSyncing ? <RefreshCw className="w-3.5 h-3.5" /> : undefined}
              >
                {isSyncing ? 'Sincronizando...' : 'Sincronizar agora'}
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
              <div className="truncate">Firebase UID: {authUser?.uid || '—'}</div>
              <div className="truncate">Dono do workspace local: {workspaceEval?.activeOwnerUid || 'não vinculado'}</div>
              <div className="truncate">deviceId: {deviceId || '—'}</div>
              <div className="truncate">
                BASE SHA-256:{' '}
                {baseState.status === 'present'
                  ? baseState.record.payloadSha256.slice(0, 20) + '...'
                  : baseState.status}
              </div>
              <div className="truncate">
                Drive File ID:{' '}
                {remoteState.status === 'found'
                  ? remoteState.file.id
                  : baseState.status === 'present'
                  ? baseState.record.driveFileId || '—'
                  : '—'}
              </div>
              <div className="truncate">
                Revisão / Versão Drive:{' '}
                {remoteState.status === 'found'
                  ? `${remoteState.file.headRevisionId || '—'} (v${remoteState.file.version || '—'})`
                  : baseState.status === 'present'
                  ? `${baseState.record.driveRevisionId || '—'} (v${baseState.record.driveVersion || '—'})`
                  : '—'}
              </div>
            </div>
            <p className="text-slate-600 leading-relaxed pt-1 border-t border-slate-100">
              Controle de concorrência: leitura de revisão antes da gravação e conferência SHA-256 após gravação. A API Google Drive v3 não garante bloqueio atômico condicional ETag/If-Match no servidor; divergências detectadas interrompem a operação sem sobrescrever.
            </p>
            {baseState.status === 'corrupted' && (
              <div className="text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
                Registro BASE corrompido mantido no IndexedDB para inspeção: {baseState.message}
              </div>
            )}
            {workspaceEval?.canRollbackLastSwitch && (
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
        onCancel={handleCancelConflicts}
      />
    </>
  );
};
