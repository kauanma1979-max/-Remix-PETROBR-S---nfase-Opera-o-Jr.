/**
 * Motor Puro, Determinístico, Imutável e Tipado de Mesclagem de Três Vias (v2.3)
 *
 * Compara:
 * - BASE: último estado sincronizado confirmado (ou null/undefined na ausência de BASE)
 * - LOCAL: estado atual deste dispositivo
 * - REMOTO: estado vindo do repositório remoto
 *
 * Política aplicada (Regras A–G):
 * - A: Somente LOCAL mudou -> preserva LOCAL
 * - B: Somente REMOTO mudou -> preserva REMOTO
 * - C: LOCAL e REMOTO fizeram a mesma alteração -> converge automaticamente
 * - D: LOCAL e REMOTO alteraram campos diferentes -> mescla campo a campo automaticamente
 * - E: Um lado excluiu e o outro não alterou -> respeita a exclusão
 * - F: Um lado excluiu e o outro modificou -> gera conflito bloqueante para decisão humana
 * - G: Sem BASE -> união conservadora (ausência não significa exclusão; divergências irreconciliáveis geram conflito)
 *
 * Garantias:
 * - Nunca prioriza automaticamente o dispositivo mais recente
 * - Não grava em IndexedDB, localStorage ou Google Drive
 * - Preserva Base64 bit a bit e campos desconhecidos permitidos
 * - Recalcula manifesto, contagens e checksum SHA-256 somente após montar o resultado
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

export type ThreeWayConflictType =
  | 'divergent_field'
  | 'divergent_record'
  | 'divergent_note'
  | 'divergent_state'
  | 'divergent_setting'
  | 'divergent_unknown_field'
  | 'divergent_extra_key'
  | 'local_deleted_remote_modified'
  | 'remote_deleted_local_modified'
  | 'duplicate_id_divergence'
  | 'invalid_record_identity';

export interface ThreeWayConflict {
  id: string;
  moduleId: string;
  moduleName: string;
  recordKey: string;
  field: string;
  conflictType: ThreeWayConflictType;
  baseValue: unknown;
  localValue: unknown;
  remoteValue: unknown;
  autoResolvable: boolean;
  reason: string;
}

export type ThreeWayDiagnosticSeverity = 'info' | 'warning' | 'error';

export interface ThreeWayDiagnostic {
  id: string;
  severity: ThreeWayDiagnosticSeverity;
  moduleId: string;
  recordKey?: string;
  field?: string;
  code: string;
  message: string;
}

export interface ThreeWayMergeResult {
  hasBase: boolean;
  canApply: boolean;
  /** Payload v2.3 completo e verificado quando seguro (`canApply === true`); `null` quando bloqueado por conflitos. */
  payload: CompleteBackupPayload | null;
  /** Estrutura v2.3 montada com resoluções automáticas para inspeção/diagnóstico (nunca aplicável quando `canApply === false`). */
  candidatePayload: CompleteBackupPayload;
  conflicts: ThreeWayConflict[];
  diagnostics: ThreeWayDiagnostic[];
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

const ABSENT = Symbol('ABSENT');
type MaybeAbsent<T = unknown> = T | typeof ABSENT;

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
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return Object.is(a, b);
  }
  return canonicalStringify(a) === canonicalStringify(b);
}

function maybeAbsentEqual(a: MaybeAbsent, b: MaybeAbsent): boolean {
  if (a === ABSENT && b === ABSENT) return true;
  if (a === ABSENT || b === ABSENT) return false;
  return areCanonicallyEqual(a, b);
}

function toPublicValue(val: MaybeAbsent): unknown {
  return val === ABSENT ? undefined : deepCloneImmutable(val);
}

