import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from './AuthContext';
import { clearDriveAccessToken } from '../services/googleAuthService';
import type { ConflictResolutionChoice } from '../utils/syncConflictResolution';
import type { RunSyncOptions, SyncOrchestrationOutcome } from '../services/googleDriveSyncOrchestrator';
import {
  createSyncAutomationController,
  subscribeGlobalLocalStorageStudyWrites,
  type SyncAutomationController,
  type SyncAutomationPreferences,
  type SyncAutomationSnapshot,
} from '../services/syncAutomationService';

export interface SyncAutomationContextValue {
  snapshot: SyncAutomationSnapshot;
  setModalityPreference: (modality: keyof SyncAutomationPreferences, enabled: boolean) => void;
  triggerManualSync: (options?: RunSyncOptions) => Promise<SyncOrchestrationOutcome | null>;
  resolvePendingConflicts: (
    resolutions: Record<string, ConflictResolutionChoice>
  ) => Promise<SyncOrchestrationOutcome>;
  dismissConfirmationPrompt: () => void;
  refreshInspection: () => Promise<void>;
  openSafeSignOutDialog: () => void;
  confirmAndRunSafeSignOut: (confirmOpts?: {
    confirmFirstUpload?: boolean;
    confirmRecreateMissingRemote?: boolean;
    confirmRenameLegacyRemote?: boolean;
  }) => Promise<'completed' | 'awaiting_conflicts' | 'awaiting_confirmation' | 'failed' | 'cancelled'>;
  resolveConflictsAndFinishSafeSignOut: (
    resolutions: Record<string, ConflictResolutionChoice>
  ) => Promise<'completed' | 'failed' | 'cancelled'>;
  cancelSafeSignOut: () => void;
  closeCompletedSafeSignOutModal: () => void;
}

const SyncAutomationContext = createContext<SyncAutomationContextValue | null>(null);

