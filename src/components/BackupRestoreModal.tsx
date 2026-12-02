import React, { useState, useRef, useEffect } from 'react';
import {
  Download,
  Upload,
  CheckCircle2,
  AlertTriangle,
  Database,
  Calendar,
  BookOpen,
  HelpCircle,
  Link as LinkIcon,
  Sparkles,
  ShieldCheck,
  Loader2,
  RotateCcw,
  FileCheck2,
  X,
  LogOut,
  RefreshCw,
  User as UserIcon,
} from 'lucide-react';
import {
  BACKUP_FILE_NAME,
  BACKUP_MODULES_REGISTRY,
  downloadValidatedBackupFile,
  getBackupStats,
  BackupStats,
  getBackupJsonString,
  inspectBackupFromFile,
  applyInspectedBackupRestore,
  hasPreRestoreSafetySnapshot,
  restorePreRestoreRollbackSnapshot,
  type BackupExportStage,
  type BackupInspectionResult,
  type BackupIntegrityReport,
} from '../utils/backupStorage';
import { useAuth } from '../contexts/AuthContext';
import { useSyncAutomation } from '../contexts/SyncAutomationContext';
import { Modal } from './ui/Modal';
import { Button } from './ui/Button';
import { ConfirmDialog } from './ui/ConfirmDialog';
import { GoogleDriveSyncPanel } from './GoogleDriveSyncPanel';

interface BackupRestoreModalProps {
  isOpen: boolean;
  onClose: () => void;
  onDataRestored?: () => void;
}

interface PendingRestorePreview {
  fileName: string;
  inspection: BackupInspectionResult;
}

const EXPORT_STAGE_LABELS: Record<BackupExportStage, string> = {
  preparing: 'Preparando módulos e rascunhos...',
  collecting: 'Coletando dados de todos os armazenamentos...',
  verifying_modules: 'Calculando hash SHA-256 e verificando cobertura...',
  validating_integrity: 'Validando integridade estrutural...',
  generating_file: 'Gerando arquivo JSON único...',
  completed: 'Backup completo validado e gerado',
  error: 'Falha ao validar ou gerar backup.',
};

