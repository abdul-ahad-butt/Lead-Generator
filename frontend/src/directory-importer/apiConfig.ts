const PRODUCTION_WORKER_URL = 'https://lead-generator.abdulahadbutt420.workers.dev';

/**
 * Resolves the base URL for the Directory Importer backend endpoints.
 * - Uses VITE_API_BASE_URL when explicitly set (stripped of trailing slash).
 * - Uses '' in local Vite dev mode so requests go through the Vite dev proxy.
 * - Falls back to the production Cloudflare Worker URL in production builds.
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

  if (metaEnv?.DEV) {
    return '';
  }

  return PRODUCTION_WORKER_URL;
}
