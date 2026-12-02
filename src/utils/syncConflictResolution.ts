/**
 * Resolvedor Determinístico de Conflitos 3-Vias & Recálculo de Integridade v2.3
 * - Aplica escolhas explícitas do usuário (keep_local, keep_remote, manual_combine)
 * - Nunca modifica automaticamente dados sem todas as decisões resolvidas
 * - Recalcula manifest, recordCounts, SHA-256, syncDigest e sizeBytes após a resolução
 */

import {
  BACKUP_APP_NAME,
  BACKUP_MODULES_REGISTRY,
  BACKUP_SCHEMA_VERSION,
  EXCLUDED_STORAGE_KEYS,
  REGISTERED_KEY_TO_MODULE,
  STORAGE_KEYS,
} from './backupRegistry';
import type { CompleteBackupPayload } from './backupMigration';
import {
  buildIntegrityCanonicalTarget,
  computeSha256Hex,
  computeSyncDigest,
  validateBackupPayloadStructure,
  type BackupIntegrityReport,
} from './backupValidator';
import { deduplicateFocusLogs } from './studyFocusStorage';
import type { ThreeWayConflict } from './threeWayBackupMergeService';

export type ConflictResolutionDecision = 'keep_local' | 'keep_remote' | 'manual_combine';

export interface ConflictResolutionChoice {
  conflictId: string;
  decision: ConflictResolutionDecision;
  manualValue?: unknown;
}

export interface ConflictResolutionResult {
  payload: CompleteBackupPayload;
  report: BackupIntegrityReport;
}

function deepClone<T>(val: T): T {
  if (val === null || typeof val !== 'object') return val;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(val);
    } catch {
      // fallback
    }
  }
  return JSON.parse(JSON.stringify(val));
}

function isPlainObject(val: unknown): val is Record<string, any> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function setNestedPath(target: Record<string, any>, dottedPath: string, value: unknown): void {
  const parts = dottedPath.split('.').filter(Boolean);
  if (parts.length === 0) return;

  let cursor = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!isPlainObject(cursor[seg])) {
      cursor[seg] = {};
    }
    cursor = cursor[seg];
  }
  const leaf = parts[parts.length - 1];
  if (value === undefined) {
    delete cursor[leaf];
  } else {
    cursor[leaf] = deepClone(value);
  }
}

export function canConflictCombineManually(conflict: ThreeWayConflict): boolean {
  if (conflict.conflictType === 'invalid_record_identity') {
    return false;
  }
  if (conflict.conflictType === 'duplicate_id_divergence') {
    return false;
  }

  const l = conflict.localValue;
  const r = conflict.remoteValue;

  if (typeof l === 'string' && typeof r === 'string') {
    if (l.startsWith('data:image/') || r.startsWith('data:image/')) {
      return false;
    }
    return true;
  }

  if (Array.isArray(l) && Array.isArray(r)) {
    return true;
  }

  if (isPlainObject(l) && isPlainObject(r)) {
    return true;
  }

  // Exclusão vs edição de string/nota pode ser combinada editando o texto manualmente
  if (
    (l === undefined && typeof r === 'string' && !r.startsWith('data:image/')) ||
    (r === undefined && typeof l === 'string' && !l.startsWith('data:image/'))
  ) {
    return true;
  }

  return false;
}

export function getSuggestedManualCombination(conflict: ThreeWayConflict): unknown {
  const l = conflict.localValue;
  const r = conflict.remoteValue;

  if (typeof l === 'string' && typeof r === 'string') {
    const lTrim = l.trim();
    const rTrim = r.trim();
    if (!lTrim) return r;
    if (!rTrim) return l;
    if (lTrim === rTrim) return l;
    return `${lTrim}\n\n---\n\n${rTrim}`;
  }

  if (l === undefined && typeof r === 'string') return r;
  if (r === undefined && typeof l === 'string') return l;

  if (Array.isArray(l) && Array.isArray(r)) {
    const merged = [...deepClone(l)];
    const serialized = new Set(merged.map((item) => JSON.stringify(item)));
    for (const item of r) {
      const sig = JSON.stringify(item);
      if (!serialized.has(sig)) {
        serialized.add(sig);
        merged.push(deepClone(item));
      }
    }
    return merged;
  }

  if (isPlainObject(l) && isPlainObject(r)) {
    return { ...deepClone(r), ...deepClone(l) };
  }

  return l !== undefined ? deepClone(l) : deepClone(r);
}

