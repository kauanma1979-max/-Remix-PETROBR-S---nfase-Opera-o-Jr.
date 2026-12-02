/**
 * Serviço Puro, Determinístico e Imutável de Mesclagem de Backups v2.3
 * - Opera estritamente em memória (zero acesso a localStorage, window, rede ou Drive)
 * - Preserva integralmente os payloads de entrada (imutabilidade por deep clone)
 * - Detecta e bloqueia aplicação automática diante de qualquer conflito não resolvido
 * - Recalcula manifesto, contagens e checksum SHA-256 / syncDigest após a mesclagem
 */

import {
  BACKUP_APP_NAME,
  BACKUP_MODULES_REGISTRY,
  BACKUP_SCHEMA_VERSION,
  EXCLUDED_STORAGE_KEYS,
  REGISTERED_KEY_TO_MODULE,
  STORAGE_KEYS,
  type BackupModuleDefinition,
} from './backupRegistry';
import type {
  CompleteBackupManifest,
  CompleteBackupPayload,
} from './backupMigration';
import {
  buildIntegrityCanonicalTarget,
  canonicalStringify,
  computeSha256Hex,
  computeSyncDigest,
  validateBackupPayloadStructure,
  verifyChecksumIntegrity,
} from './backupValidator';
import type {
  FocusLogSegment,
  PomodoroActiveState,
  StudyResumeState,
} from './studyFocusStorage';
import type { ErrorEntry } from '../components/ErrorNotebook';
import type { MaterialLinkItem } from '../components/MaterialLinksSection';
import type { MindMapItem } from '../components/MindMapSection';

export type MergeConflictType =
  | 'divergent_record'
  | 'divergent_note'
  | 'divergent_state'
  | 'divergent_setting'
  | 'divergent_unknown_field'
  | 'divergent_extra_key';

export interface MergeConflict {
  id: string;
  moduleId: string;
  moduleName: string;
  recordKey: string;
  conflictType: MergeConflictType;
  localValue: unknown;
  remoteValue: unknown;
  description: string;
}

export interface MergeBackupResult {
  payload: CompleteBackupPayload;
  conflicts: MergeConflict[];
  warnings: string[];
  canApply: boolean;
}

interface VerticalTopicProgressLike {
  teoria?: boolean;
  questoes?: boolean;
  revisao?: boolean;
  questoesFeitas?: number;
  questoesAcertos?: number;
  status?: 'pendente' | 'em_andamento' | 'concluido' | 'dominado';
  notas?: string;
  [extraKey: string]: unknown;
}

interface CustomMaterialSectionLike {
  mindMaps?: MindMapItem[];
  notes?: string;
  [extraKey: string]: unknown;
}

const isPlainObject = (value: unknown): value is Record<string, any> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function deepCloneImmutable<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // fallback abaixo
    }
  }
  return JSON.parse(JSON.stringify(value));
}

function areCanonicallyEqual(a: unknown, b: unknown): boolean {
  return canonicalStringify(a) === canonicalStringify(b);
}

function normalizeEmptySetting(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const str = typeof value === 'string' ? value : String(value);
  return str.trim() === '' ? null : str;
}

