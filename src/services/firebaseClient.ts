import {
  getApp,
  getApps,
  initializeApp,
  type FirebaseApp,
  type FirebaseOptions,
} from 'firebase/app';
import { getAuth, type Auth } from 'firebase/auth';
import rawFirebaseConfig from '../../firebase-applet-config.json';

interface RawFirebaseAppletConfig {
  projectId?: string;
  appId?: string;
  apiKey?: string;
  authDomain?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
  oAuthClientId?: string;
  recaptchaSiteKey?: string;
}

const config = rawFirebaseConfig as RawFirebaseAppletConfig;

function buildFirebaseOptions(raw: RawFirebaseAppletConfig): FirebaseOptions {
  const options: FirebaseOptions = {
    apiKey: raw.apiKey?.trim() || '',
    authDomain: raw.authDomain?.trim() || '',
    projectId: raw.projectId?.trim() || '',
    appId: raw.appId?.trim() || '',
  };

  if (raw.storageBucket?.trim()) {
    options.storageBucket = raw.storageBucket.trim();
  }
  if (raw.messagingSenderId?.trim()) {
    options.messagingSenderId = raw.messagingSenderId.trim();
  }
  if (raw.measurementId?.trim()) {
    options.measurementId = raw.measurementId.trim();
  }

  return options;
}

export const FIREBASE_PROJECT_ID = config.projectId?.trim() || '';

export function isFirebaseConfigured(): boolean {
  return Boolean(
    config.apiKey?.trim() &&
      config.authDomain?.trim() &&
      config.projectId?.trim() &&
      config.appId?.trim()
  );
}

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;

/**
 * Retorna a instância singleton do Firebase App.
 * Não inicializa Firestore (persistência principal permanece no localStorage + Drive API).
 */
export function getFirebaseApp(): FirebaseApp {
  if (cachedApp) return cachedApp;

  if (!isFirebaseConfigured()) {
    throw new Error('Configuração Web do Firebase incompleta em firebase-applet-config.json.');
  }

  const existingApps = getApps();
  cachedApp =
    existingApps.length > 0 ? getApp() : initializeApp(buildFirebaseOptions(config));
  return cachedApp;
}

/**
 * Retorna a instância singleton do Firebase Authentication configurada para pt-BR.
 */
export function getFirebaseAuth(): Auth {
  if (cachedAuth) return cachedAuth;

  const app = getFirebaseApp();
  const auth = getAuth(app);
  auth.languageCode = 'pt-BR';
  cachedAuth = auth;
  return cachedAuth;
}