function getChosenValue(conflict: ThreeWayConflict, choice: ConflictResolutionChoice): unknown {
  if (choice.decision === 'keep_local') {
    return conflict.localValue === undefined ? undefined : deepClone(conflict.localValue);
  }
  if (choice.decision === 'keep_remote') {
    return conflict.remoteValue === undefined ? undefined : deepClone(conflict.remoteValue);
  }
  if (!canConflictCombineManually(conflict)) {
    throw new Error(
      `O conflito "${conflict.moduleName} (${conflict.recordKey}.${conflict.field})" não suporta combinação manual.`
    );
  }
  if (choice.manualValue !== undefined) {
    return deepClone(choice.manualValue);
  }
  return getSuggestedManualCombination(conflict);
}

function recalculateVerticalTopicDerivedFields(topic: Record<string, any>): void {
  const feitas = Math.max(0, Math.round(Number(topic.questoesFeitas) || 0));
  const acertos = Math.min(feitas, Math.max(0, Math.round(Number(topic.questoesAcertos) || 0)));
  topic.questoesFeitas = feitas;
  topic.questoesAcertos = acertos;

  const teoria = Boolean(topic.teoria);
  const questoes = Boolean(topic.questoes);
  const revisao = Boolean(topic.revisao);
  topic.teoria = teoria;
  topic.questoes = questoes;
  topic.revisao = revisao;

  if (teoria && questoes && revisao) {
    topic.status = 'dominado';
  } else if (topic.status !== 'concluido') {
    topic.status = teoria || questoes || revisao ? 'em_andamento' : 'pendente';
  }
  if (typeof topic.notas !== 'string') {
    topic.notas = '';
  }
}

function applyByIdResolution(
  list: any[],
  conflict: ThreeWayConflict,
  chosenValue: unknown
): any[] {
  const arr = Array.isArray(list) ? [...list] : [];
  const recKey = conflict.recordKey;

  if (conflict.conflictType === 'invalid_record_identity') {
    // Remove registros sem ID válido quando o usuário escolhe limpar / manter o lado válido
    const cleaned = arr.filter(
      (item) => isPlainObject(item) && typeof item.id === 'string' && item.id.trim().length > 0
    );
    if (isPlainObject(chosenValue) && typeof chosenValue.id === 'string' && chosenValue.id.trim()) {
      cleaned.push(deepClone(chosenValue));
    }
    return cleaned;
  }

  if (conflict.conflictType === 'duplicate_id_divergence') {
    const id = recKey.includes('.mindMaps.') ? recKey.split('.mindMaps.')[1] : recKey;
    const withoutDup = arr.filter((item) => !isPlainObject(item) || item.id !== id);
    if (Array.isArray(chosenValue)) {
      if (chosenValue.length > 0 && isPlainObject(chosenValue[0])) {
        withoutDup.push(deepClone(chosenValue[0]));
      }
    } else if (isPlainObject(chosenValue)) {
      withoutDup.push(deepClone(chosenValue));
    }
    return withoutDup;
  }

  const targetId = recKey.includes('.mindMaps.') ? recKey.split('.mindMaps.')[1] : recKey;

  if (conflict.field === '<record>') {
    const filtered = arr.filter((item) => !isPlainObject(item) || item.id !== targetId);
    if (isPlainObject(chosenValue)) {
      filtered.push(deepClone(chosenValue));
    }
    return filtered;
  }

  const idx = arr.findIndex((item) => isPlainObject(item) && item.id === targetId);
  if (idx === -1) {
    return arr;
  }
  const updated = deepClone(arr[idx]);
  if (conflict.field.includes('.')) {
    setNestedPath(updated, conflict.field, chosenValue);
  } else if (chosenValue === undefined) {
    delete updated[conflict.field];
  } else {
    updated[conflict.field] = deepClone(chosenValue);
  }
  arr[idx] = updated;
  return arr;
}

