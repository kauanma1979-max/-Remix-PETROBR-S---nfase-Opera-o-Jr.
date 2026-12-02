/**
 * Sanitização segura de URLs externas e mídias embutidas (imagens / PDF)
 * Previne execução de esquemas perigosos (ex.: javascript:, vbscript:, data:text/html)
 * vindos de entradas manuais ou restaurações de backups legados.
 */

const BLOCKED_SCHEMES_REGEX = /^\s*(javascript|vbscript|data|file|about|blob):/i;
const SAFE_IMAGE_DATA_URL_REGEX = /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_PDF_DATA_URL_REGEX = /^data:application\/pdf;base64,[A-Za-z0-9+/=]+$/i;

export function sanitizeExternalUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function normalizeExternalUrlInput(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    return sanitizeExternalUrl(trimmed);
  }

  if (BLOCKED_SCHEMES_REGEX.test(trimmed)) {
    return null;
  }

  return sanitizeExternalUrl(`https://${trimmed}`);
}

export function sanitizeMindMapMediaUrl(
  rawUrl: unknown,
  tipo: 'image' | 'pdf'
): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  if (tipo === 'image' && SAFE_IMAGE_DATA_URL_REGEX.test(trimmed)) {
    return trimmed;
  }
  if (tipo === 'pdf' && SAFE_PDF_DATA_URL_REGEX.test(trimmed)) {
    return trimmed;
  }

  return sanitizeExternalUrl(trimmed);
}
