/**
 * Where the app lives. The server rewrites `<base href>` in index.html for the deployment
 * (e.g. "/rooms/"), so one build works at the site root and under a sub-path.
 */
const basePathname = new URL(document.baseURI).pathname;

/** Router basename without the trailing slash ("" at the site root, "/rooms" below it). */
export const BASE_PATH = basePathname.replace(/\/+$/, '');

/** Prefix of every API path. */
export const API_BASE = `${BASE_PATH}/api/v1`;

/** Absolute URL of a path relative to the application base (photo URLs, downloads). */
export function appUrl(relative: string): string {
  return new URL(relative.replace(/^\//, ''), document.baseURI).href;
}

/** An API URL for plain navigations and downloads (GET only; cookies authenticate it). */
export function apiUrl(path: string, query?: Record<string, QueryValue>): string {
  return `${API_BASE}${path}${toQuery(query)}`;
}

export type QueryValue =
  string | number | boolean | null | undefined | readonly (string | number)[];

/** "?a=1&b=x,y" without empty values; arrays become comma-separated lists. */
export function toQuery(query?: Record<string, QueryValue>): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length > 0) params.set(key, value.join(','));
    } else {
      params.set(key, String(value));
    }
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}
