import {
  GoogleAuthProvider,
  onAuthStateChanged,
  reauthenticateWithPopup,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import { getFirebaseAuth, isFirebaseConfigured } from './firebaseClient';

export const GOOGLE_DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

export interface AuthUserProfile {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

export interface AuthSessionState {
  isLoading: boolean;
  isAuthenticated: boolean;
  user: AuthUserProfile | null;
  hasDriveToken: boolean;
  needsDriveReconnect: boolean;
}

export type AuthStateListener = (state: AuthSessionState) => void;

export class AuthServiceError extends Error {
  readonly code: string;
  readonly isUserCancellation: boolean;

  constructor(code: string, message: string, isUserCancellation = false) {
    super(message);
    this.name = 'AuthServiceError';
    this.code = code;
    this.isUserCancellation = isUserCancellation;
  }
}

/**
 * Cache estritamente em memória (RAM) para o Access Token OAuth do Google Drive.
 * Nunca persistir tokens OAuth em localStorage, sessionStorage ou IndexedDB.
 */
let cachedAccessToken: string | null = null;
let cachedTokenUserUid: string | null = null;
let cachedTokenObtainedAt: number | null = null;
let isSigningIn = false;

let authInitialized = false;
let currentFirebaseUser: User | null = null;
let unsubscribeFirebaseAuth: (() => void) | null = null;
const authListeners = new Set<AuthStateListener>();

function toAuthUserProfile(user: User): AuthUserProfile {
  return {
    uid: user.uid,
    email: user.email,
    displayName: user.displayName,
    photoURL: user.photoURL,
  };
}

function resetInMemoryToken(): void {
  cachedAccessToken = null;
  cachedTokenUserUid = null;
  cachedTokenObtainedAt = null;
}

function createGoogleProvider(options?: {
  loginHint?: string | null;
  prompt?: 'select_account' | 'consent';
}): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  provider.addScope(GOOGLE_DRIVE_FILE_SCOPE);

  const customParams: Record<string, string> = {
    prompt: options?.prompt ?? 'select_account',
  };
  if (options?.loginHint) {
    customParams.login_hint = options.loginHint;
  }
  provider.setCustomParameters(customParams);

  return provider;
}

function mapFirebaseAuthError(error: unknown): AuthServiceError {
  if (error instanceof AuthServiceError) {
    return error;
  }

  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || 'auth/unknown')
      : 'auth/unknown';

  switch (code) {
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return new AuthServiceError(
        code,
        'Autenticação cancelada antes da conclusão.',
        true
      );
    case 'auth/popup-blocked':
      return new AuthServiceError(
        code,
        'O navegador bloqueou a janela de login do Google. Permita popups para este site e tente novamente.'
      );
    case 'auth/network-request-failed':
      return new AuthServiceError(
        code,
        'Sem conexão com a internet para autenticar com o Google. O uso offline local continua funcionando normalmente.'
      );
    case 'auth/unauthorized-domain':
      return new AuthServiceError(
        code,
        'Este domínio ainda não está autorizado no Firebase Authentication.'
      );
    case 'auth/operation-not-allowed':
      return new AuthServiceError(
        code,
        'O login com Google ainda não está habilitado no projeto Firebase.'
      );
    case 'auth/user-mismatch':
      return new AuthServiceError(
        code,
        'A conta Google selecionada difere da sessão ativa. Saia e entre novamente com a conta desejada.'
      );
    case 'auth/user-disabled':
      return new AuthServiceError(
        code,
        'Esta conta foi desativada no Firebase Authentication.'
      );
    case 'auth/account-exists-with-different-credential':
      return new AuthServiceError(
        code,
        'Já existe uma conta vinculada a outro método de autenticação para este e-mail.'
      );
    default:
      return new AuthServiceError(
        code,
        'Não foi possível concluir a autenticação com o Google. Tente novamente.'
      );
  }
}

function buildSnapshot(): AuthSessionState {
  const user = currentFirebaseUser ? toAuthUserProfile(currentFirebaseUser) : null;
  const hasDriveToken = Boolean(
    user && cachedAccessToken && cachedTokenUserUid === user.uid
  );

  return {
    isLoading: !authInitialized,
    isAuthenticated: Boolean(user),
    user,
    hasDriveToken,
    needsDriveReconnect: Boolean(user && !hasDriveToken && !isSigningIn),
  };
}

function emitAuthStateSnapshot(): void {
  const snapshot = buildSnapshot();
  authListeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Evita que erro de um ouvinte interrompa os demais
    }
  });
}

function ensureFirebaseListener(): void {
  if (unsubscribeFirebaseAuth) return;

  if (!isFirebaseConfigured()) {
    authInitialized = true;
    currentFirebaseUser = null;
    resetInMemoryToken();
    return;
  }

  const auth = getFirebaseAuth();
  currentFirebaseUser = auth.currentUser;

  unsubscribeFirebaseAuth = onAuthStateChanged(auth, (firebaseUser) => {
    authInitialized = true;
    currentFirebaseUser = firebaseUser;

    if (!firebaseUser) {
      resetInMemoryToken();
    } else if (cachedTokenUserUid && cachedTokenUserUid !== firebaseUser.uid) {
      resetInMemoryToken();
    }

    emitAuthStateSnapshot();
  });
}

function assertReadyForInteractiveLogin(): void {
  if (!isFirebaseConfigured()) {
    throw new AuthServiceError(
      'auth/not-configured',
      'Configuração do Firebase Authentication ausente.'
    );
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new AuthServiceError(
      'auth/network-request-failed',
      'Você está offline. Conecte-se à internet para entrar com sua conta Google.'
    );
  }
}

