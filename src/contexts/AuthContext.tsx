import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { isFirebaseConfigured } from '../services/firebaseClient';
import {
  AuthServiceError,
  clearDriveAccessToken,
  getAuthSessionSnapshot,
  reconnectGoogleDriveAccess,
  signInWithGoogle as serviceSignInWithGoogle,
  signOutFromGoogle,
  subscribeToAuthState,
  type AuthSessionState,
  type AuthUserProfile,
} from '../services/googleAuthService';

export interface AuthErrorInfo {
  code: string;
  message: string;
  isCancellation: boolean;
}

export interface AuthContextValue {
  user: AuthUserProfile | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  hasDriveAuthorization: boolean;
  needsDriveReconnect: boolean;
  isFirebaseAvailable: boolean;
  isAuthActionPending: boolean;
  authError: AuthErrorInfo | null;
  clearAuthError: () => void;
  signInWithGoogle: () => Promise<AuthUserProfile | null>;
  reconnectGoogleDrive: () => Promise<AuthUserProfile | null>;
  signOut: () => Promise<void>;
}

const FALLBACK_SESSION_STATE: AuthSessionState = {
  isLoading: false,
  isAuthenticated: false,
  user: null,
  hasDriveToken: false,
  needsDriveReconnect: false,
};

const AuthContext = createContext<AuthContextValue | null>(null);

function normalizeAuthError(error: unknown): AuthErrorInfo {
  if (error instanceof AuthServiceError) {
    return {
      code: error.code,
      message: error.message,
      isCancellation: error.isUserCancellation,
    };
  }
  return {
    code: 'auth/unknown',
    message: 'Não foi possível concluir a operação de autenticação.',
    isCancellation: false,
  };
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [isFirebaseAvailable, setIsFirebaseAvailable] = useState<boolean>(() => {
    try {
      return isFirebaseConfigured();
    } catch {
      return false;
    }
  });

  const [sessionState, setSessionState] = useState<AuthSessionState>(() => {
    try {
      if (!isFirebaseConfigured()) {
        return FALLBACK_SESSION_STATE;
      }
      return getAuthSessionSnapshot();
    } catch {
      return FALLBACK_SESSION_STATE;
    }
  });

  const [isAuthActionPending, setIsAuthActionPending] = useState<boolean>(false);
  const [authError, setAuthError] = useState<AuthErrorInfo | null>(null);

  useEffect(() => {
    let configured = false;
    try {
      configured = isFirebaseConfigured();
    } catch {
      configured = false;
    }

    if (!configured) {
      setIsFirebaseAvailable(false);
      setSessionState(FALLBACK_SESSION_STATE);
      return;
    }

    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = subscribeToAuthState((nextState) => {
        setSessionState(nextState);
      });
      setIsFirebaseAvailable(true);
    } catch {
      // Falha na inicialização Firebase não bloqueia o modo local offline-first
      setIsFirebaseAvailable(false);
      setSessionState(FALLBACK_SESSION_STATE);
    }

    return () => {
      if (unsubscribe) {
        unsubscribe();
      }
    };
  }, []);

  const clearAuthError = useCallback(() => {
    setAuthError(null);
  }, []);

  const signInWithGoogle = useCallback(async (): Promise<AuthUserProfile | null> => {
    setAuthError(null);
    clearDriveAccessToken();
    setIsAuthActionPending(true);
    try {
      const result = await serviceSignInWithGoogle();
      return result.user;
    } catch (error) {
      setAuthError(normalizeAuthError(error));
      return null;
    } finally {
      setIsAuthActionPending(false);
    }
  }, []);

  const reconnectGoogleDrive = useCallback(async (): Promise<AuthUserProfile | null> => {
    setAuthError(null);
    setIsAuthActionPending(true);
    try {
      const result = await reconnectGoogleDriveAccess();
      return result.user;
    } catch (error) {
      setAuthError(normalizeAuthError(error));
      return null;
    } finally {
      setIsAuthActionPending(false);
    }
  }, []);

  const signOut = useCallback(async (): Promise<void> => {
    setAuthError(null);
    setIsAuthActionPending(true);
    try {
      await signOutFromGoogle();
    } catch (error) {
      setAuthError(normalizeAuthError(error));
    } finally {
      setIsAuthActionPending(false);
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user: sessionState.user,
      isLoading: sessionState.isLoading,
      isAuthenticated: sessionState.isAuthenticated,
      hasDriveAuthorization: sessionState.hasDriveToken,
      needsDriveReconnect: sessionState.needsDriveReconnect,
      isFirebaseAvailable,
      isAuthActionPending,
      authError,
      clearAuthError,
      signInWithGoogle,
      reconnectGoogleDrive,
      signOut,
    }),
    [
      sessionState,
      isFirebaseAvailable,
      isAuthActionPending,
      authError,
      clearAuthError,
      signInWithGoogle,
      reconnectGoogleDrive,
      signOut,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth deve ser utilizado dentro de um AuthProvider.');
  }
  return ctx;
}
