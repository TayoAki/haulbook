import type { Context, Next } from 'hono';
import { sign, verify } from 'hono/jwt';
import { sql } from './db';
import { env } from './env';

export interface Session { userId: string; companyId: string; role: 'office' | 'driver' }
export type Env = { Variables: { session: Session } };

const TTL = 60 * 60 * 24 * 30; // 30 days; drivers shouldn't have to sign in often
/** The demo company (demo.ts). Its sessions end when the demo is switched off. */
const DEMO_COMPANY = 'co_demo';

/**
 * A session token. `epoch` is the user's sessionEpoch when the token was made: raising that number on the user
 * (endSessions) ends every token made before, which is how a new PIN or password signs the old devices out.
 */
export const issueToken = (s: Session, epoch = 0) =>
  sign({ sub: s.userId, cid: s.companyId, role: s.role, sv: epoch, exp: Math.floor(Date.now() / 1000) + TTL }, env.jwtSecret, 'HS256');

/** End every session of this user. Returns the new epoch, for a fresh token on the device that asked. */
export async function endSessions(userId: string): Promise<number> {
  const [u] = await sql`update users set "sessionEpoch" = "sessionEpoch" + 1 where id = ${userId} returning "sessionEpoch"`;
  return Number(u?.sessionEpoch ?? 0);
}

export const hashSecret = (s: string) => Bun.password.hash(s, { algorithm: 'argon2id' });
export const checkSecret = (s: string, hash?: string | null) => (hash ? Bun.password.verify(s, hash) : Promise.resolve(false));

export const normPhone = (p: string) => p.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

/** Driver PINs: 6 to 8 digits. PINs set before this rule may be shorter; the driver is asked to choose a new one. */
export const PIN_RULE = /^\d{6,8}$/;
export const PIN_HELP = 'a PIN of 6 to 8 digits';

export async function requireAuth(c: Context<Env>, next: Next) {
  const h = c.req.header('authorization') ?? '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) return c.json({ error: 'Sign in required' }, 401);
  try {
    const p = (await verify(token, env.jwtSecret, 'HS256')) as { sub: string; cid: string; role: Session['role']; sv?: number };
    if (p.cid === DEMO_COMPANY && !env.demoMode) return c.json({ error: 'The demo is switched off.' }, 401);
    const [u] = await sql`select active, "sessionEpoch" from users where id = ${p.sub} and "companyId" = ${p.cid}`;
    if (!u?.active) return c.json({ error: 'Account disabled' }, 401);
    // Tokens from before sessions could be ended carry no epoch: they count as 0, the starting value.
    if ((p.sv ?? 0) !== Number(u.sessionEpoch)) return c.json({ error: 'Session expired, sign in again' }, 401);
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

// ---- wrong PINs and passwords: five tries in 15 minutes, then that login waits 15 minutes.
const MAX_TRIES = 5;

/**
 * Take one of this user record's sign-in tries. The count lives on the record itself, so signing in to a different
 * record (another carrier's driver with the same phone, say) can never clear it. The try is taken before the PIN
 * or password is checked, so tries sent at the same moment cannot all get through.
 */
export async function takeTry(userId: string): Promise<{ ok: true; n: number } | { ok: false; minutes: number }> {
  const [r] = await sql`update users set
      "failedLogins" = case when "failedSince" is null or "failedSince" < now() - interval '15 minutes' then 1 else "failedLogins" + 1 end,
      "failedSince" = case when "failedSince" is null or "failedSince" < now() - interval '15 minutes' then now() else "failedSince" end
    where id = ${userId} and ("lockedUntil" is null or "lockedUntil" <= now()) returning "failedLogins"`;
  if (r && Number(r.failedLogins) <= MAX_TRIES) return { ok: true, n: Number(r.failedLogins) };
  // A sixth try that arrived alongside the fifth: lock now.
  if (r) await sql`update users set "lockedUntil" = now() + interval '15 minutes' where id = ${userId}`;
  const [u] = await sql`select ceil(extract(epoch from "lockedUntil" - now()) / 60) as m from users where id = ${userId}`;
  return { ok: false, minutes: Math.min(15, Math.max(1, Number(u?.m ?? 15))) };
}
/** The try was wrong. The fifth wrong one locks the record. */
export async function wrongTry(userId: string, n: number) {
  if (n >= MAX_TRIES) await sql`update users set "lockedUntil" = now() + interval '15 minutes' where id = ${userId}`;
}
/** The try was right (or the office set a new PIN): the count starts over. */
export async function clearTries(userId: string) {
  await sql`update users set "failedLogins" = 0, "failedSince" = null, "lockedUntil" = null where id = ${userId}`;
}

// A phone or email with no account has no record to count on. It is counted here instead, with the same numbers,
// so the answers do not show which phones and emails have accounts.
const WINDOW = 15 * 60 * 1000;
const MAX_UNKNOWN = 20_000;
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
  if (!f || now - f.first > WINDOW) {
    if (fails.size >= MAX_UNKNOWN) for (const [k, v] of fails) { if (now - v.first > WINDOW || fails.size >= MAX_UNKNOWN) fails.delete(k); else break; }
    fails.set(key, { n: 1, first: now, until: 0 });
    return;
  }
  f.n++;
  if (f.n >= MAX_TRIES) f.until = now + WINDOW;
}
