import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKUP_APP_NAME,
  BACKUP_MODULES_REGISTRY,
  BACKUP_SCHEMA_VERSION,
  STORAGE_KEYS,
} from '../src/utils/backupRegistry';
import type { CompleteBackupPayload } from '../src/utils/backupMigration';
import {
  buildIntegrityCanonicalTarget,
  computeSha256Hex,
  computeSyncDigest,
  validateBackupPayloadStructure,
  verifyChecksumIntegrity,
} from '../src/utils/backupValidator';
import { inspectBackupObject } from '../src/utils/backupRestoreService';
import { mergeBackupPayloads } from '../src/utils/threeWayBackupMergeService';
import { resolveInitialMaterialLinks } from '../src/components/MaterialLinksSection';

interface FixtureOverrides {
  edital?: Record<string, any>;
  errors?: any[];
  errorFlag?: string | null;
  errorAreas?: Record<string, any>;
  simulator?: Record<string, number> | null;
  customMaterials?: Record<string, any>;
  materialLinks?: any[];
  omitMaterialLinksFromLocalStorage?: boolean;
  scheduleNotes?: Record<string, string>;
  focusLogs?: any[];
  pomodoroActive?: any | null;
  studyResume?: any | null;
  calendarSelectedDate?: string | null;
  filterMacro?: string | null;
  filterOrigem?: string | null;
  filterPrioridade?: string | null;
  filterStatus?: string | null;
  materialSelectedModulo?: string | null;
  activeTab?: string | null;
  completedDays?: string[];
  completedBlocks?: string[];
  bancaNotes?: Record<string, any>;
  otherStorageKeys?: Record<string, unknown>;
  unknownFields?: Record<string, unknown>;
  unknownRootFields?: Record<string, unknown>;
}

async function createV23Payload(overrides: FixtureOverrides = {}): Promise<CompleteBackupPayload> {
  const modulesData: Record<string, unknown> = {
    edital_verticalizado: overrides.edital ?? {},
    caderno_erros: overrides.errors ?? [],
    caderno_areas_custom: overrides.errorAreas ?? {},
    material_estudo_custom: overrides.customMaterials ?? {},
    material_links: overrides.materialLinks ?? [],
    cronograma_notas: overrides.scheduleNotes ?? {},
    foco_logs: overrides.focusLogs ?? [],
    pomodoro_ativo: overrides.pomodoroActive ?? null,
    retomada_estudo: overrides.studyResume ?? null,
  };

  const settingsData: Record<string, unknown> = {
    [STORAGE_KEYS.ERROR_NOTEBOOK_CUSTOMIZED]: overrides.errorFlag ?? null,
    [STORAGE_KEYS.ERROR_NOTEBOOK_SIMULATOR]: overrides.simulator ?? null,
    [STORAGE_KEYS.CALENDAR_SELECTED_DATE]: overrides.calendarSelectedDate ?? null,
    [STORAGE_KEYS.VERTICAL_FILTER_MACRO]: overrides.filterMacro ?? null,
    [STORAGE_KEYS.VERTICAL_FILTER_ORIGEM]: overrides.filterOrigem ?? null,
    [STORAGE_KEYS.VERTICAL_FILTER_PRIORIDADE]: overrides.filterPrioridade ?? null,
    [STORAGE_KEYS.VERTICAL_FILTER_STATUS]: overrides.filterStatus ?? null,
    [STORAGE_KEYS.MATERIAL_SELECTED_MODULO]: overrides.materialSelectedModulo ?? null,
    [STORAGE_KEYS.ACTIVE_TAB]: overrides.activeTab ?? null,
  };

  const legacyData: Record<string, unknown> = {
    legado_completed_days: overrides.completedDays ?? [],
    legado_completed_blocks: overrides.completedBlocks ?? [],
    legado_banca_notes: overrides.bancaNotes ?? {},
  };

  const localStorageMap: Record<string, unknown> = {};
  const recordCounts: Record<string, number> = {};

  for (const mod of BACKUP_MODULES_REGISTRY) {
    let val: unknown;
    if (mod.category === 'data') val = modulesData[mod.id];
    else if (mod.category === 'settings') val = settingsData[mod.primaryKey];
    else val = legacyData[mod.id];

    recordCounts[mod.id] = mod.countRecords(val);

    if (mod.id === 'material_links' && overrides.omitMaterialLinksFromLocalStorage) {
      continue;
    }

    if (mod.isRawString) {
      if (typeof val === 'string' && val.trim() !== '') {
        localStorageMap[mod.primaryKey] = val;
      }
    } else if (
      mod.id === 'pomodoro_ativo' ||
      mod.id === 'retomada_estudo' ||
      mod.id === 'caderno_simulador'
    ) {
      if (val !== null && val !== undefined) {
        localStorageMap[mod.primaryKey] = val;
      }
    } else {
      localStorageMap[mod.primaryKey] = val;
    }
  }

  const otherStorageKeys = overrides.otherStorageKeys ?? {};
  for (const [k, v] of Object.entries(otherStorageKeys)) {
    localStorageMap[k] = v;
  }

  const registeredIds = BACKUP_MODULES_REGISTRY.map((m) => m.id);
  const totalRecords = Object.values(recordCounts).reduce((a, b) => a + b, 0);
  const nowIso = '2026-12-02T10:00:00.000Z';

  const payload: CompleteBackupPayload = {
    version: BACKUP_SCHEMA_VERSION,
    app: BACKUP_APP_NAME,
    exportTimestamp: nowIso,
    exportDateFormatted: '02/12/2026, 10:00:00',
    metadata: {
      application: BACKUP_APP_NAME,
      backupVersion: BACKUP_SCHEMA_VERSION,
      createdAt: nowIso,
      createdAtFormatted: '02/12/2026, 10:00:00',
      applicationVersion: '2027.1',
      format: 'complete-backup',
      complete: true,
    },
    manifest: {
      modules: registeredIds,
      registeredModules: registeredIds,
      storageSources: ['localStorage', 'sessionStorage', 'indexedDB'],
      exportedKeys: Object.keys(localStorageMap).sort(),
      unregisteredKeys: Object.keys(otherStorageKeys).sort(),
      recordCounts,
      totalRecords,
      validation: {
        valid: true,
        complete: true,
        warnings: [],
        errors: [],
      },
    },
    data: {
      localStorage: localStorageMap,
      sessionStorage: {},
      indexedDB: {},
      modules: modulesData,
      settings: settingsData,
      legacy: legacyData,
      ...(overrides.unknownFields ? { unknownFields: overrides.unknownFields } : {}),
      completedDays: legacyData.legado_completed_days as string[],
      completedBlocks: legacyData.legado_completed_blocks as string[],
      errorNotebook: modulesData.caderno_erros as any[],
      verticalSyllabusProgress: modulesData.edital_verticalizado as Record<string, any>,
      customMaterials: modulesData.material_estudo_custom as Record<string, any>,
      materialLinks: modulesData.material_links as any[],
      scheduleDayNotes: modulesData.cronograma_notas as Record<string, string>,
      bancaNotes: legacyData.legado_banca_notes as Record<string, any>,
      pomodoroFocusLogs: modulesData.foco_logs as any[],
      pomodoroActiveState: modulesData.pomodoro_ativo,
      studyResumeState: modulesData.retomada_estudo,
      calendarSelectedDate: overrides.calendarSelectedDate ?? undefined,
      otherStorageKeys,
    },
    ...(overrides.unknownRootFields ? { unknownRootFields: overrides.unknownRootFields } : {}),
  };

  const canonical = buildIntegrityCanonicalTarget(payload);
  payload.integrity = {
    algorithm: 'SHA-256',
    sha256: await computeSha256Hex(canonical),
    syncDigest: computeSyncDigest(canonical),
    sizeBytes: new Blob([JSON.stringify(payload)]).size,
  };

  return payload;
}

