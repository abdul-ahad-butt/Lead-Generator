/**
 * Resolves the base URL for the Directory Importer backend endpoints.
 * - Uses VITE_API_BASE_URL when explicitly set (stripped of trailing slash).
 * - Defaults to '' (same-origin `/api/directory-importer/*`) in both local dev
 *   and Cloudflare Pages production so frontend + Pages Function share one domain
 *   with zero CORS errors.
 */
export function getDirectoryApiBaseUrl(): string {
  const metaEnv =
    typeof import.meta !== 'undefined'
      ? (import.meta as { env?: { VITE_API_BASE_URL?: unknown; DEV?: boolean } }).env
      : undefined;

  const explicitBase =
    typeof metaEnv?.VITE_API_BASE_URL === 'string'
      ? metaEnv.VITE_API_BASE_URL.trim().replace(/\/+$/, '')
      : '';

  if (explicitBase) {
    return explicitBase;
  }

  return '';
}
