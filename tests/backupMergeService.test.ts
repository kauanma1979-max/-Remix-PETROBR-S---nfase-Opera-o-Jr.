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
import { mergeBackupPayloads } from '../src/utils/backupMergeService';

interface FixtureOverrides {
  edital?: Record<string, any>;
  errors?: any[];
  errorFlag?: string | null;
  errorAreas?: Record<string, any>;
  simulator?: Record<string, number> | null;
  customMaterials?: Record<string, any>;
  materialLinks?: any[];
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
  const nowIso = '2026-12-01T12:00:00.000Z';

  const payload: CompleteBackupPayload = {
    version: BACKUP_SCHEMA_VERSION,
    app: BACKUP_APP_NAME,
    exportTimestamp: nowIso,
    exportDateFormatted: '01/12/2026, 12:00:00',
    metadata: {
      application: BACKUP_APP_NAME,
      backupVersion: BACKUP_SCHEMA_VERSION,
      createdAt: nowIso,
      createdAtFormatted: '01/12/2026, 12:00:00',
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

test('1. Mesclagem sem conflitos entre dois dispositivos diferentes', async () => {
  const local = await createV23Payload({
    edital: {
      'TP-01': {
        teoria: true,
        questoes: false,
        revisao: false,
        questoesFeitas: 15,
        questoesAcertos: 12,
        status: 'em_andamento',
        notas: 'Resumo local TP-01',
      },
    },
    errors: [
      {
        id: 'err-local-1',
        data: '28/11/2026',
        disciplina: 'Instrumentação',
        subtopico: 'Malha 4-20 mA',
        enunciadoResumido: 'Resistência de carga máxima.',
        motivoErro: 'Erro na conversão mA.',
        regraCorreta: 'Aplicar Lei de Ohm V = R * I.',
        revisado: false,
      },
    ],
    scheduleNotes: { 'cal-2027-01-10': 'Sessão manhã concluída no notebook.' },
    calendarSelectedDate: '2027-01-10',
  });

  const remote = await createV23Payload({
    edital: {
      'TP-02': {
        teoria: true,
        questoes: true,
        revisao: true,
        questoesFeitas: 40,
        questoesAcertos: 35,
        status: 'dominado',
        notas: 'Resumo remoto TP-02',
      },
    },
    errors: [
      {
        id: 'err-remote-1',
        data: '29/11/2026',
        disciplina: 'Química',
        subtopico: 'Termodinâmica',
        enunciadoResumido: 'Primeira lei em sistema fechado.',
        motivoErro: 'Sinal do trabalho invertido.',
        regraCorreta: 'ΔU = Q - W conforme convenção adotada.',
        revisado: true,
      },
    ],
    scheduleNotes: { 'cal-2027-01-11': 'Revisão feita no tablet.' },
    filterMacro: 'quimica_processos',
  });

  const result = await mergeBackupPayloads(local, remote);

  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.equal(Object.keys(result.payload.data.verticalSyllabusProgress).length, 2);
  assert.equal(result.payload.data.errorNotebook.length, 2);
  assert.deepEqual(result.payload.data.scheduleDayNotes, {
    'cal-2027-01-10': 'Sessão manhã concluída no notebook.',
    'cal-2027-01-11': 'Revisão feita no tablet.',
  });
  assert.equal(
    result.payload.data.localStorage[STORAGE_KEYS.CALENDAR_SELECTED_DATE],
    '2027-01-10'
  );
  assert.equal(
    result.payload.data.localStorage[STORAGE_KEYS.VERTICAL_FILTER_MACRO],
    'quimica_processos'
  );

  const inspection = await inspectBackupObject(result.payload);
  assert.equal(inspection.canRestore, true);
  assert.equal(inspection.checksumStatus, 'verified');
});

test('2. Logs Pomodoro únicos em cada dispositivo são unidos sem perda', async () => {
  const local = await createV23Payload({
    focusLogs: [
      {
        id: 'seg-local-1',
        dateKey: '2026-11-28',
        startedAt: 1795850000000,
        endedAt: 1795853000000,
        durationSeconds: 3000,
        macroAreaId: 'instrumentacao',
        type: 'focus',
        status: 'completed',
      },
    ],
  });

  const remote = await createV23Payload({
    focusLogs: [
      {
        id: 'seg-remote-2',
        dateKey: '2026-11-29',
        startedAt: 1795936400000,
        endedAt: 1795939400000,
        durationSeconds: 3000,
        macroAreaId: 'eletricidade',
        type: 'focus',
        status: 'completed',
      },
    ],
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.payload.data.pomodoroFocusLogs?.length, 2);
  assert.deepEqual(
    result.payload.data.pomodoroFocusLogs?.map((s) => s.id),
    ['seg-local-1', 'seg-remote-2']
  );
});

test('3. Logs Pomodoro idênticos nos dois dispositivos são deduplicados', async () => {
  const sharedSegment = {
    id: 'seg-shared-1',
    dateKey: '2026-11-28',
    startedAt: 1795850000000,
    endedAt: 1795853000000,
    durationSeconds: 3000,
    macroAreaId: 'instrumentacao',
    topicTitle: 'Controladores PID',
    type: 'focus' as const,
    status: 'completed' as const,
  };

  const local = await createV23Payload({ focusLogs: [sharedSegment] });
  const remote = await createV23Payload({ focusLogs: [{ ...sharedSegment }] });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.payload.data.pomodoroFocusLogs?.length, 1);
  assert.equal(result.payload.manifest.recordCounts.foco_logs, 1);
});

test('4. Logs Pomodoro com mesmo ID e valores divergentes geram conflito', async () => {
  const local = await createV23Payload({
    focusLogs: [
      {
        id: 'seg-conflict-1',
        dateKey: '2026-11-28',
        startedAt: 1795850000000,
        endedAt: 1795853000000,
        durationSeconds: 3000,
        topicTitle: 'Válvulas de Controle',
        type: 'focus',
        status: 'completed',
      },
    ],
  });

  const remote = await createV23Payload({
    focusLogs: [
      {
        id: 'seg-conflict-1',
        dateKey: '2026-11-28',
        startedAt: 1795850000000,
        endedAt: 1795851800000,
        durationSeconds: 1800,
        topicTitle: 'Válvulas de Controle',
        type: 'focus',
        status: 'interrupted',
      },
    ],
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, false);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].moduleId, 'foco_logs');
  assert.equal(result.conflicts[0].recordKey, 'seg-conflict-1');
  assert.equal(result.conflicts[0].conflictType, 'divergent_record');
});

test('5. Edital Verticalizado com progresso complementar é mesclado', async () => {
  const local = await createV23Payload({
    edital: {
      'TP-03': {
        teoria: true,
        questoes: false,
        revisao: false,
        questoesFeitas: 0,
        questoesAcertos: 0,
        status: 'em_andamento',
        notas: 'Nota feita apenas no PC',
      },
    },
  });

  const remote = await createV23Payload({
    edital: {
      'TP-03': {
        teoria: false,
        questoes: true,
        revisao: true,
        questoesFeitas: 25,
        questoesAcertos: 21,
        status: 'em_andamento',
        notas: '',
      },
    },
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);

  const mergedTopic = result.payload.data.verticalSyllabusProgress['TP-03'];
  assert.equal(mergedTopic.teoria, true);
  assert.equal(mergedTopic.questoes, true);
  assert.equal(mergedTopic.revisao, true);
  assert.equal(mergedTopic.status, 'dominado');
  assert.equal(mergedTopic.notas, 'Nota feita apenas no PC');
  assert.equal(mergedTopic.questoesFeitas, 25);
  assert.equal(mergedTopic.questoesAcertos, 21);
});

test('6. Edital Verticalizado com notas diferentes no mesmo tópico gera conflito', async () => {
  const local = await createV23Payload({
    edital: {
      'TP-05': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 10,
        questoesAcertos: 8,
        status: 'em_andamento',
        notas: 'Focar em transmissores diferenciais.',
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
        questoesAcertos: 8,
        status: 'em_andamento',
        notas: 'Revisar calibração de zero e span.',
      },
    },
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, false);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].moduleId, 'edital_verticalizado');
  assert.equal(result.conflicts[0].recordKey, 'TP-05.notas');
  assert.equal(result.conflicts[0].conflictType, 'divergent_note');
  assert.equal(result.conflicts[0].localValue, 'Focar em transmissores diferenciais.');
  assert.equal(result.conflicts[0].remoteValue, 'Revisar calibração de zero e span.');
});

test('7. Contadores de questões do Edital não são somados de forma duplicada', async () => {
  const local = await createV23Payload({
    edital: {
      'TP-08': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 20,
        questoesAcertos: 17,
        status: 'em_andamento',
        notas: '',
      },
    },
  });

  const remote = await createV23Payload({
    edital: {
      'TP-08': {
        teoria: true,
        questoes: true,
        revisao: false,
        questoesFeitas: 32,
        questoesAcertos: 26,
        status: 'em_andamento',
        notas: '',
      },
    },
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, true);
  const topic = result.payload.data.verticalSyllabusProgress['TP-08'];
  assert.equal(topic.questoesFeitas, 32);
  assert.equal(topic.questoesAcertos, 26);
  assert.notEqual(topic.questoesFeitas, 52);
  assert.notEqual(topic.questoesAcertos, 43);
  assert.ok(topic.questoesAcertos <= topic.questoesFeitas);
  assert.ok(result.warnings.some((w) => w.includes('TP-08')));
});

test('8. Caderno de Erros une erros de IDs distintos', async () => {
  const local = await createV23Payload({
    errors: [
      {
        id: 'err-A',
        data: '25/11/2026',
        disciplina: 'Mecânica',
        subtopico: 'Bombas Centrífugas',
        enunciadoResumido: 'Cavitação e NPSH.',
        motivoErro: 'Trocou NPSHd por NPSHr.',
        regraCorreta: 'NPSHd > NPSHr sempre.',
        revisado: false,
      },
    ],
    errorFlag: 'true',
  });

  const remote = await createV23Payload({
    errors: [
      {
        id: 'err-B',
        data: '26/11/2026',
        disciplina: 'Eletricidade',
        subtopico: 'Motores de Indução',
        enunciadoResumido: 'Escorregamento nominal.',
        motivoErro: 'Esqueceu polos no cálculo de ns.',
        regraCorreta: 'ns = 120 * f / p.',
        revisado: true,
      },
    ],
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.deepEqual(
    result.payload.data.errorNotebook.map((e) => e.id),
    ['err-A', 'err-B']
  );
  assert.equal(result.payload.data.localStorage[STORAGE_KEYS.ERROR_NOTEBOOK_CUSTOMIZED], 'true');
});

test('9. Caderno de Erros com mesmo ID e conteúdo igual deduplica', async () => {
  const sharedError = {
    id: 'err-same-1',
    data: '25/11/2026',
    disciplina: 'Química',
    subtopico: 'pH e pOH',
    enunciadoResumido: 'Solução tampão.',
    motivoErro: 'Usou Ka em vez de pKa.',
    regraCorreta: 'pH = pKa + log([A-]/[HA]).',
    revisado: true,
  };

  const local = await createV23Payload({ errors: [sharedError] });
  const remote = await createV23Payload({ errors: [{ ...sharedError }] });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.payload.data.errorNotebook.length, 1);
  assert.equal(result.payload.data.errorNotebook[0].revisado, true);
});

test('10. Caderno de Erros com mesmo ID e conteúdo divergente gera conflito', async () => {
  const local = await createV23Payload({
    errors: [
      {
        id: 'err-div-1',
        data: '25/11/2026',
        disciplina: 'Instrumentação',
        subtopico: 'Termopares',
        enunciadoResumido: 'Tipo J vs Tipo K.',
        motivoErro: 'Inverteu faixa de temperatura.',
        regraCorreta: 'Tipo K (Cromel-Alumel) atinge temperaturas maiores.',
        revisado: false,
      },
    ],
  });

  const remote = await createV23Payload({
    errors: [
      {
        id: 'err-div-1',
        data: '25/11/2026',
        disciplina: 'Instrumentação',
        subtopico: 'Termopares',
        enunciadoResumido: 'Tipo J vs Tipo K.',
        motivoErro: 'Inverteu faixa de temperatura.',
        regraCorreta: 'Tipo K (Cromel-Alumel) atinge até ~1260 °C.',
        revisado: true,
      },
    ],
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, false);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].moduleId, 'caderno_erros');
  assert.equal(result.conflicts[0].recordKey, 'err-div-1');
  assert.equal(result.conflicts[0].conflictType, 'divergent_record');
});

test('11. Links de materiais distintos são unidos', async () => {
  const local = await createV23Payload({
    materialLinks: [
      {
        id: 'lnk-1',
        moduloId: 'instrumentacao',
        titulo: 'Apostila PID',
        url: 'https://exemplo.com/pid.pdf',
        tipo: 'pdf',
        dataAdicionado: '2026-11-20',
      },
    ],
  });

  const remote = await createV23Payload({
    materialLinks: [
      {
        id: 'lnk-2',
        moduloId: 'quimica_processos',
        titulo: 'Planilha de Destilação',
        url: 'https://exemplo.com/destilacao',
        tipo: 'planilha',
        dataAdicionado: '2026-11-22',
      },
    ],
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.deepEqual(
    result.payload.data.materialLinks.map((l) => l.id),
    ['lnk-1', 'lnk-2']
  );
});

test('12. Links de materiais com mesmo ID divergente geram conflito', async () => {
  const local = await createV23Payload({
    materialLinks: [
      {
        id: 'lnk-dup',
        moduloId: 'geral',
        titulo: 'Caderno Cesgranrio A',
        url: 'https://exemplo.com/a',
        tipo: 'drive',
        dataAdicionado: '2026-11-20',
      },
    ],
  });

  const remote = await createV23Payload({
    materialLinks: [
      {
        id: 'lnk-dup',
        moduloId: 'geral',
        titulo: 'Caderno Cesgranrio B',
        url: 'https://exemplo.com/b',
        tipo: 'drive',
        dataAdicionado: '2026-11-21',
      },
    ],
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, false);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].moduleId, 'material_links');
  assert.equal(result.conflicts[0].recordKey, 'lnk-dup');
});

test('13. Mapas mentais em Base64 são preservados integralmente na mesclagem', async () => {
  const largeBase64Img = 'data:image/png;base64,' + 'ABCD1234'.repeat(512);
  const largeBase64Pdf = 'data:application/pdf;base64,' + 'JVBERi0xLjQK'.repeat(256);

  const local = await createV23Payload({
    customMaterials: {
      'sec-inst-1': {
        notes: 'Resumo local sem conflito',
        mindMaps: [
          {
            id: 'mm-local-1',
            secaoId: 'sec-inst-1',
            titulo: 'Malha 4-20mA',
            tipo: 'image',
            url: largeBase64Img,
            dataAdicionado: '2026-11-25',
            tamanhoKb: 16,
          },
        ],
      },
    },
  });

  const remote = await createV23Payload({
    customMaterials: {
      'sec-inst-1': {
        notes: '',
        mindMaps: [
          {
            id: 'mm-remote-2',
            secaoId: 'sec-inst-1',
            titulo: 'Fluxograma P&ID PDF',
            tipo: 'pdf',
            url: largeBase64Pdf,
            dataAdicionado: '2026-11-26',
            tamanhoKb: 12,
          },
        ],
      },
      'sec-qui-2': {
        notes: 'Anotação exclusiva da seção de química',
        mindMaps: [],
      },
    },
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);

  const secInst = result.payload.data.customMaterials['sec-inst-1'];
  assert.equal(secInst.notes, 'Resumo local sem conflito');
  assert.equal(secInst.mindMaps.length, 2);
  assert.equal(secInst.mindMaps[0].url, largeBase64Img);
  assert.equal(secInst.mindMaps[1].url, largeBase64Pdf);
  assert.equal(
    result.payload.data.customMaterials['sec-qui-2'].notes,
    'Anotação exclusiva da seção de química'
  );
});

test('14. Notas de material de estudo divergentes na mesma seção geram conflito', async () => {
  const local = await createV23Payload({
    customMaterials: {
      'sec-mec-1': {
        notes: 'Resumo local sobre compressores centrífugos.',
        mindMaps: [],
      },
    },
  });

  const remote = await createV23Payload({
    customMaterials: {
      'sec-mec-1': {
        notes: 'Resumo remoto sobre compressores axiais e surge.',
        mindMaps: [],
      },
    },
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, false);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].moduleId, 'material_estudo_custom');
  assert.equal(result.conflicts[0].recordKey, 'sec-mec-1.notes');
  assert.equal(result.conflicts[0].conflictType, 'divergent_note');
});

test('15. Notas de cronograma distintas são unidas e divergentes geram conflito', async () => {
  const localOk = await createV23Payload({
    scheduleNotes: { 'blk-seg-1': 'Concluído bloco 1.' },
  });
  const remoteOk = await createV23Payload({
    scheduleNotes: { 'blk-ter-1': 'Concluído bloco 2.' },
  });

  const okRes = await mergeBackupPayloads(localOk, remoteOk);
  assert.equal(okRes.canApply, true);
  assert.deepEqual(okRes.payload.data.scheduleDayNotes, {
    'blk-seg-1': 'Concluído bloco 1.',
    'blk-ter-1': 'Concluído bloco 2.',
  });

  const localConflict = await createV23Payload({
    scheduleNotes: { 'blk-qua-1': 'Acertos: 18/20' },
  });
  const remoteConflict = await createV23Payload({
    scheduleNotes: { 'blk-qua-1': 'Acertos: 14/20 + revisar teoria' },
  });

  const conflictRes = await mergeBackupPayloads(localConflict, remoteConflict);
  assert.equal(conflictRes.canApply, false);
  assert.equal(conflictRes.conflicts.length, 1);
  assert.equal(conflictRes.conflicts[0].moduleId, 'cronograma_notas');
  assert.equal(conflictRes.conflicts[0].recordKey, 'blk-qua-1');
});

test('16. Campos desconhecidos e chaves extras são preservados', async () => {
  const local = await createV23Payload({
    otherStorageKeys: {
      transpetro_extra_local_pref: { mode: 'compact' },
      transpetro_shared_extra: 'igual',
    },
    unknownFields: {
      futureModuleLocal: { enabled: true },
    },
    unknownRootFields: {
      customRootTagLocal: 'v1',
    },
  });

  const remote = await createV23Payload({
    otherStorageKeys: {
      transpetro_extra_remote_pref: { zoom: 1.1 },
      transpetro_shared_extra: 'igual',
    },
    unknownFields: {
      futureModuleRemote: [1, 2, 3],
    },
    unknownRootFields: {
      customRootTagRemote: 'v2',
    },
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, true);
  assert.equal(result.conflicts.length, 0);
  assert.deepEqual(result.payload.data.otherStorageKeys, {
    transpetro_extra_local_pref: { mode: 'compact' },
    transpetro_extra_remote_pref: { zoom: 1.1 },
    transpetro_shared_extra: 'igual',
  });
  assert.deepEqual(result.payload.data.unknownFields, {
    futureModuleLocal: { enabled: true },
    futureModuleRemote: [1, 2, 3],
  });
  assert.deepEqual(result.payload.unknownRootFields, {
    customRootTagLocal: 'v1',
    customRootTagRemote: 'v2',
  });
});

test('17. Conflito de configurações divergentes', async () => {
  const local = await createV23Payload({
    filterMacro: 'instrumentacao',
    activeTab: 'edital',
  });

  const remote = await createV23Payload({
    filterMacro: 'eletricidade',
    activeTab: 'edital',
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, false);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].moduleId, 'edital_filtro_macro');
  assert.equal(result.conflicts[0].conflictType, 'divergent_setting');
  assert.equal(result.conflicts[0].localValue, 'instrumentacao');
  assert.equal(result.conflicts[0].remoteValue, 'eletricidade');
});

test('18. Recálculo válido do checksum SHA-256 após mesclagem', async () => {
  const local = await createV23Payload({ completedDays: ['2027-01-05'] });
  const remote = await createV23Payload({ completedDays: ['2027-01-06'] });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, true);
  assert.ok(result.payload.integrity);
  assert.match(result.payload.integrity!.sha256, /^[a-f0-9]{64}$/);
  assert.notEqual(result.payload.integrity!.sha256, local.integrity!.sha256);
  assert.notEqual(result.payload.integrity!.sha256, remote.integrity!.sha256);

  const checksumStatus = await verifyChecksumIntegrity(result.payload);
  assert.equal(checksumStatus, 'verified');

  const structureReport = validateBackupPayloadStructure(result.payload);
  assert.equal(structureReport.valid, true);
  assert.equal(structureReport.complete, true);
});

test('19. Imutabilidade dos payloads de entrada', async () => {
  const local = await createV23Payload({
    edital: {
      'TP-01': {
        teoria: true,
        questoes: false,
        revisao: false,
        questoesFeitas: 10,
        questoesAcertos: 7,
        status: 'em_andamento',
        notas: 'Nota local',
      },
    },
    focusLogs: [
      {
        id: 'seg-1',
        dateKey: '2026-11-28',
        startedAt: 1795850000000,
        endedAt: 1795853000000,
        durationSeconds: 3000,
        type: 'focus',
        status: 'completed',
      },
    ],
  });

  const remote = await createV23Payload({
    edital: {
      'TP-01': {
        teoria: false,
        questoes: true,
        revisao: true,
        questoesFeitas: 20,
        questoesAcertos: 18,
        status: 'em_andamento',
        notas: 'Nota remota conflitante',
      },
    },
    focusLogs: [
      {
        id: 'seg-2',
        dateKey: '2026-11-29',
        startedAt: 1795936400000,
        endedAt: 1795939400000,
        durationSeconds: 3000,
        type: 'focus',
        status: 'completed',
      },
    ],
  });

  const localBefore = structuredClone(local);
  const remoteBefore = structuredClone(remote);

  await mergeBackupPayloads(local, remote);

  assert.deepEqual(local, localBefore);
  assert.deepEqual(remote, remoteBefore);
});

test('20. Rejeição de payload incompatível', async () => {
  const validLocal = await createV23Payload();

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

  await assert.rejects(
    () => mergeBackupPayloads(validLocal, legacyV22),
    /incompatível/i
  );

  const tamperedRemote = await createV23Payload({
    completedDays: ['2027-01-09'],
  });
  tamperedRemote.data.localStorage[STORAGE_KEYS.COMPLETED_DAYS] = ['ADULTERADO'];

  await assert.rejects(
    () => mergeBackupPayloads(validLocal, tamperedRemote),
    /checksum SHA-256 divergente/i
  );

  const brokenSchema = await createV23Payload();
  (brokenSchema.data.localStorage[STORAGE_KEYS.ERROR_NOTEBOOK] as unknown) = 'not-an-array';
  delete brokenSchema.integrity;

  await assert.rejects(
    () => mergeBackupPayloads(brokenSchema, validLocal),
    /inválido na validação estrutural/i
  );
});

test('21. Bloqueio de canApply quando conflicts.length > 0 e cobertura de estados ativos/simulador/legado', async () => {
  const local = await createV23Payload({
    pomodoroActive: {
      sessionId: 'sess-local',
      dateKey: '2026-12-01',
      topicTitle: 'Instrumentação',
      subjectTitle: 'Instrumentação',
      phase: 'focus',
      phaseIndex: 1,
      phaseTotalSeconds: 3000,
      secondsRemaining: 1500,
      isRunning: false,
      isPaused: true,
      phaseStartedAtMs: null,
      accumulatedPhaseSecondsBeforeSlice: 1500,
      soundEnabled: true,
      lastCheckpointAt: 1796100000000,
      completedPhaseEvents: [],
    },
    studyResume: {
      updatedAt: 1796100000000,
      dateKey: '2026-12-01',
      scheduleBlockId: 'blk-1',
      lastAction: 'paused',
    },
    simulator: { simInst: 85, simMec: 70, simQui: 80, simEle: 65, simGerais: 90 },
    bancaNotes: { cesgranrio: 'Nota banca local' },
  });

  const remote = await createV23Payload({
    pomodoroActive: {
      sessionId: 'sess-remote',
      dateKey: '2026-12-01',
      topicTitle: 'Química',
      subjectTitle: 'Química',
      phase: 'focus',
      phaseIndex: 2,
      phaseTotalSeconds: 3000,
      secondsRemaining: 2200,
      isRunning: false,
      isPaused: true,
      phaseStartedAtMs: null,
      accumulatedPhaseSecondsBeforeSlice: 800,
      soundEnabled: true,
      lastCheckpointAt: 1796100500000,
      completedPhaseEvents: ['p1'],
    },
    studyResume: {
      updatedAt: 1796100500000,
      dateKey: '2026-12-01',
      scheduleBlockId: 'blk-2',
      lastAction: 'started',
    },
    simulator: { simInst: 90, simMec: 75, simQui: 82, simEle: 68, simGerais: 88 },
    bancaNotes: { cesgranrio: 'Nota banca remota diferente' },
  });

  const result = await mergeBackupPayloads(local, remote);
  assert.equal(result.canApply, false);
  assert.equal(result.conflicts.length, 4);
  assert.deepEqual(
    result.conflicts.map((c) => c.moduleId).sort(),
    ['caderno_simulador', 'legado_banca_notes', 'pomodoro_ativo', 'retomada_estudo']
  );
  assert.ok(result.warnings.some((w) => w.includes('Mesclagem bloqueada')));
});