/**
 * Inscreve um ouvinte no estado reativo da sessão Google/Firebase.
 * Retorna função de cancelamento da inscrição.
 */
export function subscribeToAuthState(listener: AuthStateListener): () => void {
  authListeners.add(listener);
  ensureFirebaseListener();
  listener(buildSnapshot());

  return () => {
    authListeners.delete(listener);
    if (authListeners.size === 0 && unsubscribeFirebaseAuth) {
      unsubscribeFirebaseAuth();
      unsubscribeFirebaseAuth = null;
      authInitialized = false;
    }
  };
}

/**
 * Retorna o estado atual da sessão de autenticação.
 */
export function getAuthSessionSnapshot(): AuthSessionState {
  if (isFirebaseConfigured() && !authInitialized) {
    const auth = getFirebaseAuth();
    currentFirebaseUser = auth.currentUser;
  }
  return buildSnapshot();
}

/**
 * Retorna o usuário autenticado no momento ou null.
 */
export function getCurrentAuthUser(): AuthUserProfile | null {
  const user = currentFirebaseUser ?? (isFirebaseConfigured() ? getFirebaseAuth().currentUser : null);
  return user ? toAuthUserProfile(user) : null;
}

/**
 * Retorna o Access Token OAuth do Google Drive mantido apenas em RAM (ou null).
 */
export function getDriveAccessToken(): string | null {
  const user = currentFirebaseUser ?? (isFirebaseConfigured() ? getFirebaseAuth().currentUser : null);
  if (!user || !cachedAccessToken || cachedTokenUserUid !== user.uid) {
    return null;
  }
  return cachedAccessToken;
}

/**
 * Indica se há um Access Token válido em RAM para chamadas à API do Google Drive.
 */
export function hasDriveAccessToken(): boolean {
  return Boolean(getDriveAccessToken());
}

/**
 * Timestamp (ms) de obtenção do token OAuth atual em memória, ou null.
 */
export function getDriveTokenObtainedAt(): number | null {
  return getDriveAccessToken() ? cachedTokenObtainedAt : null;
}

/**
 * Invalida o token OAuth em RAM (ex.: após resposta HTTP 401 do Google Drive).
 */
export function clearDriveAccessToken(): void {
  resetInMemoryToken();
  emitAuthStateSnapshot();
}

/**
 * Inicia login Google via popup (deve ser chamado diretamente no clique do usuário).
 * Solicita identificação do usuário e escopo mínimo drive.file.
 */
export async function signInWithGoogle(): Promise<{
  user: AuthUserProfile;
  accessToken: string;
}> {
  assertReadyForInteractiveLogin();

  const auth = getFirebaseAuth();
  const provider = createGoogleProvider({ prompt: 'select_account' });

  isSigningIn = true;
  emitAuthStateSnapshot();

  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);

    if (!credential?.accessToken) {
      throw new AuthServiceError(
        'auth/missing-access-token',
        'Não foi possível obter a permissão de acesso ao Google Drive. Tente autorizar novamente.'
      );
    }

    currentFirebaseUser = result.user;
    authInitialized = true;
    cachedAccessToken = credential.accessToken;
    cachedTokenUserUid = result.user.uid;
    cachedTokenObtainedAt = Date.now();

    return {
      user: toAuthUserProfile(result.user),
      accessToken: cachedAccessToken,
    };
  } catch (error) {
    throw mapFirebaseAuthError(error);
  } finally {
    isSigningIn = false;
    emitAuthStateSnapshot();
  }
}

/**
 * Renova o Access Token OAuth em RAM para o usuário já conectado
 * (ex.: após recarregamento do PWA ou expiração do token após ~1h).
 */
export async function reconnectGoogleDriveAccess(): Promise<{
  user: AuthUserProfile;
  accessToken: string;
}> {
  assertReadyForInteractiveLogin();

  const auth = getFirebaseAuth();
  const activeUser = auth.currentUser;

  if (!activeUser) {
    return signInWithGoogle();
  }

  const provider = createGoogleProvider({
    loginHint: activeUser.email,
    prompt: 'consent',
  });

  isSigningIn = true;
  emitAuthStateSnapshot();

  try {
    const result = await reauthenticateWithPopup(activeUser, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);

    if (!credential?.accessToken) {
      throw new AuthServiceError(
        'auth/missing-access-token',
        'Não foi possível renovar o acesso ao Google Drive.'
      );
    }

    currentFirebaseUser = result.user;
    authInitialized = true;
    cachedAccessToken = credential.accessToken;
    cachedTokenUserUid = result.user.uid;
    cachedTokenObtainedAt = Date.now();

    return {
      user: toAuthUserProfile(result.user),
      accessToken: cachedAccessToken,
    };
  } catch (error) {
    throw mapFirebaseAuthError(error);
  } finally {
    isSigningIn = false;
    emitAuthStateSnapshot();
  }
}

/**
 * Encerra a sessão no Firebase Authentication e limpa o token OAuth em RAM.
 * Não remove dados locais de estudo no localStorage.
 */
export async function signOutFromGoogle(): Promise<void> {
  resetInMemoryToken();

  if (!isFirebaseConfigured()) {
    currentFirebaseUser = null;
    authInitialized = true;
    emitAuthStateSnapshot();
    return;
  }

  const auth = getFirebaseAuth();
  await signOut(auth);
  currentFirebaseUser = null;
  authInitialized = true;
  emitAuthStateSnapshot();
}