function sanitizeCounter(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

function createConflict(params: {
  moduleId: string;
  moduleName: string;
  recordKey: string;
  conflictType: MergeConflictType;
  localValue: unknown;
  remoteValue: unknown;
  description: string;
}): MergeConflict {
  return {
    id: `${params.moduleId}::${params.recordKey}`,
    moduleId: params.moduleId,
    moduleName: params.moduleName,
    recordKey: params.recordKey,
    conflictType: params.conflictType,
    localValue: deepCloneImmutable(params.localValue),
    remoteValue: deepCloneImmutable(params.remoteValue),
    description: params.description,
  };
}

async function assertCompatibleV23Payload(
  payload: unknown,
  sideLabel: 'local' | 'remoto'
): Promise<CompleteBackupPayload> {
  if (!isPlainObject(payload)) {
    throw new Error(`Backup ${sideLabel} incompatível: payload deve ser um objeto JSON válido.`);
  }

  const version = typeof payload.version === 'string' ? payload.version.trim() : '';
  const metaVersion = isPlainObject(payload.metadata)
    ? String(payload.metadata.backupVersion || '').trim()
    : '';

  if (version !== BACKUP_SCHEMA_VERSION || metaVersion !== BACKUP_SCHEMA_VERSION) {
    throw new Error(
      `Backup ${sideLabel} incompatível: esperado schema v${BACKUP_SCHEMA_VERSION}, recebido version="${version || 'desconhecida'}" / metadata.backupVersion="${metaVersion || 'desconhecida'}".`
    );
  }

  if (
    !isPlainObject(payload.data) ||
    !isPlainObject(payload.data.localStorage) ||
    !isPlainObject(payload.data.modules) ||
    !isPlainObject(payload.data.settings) ||
    !isPlainObject(payload.data.legacy) ||
    !isPlainObject(payload.manifest)
  ) {
    throw new Error(
      `Backup ${sideLabel} incompatível: estrutura obrigatória v${BACKUP_SCHEMA_VERSION} (data.localStorage/modules/settings/legacy/manifest) ausente ou inválida.`
    );
  }

  const typed = payload as CompleteBackupPayload;
  const structureReport = validateBackupPayloadStructure(typed);
  if (!structureReport.valid || !structureReport.complete) {
    throw new Error(
      `Backup ${sideLabel} inválido na validação estrutural v${BACKUP_SCHEMA_VERSION}: ${structureReport.errors[0] || 'falha de integridade estrutural.'}`
    );
  }

  const checksumStatus = await verifyChecksumIntegrity(typed);
  if (checksumStatus === 'mismatch') {
    throw new Error(
      `Backup ${sideLabel} rejeitado: checksum SHA-256 divergente (arquivo adulterado ou corrompido).`
    );
  }

  return typed;
}

function extractModuleValue(
  payload: CompleteBackupPayload,
  mod: BackupModuleDefinition
): { presentInLocalStorage: boolean; value: unknown } {
  const localMap = payload.data.localStorage || {};
  const presentInLocalStorage = Object.prototype.hasOwnProperty.call(localMap, mod.primaryKey);

  let rawValue: unknown;
  if (presentInLocalStorage) {
    rawValue = localMap[mod.primaryKey];
  } else if (payload.data.modules && mod.id in payload.data.modules) {
    rawValue = payload.data.modules[mod.id];
  } else if (payload.data.settings && mod.primaryKey in payload.data.settings) {
    rawValue = payload.data.settings[mod.primaryKey];
  } else if (payload.data.legacy && mod.id in payload.data.legacy) {
    rawValue = payload.data.legacy[mod.id];
  } else {
    rawValue = mod.defaultValue();
  }

  return {
    presentInLocalStorage,
    value: deepCloneImmutable(rawValue ?? mod.defaultValue()),
  };
}

function mergeFocusLogs(
  localRaw: unknown,
  remoteRaw: unknown,
  conflicts: MergeConflict[],
  warnings: string[]
): FocusLogSegment[] {
  const modName = 'Histórico Líquido de Foco (50/20)';
  const localList = Array.isArray(localRaw) ? localRaw : [];
  const remoteList = Array.isArray(remoteRaw) ? remoteRaw : [];

  const toMap = (items: unknown[], side: 'local' | 'remoto'): Map<string, FocusLogSegment> => {
    const map = new Map<string, FocusLogSegment>();
    for (const raw of items) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id.trim()) {
        warnings.push(`Registro de foco sem ID válido ignorado no backup ${side}.`);
        continue;
      }
      const cloned = deepCloneImmutable(raw) as FocusLogSegment;
      const existing = map.get(cloned.id);
      if (existing && !areCanonicallyEqual(existing, cloned)) {
        warnings.push(`ID duplicado divergente "${cloned.id}" dentro do próprio backup ${side} em foco_logs.`);
      }
      map.set(cloned.id, cloned);
    }
    return map;
  };

  const localMap = toMap(localList, 'local');
  const remoteMap = toMap(remoteList, 'remoto');
  const allIds = Array.from(new Set([...localMap.keys(), ...remoteMap.keys()])).sort();
  const merged: FocusLogSegment[] = [];

  for (const id of allIds) {
    const lSeg = localMap.get(id);
    const rSeg = remoteMap.get(id);
    if (lSeg && !rSeg) {
      merged.push(lSeg);
    } else if (!lSeg && rSeg) {
      merged.push(rSeg);
    } else if (lSeg && rSeg) {
      if (areCanonicallyEqual(lSeg, rSeg)) {
        merged.push(lSeg);
      } else {
        conflicts.push(
          createConflict({
            moduleId: 'foco_logs',
            moduleName: modName,
            recordKey: id,
            conflictType: 'divergent_record',
            localValue: lSeg,
            remoteValue: rSeg,
            description: `Segmento de foco "${id}" possui valores divergentes entre o dispositivo local e o remoto.`,
          })
        );
        merged.push(lSeg);
      }
    }
  }

  return merged.sort((a, b) => {
    const diff = (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

function mergeSingleObjectState<T extends Record<string, any>>(params: {
  moduleId: string;
  moduleName: string;
  recordKey: string;
  localValue: unknown;
  remoteValue: unknown;
  conflicts: MergeConflict[];
  description: string;
}): T | null {
  const lObj = isPlainObject(params.localValue) ? (deepCloneImmutable(params.localValue) as T) : null;
  const rObj = isPlainObject(params.remoteValue) ? (deepCloneImmutable(params.remoteValue) as T) : null;

  if (!lObj && !rObj) return null;
  if (lObj && !rObj) return lObj;
  if (!lObj && rObj) return rObj;

  if (areCanonicallyEqual(lObj, rObj)) {
    return lObj;
  }

  params.conflicts.push(
    createConflict({
      moduleId: params.moduleId,
      moduleName: params.moduleName,
      recordKey: params.recordKey,
      conflictType: 'divergent_state',
      localValue: lObj,
      remoteValue: rObj,
      description: params.description,
    })
  );
  return lObj;
}

function mergeVerticalSyllabus(
  localRaw: unknown,
  remoteRaw: unknown,
  conflicts: MergeConflict[],
  warnings: string[]
): Record<string, VerticalTopicProgressLike> {
  const modName = 'Edital Verticalizado (Progresso)';
  const lMap = isPlainObject(localRaw) ? localRaw : {};
  const rMap = isPlainObject(remoteRaw) ? remoteRaw : {};
  const allTopicIds = Array.from(new Set([...Object.keys(lMap), ...Object.keys(rMap)])).sort();
  const merged: Record<string, VerticalTopicProgressLike> = {};

  for (const topicId of allTopicIds) {
    const hasL = Object.prototype.hasOwnProperty.call(lMap, topicId) && isPlainObject(lMap[topicId]);
    const hasR = Object.prototype.hasOwnProperty.call(rMap, topicId) && isPlainObject(rMap[topicId]);

    if (hasL && !hasR) {
      merged[topicId] = deepCloneImmutable(lMap[topicId]);
      continue;
    }
    if (!hasL && hasR) {
      merged[topicId] = deepCloneImmutable(rMap[topicId]);
      continue;
    }
    if (!hasL && !hasR) continue;

    const lTopic = deepCloneImmutable(lMap[topicId]) as VerticalTopicProgressLike;
    const rTopic = deepCloneImmutable(rMap[topicId]) as VerticalTopicProgressLike;

    if (areCanonicallyEqual(lTopic, rTopic)) {
      merged[topicId] = lTopic;
      continue;
    }

    const teoria = Boolean(lTopic.teoria || rTopic.teoria);
    const questoes = Boolean(lTopic.questoes || rTopic.questoes);
    const revisao = Boolean(lTopic.revisao || rTopic.revisao);

    // Regra conservadora para contadores: NUNCA somar (evita dupla contagem entre dispositivos);
    // preserva o maior total coerente registrado e garante questoesAcertos <= questoesFeitas.
    const lFeitas = sanitizeCounter(lTopic.questoesFeitas);
    const rFeitas = sanitizeCounter(rTopic.questoesFeitas);
    const lAcertos = Math.min(lFeitas, sanitizeCounter(lTopic.questoesAcertos));
    const rAcertos = Math.min(rFeitas, sanitizeCounter(rTopic.questoesAcertos));

    const questoesFeitas = Math.max(lFeitas, rFeitas);
    const questoesAcertos = Math.min(questoesFeitas, Math.max(lAcertos, rAcertos));

    if (
      (lFeitas !== rFeitas && lFeitas > 0 && rFeitas > 0) ||
      (lAcertos !== rAcertos && lAcertos > 0 && rAcertos > 0)
    ) {
      warnings.push(
        `Contadores do tópico "${topicId}" no Edital Verticalizado reconciliados de forma conservadora (máximo coerente: ${questoesAcertos}/${questoesFeitas}, sem soma entre dispositivos).`
      );
    }

    let status: VerticalTopicProgressLike['status'];
    if (teoria && questoes && revisao) {
      status = 'dominado';
    } else if (lTopic.status === 'concluido' || rTopic.status === 'concluido') {
      status = 'concluido';
    } else if (teoria || questoes || revisao) {
      status = 'em_andamento';
    } else {
      status = 'pendente';
    }

    const lNota = typeof lTopic.notas === 'string' ? lTopic.notas : '';
    const rNota = typeof rTopic.notas === 'string' ? rTopic.notas : '';
    const lTrim = lNota.trim();
    const rTrim = rNota.trim();

    let notas = '';
    if (lTrim && !rTrim) {
      notas = lNota;
    } else if (!lTrim && rTrim) {
      notas = rNota;
    } else if (lTrim && rTrim) {
      if (lTrim === rTrim) {
        notas = lNota;
      } else {
        conflicts.push(
          createConflict({
            moduleId: 'edital_verticalizado',
            moduleName: modName,
            recordKey: `${topicId}.notas`,
            conflictType: 'divergent_note',
            localValue: lNota,
            remoteValue: rNota,
            description: `Notas divergentes no tópico "${topicId}" do Edital Verticalizado.`,
          })
        );
        notas = lNota;
      }
    }

    const knownKeys = new Set([
      'teoria',
      'questoes',
      'revisao',
      'questoesFeitas',
      'questoesAcertos',
      'status',
      'notas',
    ]);
    const extraFields: Record<string, unknown> = {};
    const extraKeys = Array.from(
      new Set([...Object.keys(lTopic), ...Object.keys(rTopic)])
    )
      .filter((k) => !knownKeys.has(k))
      .sort();

    for (const k of extraKeys) {
      const hasLExtra = k in lTopic && lTopic[k] !== undefined;
      const hasRExtra = k in rTopic && rTopic[k] !== undefined;
      if (hasLExtra && !hasRExtra) {
        extraFields[k] = deepCloneImmutable(lTopic[k]);
      } else if (!hasLExtra && hasRExtra) {
        extraFields[k] = deepCloneImmutable(rTopic[k]);
      } else if (hasLExtra && hasRExtra) {
        if (areCanonicallyEqual(lTopic[k], rTopic[k])) {
          extraFields[k] = deepCloneImmutable(lTopic[k]);
        } else {
          conflicts.push(
            createConflict({
              moduleId: 'edital_verticalizado',
              moduleName: modName,
              recordKey: `${topicId}.${k}`,
              conflictType: 'divergent_unknown_field',
              localValue: lTopic[k],
              remoteValue: rTopic[k],
              description: `Campo extra "${k}" divergente no tópico "${topicId}" do Edital Verticalizado.`,
            })
          );
          extraFields[k] = deepCloneImmutable(lTopic[k]);
        }
      }
    }

    merged[topicId] = {
      ...extraFields,
      teoria,
      questoes,
      revisao,
      questoesFeitas,
      questoesAcertos,
      status,
      notas,
    };
  }

  return merged;
}

function mergeByIdArray<T extends { id: string }>(params: {
  moduleId: string;
  moduleName: string;
  localRaw: unknown;
  remoteRaw: unknown;
  conflicts: MergeConflict[];
  warnings: string[];
  descriptionPrefix: string;
}): T[] {
  const localList = Array.isArray(params.localRaw) ? params.localRaw : [];
  const remoteList = Array.isArray(params.remoteRaw) ? params.remoteRaw : [];

  const toMap = (items: unknown[], side: 'local' | 'remoto'): Map<string, T> => {
    const map = new Map<string, T>();
    for (const raw of items) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id.trim()) {
        params.warnings.push(`Registro sem ID válido ignorado em ${params.moduleId} (${side}).`);
        continue;
      }
      const cloned = deepCloneImmutable(raw) as T;
      const existing = map.get(cloned.id);
      if (existing && !areCanonicallyEqual(existing, cloned)) {
        params.warnings.push(
          `ID duplicado divergente "${cloned.id}" dentro do backup ${side} em ${params.moduleId}.`
        );
      }
      map.set(cloned.id, cloned);
    }
    return map;
  };

  const localMap = toMap(localList, 'local');
  const remoteMap = toMap(remoteList, 'remoto');

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of localMap.keys()) {
    seen.add(id);
    orderedIds.push(id);
  }
  for (const id of remoteMap.keys()) {
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  }
  orderedIds.sort();

  const merged: T[] = [];
  for (const id of orderedIds) {
    const lItem = localMap.get(id);
    const rItem = remoteMap.get(id);
    if (lItem && !rItem) {
      merged.push(lItem);
    } else if (!lItem && rItem) {
      merged.push(rItem);
    } else if (lItem && rItem) {
      if (areCanonicallyEqual(lItem, rItem)) {
        merged.push(lItem);
      } else {
        params.conflicts.push(
          createConflict({
            moduleId: params.moduleId,
            moduleName: params.moduleName,
            recordKey: id,
            conflictType: 'divergent_record',
            localValue: lItem,
            remoteValue: rItem,
            description: `${params.descriptionPrefix} "${id}" possui conteúdos divergentes entre o dispositivo local e o remoto.`,
          })
        );
        merged.push(lItem);
      }
    }
  }

  return merged;
}