function applySingleConflictToData(
  dataModules: Record<string, any>,
  settingsData: Record<string, any>,
  legacyData: Record<string, any>,
  otherStorageKeys: Record<string, any>,
  unknownDataFields: Record<string, any>,
  unknownRootFields: Record<string, any>,
  conflict: ThreeWayConflict,
  chosenValue: unknown
): void {
  const { moduleId, recordKey, field } = conflict;

  switch (moduleId) {
    case 'edital_verticalizado': {
      const map = isPlainObject(dataModules.edital_verticalizado)
        ? dataModules.edital_verticalizado
        : (dataModules.edital_verticalizado = {});
      if (field === '<record>') {
        if (!isPlainObject(chosenValue)) {
          delete map[recordKey];
        } else {
          const cloned = deepClone(chosenValue);
          recalculateVerticalTopicDerivedFields(cloned);
          map[recordKey] = cloned;
        }
        return;
      }
      if (!isPlainObject(map[recordKey])) {
        map[recordKey] = {
          teoria: false,
          questoes: false,
          revisao: false,
          questoesFeitas: 0,
          questoesAcertos: 0,
          status: 'pendente',
          notas: '',
        };
      }
      if (chosenValue === undefined) {
        if (field === 'notas') {
          map[recordKey].notas = '';
        } else {
          delete map[recordKey][field];
        }
      } else {
        map[recordKey][field] = deepClone(chosenValue);
      }
      recalculateVerticalTopicDerivedFields(map[recordKey]);
      return;
    }

    case 'caderno_erros': {
      dataModules.caderno_erros = applyByIdResolution(
        dataModules.caderno_erros,
        conflict,
        chosenValue
      );
      return;
    }

    case 'caderno_areas_custom': {
      const map = isPlainObject(dataModules.caderno_areas_custom)
        ? dataModules.caderno_areas_custom
        : (dataModules.caderno_areas_custom = {});
      if (field === '<record>' || field === recordKey) {
        if (chosenValue === undefined) {
          delete map[recordKey];
        } else {
          map[recordKey] = deepClone(chosenValue);
        }
      } else {
        if (!isPlainObject(map[recordKey])) map[recordKey] = {};
        setNestedPath(map[recordKey], field, chosenValue);
      }
      return;
    }

    case 'caderno_simulador': {
      if (field === '<state>') {
        settingsData[STORAGE_KEYS.ERROR_NOTEBOOK_SIMULATOR] =
          chosenValue === undefined || chosenValue === null ? null : deepClone(chosenValue);
      } else {
        const current = isPlainObject(settingsData[STORAGE_KEYS.ERROR_NOTEBOOK_SIMULATOR])
          ? settingsData[STORAGE_KEYS.ERROR_NOTEBOOK_SIMULATOR]
          : (settingsData[STORAGE_KEYS.ERROR_NOTEBOOK_SIMULATOR] = {});
        setNestedPath(current, field, chosenValue);
      }
      return;
    }

    case 'caderno_erros_flag': {
      settingsData[STORAGE_KEYS.ERROR_NOTEBOOK_CUSTOMIZED] =
        chosenValue === undefined ? null : chosenValue;
      return;
    }

    case 'material_estudo_custom': {
      const sections = isPlainObject(dataModules.material_estudo_custom)
        ? dataModules.material_estudo_custom
        : (dataModules.material_estudo_custom = {});

      if (recordKey.includes('.mindMaps.')) {
        const secaoId = recordKey.split('.mindMaps.')[0];
        if (!isPlainObject(sections[secaoId])) {
          sections[secaoId] = { notes: '', mindMaps: [] };
        }
        sections[secaoId].mindMaps = applyByIdResolution(
          sections[secaoId].mindMaps,
          conflict,
          chosenValue
        );
        return;
      }

      if (field === '<record>') {
        if (!isPlainObject(chosenValue)) {
          delete sections[recordKey];
        } else {
          sections[recordKey] = deepClone(chosenValue);
        }
        return;
      }

      if (!isPlainObject(sections[recordKey])) {
        sections[recordKey] = { notes: '', mindMaps: [] };
      }
      if (chosenValue === undefined) {
        if (field === 'notes') {
          sections[recordKey].notes = '';
        } else {
          delete sections[recordKey][field];
        }
      } else {
        sections[recordKey][field] = deepClone(chosenValue);
      }
      return;
    }

    case 'material_links': {
      dataModules.material_links = applyByIdResolution(
        dataModules.material_links,
        conflict,
        chosenValue
      );
      return;
    }

    case 'cronograma_notas': {
      const notes = isPlainObject(dataModules.cronograma_notas)
        ? dataModules.cronograma_notas
        : (dataModules.cronograma_notas = {});
      if (chosenValue === undefined || chosenValue === '') {
        delete notes[recordKey];
      } else {
        notes[recordKey] = String(chosenValue);
      }
      return;
    }

    case 'foco_logs': {
      dataModules.foco_logs = deduplicateFocusLogs(
        applyByIdResolution(dataModules.foco_logs, conflict, chosenValue)
      );
      return;
    }

    case 'pomodoro_ativo': {
      if (field === '<state>') {
        dataModules.pomodoro_ativo =
          chosenValue === undefined || chosenValue === null ? null : deepClone(chosenValue);
      } else {
        if (!isPlainObject(dataModules.pomodoro_ativo)) {
          dataModules.pomodoro_ativo = {};
        }
        setNestedPath(dataModules.pomodoro_ativo, field, chosenValue);
      }
      return;
    }

    case 'retomada_estudo': {
      if (field === '<state>') {
        dataModules.retomada_estudo =
          chosenValue === undefined || chosenValue === null ? null : deepClone(chosenValue);
      } else {
        if (!isPlainObject(dataModules.retomada_estudo)) {
          dataModules.retomada_estudo = {};
        }
        setNestedPath(dataModules.retomada_estudo, field, chosenValue);
      }
      return;
    }

    case 'legado_banca_notes': {
      const map = isPlainObject(legacyData.legado_banca_notes)
        ? legacyData.legado_banca_notes
        : (legacyData.legado_banca_notes = {});
      if (field === 'nota' || field === recordKey) {
        if (chosenValue === undefined || chosenValue === '') {
          delete map[recordKey];
        } else {
          map[recordKey] = deepClone(chosenValue);
        }
      } else {
        if (!isPlainObject(map[recordKey])) map[recordKey] = {};
        setNestedPath(map[recordKey], field, chosenValue);
      }
      return;
    }

    case 'other_storage_keys': {
      if (field === recordKey) {
        if (chosenValue === undefined) {
          delete otherStorageKeys[recordKey];
        } else {
          otherStorageKeys[recordKey] = deepClone(chosenValue);
        }
      } else {
        if (!isPlainObject(otherStorageKeys[recordKey])) otherStorageKeys[recordKey] = {};
        setNestedPath(otherStorageKeys[recordKey], field, chosenValue);
      }
      return;
    }

    case 'unknown_fields': {
      const isRoot = recordKey.startsWith('unknownRootFields.');
      const targetRoot = isRoot ? unknownRootFields : unknownDataFields;
      const prefix = isRoot ? 'unknownRootFields.' : 'data.unknownFields.';
      const topKey = recordKey.slice(prefix.length);

      if (field === topKey || field === recordKey) {
        if (chosenValue === undefined) {
          delete targetRoot[topKey];
        } else {
          targetRoot[topKey] = deepClone(chosenValue);
        }
      } else {
        if (!isPlainObject(targetRoot[topKey])) targetRoot[topKey] = {};
        setNestedPath(targetRoot[topKey], field, chosenValue);
      }
      return;
    }

    default: {
      // Configurações rawString (calendario_data, filtros, aba ativa, etc.)
      const mod = BACKUP_MODULES_REGISTRY.find((m) => m.id === moduleId);
      if (mod && mod.category === 'settings') {
        settingsData[mod.primaryKey] =
          chosenValue === undefined || chosenValue === '' ? null : String(chosenValue);
      }
    }
  }
}

