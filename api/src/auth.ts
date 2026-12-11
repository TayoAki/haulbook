import type { Context, Next } from 'hono';
import { sign, verify } from 'hono/jwt';
import { sql } from './db';
import { env } from './env';

export interface Session { userId: string; companyId: string; role: 'office' | 'driver' }
export type Env = { Variables: { session: Session } };

const TTL = 60 * 60 * 24 * 30; // 30 days; drivers shouldn't have to sign in often

export const issueToken = (s: Session) =>
  sign({ sub: s.userId, cid: s.companyId, role: s.role, exp: Math.floor(Date.now() / 1000) + TTL }, env.jwtSecret, 'HS256');

export const hashSecret = (s: string) => Bun.password.hash(s, { algorithm: 'argon2id' });
export const checkSecret = (s: string, hash?: string | null) => (hash ? Bun.password.verify(s, hash) : Promise.resolve(false));

export const normPhone = (p: string) => p.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

export async function requireAuth(c: Context<Env>, next: Next) {
  const h = c.req.header('authorization') ?? '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) return c.json({ error: 'Sign in required' }, 401);
  try {
    const p = (await verify(token, env.jwtSecret, 'HS256')) as { sub: string; cid: string; role: Session['role'] };
    const [u] = await sql`select active from users where id = ${p.sub} and "companyId" = ${p.cid}`;
    if (!u?.active) return c.json({ error: 'Account disabled' }, 401);
    c.set('session', { userId: p.sub, companyId: p.cid, role: p.role });
  } catch {
    return c.json({ error: 'Session expired, sign in again' }, 401);
  }
  await next();
}

export async function officeOnly(c: Context<Env>, next: Next) {
  if (c.get('session').role !== 'office') return c.json({ error: 'Office access only' }, 403);
  await next();
}

// ---- login throttling: 5 wrong tries in 15 minutes locks that phone or email for 15 minutes.
const WINDOW = 15 * 60 * 1000;
const MAX_FAILS = 5;
const fails = new Map<string, { n: number; first: number; until: number }>();
export function lockedFor(key: string) {
  const f = fails.get(key);
  if (!f) return 0;
  if (f.until > Date.now()) return Math.ceil((f.until - Date.now()) / 60000);
  if (Date.now() - f.first > WINDOW) fails.delete(key);
  return 0;
}
export function noteFail(key: string) {
  const now = Date.now();
  const f = fails.get(key);
  if (!f || now - f.first > WINDOW) { fails.set(key, { n: 1, first: now, until: 0 }); return; }
  f.n++;
  if (f.n >= MAX_FAILS) f.until = now + WINDOW;
}
export const noteOk = (key: string) => { fails.delete(key); };