export const BackupRestoreModal: React.FC<BackupRestoreModalProps> = ({
  isOpen,
  onClose,
  onDataRestored,
}) => {
  const [stats, setStats] = useState<BackupStats>(getBackupStats());
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportStage, setExportStage] = useState<BackupExportStage | null>(null);
  const [lastIntegrityReport, setLastIntegrityReport] = useState<BackupIntegrityReport | null>(null);
  const [lastExportDate, setLastExportDate] = useState<string | null>(null);

  const [isInspecting, setIsInspecting] = useState<boolean>(false);
  const [isRestoring, setIsRestoring] = useState<boolean>(false);
  const [pendingRestore, setPendingRestore] = useState<PendingRestorePreview | null>(null);
  const [hasUndoSnapshot, setHasUndoSnapshot] = useState<boolean>(() =>
    hasPreRestoreSafetySnapshot()
  );
  const [isUndoConfirmOpen, setIsUndoConfirmOpen] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [backupSizeBytes, setBackupSizeBytes] = useState<number>(0);
  const [avatarLoadError, setAvatarLoadError] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const {
    user: authUser,
    isLoading: isAuthLoading,
    isAuthenticated,
    hasDriveAuthorization,
    needsDriveReconnect,
    isFirebaseAvailable,
    isAuthActionPending,
    authError,
    clearAuthError,
    signInWithGoogle,
    reconnectGoogleDrive,
  } = useAuth();
  const { openSafeSignOutDialog } = useSyncAutomation();

  const refreshLocalViews = () => {
    setStats(getBackupStats());
    setHasUndoSnapshot(hasPreRestoreSafetySnapshot());
    try {
      setBackupSizeBytes(getBackupJsonString().length);
    } catch {
      setBackupSizeBytes(0);
    }
  };

  useEffect(() => {
    setAvatarLoadError(false);
  }, [authUser?.photoURL]);

  useEffect(() => {
    if (isOpen) {
      setFeedback(null);
      setExportStage(null);
      setPendingRestore(null);
      setIsUndoConfirmOpen(false);
      clearAuthError();
      refreshLocalViews();
    }
  }, [isOpen, clearAuthError]);

  const handleExport = async () => {
    if (isExporting) return;
    setIsExporting(true);
    setFeedback(null);
    setExportStage('preparing');
    try {
      const bundle = await downloadValidatedBackupFile((stage) => {
        setExportStage(stage);
      });
      setLastIntegrityReport(bundle.report);
      setLastExportDate(bundle.payload.exportDateFormatted || new Date().toLocaleString('pt-BR'));
      setFeedback({
        type: 'success',
        message: `Arquivo "${BACKUP_FILE_NAME}" validado (SHA-256) e baixado com ${bundle.report.totalModulesExported}/${bundle.report.totalModulesIdentified} módulos e ${bundle.report.totalRecords} registros.`,
      });
      refreshLocalViews();
      setBackupSizeBytes(bundle.jsonString.length);
    } catch (e: any) {
      setExportStage('error');
      setFeedback({
        type: 'error',
        message: `Falha ao gerar backup: ${e?.message || 'Erro desconhecido'}`,
      });
    } finally {
      setIsExporting(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || isInspecting || isRestoring) return;

    setIsInspecting(true);
    setFeedback(null);
    setPendingRestore(null);

    try {
      const inspection = await inspectBackupFromFile(file);
      if (!inspection.canRestore) {
        setFeedback({
          type: 'error',
          message:
            inspection.errors[0] ||
            'O arquivo selecionado apresentou falhas na verificação e não pode ser restaurado.',
        });
        return;
      }

      setPendingRestore({
        fileName: file.name,
        inspection,
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        message: `Falha ao inspecionar arquivo: ${err?.message || 'Erro de leitura'}`,
      });
    } finally {
      setIsInspecting(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleConfirmRestore = async () => {
    if (!pendingRestore || isRestoring) return;

    setIsRestoring(true);
    setFeedback(null);

    try {
      const result = await applyInspectedBackupRestore(pendingRestore.inspection, {
        preserveCurrentStateInStorage: true,
      });

      if (result.success) {
        setPendingRestore(null);
        setFeedback({
          type: 'success',
          message: `${result.message} Uma cópia de segurança do estado anterior foi salva localmente caso precise desfazer.`,
        });
        refreshLocalViews();
        if (onDataRestored) onDataRestored();
      } else {
        setFeedback({
          type: 'error',
          message: result.message,
        });
      }
    } catch (err: any) {
      setFeedback({
        type: 'error',
        message: `Falha ao restaurar arquivo: ${err?.message || 'Erro de gravação'}`,
      });
    } finally {
      setIsRestoring(false);
    }
  };

  const handleUndoLastRestore = () => {
    const result = restorePreRestoreRollbackSnapshot();
    if (result.success) {
      setPendingRestore(null);
      setFeedback({
        type: 'success',
        message: 'Estado anterior restaurado com sucesso a partir da cópia de segurança local.',
      });
      refreshLocalViews();
      if (onDataRestored) onDataRestored();
    } else {
      setFeedback({
        type: 'error',
        message: result.message,
      });
    }
    setIsUndoConfirmOpen(false);
  };

  const jsonSizeKB = (backupSizeBytes / 1024).toFixed(1);

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        maxWidth="2xl"
        title="Backup e Restauração"
        subtitle="Exporte ou restaure seu progresso manualmente via arquivo .JSON"
        icon={<Database className="w-5 h-5" />}
        footer={
          <div className="flex flex-wrap items-center justify-between gap-2 w-full">
            <div>
              {hasUndoSnapshot && (
                <Button
                  id="btn-undo-last-restore"
                  variant="outline"
                  size="sm"
                  leftIcon={<RotateCcw className="w-3.5 h-3.5 text-amber-700" />}
                  onClick={() => setIsUndoConfirmOpen(true)}
                >
                  Desfazer Última Restauração
                </Button>
              )}
            </div>
            <Button variant="outline" size="sm" onClick={onClose}>
              Fechar
            </Button>
          </div>
        }
      >
        <div className="p-5 sm:p-6 space-y-5">
          {/* Current Stats Overview */}
          <div className="bg-[#F6F8F7] border border-slate-200 rounded-xl p-4 space-y-3">
            <div className="text-xs font-semibold text-slate-700 flex flex-wrap items-center justify-between gap-2">
              <span>Status dos Dados Armazenados ({stats.totalModules}/{BACKUP_MODULES_REGISTRY.length} módulos)</span>
              <span className="text-xs font-semibold text-[#006837] font-mono tabular-nums">
                {stats.totalRecordsAllModules} registros · {stats.totalKeys} chaves · {jsonSizeKB} KB
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
              <div className="bg-white p-2.5 rounded-lg border border-slate-200 text-center">
                <div className="text-[11px] text-slate-600 flex items-center justify-center gap-1">
                  <Calendar className="w-3.5 h-3.5 text-[#008542]" aria-hidden="true" />
                  <span>Anotações Dias</span>
                </div>
                <div className="text-sm font-bold text-slate-900 mt-0.5 font-mono tabular-nums">
                  {stats.scheduleNotesCount}
                </div>
              </div>
              <div className="bg-white p-2.5 rounded-lg border border-slate-200 text-center">
                <div className="text-[11px] text-slate-600 flex items-center justify-center gap-1">
                  <BookOpen className="w-3.5 h-3.5 text-orange-600" aria-hidden="true" />
                  <span>Tópicos Edital</span>
                </div>
                <div className="text-sm font-bold text-slate-900 mt-0.5 font-mono tabular-nums">
                  {stats.verticalTopicsCount}
                </div>
              </div>
              <div className="bg-white p-2.5 rounded-lg border border-slate-200 text-center">
                <div className="text-[11px] text-slate-600 flex items-center justify-center gap-1">
                  <HelpCircle className="w-3.5 h-3.5 text-amber-700" aria-hidden="true" />
                  <span>Caderno Erros</span>
                </div>
                <div className="text-sm font-bold text-slate-900 mt-0.5 font-mono tabular-nums">
                  {stats.errorNotebookCount}
                </div>
              </div>
              <div className="bg-white p-2.5 rounded-lg border border-slate-200 text-center">
                <div className="text-[11px] text-slate-600 flex items-center justify-center gap-1">
                  <LinkIcon className="w-3.5 h-3.5 text-[#006837]" aria-hidden="true" />
                  <span>Links & Materiais</span>
                </div>
                <div className="text-sm font-bold text-slate-900 mt-0.5 font-mono tabular-nums">
                  {stats.materialLinksCount}
                </div>
              </div>
              <div className="bg-white p-2.5 rounded-lg border border-slate-200 text-center col-span-2 sm:col-span-1">
                <div className="text-[11px] text-slate-600 flex items-center justify-center gap-1">
                  <Sparkles className="w-3.5 h-3.5 text-sky-700" aria-hidden="true" />
                  <span>Registros Foco</span>
                </div>
                <div className="text-sm font-bold text-slate-900 mt-0.5 font-mono tabular-nums">
                  {stats.focusLogsCount}
                </div>
              </div>
            </div>
          </div>

          {/* Feedback */}
          {feedback && (
            <div
              role="alert"
              className={`p-3.5 rounded-xl text-xs flex items-start gap-2.5 border ${
                feedback.type === 'success'
                  ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                  : 'bg-rose-50 text-rose-900 border-rose-200'
              }`}
            >
              {feedback.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" aria-hidden="true" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" aria-hidden="true" />
              )}
              <div className="leading-relaxed font-medium">{feedback.message}</div>
            </div>
          )}

          {/* Export Progress & Integrity Report */}
          {exportStage && exportStage !== 'completed' && exportStage !== 'error' && (
            <div className="bg-[#E6F4EC]/60 border border-[#008542]/25 rounded-xl p-3 flex items-center gap-2.5 text-xs text-[#071F14] font-medium">
              <Loader2 className="w-4 h-4 animate-spin text-[#008542] shrink-0" aria-hidden="true" />
              <span>{EXPORT_STAGE_LABELS[exportStage]}</span>
            </div>
          )}

          {/* Pre-Restore Inspection Preview */}
          {pendingRestore && (
            <div
              id="restore-preview-panel"
              className="bg-amber-50/70 border border-amber-300 rounded-xl p-4 space-y-3 text-xs"
            >
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-amber-200/80 pb-2.5">
                <div className="flex items-center gap-2 font-bold text-[#071F14]">
                  <FileCheck2 className="w-4 h-4 text-amber-700 shrink-0" aria-hidden="true" />
                  <div>
                    <div>Pré-visualização antes de restaurar</div>
                    <div className="text-[11px] font-mono font-normal text-slate-600">
                      {pendingRestore.fileName}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setPendingRestore(null)}
                  aria-label="Cancelar pré-visualização"
                  className="p-1 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-amber-100 transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                <div className="bg-white rounded-lg p-2 border border-amber-200/80">
                  <div className="text-slate-500">Versão detectada</div>
                  <div className="font-mono font-semibold text-slate-900 tabular-nums">
                    v{pendingRestore.inspection.detectedVersion}
                    {pendingRestore.inspection.migratedFromLegacy ? ' (migrado)' : ''}
                  </div>
                </div>
                <div className="bg-white rounded-lg p-2 border border-amber-200/80">
                  <div className="text-slate-500">Gerado em</div>
                  <div className="font-mono font-semibold text-slate-900 truncate tabular-nums">
                    {pendingRestore.inspection.createdAtFormatted}
                  </div>
                </div>
                <div className="bg-white rounded-lg p-2 border border-amber-200/80">
                  <div className="text-slate-500">Conteúdo</div>
                  <div className="font-mono font-semibold text-slate-900 tabular-nums">
                    {pendingRestore.inspection.totalRecords} registros · {pendingRestore.inspection.totalKeys} chaves
                  </div>
                </div>
                <div className="bg-white rounded-lg p-2 border border-amber-200/80">
                  <div className="text-slate-500">Integridade</div>
                  <div
                    className={`font-mono font-semibold ${
                      pendingRestore.inspection.checksumStatus === 'verified'
                        ? 'text-[#006837]'
                        : 'text-amber-800'
                    }`}
                  >
                    {pendingRestore.inspection.checksumStatus === 'verified'
                      ? 'SHA-256 verificado'
                      : 'Sem checksum (legado)'}
                  </div>
                </div>
              </div>

              {pendingRestore.inspection.modulesSummary.length > 0 && (
                <div className="bg-white rounded-lg p-3 border border-amber-200/80 space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-700">
                    Módulos com registros neste arquivo:
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {pendingRestore.inspection.modulesSummary.map((mod) => (
                      <span
                        key={mod.id}
                        className="px-2 py-1 rounded-md bg-[#F6F8F7] border border-slate-200 text-[11px] font-mono tabular-nums text-slate-800"
                      >
                        {mod.moduleName}: <strong>{mod.count}</strong>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {pendingRestore.inspection.warnings.length > 0 && (
                <div className="bg-white/90 rounded-lg p-2.5 border border-amber-200 text-[11px] text-amber-900 space-y-1">
                  {pendingRestore.inspection.warnings.map((warning, idx) => (
                    <div key={idx}>• {warning}</div>
                  ))}
                </div>
              )}

              <p className="text-[11px] text-slate-700 leading-relaxed">
                A restauração substituirá os dados atuais pelos registros deste arquivo. Uma cópia de segurança do estado atual será gravada automaticamente neste navegador antes da aplicação.
              </p>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <Button
                  id="btn-cancel-restore-backup"
                  variant="outline"
                  size="sm"
                  disabled={isRestoring}
                  onClick={() => setPendingRestore(null)}
                >
                  Cancelar
                </Button>
                <Button
                  id="btn-confirm-restore-backup"
                  variant="primary"
                  size="sm"
                  isLoading={isRestoring}
                  onClick={handleConfirmRestore}
                  leftIcon={!isRestoring ? <CheckCircle2 className="w-3.5 h-3.5" /> : undefined}
                >
                  {isRestoring ? 'Restaurando...' : 'Confirmar e Restaurar'}
                </Button>
              </div>
            </div>
          )}

          {lastIntegrityReport && (
            <div className="bg-white border border-emerald-200 rounded-xl p-4 space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2">
                <div className="flex items-center gap-2 font-bold text-[#071F14]">
                  <ShieldCheck className="w-4 h-4 text-[#008542]" aria-hidden="true" />
                  <span>Relatório de Integridade do Backup</span>
                </div>
                <span
                  className={`px-2 py-0.5 rounded-md text-[11px] font-bold font-mono ${
                    lastIntegrityReport.complete
                      ? 'bg-emerald-100 text-emerald-900 border border-emerald-300'
                      : 'bg-rose-100 text-rose-900 border border-rose-300'
                  }`}
                >
                  {lastIntegrityReport.complete ? 'COMPLETO' : 'INCOMPLETO'}
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                <div className="bg-[#F6F8F7] rounded-lg p-2 border border-slate-200">
                  <div className="text-slate-500">Data/Hora</div>
                  <div className="font-mono font-semibold text-slate-900 truncate tabular-nums">
                    {lastExportDate || '-'}
                  </div>
                </div>
                <div className="bg-[#F6F8F7] rounded-lg p-2 border border-slate-200">
                  <div className="text-slate-500">Módulos / Chaves</div>
                  <div className="font-mono font-semibold text-slate-900 tabular-nums">
                    {lastIntegrityReport.totalModulesExported}/{lastIntegrityReport.totalModulesIdentified} ·{' '}
                    {lastIntegrityReport.totalKeysExported} chaves
                  </div>
                </div>
                <div className="bg-[#F6F8F7] rounded-lg p-2 border border-slate-200">
                  <div className="text-slate-500">Registros / Tamanho</div>
                  <div className="font-mono font-semibold text-slate-900 tabular-nums">
                    {lastIntegrityReport.totalRecords} · {(lastIntegrityReport.sizeBytes / 1024).toFixed(1)} KB
                  </div>
                </div>
                <div className="bg-[#F6F8F7] rounded-lg p-2 border border-slate-200">
                  <div className="text-slate-500">SHA-256</div>
                  <div className="font-mono font-semibold text-[#006837] truncate" title={lastIntegrityReport.sha256}>
                    {lastIntegrityReport.sha256 ? lastIntegrityReport.sha256.slice(0, 16) + '...' : '-'}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* File based Backup / Restore */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="border border-slate-200 rounded-xl p-5 bg-white space-y-3 flex flex-col justify-between">
              <div className="space-y-1.5">
                <div className="w-9 h-9 rounded-lg bg-[#E6F4EC] text-[#006837] border border-[#008542]/25 flex items-center justify-center">
                  <Download className="w-4 h-4" aria-hidden="true" />
                </div>
                <h4 className="text-sm font-display font-bold text-slate-900">1. Baixar Arquivo Único (.JSON)</h4>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Gera o download automático de <strong>{BACKUP_FILE_NAME}</strong> com 100% dos módulos validados e checksum SHA-256.
                </p>
              </div>
              <div className="pt-2">
                <Button
                  id="btn-modal-export-backup"
                  variant="primary"
                  size="md"
                  isLoading={isExporting}
                  onClick={handleExport}
                  leftIcon={!isExporting ? <Download className="w-4 h-4" /> : undefined}
                  className="w-full"
                >
                  {isExporting ? 'Gerando e Validando...' : 'Baixar Backup (.JSON)'}
                </Button>
              </div>
            </div>

            <div className="border border-slate-200 rounded-xl p-5 bg-white space-y-3 flex flex-col justify-between">
              <div className="space-y-1.5">
                <div className="w-9 h-9 rounded-lg bg-orange-50 text-orange-700 border border-orange-200 flex items-center justify-center">
                  <Upload className="w-4 h-4" aria-hidden="true" />
                </div>
                <h4 className="text-sm font-display font-bold text-slate-900">2. Restaurar de Arquivo</h4>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Selecione um arquivo <strong>.json</strong> (v1, v2.2 ou v2.3) para inspecionar a integridade e confirmar antes de restaurar.
                </p>
              </div>
              <div className="pt-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={handleFileChange}
                  className="hidden"
                  id="input-file-backup"
                />
                <Button
                  id="btn-modal-import-backup"
                  variant="secondary"
                  size="md"
                  isLoading={isInspecting || isRestoring}
                  onClick={() => fileInputRef.current?.click()}
                  leftIcon={!(isInspecting || isRestoring) ? <Upload className="w-4 h-4" /> : undefined}
                  className="w-full"
                >
                  {isInspecting
                    ? 'Inspecionando...'
                    : isRestoring
                    ? 'Restaurando...'
                    : 'Selecionar Arquivo JSON'}
                </Button>
              </div>
            </div>
          </div>

          {/* Seção discreta: CONTA GOOGLE (apenas Firebase Auth + indicador de autorização Drive) */}
          <section
            aria-labelledby="google-account-section-title"
            className="bg-[#F6F8F7] border border-slate-200 rounded-xl p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4
                id="google-account-section-title"
                className="text-xs font-display font-bold tracking-wider text-slate-700"
              >
                CONTA GOOGLE
              </h4>
              {isAuthenticated && (
                <span className="text-[11px] font-medium text-slate-600">
                  {hasDriveAuthorization
                    ? 'Sessão Google e Drive autorizados'
                    : 'Sessão Google ativa · Drive pendente'}
                </span>
              )}
            </div>

            {authError && (
              <div
                role="alert"
                className={`p-3 rounded-lg text-xs flex items-start justify-between gap-2 border ${
                  authError.isCancellation
                    ? 'bg-amber-50 text-amber-900 border-amber-200'
                    : 'bg-rose-50 text-rose-900 border-rose-200'
                }`}
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      authError.isCancellation ? 'text-amber-700' : 'text-rose-600'
                    }`}
                    aria-hidden="true"
                  />
                  <span className="leading-relaxed">{authError.message}</span>
                </div>
                <button
                  type="button"
                  onClick={clearAuthError}
                  aria-label="Dispensar aviso de autenticação"
                  className="p-0.5 rounded text-slate-500 hover:text-slate-800 cursor-pointer shrink-0"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            {!isFirebaseAvailable ? (
              <p className="text-xs text-slate-600 leading-relaxed">
                Autenticação Google indisponível neste momento. O backup e a restauração manuais em JSON continuam funcionando normalmente.
              </p>
            ) : isAuthLoading ? (
              <div className="flex items-center gap-2 text-xs text-slate-600 py-1">
                <Loader2 className="w-4 h-4 animate-spin text-[#008542]" aria-hidden="true" />
                <span>Verificando sessão Google...</span>
              </div>
            ) : !isAuthenticated || !authUser ? (
              <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-slate-800">
                    Nenhuma conta Google conectada
                  </div>
                  <p className="text-[11px] text-slate-600 leading-relaxed">
                    Conecte sua conta para identificar seu acesso e autorizar o escopo mínimo do Google Drive para etapas futuras.
                  </p>
                </div>
                <Button
                  id="btn-google-connect"
                  variant="outline"
                  size="md"
                  isLoading={isAuthActionPending}
                  onClick={() => {
                    void signInWithGoogle();
                  }}
                  leftIcon={
                    !isAuthActionPending ? (
                      <svg
                        className="w-4 h-4 shrink-0"
                        viewBox="0 0 48 48"
                        aria-hidden="true"
                      >
                        <path
                          fill="#EA4335"
                          d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                        />
                        <path
                          fill="#4285F4"
                          d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                        />
                        <path
                          fill="#FBBC05"
                          d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                        />
                        <path
                          fill="#34A853"
                          d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                        />
                      </svg>
                    ) : undefined
                  }
                >
                  Conectar conta Google
                </Button>
              </div>
            ) : (
              <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    {authUser.photoURL &&
                    authUser.photoURL.startsWith('https://') &&
                    !avatarLoadError ? (
                      <img
                        src={authUser.photoURL}
                        alt={`Foto de ${authUser.displayName || authUser.email || 'usuário Google'}`}
                        referrerPolicy="no-referrer"
                        onError={() => setAvatarLoadError(true)}
                        className="w-10 h-10 rounded-full object-cover border border-slate-200 shrink-0"
                      />
                    ) : (
                      <div
                        className="w-10 h-10 rounded-full bg-[#E6F4EC] text-[#006837] border border-[#008542]/25 flex items-center justify-center shrink-0"
                        aria-hidden="true"
                      >
                        <UserIcon className="w-5 h-5" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 truncate">
                        {authUser.displayName || 'Usuário Google'}
                      </div>
                      {authUser.email && (
                        <div className="text-[11px] text-slate-600 truncate">
                          {authUser.email}
                        </div>
                      )}
                      <div className="text-[11px] mt-0.5 flex items-center gap-1.5">
                        {hasDriveAuthorization ? (
                          <span className="text-[#006837] font-medium inline-flex items-center gap-1">
                            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>Conta Google conectada · Autorização Drive ativa nesta sessão</span>
                          </span>
                        ) : (
                          <span className="text-slate-700 font-medium inline-flex items-center gap-1">
                            <CheckCircle2 className="w-3.5 h-3.5 text-[#008542] shrink-0" aria-hidden="true" />
                            <span>Conta Google conectada</span>
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <Button
                    id="btn-google-signout"
                    variant="outline"
                    size="sm"
                    isLoading={isAuthActionPending}
                    onClick={() => {
                      openSafeSignOutDialog();
                    }}
                    leftIcon={!isAuthActionPending ? <LogOut className="w-3.5 h-3.5" /> : undefined}
                  >
                    ENCERRAR SESSÃO
                  </Button>
                </div>

                {needsDriveReconnect && (
                  <div className="bg-amber-50/80 border border-amber-200 rounded-lg p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <div className="flex items-start gap-2 text-xs text-amber-900">
                      <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>Acesso ao Google Drive precisa ser autorizado novamente</span>
                    </div>
                    <Button
                      id="btn-google-reconnect-drive"
                      variant="primary"
                      size="sm"
                      isLoading={isAuthActionPending}
                      onClick={() => {
                        void reconnectGoogleDrive();
                      }}
                      leftIcon={
                        !isAuthActionPending ? <RefreshCw className="w-3.5 h-3.5" /> : undefined
                      }
                    >
                      Reconectar acesso ao Google Drive
                    </Button>
                  </div>
                )}

                {stats.totalRecordsAllModules > 0 && (
                  <p className="text-[11px] text-slate-500 leading-relaxed border-t border-slate-100 pt-2">
                    Os dados de estudo atuais permanecem salvos localmente neste navegador com isolamento por conta Firebase antes da sincronização.
                  </p>
                )}
              </div>
            )}
          </section>

          <GoogleDriveSyncPanel
            isModalOpen={isOpen}
            onDataChanged={() => {
              refreshLocalViews();
              if (onDataRestored) onDataRestored();
            }}
          />
        </div>
      </Modal>

      <ConfirmDialog
        isOpen={isUndoConfirmOpen}
        title="Desfazer última restauração?"
        message="Esta ação restaurará a cópia de segurança salva automaticamente antes da última importação de arquivo .JSON."
        confirmLabel="Restaurar Estado Anterior"
        cancelLabel="Manter Dados Atuais"
        variant="warning"
        onConfirm={handleUndoLastRestore}
        onCancel={() => setIsUndoConfirmOpen(false)}
      />
    </>
  );
};
