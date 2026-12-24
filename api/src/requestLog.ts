// One line per request in the server log: method, path, status and time.
import type { MiddlewareHandler } from 'hono';

/**
 * The path to write in the log, or null to write nothing. The query string is always left out: it carries file
 * signatures, password reset tokens and connection codes. Public tracking links are not logged at all (the path is
 * the secret), and a push device token in a path is masked.
 */
export function loggedPath(url: string): string | null {
  let path: string;
  try { path = new URL(url).pathname; } catch { return '(unreadable address)'; }
  if (path.startsWith('/t/') || path.startsWith('/tt/')) return null;
  return path.replace(/^(\/v1\/me\/push-devices\/).+$/, '$1(token)');
}

export const requestLog: MiddlewareHandler = async (c, next) => {
  const path = loggedPath(c.req.url);
  if (path === null) return next();
  const start = Date.now();
  await next();
  console.log(`${c.req.method} ${path} ${c.res.status} ${Date.now() - start}ms`);
};

/**
 * Headers on every answer: never guess a file type, never send this address to other sites (links here can carry
 * tokens), keep to https, and no other site may show the server's own pages in a frame. Stored files (/v1/files)
 * are left frameable: the office app shows packets and scans in a preview pane.
 */
export const safeHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  const h = c.res.headers;
  if (!h.has('x-content-type-options')) h.set('x-content-type-options', 'nosniff');
  if (!h.has('referrer-policy')) h.set('referrer-policy', 'no-referrer');
  h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  if ((h.get('content-type') ?? '').includes('text/html') && !c.req.path.startsWith('/v1/files/')) h.set('x-frame-options', 'DENY');
};
