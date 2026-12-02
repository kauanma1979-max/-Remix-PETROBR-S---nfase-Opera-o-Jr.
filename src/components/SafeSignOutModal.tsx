import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitMerge,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useSyncAutomation } from '../contexts/SyncAutomationContext';
import { BACKUP_FILE_NAME } from '../utils/backupRegistry';
import type { ConflictResolutionChoice } from '../utils/syncConflictResolution';
import { SyncConflictModal } from './SyncConflictModal';
import { Button } from './ui/Button';
import { Modal } from './ui/Modal';

const SAFE_SIGNOUT_STAGE_ORDER = [
  { id: 'checking_changes', label: 'Verificando alterações' },
  { id: 'preparing_sync', label: 'Preparando sincronização' },
  { id: 'syncing_drive', label: 'Sincronizando com Google Drive' },
  { id: 'verifying_integrity', label: 'Verificando integridade' },
  { id: 'finalizing_session', label: 'Finalizando sessão' },
] as const;

function getStageStatus(
  stageId: (typeof SAFE_SIGNOUT_STAGE_ORDER)[number]['id'],
  currentStep: string
): 'done' | 'active' | 'pending' {
  const order = SAFE_SIGNOUT_STAGE_ORDER.map((s) => s.id);
  const currentIdx = order.indexOf(currentStep as any);
  const stageIdx = order.indexOf(stageId);

  if (currentStep === 'completed') return 'done';
  if (currentIdx === -1) return 'pending';
  if (stageIdx < currentIdx) return 'done';
  if (stageIdx === currentIdx) return 'active';
  return 'pending';
}

