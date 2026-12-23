// Proving an email address belongs to the person using it.
// A company that signs itself up confirms its email with a link before HaulBook sends email or reads documents for
// it. An office login added by a colleague starts as an invitation: the person sets their own password from a link.
// Either link, and a password reset link, proves the address.
import { sql } from './db';
import { has } from './env';

const DEMO = 'co_demo';

export type TokenKind = 'reset' | 'confirm' | 'invite';

/** A one-time link token for a user. Only its hash is stored. */
export async function makeToken(userId: string, kind: TokenKind, hours: number): Promise<string> {
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url');
  const hash = new Bun.CryptoHasher('sha256').update(token).digest('hex');
  await sql`insert into password_resets ("tokenHash", "userId", "expiresAt", kind) values (${hash}, ${userId}, now() + ${hours} * interval '1 hour', ${kind})`;
  return token;
}

/** Link emails of one kind sent to this user in the last hour. Each email makes one token. */
export async function recentLinks(userId: string, kind: TokenKind): Promise<number> {
  const [r] = await sql`select count(*)::int as n from password_resets where "userId" = ${userId} and kind = ${kind} and "createdAt" > now() - interval '1 hour'`;
  return Number(r?.n ?? 0);
}
/** One person gets at most this many link emails of one kind an hour, whoever asks and from wherever. */
export const LINKS_PER_HOUR = 3;

/** Use a link token once. Null when it is unknown, used, expired or of another kind. */
export async function takeToken(token: string, kinds: TokenKind[]): Promise<{ userId: string; kind: TokenKind } | null> {
  if (!token) return null;
  const hash = new Bun.CryptoHasher('sha256').update(token).digest('hex');
  const [r] = await sql`update password_resets set used = true where "tokenHash" = ${hash} and not used and "expiresAt" > now() and kind in ${sql(kinds)} returning "userId", kind`;
  return r ? { userId: r.userId, kind: r.kind } : null;
}

/** The address is proven (a link sent to it was used). Keeps the first time. */
export async function markConfirmed(userId: string) {
  await sql`update users set "emailVerifiedAt" = coalesce("emailVerifiedAt", now()) where id = ${userId}`;
}

/**
 * May HaulBook send email and read documents for this company? Yes once any of its office logins has a proven
 * address. The demo company and servers without email (nothing to confirm with) always may.
 */
export async function emailConfirmed(companyId: string): Promise<boolean> {
  if (companyId === DEMO || !has.email()) return true;
  const [r] = await sql`select 1 from users where "companyId" = ${companyId} and role = 'office' and active and "emailVerifiedAt" is not null limit 1`;
  return !!r;
}

export const CONFIRM_FIRST = 'Confirm your email first: open the link HaulBook emailed you, or send it again from the banner on Home. Email sending and document reading turn on once it is confirmed.';