function mergeCustomMaterials(
  localRaw: unknown,
  remoteRaw: unknown,
  conflicts: MergeConflict[],
  warnings: string[]
): Record<string, CustomMaterialSectionLike> {
  const modName = 'Material de Estudo (Notas & Mapas Mentais)';
  const lMap = isPlainObject(localRaw) ? localRaw : {};
  const rMap = isPlainObject(remoteRaw) ? remoteRaw : {};
  const allSecIds = Array.from(new Set([...Object.keys(lMap), ...Object.keys(rMap)])).sort();
  const merged: Record<string, CustomMaterialSectionLike> = {};

  for (const secaoId of allSecIds) {
    const hasL = Object.prototype.hasOwnProperty.call(lMap, secaoId) && isPlainObject(lMap[secaoId]);
    const hasR = Object.prototype.hasOwnProperty.call(rMap, secaoId) && isPlainObject(rMap[secaoId]);

    if (hasL && !hasR) {
      merged[secaoId] = deepCloneImmutable(lMap[secaoId]);
      continue;
    }
    if (!hasL && hasR) {
      merged[secaoId] = deepCloneImmutable(rMap[secaoId]);
      continue;
    }
    if (!hasL && !hasR) continue;

    const lSec = deepCloneImmutable(lMap[secaoId]) as CustomMaterialSectionLike;
    const rSec = deepCloneImmutable(rMap[secaoId]) as CustomMaterialSectionLike;

    if (areCanonicallyEqual(lSec, rSec)) {
      merged[secaoId] = lSec;
      continue;
    }

    // 1. Notas da seção
    const lNote = typeof lSec.notes === 'string' ? lSec.notes : '';
    const rNote = typeof rSec.notes === 'string' ? rSec.notes : '';
    const lTrim = lNote.trim();
    const rTrim = rNote.trim();

    let mergedNotes: string | undefined;
    if (lTrim && !rTrim) {
      mergedNotes = lNote;
    } else if (!lTrim && rTrim) {
      mergedNotes = rNote;
    } else if (lTrim && rTrim) {
      if (lTrim === rTrim) {
        mergedNotes = lNote;
      } else {
        conflicts.push(
          createConflict({
            moduleId: 'material_estudo_custom',
            moduleName: modName,
            recordKey: `${secaoId}.notes`,
            conflictType: 'divergent_note',
            localValue: lNote,
            remoteValue: rNote,
            description: `Notas divergentes na seção "${secaoId}" de Material de Estudo.`,
          })
        );
        mergedNotes = lNote;
      }
    } else if (lSec.notes !== undefined || rSec.notes !== undefined) {
      mergedNotes = typeof lSec.notes === 'string' ? lSec.notes : rSec.notes;
    }

    // 2. Mapas mentais da seção (união por id preservando Base64 sem compressão/conversão)
    const lMaps = Array.isArray(lSec.mindMaps) ? lSec.mindMaps : [];
    const rMaps = Array.isArray(rSec.mindMaps) ? rSec.mindMaps : [];
    const lMapsById = new Map<string, MindMapItem>();
    const rMapsById = new Map<string, MindMapItem>();

    for (const m of lMaps) {
      if (isPlainObject(m) && typeof m.id === 'string' && m.id.trim()) {
        lMapsById.set(m.id, deepCloneImmutable(m) as MindMapItem);
      } else {
        warnings.push(`Mapa mental sem ID válido ignorado na seção "${secaoId}" (local).`);
      }
    }
    for (const m of rMaps) {
      if (isPlainObject(m) && typeof m.id === 'string' && m.id.trim()) {
        rMapsById.set(m.id, deepCloneImmutable(m) as MindMapItem);
      } else {
        warnings.push(`Mapa mental sem ID válido ignorado na seção "${secaoId}" (remoto).`);
      }
    }

    const allMapIds = Array.from(new Set([...lMapsById.keys(), ...rMapsById.keys()])).sort();
    const mergedMindMaps: MindMapItem[] = [];

    for (const mapId of allMapIds) {
      const lm = lMapsById.get(mapId);
      const rm = rMapsById.get(mapId);
      if (lm && !rm) {
        mergedMindMaps.push(lm);
      } else if (!lm && rm) {
        mergedMindMaps.push(rm);
      } else if (lm && rm) {
        if (areCanonicallyEqual(lm, rm)) {
          mergedMindMaps.push(lm);
        } else {
          conflicts.push(
            createConflict({
              moduleId: 'material_estudo_custom',
              moduleName: modName,
              recordKey: `${secaoId}.mindMaps.${mapId}`,
              conflictType: 'divergent_record',
              localValue: lm,
              remoteValue: rm,
              description: `Mapa mental "${mapId}" na seção "${secaoId}" possui conteúdo divergente entre local e remoto.`,
            })
          );
          mergedMindMaps.push(lm);
        }
      }
    }

    // 3. Campos extras eventuais na seção
    const extraSecFields: Record<string, unknown> = {};
    const extraSecKeys = Array.from(
      new Set([...Object.keys(lSec), ...Object.keys(rSec)])
    )
      .filter((k) => k !== 'notes' && k !== 'mindMaps')
      .sort();

    for (const k of extraSecKeys) {
      const hasLExtra = k in lSec && lSec[k] !== undefined;
      const hasRExtra = k in rSec && rSec[k] !== undefined;
      if (hasLExtra && !hasRExtra) {
        extraSecFields[k] = deepCloneImmutable(lSec[k]);
      } else if (!hasLExtra && hasRExtra) {
        extraSecFields[k] = deepCloneImmutable(rSec[k]);
      } else if (hasLExtra && hasRExtra) {
        if (areCanonicallyEqual(lSec[k], rSec[k])) {
          extraSecFields[k] = deepCloneImmutable(lSec[k]);
        } else {
          conflicts.push(
            createConflict({
              moduleId: 'material_estudo_custom',
              moduleName: modName,
              recordKey: `${secaoId}.${k}`,
              conflictType: 'divergent_unknown_field',
              localValue: lSec[k],
              remoteValue: rSec[k],
              description: `Propriedade "${k}" divergente na seção "${secaoId}" de Material de Estudo.`,
            })
          );
          extraSecFields[k] = deepCloneImmutable(lSec[k]);
        }
      }
    }

    const sectionResult: CustomMaterialSectionLike = { ...extraSecFields };
    if (mergedMindMaps.length > 0 || lSec.mindMaps !== undefined || rSec.mindMaps !== undefined) {
      sectionResult.mindMaps = mergedMindMaps;
    }
    if (mergedNotes !== undefined) {
      sectionResult.notes = mergedNotes;
    }

    merged[secaoId] = sectionResult;
  }

  return merged;
}

