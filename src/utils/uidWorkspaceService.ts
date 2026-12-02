/**
 * Serviço de Isolamento de Dados por Firebase UID & Migração Segura (Não-Destrutiva)
 * - Audita as chaves de estudo ativas no localStorage (sem prefixo `transpetro_` nos metadados de sync)
 * - Garante que contas Firebase distintas nunca misturem snapshots locais nem BASE
 * - Mantém cofres isolados por UID no IndexedDB (suporta Base64 > 6 MB sem estourar cota do localStorage)
 * - Nunca executa migração ou troca destrutiva automaticamente sem aprovação explícita do usuário
 * - Preserva snapshot de backup + rollback antes de qualquer migração ou troca de perfil
 */

import {
  BACKUP_MODULES_REGISTRY,
  EXCLUDED_STORAGE_KEYS,
  isKnownAppKeyPrefix,
  REGISTERED_KEY_TO_MODULE,
} from './backupRegistry';
import type { CompleteBackupPayload } from './backupMigration';
import { generateValidatedBackupAsync } from './backupSerializer';
import { applyBackupRestoreSync } from './backupRestoreService';
import { dispatchFocusUpdated } from './studyFocusStorage';

export const UID_WORKSPACE_DB_NAME = 'petro_pareto_workspaces_v1';
export const UID_WORKSPACE_DB_VERSION = 1;
export const UID_WORKSPACE_VAULT_STORE = 'uid_vaults';
export const UID_WORKSPACE_ROLLBACK_STORE = 'uid_rollback_backups';

/**
 * Chave de metadados de isolamento em localStorage.
 * Propositalmente NÃO começa com `transpetro_` para nunca entrar nos arquivos de backup v2.3.
 */
export const WORKSPACE_META_STORAGE_KEY = 'petro_pareto_workspace_meta_v1';
export const UNCLAIMED_VAULT_KEY = '__unclaimed_offline__';

export interface UidSyncStatusMeta {
  lastSyncAt: string | null;
  lastSyncResult: 'success' | 'conflicts' | 'error' | null;
  lastSyncMessage: string | null;
  lastDriveFileId: string | null;
  lastDriveFileName: string | null;
  lastGoogleEmail: string | null;
}

export interface WorkspaceIsolationMeta {
  activeOwnerUid: string | null;
  knownUids: string[];
  uidSyncStatus: Record<string, UidSyncStatusMeta>;
  lastRollbackCreatedAt: string | null;
}

export interface UidWorkspaceVaultRecord {
  uidKey: string;
  payload: CompleteBackupPayload;
  updatedAt: string;
}

export type WorkspaceEvaluationStatus =
  | 'offline_anonymous'
  | 'ready_for_uid'
  | 'needs_initial_migration_approval'
  | 'needs_account_switch_confirmation';

export interface WorkspaceEvaluationResult {
  status: WorkspaceEvaluationStatus;
  activeOwnerUid: string | null;
  targetUid: string | null;
  hasLocalStudyData: boolean;
  localStudyKeyCount: number;
  targetHasSavedVault: boolean;
  canRollbackLastSwitch: boolean;
}

export interface WorkspaceStorageAdapters {
  localStorage?: Storage | null;
  captureSnapshot?: () => Promise<CompleteBackupPayload>;
  applyRestore?: (payload: CompleteBackupPayload) => { success: boolean; message: string };
  vaultStore?: {
    get: (key: string) => Promise<UidWorkspaceVaultRecord | null>;
    put: (record: UidWorkspaceVaultRecord) => Promise<void>;
    getRollback: () => Promise<UidWorkspaceVaultRecord | null>;
    putRollback: (record: UidWorkspaceVaultRecord) => Promise<void>;
  };
}

function getStorage(custom?: Storage | null): Storage | null {
  if (custom !== undefined) return custom;
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    return null;
  }
  return null;
}

