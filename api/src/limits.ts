// Limits on what one caller can send: how often (per network address) and how much (request body size).
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { verify } from 'hono/jwt';
import { env } from './env';

/**
 * The caller's network address. Behind a proxy that names the caller in a header (Railway sets X-Real-IP, see
 * CLIENT_IP_HEADER), that header is used and `named` is true; otherwise the address of the connection itself.
 */
function caller(c: Context): { address: string; named: boolean } {
  if (env.clientIpHeader) {
    const named = c.req.header(env.clientIpHeader)?.split(',')[0]?.trim();
    if (named) return { address: named.slice(0, 64), named: true };
  }
  try {
    return { address: (c.env as { requestIP?: (r: Request) => { address: string } | null } | undefined)?.requestIP?.(c.req.raw)?.address ?? '', named: false };
  } catch {
    return { address: '', named: false };
  }
}
export const clientAddress = (c: Context) => caller(c).address;

/** A connection from this machine itself (health checks, tests) is never limited. An address a header merely names as local is. */
const LOCAL = /^(127\.|::1$|::ffff:127\.)/;
const buckets = new Map<string, { n: number; resetAt: number }>();
const MAX_BUCKETS = 50_000;

function prune(now: number) {
  for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
  // Still full of live entries: drop the oldest tenth rather than grow without end.
  if (buckets.size > MAX_BUCKETS) { let n = MAX_BUCKETS / 10; for (const k of buckets.keys()) { buckets.delete(k); if (--n <= 0) break; } }
}

/**
 * At most `max` requests in `minutes` from one network address. Routes that pass the same `name` share one
 * allowance. Counted in memory, which is exact for one server process; with several, each counts its own.
 */
export function perAddress(name: string, max: number, minutes: number): MiddlewareHandler {
  return async (c, next) => {
    const { address: addr, named } = caller(c);
    if (!addr || (!named && LOCAL.test(addr))) return next();
    const now = Date.now(), key = `${name}:${addr}`;
    let b = buckets.get(key);
    if (!b || b.resetAt <= now) {
      if (buckets.size >= MAX_BUCKETS) prune(now);
      b = { n: 0, resetAt: now + minutes * 60_000 };
      buckets.set(key, b);
    }
    if (++b.n > max) {
      const wait = Math.max(1, Math.ceil((b.resetAt - now) / 60_000));
      c.header('Retry-After', String(wait * 60));
      return c.json({ error: `Too many tries from your network. Try again in ${wait} min.` }, 429);
    }
    await next();
  };
}

const MB = 1024 * 1024;
/** Signed-in JSON routes that carry a file inside the request (bank statements, factor statements, a screenshot). */
const JSON_WITH_FILE = /^\/v1\/(books\/bank\/(preview|import)|books\/cutover(\/preview)?|factor\/imports(\/[^/]+\/preview)?|feedback)$/;
/** Routes without sign-in that take a file: feedback from the sign-in screen, with a screenshot. */
const PUBLIC_WITH_FILE = /^\/v1\/feedback\/public$/;
const tooLarge = (c: Context) => c.json({ error: 'That request is too large.' }, 413);
const upTo = (mb: number) => bodyLimit({ maxSize: mb * MB, onError: tooLarge });
const small = upTo(1), publicFile = upTo(6), jsonFile = upTo(12);

async function signedIn(c: Context) {
  const h = c.req.header('authorization') ?? '';
  if (!h.startsWith('Bearer ')) return false;
  try { await verify(h.slice(7), env.jwtSecret, 'HS256'); return true; } catch { return false; }
}

/**
 * Request bodies are at most 1 MB, with two exceptions. A signed-in caller may send files: multipart or raw
 * uploads up to the server's own limit, and the few JSON routes that carry a file up to 12 MB. Without sign-in,
 * only the feedback form's screenshot is larger (6 MB). Checked before any route reads the body.
 */
export const bodyLimits: MiddlewareHandler = async (c, next) => {
  if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') return next();
  const len = c.req.header('content-length');
  if (len !== undefined && Number(len) <= MB) return next();
  const path = c.req.path;
  if (PUBLIC_WITH_FILE.test(path)) return publicFile(c, next);
  if (await signedIn(c)) {
    const type = (c.req.header('content-type') ?? '').toLowerCase();
    const text = !type || type.includes('json') || type.startsWith('text/') || type.includes('x-www-form-urlencoded');
    if (!text) return next();
    if (JSON_WITH_FILE.test(path)) return jsonFile(c, next);
  }
  return small(c, next);
};
