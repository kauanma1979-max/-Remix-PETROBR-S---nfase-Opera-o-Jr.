import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitMerge,
  Image as ImageIcon,
  ShieldAlert,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  ThreeWayConflict,
  ThreeWayConflictType,
} from '../utils/threeWayBackupMergeService';
import {
  canConflictCombineManually,
  getSuggestedManualCombination,
  type ConflictResolutionChoice,
  type ConflictResolutionDecision,
} from '../utils/syncConflictResolution';
import { Modal } from './ui/Modal';
import { Button } from './ui/Button';

interface SyncConflictModalProps {
  isOpen: boolean;
  conflicts: ThreeWayConflict[];
  hasBase: boolean;
  isApplying: boolean;
  onConfirmResolutions: (resolutions: Record<string, ConflictResolutionChoice>) => void;
  onCancel: () => void;
}

const CONFLICT_TYPE_LABELS: Record<ThreeWayConflictType, string> = {
  divergent_field: 'Alteração divergente no mesmo campo',
  divergent_note: 'Nota editada de forma divergente',
  divergent_record: 'Registro divergente',
  divergent_state: 'Estado de sessão divergente',
  divergent_setting: 'Configuração divergente',
  divergent_extra_key: 'Chave adicional divergente',
  divergent_unknown_field: 'Campo estendido divergente',
  local_deleted_remote_modified: 'Excluído no dispositivo LOCAL · Modificado no REMOTO',
  remote_deleted_local_modified: 'Excluído no REMOTO · Modificado no dispositivo LOCAL',
  duplicate_id_divergence: 'ID duplicado com conteúdo divergente no mesmo arquivo',
  invalid_record_identity: 'Registro sem identificador (id) válido',
};

function isBase64DataUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('data:image/');
}

function formatBase64Summary(dataUrl: string): string {
  const approxKb = Math.max(1, Math.round((dataUrl.length * 3) / 4 / 1024));
  const mimeMatch = dataUrl.match(/^data:([^;]+);/);
  const mime = mimeMatch?.[1] || 'image';
  return `Imagem ${mime} (~${approxKb} KB em Base64)`;
}