function readMeta(storage: Storage | null): WorkspaceIsolationMeta {
  const empty: WorkspaceIsolationMeta = {
    activeOwnerUid: null,
    knownUids: [],
    uidSyncStatus: {},
    lastRollbackCreatedAt: null,
  };
  if (!storage) return empty;
  try {
    const raw = storage.getItem(WORKSPACE_META_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<WorkspaceIsolationMeta>;
    return {
      activeOwnerUid:
        typeof parsed.activeOwnerUid === 'string' && parsed.activeOwnerUid.trim()
          ? parsed.activeOwnerUid.trim()
          : null,
      knownUids: Array.isArray(parsed.knownUids)
        ? parsed.knownUids.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        : [],
      uidSyncStatus:
        parsed.uidSyncStatus && typeof parsed.uidSyncStatus === 'object'
          ? (parsed.uidSyncStatus as Record<string, UidSyncStatusMeta>)
          : {},
      lastRollbackCreatedAt:
        typeof parsed.lastRollbackCreatedAt === 'string' ? parsed.lastRollbackCreatedAt : null,
    };
  } catch {
    return empty;
  }
}

function writeMeta(storage: Storage | null, meta: WorkspaceIsolationMeta): void {
  if (!storage) return;
  storage.setItem(WORKSPACE_META_STORAGE_KEY, JSON.stringify(meta));
}

/**
 * Audita se existem dados de estudo salvos nas chaves ativas do localStorage.
 */
export function auditActiveLocalStudyStorage(customStorage?: Storage | null): {
  hasStudyData: boolean;
  presentKeys: string[];
} {
  const storage = getStorage(customStorage);
  if (!storage) return { hasStudyData: false, presentKeys: [] };

  const presentKeys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key) continue;
    if (EXCLUDED_STORAGE_KEYS.has(key)) continue;
    if (!REGISTERED_KEY_TO_MODULE.has(key) && !isKnownAppKeyPrefix(key)) continue;
    const val = storage.getItem(key);
    if (val !== null && val !== '' && val !== '[]' && val !== '{}') {
      presentKeys.push(key);
    }
  }
  return {
    hasStudyData: presentKeys.length > 0,
    presentKeys: presentKeys.sort(),
  };
}

function openWorkspaceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const idb =
      typeof globalThis !== 'undefined'
        ? (globalThis as { indexedDB?: IDBFactory }).indexedDB
        : undefined;
    if (!idb || typeof idb.open !== 'function') {
      reject(new Error('IndexedDB indisponível para cofres isolados por UID.'));
      return;
    }

    let settled = false;
    const req = idb.open(UID_WORKSPACE_DB_NAME, UID_WORKSPACE_DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(UID_WORKSPACE_VAULT_STORE)) {
        db.createObjectStore(UID_WORKSPACE_VAULT_STORE, { keyPath: 'uidKey' });
      }
      if (!db.objectStoreNames.contains(UID_WORKSPACE_ROLLBACK_STORE)) {
        db.createObjectStore(UID_WORKSPACE_ROLLBACK_STORE, { keyPath: 'uidKey' });
      }
    };

    req.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(new Error('Acesso ao cofre local de contas bloqueado por outra aba.'));
    };

    req.onerror = () => {
      if (settled) return;
      settled = true;
      reject(req.error ?? new Error('Erro ao abrir cofre local de contas.'));
    };

    req.onsuccess = () => {
      const db = req.result;
      if (settled) {
        try {
          db.close();
        } catch {
          // ignore
        }
        return;
      }
      settled = true;
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
      };
      resolve(db);
    };
  });
}