function mergeKeyValueMap(params: {
  moduleId: string;
  moduleName: string;
  localRaw: unknown;
  remoteRaw: unknown;
  conflicts: MergeConflict[];
  conflictType: MergeConflictType;
  treatEmptyStringAsAbsent?: boolean;
  keyPrefix?: string;
}): Record<string, any> {
  const lMap = isPlainObject(params.localRaw) ? params.localRaw : {};
  const rMap = isPlainObject(params.remoteRaw) ? params.remoteRaw : {};
  const allKeys = Array.from(new Set([...Object.keys(lMap), ...Object.keys(rMap)])).sort();
  const merged: Record<string, any> = {};

  for (const key of allKeys) {
    const lRaw = Object.prototype.hasOwnProperty.call(lMap, key) ? lMap[key] : undefined;
    const rRaw = Object.prototype.hasOwnProperty.call(rMap, key) ? rMap[key] : undefined;

    const lEmpty =
      lRaw === undefined ||
      lRaw === null ||
      (params.treatEmptyStringAsAbsent && typeof lRaw === 'string' && lRaw.trim() === '');
    const rEmpty =
      rRaw === undefined ||
      rRaw === null ||
      (params.treatEmptyStringAsAbsent && typeof rRaw === 'string' && rRaw.trim() === '');

    if (lEmpty && rEmpty) {
      if (typeof lRaw === 'string' && lRaw === '') {
        merged[key] = '';
      }
      continue;
    }
    if (!lEmpty && rEmpty) {
      merged[key] = deepCloneImmutable(lRaw);
      continue;
    }
    if (lEmpty && !rEmpty) {
      merged[key] = deepCloneImmutable(rRaw);
      continue;
    }

    if (areCanonicallyEqual(lRaw, rRaw)) {
      merged[key] = deepCloneImmutable(lRaw);
    } else {
      const recordKey = params.keyPrefix ? `${params.keyPrefix}.${key}` : key;
      params.conflicts.push(
        createConflict({
          moduleId: params.moduleId,
          moduleName: params.moduleName,
          recordKey,
          conflictType: params.conflictType,
          localValue: lRaw,
          remoteValue: rRaw,
          description: `Chave "${recordKey}" em ${params.moduleName} possui valores divergentes entre o dispositivo local e o remoto.`,
        })
      );
      merged[key] = deepCloneImmutable(lRaw);
    }
  }

  return merged;
}