export const SafeSignOutModal: React.FC = () => {
  const { user, reconnectGoogleDrive, isAuthActionPending } = useAuth();
  const {
    snapshot,
    confirmAndRunSafeSignOut,
    resolveConflictsAndFinishSafeSignOut,
    cancelSafeSignOut,
    closeCompletedSafeSignOutModal,
  } = useSyncAutomation();

  const { safeSignOut, pendingConflictSession, pendingConfirmation } = snapshot;
  const [isConflictModalOpen, setIsConflictModalOpen] = useState<boolean>(false);
  const [isApplyingConflicts, setIsApplyingConflicts] = useState<boolean>(false);

  useEffect(() => {
    if (safeSignOut.isOpen && safeSignOut.step === 'awaiting_conflicts' && pendingConflictSession) {
      setIsConflictModalOpen(true);
    } else if (!safeSignOut.isOpen) {
      setIsConflictModalOpen(false);
    }
  }, [safeSignOut.isOpen, safeSignOut.step, pendingConflictSession]);

  const isRunning =
    safeSignOut.step === 'checking_changes' ||
    safeSignOut.step === 'preparing_sync' ||
    safeSignOut.step === 'syncing_drive' ||
    safeSignOut.step === 'verifying_integrity' ||
    safeSignOut.step === 'finalizing_session';

  const handleClose = () => {
    if (safeSignOut.step === 'completed') {
      closeCompletedSafeSignOutModal();
      return;
    }
    cancelSafeSignOut();
  };

  const handleResolveConflicts = async (
    resolutions: Record<string, ConflictResolutionChoice>
  ) => {
    if (isApplyingConflicts) return;
    setIsApplyingConflicts(true);
    try {
      const result = await resolveConflictsAndFinishSafeSignOut(resolutions);
      if (result === 'completed' || result === 'failed' || result === 'cancelled') {
        setIsConflictModalOpen(false);
      }
    } finally {
      setIsApplyingConflicts(false);
    }
  };

  return (
    <>
      <Modal
        isOpen={safeSignOut.isOpen}
        onClose={isRunning ? () => {} : handleClose}
        closeOnBackdrop={!isRunning && safeSignOut.step !== 'completed'}
        maxWidth="lg"
        title={
          safeSignOut.step === 'completed'
            ? 'Sincronização concluída!'
            : 'Deseja encerrar sua sessão?'
        }
        subtitle={
          safeSignOut.step === 'completed'
            ? 'Sessão encerrada após verificação no Google Drive'
            : user?.email || 'Proteção de alterações pendentes antes do logout'
        }
        icon={
          safeSignOut.step === 'completed' ? (
            <ShieldCheck className="w-5 h-5" />
          ) : (
            <LogOut className="w-5 h-5" />
          )
        }
        footer={
          <div className="flex flex-wrap items-center justify-end gap-2 w-full">
            {safeSignOut.step === 'confirming' && (
              <>
                <Button
                  id="btn-cancel-safe-signout"
                  variant="outline"
                  size="sm"
                  onClick={cancelSafeSignOut}
                >
                  Cancelar
                </Button>
                <Button
                  id="btn-confirm-safe-signout"
                  variant="primary"
                  size="sm"
                  onClick={() => void confirmAndRunSafeSignOut()}
                  leftIcon={<LogOut className="w-3.5 h-3.5" />}
                >
                  Sincronizar e Encerrar Sessão
                </Button>
              </>
            )}

            {safeSignOut.step === 'awaiting_confirmation' && pendingConfirmation && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={cancelSafeSignOut}
                >
                  Cancelar encerramento
                </Button>
                <Button
                  id="btn-signout-confirm-drive-create"
                  variant="primary"
                  size="sm"
                  onClick={() =>
                    void confirmAndRunSafeSignOut(
                      pendingConfirmation.kind === 'rename_legacy_remote'
                        ? { confirmRenameLegacyRemote: true }
                        : pendingConfirmation.kind === 'create_first_remote'
                        ? { confirmFirstUpload: true }
                        : { confirmRecreateMissingRemote: true }
                    )
                  }
                >
                  {pendingConfirmation.kind === 'rename_legacy_remote'
                    ? 'Confirmar Renomeação e Encerrar Sessão'
                    : 'Confirmar Envio e Encerrar Sessão'}
                </Button>
              </>
            )}

            {safeSignOut.step === 'awaiting_conflicts' && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={cancelSafeSignOut}
                >
                  Cancelar encerramento
                </Button>
                {pendingConflictSession && (
                  <Button
                    id="btn-signout-open-conflicts"
                    variant="primary"
                    size="sm"
                    onClick={() => setIsConflictModalOpen(true)}
                    leftIcon={<GitMerge className="w-3.5 h-3.5" />}
                  >
                    Resolver conflitos ({pendingConflictSession.mergeResult.conflicts.length})
                  </Button>
                )}
              </>
            )}

            {safeSignOut.step === 'failed' && (
              <>
                <Button
                  id="btn-signout-failed-cancel"
                  variant="outline"
                  size="sm"
                  onClick={cancelSafeSignOut}
                >
                  Cancelar
                </Button>
                {safeSignOut.canReconnectDrive && (
                  <Button
                    id="btn-signout-reconnect-drive"
                    variant="secondary"
                    size="sm"
                    isLoading={isAuthActionPending}
                    onClick={() => void reconnectGoogleDrive()}
                    leftIcon={!isAuthActionPending ? <RefreshCw className="w-3.5 h-3.5" /> : undefined}
                  >
                    Reconectar conta Google
                  </Button>
                )}
                {safeSignOut.canRetry && (
                  <Button
                    id="btn-signout-retry"
                    variant="primary"
                    size="sm"
                    onClick={() => void confirmAndRunSafeSignOut()}
                    leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                  >
                    Tentar novamente
                  </Button>
                )}
              </>
            )}

            {isRunning && (
              <Button
                variant="outline"
                size="sm"
                onClick={cancelSafeSignOut}
              >
                Cancelar
              </Button>
            )}

            {safeSignOut.step === 'completed' && (
              <Button
                id="btn-signout-done-close"
                variant="primary"
                size="sm"
                onClick={closeCompletedSafeSignOutModal}
              >
                Concluir
              </Button>
            )}
          </div>
        }
      >
        <div className="p-5 sm:p-6 space-y-4 text-xs">
          {safeSignOut.step === 'confirming' && (
            <div className="space-y-3">
              <p className="text-sm text-slate-800 leading-relaxed font-medium">
                Antes de sair, vamos verificar se seus estudos estão sincronizados com o Google Drive.
              </p>
              <div className="bg-[#F6F8F7] border border-slate-200 rounded-xl p-3.5 space-y-1.5 text-slate-700">
                <div className="font-semibold text-slate-900">
                  Estado atual detectado:{' '}
                  {snapshot.hasPendingChanges
                    ? 'Existem alterações locais aguardando sincronização'
                    : 'Sem alterações pendentes em relação à última BASE'}
                </div>
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  Seus dados salvos localmente neste navegador e a BASE no IndexedDB permanecem preservados em segurança após o encerramento da sessão.
                </p>
              </div>
            </div>
          )}

          {(isRunning || safeSignOut.step === 'awaiting_conflicts' || safeSignOut.step === 'awaiting_confirmation') && (
            <div className="space-y-2.5">
              {SAFE_SIGNOUT_STAGE_ORDER.map((stage) => {
                const status = getStageStatus(stage.id, safeSignOut.step);
                return (
                  <div
                    key={stage.id}
                    className={`flex items-center gap-2.5 rounded-lg px-3 py-2 border ${
                      status === 'active'
                        ? 'bg-[#E6F4EC]/70 border-[#008542]/40 text-[#071F14] font-semibold'
                        : status === 'done'
                        ? 'bg-emerald-50/60 border-emerald-200 text-emerald-900'
                        : 'bg-slate-50 border-slate-200 text-slate-500'
                    }`}
                  >
                    {status === 'active' ? (
                      <Loader2 className="w-4 h-4 animate-spin text-[#008542] shrink-0" aria-hidden="true" />
                    ) : status === 'done' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
                    ) : (
                      <span className="w-4 h-4 rounded-full border border-slate-300 shrink-0" aria-hidden="true" />
                    )}
                    <span>{stage.label}</span>
                  </div>
                );
              })}
            </div>
          )}

          {safeSignOut.step === 'awaiting_confirmation' && pendingConfirmation && (
            <div className="bg-amber-50 border border-amber-300 rounded-xl p-3.5 space-y-2 text-amber-950">
              <div className="font-bold flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0" aria-hidden="true" />
                <span>
                  {pendingConfirmation.kind === 'rename_legacy_remote'
                    ? `Confirmar renomeação segura para ${BACKUP_FILE_NAME}`
                    : 'Confirmação necessária antes de gravar no Google Drive'}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed">{pendingConfirmation.message}</p>
              <div className="text-[11px] font-mono tabular-nums bg-white rounded-md p-2 border border-amber-200 space-y-0.5">
                <div>
                  {pendingConfirmation.targetFileName || BACKUP_FILE_NAME} ·{' '}
                  {pendingConfirmation.localTotalRecords} registros · SHA-256:{' '}
                  {pendingConfirmation.localSha256
                    ? `${pendingConfirmation.localSha256.slice(0, 16)}...`
                    : '—'}
                </div>
                {pendingConfirmation.legacyFile && (
                  <div>
                    Origem: {pendingConfirmation.legacyFile.name} · File ID:{' '}
                    {pendingConfirmation.legacyFile.id}
                  </div>
                )}
              </div>
            </div>
          )}

          {safeSignOut.step === 'awaiting_conflicts' && pendingConflictSession && (
            <div className="bg-amber-50 border border-amber-300 rounded-xl p-3.5 space-y-1.5 text-amber-950">
              <div className="font-bold flex items-center gap-2">
                <GitMerge className="w-4 h-4 text-amber-700 shrink-0" aria-hidden="true" />
                <span>
                  {pendingConflictSession.mergeResult.conflicts.length} conflito(s) precisam de decisão antes de sair
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-amber-900">
                A sessão continua ativa e nenhuma versão foi descartada. Resolva os conflitos ou cancele o encerramento para manter seus dados intactos.
              </p>
            </div>
          )}

          {safeSignOut.step === 'failed' && (
            <div
              role="alert"
              className="bg-rose-50 border border-rose-200 rounded-xl p-3.5 space-y-1.5 text-rose-900"
            >
              <div className="font-bold flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" aria-hidden="true" />
                <span>Não foi possível concluir a sincronização antes de sair</span>
              </div>
              <p className="leading-relaxed">{safeSignOut.errorMessage}</p>
              <p className="text-[11px] text-rose-800">
                Por segurança, sua sessão Firebase permanece conectada e seus dados locais e BASE foram preservados.
              </p>
            </div>
          )}

          {safeSignOut.step === 'completed' && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 space-y-2 text-emerald-950">
              <div className="flex items-center gap-2 font-bold text-sm">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" aria-hidden="true" />
                <span>Sincronização concluída!</span>
              </div>
              <p className="text-xs leading-relaxed text-emerald-900">
                Seus dados foram gravados e verificados no Google Drive. Sua sessão foi encerrada com segurança.
              </p>
            </div>
          )}
        </div>
      </Modal>

      <SyncConflictModal
        isOpen={isConflictModalOpen && Boolean(pendingConflictSession)}
        conflicts={pendingConflictSession?.mergeResult.conflicts || []}
        hasBase={Boolean(pendingConflictSession?.hasBase)}
        isApplying={isApplyingConflicts}
        onConfirmResolutions={(resolutions) => {
          void handleResolveConflicts(resolutions);
        }}
        onCancel={() => {
          setIsConflictModalOpen(false);
        }}
      />
    </>
  );
};