function createIndexedDbVaultStore() {
  async function readFromStore(
    storeName: string,
    key: string
  ): Promise<UidWorkspaceVaultRecord | null> {
    const db = await openWorkspaceDb();
    try {
      return await new Promise<UidWorkspaceVaultRecord | null>((resolve, reject) => {
        const tx = db.transaction([storeName], 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.get(key);
        req.onsuccess = () => resolve((req.result as UidWorkspaceVaultRecord | undefined) ?? null);
        req.onerror = () => reject(req.error ?? new Error('Falha ao ler cofre de conta.'));
      });
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  async function writeToStore(
    storeName: string,
    record: UidWorkspaceVaultRecord
  ): Promise<void> {
    const db = await openWorkspaceDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([storeName], 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Falha ao gravar cofre de conta.'));
        tx.onabort = () => reject(tx.error ?? new Error('Transação do cofre abortada.'));
        tx.objectStore(storeName).put(record);
      });
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  return {
    get: (key: string) => readFromStore(UID_WORKSPACE_VAULT_STORE, key),
    put: (record: UidWorkspaceVaultRecord) => writeToStore(UID_WORKSPACE_VAULT_STORE, record),
    getRollback: () => readFromStore(UID_WORKSPACE_ROLLBACK_STORE, '__last_rollback__'),
    putRollback: (record: UidWorkspaceVaultRecord) =>
      writeToStore(UID_WORKSPACE_ROLLBACK_STORE, { ...record, uidKey: '__last_rollback__' }),
  };
}

function clearStudyKeysFromStorage(storage: Storage | null): void {
  if (!storage) return;
  const toRemove: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key) continue;
    if (EXCLUDED_STORAGE_KEYS.has(key)) continue;
    if (REGISTERED_KEY_TO_MODULE.has(key) || isKnownAppKeyPrefix(key)) {
      toRemove.push(key);
    }
  }
  toRemove.forEach((k) => storage.removeItem(k));
  for (const mod of BACKUP_MODULES_REGISTRY) {
    if (!EXCLUDED_STORAGE_KEYS.has(mod.primaryKey)) {
      storage.removeItem(mod.primaryKey);
    }
  }
}

export function createUidWorkspaceManager(adapters?: WorkspaceStorageAdapters) {
  const storage = getStorage(adapters?.localStorage);
  const captureSnapshot =
    adapters?.captureSnapshot ?? (async () => (await generateValidatedBackupAsync()).payload);
  const applyRestore =
    adapters?.applyRestore ??
    ((payload: CompleteBackupPayload) => {
      const res = applyBackupRestoreSync(payload, { preserveCurrentStateInStorage: true });
      return { success: res.success, message: res.message };
    });
  const vaultStore = adapters?.vaultStore ?? createIndexedDbVaultStore();

  function getMeta(): WorkspaceIsolationMeta {
    return readMeta(storage);
  }

  function getUidSyncStatus(firebaseUid: string): UidSyncStatusMeta {
    const meta = readMeta(storage);
    return (
      meta.uidSyncStatus[firebaseUid] || {
        lastSyncAt: null,
        lastSyncResult: null,
        lastSyncMessage: null,
        lastDriveFileId: null,
        lastDriveFileName: null,
        lastGoogleEmail: null,
      }
    );
  }

  function updateUidSyncStatus(
    firebaseUid: string,
    patch: Partial<UidSyncStatusMeta>
  ): UidSyncStatusMeta {
    const meta = readMeta(storage);
    const prev = getUidSyncStatus(firebaseUid);
    const next: UidSyncStatusMeta = { ...prev, ...patch };
    meta.uidSyncStatus[firebaseUid] = next;
    if (!meta.knownUids.includes(firebaseUid)) {
      meta.knownUids.push(firebaseUid);
    }
    writeMeta(storage, meta);
    return next;
  }

  /**
   * Avalia sem efeitos destrutivos se o workspace local atual pertence estritamente ao UID autenticado.
   */
  async function evaluateWorkspaceForUid(
    firebaseUid: string | null
  ): Promise<WorkspaceEvaluationResult> {
    const meta = readMeta(storage);
    const audit = auditActiveLocalStudyStorage(storage);

    let canRollbackLastSwitch = false;
    try {
      const rb = await vaultStore.getRollback();
      canRollbackLastSwitch = Boolean(rb);
    } catch {
      canRollbackLastSwitch = false;
    }

    if (!firebaseUid) {
      return {
        status: 'offline_anonymous',
        activeOwnerUid: meta.activeOwnerUid,
        targetUid: null,
        hasLocalStudyData: audit.hasStudyData,
        localStudyKeyCount: audit.presentKeys.length,
        targetHasSavedVault: false,
        canRollbackLastSwitch,
      };
    }

    if (meta.activeOwnerUid === firebaseUid) {
      return {
        status: 'ready_for_uid',
        activeOwnerUid: meta.activeOwnerUid,
        targetUid: firebaseUid,
        hasLocalStudyData: audit.hasStudyData,
        localStudyKeyCount: audit.presentKeys.length,
        targetHasSavedVault: true,
        canRollbackLastSwitch,
      };
    }

    let targetVault: UidWorkspaceVaultRecord | null = null;
    try {
      targetVault = await vaultStore.get(firebaseUid);
    } catch {
      targetVault = null;
    }

    if (meta.activeOwnerUid === null) {
      if (!audit.hasStudyData && !targetVault) {
        // Sem dados locais prévios -> vincula com segurança ao UID sem perda alguma
        meta.activeOwnerUid = firebaseUid;
        if (!meta.knownUids.includes(firebaseUid)) {
          meta.knownUids.push(firebaseUid);
        }
        writeMeta(storage, meta);
        return {
          status: 'ready_for_uid',
          activeOwnerUid: firebaseUid,
          targetUid: firebaseUid,
          hasLocalStudyData: false,
          localStudyKeyCount: 0,
          targetHasSavedVault: false,
          canRollbackLastSwitch,
        };
      }

      return {
        status: 'needs_initial_migration_approval',
        activeOwnerUid: null,
        targetUid: firebaseUid,
        hasLocalStudyData: audit.hasStudyData,
        localStudyKeyCount: audit.presentKeys.length,
        targetHasSavedVault: Boolean(targetVault),
        canRollbackLastSwitch,
      };
    }

    // activeOwnerUid !== null && activeOwnerUid !== firebaseUid -> troca de usuário Firebase
    return {
      status: 'needs_account_switch_confirmation',
      activeOwnerUid: meta.activeOwnerUid,
      targetUid: firebaseUid,
      hasLocalStudyData: audit.hasStudyData,
      localStudyKeyCount: audit.presentKeys.length,
      targetHasSavedVault: Boolean(targetVault),
      canRollbackLastSwitch,
    };
  }

  /**
   * Executa a migração inicial ou troca de perfil somente após aprovação explícita do usuário.
   * Cria backup completo + ponto de rollback antes de alterar qualquer chave ativa.
   */
  async function approveAndSwitchWorkspace(params: {
    targetUid: string;
    mode: 'adopt_current_local_data' | 'use_isolated_profile';
  }): Promise<WorkspaceEvaluationResult> {
    const targetUid = params.targetUid.trim();
    if (!targetUid) {
      throw new Error('Firebase UID inválido para isolamento do workspace.');
    }

    const meta = readMeta(storage);
    const previousOwnerKey = meta.activeOwnerUid || UNCLAIMED_VAULT_KEY;

    // 1. Sempre capturar backup completo + ponto de rollback do estado ativo atual ANTES de mexer
    const currentSnapshot = await captureSnapshot();
    const nowIso = new Date().toISOString();

    await vaultStore.putRollback({
      uidKey: '__last_rollback__',
      payload: currentSnapshot,
      updatedAt: nowIso,
    });

    // Salva o snapshot do proprietário anterior em seu cofre isolado
    await vaultStore.put({
      uidKey: previousOwnerKey,
      payload: currentSnapshot,
      updatedAt: nowIso,
    });

    if (params.mode === 'adopt_current_local_data' && meta.activeOwnerUid === null) {
      // Usuário aprovou vincular os dados locais existentes ao UID recém-conectado
      await vaultStore.put({
        uidKey: targetUid,
        payload: currentSnapshot,
        updatedAt: nowIso,
      });
      meta.activeOwnerUid = targetUid;
      if (!meta.knownUids.includes(targetUid)) {
        meta.knownUids.push(targetUid);
      }
      meta.lastRollbackCreatedAt = nowIso;
      writeMeta(storage, meta);
      return evaluateWorkspaceForUid(targetUid);
    }

    // Troca ou criação de perfil isolado para targetUid: nunca mistura com os dados do usuário anterior
    const existingTargetVault = await vaultStore.get(targetUid);
    if (existingTargetVault) {
      const restoreRes = applyRestore(existingTargetVault.payload);
      if (!restoreRes.success) {
        throw new Error(`Falha ao carregar o perfil isolado da conta: ${restoreRes.message}`);
      }
    } else {
      clearStudyKeysFromStorage(storage);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('transpetro_storage_changed', { detail: { key: undefined } }));
        window.dispatchEvent(new CustomEvent('transpetro_data_restored', { detail: { key: undefined } }));
      }
      dispatchFocusUpdated();
      const cleanSnapshot = await captureSnapshot();
      await vaultStore.put({
        uidKey: targetUid,
        payload: cleanSnapshot,
        updatedAt: nowIso,
      });
    }

    meta.activeOwnerUid = targetUid;
    if (!meta.knownUids.includes(targetUid)) {
      meta.knownUids.push(targetUid);
    }
    meta.lastRollbackCreatedAt = nowIso;
    writeMeta(storage, meta);

    return evaluateWorkspaceForUid(targetUid);
  }

  /**
   * Atualiza o snapshot armazenado no cofre do UID ativo (ex.: após sync bem-sucedido).
   */
  async function persistActiveUidVaultSnapshot(
    firebaseUid: string,
    payload: CompleteBackupPayload
  ): Promise<void> {
    const meta = readMeta(storage);
    if (meta.activeOwnerUid !== firebaseUid) {
      throw new Error(
        'Não é possível gravar snapshot no cofre de um UID diferente do workspace ativo.'
      );
    }
    await vaultStore.put({
      uidKey: firebaseUid,
      payload,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Reverte a última migração ou troca de perfil a partir do backup pré-migração salvo em IndexedDB.
   */
  async function rollbackLastWorkspaceSwitch(): Promise<{ success: boolean; message: string }> {
    const rollback = await vaultStore.getRollback();
    if (!rollback) {
      return {
        success: false,
        message: 'Nenhum backup de rollback pré-migração encontrado.',
      };
    }
    const res = applyRestore(rollback.payload);
    if (!res.success) {
      return {
        success: false,
        message: `Falha ao reverter migração: ${res.message}`,
      };
    }
    return {
      success: true,
      message: 'Estado anterior restaurado com sucesso a partir do backup pré-migração.',
    };
  }

  return {
    getMeta,
    getUidSyncStatus,
    updateUidSyncStatus,
    evaluateWorkspaceForUid,
    approveAndSwitchWorkspace,
    persistActiveUidVaultSnapshot,
    rollbackLastWorkspaceSwitch,
  };
}

export type UidWorkspaceManager = ReturnType<typeof createUidWorkspaceManager>;