/**
 * Aplica todas as decisões explícitas de conflitos ao payload candidato e
 * recalcula integridade estrutural, SHA-256, syncDigest e sizeBytes.
 */
export async function applyConflictResolutions(params: {
  candidatePayload: CompleteBackupPayload;
  conflicts: ThreeWayConflict[];
  resolutions: Record<string, ConflictResolutionChoice>;
}): Promise<ConflictResolutionResult> {
  const unresolved = params.conflicts.filter((c) => !params.resolutions[c.id]);
  if (unresolved.length > 0) {
    throw new Error(
      `Existem ${unresolved.length} conflito(s) ainda sem decisão explícita antes da confirmação.`
    );
  }

  const working = deepClone(params.candidatePayload);
  const dataModules: Record<string, any> = isPlainObject(working.data.modules)
    ? working.data.modules
    : {};
  const settingsData: Record<string, any> = isPlainObject(working.data.settings)
    ? working.data.settings
    : {};
  const legacyData: Record<string, any> = isPlainObject(working.data.legacy)
    ? working.data.legacy
    : {};
  const otherStorageKeys: Record<string, any> = isPlainObject(working.data.otherStorageKeys)
    ? working.data.otherStorageKeys
    : {};
  const unknownDataFields: Record<string, any> = isPlainObject(working.data.unknownFields)
    ? working.data.unknownFields
    : {};
  const unknownRootFields: Record<string, any> = isPlainObject(working.unknownRootFields)
    ? working.unknownRootFields
    : {};

  for (const conflict of params.conflicts) {
    const choice = params.resolutions[conflict.id];
    const chosenValue = getChosenValue(conflict, choice);
    applySingleConflictToData(
      dataModules,
      settingsData,
      legacyData,
      otherStorageKeys,
      unknownDataFields,
      unknownRootFields,
      conflict,
      chosenValue
    );
  }

  // Reconstruir data.localStorage espelhando 1:1 módulos + chaves extras
  const nextLocalStorage: Record<string, unknown> = {};
  const prevLocalStorage = isPlainObject(working.data.localStorage) ? working.data.localStorage : {};
  const recordCounts: Record<string, number> = {};

  for (const mod of BACKUP_MODULES_REGISTRY) {
    let val: unknown;
    if (mod.category === 'data') {
      val = mod.id in dataModules ? dataModules[mod.id] : mod.defaultValue();
    } else if (mod.category === 'settings') {
      val = mod.primaryKey in settingsData ? settingsData[mod.primaryKey] : mod.defaultValue();
    } else {
      val = mod.id in legacyData ? legacyData[mod.id] : mod.defaultValue();
    }

    recordCounts[mod.id] = mod.countRecords(val);

    const shouldWrite = (() => {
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
      return (
        Object.prototype.hasOwnProperty.call(prevLocalStorage, mod.primaryKey) ||
        recordCounts[mod.id] > 0
      );
    })();

    if (shouldWrite) {
      nextLocalStorage[mod.primaryKey] = deepClone(val);
    }
  }

  Object.keys(otherStorageKeys)
    .sort()
    .forEach((k) => {
      if (!EXCLUDED_STORAGE_KEYS.has(k) && !REGISTERED_KEY_TO_MODULE.has(k)) {
        nextLocalStorage[k] = deepClone(otherStorageKeys[k]);
      }
    });

  const exportedKeys = Object.keys(nextLocalStorage).sort();
  const unregisteredKeys = Object.keys(otherStorageKeys).sort();
  const totalRecords = Object.values(recordCounts).reduce((acc, n) => acc + n, 0);
  const now = new Date();
  const createdAt = now.toISOString();
  const createdAtFormatted = now.toLocaleString('pt-BR');

  const calendarSelectedDate =
    typeof settingsData[STORAGE_KEYS.CALENDAR_SELECTED_DATE] === 'string' &&
    String(settingsData[STORAGE_KEYS.CALENDAR_SELECTED_DATE]).trim()
      ? String(settingsData[STORAGE_KEYS.CALENDAR_SELECTED_DATE]).trim()
      : undefined;

  const finalPayload: CompleteBackupPayload = {
    version: BACKUP_SCHEMA_VERSION,
    app: BACKUP_APP_NAME,
    exportTimestamp: createdAt,
    exportDateFormatted: createdAtFormatted,
    metadata: {
      application: BACKUP_APP_NAME,
      backupVersion: BACKUP_SCHEMA_VERSION,
      createdAt,
      createdAtFormatted,
      applicationVersion: working.metadata?.applicationVersion || '2027.1',
      format: 'complete-backup',
      complete: false,
    },
    manifest: {
      modules: working.manifest?.modules || BACKUP_MODULES_REGISTRY.map((m) => m.id),
      registeredModules: BACKUP_MODULES_REGISTRY.map((m) => m.id),
      storageSources: ['localStorage', 'sessionStorage', 'indexedDB'],
      exportedKeys,
      unregisteredKeys,
      recordCounts,
      totalRecords,
      validation: {
        valid: true,
        complete: false,
        warnings: [],
        errors: [],
      },
    },
    data: {
      localStorage: nextLocalStorage,
      sessionStorage: {},
      indexedDB: {},
      modules: dataModules,
      settings: settingsData,
      legacy: legacyData,
      ...(Object.keys(unknownDataFields).length > 0 ? { unknownFields: unknownDataFields } : {}),
      completedDays: deepClone((legacyData.legado_completed_days as string[]) || []),
      completedBlocks: deepClone((legacyData.legado_completed_blocks as string[]) || []),
      errorNotebook: deepClone((dataModules.caderno_erros as any[]) || []),
      verticalSyllabusProgress: deepClone((dataModules.edital_verticalizado as Record<string, any>) || {}),
      customMaterials: deepClone((dataModules.material_estudo_custom as Record<string, any>) || {}),
      materialLinks: deepClone((dataModules.material_links as any[]) || []),
      scheduleDayNotes: deepClone((dataModules.cronograma_notas as Record<string, string>) || {}),
      bancaNotes: deepClone((legacyData.legado_banca_notes as Record<string, any>) || {}),
      pomodoroFocusLogs: deepClone((dataModules.foco_logs as any[]) || []),
      pomodoroActiveState: deepClone(dataModules.pomodoro_ativo ?? null),
      studyResumeState: deepClone(dataModules.retomada_estudo ?? null),
      calendarSelectedDate,
      otherStorageKeys,
    },
    ...(Object.keys(unknownRootFields).length > 0 ? { unknownRootFields } : {}),
  };

  const canonical = buildIntegrityCanonicalTarget(finalPayload);
  const sha256 = await computeSha256Hex(canonical);
  const syncDigest = computeSyncDigest(canonical);

  finalPayload.integrity = {
    algorithm: 'SHA-256',
    sha256,
    syncDigest,
  };

  const report = validateBackupPayloadStructure(finalPayload, recordCounts, exportedKeys.length);
  finalPayload.metadata.complete = report.complete;
  finalPayload.manifest.validation = {
    valid: report.valid,
    complete: report.complete,
    warnings: report.warnings,
    errors: report.errors,
  };

  if (!report.valid || !report.complete) {
    throw new Error(
      report.errors[0] ||
        'O payload resultante da resolução de conflitos falhou na validação estrutural v2.3.'
    );
  }

  const jsonStr = JSON.stringify(finalPayload, null, 2);
  const sizeBytes =
    typeof Blob !== 'undefined'
      ? new Blob([jsonStr]).size
      : new TextEncoder().encode(jsonStr).byteLength;
  finalPayload.integrity.sizeBytes = sizeBytes;
  report.sha256 = sha256;
  report.syncDigest = syncDigest;
  report.sizeBytes = sizeBytes;

  return { payload: finalPayload, report };
}