test('1. Somente LOCAL alterado preserva integralmente a mudança LOCAL (Regra A)', async () => {
  const base = await createV23Payload({
    edital: {
      'TP-01': {
        teoria: true,
        questoes: false,
        revisao: false,
        questoesFeitas: 10,
        questoesAcertos: 8,
        status: 'em_andamento',
        notas: 'Nota base',
      },
    },
    filterMacro: 'instrumentacao',
  });

  const local = await createV23Payload({
    edital: {
      'TP-01': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 24,
        questoesAcertos: 21,
        status: 'em_andamento',
        notas: 'Nota editada localmente',
      },
    },
    filterMacro: 'quimica_processos',
  });

  const remote = structuredClone(base);

  const baseSnap = structuredClone(base);
  const localSnap = structuredClone(local);
  const remoteSnap = structuredClone(remote);

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.hasBase, true);
  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.deepEqual(result.payload.data.verticalSyllabusProgress['TP-01'], {
    teoria: true,
    questoes: true,
    revisao: false,
    questoesFeitas: 24,
    questoesAcertos: 21,
    status: 'em_andamento',
    notas: 'Nota editada localmente',
  });
  assert.equal(
    result.payload.data.localStorage[STORAGE_KEYS.VERTICAL_FILTER_MACRO],
    'quimica_processos'
  );
  // Imutabilidade rigorosa dos 3 payloads
  assert.deepEqual(base, baseSnap);
  assert.deepEqual(local, localSnap);
  assert.deepEqual(remote, remoteSnap);
});