function sanitizeCounter(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

function normalizeEmptySetting(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const str = typeof value === 'string' ? value : String(value);
  return str.trim() === '' ? null : str;
}

function pushDiagnostic(
  diagnostics: ThreeWayDiagnostic[],
  params: Omit<ThreeWayDiagnostic, 'id'>
): void {
  const keyPart = params.recordKey ? `::${params.recordKey}` : '';
  const fieldPart = params.field ? `::${params.field}` : '';
  diagnostics.push({
    id: `${params.code}::${params.moduleId}${keyPart}${fieldPart}::${diagnostics.length}`,
    ...params,
  });
}

function pushConflict(
  conflicts: ThreeWayConflict[],
  params: Omit<ThreeWayConflict, 'id'>
): void {
  conflicts.push({
    id: `${params.moduleId}::${params.recordKey}::${params.field}::${params.conflictType}`,
    moduleId: params.moduleId,
    moduleName: params.moduleName,
    recordKey: params.recordKey,
    field: params.field,
    conflictType: params.conflictType,
    baseValue: params.baseValue === undefined ? undefined : deepCloneImmutable(params.baseValue),
    localValue: params.localValue === undefined ? undefined : deepCloneImmutable(params.localValue),
    remoteValue:
      params.remoteValue === undefined ? undefined : deepCloneImmutable(params.remoteValue),
    autoResolvable: params.autoResolvable,
    reason: params.reason,
  });
}

async function assertCompatibleV23Payload(
  payload: unknown,
  sideLabel: 'base' | 'local' | 'remoto'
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

  return deepCloneImmutable(typed);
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

/**
 * Resolve um valor atômico (ou campo único) aplicando exatamente as regras A–G.
 */
function resolveAtomicThreeWay(params: {
  hasBase: boolean;
  baseVal: MaybeAbsent;
  localVal: MaybeAbsent;
  remoteVal: MaybeAbsent;
  moduleId: string;
  moduleName: string;
  recordKey: string;
  field: string;
  conflictType: ThreeWayConflictType;
  conflicts: ThreeWayConflict[];
  treatEmptyStringAsAbsentWithoutBase?: boolean;
}): MaybeAbsent {
  const { hasBase, baseVal, localVal, remoteVal } = params;

  if (hasBase) {
    const lChanged = !maybeAbsentEqual(localVal, baseVal);
    const rChanged = !maybeAbsentEqual(remoteVal, baseVal);

    if (!lChanged && !rChanged) {
      return baseVal === ABSENT ? ABSENT : deepCloneImmutable(baseVal);
    }
    if (lChanged && !rChanged) {
      return localVal === ABSENT ? ABSENT : deepCloneImmutable(localVal);
    }
    if (!lChanged && rChanged) {
      return remoteVal === ABSENT ? ABSENT : deepCloneImmutable(remoteVal);
    }
    if (maybeAbsentEqual(localVal, remoteVal)) {
      return localVal === ABSENT ? ABSENT : deepCloneImmutable(localVal);
    }

    // Ambos mudaram de maneira divergente
    if (localVal === ABSENT && remoteVal !== ABSENT) {
      pushConflict(params.conflicts, {
        moduleId: params.moduleId,
        moduleName: params.moduleName,
        recordKey: params.recordKey,
        field: params.field,
        conflictType: 'local_deleted_remote_modified',
        baseValue: toPublicValue(baseVal),
        localValue: undefined,
        remoteValue: toPublicValue(remoteVal),
        autoResolvable: false,
        reason: `Campo/registro "${params.recordKey}.${params.field}" foi removido no dispositivo LOCAL, mas modificado no REMOTO em relação à BASE.`,
      });
      return deepCloneImmutable(remoteVal);
    }

    if (remoteVal === ABSENT && localVal !== ABSENT) {
      pushConflict(params.conflicts, {
        moduleId: params.moduleId,
        moduleName: params.moduleName,
        recordKey: params.recordKey,
        field: params.field,
        conflictType: 'remote_deleted_local_modified',
        baseValue: toPublicValue(baseVal),
        localValue: toPublicValue(localVal),
        remoteValue: undefined,
        autoResolvable: false,
        reason: `Campo/registro "${params.recordKey}.${params.field}" foi removido no REMOTO, mas modificado no dispositivo LOCAL em relação à BASE.`,
      });
      return deepCloneImmutable(localVal);
    }

    pushConflict(params.conflicts, {
      moduleId: params.moduleId,
      moduleName: params.moduleName,
      recordKey: params.recordKey,
      field: params.field,
      conflictType: params.conflictType,
      baseValue: toPublicValue(baseVal),
      localValue: toPublicValue(localVal),
      remoteValue: toPublicValue(remoteVal),
      autoResolvable: false,
      reason: `Alterações concorrentes e incompatíveis no campo "${params.field}" de "${params.recordKey}" em ${params.moduleName}.`,
    });
    return deepCloneImmutable(localVal);
  }

  // Sem BASE (Regra G — união conservadora)
  if (localVal !== ABSENT && remoteVal === ABSENT) {
    return deepCloneImmutable(localVal);
  }
  if (localVal === ABSENT && remoteVal !== ABSENT) {
    return deepCloneImmutable(remoteVal);
  }
  if (localVal === ABSENT && remoteVal === ABSENT) {
    return ABSENT;
  }
  if (maybeAbsentEqual(localVal, remoteVal)) {
    return deepCloneImmutable(localVal);
  }

  if (params.treatEmptyStringAsAbsentWithoutBase) {
    const lEmptyStr = typeof localVal === 'string' && localVal === '';
    const rEmptyStr = typeof remoteVal === 'string' && remoteVal === '';
    if (lEmptyStr && !rEmptyStr) return deepCloneImmutable(remoteVal);
    if (!lEmptyStr && rEmptyStr) return deepCloneImmutable(localVal);
  }

  pushConflict(params.conflicts, {
    moduleId: params.moduleId,
    moduleName: params.moduleName,
    recordKey: params.recordKey,
    field: params.field,
    conflictType: params.conflictType,
    baseValue: undefined,
    localValue: toPublicValue(localVal),
    remoteValue: toPublicValue(remoteVal),
    autoResolvable: false,
    reason: `Sem BASE de referência: "${params.recordKey}.${params.field}" possui valores divergentes entre LOCAL e REMOTO.`,
  });
  return deepCloneImmutable(localVal);
}

/**
 * Mescla campo a campo dois/três objetos planos usando regras A–G.
 */
function mergeObjectFieldsThreeWay<T extends Record<string, any>>(params: {
  hasBase: boolean;
  baseObj: MaybeAbsent<Record<string, any>>;
  localObj: Record<string, any>;
  remoteObj: Record<string, any>;
  moduleId: string;
  moduleName: string;
  recordKey: string;
  defaultConflictType?: ThreeWayConflictType;
  recursivePlainObjects?: boolean;
  treatEmptyStringAsAbsentWithoutBaseFields?: Set<string>;
  conflicts: ThreeWayConflict[];
  diagnostics: ThreeWayDiagnostic[];
  fieldPrefix?: string;
}): T {
  const bObj = params.baseObj === ABSENT || !isPlainObject(params.baseObj) ? null : params.baseObj;
  const allKeys = Array.from(
    new Set([
      ...(bObj ? Object.keys(bObj) : []),
      ...Object.keys(params.localObj),
      ...Object.keys(params.remoteObj),
    ])
  ).sort();

  const merged: Record<string, any> = {};

  for (const key of allKeys) {
    const bVal: MaybeAbsent =
      params.hasBase &&
      bObj &&
      Object.prototype.hasOwnProperty.call(bObj, key) &&
      bObj[key] !== undefined
        ? bObj[key]
        : ABSENT;
    const lVal: MaybeAbsent =
      Object.prototype.hasOwnProperty.call(params.localObj, key) &&
      params.localObj[key] !== undefined
        ? params.localObj[key]
        : ABSENT;
    const rVal: MaybeAbsent =
      Object.prototype.hasOwnProperty.call(params.remoteObj, key) &&
      params.remoteObj[key] !== undefined
        ? params.remoteObj[key]
        : ABSENT;

    const fieldPath = params.fieldPrefix ? `${params.fieldPrefix}.${key}` : key;

    if (
      params.recursivePlainObjects &&
      isPlainObject(lVal) &&
      isPlainObject(rVal) &&
      (!params.hasBase || bVal === ABSENT || isPlainObject(bVal))
    ) {
      if (params.hasBase && bVal !== ABSENT) {
        const lChanged = !areCanonicallyEqual(lVal, bVal);
        const rChanged = !areCanonicallyEqual(rVal, bVal);
        if (!lChanged && !rChanged) {
          merged[key] = deepCloneImmutable(bVal);
          continue;
        }
        if (lChanged && !rChanged) {
          merged[key] = deepCloneImmutable(lVal);
          continue;
        }
        if (!lChanged && rChanged) {
          merged[key] = deepCloneImmutable(rVal);
          continue;
        }
      }
      if (areCanonicallyEqual(lVal, rVal)) {
        merged[key] = deepCloneImmutable(lVal);
        continue;
      }
      merged[key] = mergeObjectFieldsThreeWay({
        hasBase: params.hasBase && bVal !== ABSENT,
        baseObj: params.hasBase && bVal !== ABSENT ? bVal : ABSENT,
        localObj: lVal,
        remoteObj: rVal,
        moduleId: params.moduleId,
        moduleName: params.moduleName,
        recordKey: params.recordKey,
        defaultConflictType: params.defaultConflictType,
        recursivePlainObjects: true,
        conflicts: params.conflicts,
        diagnostics: params.diagnostics,
        fieldPrefix: fieldPath,
      });
      continue;
    }

    const resolved = resolveAtomicThreeWay({
      hasBase: params.hasBase,
      baseVal: bVal,
      localVal: lVal,
      remoteVal: rVal,
      moduleId: params.moduleId,
      moduleName: params.moduleName,
      recordKey: params.recordKey,
      field: fieldPath,
      conflictType: params.defaultConflictType ?? 'divergent_field',
      conflicts: params.conflicts,
      treatEmptyStringAsAbsentWithoutBase:
        params.treatEmptyStringAsAbsentWithoutBaseFields?.has(key) ?? false,
    });

    if (resolved !== ABSENT) {
      merged[key] = resolved;
    }
  }

  return merged as T;
}

interface IndexedRecords<T extends Record<string, any>> {
  byId: Map<string, T>;
  divergentDuplicateIds: Map<string, T[]>;
  invalidCount: number;
}

function indexRecordsById<T extends Record<string, any>>(params: {
  rawList: unknown;
  side: 'base' | 'local' | 'remote';
  moduleId: string;
  moduleName: string;
  recordKeyPrefix?: string;
  diagnostics: ThreeWayDiagnostic[];
  conflicts: ThreeWayConflict[];
}): IndexedRecords<T> {
  const byId = new Map<string, T>();
  const divergentDuplicateIds = new Map<string, T[]>();
  let invalidCount = 0;

  if (!Array.isArray(params.rawList)) {
    return { byId, divergentDuplicateIds, invalidCount };
  }

  for (let idx = 0; idx < params.rawList.length; idx++) {
    const raw = params.rawList[idx];
    if (!isPlainObject(raw) || typeof raw.id !== 'string' || raw.id.trim() === '') {
      invalidCount += 1;
      const recKey = params.recordKeyPrefix
        ? `${params.recordKeyPrefix}.index[${idx}]`
        : `index[${idx}]`;
      pushDiagnostic(params.diagnostics, {
        severity: 'error',
        moduleId: params.moduleId,
        recordKey: recKey,
        field: 'id',
        code: 'missing_record_identifier',
        message: `Registro sem identificador "id" válido encontrado em ${params.moduleName} (${params.side}, índice ${idx}).`,
      });
      pushConflict(params.conflicts, {
        moduleId: params.moduleId,
        moduleName: params.moduleName,
        recordKey: recKey,
        field: 'id',
        conflictType: 'invalid_record_identity',
        baseValue: params.side === 'base' ? raw : undefined,
        localValue: params.side === 'local' ? raw : undefined,
        remoteValue: params.side === 'remote' ? raw : undefined,
        autoResolvable: false,
        reason: `Registro no índice ${idx} de ${params.moduleName} (${params.side}) não possui identificador "id" válido e não pode ser mesclado automaticamente com segurança.`,
      });
      continue;
    }

    const cloned = deepCloneImmutable(raw) as T;
    const id = cloned.id;
    const existing = byId.get(id);

    if (!existing) {
      byId.set(id, cloned);
      continue;
    }

    if (areCanonicallyEqual(existing, cloned)) {
      pushDiagnostic(params.diagnostics, {
        severity: 'warning',
        moduleId: params.moduleId,
        recordKey: params.recordKeyPrefix ? `${params.recordKeyPrefix}.${id}` : id,
        code: 'duplicate_identical_id',
        message: `ID duplicado idêntico "${id}" deduplicado dentro do snapshot ${params.side} em ${params.moduleName}.`,
      });
      continue;
    }

    // Nunca sobrescrever silenciosamente duplicatas divergentes
    const list = divergentDuplicateIds.get(id) ?? [existing];
    list.push(cloned);
    divergentDuplicateIds.set(id, list);

    pushDiagnostic(params.diagnostics, {
      severity: 'error',
      moduleId: params.moduleId,
      recordKey: params.recordKeyPrefix ? `${params.recordKeyPrefix}.${id}` : id,
      code: 'duplicate_divergent_id',
      message: `ID duplicado com conteúdo divergente "${id}" detectado dentro do snapshot ${params.side} em ${params.moduleName}.`,
    });
  }

  for (const [dupId, variants] of divergentDuplicateIds.entries()) {
    const recKey = params.recordKeyPrefix ? `${params.recordKeyPrefix}.${dupId}` : dupId;
    pushConflict(params.conflicts, {
      moduleId: params.moduleId,
      moduleName: params.moduleName,
      recordKey: recKey,
      field: '<record>',
      conflictType: 'duplicate_id_divergence',
      baseValue: params.side === 'base' ? variants : undefined,
      localValue: params.side === 'local' ? variants : undefined,
      remoteValue: params.side === 'remote' ? variants : undefined,
      autoResolvable: false,
      reason: `Múltiplos registros divergentes compartilham o mesmo ID "${dupId}" dentro do backup ${params.side} em ${params.moduleName}.`,
    });
  }

  return { byId, divergentDuplicateIds, invalidCount };
}

function mergeByIdArrayThreeWay<T extends Record<string, any> & { id: string }>(params: {
  moduleId: string;
  moduleName: string;
  hasBase: boolean;
  baseRaw: unknown;
  localRaw: unknown;
  remoteRaw: unknown;
  conflicts: ThreeWayConflict[];
  diagnostics: ThreeWayDiagnostic[];
  recordKeyPrefix?: string;
  treatEmptyStringAsAbsentWithoutBaseFields?: Set<string>;
  sortResult?: (a: T, b: T) => number;
}): T[] {
  const bIndexed = params.hasBase
    ? indexRecordsById<T>({
        rawList: params.baseRaw,
        side: 'base',
        moduleId: params.moduleId,
        moduleName: params.moduleName,
        recordKeyPrefix: params.recordKeyPrefix,
        diagnostics: params.diagnostics,
        conflicts: params.conflicts,
      })
    : { byId: new Map<string, T>(), divergentDuplicateIds: new Map<string, T[]>(), invalidCount: 0 };

  const lIndexed = indexRecordsById<T>({
    rawList: params.localRaw,
    side: 'local',
    moduleId: params.moduleId,
    moduleName: params.moduleName,
    recordKeyPrefix: params.recordKeyPrefix,
    diagnostics: params.diagnostics,
    conflicts: params.conflicts,
  });

  const rIndexed = indexRecordsById<T>({
    rawList: params.remoteRaw,
    side: 'remote',
    moduleId: params.moduleId,
    moduleName: params.moduleName,
    recordKeyPrefix: params.recordKeyPrefix,
    diagnostics: params.diagnostics,
    conflicts: params.conflicts,
  });

  const allIds = Array.from(
    new Set([
      ...bIndexed.byId.keys(),
      ...lIndexed.byId.keys(),
      ...rIndexed.byId.keys(),
    ])
  ).sort();

  const merged: T[] = [];

  for (const id of allIds) {
    const recKey = params.recordKeyPrefix ? `${params.recordKeyPrefix}.${id}` : id;
    const bItem = bIndexed.byId.get(id);
    const lItem = lIndexed.byId.get(id);
    const rItem = rIndexed.byId.get(id);

    // Se algum lado teve duplicata divergente para este ID, já há conflito bloqueante registrado
    if (
      bIndexed.divergentDuplicateIds.has(id) ||
      lIndexed.divergentDuplicateIds.has(id) ||
      rIndexed.divergentDuplicateIds.has(id)
    ) {
      if (lItem) merged.push(lItem);
      else if (rItem) merged.push(rItem);
      continue;
    }

    if (params.hasBase) {
      if (!bItem) {
        // Não existia na BASE
        if (lItem && !rItem) {
          merged.push(lItem);
        } else if (!lItem && rItem) {
          merged.push(rItem);
        } else if (lItem && rItem) {
          if (areCanonicallyEqual(lItem, rItem)) {
            merged.push(lItem);
          } else {
            merged.push(
              mergeObjectFieldsThreeWay<T>({
                hasBase: false,
                baseObj: ABSENT,
                localObj: lItem,
                remoteObj: rItem,
                moduleId: params.moduleId,
                moduleName: params.moduleName,
                recordKey: recKey,
                treatEmptyStringAsAbsentWithoutBaseFields:
                  params.treatEmptyStringAsAbsentWithoutBaseFields,
                conflicts: params.conflicts,
                diagnostics: params.diagnostics,
              })
            );
          }
        }
        continue;
      }

      // Existia na BASE
      if (!lItem && !rItem) {
        // Ambos excluíram -> respeita exclusão
        continue;
      }

      if (!lItem && rItem) {
        if (areCanonicallyEqual(bItem, rItem)) {
          // Regra E: LOCAL excluiu e REMOTO não alterou
          pushDiagnostic(params.diagnostics, {
            severity: 'info',
            moduleId: params.moduleId,
            recordKey: recKey,
            code: 'local_deletion_applied',
            message: `Exclusão LOCAL de "${recKey}" em ${params.moduleName} aplicada (REMOTO inalterado em relação à BASE).`,
          });
        } else {
          // Regra F: LOCAL excluiu, REMOTO modificou
          pushConflict(params.conflicts, {
            moduleId: params.moduleId,
            moduleName: params.moduleName,
            recordKey: recKey,
            field: '<record>',
            conflictType: 'local_deleted_remote_modified',
            baseValue: bItem,
            localValue: undefined,
            remoteValue: rItem,
            autoResolvable: false,
            reason: `Registro "${recKey}" em ${params.moduleName} foi excluído no dispositivo LOCAL, mas modificado no REMOTO após a última BASE.`,
          });
          merged.push(rItem);
        }
        continue;
      }

      if (lItem && !rItem) {
        if (areCanonicallyEqual(bItem, lItem)) {
          // Regra E: REMOTO excluiu e LOCAL não alterou
          pushDiagnostic(params.diagnostics, {
            severity: 'info',
            moduleId: params.moduleId,
            recordKey: recKey,
            code: 'remote_deletion_applied',
            message: `Exclusão REMOTA de "${recKey}" em ${params.moduleName} aplicada (LOCAL inalterado em relação à BASE).`,
          });
        } else {
          // Regra F: REMOTO excluiu, LOCAL modificou
          pushConflict(params.conflicts, {
            moduleId: params.moduleId,
            moduleName: params.moduleName,
            recordKey: recKey,
            field: '<record>',
            conflictType: 'remote_deleted_local_modified',
            baseValue: bItem,
            localValue: lItem,
            remoteValue: undefined,
            autoResolvable: false,
            reason: `Registro "${recKey}" em ${params.moduleName} foi excluído no REMOTO, mas modificado no dispositivo LOCAL após a última BASE.`,
          });
          merged.push(lItem);
        }
        continue;
      }

      if (lItem && rItem) {
        if (areCanonicallyEqual(lItem, rItem)) {
          merged.push(lItem);
        } else if (areCanonicallyEqual(lItem, bItem)) {
          // Regra B: somente REMOTO mudou
          merged.push(rItem);
        } else if (areCanonicallyEqual(rItem, bItem)) {
          // Regra A: somente LOCAL mudou
          merged.push(lItem);
        } else {
          // Regra D / conflito campo a campo
          merged.push(
            mergeObjectFieldsThreeWay<T>({
              hasBase: true,
              baseObj: bItem,
              localObj: lItem,
              remoteObj: rItem,
              moduleId: params.moduleId,
              moduleName: params.moduleName,
              recordKey: recKey,
              conflicts: params.conflicts,
              diagnostics: params.diagnostics,
            })
          );
        }
      }
      continue;
    }

    // Sem BASE (Regra G)
    if (lItem && !rItem) {
      merged.push(lItem);
    } else if (!lItem && rItem) {
      merged.push(rItem);
    } else if (lItem && rItem) {
      if (areCanonicallyEqual(lItem, rItem)) {
        merged.push(lItem);
      } else {
        merged.push(
          mergeObjectFieldsThreeWay<T>({
            hasBase: false,
            baseObj: ABSENT,
            localObj: lItem,
            remoteObj: rItem,
            moduleId: params.moduleId,
            moduleName: params.moduleName,
            recordKey: recKey,
            treatEmptyStringAsAbsentWithoutBaseFields:
              params.treatEmptyStringAsAbsentWithoutBaseFields,
            conflicts: params.conflicts,
            diagnostics: params.diagnostics,
          })
        );
      }
    }
  }

  if (params.sortResult) {
    return merged.sort(params.sortResult);
  }
  return merged;
}

function mergeVerticalSyllabusThreeWay(params: {
  hasBase: boolean;
  baseRaw: unknown;
  localRaw: unknown;
  remoteRaw: unknown;
  conflicts: ThreeWayConflict[];
  diagnostics: ThreeWayDiagnostic[];
}): Record<string, VerticalTopicProgressLike> {
  const moduleId = 'edital_verticalizado';
  const moduleName = 'Edital Verticalizado (Progresso)';

  const bMap = params.hasBase && isPlainObject(params.baseRaw) ? params.baseRaw : {};
  const lMap = isPlainObject(params.localRaw) ? params.localRaw : {};
  const rMap = isPlainObject(params.remoteRaw) ? params.remoteRaw : {};

  const allTopicIds = Array.from(
    new Set([
      ...(params.hasBase ? Object.keys(bMap) : []),
      ...Object.keys(lMap),
      ...Object.keys(rMap),
    ])
  ).sort();

  const merged: Record<string, VerticalTopicProgressLike> = {};
  const knownKeys = new Set([
    'teoria',
    'questoes',
    'revisao',
    'questoesFeitas',
    'questoesAcertos',
    'status',
    'notas',
  ]);

  for (const topicId of allTopicIds) {
    const hasB =
      params.hasBase &&
      Object.prototype.hasOwnProperty.call(bMap, topicId) &&
      isPlainObject(bMap[topicId]);
    const hasL =
      Object.prototype.hasOwnProperty.call(lMap, topicId) && isPlainObject(lMap[topicId]);
    const hasR =
      Object.prototype.hasOwnProperty.call(rMap, topicId) && isPlainObject(rMap[topicId]);

    const bTopic = hasB ? (deepCloneImmutable(bMap[topicId]) as VerticalTopicProgressLike) : null;
    const lTopic = hasL ? (deepCloneImmutable(lMap[topicId]) as VerticalTopicProgressLike) : null;
    const rTopic = hasR ? (deepCloneImmutable(rMap[topicId]) as VerticalTopicProgressLike) : null;

    if (params.hasBase && bTopic) {
      if (!lTopic && !rTopic) {
        continue; // Ambos removeram
      }
      if (!lTopic && rTopic) {
        if (areCanonicallyEqual(bTopic, rTopic)) {
          continue; // Regra E: LOCAL removeu/resetou, REMOTO inalterado
        }
        pushConflict(params.conflicts, {
          moduleId,
          moduleName,
          recordKey: topicId,
          field: '<record>',
          conflictType: 'local_deleted_remote_modified',
          baseValue: bTopic,
          localValue: undefined,
          remoteValue: rTopic,
          autoResolvable: false,
          reason: `Progresso do tópico "${topicId}" foi removido/resetado no LOCAL, mas alterado no REMOTO desde a BASE.`,
        });
        merged[topicId] = rTopic;
        continue;
      }
      if (lTopic && !rTopic) {
        if (areCanonicallyEqual(bTopic, lTopic)) {
          continue; // Regra E: REMOTO removeu/resetou, LOCAL inalterado
        }
        pushConflict(params.conflicts, {
          moduleId,
          moduleName,
          recordKey: topicId,
          field: '<record>',
          conflictType: 'remote_deleted_local_modified',
          baseValue: bTopic,
          localValue: lTopic,
          remoteValue: undefined,
          autoResolvable: false,
          reason: `Progresso do tópico "${topicId}" foi removido/resetado no REMOTO, mas alterado no LOCAL desde a BASE.`,
        });
        merged[topicId] = lTopic;
        continue;
      }
    } else {
      if (lTopic && !rTopic) {
        merged[topicId] = lTopic;
        continue;
      }
      if (!lTopic && rTopic) {
        merged[topicId] = rTopic;
        continue;
      }
    }

    if (!lTopic || !rTopic) continue;

    if (areCanonicallyEqual(lTopic, rTopic)) {
      merged[topicId] = lTopic;
      continue;
    }
    if (bTopic && areCanonicallyEqual(lTopic, bTopic)) {
      merged[topicId] = rTopic;
      continue;
    }
    if (bTopic && areCanonicallyEqual(rTopic, bTopic)) {
      merged[topicId] = lTopic;
      continue;
    }

    // Mescla campo a campo do TopicProgress
    const hasTopicBase = Boolean(params.hasBase && bTopic);

    const resolveBool = (field: 'teoria' | 'questoes' | 'revisao'): boolean => {
      const lv = Boolean(lTopic[field]);
      const rv = Boolean(rTopic[field]);
      if (!hasTopicBase) {
        return lv || rv;
      }
      const bv = Boolean(bTopic![field]);
      if (lv === rv) return lv;
      if (lv !== bv && rv === bv) return lv;
      if (rv !== bv && lv === bv) return rv;
      return lv || rv;
    };

    const teoria = resolveBool('teoria');
    const questoes = resolveBool('questoes');
    const revisao = resolveBool('revisao');

    const resolveCounter = (field: 'questoesFeitas' | 'questoesAcertos'): number => {
      const lv = sanitizeCounter(lTopic[field]);
      const rv = sanitizeCounter(rTopic[field]);
      if (hasTopicBase) {
        const bv = sanitizeCounter(bTopic![field]);
        if (lv === rv) return lv;
        if (lv !== bv && rv === bv) return lv;
        if (rv !== bv && lv === bv) return rv;
        // Ambos alteraram para números diferentes -> conflito explícito (nunca soma)
        pushConflict(params.conflicts, {
          moduleId,
          moduleName,
          recordKey: topicId,
          field,
          conflictType: 'divergent_field',
          baseValue: bv,
          localValue: lv,
          remoteValue: rv,
          autoResolvable: false,
          reason: `Contador "${field}" do tópico "${topicId}" foi alterado concorrentemente para valores distintos no LOCAL (${lv}) e no REMOTO (${rv}).`,
        });
        return Math.max(lv, rv);
      }

      // Sem BASE: se um lado é 0 e outro > 0, usa o preenchido; se ambos > 0 e diferentes -> conflito
      if (lv === rv) return lv;
      if (lv === 0) return rv;
      if (rv === 0) return lv;
      pushConflict(params.conflicts, {
        moduleId,
        moduleName,
        recordKey: topicId,
        field,
        conflictType: 'divergent_field',
        baseValue: null,
        localValue: lv,
        remoteValue: rv,
        autoResolvable: false,
        reason: `Sem BASE: contador "${field}" do tópico "${topicId}" diverge entre LOCAL (${lv}) e REMOTO (${rv}).`,
      });
      return Math.max(lv, rv);
    };

    const questoesFeitas = resolveCounter('questoesFeitas');
    const rawQuestoesAcertos = resolveCounter('questoesAcertos');
    const questoesAcertos = Math.min(questoesFeitas, rawQuestoesAcertos);

    // Status derivado de (teoria, questoes, revisao), preservando transição intencional para 'concluido'
    let status: VerticalTopicProgressLike['status'];
    if (teoria && questoes && revisao) {
      status = 'dominado';
    } else {
      const lStatus = lTopic.status;
      const rStatus = rTopic.status;
      const bStatus = bTopic?.status;
      const lMarkedConcluido = lStatus === 'concluido' && (!hasTopicBase || bStatus !== 'concluido');
      const rMarkedConcluido = rStatus === 'concluido' && (!hasTopicBase || bStatus !== 'concluido');
      if (
        lMarkedConcluido ||
        rMarkedConcluido ||
        (!hasTopicBase && (lStatus === 'concluido' || rStatus === 'concluido'))
      ) {
        status = 'concluido';
      } else if (teoria || questoes || revisao) {
        status = 'em_andamento';
      } else {
        status = 'pendente';
      }
    }

    // Notas: distinguir limpeza intencional ("") com BASE vs ausência sem BASE
    const bNoteStr = hasTopicBase && typeof bTopic!.notas === 'string' ? bTopic!.notas : '';
    const lNoteStr = typeof lTopic.notas === 'string' ? lTopic.notas : '';
    const rNoteStr = typeof rTopic.notas === 'string' ? rTopic.notas : '';

    let notas = '';
    if (hasTopicBase) {
      const resolvedNote = resolveAtomicThreeWay({
        hasBase: true,
        baseVal: bNoteStr,
        localVal: lNoteStr,
        remoteVal: rNoteStr,
        moduleId,
        moduleName,
        recordKey: topicId,
        field: 'notas',
        conflictType: 'divergent_note',
        conflicts: params.conflicts,
      });
      notas = typeof resolvedNote === 'string' ? resolvedNote : '';
    } else {
      const resolvedNote = resolveAtomicThreeWay({
        hasBase: false,
        baseVal: ABSENT,
        localVal: lNoteStr,
        remoteVal: rNoteStr,
        moduleId,
        moduleName,
        recordKey: topicId,
        field: 'notas',
        conflictType: 'divergent_note',
        conflicts: params.conflicts,
        treatEmptyStringAsAbsentWithoutBase: true,
      });
      notas = typeof resolvedNote === 'string' ? resolvedNote : '';
    }

    // Campos desconhecidos/extras dentro do tópico
    const extraFields: Record<string, unknown> = {};
    const extraKeys = Array.from(
      new Set([
        ...(hasTopicBase ? Object.keys(bTopic!) : []),
        ...Object.keys(lTopic),
        ...Object.keys(rTopic),
      ])
    )
      .filter((k) => !knownKeys.has(k))
      .sort();

    for (const k of extraKeys) {
      const bExtra: MaybeAbsent =
        hasTopicBase && Object.prototype.hasOwnProperty.call(bTopic!, k) && bTopic![k] !== undefined
          ? bTopic![k]
          : ABSENT;
      const lExtra: MaybeAbsent =
        Object.prototype.hasOwnProperty.call(lTopic, k) && lTopic[k] !== undefined
          ? lTopic[k]
          : ABSENT;
      const rExtra: MaybeAbsent =
        Object.prototype.hasOwnProperty.call(rTopic, k) && rTopic[k] !== undefined
          ? rTopic[k]
          : ABSENT;

      const resolvedExtra = resolveAtomicThreeWay({
        hasBase: hasTopicBase,
        baseVal: bExtra,
        localVal: lExtra,
        remoteVal: rExtra,
        moduleId,
        moduleName,
        recordKey: topicId,
        field: k,
        conflictType: 'divergent_unknown_field',
        conflicts: params.conflicts,
      });
      if (resolvedExtra !== ABSENT) {
        extraFields[k] = resolvedExtra;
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

function mergeCustomMaterialsThreeWay(params: {
  hasBase: boolean;
  baseRaw: unknown;
  localRaw: unknown;
  remoteRaw: unknown;
  conflicts: ThreeWayConflict[];
  diagnostics: ThreeWayDiagnostic[];
}): Record<string, CustomMaterialSectionLike> {
  const moduleId = 'material_estudo_custom';
  const moduleName = 'Material de Estudo (Notas & Mapas Mentais)';

  const bMap = params.hasBase && isPlainObject(params.baseRaw) ? params.baseRaw : {};
  const lMap = isPlainObject(params.localRaw) ? params.localRaw : {};
  const rMap = isPlainObject(params.remoteRaw) ? params.remoteRaw : {};

  const allSecIds = Array.from(
    new Set([
      ...(params.hasBase ? Object.keys(bMap) : []),
      ...Object.keys(lMap),
      ...Object.keys(rMap),
    ])
  ).sort();

  const merged: Record<string, CustomMaterialSectionLike> = {};

  for (const secaoId of allSecIds) {
    const hasB =
      params.hasBase &&
      Object.prototype.hasOwnProperty.call(bMap, secaoId) &&
      isPlainObject(bMap[secaoId]);
    const hasL =
      Object.prototype.hasOwnProperty.call(lMap, secaoId) && isPlainObject(lMap[secaoId]);
    const hasR =
      Object.prototype.hasOwnProperty.call(rMap, secaoId) && isPlainObject(rMap[secaoId]);

    const bSec = hasB ? (deepCloneImmutable(bMap[secaoId]) as CustomMaterialSectionLike) : null;
    const lSec = hasL ? (deepCloneImmutable(lMap[secaoId]) as CustomMaterialSectionLike) : null;
    const rSec = hasR ? (deepCloneImmutable(rMap[secaoId]) as CustomMaterialSectionLike) : null;

    const validateSectionMindMaps = (
      sec: CustomMaterialSectionLike,
      side: 'base' | 'local' | 'remote'
    ) => {
      if (Array.isArray(sec.mindMaps)) {
        indexRecordsById<MindMapItem>({
          rawList: sec.mindMaps,
          side,
          moduleId,
          moduleName,
          recordKeyPrefix: `${secaoId}.mindMaps`,
          diagnostics: params.diagnostics,
          conflicts: params.conflicts,
        });
      }
    };

    if (params.hasBase && bSec) {
      if (!lSec && !rSec) continue;
      if (!lSec && rSec) {
        if (areCanonicallyEqual(bSec, rSec)) continue;
        validateSectionMindMaps(rSec, 'remote');
        pushConflict(params.conflicts, {
          moduleId,
          moduleName,
          recordKey: secaoId,
          field: '<record>',
          conflictType: 'local_deleted_remote_modified',
          baseValue: bSec,
          localValue: undefined,
          remoteValue: rSec,
          autoResolvable: false,
          reason: `Seção "${secaoId}" de Material de Estudo foi removida no LOCAL, mas modificada no REMOTO desde a BASE.`,
        });
        merged[secaoId] = rSec;
        continue;
      }
      if (lSec && !rSec) {
        if (areCanonicallyEqual(bSec, lSec)) continue;
        validateSectionMindMaps(lSec, 'local');
        pushConflict(params.conflicts, {
          moduleId,
          moduleName,
          recordKey: secaoId,
          field: '<record>',
          conflictType: 'remote_deleted_local_modified',
          baseValue: bSec,
          localValue: lSec,
          remoteValue: undefined,
          autoResolvable: false,
          reason: `Seção "${secaoId}" de Material de Estudo foi removida no REMOTO, mas modificada no LOCAL desde a BASE.`,
        });
        merged[secaoId] = lSec;
        continue;
      }
    } else {
      if (lSec && !rSec) {
        validateSectionMindMaps(lSec, 'local');
        merged[secaoId] = lSec;
        continue;
      }
      if (!lSec && rSec) {
        validateSectionMindMaps(rSec, 'remote');
        merged[secaoId] = rSec;
        continue;
      }
    }

    if (!lSec || !rSec) continue;

    if (areCanonicallyEqual(lSec, rSec)) {
      validateSectionMindMaps(lSec, 'local');
      merged[secaoId] = lSec;
      continue;
    }
    if (bSec && areCanonicallyEqual(lSec, bSec)) {
      validateSectionMindMaps(rSec, 'remote');
      merged[secaoId] = rSec;
      continue;
    }
    if (bSec && areCanonicallyEqual(rSec, bSec)) {
      validateSectionMindMaps(lSec, 'local');
      merged[secaoId] = lSec;
      continue;
    }

    const hasSecBase = Boolean(params.hasBase && bSec);

    // 1. Notas da seção (preservando "" como exclusão intencional quando houver BASE)
    const bNote: MaybeAbsent = hasSecBase
      ? typeof bSec!.notes === 'string'
        ? bSec!.notes
        : ''
      : ABSENT;
    const lNote: MaybeAbsent =
      typeof lSec.notes === 'string' ? lSec.notes : hasSecBase ? '' : ABSENT;
    const rNote: MaybeAbsent =
      typeof rSec.notes === 'string' ? rSec.notes : hasSecBase ? '' : ABSENT;

    const resolvedNote = resolveAtomicThreeWay({
      hasBase: hasSecBase,
      baseVal: bNote,
      localVal: lNote,
      remoteVal: rNote,
      moduleId,
      moduleName,
      recordKey: secaoId,
      field: 'notes',
      conflictType: 'divergent_note',
      conflicts: params.conflicts,
      treatEmptyStringAsAbsentWithoutBase: true,
    });

    // 2. Mapas mentais da seção (preservando Base64 bit a bit)
    const mergedMindMaps = mergeByIdArrayThreeWay<MindMapItem>({
      moduleId,
      moduleName,
      hasBase: hasSecBase,
      baseRaw: hasSecBase ? bSec!.mindMaps : [],
      localRaw: lSec.mindMaps,
      remoteRaw: rSec.mindMaps,
      conflicts: params.conflicts,
      diagnostics: params.diagnostics,
      recordKeyPrefix: `${secaoId}.mindMaps`,
    });

    // 3. Campos extras eventuais na seção
    const extraFields: Record<string, unknown> = {};
    const extraKeys = Array.from(
      new Set([
        ...(hasSecBase ? Object.keys(bSec!) : []),
        ...Object.keys(lSec),
        ...Object.keys(rSec),
      ])
    )
      .filter((k) => k !== 'notes' && k !== 'mindMaps')
      .sort();

    for (const k of extraKeys) {
      const bExtra: MaybeAbsent =
        hasSecBase && Object.prototype.hasOwnProperty.call(bSec!, k) && bSec![k] !== undefined
          ? bSec![k]
          : ABSENT;
      const lExtra: MaybeAbsent =
        Object.prototype.hasOwnProperty.call(lSec, k) && lSec[k] !== undefined ? lSec[k] : ABSENT;
      const rExtra: MaybeAbsent =
        Object.prototype.hasOwnProperty.call(rSec, k) && rSec[k] !== undefined ? rSec[k] : ABSENT;

      const resolvedExtra = resolveAtomicThreeWay({
        hasBase: hasSecBase,
        baseVal: bExtra,
        localVal: lExtra,
        remoteVal: rExtra,
        moduleId,
        moduleName,
        recordKey: secaoId,
        field: k,
        conflictType: 'divergent_unknown_field',
        conflicts: params.conflicts,
      });
      if (resolvedExtra !== ABSENT) {
        extraFields[k] = resolvedExtra;
      }
    }

    const sectionResult: CustomMaterialSectionLike = { ...extraFields };
    if (
      mergedMindMaps.length > 0 ||
      lSec.mindMaps !== undefined ||
      rSec.mindMaps !== undefined ||
      bSec?.mindMaps !== undefined
    ) {
      sectionResult.mindMaps = mergedMindMaps;
    }
    if (resolvedNote !== ABSENT) {
      sectionResult.notes = resolvedNote as string;
    }

    merged[secaoId] = sectionResult;
  }

  return merged;
}

function mergeKeyValueMapThreeWay(params: {
  moduleId: string;
  moduleName: string;
  hasBase: boolean;
  baseRaw: unknown;
  localRaw: unknown;
  remoteRaw: unknown;
  conflicts: ThreeWayConflict[];
  diagnostics: ThreeWayDiagnostic[];
  conflictType: ThreeWayConflictType;
  fieldForValueConflicts?: string;
  keyPrefix?: string;
  mergePlainObjectEntriesFieldByField?: boolean;
  recursivePlainObjects?: boolean;
  treatEmptyStringAsAbsentWithoutBase?: boolean;
}): Record<string, any> {
  const bMap = params.hasBase && isPlainObject(params.baseRaw) ? params.baseRaw : {};
  const lMap = isPlainObject(params.localRaw) ? params.localRaw : {};
  const rMap = isPlainObject(params.remoteRaw) ? params.remoteRaw : {};

  const allKeys = Array.from(
    new Set([
      ...(params.hasBase ? Object.keys(bMap) : []),
      ...Object.keys(lMap),
      ...Object.keys(rMap),
    ])
  ).sort();

  const merged: Record<string, any> = {};

  for (const key of allKeys) {
    const bVal: MaybeAbsent =
      params.hasBase && Object.prototype.hasOwnProperty.call(bMap, key) && bMap[key] !== undefined
        ? bMap[key]
        : ABSENT;
    const lVal: MaybeAbsent =
      Object.prototype.hasOwnProperty.call(lMap, key) && lMap[key] !== undefined ? lMap[key] : ABSENT;
    const rVal: MaybeAbsent =
      Object.prototype.hasOwnProperty.call(rMap, key) && rMap[key] !== undefined ? rMap[key] : ABSENT;

    const recordKey = params.keyPrefix ? `${params.keyPrefix}.${key}` : key;

    if (
      params.mergePlainObjectEntriesFieldByField &&
      isPlainObject(lVal) &&
      isPlainObject(rVal) &&
      (!params.hasBase || bVal === ABSENT || isPlainObject(bVal))
    ) {
      if (params.hasBase && bVal !== ABSENT) {
        const lChanged = !areCanonicallyEqual(lVal, bVal);
        const rChanged = !areCanonicallyEqual(rVal, bVal);
        if (!lChanged && !rChanged) {
          merged[key] = deepCloneImmutable(bVal);
          continue;
        }
        if (lChanged && !rChanged) {
          merged[key] = deepCloneImmutable(lVal);
          continue;
        }
        if (!lChanged && rChanged) {
          merged[key] = deepCloneImmutable(rVal);
          continue;
        }
      }
      if (areCanonicallyEqual(lVal, rVal)) {
        merged[key] = deepCloneImmutable(lVal);
        continue;
      }

      merged[key] = mergeObjectFieldsThreeWay({
        hasBase: params.hasBase && bVal !== ABSENT,
        baseObj: params.hasBase && bVal !== ABSENT ? bVal : ABSENT,
        localObj: lVal,
        remoteObj: rVal,
        moduleId: params.moduleId,
        moduleName: params.moduleName,
        recordKey,
        defaultConflictType: params.conflictType,
        recursivePlainObjects: params.recursivePlainObjects,
        conflicts: params.conflicts,
        diagnostics: params.diagnostics,
      });
      continue;
    }

    const resolved = resolveAtomicThreeWay({
      hasBase: params.hasBase,
      baseVal: bVal,
      localVal: lVal,
      remoteVal: rVal,
      moduleId: params.moduleId,
      moduleName: params.moduleName,
      recordKey,
      field: params.fieldForValueConflicts ?? key,
      conflictType: params.conflictType,
      conflicts: params.conflicts,
      treatEmptyStringAsAbsentWithoutBase: params.treatEmptyStringAsAbsentWithoutBase,
    });

    if (resolved !== ABSENT) {
      merged[key] = resolved;
    }
  }

  return merged;
}

function mergeStringSetArrayThreeWay(params: {
  hasBase: boolean;
  baseRaw: unknown;
  localRaw: unknown;
  remoteRaw: unknown;
}): string[] {
  const toSet = (raw: unknown): Set<string> => {
    const set = new Set<string>();
    if (!Array.isArray(raw)) return set;
    for (const item of raw) {
      if (typeof item === 'string' && item.trim() !== '') {
        set.add(item);
      }
    }
    return set;
  };

  const bSet = params.hasBase ? toSet(params.baseRaw) : new Set<string>();
  const lSet = toSet(params.localRaw);
  const rSet = toSet(params.remoteRaw);

  if (!params.hasBase) {
    return Array.from(new Set([...lSet, ...rSet])).sort();
  }

  const allItems = Array.from(new Set([...bSet, ...lSet, ...rSet])).sort();
  const result: string[] = [];

  for (const item of allItems) {
    const inB = bSet.has(item);
    const inL = lSet.has(item);
    const inR = rSet.has(item);

    if (!inB) {
      // Adicionado em pelo menos um dos lados após BASE
      if (inL || inR) result.push(item);
    } else {
      // Existia na BASE: só permanece se nenhum dos lados removeu
      if (inL && inR) result.push(item);
    }
  }

  return result;
}

function mergeSingleSessionObjectThreeWay<T extends Record<string, any>>(params: {
  moduleId: string;
  moduleName: string;
  recordKey: string;
  hasBase: boolean;
  baseValue: unknown;
  localValue: unknown;
  remoteValue: unknown;
  identityField?: string;
  conflicts: ThreeWayConflict[];
  diagnostics: ThreeWayDiagnostic[];
}): T | null {
  const bObj =
    params.hasBase && isPlainObject(params.baseValue)
      ? (deepCloneImmutable(params.baseValue) as T)
      : null;
  const lObj = isPlainObject(params.localValue)
    ? (deepCloneImmutable(params.localValue) as T)
    : null;
  const rObj = isPlainObject(params.remoteValue)
    ? (deepCloneImmutable(params.remoteValue) as T)
    : null;

  if (params.hasBase && bObj) {
    if (!lObj && !rObj) return null;
    if (!lObj && rObj) {
      if (areCanonicallyEqual(bObj, rObj)) return null; // Regra E: LOCAL limpou, REMOTO inalterado
      pushConflict(params.conflicts, {
        moduleId: params.moduleId,
        moduleName: params.moduleName,
        recordKey: params.recordKey,
        field: '<state>',
        conflictType: 'local_deleted_remote_modified',
        baseValue: bObj,
        localValue: null,
        remoteValue: rObj,
        autoResolvable: false,
        reason: `Estado "${params.recordKey}" em ${params.moduleName} foi limpo no LOCAL, mas modificado no REMOTO após a BASE.`,
      });
      return rObj;
    }
    if (lObj && !rObj) {
      if (areCanonicallyEqual(bObj, lObj)) return null; // Regra E: REMOTO limpou, LOCAL inalterado
      pushConflict(params.conflicts, {
        moduleId: params.moduleId,
        moduleName: params.moduleName,
        recordKey: params.recordKey,
        field: '<state>',
        conflictType: 'remote_deleted_local_modified',
        baseValue: bObj,
        localValue: lObj,
        remoteValue: null,
        autoResolvable: false,
        reason: `Estado "${params.recordKey}" em ${params.moduleName} foi limpo no REMOTO, mas modificado no LOCAL após a BASE.`,
      });
      return lObj;
    }
    if (lObj && rObj) {
      if (areCanonicallyEqual(lObj, rObj)) return lObj;
      if (areCanonicallyEqual(lObj, bObj)) return rObj;
      if (areCanonicallyEqual(rObj, bObj)) return lObj;

      // Se a identidade da sessão mudou de forma divergente em ambos os lados, trata como estado divergente coeso
      if (
        params.identityField &&
        lObj[params.identityField] !== bObj[params.identityField] &&
        rObj[params.identityField] !== bObj[params.identityField] &&
        lObj[params.identityField] !== rObj[params.identityField]
      ) {
        pushConflict(params.conflicts, {
          moduleId: params.moduleId,
          moduleName: params.moduleName,
          recordKey: params.recordKey,
          field: '<state>',
          conflictType: 'divergent_state',
          baseValue: bObj,
          localValue: lObj,
          remoteValue: rObj,
          autoResolvable: false,
          reason: `Sessões distintas em ${params.moduleName} foram iniciadas concorrentemente no LOCAL e no REMOTO.`,
        });
        return lObj;
      }

      return mergeObjectFieldsThreeWay<T>({
        hasBase: true,
        baseObj: bObj,
        localObj: lObj,
        remoteObj: rObj,
        moduleId: params.moduleId,
        moduleName: params.moduleName,
        recordKey: params.recordKey,
        defaultConflictType: 'divergent_state',
        conflicts: params.conflicts,
        diagnostics: params.diagnostics,
      });
    }
    return null;
  }

  // Sem BASE
  if (!lObj && !rObj) return null;
  if (lObj && !rObj) return lObj;
  if (!lObj && rObj) return rObj;
  if (lObj && rObj) {
    if (areCanonicallyEqual(lObj, rObj)) return lObj;
    if (
      params.identityField &&
      lObj[params.identityField] !== rObj[params.identityField]
    ) {
      pushConflict(params.conflicts, {
        moduleId: params.moduleId,
        moduleName: params.moduleName,
        recordKey: params.recordKey,
        field: '<state>',
        conflictType: 'divergent_state',
        baseValue: null,
        localValue: lObj,
        remoteValue: rObj,
        autoResolvable: false,
        reason: `Sem BASE: ${params.moduleName} possui sessões ativas distintas entre LOCAL e REMOTO.`,
      });
      return lObj;
    }

    return mergeObjectFieldsThreeWay<T>({
      hasBase: false,
      baseObj: ABSENT,
      localObj: lObj,
      remoteObj: rObj,
      moduleId: params.moduleId,
      moduleName: params.moduleName,
      recordKey: params.recordKey,
      defaultConflictType: 'divergent_state',
      conflicts: params.conflicts,
      diagnostics: params.diagnostics,
    });
  }
  return null;
}

function collectExtraStorageKeys(payload: CompleteBackupPayload): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  const localMap = payload.data.localStorage || {};
  const otherMap = isPlainObject(payload.data.otherStorageKeys)
    ? payload.data.otherStorageKeys
    : {};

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
  basePayload: CompleteBackupPayload | null | undefined,
  localPayload: CompleteBackupPayload,
  remotePayload: CompleteBackupPayload
): Promise<ThreeWayMergeResult> {
  const hasBase = basePayload !== null && basePayload !== undefined;
  const validBase = hasBase ? await assertCompatibleV23Payload(basePayload, 'base') : null;
  const validLocal = await assertCompatibleV23Payload(localPayload, 'local');
  const validRemote = await assertCompatibleV23Payload(remotePayload, 'remoto');

  const conflicts: ThreeWayConflict[] = [];
  const diagnostics: ThreeWayDiagnostic[] = [];

  if (!hasBase) {
    pushDiagnostic(diagnostics, {
      severity: 'info',
      moduleId: 'sync_engine',
      code: 'no_base_conservative_union',
      message:
        'Nenhuma BASE anterior informada: executando união conservadora (ausência de item não implica exclusão; divergências irreconciliáveis geram conflito).',
    });
  }

  const baseExtract = new Map<string, { presentInLocalStorage: boolean; value: unknown }>();
  const localExtract = new Map<string, { presentInLocalStorage: boolean; value: unknown }>();
  const remoteExtract = new Map<string, { presentInLocalStorage: boolean; value: unknown }>();

  for (const mod of BACKUP_MODULES_REGISTRY) {
    if (validBase) {
      baseExtract.set(mod.id, extractModuleValue(validBase, mod));
    }
    localExtract.set(mod.id, extractModuleValue(validLocal, mod));
    remoteExtract.set(mod.id, extractModuleValue(validRemote, mod));
  }

  const mergedModuleValues = new Map<string, unknown>();

  // 1. Logs de Foco Pomodoro
  mergedModuleValues.set(
    'foco_logs',
    mergeByIdArrayThreeWay<FocusLogSegment>({
      moduleId: 'foco_logs',
      moduleName: 'Histórico Líquido de Foco (50/20)',
      hasBase,
      baseRaw: validBase ? baseExtract.get('foco_logs')?.value : [],
      localRaw: localExtract.get('foco_logs')?.value,
      remoteRaw: remoteExtract.get('foco_logs')?.value,
      conflicts,
      diagnostics,
      sortResult: (a, b) => {
        const diff = (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0);
        if (diff !== 0) return diff;
        return a.id.localeCompare(b.id);
      },
    })
  );

  // 2. Pomodoro Ativo
  mergedModuleValues.set(
    'pomodoro_ativo',
    mergeSingleSessionObjectThreeWay<PomodoroActiveState>({
      moduleId: 'pomodoro_ativo',
      moduleName: 'Cronômetro Ativo (Checkpoint)',
      recordKey: 'active_state',
      hasBase,
      baseValue: validBase ? baseExtract.get('pomodoro_ativo')?.value : null,
      localValue: localExtract.get('pomodoro_ativo')?.value,
      remoteValue: remoteExtract.get('pomodoro_ativo')?.value,
      identityField: 'sessionId',
      conflicts,
      diagnostics,
    })
  );

  // 3. Ponteiro de Retomada de Estudo
  mergedModuleValues.set(
    'retomada_estudo',
    mergeSingleSessionObjectThreeWay<StudyResumeState>({
      moduleId: 'retomada_estudo',
      moduleName: 'Ponteiro de Retomada de Estudo',
      recordKey: 'resume_state',
      hasBase,
      baseValue: validBase ? baseExtract.get('retomada_estudo')?.value : null,
      localValue: localExtract.get('retomada_estudo')?.value,
      remoteValue: remoteExtract.get('retomada_estudo')?.value,
      identityField: 'scheduleBlockId',
      conflicts,
      diagnostics,
    })
  );

  // 4. Edital Verticalizado
  mergedModuleValues.set(
    'edital_verticalizado',
    mergeVerticalSyllabusThreeWay({
      hasBase,
      baseRaw: validBase ? baseExtract.get('edital_verticalizado')?.value : {},
      localRaw: localExtract.get('edital_verticalizado')?.value,
      remoteRaw: remoteExtract.get('edital_verticalizado')?.value,
      conflicts,
      diagnostics,
    })
  );

  // 5. Caderno de Erros
  const mergedErrors = mergeByIdArrayThreeWay<ErrorEntry>({
    moduleId: 'caderno_erros',
    moduleName: 'Caderno de Erros',
    hasBase,
    baseRaw: validBase ? baseExtract.get('caderno_erros')?.value : [],
    localRaw: localExtract.get('caderno_erros')?.value,
    remoteRaw: remoteExtract.get('caderno_erros')?.value,
    conflicts,
    diagnostics,
    treatEmptyStringAsAbsentWithoutBaseFields: new Set(['enunciadoResumido']),
  });
  mergedModuleValues.set('caderno_erros', mergedErrors);

  // 6. Caderno de Erros — Áreas Personalizadas
  mergedModuleValues.set(
    'caderno_areas_custom',
    mergeKeyValueMapThreeWay({
      moduleId: 'caderno_areas_custom',
      moduleName: 'Caderno de Erros (Áreas Personalizadas)',
      hasBase,
      baseRaw: validBase ? baseExtract.get('caderno_areas_custom')?.value : {},
      localRaw: localExtract.get('caderno_areas_custom')?.value,
      remoteRaw: remoteExtract.get('caderno_areas_custom')?.value,
      conflicts,
      diagnostics,
      conflictType: 'divergent_record',
      mergePlainObjectEntriesFieldByField: true,
    })
  );

  // 7. Caderno de Erros — Simulador
  mergedModuleValues.set(
    'caderno_simulador',
    mergeSingleSessionObjectThreeWay<Record<string, number>>({
      moduleId: 'caderno_simulador',
      moduleName: 'Simulador de Acertos (Caderno)',
      recordKey: 'simulator_state',
      hasBase,
      baseValue: validBase ? baseExtract.get('caderno_simulador')?.value : null,
      localValue: localExtract.get('caderno_simulador')?.value,
      remoteValue: remoteExtract.get('caderno_simulador')?.value,
      conflicts,
      diagnostics,
    })
  );

  // 8. Caderno de Erros — Flag de Personalização
  const bFlag = validBase
    ? normalizeEmptySetting(baseExtract.get('caderno_erros_flag')?.value)
    : null;
  const lFlag = normalizeEmptySetting(localExtract.get('caderno_erros_flag')?.value);
  const rFlag = normalizeEmptySetting(remoteExtract.get('caderno_erros_flag')?.value);

  const resolvedFlag = resolveAtomicThreeWay({
    hasBase,
    baseVal: bFlag === null ? ABSENT : bFlag,
    localVal: lFlag === null ? ABSENT : lFlag,
    remoteVal: rFlag === null ? ABSENT : rFlag,
    moduleId: 'caderno_erros_flag',
    moduleName: 'Caderno de Erros (Flag de Personalização)',
    recordKey: STORAGE_KEYS.ERROR_NOTEBOOK_CUSTOMIZED,
    field: STORAGE_KEYS.ERROR_NOTEBOOK_CUSTOMIZED,
    conflictType: 'divergent_setting',
    conflicts,
  });
  mergedModuleValues.set(
    'caderno_erros_flag',
    resolvedFlag === ABSENT ? (mergedErrors.length > 0 ? 'true' : null) : resolvedFlag
  );

  // 9. Materiais de Estudo Customizados (Notas + Mapas Mentais com Base64 preservado bit a bit)
  mergedModuleValues.set(
    'material_estudo_custom',
    mergeCustomMaterialsThreeWay({
      hasBase,
      baseRaw: validBase ? baseExtract.get('material_estudo_custom')?.value : {},
      localRaw: localExtract.get('material_estudo_custom')?.value,
      remoteRaw: remoteExtract.get('material_estudo_custom')?.value,
      conflicts,
      diagnostics,
    })
  );

  // 10. Links e Materiais de Estudo
  mergedModuleValues.set(
    'material_links',
    mergeByIdArrayThreeWay<MaterialLinkItem>({
      moduleId: 'material_links',
      moduleName: 'Links e Materiais de Estudo',
      hasBase,
      baseRaw: validBase ? baseExtract.get('material_links')?.value : [],
      localRaw: localExtract.get('material_links')?.value,
      remoteRaw: remoteExtract.get('material_links')?.value,
      conflicts,
      diagnostics,
      treatEmptyStringAsAbsentWithoutBaseFields: new Set(['descricao']),
    })
  );

  // 11. Cronograma & Ciclos (Anotações por Bloco)
  mergedModuleValues.set(
    'cronograma_notas',
    mergeKeyValueMapThreeWay({
      moduleId: 'cronograma_notas',
      moduleName: 'Cronograma & Ciclos (Anotações por Bloco)',
      hasBase,
      baseRaw: validBase ? baseExtract.get('cronograma_notas')?.value : {},
      localRaw: localExtract.get('cronograma_notas')?.value,
      remoteRaw: remoteExtract.get('cronograma_notas')?.value,
      conflicts,
      diagnostics,
      conflictType: 'divergent_note',
      fieldForValueConflicts: 'nota',
      treatEmptyStringAsAbsentWithoutBase: true,
    })
  );

  // 12. Módulos Legados
  mergedModuleValues.set(
    'legado_completed_days',
    mergeStringSetArrayThreeWay({
      hasBase,
      baseRaw: validBase ? baseExtract.get('legado_completed_days')?.value : [],
      localRaw: localExtract.get('legado_completed_days')?.value,
      remoteRaw: remoteExtract.get('legado_completed_days')?.value,
    })
  );
  mergedModuleValues.set(
    'legado_completed_blocks',
    mergeStringSetArrayThreeWay({
      hasBase,
      baseRaw: validBase ? baseExtract.get('legado_completed_blocks')?.value : [],
      localRaw: localExtract.get('legado_completed_blocks')?.value,
      remoteRaw: remoteExtract.get('legado_completed_blocks')?.value,
    })
  );
  mergedModuleValues.set(
    'legado_banca_notes',
    mergeKeyValueMapThreeWay({
      moduleId: 'legado_banca_notes',
      moduleName: 'Legado (Notas da Banca)',
      hasBase,
      baseRaw: validBase ? baseExtract.get('legado_banca_notes')?.value : {},
      localRaw: localExtract.get('legado_banca_notes')?.value,
      remoteRaw: remoteExtract.get('legado_banca_notes')?.value,
      conflicts,
      diagnostics,
      conflictType: 'divergent_note',
      fieldForValueConflicts: 'nota',
      treatEmptyStringAsAbsentWithoutBase: true,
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
    const bVal = validBase ? normalizeEmptySetting(baseExtract.get(modId)?.value) : null;
    const lVal = normalizeEmptySetting(localExtract.get(modId)?.value);
    const rVal = normalizeEmptySetting(remoteExtract.get(modId)?.value);

    const resolvedSetting = resolveAtomicThreeWay({
      hasBase,
      baseVal: bVal === null ? ABSENT : bVal,
      localVal: lVal === null ? ABSENT : lVal,
      remoteVal: rVal === null ? ABSENT : rVal,
      moduleId: mod.id,
      moduleName: mod.moduleName,
      recordKey: mod.primaryKey,
      field: mod.primaryKey,
      conflictType: 'divergent_setting',
      conflicts,
    });

    mergedModuleValues.set(modId, resolvedSetting === ABSENT ? null : resolvedSetting);
  }

  // 14. Chaves extras não-registradas (transpetro_* etc.)
  const bExtras = validBase ? collectExtraStorageKeys(validBase) : {};
  const lExtras = collectExtraStorageKeys(validLocal);
  const rExtras = collectExtraStorageKeys(validRemote);
  const mergedOtherStorageKeys = mergeKeyValueMapThreeWay({
    moduleId: 'other_storage_keys',
    moduleName: 'Chaves Adicionais do Aplicativo',
    hasBase,
    baseRaw: bExtras,
    localRaw: lExtras,
    remoteRaw: rExtras,
    conflicts,
    diagnostics,
    conflictType: 'divergent_extra_key',
    mergePlainObjectEntriesFieldByField: true,
    recursivePlainObjects: true,
  });

  // 15. Campos desconhecidos permitidos (data.unknownFields e unknownRootFields)
  const mergedUnknownDataFields = mergeKeyValueMapThreeWay({
    moduleId: 'unknown_fields',
    moduleName: 'Campos Desconhecidos (data.unknownFields)',
    hasBase,
    baseRaw: validBase?.data.unknownFields,
    localRaw: validLocal.data.unknownFields,
    remoteRaw: validRemote.data.unknownFields,
    conflicts,
    diagnostics,
    conflictType: 'divergent_unknown_field',
    keyPrefix: 'data.unknownFields',
    mergePlainObjectEntriesFieldByField: true,
    recursivePlainObjects: true,
  });

  const mergedUnknownRootFields = mergeKeyValueMapThreeWay({
    moduleId: 'unknown_fields',
    moduleName: 'Campos Desconhecidos na Raiz (unknownRootFields)',
    hasBase,
    baseRaw: validBase?.unknownRootFields,
    localRaw: validLocal.unknownRootFields,
    remoteRaw: validRemote.unknownRootFields,
    conflicts,
    diagnostics,
    conflictType: 'divergent_unknown_field',
    keyPrefix: 'unknownRootFields',
    mergePlainObjectEntriesFieldByField: true,
    recursivePlainObjects: true,
  });

  // 16. Montar payload v2.3 espelhado completo antes de calcular integridade final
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

    const bPresent = validBase ? (baseExtract.get(mod.id)?.presentInLocalStorage ?? false) : false;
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
      return bPresent || lPresent || rPresent || count > 0;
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
      ...(validBase?.manifest?.modules || []),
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

  const diagnosticMessages = diagnostics
    .filter((d) => d.severity === 'warning' || d.severity === 'error')
    .map((d) => d.message);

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
      warnings: Array.from(new Set(diagnosticMessages)),
      errors: [],
    },
  };

  const assembledPayload: CompleteBackupPayload = {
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
        validBase?.metadata?.applicationVersion ||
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

  // 17. Calcular SHA-256, syncDigest, sizeBytes e validação SOMENTE após montar toda a estrutura
  const canonical = buildIntegrityCanonicalTarget(assembledPayload);
  const sha256 = await computeSha256Hex(canonical);
  const syncDigest = computeSyncDigest(canonical);

  assembledPayload.integrity = {
    algorithm: 'SHA-256',
    sha256,
    syncDigest,
  };

  const validationReport = validateBackupPayloadStructure(
    assembledPayload,
    recordCounts,
    exportedKeys.length
  );

  assembledPayload.metadata.complete = validationReport.complete;
  assembledPayload.manifest.validation = {
    valid: validationReport.valid,
    complete: validationReport.complete,
    warnings: Array.from(new Set([...diagnosticMessages, ...validationReport.warnings])),
    errors: validationReport.errors,
  };

  const serializedJson = JSON.stringify(assembledPayload, null, 2);
  const sizeBytes =
    typeof Blob !== 'undefined'
      ? new Blob([serializedJson]).size
      : new TextEncoder().encode(serializedJson).byteLength;
  assembledPayload.integrity.sizeBytes = sizeBytes;

  if (conflicts.length > 0) {
    pushDiagnostic(diagnostics, {
      severity: 'warning',
      moduleId: 'sync_engine',
      code: 'merge_blocked_by_conflicts',
      message: `Mesclagem automática bloqueada: ${conflicts.length} conflito(s) aguardando decisão humana antes da aplicação.`,
    });
  }

  const canApply =
    conflicts.length === 0 && validationReport.valid && validationReport.complete;

  return {
    hasBase,
    canApply,
    payload: canApply ? assembledPayload : null,
    candidatePayload: assembledPayload,
    conflicts,
    diagnostics,
  };
}
