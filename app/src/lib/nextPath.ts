/**
 * Opening a page link while signed out: sign in first, then land on that page.
 * Pure (no React, no router) so the API test suite can check it.
 */
export type SignInRole = 'office' | 'driver';

/** Pages anyone can open without signing in. */
const PUBLIC = new Set(['/', '/setup']);

/** Pages only drivers use (the trip, the scanner and what hangs off it). */
const DRIVER_ONLY = ['/trips', '/pay', '/trip/', '/scan/', '/esign/', '/report/', '/location', '/visit/', '/fuel'];
/** Pages both roles use. */
const SHARED = ['/statement/', '/feedback'];

const trimSlash = (p: string) => p.replace(/\/+$/, '') || '/';
const pathOf = (p: string) => trimSlash(p.split(/[?#]/)[0]);
const under = (path: string, list: string[]) =>
  list.some((x) => (x.endsWith('/') ? path.startsWith(x) && path.length > x.length : path === x || path.startsWith(`${x}/`)));

export const isPublicPath = (p: string) => PUBLIC.has(pathOf(p));

/** Which sign-in tab to show first for a page: the driver tab for driver pages. */
export const roleForPath = (p: string): SignInRole => (under(pathOf(p), DRIVER_ONLY) ? 'driver' : 'office');

/**
 * The page to open after signing in, or null for the role's home page.
 * Only a path on this app (no other site), never the sign-in pages themselves,
 * and only a page the signed-in role can use.
 */
export function safeNext(raw: unknown, role: SignInRole): string | null {
  const p = Array.isArray(raw) ? raw[0] : raw;
  if (typeof p !== 'string') return null;
  const s = p.trim();
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\') || s.includes('://') || /\s/.test(s)) return null;
  const path = pathOf(s);
  if (PUBLIC.has(path)) return null;
  if (role === 'driver') return under(path, DRIVER_ONLY) || under(path, SHARED) ? s : null;
  return under(path, DRIVER_ONLY) ? null : s;
}

/** Where a signed-out visit to `path` goes: the sign-in page, remembering the page. */
export function signInHref(path: string): { pathname: '/'; params: { next: string } } | '/' {
  return isPublicPath(path) ? '/' : { pathname: '/', params: { next: path } };
}