test('2. Somente REMOTO alterado preserva integralmente a mudança REMOTA (Regra B)', async () => {
  const base = await createV23Payload({
    scheduleNotes: { 'cal_b1': 'Anotação inicial' },
    errors: [
      {
        id: 'err-1',
        data: '01/12/2026',
        disciplina: 'Instrumentação',
        subtopico: 'Sensores',
        enunciadoResumido: 'PT-100',
        motivoErro: 'Erro de ponte',
        regraCorreta: 'R = R0 * (1 + alpha * dT)',
        revisado: false,
      },
    ],
  });

  const local = structuredClone(base);

  const remote = await createV23Payload({
    scheduleNotes: { 'cal_b1': 'Anotação atualizada no tablet' },
    errors: [
      {
        id: 'err-1',
        data: '01/12/2026',
        disciplina: 'Instrumentação',
        subtopico: 'Sensores',
        enunciadoResumido: 'PT-100',
        motivoErro: 'Erro de ponte',
        regraCorreta: 'PT-100 usa platina 100 ohm a 0°C com ligação a 3 fios.',
        revisado: true,
      },
    ],
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.deepEqual(result.payload.data.scheduleDayNotes, {
    cal_b1: 'Anotação atualizada no tablet',
  });
  assert.equal(result.payload.data.errorNotebook[0].revisado, true);
  assert.equal(
    result.payload.data.errorNotebook[0].regraCorreta,
    'PT-100 usa platina 100 ohm a 0°C com ligação a 3 fios.'
  );
});

test('3. Alterações idênticas nos dois lados convergem automaticamente (Regra C)', async () => {
  const base = await createV23Payload({
    edital: {
      'TP-02': {
        teoria: false,
        questoes: false,
        revisao: false,
        questoesFeitas: 0,
        questoesAcertos: 0,
        status: 'pendente',
        notas: '',
      },
    },
    simulator: { simInst: 70, simMec: 70, simQui: 70, simEle: 70, simGerais: 70 },
  });

  const local = await createV23Payload({
    edital: {
      'TP-02': {
        teoria: true,
        questoes: true,
        revisao: true,
        questoesFeitas: 30,
        questoesAcertos: 27,
        status: 'dominado',
        notas: 'Tópico dominado nos dois dispositivos',
      },
    },
    simulator: { simInst: 85, simMec: 70, simQui: 70, simEle: 70, simGerais: 70 },
  });

  const remote = structuredClone(local);

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.deepEqual(result.payload.data.verticalSyllabusProgress['TP-02'], {
    teoria: true,
    questoes: true,
    revisao: true,
    questoesFeitas: 30,
    questoesAcertos: 27,
    status: 'dominado',
    notas: 'Tópico dominado nos dois dispositivos',
  });
  assert.deepEqual(
    result.payload.data.localStorage[STORAGE_KEYS.ERROR_NOTEBOOK_SIMULATOR],
    { simInst: 85, simMec: 70, simQui: 70, simEle: 70, simGerais: 70 }
  );
});

test('4. Alterações independentes em campos diferentes mesclam campo a campo (Regra D)', async () => {
  const base = await createV23Payload({
    edital: {
      'TP-04': {
        teoria: false,
        questoes: false,
        revisao: false,
        questoesFeitas: 10,
        questoesAcertos: 8,
        status: 'pendente',
        notas: 'Base TP-04',
      },
    },
    simulator: { simInst: 80, simMec: 75, simQui: 78, simEle: 70, simGerais: 80 },
    errorAreas: {
      instrumentacao: { nomeCurto: 'Instrumentação', escopoInfo: 'Base' },
    },
  });

  // LOCAL mudou teoria + questoesFeitas + simInst + nomeCurto
  const local = await createV23Payload({
    edital: {
      'TP-04': {
        teoria: true,
        questoes: false,
        revisao: false,
        questoesFeitas: 25,
        questoesAcertos: 8,
        status: 'em_andamento',
        notas: 'Base TP-04',
      },
    },
    simulator: { simInst: 92, simMec: 75, simQui: 78, simEle: 70, simGerais: 80 },
    errorAreas: {
      instrumentacao: { nomeCurto: 'Instrumentação & Malhas', escopoInfo: 'Base' },
    },
  });

  // REMOTO mudou questoes + revisao + questoesAcertos + notas + simEle + escopoInfo
  const remote = await createV23Payload({
    edital: {
      'TP-04': {
        teoria: false,
        questoes: true,
        revisao: true,
        questoesFeitas: 10,
        questoesAcertos: 10,
        status: 'em_andamento',
        notas: 'Nota atualizada remotamente',
      },
    },
    simulator: { simInst: 80, simMec: 75, simQui: 78, simEle: 86, simGerais: 80 },
    errorAreas: {
      instrumentacao: { nomeCurto: 'Instrumentação', escopoInfo: 'TP-01..09 + PB' },
    },
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.deepEqual(result.payload.data.verticalSyllabusProgress['TP-04'], {
    teoria: true,
    questoes: true,
    revisao: true,
    questoesFeitas: 25,
    questoesAcertos: 10,
    status: 'dominado',
    notas: 'Nota atualizada remotamente',
  });
  assert.deepEqual(
    result.payload.data.localStorage[STORAGE_KEYS.ERROR_NOTEBOOK_SIMULATOR],
    { simInst: 92, simMec: 75, simQui: 78, simEle: 86, simGerais: 80 }
  );
  assert.deepEqual(
    result.payload.data.localStorage[STORAGE_KEYS.ERROR_NOTEBOOK_AREAS_CUSTOM],
    {
      instrumentacao: {
        nomeCurto: 'Instrumentação & Malhas',
        escopoInfo: 'TP-01..09 + PB',
      },
    }
  );
});

test('5. Alterações divergentes no mesmo campo geram conflito detalhado e bloqueiam payload seguro', async () => {
  const base = await createV23Payload({
    edital: {
      'TP-05': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 10,
        questoesAcertos: 7,
        status: 'em_andamento',
        notas: 'Texto inicial',
      },
    },
  });

  const local = await createV23Payload({
    edital: {
      'TP-05': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 10,
        questoesAcertos: 7,
        status: 'em_andamento',
        notas: 'Versão local da nota',
      },
    },
  });

  const remote = await createV23Payload({
    edital: {
      'TP-05': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 10,
        questoesAcertos: 7,
        status: 'em_andamento',
        notas: 'Versão remota da nota',
      },
    },
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, false);
  assert.equal(result.payload, null);
  assert.equal(result.conflicts.length, 1);

  const conflict = result.conflicts[0];
  assert.equal(conflict.moduleId, 'edital_verticalizado');
  assert.equal(conflict.recordKey, 'TP-05');
  assert.equal(conflict.field, 'notas');
  assert.equal(conflict.conflictType, 'divergent_note');
  assert.equal(conflict.baseValue, 'Texto inicial');
  assert.equal(conflict.localValue, 'Versão local da nota');
  assert.equal(conflict.remoteValue, 'Versão remota da nota');
  assert.equal(conflict.autoResolvable, false);
  assert.ok(conflict.reason.length > 10);
});

test('6. Exclusão LOCAL sem alteração REMOTA respeita a exclusão (Regra E)', async () => {
  const errBase1 = {
    id: 'err-keep',
    data: '01/12/2026',
    disciplina: 'Química',
    subtopico: 'pH',
    enunciadoResumido: 'Tampão',
    motivoErro: 'Cálculo',
    regraCorreta: 'Henderson-Hasselbalch',
    revisado: false,
  };
  const errBase2 = {
    id: 'err-del-local',
    data: '01/12/2026',
    disciplina: 'Eletricidade',
    subtopico: 'Motores',
    enunciadoResumido: 'Escorregamento',
    motivoErro: 'Fórmula',
    regraCorreta: 's = (ns - n)/ns',
    revisado: true,
  };

  const base = await createV23Payload({
    errors: [errBase1, errBase2],
    scheduleNotes: { 'cal-1': 'Manter', 'cal-2': 'Apagar no local' },
    edital: {
      'TP-10': {
        teoria: true,
        questoes: false,
        revisao: false,
        questoesFeitas: 5,
        questoesAcertos: 4,
        status: 'em_andamento',
        notas: 'Base',
      },
    },
  });

  const local = await createV23Payload({
    errors: [errBase1], // excluiu err-del-local
    scheduleNotes: { 'cal-1': 'Manter' }, // removeu chave cal-2
    edital: {}, // resetou TP-10 localmente
  });

  const remote = structuredClone(base); // não alterou nada

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.deepEqual(
    result.payload.data.errorNotebook.map((e) => e.id),
    ['err-keep']
  );
  assert.deepEqual(result.payload.data.scheduleDayNotes, { 'cal-1': 'Manter' });
  assert.deepEqual(result.payload.data.verticalSyllabusProgress, {});
});

test('7. Exclusão REMOTA sem alteração LOCAL respeita a exclusão (Regra E)', async () => {
  const errBase = {
    id: 'err-del-remote',
    data: '01/12/2026',
    disciplina: 'Fluidos',
    subtopico: 'Bernoulli',
    enunciadoResumido: 'Carga hidráulica',
    motivoErro: 'Unidades',
    regraCorreta: 'P/(rho*g) + v^2/(2g) + z = cte',
    revisado: false,
  };

  const base = await createV23Payload({
    errors: [errBase],
    materialLinks: [
      {
        id: 'lnk-del-remote',
        moduloId: 'geral',
        titulo: 'Link antigo',
        url: 'https://exemplo.com/antigo',
        tipo: 'web',
        dataAdicionado: '01/12/2026',
      },
    ],
  });

  const local = structuredClone(base);
  const remote = await createV23Payload({
    errors: [],
    materialLinks: [],
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.deepEqual(result.payload.data.errorNotebook, []);
  assert.deepEqual(result.payload.data.materialLinks, []);
  // Garante persistência explícita de [] em localStorage para evitar ressurreição de defaults
  assert.deepEqual(result.payload.data.localStorage[STORAGE_KEYS.MATERIAL_LINKS], []);
});

test('8. Exclusão LOCAL e modificação REMOTA geram conflito explícito (Regra F)', async () => {
  const errBase = {
    id: 'err-race-1',
    data: '01/12/2026',
    disciplina: 'Química',
    subtopico: 'Destilação',
    enunciadoResumido: 'Torre atmosférica',
    motivoErro: 'Cortes',
    regraCorreta: 'GLP sai no topo',
    revisado: false,
  };

  const base = await createV23Payload({ errors: [errBase] });
  const local = await createV23Payload({ errors: [] }); // excluiu localmente
  const remote = await createV23Payload({
    errors: [{ ...errBase, regraCorreta: 'GLP e nafta leve saem no topo da torre.', revisado: true }],
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, false);
  assert.equal(result.payload, null);
  assert.equal(result.conflicts.length, 1);

  const c = result.conflicts[0];
  assert.equal(c.moduleId, 'caderno_erros');
  assert.equal(c.recordKey, 'err-race-1');
  assert.equal(c.conflictType, 'local_deleted_remote_modified');
  assert.deepEqual(c.baseValue, errBase);
  assert.equal(c.localValue, undefined);
  assert.equal((c.remoteValue as any).revisado, true);
  assert.equal(c.autoResolvable, false);
});

test('9. Exclusão REMOTA e modificação LOCAL geram conflito explícito (Regra F)', async () => {
  const errBase = {
    id: 'err-race-2',
    data: '01/12/2026',
    disciplina: 'Instrumentação',
    subtopico: 'Válvulas',
    enunciadoResumido: 'Cv da válvula',
    motivoErro: 'Equação de vazão',
    regraCorreta: 'Q = Cv * sqrt(dP / G)',
    revisado: false,
  };

  const base = await createV23Payload({ errors: [errBase] });
  const local = await createV23Payload({
    errors: [{ ...errBase, motivoErro: 'Confundi gravidade específica com viscosidade.' }],
  });
  const remote = await createV23Payload({ errors: [] }); // excluiu remotamente

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, false);
  assert.equal(result.payload, null);
  assert.equal(result.conflicts.length, 1);

  const c = result.conflicts[0];
  assert.equal(c.moduleId, 'caderno_erros');
  assert.equal(c.recordKey, 'err-race-2');
  assert.equal(c.conflictType, 'remote_deleted_local_modified');
  assert.deepEqual(c.baseValue, errBase);
  assert.equal(
    (c.localValue as any).motivoErro,
    'Confundi gravidade específica com viscosidade.'
  );
  assert.equal(c.remoteValue, undefined);
  assert.equal(c.autoResolvable, false);
});

test('10. Ausência de BASE (basePayload = null) realiza união conservadora e aponta divergência irreconciliável (Regra G)', async () => {
  const local = await createV23Payload({
    errors: [
      {
        id: 'err-only-local',
        data: '01/12/2026',
        disciplina: 'Português',
        subtopico: 'Crase',
        enunciadoResumido: 'Antes de pronome',
        motivoErro: 'Esqueci exceção',
        regraCorreta: 'Não há crase antes de pronome indefinido.',
        revisado: true,
      },
    ],
    completedDays: ['2027-01-05'],
  });

  const remote = await createV23Payload({
    errors: [
      {
        id: 'err-only-remote',
        data: '02/12/2026',
        disciplina: 'Matemática',
        subtopico: 'Logaritmos',
        enunciadoResumido: 'Mudança de base',
        motivoErro: 'Inverteu numerador',
        regraCorreta: 'log_b(a) = ln(a)/ln(b)',
        revisado: false,
      },
    ],
    completedDays: ['2027-01-06'],
  });

  const unionRes = await mergeBackupPayloads(null, local, remote);
  assert.equal(unionRes.hasBase, false);
  assert.equal(unionRes.canApply, true);
  assert.equal(unionRes.conflicts.length, 0);
  assert.ok(unionRes.payload);
  assert.deepEqual(
    unionRes.payload.data.errorNotebook.map((e) => e.id),
    ['err-only-local', 'err-only-remote']
  );
  assert.deepEqual(unionRes.payload.data.completedDays, ['2027-01-05', '2027-01-06']);
  assert.ok(unionRes.diagnostics.some((d) => d.code === 'no_base_conservative_union'));

  // Com divergência irreconciliável sem BASE -> conflito
  const localDiv = await createV23Payload({
    scheduleNotes: { 'blk-1': 'Nota A' },
  });
  const remoteDiv = await createV23Payload({
    scheduleNotes: { 'blk-1': 'Nota B' },
  });
  const conflictRes = await mergeBackupPayloads(null, localDiv, remoteDiv);
  assert.equal(conflictRes.canApply, false);
  assert.equal(conflictRes.payload, null);
  assert.equal(conflictRes.conflicts.length, 1);
  assert.equal(conflictRes.conflicts[0].baseValue, undefined);
});

test('11. IDs duplicados divergentes dentro do mesmo snapshot não são sobrescritos silenciosamente e geram conflito + diagnóstico', async () => {
  const base = await createV23Payload();

  const local = await createV23Payload({
    errors: [
      {
        id: 'err-dup-id',
        data: '01/12/2026',
        disciplina: 'Química',
        subtopico: 'Estequiometria',
        enunciadoResumido: 'Reagente limitante',
        motivoErro: 'Razão molar A',
        regraCorreta: 'Regra 1',
        revisado: false,
      },
      {
        id: 'err-dup-id',
        data: '01/12/2026',
        disciplina: 'Química',
        subtopico: 'Estequiometria',
        enunciadoResumido: 'Reagente limitante',
        motivoErro: 'Razão molar B diferente',
        regraCorreta: 'Regra 2 diferente',
        revisado: true,
      },
    ],
  });

  const remote = await createV23Payload();

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, false);
  assert.equal(result.payload, null);
  assert.ok(
    result.conflicts.some(
      (c) =>
        c.moduleId === 'caderno_erros' &&
        c.recordKey === 'err-dup-id' &&
        c.conflictType === 'duplicate_id_divergence' &&
        c.autoResolvable === false
    )
  );
  assert.ok(
    result.diagnostics.some(
      (d) => d.code === 'duplicate_divergent_id' && d.severity === 'error'
    )
  );
});

test('12. Registros sem identificador geram diagnóstico explícito e bloqueiam aplicação automática', async () => {
  const base = await createV23Payload();
  const local = await createV23Payload({
    customMaterials: {
      'sec-1': {
        notes: 'Ok',
        mindMaps: [
          {
            id: '',
            secaoId: 'sec-1',
            titulo: 'Mapa sem ID',
            tipo: 'image',
            url: 'https://exemplo.com/a.png',
            dataAdicionado: '02/12/2026',
          },
        ],
      },
    },
  });
  const remote = await createV23Payload();

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, false);
  assert.equal(result.payload, null);
  assert.ok(
    result.conflicts.some(
      (c) =>
        c.moduleId === 'material_estudo_custom' &&
        c.conflictType === 'invalid_record_identity' &&
        c.field === 'id' &&
        c.autoResolvable === false
    )
  );
  assert.ok(
    result.diagnostics.some(
      (d) => d.code === 'missing_record_identifier' && d.severity === 'error'
    )
  );
});

test('13. ErrorEntry com alterações independentes (revisado no LOCAL vs regraCorreta no REMOTO) mescla campo a campo sem conflito', async () => {
  const baseEntry = {
    id: 'err-field-merge',
    data: '01/12/2026',
    disciplina: 'Mecânica, Fluidos, Termodinâmica & Equipamentos',
    origem: 'ambos' as const,
    subtopico: 'NPSH e Cavitação',
    enunciadoResumido: 'Comparação NPSHd vs NPSHr.',
    motivoErro: 'Inverti sinal da pressão de vapor.',
    regraCorreta: 'NPSHd deve superar NPSHr.',
    revisado: false,
  };

  const base = await createV23Payload({ errors: [baseEntry] });

  // LOCAL apenas marcou como revisado
  const local = await createV23Payload({
    errors: [{ ...baseEntry, revisado: true }],
  });

  // REMOTO apenas aprimorou a regraCorreta
  const remote = await createV23Payload({
    errors: [
      {
        ...baseEntry,
        regraCorreta: 'NPSHd >= NPSHr + margem de segurança; Pv reduz NPSHd.',
      },
    ],
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.equal(result.payload.data.errorNotebook.length, 1);
  assert.deepEqual(result.payload.data.errorNotebook[0], {
    ...baseEntry,
    revisado: true,
    regraCorreta: 'NPSHd >= NPSHr + margem de segurança; Pv reduz NPSHd.',
  });
});

test('14. Notas vazias ("") funcionam como exclusão intencional em Edital, Material de Estudo e Cronograma sem ressurreição', async () => {
  const base = await createV23Payload({
    edital: {
      'TP-11': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 15,
        questoesAcertos: 12,
        status: 'em_andamento',
        notas: 'Nota que será apagada no notebook',
      },
    },
    customMaterials: {
      'sec-qui-1': {
        notes: 'Mnemônico antigo para apagar',
        mindMaps: [],
      },
    },
    scheduleNotes: {
      'cal_2027-02-01_b1': 'Anotação do dia para limpar',
    },
  });

  // LOCAL limpou todas as notas definindo ""
  const local = await createV23Payload({
    edital: {
      'TP-11': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 15,
        questoesAcertos: 12,
        status: 'em_andamento',
        notas: '',
      },
    },
    customMaterials: {
      'sec-qui-1': {
        notes: '',
        mindMaps: [],
      },
    },
    scheduleNotes: {
      'cal_2027-02-01_b1': '',
    },
  });

  // REMOTO manteve as notas da BASE (alterou revisao em TP-11 para provar merge independente)
  const remote = await createV23Payload({
    edital: {
      'TP-11': {
        teoria: true,
        questoes: true,
        revisao: true,
        questoesFeitas: 15,
        questoesAcertos: 12,
        status: 'dominado',
        notas: 'Nota que será apagada no notebook',
      },
    },
    customMaterials: {
      'sec-qui-1': {
        notes: 'Mnemônico antigo para apagar',
        mindMaps: [],
      },
    },
    scheduleNotes: {
      'cal_2027-02-01_b1': 'Anotação do dia para limpar',
    },
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.equal(result.payload.data.verticalSyllabusProgress['TP-11'].notas, '');
  assert.equal(result.payload.data.verticalSyllabusProgress['TP-11'].revisao, true);
  assert.equal(result.payload.data.verticalSyllabusProgress['TP-11'].status, 'dominado');
  assert.equal(result.payload.data.customMaterials['sec-qui-1'].notes, '');
  assert.equal(result.payload.data.scheduleDayNotes?.['cal_2027-02-01_b1'], '');

  // Mas se LOCAL apagou ("") e REMOTO editou o texto -> conflito real!
  const remoteEdited = await createV23Payload({
    edital: {
      'TP-11': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 15,
        questoesAcertos: 12,
        status: 'em_andamento',
        notas: 'Texto editado no celular',
      },
    },
    customMaterials: {
      'sec-qui-1': { notes: 'Mnemônico antigo para apagar', mindMaps: [] },
    },
    scheduleNotes: { 'cal_2027-02-01_b1': 'Anotação do dia para limpar' },
  });

  const conflictRes = await mergeBackupPayloads(base, local, remoteEdited);
  assert.equal(conflictRes.canApply, false);
  assert.equal(conflictRes.conflicts.length, 1);
  assert.equal(conflictRes.conflicts[0].field, 'notas');
  assert.equal(conflictRes.conflicts[0].localValue, '');
  assert.equal(conflictRes.conflicts[0].remoteValue, 'Texto editado no celular');
});

test('15. Arrays com remoções (completedDays e completedBlocks) respeitam remoções relativas à BASE e preservam adições', async () => {
  const base = await createV23Payload({
    completedDays: ['2027-01-04', '2027-01-05', '2027-01-06'],
    completedBlocks: ['blk-1', 'blk-2'],
  });

  // LOCAL removeu 2027-01-05 e adicionou 2027-01-07; removeu blk-1
  const local = await createV23Payload({
    completedDays: ['2027-01-04', '2027-01-06', '2027-01-07'],
    completedBlocks: ['blk-2'],
  });

  // REMOTO removeu 2027-01-06 e adicionou 2027-01-08; adicionou blk-3
  const remote = await createV23Payload({
    completedDays: ['2027-01-04', '2027-01-05', '2027-01-08'],
    completedBlocks: ['blk-1', 'blk-2', 'blk-3'],
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.deepEqual(result.payload.data.completedDays, [
    '2027-01-04',
    '2027-01-07',
    '2027-01-08',
  ]);
  assert.deepEqual(result.payload.data.completedBlocks, ['blk-2', 'blk-3']);
});

test('16. Mapas mentais cobrem adição, edição independente, exclusão e conflito', async () => {
  const mmKeepEdit = {
    id: 'mm-1',
    secaoId: 'sec-1',
    titulo: 'PID Original',
    tipo: 'image' as const,
    url: 'https://exemplo.com/pid-v1.png',
    dataAdicionado: '01/12/2026',
  };
  const mmDeleteRemote = {
    id: 'mm-2',
    secaoId: 'sec-1',
    titulo: 'Mapa Removido no Remoto',
    tipo: 'pdf' as const,
    url: 'https://exemplo.com/old.pdf',
    dataAdicionado: '01/12/2026',
  };

  const base = await createV23Payload({
    customMaterials: {
      'sec-1': { notes: '', mindMaps: [mmKeepEdit, mmDeleteRemote] },
    },
  });

  const local = await createV23Payload({
    customMaterials: {
      'sec-1': {
        notes: '',
        mindMaps: [
          { ...mmKeepEdit, titulo: 'PID Revisado Localmente' },
          mmDeleteRemote,
          {
            id: 'mm-3-local',
            secaoId: 'sec-1',
            titulo: 'Novo Mapa Local',
            tipo: 'image',
            url: 'https://exemplo.com/novo-local.png',
            dataAdicionado: '02/12/2026',
          },
        ],
      },
    },
  });

  const remote = await createV23Payload({
    customMaterials: {
      'sec-1': {
        notes: '',
        mindMaps: [
          { ...mmKeepEdit, url: 'https://exemplo.com/pid-v2.png' }, // editou apenas URL
          // excluiu mm-2 sem local modificar
          {
            id: 'mm-4-remote',
            secaoId: 'sec-1',
            titulo: 'Novo Mapa Remoto',
            tipo: 'pdf',
            url: 'https://exemplo.com/novo-remoto.pdf',
            dataAdicionado: '02/12/2026',
          },
        ],
      },
    },
  });

  const okRes = await mergeBackupPayloads(base, local, remote);
  assert.equal(okRes.canApply, true);
  assert.equal(okRes.conflicts.length, 0);
  assert.ok(okRes.payload);

  const maps = okRes.payload.data.customMaterials['sec-1'].mindMaps;
  assert.deepEqual(
    maps.map((m: any) => m.id),
    ['mm-1', 'mm-3-local', 'mm-4-remote']
  );
  assert.equal(maps[0].titulo, 'PID Revisado Localmente');
  assert.equal(maps[0].url, 'https://exemplo.com/pid-v2.png');

  // Conflito quando LOCAL edita título e REMOTO também edita título diferente
  const remoteConflict = await createV23Payload({
    customMaterials: {
      'sec-1': {
        notes: '',
        mindMaps: [{ ...mmKeepEdit, titulo: 'PID Título Conflitante Remoto' }],
      },
    },
  });
  const conflictRes = await mergeBackupPayloads(base, local, remoteConflict);
  assert.equal(conflictRes.canApply, false);
  assert.ok(
    conflictRes.conflicts.some(
      (c) =>
        c.moduleId === 'material_estudo_custom' &&
        c.recordKey === 'sec-1.mindMaps.mm-1' &&
        c.field === 'titulo'
    )
  );
});

test('17. Base64 superior a 6 MB é preservado bit a bit sem compressão ou truncamento', async () => {
  // ~6.4 MB exatos de payload Base64 sintético válido
  const chunk = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5+/';
  const payload64Body = chunk.repeat(132_000); // ~6.6 MB
  const largeDataUrl = `data:application/pdf;base64,${payload64Body}`;
  assert.ok(largeDataUrl.length > 6 * 1024 * 1024);

  const base = await createV23Payload();
  const local = await createV23Payload({
    customMaterials: {
      'sec-large': {
        notes: 'Apostila pesada local',
        mindMaps: [
          {
            id: 'mm-large-6mb',
            secaoId: 'sec-large',
            titulo: 'PDF 6MB+',
            tipo: 'pdf',
            url: largeDataUrl,
            dataAdicionado: '02/12/2026',
            tamanhoKb: Math.round((largeDataUrl.length * 3) / 4 / 1024),
          },
        ],
      },
    },
  });
  const remote = await createV23Payload({
    completedDays: ['2027-01-15'],
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  const mergedUrl = result.payload.data.customMaterials['sec-large'].mindMaps[0].url;
  assert.equal(mergedUrl.length, largeDataUrl.length);
  assert.equal(mergedUrl, largeDataUrl);
});

test('18. Campos desconhecidos permitidos (unknownFields e unknownRootFields) suportam merge 3-vias e exclusões', async () => {
  const base = await createV23Payload({
    unknownFields: {
      futureWidget: { enabled: true, theme: 'light', obsoleteKey: 'drop-me' },
    },
    unknownRootFields: {
      schemaTag: 'v1',
      toDeleteRemotely: 'bye',
    },
  });

  const local = await createV23Payload({
    unknownFields: {
      futureWidget: { enabled: false, theme: 'light', obsoleteKey: 'drop-me' },
    },
    unknownRootFields: {
      schemaTag: 'v1',
      toDeleteRemotely: 'bye',
      localOnlyTag: 42,
    },
  });

  const remote = await createV23Payload({
    unknownFields: {
      futureWidget: { enabled: true, theme: 'dark' }, // mudou theme e excluiu obsoleteKey
    },
    unknownRootFields: {
      schemaTag: 'v1',
      // excluiu toDeleteRemotely e adicionou remoteOnlyTag
      remoteOnlyTag: 'ok',
    },
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.deepEqual(result.payload.data.unknownFields, {
    futureWidget: { enabled: false, theme: 'dark' },
  });
  assert.deepEqual(result.payload.unknownRootFields, {
    schemaTag: 'v1',
    localOnlyTag: 42,
    remoteOnlyTag: 'ok',
  });
});

test('19. Integridade SHA-256 e validação estrutural do resultado final v2.3', async () => {
  const base = await createV23Payload({ completedDays: ['2027-01-04'] });
  const local = await createV23Payload({ completedDays: ['2027-01-04', '2027-01-05'] });
  const remote = await createV23Payload({ completedDays: ['2027-01-04', '2027-01-06'] });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.ok(result.payload);
  assert.ok(result.payload.integrity);
  assert.match(result.payload.integrity!.sha256, /^[a-f0-9]{64}$/);
  assert.equal(await verifyChecksumIntegrity(result.payload), 'verified');

  const structure = validateBackupPayloadStructure(result.payload);
  assert.equal(structure.valid, true);
  assert.equal(structure.complete, true);

  const inspection = await inspectBackupObject(result.payload);
  assert.equal(inspection.canRestore, true);
  assert.equal(inspection.checksumStatus, 'verified');
});

test('20. Rejeição de payloads incompatíveis ou adulterados em BASE, LOCAL ou REMOTO', async () => {
  const valid = await createV23Payload();
  const legacyV22 = {
    version: '2.2',
    metadata: { backupVersion: '2.2' },
    data: {
      completedDays: [],
      errorNotebook: [],
      verticalSyllabusProgress: {},
      customMaterials: {},
      materialLinks: [],
    },
  } as unknown as CompleteBackupPayload;

  await assert.rejects(() => mergeBackupPayloads(legacyV22, valid, valid), /base incompatível/i);
  await assert.rejects(() => mergeBackupPayloads(valid, legacyV22, valid), /local incompatível/i);
  await assert.rejects(() => mergeBackupPayloads(valid, valid, legacyV22), /remoto incompatível/i);

  const tampered = await createV23Payload({ completedDays: ['2027-01-09'] });
  tampered.data.localStorage[STORAGE_KEYS.COMPLETED_DAYS] = ['ADULTERADO'];
  await assert.rejects(() => mergeBackupPayloads(valid, valid, tampered), /SHA-256 divergente/i);
});

test('21. Cobertura de cronômetro ativo, retomada de estudo, logs Pomodoro e configurações rawString em 3 vias', async () => {
  const basePomodoro = {
    sessionId: 'sess-100',
    dateKey: '2026-12-01',
    topicTitle: 'Instrumentação',
    subjectTitle: 'Instrumentação',
    phase: 'focus' as const,
    phaseIndex: 1,
    phaseTotalSeconds: 3000,
    secondsRemaining: 1800,
    isRunning: false,
    isPaused: true,
    phaseStartedAtMs: null,
    accumulatedPhaseSecondsBeforeSlice: 1200,
    soundEnabled: true,
    lastCheckpointAt: 1796100000000,
    completedPhaseEvents: [],
  };

  const base = await createV23Payload({
    pomodoroActive: basePomodoro,
    activeTab: 'edital',
    focusLogs: [
      {
        id: 'log-1',
        dateKey: '2026-12-01',
        startedAt: 1796100000000,
        endedAt: 1796101200000,
        durationSeconds: 1200,
        type: 'focus',
        status: 'completed',
      },
    ],
  });

  // LOCAL concluiu e limpou pomodoroAtivo, mudou aba ativa e adicionou log-2
  const local = await createV23Payload({
    pomodoroActive: null,
    activeTab: 'cronograma',
    focusLogs: [
      {
        id: 'log-1',
        dateKey: '2026-12-01',
        startedAt: 1796100000000,
        endedAt: 1796101200000,
        durationSeconds: 1200,
        type: 'focus',
        status: 'completed',
      },
      {
        id: 'log-2',
        dateKey: '2026-12-01',
        startedAt: 1796101200000,
        endedAt: 1796103000000,
        durationSeconds: 1800,
        type: 'focus',
        status: 'completed',
      },
    ],
  });

  // REMOTO manteve pomodoroAtivo e aba da BASE, adicionou log-3
  const remote = await createV23Payload({
    pomodoroActive: basePomodoro,
    activeTab: 'edital',
    focusLogs: [
      {
        id: 'log-1',
        dateKey: '2026-12-01',
        startedAt: 1796100000000,
        endedAt: 1796101200000,
        durationSeconds: 1200,
        type: 'focus',
        status: 'completed',
      },
      {
        id: 'log-3',
        dateKey: '2026-12-02',
        startedAt: 1796186400000,
        endedAt: 1796189400000,
        durationSeconds: 3000,
        type: 'focus',
        status: 'completed',
      },
    ],
  });

  const result = await mergeBackupPayloads(base, local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.payload);
  assert.equal(result.payload.data.pomodoroActiveState, null);
  assert.equal(result.payload.data.localStorage[STORAGE_KEYS.ACTIVE_TAB], 'cronograma');
  assert.deepEqual(
    result.payload.data.pomodoroFocusLogs?.map((l) => l.id),
    ['log-1', 'log-2', 'log-3']
  );
});

test('22. Links padrão excluídos não são reinseridos após merge 3-vias nem na reinicialização de MaterialLinksSection', async () => {
  // 1. Semeado inicialmente com links padrão (simulando armazenamento virgem null -> defaults)
  const initialDefaults = resolveInitialMaterialLinks(null);
  assert.ok(initialDefaults.length >= 2);
  const removedDefault = initialDefaults[0];
  const keptDefaults = initialDefaults.slice(1);

  const base = await createV23Payload({
    materialLinks: initialDefaults,
  });

  // LOCAL excluiu o primeiro link padrão; REMOTO não mexeu
  const localPartial = await createV23Payload({
    materialLinks: keptDefaults,
  });
  const remoteUntouched = structuredClone(base);

  const partialMerge = await mergeBackupPayloads(base, localPartial, remoteUntouched);
  assert.equal(partialMerge.canApply, true);
  assert.ok(partialMerge.payload);

  const mergedPartialIds = partialMerge.payload.data.materialLinks.map((l) => l.id);
  assert.equal(mergedPartialIds.includes(removedDefault.id), false);

  // Ao recarregar MaterialLinksSection com o JSON salvo após o merge, o link excluído NÃO ressuscita
  const reloadedPartial = resolveInitialMaterialLinks(
    JSON.stringify(partialMerge.payload.data.localStorage[STORAGE_KEYS.MATERIAL_LINKS])
  );
  assert.equal(
    reloadedPartial.some((l) => l.id === removedDefault.id),
    false
  );
  assert.equal(reloadedPartial.length, keptDefaults.length);

  // 2. Exclusão TOTAL de todos os links padrão -> lista vazia [] não ressuscita INITIAL_DEFAULT_LINKS
  const localDeletedAll = await createV23Payload({
    materialLinks: [],
  });
  const emptyMerge = await mergeBackupPayloads(base, localDeletedAll, remoteUntouched);
  assert.equal(emptyMerge.canApply, true);
  assert.ok(emptyMerge.payload);
  assert.deepEqual(emptyMerge.payload.data.materialLinks, []);
  assert.deepEqual(emptyMerge.payload.data.localStorage[STORAGE_KEYS.MATERIAL_LINKS], []);

  const reloadedEmpty = resolveInitialMaterialLinks(
    JSON.stringify(emptyMerge.payload.data.localStorage[STORAGE_KEYS.MATERIAL_LINKS])
  );
  assert.deepEqual(reloadedEmpty, []);
});