function ConflictValueView({
  value,
  emptyLabel,
}: {
  value: unknown;
  emptyLabel: string;
}) {
  if (value === undefined || value === null || value === '') {
    return (
      <span className="text-xs italic text-slate-500">
        {value === '' ? 'Texto vazio ("")' : emptyLabel}
      </span>
    );
  }

  if (isBase64DataUrl(value)) {
    return (
      <div className="space-y-1.5">
        <div className="text-[11px] font-mono text-slate-700 flex items-center gap-1.5">
          <ImageIcon className="w-3.5 h-3.5 text-[#008542] shrink-0" aria-hidden="true" />
          <span>{formatBase64Summary(value)}</span>
        </div>
        <img
          src={value}
          alt="Prévia da imagem do conflito"
          referrerPolicy="no-referrer"
          className="max-h-24 rounded-md border border-slate-200 object-contain bg-white"
        />
      </div>
    );
  }

  if (typeof value === 'boolean') {
    return (
      <span className="text-xs font-mono font-semibold text-slate-900">
        {value ? 'Sim (true)' : 'Não (false)'}
      </span>
    );
  }

  if (typeof value === 'number') {
    return (
      <span className="text-xs font-mono tabular-nums font-semibold text-slate-900">
        {value}
      </span>
    );
  }

  if (typeof value === 'string') {
    return (
      <pre className="text-xs text-slate-800 whitespace-pre-wrap break-words font-sans leading-relaxed max-h-36 overflow-y-auto">
        {value}
      </pre>
    );
  }

  return (
    <pre className="text-[11px] font-mono text-slate-800 whitespace-pre-wrap break-words max-h-36 overflow-y-auto">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function serializeManualDraft(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  return JSON.stringify(val, null, 2);
}

function parseManualDraft(raw: string, conflict: ThreeWayConflict): {
  valid: boolean;
  value?: unknown;
  error?: string;
} {
  const expectsString =
    typeof conflict.localValue === 'string' ||
    typeof conflict.remoteValue === 'string';
  if (
    expectsString &&
    !Array.isArray(conflict.localValue) &&
    !Array.isArray(conflict.remoteValue) &&
    (typeof conflict.localValue !== 'object' || conflict.localValue === null) &&
    (typeof conflict.remoteValue !== 'object' || conflict.remoteValue === null)
  ) {
    return { valid: true, value: raw };
  }
  try {
    return { valid: true, value: JSON.parse(raw) };
  } catch {
    return {
      valid: false,
      error: 'Formato JSON inválido para combinação manual deste campo estruturado.',
    };
  }
}

export const SyncConflictModal: React.FC<SyncConflictModalProps> = ({
  isOpen,
  conflicts,
  hasBase,
  isApplying,
  onConfirmResolutions,
  onCancel,
}) => {
  const [decisions, setDecisions] = useState<Record<string, ConflictResolutionChoice>>({});
  const [manualDrafts, setManualDrafts] = useState<Record<string, string>>({});
  const [manualErrors, setManualErrors] = useState<Record<string, string>>({});
  const [moduleFilter, setModuleFilter] = useState<string>('all');
  const [awaitingFinalConfirm, setAwaitingFinalConfirm] = useState<boolean>(false);

  useEffect(() => {
    if (isOpen) {
      setDecisions({});
      setManualDrafts({});
      setManualErrors({});
      setModuleFilter('all');
      setAwaitingFinalConfirm(false);
    }
  }, [isOpen, conflicts]);

  const moduleOptions = useMemo(() => {
    const map = new Map<string, string>();
    conflicts.forEach((c) => {
      if (!map.has(c.moduleId)) map.set(c.moduleId, c.moduleName);
    });
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [conflicts]);

  const visibleConflicts = useMemo(() => {
    if (moduleFilter === 'all') return conflicts;
    return conflicts.filter((c) => c.moduleId === moduleFilter);
  }, [conflicts, moduleFilter]);

  const resolvedCount = useMemo(
    () => conflicts.filter((c) => Boolean(decisions[c.id])).length,
    [conflicts, decisions]
  );

  const hasAnyManualError = useMemo(
    () => Object.values(manualErrors).some(Boolean),
    [manualErrors]
  );

  const allResolved = conflicts.length > 0 && resolvedCount === conflicts.length && !hasAnyManualError;

  const chooseDecision = (conflict: ThreeWayConflict, decision: ConflictResolutionDecision) => {
    setAwaitingFinalConfirm(false);

    if (decision === 'manual_combine') {
      const existingDraft = manualDrafts[conflict.id];
      const suggested =
        existingDraft !== undefined
          ? existingDraft
          : serializeManualDraft(getSuggestedManualCombination(conflict));
      setManualDrafts((prev) => ({ ...prev, [conflict.id]: suggested }));
      const parsed = parseManualDraft(suggested, conflict);
      setManualErrors((prev) => ({ ...prev, [conflict.id]: parsed.error || '' }));
      if (!parsed.valid) return;
      setDecisions((prev) => ({
        ...prev,
        [conflict.id]: {
          conflictId: conflict.id,
          decision: 'manual_combine',
          manualValue: parsed.value,
        },
      }));
      return;
    }

    setManualErrors((prev) => ({ ...prev, [conflict.id]: '' }));
    setDecisions((prev) => ({
      ...prev,
      [conflict.id]: {
        conflictId: conflict.id,
        decision,
      },
    }));
  };

  const handleManualDraftChange = (conflict: ThreeWayConflict, nextRaw: string) => {
    setAwaitingFinalConfirm(false);
    setManualDrafts((prev) => ({ ...prev, [conflict.id]: nextRaw }));
    const parsed = parseManualDraft(nextRaw, conflict);
    setManualErrors((prev) => ({ ...prev, [conflict.id]: parsed.error || '' }));
    if (parsed.valid) {
      setDecisions((prev) => ({
        ...prev,
        [conflict.id]: {
          conflictId: conflict.id,
          decision: 'manual_combine',
          manualValue: parsed.value,
        },
      }));
    }
  };

  // Resolução em lote somente para conflitos equivalentes ainda sem decisão (ou no filtro ativo)
  // quando todas as ocorrências envolvem escolha direta LOCAL vs REMOTO
  const batchEligibleConflicts = useMemo(() => {
    return visibleConflicts.filter(
      (c) =>
        !decisions[c.id] &&
        c.conflictType !== 'invalid_record_identity' &&
        c.conflictType !== 'duplicate_id_divergence'
    );
  }, [visibleConflicts, decisions]);

  const applyBatchDecision = (decision: 'keep_local' | 'keep_remote') => {
    if (batchEligibleConflicts.length === 0) return;
    setAwaitingFinalConfirm(false);
    setDecisions((prev) => {
      const next = { ...prev };
      batchEligibleConflicts.forEach((c) => {
        next[c.id] = { conflictId: c.id, decision };
      });
      return next;
    });
  };

  const countByDecision = useMemo(() => {
    let localCount = 0;
    let remoteCount = 0;
    let manualCount = 0;
    (Object.values(decisions) as ConflictResolutionChoice[]).forEach((choice) => {
      if (choice.decision === 'keep_local') localCount += 1;
      else if (choice.decision === 'keep_remote') remoteCount += 1;
      else manualCount += 1;
    });
    return { localCount, remoteCount, manualCount };
  }, [decisions]);

  return (
    <Modal
      isOpen={isOpen}
      onClose={isApplying ? () => {} : onCancel}
      closeOnBackdrop={false}
      maxWidth="4xl"
      title="Resolução Manual de Conflitos de Sincronização"
      subtitle="Nenhuma alteração foi aplicada ao dispositivo ou ao Google Drive até sua confirmação explícita"
      icon={<GitMerge className="w-5 h-5" />}
      footer={
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 w-full">
          <div className="text-xs text-slate-700 font-mono tabular-nums">
            Resolvidos: <strong>{resolvedCount}</strong> / {conflicts.length}
            {resolvedCount > 0 && (
              <span className="text-slate-500 ml-2 font-sans">
                (LOCAL: {countByDecision.localCount} · REMOTO: {countByDecision.remoteCount} · Combinado: {countByDecision.manualCount})
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              id="btn-cancel-sync-conflicts"
              variant="outline"
              size="sm"
              disabled={isApplying}
              onClick={onCancel}
            >
              Cancelar sem alterar dados
            </Button>

            {!awaitingFinalConfirm ? (
              <Button
                id="btn-review-sync-conflicts"
                variant="primary"
                size="sm"
                disabled={!allResolved || isApplying}
                onClick={() => setAwaitingFinalConfirm(true)}
                leftIcon={<CheckCircle2 className="w-3.5 h-3.5" />}
              >
                Revisar e Confirmar ({resolvedCount}/{conflicts.length})
              </Button>
            ) : (
              <Button
                id="btn-commit-sync-conflicts"
                variant="primary"
                size="sm"
                isLoading={isApplying}
                disabled={!allResolved || isApplying}
                onClick={() => onConfirmResolutions(decisions)}
                leftIcon={!isApplying ? <CheckCircle2 className="w-3.5 h-3.5" /> : undefined}
              >
                {isApplying ? 'Validando e Sincronizando...' : 'Confirmar Aplicação e Gravar no Drive'}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className="p-5 sm:p-6 space-y-4">
        {/* Banner explicativo */}
        <div className="bg-amber-50/80 border border-amber-200 rounded-xl p-3.5 text-xs text-amber-950 flex items-start gap-2.5">
          <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-1 leading-relaxed">
            <div className="font-semibold">
              {conflicts.length} divergência(s) exigem sua decisão ({hasBase ? 'comparação 3-vias com BASE' : 'modo conservador sem BASE'}).
            </div>
            <p className="text-amber-900/90">
              Se você cancelar, o estado LOCAL atual, o arquivo REMOTO no Google Drive e a BASE anterior no IndexedDB permanecerão exatamente como estavam.
            </p>
          </div>
        </div>

        {/* Filtros e ações em lote equivalentes */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-[#F6F8F7] border border-slate-200 rounded-xl p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-semibold text-slate-600 inline-flex items-center gap-1 mr-1">
              <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
              Módulo:
            </span>
            <button
              type="button"
              onClick={() => setModuleFilter('all')}
              className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                moduleFilter === 'all'
                  ? 'bg-[#071F14] text-white'
                  : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
              }`}
            >
              Todos ({conflicts.length})
            </button>
            {moduleOptions.map((mod) => (
              <button
                key={mod.id}
                type="button"
                onClick={() => setModuleFilter(mod.id)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                  moduleFilter === mod.id
                    ? 'bg-[#071F14] text-white'
                    : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
                }`}
              >
                {mod.name}
              </button>
            ))}
          </div>

          {batchEligibleConflicts.length > 1 && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <span className="text-[11px] text-slate-600">
                Em lote ({batchEligibleConflicts.length} pendentes equivalentes):
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={isApplying}
                onClick={() => applyBatchDecision('keep_local')}
              >
                Manter LOCAL
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={isApplying}
                onClick={() => applyBatchDecision('keep_remote')}
              >
                Manter REMOTO
              </Button>
            </div>
          )}
        </div>

        {/* Confirmação explícita final */}
        {awaitingFinalConfirm && allResolved && (
          <div
            role="region"
            aria-label="Confirmação final das decisões"
            className="bg-[#E6F4EC] border border-[#008542]/40 rounded-xl p-4 text-xs text-[#071F14] space-y-2"
          >
            <div className="font-bold flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-[#008542]" aria-hidden="true" />
              <span>Confirmação explícita necessária para aplicar</span>
            </div>
            <p className="leading-relaxed">
              Você selecionou decisões para todos os <strong>{conflicts.length}</strong> conflito(s)
              (LOCAL: {countByDecision.localCount}, REMOTO: {countByDecision.remoteCount}, Combinado manualmente: {countByDecision.manualCount}).
              Ao clicar em <strong>&ldquo;Confirmar Aplicação e Gravar no Drive&rdquo;</strong>, a integridade SHA-256 será recalculada, o estado será aplicado localmente com backup de segurança e enviado ao Google Drive (a BASE só será atualizada após confirmação remota).
            </p>
          </div>
        )}

        {/* Lista de conflitos */}
        <div className="space-y-4">
          {visibleConflicts.map((conflict, idx) => {
            const currentChoice = decisions[conflict.id];
            const supportsManual = canConflictCombineManually(conflict);
            const manualErr = manualErrors[conflict.id];

            return (
              <article
                key={conflict.id}
                className={`border rounded-xl bg-white p-4 space-y-3 ${
                  currentChoice ? 'border-[#008542]/45' : 'border-slate-200'
                }`}
              >
                {/* Cabeçalho do conflito */}
                <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 pb-2.5">
                  <div className="space-y-1 min-w-0">
                    <div className="text-xs font-bold text-slate-900">
                      {idx + 1}. {conflict.moduleName}
                    </div>
                    <div className="text-[11px] text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono">
                      <span>Registro: <strong className="text-slate-800">{conflict.recordKey}</strong></span>
                      <span aria-hidden="true">·</span>
                      <span>Campo: <strong className="text-slate-800">{conflict.field}</strong></span>
                    </div>
                  </div>
                  <div className="text-right space-y-0.5 shrink-0">
                    <div className="text-[11px] font-semibold text-amber-800">
                      {CONFLICT_TYPE_LABELS[conflict.conflictType] || conflict.conflictType}
                    </div>
                    <div className="text-[11px] font-mono text-slate-600">
                      {currentChoice
                        ? currentChoice.decision === 'keep_local'
                          ? 'Selecionado: Manter LOCAL'
                          : currentChoice.decision === 'keep_remote'
                          ? 'Selecionado: Manter REMOTO'
                          : 'Selecionado: Combinado manualmente'
                        : 'Aguardando escolha'}
                    </div>
                  </div>
                </div>

                {/* Motivo */}
                <p className="text-xs text-slate-700 leading-relaxed">{conflict.reason}</p>

                {/* Comparação BASE / LOCAL / REMOTO */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="bg-[#F6F8F7] border border-slate-200 rounded-lg p-3 space-y-1.5">
                    <div className="text-[11px] font-semibold text-slate-600">
                      Valor da BASE {hasBase ? '(última sync)' : '(sem BASE)'}
                    </div>
                    <ConflictValueView
                      value={conflict.baseValue}
                      emptyLabel={hasBase ? 'Ausente na BASE' : 'Sem BASE anterior'}
                    />
                  </div>

                  <div
                    className={`border rounded-lg p-3 space-y-1.5 ${
                      currentChoice?.decision === 'keep_local'
                        ? 'bg-[#E6F4EC]/50 border-[#008542]'
                        : 'bg-white border-slate-200'
                    }`}
                  >
                    <div className="text-[11px] font-semibold text-slate-800">
                      Valor LOCAL (este dispositivo)
                    </div>
                    <ConflictValueView value={conflict.localValue} emptyLabel="Ausente / Removido no LOCAL" />
                  </div>

                  <div
                    className={`border rounded-lg p-3 space-y-1.5 ${
                      currentChoice?.decision === 'keep_remote'
                        ? 'bg-[#E6F4EC]/50 border-[#008542]'
                        : 'bg-white border-slate-200'
                    }`}
                  >
                    <div className="text-[11px] font-semibold text-slate-800">
                      Valor REMOTO (Google Drive)
                    </div>
                    <ConflictValueView value={conflict.remoteValue} emptyLabel="Ausente / Removido no REMOTO" />
                  </div>
                </div>

                {/* Editor manual quando selecionado */}
                {currentChoice?.decision === 'manual_combine' && (
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2">
                    <label
                      htmlFor={`manual-conflict-${conflict.id}`}
                      className="block text-[11px] font-semibold text-slate-700"
                    >
                      Resultado combinado manualmente:
                    </label>
                    <textarea
                      id={`manual-conflict-${conflict.id}`}
                      value={manualDrafts[conflict.id] ?? ''}
                      onChange={(e) => handleManualDraftChange(conflict, e.target.value)}
                      rows={4}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 font-mono focus:outline-none focus:ring-2 focus:ring-[#008542]"
                    />
                    {manualErr && (
                      <div className="text-[11px] text-rose-700 flex items-center gap-1">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span>{manualErr}</span>
                      </div>
                    )}
                  </div>
                )}

                {/* Botões de decisão */}
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  <Button
                    variant={currentChoice?.decision === 'keep_local' ? 'primary' : 'outline'}
                    size="sm"
                    disabled={isApplying}
                    onClick={() => chooseDecision(conflict, 'keep_local')}
                  >
                    Manter LOCAL
                  </Button>
                  <Button
                    variant={currentChoice?.decision === 'keep_remote' ? 'primary' : 'outline'}
                    size="sm"
                    disabled={isApplying}
                    onClick={() => chooseDecision(conflict, 'keep_remote')}
                  >
                    Manter REMOTO
                  </Button>
                  {supportsManual && (
                    <Button
                      variant={currentChoice?.decision === 'manual_combine' ? 'secondary' : 'outline'}
                      size="sm"
                      disabled={isApplying}
                      onClick={() => chooseDecision(conflict, 'manual_combine')}
                    >
                      Combinar manualmente
                    </Button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </Modal>
  );
};