function mergeUniqueStringArray(localRaw: unknown, remoteRaw: unknown): string[] {
  const lArr = Array.isArray(localRaw) ? localRaw : [];
  const rArr = Array.isArray(remoteRaw) ? remoteRaw : [];
  const unique = new Set<string>();
  for (const item of [...lArr, ...rArr]) {
    if (typeof item === 'string' && item.trim() !== '') {
      unique.add(item);
    }
  }
  return Array.from(unique).sort();
}

function collectExtraStorageKeys(payload: CompleteBackupPayload): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  const localMap = payload.data.localStorage || {};
  const otherMap = isPlainObject(payload.data.otherStorageKeys) ? payload.data.otherStorageKeys : {};

  for (const [k, v] of Object.entries(otherMap)) {
    if (EXCLUDED_STORAGE_KEYS.has(k) || REGISTERED_KEY_TO_MODULE.has(k)) continue;
    extras[k] = deepCloneImmutable(v);
  }
  for (const [k, v] of Object.entries(localMap)) {
    if (EXCLUDED_STORAGE_KEYS.has(k) || REGISTERED_KEY_TO_MODULE.has(k)) continue;
    extras[k] = deepCloneImmutable(v);
  }
  return extras;
}

export async function mergeBackupPayloads(
  localPayload: CompleteBackupPayload,
  remotePayload: CompleteBackupPayload
): Promise<MergeBackupResult> {
  const validLocal = await assertCompatibleV23Payload(localPayload, 'local');
  const validRemote = await assertCompatibleV23Payload(remotePayload, 'remoto');

  const conflicts: MergeConflict[] = [];
  const warnings: string[] = [];

  const localExtract = new Map<string, { presentInLocalStorage: boolean; value: unknown }>();
  const remoteExtract = new Map<string, { presentInLocalStorage: boolean; value: unknown }>();

  for (const mod of BACKUP_MODULES_REGISTRY) {
    localExtract.set(mod.id, extractModuleValue(validLocal, mod));
    remoteExtract.set(mod.id, extractModuleValue(validRemote, mod));
  }

  const mergedModuleValues = new Map<string, unknown>();

  // 1. Foco & Pomodoro Logs
  mergedModuleValues.set(
    'foco_logs',
    mergeFocusLogs(
      localExtract.get('foco_logs')?.value,
      remoteExtract.get('foco_logs')?.value,
      conflicts,
      warnings
    )
  );

  // 2. Pomodoro Ativo
  mergedModuleValues.set(
    'pomodoro_ativo',
    mergeSingleObjectState<PomodoroActiveState>({
      moduleId: 'pomodoro_ativo',
      moduleName: 'Cronômetro Ativo (Checkpoint)',
      recordKey: 'active_state',
      localValue: localExtract.get('pomodoro_ativo')?.value,
      remoteValue: remoteExtract.get('pomodoro_ativo')?.value,
      conflicts,
      description:
        'Cronômetro Pomodoro ativo diverge entre o dispositivo local e o remoto.',
    })
  );

  // 3. Ponteiro de Retomada de Estudo
  mergedModuleValues.set(
    'retomada_estudo',
    mergeSingleObjectState<StudyResumeState>({
      moduleId: 'retomada_estudo',
      moduleName: 'Ponteiro de Retomada de Estudo',
      recordKey: 'resume_state',
      localValue: localExtract.get('retomada_estudo')?.value,
      remoteValue: remoteExtract.get('retomada_estudo')?.value,
      conflicts,
      description:
        'Estado de retomada de estudo diverge entre o dispositivo local e o remoto.',
    })
  );

  // 4. Edital Verticalizado
  mergedModuleValues.set(
    'edital_verticalizado',
    mergeVerticalSyllabus(
      localExtract.get('edital_verticalizado')?.value,
      remoteExtract.get('edital_verticalizado')?.value,
      conflicts,
      warnings
    )
  );

  // 5. Caderno de Erros
  const mergedErrors = mergeByIdArray<ErrorEntry>({
    moduleId: 'caderno_erros',
    moduleName: 'Caderno de Erros',
    localRaw: localExtract.get('caderno_erros')?.value,
    remoteRaw: remoteExtract.get('caderno_erros')?.value,
    conflicts,
    warnings,
    descriptionPrefix: 'Registro do Caderno de Erros',
  });
  mergedModuleValues.set('caderno_erros', mergedErrors);

  // 6. Caderno de Erros — Áreas Personalizadas
  mergedModuleValues.set(
    'caderno_areas_custom',
    mergeKeyValueMap({
      moduleId: 'caderno_areas_custom',
      moduleName: 'Caderno de Erros (Áreas Personalizadas)',
      localRaw: localExtract.get('caderno_areas_custom')?.value,
      remoteRaw: remoteExtract.get('caderno_areas_custom')?.value,
      conflicts,
      conflictType: 'divergent_record',
    })
  );

  // 7. Caderno de Erros — Simulador
  const lSim = localExtract.get('caderno_simulador')?.value;
  const rSim = remoteExtract.get('caderno_simulador')?.value;
  if (!isPlainObject(lSim) && !isPlainObject(rSim)) {
    mergedModuleValues.set('caderno_simulador', null);
  } else if (isPlainObject(lSim) && !isPlainObject(rSim)) {
    mergedModuleValues.set('caderno_simulador', deepCloneImmutable(lSim));
  } else if (!isPlainObject(lSim) && isPlainObject(rSim)) {
    mergedModuleValues.set('caderno_simulador', deepCloneImmutable(rSim));
  } else if (areCanonicallyEqual(lSim, rSim)) {
    mergedModuleValues.set('caderno_simulador', deepCloneImmutable(lSim));
  } else {
    conflicts.push(
      createConflict({
        moduleId: 'caderno_simulador',
        moduleName: 'Simulador de Acertos (Caderno)',
        recordKey: 'simulator_state',
        conflictType: 'divergent_setting',
        localValue: lSim,
        remoteValue: rSim,
        description:
          'Estado do simulador de acertos diverge entre o dispositivo local e o remoto.',
      })
    );
    mergedModuleValues.set('caderno_simulador', deepCloneImmutable(lSim));
  }

  // 8. Caderno de Erros — Flag de Personalização
  const lFlag = normalizeEmptySetting(localExtract.get('caderno_erros_flag')?.value);
  const rFlag = normalizeEmptySetting(remoteExtract.get('caderno_erros_flag')?.value);
  if (lFlag === null && rFlag === null) {
    mergedModuleValues.set('caderno_erros_flag', mergedErrors.length > 0 ? 'true' : null);
  } else if (lFlag !== null && rFlag === null) {
    mergedModuleValues.set('caderno_erros_flag', lFlag);
  } else if (lFlag === null && rFlag !== null) {
    mergedModuleValues.set('caderno_erros_flag', rFlag);
  } else if (lFlag === rFlag) {
    mergedModuleValues.set('caderno_erros_flag', lFlag);
  } else {
    conflicts.push(
      createConflict({
        moduleId: 'caderno_erros_flag',
        moduleName: 'Caderno de Erros (Flag de Personalização)',
        recordKey: STORAGE_KEYS.ERROR_NOTEBOOK_CUSTOMIZED,
        conflictType: 'divergent_setting',
        localValue: lFlag,
        remoteValue: rFlag,
        description:
          'Flag de personalização do Caderno de Erros diverge entre local e remoto.',
      })
    );
    mergedModuleValues.set('caderno_erros_flag', lFlag);
  }

  // 9. Materiais de Estudo Customizados (Notas + Mapas Mentais com Base64 preservado)
  mergedModuleValues.set(
    'material_estudo_custom',
    mergeCustomMaterials(
      localExtract.get('material_estudo_custom')?.value,
      remoteExtract.get('material_estudo_custom')?.value,
      conflicts,
      warnings
    )
  );

  // 10. Links e Materiais de Estudo
  mergedModuleValues.set(
    'material_links',
    mergeByIdArray<MaterialLinkItem>({
      moduleId: 'material_links',
      moduleName: 'Links e Materiais de Estudo',
      localRaw: localExtract.get('material_links')?.value,
      remoteRaw: remoteExtract.get('material_links')?.value,
      conflicts,
      warnings,
      descriptionPrefix: 'Link de material',
    })
  );

  // 11. Cronograma & Ciclos (Anotações por Bloco)
  mergedModuleValues.set(
    'cronograma_notas',
    mergeKeyValueMap({
      moduleId: 'cronograma_notas',
      moduleName: 'Cronograma & Ciclos (Anotações por Bloco)',
      localRaw: localExtract.get('cronograma_notas')?.value,
      remoteRaw: remoteExtract.get('cronograma_notas')?.value,
      conflicts,
      conflictType: 'divergent_note',
      treatEmptyStringAsAbsent: true,
    })
  );

  // 12. Módulos Legados
  mergedModuleValues.set(
    'legado_completed_days',
    mergeUniqueStringArray(
      localExtract.get('legado_completed_days')?.value,
      remoteExtract.get('legado_completed_days')?.value
    )
  );
  mergedModuleValues.set(
    'legado_completed_blocks',
    mergeUniqueStringArray(
      localExtract.get('legado_completed_blocks')?.value,
      remoteExtract.get('legado_completed_blocks')?.value
    )
  );
  mergedModuleValues.set(
    'legado_banca_notes',
    mergeKeyValueMap({
      moduleId: 'legado_banca_notes',
      moduleName: 'Legado (Notas da Banca)',
      localRaw: localExtract.get('legado_banca_notes')?.value,
      remoteRaw: remoteExtract.get('legado_banca_notes')?.value,
      conflicts,
      conflictType: 'divergent_note',
      treatEmptyStringAsAbsent: true,
    })
  );

  // 13. Configurações RawString
  const rawSettingModuleIds = [
    'calendario_data',
    'edital_filtro_macro',
    'edital_filtro_origem',
    'edital_filtro_prioridade',
    'edital_filtro_status',
    'material_modulo_ativo',
    'navegacao_aba_ativa',
  ] as const;

  for (const modId of rawSettingModuleIds) {
    const mod = BACKUP_MODULES_REGISTRY.find((m) => m.id === modId)!;
    const lVal = normalizeEmptySetting(localExtract.get(modId)?.value);
    const rVal = normalizeEmptySetting(remoteExtract.get(modId)?.value);

    if (lVal === null && rVal === null) {
      mergedModuleValues.set(modId, null);
    } else if (lVal !== null && rVal === null) {
      mergedModuleValues.set(modId, lVal);
    } else if (lVal === null && rVal !== null) {
      mergedModuleValues.set(modId, rVal);
    } else if (lVal === rVal) {
      mergedModuleValues.set(modId, lVal);
    } else {
      conflicts.push(
        createConflict({
          moduleId: mod.id,
          moduleName: mod.moduleName,
          recordKey: mod.primaryKey,
          conflictType: 'divergent_setting',
          localValue: lVal,
          remoteValue: rVal,
          description: `Configuração "${mod.moduleName}" (${mod.primaryKey}) diverge entre o dispositivo local ("${lVal}") e o remoto ("${rVal}").`,
        })
      );
      mergedModuleValues.set(modId, lVal);
    }
  }

  // 14. Chaves extras não-registradas (transpetro_* etc.)
  const lExtras = collectExtraStorageKeys(validLocal);
  const rExtras = collectExtraStorageKeys(validRemote);
  const mergedOtherStorageKeys = mergeKeyValueMap({
    moduleId: 'other_storage_keys',
    moduleName: 'Chaves Adicionais do Aplicativo',
    localRaw: lExtras,
    remoteRaw: rExtras,
    conflicts,
    conflictType: 'divergent_extra_key',
  });

  // 15. Campos desconhecidos (data.unknownFields e unknownRootFields)
  const mergedUnknownDataFields = mergeKeyValueMap({
    moduleId: 'unknown_fields',
    moduleName: 'Campos Desconhecidos (data.unknownFields)',
    localRaw: validLocal.data.unknownFields,
    remoteRaw: validRemote.data.unknownFields,
    conflicts,
    conflictType: 'divergent_unknown_field',
    keyPrefix: 'data.unknownFields',
  });

  const mergedUnknownRootFields = mergeKeyValueMap({
    moduleId: 'unknown_fields',
    moduleName: 'Campos Desconhecidos na Raiz (unknownRootFields)',
    localRaw: validLocal.unknownRootFields,
    remoteRaw: validRemote.unknownRootFields,
    conflicts,
    conflictType: 'divergent_unknown_field',
    keyPrefix: 'unknownRootFields',
  });

  // 16. Montar estrutura completa v2.3 espelhada (localStorage, modules, settings, legacy e compatibilidade v2.2)
  const mergedLocalStorage: Record<string, unknown> = {};
  const mergedModulesData: Record<string, unknown> = {};
  const mergedSettingsData: Record<string, unknown> = {};
  const mergedLegacyData: Record<string, unknown> = {};
  const recordCounts: Record<string, number> = {};

  for (const mod of BACKUP_MODULES_REGISTRY) {
    const val = deepCloneImmutable(
      mergedModuleValues.has(mod.id) ? mergedModuleValues.get(mod.id) : mod.defaultValue()
    );
    const count = mod.countRecords(val);
    recordCounts[mod.id] = count;

    const lPresent = localExtract.get(mod.id)?.presentInLocalStorage ?? false;
    const rPresent = remoteExtract.get(mod.id)?.presentInLocalStorage ?? false;

    const shouldWriteKeyToLocalStorage = (() => {
      if (EXCLUDED_STORAGE_KEYS.has(mod.primaryKey)) return false;
      if (mod.isRawString) {
        return typeof val === 'string' && val.trim() !== '';
      }
      if (
        mod.id === 'pomodoro_ativo' ||
        mod.id === 'retomada_estudo' ||
        mod.id === 'caderno_simulador'
      ) {
        return val !== null && val !== undefined;
      }
      return lPresent || rPresent || count > 0;
    })();

    if (shouldWriteKeyToLocalStorage) {
      mergedLocalStorage[mod.primaryKey] = deepCloneImmutable(val);
    }

    if (mod.category === 'data') {
      mergedModulesData[mod.id] = val;
    } else if (mod.category === 'settings') {
      mergedSettingsData[mod.primaryKey] = val;
    } else if (mod.category === 'legacy') {
      mergedLegacyData[mod.id] = val;
    }
  }

  Object.keys(mergedOtherStorageKeys)
    .sort()
    .forEach((k) => {
      if (!EXCLUDED_STORAGE_KEYS.has(k) && !REGISTERED_KEY_TO_MODULE.has(k)) {
        mergedLocalStorage[k] = deepCloneImmutable(mergedOtherStorageKeys[k]);
      }
    });

  const registeredIds = BACKUP_MODULES_REGISTRY.map((m) => m.id);
  const extraManifestModules = Array.from(
    new Set([
      ...(validLocal.manifest?.modules || []),
      ...(validRemote.manifest?.modules || []),
    ])
  )
    .filter((id) => !registeredIds.includes(id))
    .sort();
  const manifestModules = [...registeredIds, ...extraManifestModules];

  const exportedKeys = Object.keys(mergedLocalStorage).sort();
  const unregisteredKeys = Object.keys(mergedOtherStorageKeys).sort();
  const totalRecords = Object.values(recordCounts).reduce((acc, n) => acc + n, 0);

  const now = new Date();
  const createdAt = now.toISOString();
  const createdAtFormatted = now.toLocaleString('pt-BR');

  const calendarSelectedDate =
    typeof mergedSettingsData[STORAGE_KEYS.CALENDAR_SELECTED_DATE] === 'string' &&
    String(mergedSettingsData[STORAGE_KEYS.CALENDAR_SELECTED_DATE]).trim()
      ? String(mergedSettingsData[STORAGE_KEYS.CALENDAR_SELECTED_DATE]).trim()
      : undefined;

  const initialManifest: CompleteBackupManifest = {
    modules: manifestModules,
    registeredModules: registeredIds,
    storageSources: ['localStorage', 'sessionStorage', 'indexedDB'],
    exportedKeys,
    unregisteredKeys,
    recordCounts,
    totalRecords,
    validation: {
      valid: true,
      complete: false,
      warnings: Array.from(new Set(warnings)),
      errors: [],
    },
  };

  const mergedPayload: CompleteBackupPayload = {
    version: BACKUP_SCHEMA_VERSION,
    app: BACKUP_APP_NAME,
    exportTimestamp: createdAt,
    exportDateFormatted: createdAtFormatted,
    metadata: {
      application: BACKUP_APP_NAME,
      backupVersion: BACKUP_SCHEMA_VERSION,
      createdAt,
      createdAtFormatted,
      applicationVersion:
        validLocal.metadata?.applicationVersion ||
        validRemote.metadata?.applicationVersion ||
        '2027.1',
      format: 'complete-backup',
      complete: false,
    },
    manifest: initialManifest,
    data: {
      localStorage: mergedLocalStorage,
      sessionStorage: {},
      indexedDB: {},
      modules: mergedModulesData,
      settings: mergedSettingsData,
      legacy: mergedLegacyData,
      ...(Object.keys(mergedUnknownDataFields).length > 0
        ? { unknownFields: mergedUnknownDataFields }
        : {}),
      completedDays: deepCloneImmutable(mergedLegacyData.legado_completed_days as string[]),
      completedBlocks: deepCloneImmutable(mergedLegacyData.legado_completed_blocks as string[]),
      errorNotebook: deepCloneImmutable(mergedModulesData.caderno_erros as any[]),
      verticalSyllabusProgress: deepCloneImmutable(
        mergedModulesData.edital_verticalizado as Record<string, any>
      ),
      customMaterials: deepCloneImmutable(
        mergedModulesData.material_estudo_custom as Record<string, any>
      ),
      materialLinks: deepCloneImmutable(mergedModulesData.material_links as any[]),
      scheduleDayNotes: deepCloneImmutable(
        mergedModulesData.cronograma_notas as Record<string, string>
      ),
      bancaNotes: deepCloneImmutable(mergedLegacyData.legado_banca_notes as Record<string, any>),
      pomodoroFocusLogs: deepCloneImmutable(mergedModulesData.foco_logs as any[]),
      pomodoroActiveState: deepCloneImmutable(mergedModulesData.pomodoro_ativo ?? null),
      studyResumeState: deepCloneImmutable(mergedModulesData.retomada_estudo ?? null),
      calendarSelectedDate,
      otherStorageKeys: mergedOtherStorageKeys,
    },
    ...(Object.keys(mergedUnknownRootFields).length > 0
      ? { unknownRootFields: mergedUnknownRootFields }
      : {}),
  };

  // 17. Recalcular SHA-256 + syncDigest + sizeBytes e validar estrutura final
  const canonical = buildIntegrityCanonicalTarget(mergedPayload);
  const sha256 = await computeSha256Hex(canonical);
  const syncDigest = computeSyncDigest(canonical);

  mergedPayload.integrity = {
    algorithm: 'SHA-256',
    sha256,
    syncDigest,
  };

  const validationReport = validateBackupPayloadStructure(
    mergedPayload,
    recordCounts,
    exportedKeys.length
  );

  mergedPayload.metadata.complete = validationReport.complete;
  mergedPayload.manifest.validation = {
    valid: validationReport.valid,
    complete: validationReport.complete,
    warnings: Array.from(new Set([...warnings, ...validationReport.warnings])),
    errors: validationReport.errors,
  };

  const serializedJson = JSON.stringify(mergedPayload, null, 2);
  const sizeBytes =
    typeof Blob !== 'undefined'
      ? new Blob([serializedJson]).size
      : new TextEncoder().encode(serializedJson).byteLength;
  mergedPayload.integrity.sizeBytes = sizeBytes;

  const canApply =
    conflicts.length === 0 && validationReport.valid && validationReport.complete;

  if (conflicts.length > 0) {
    warnings.push(
      `Mesclagem bloqueada: ${conflicts.length} conflito(s) pendente(s) de resolução antes de aplicar.`
    );
  }

  return {
    payload: mergedPayload,
    conflicts,
    warnings: Array.from(new Set(warnings)),
    canApply,
  };
}