export const SyncAutomationProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    user,
    isAuthenticated,
    hasDriveAuthorization,
    signOut: authSignOut,
  } = useAuth();

  const authSignOutRef = useRef(authSignOut);
  authSignOutRef.current = authSignOut;

  const controllerRef = useRef<SyncAutomationController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createSyncAutomationController({
      signOutFirebaseImpl: () => authSignOutRef.current(),
      clearDriveTokenImpl: () => clearDriveAccessToken(),
    });
  }

  const [snapshot, setSnapshot] = useState<SyncAutomationSnapshot>(() =>
    controllerRef.current!.getSnapshot()
  );
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  );

  useEffect(() => {
    const controller = controllerRef.current!;
    const unsubscribeSnap = controller.subscribe(setSnapshot);

    const unsubscribeWrites = subscribeGlobalLocalStorageStudyWrites((key) => {
      controller.notifyLocalMutation(key);
    });

    const onCustomStorageChanged = (event: Event) => {
      const custom = event as CustomEvent<{ key?: string }>;
      controller.notifyLocalMutation(custom?.detail?.key);
    };

    const onFocusUpdated = () => {
      controller.notifyLocalMutation();
    };

    const onDataRestored = () => {
      controller.notifyLocalMutation();
    };

    const onCrossTabStorage = (event: StorageEvent) => {
      controller.notifyLocalMutation(event.key ?? undefined);
    };

    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        void controller.handleAppClosingSignal('visibility_hidden');
      }
    };

    const onPageHide = () => {
      void controller.handleAppClosingSignal('pagehide');
    };

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (controller.shouldWarnBeforeUnload()) {
        e.preventDefault();
        e.returnValue = '';
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('transpetro_storage_changed', onCustomStorageChanged);
      window.addEventListener('transpetro_focus_updated', onFocusUpdated);
      window.addEventListener('transpetro_data_restored', onDataRestored);
      window.addEventListener('storage', onCrossTabStorage);
      window.addEventListener('online', onOnline);
      window.addEventListener('offline', onOffline);
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('beforeunload', onBeforeUnload);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      unsubscribeSnap();
      unsubscribeWrites();
      if (typeof window !== 'undefined') {
        window.removeEventListener('transpetro_storage_changed', onCustomStorageChanged);
        window.removeEventListener('transpetro_focus_updated', onFocusUpdated);
        window.removeEventListener('transpetro_data_restored', onDataRestored);
        window.removeEventListener('storage', onCrossTabStorage);
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('beforeunload', onBeforeUnload);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, []);

  // Limpa timers quando o provedor desmontar definitivamente
  useEffect(() => {
    return () => {
      controllerRef.current?.dispose();
    };
  }, []);

  // Sincroniza estado Auth + Online no controlador central
  useEffect(() => {
    controllerRef.current?.updateAuthAndNetworkState({
      isAuthenticated,
      firebaseUid: user?.uid ?? null,
      email: user?.email ?? null,
      hasDriveAuthorization,
      isOnline,
    });
  }, [isAuthenticated, user?.uid, user?.email, hasDriveAuthorization, isOnline]);

  const setModalityPreference = useCallback(
    (modality: keyof SyncAutomationPreferences, enabled: boolean) => {
      controllerRef.current?.setModalityPreference(modality, enabled);
    },
    []
  );

  const triggerManualSync = useCallback(async (options?: RunSyncOptions) => {
    return controllerRef.current!.triggerManualSync(options);
  }, []);

  const resolvePendingConflicts = useCallback(
    async (resolutions: Record<string, ConflictResolutionChoice>) => {
      return controllerRef.current!.resolvePendingConflicts(resolutions);
    },
    []
  );

  const dismissConfirmationPrompt = useCallback(() => {
    controllerRef.current?.dismissConfirmationPrompt();
  }, []);

  const refreshInspection = useCallback(async () => {
    await controllerRef.current?.refreshInspection();
  }, []);

  const openSafeSignOutDialog = useCallback(() => {
    controllerRef.current?.openSafeSignOutDialog();
  }, []);

  const confirmAndRunSafeSignOut = useCallback(
    async (confirmOpts?: {
      confirmFirstUpload?: boolean;
      confirmRecreateMissingRemote?: boolean;
      confirmRenameLegacyRemote?: boolean;
    }) => {
      return controllerRef.current!.confirmAndRunSafeSignOut(confirmOpts);
    },
    []
  );

  const resolveConflictsAndFinishSafeSignOut = useCallback(
    async (resolutions: Record<string, ConflictResolutionChoice>) => {
      return controllerRef.current!.resolveConflictsAndFinishSafeSignOut(resolutions);
    },
    []
  );

  const cancelSafeSignOut = useCallback(() => {
    controllerRef.current?.cancelSafeSignOut();
  }, []);

  const closeCompletedSafeSignOutModal = useCallback(() => {
    controllerRef.current?.closeCompletedSafeSignOutModal();
  }, []);

  const value = useMemo<SyncAutomationContextValue>(
    () => ({
      snapshot,
      setModalityPreference,
      triggerManualSync,
      resolvePendingConflicts,
      dismissConfirmationPrompt,
      refreshInspection,
      openSafeSignOutDialog,
      confirmAndRunSafeSignOut,
      resolveConflictsAndFinishSafeSignOut,
      cancelSafeSignOut,
      closeCompletedSafeSignOutModal,
    }),
    [
      snapshot,
      setModalityPreference,
      triggerManualSync,
      resolvePendingConflicts,
      dismissConfirmationPrompt,
      refreshInspection,
      openSafeSignOutDialog,
      confirmAndRunSafeSignOut,
      resolveConflictsAndFinishSafeSignOut,
      cancelSafeSignOut,
      closeCompletedSafeSignOutModal,
    ]
  );

  return (
    <SyncAutomationContext.Provider value={value}>
      {children}
    </SyncAutomationContext.Provider>
  );
};

export function useSyncAutomation(): SyncAutomationContextValue {
  const ctx = useContext(SyncAutomationContext);
  if (!ctx) {
    throw new Error('useSyncAutomation deve ser utilizado dentro de um SyncAutomationProvider.');
  }
  return ctx;
}
