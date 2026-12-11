// Shared OAuth 2.0 connection helper (plan 13 ticket 01), lifted from the QuickBooks code.
// Used by Samsara and Motive (ELD) only. In integration QuickBooks keeps plan 03's own OAuth (qbo.ts, qbo_oauth_states):
//   - signed, expiring `state` that names the company and the provider;
//   - code exchange and refresh at the provider's token endpoint;
//   - rotating refresh tokens saved on every refresh, sealed at rest (see secrets.ts);
//   - one refresh at a time per company and provider: Samsara and Motive refresh tokens work once only,
//     so a second caller waits on the row lock and then uses the tokens the first one saved.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql } from './db';
import { env } from './env';
import { loadIntegration, open, saveIntegration } from './secrets';

export interface OAuthApp {
  /** Row key in integrations (quickbooks | samsara | motive). */
  provider: string;
  label: string;
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
  /** Where the client id and secret go on token calls. */
  clientAuth: 'basic' | 'body';
}

export interface TokenSet { accessToken: string; refreshToken: string; expiresAt: number }

export class OAuthError extends Error {
  constructor(public code: string, message: string, public status = 0) {
    super(message);
  }
}

const STATE_TTL_MS = 30 * 60 * 1000;
const sign = (s: string) => createHmac('sha256', env.jwtSecret).update(`oauth:${s}`).digest('base64url').slice(0, 32);

/** state = companyId.provider.expires.signature */
export function signState(provider: string, companyId: string, now = Date.now()) {
  const body = `${companyId}.${provider}.${(now + STATE_TTL_MS).toString(36)}`;
  return `${body}.${sign(body)}`;
}

/** The company the state was made for, or null when it's forged, for another provider, or expired. */
export function verifyState(provider: string, state: string): string | null {
  const parts = String(state ?? '').split('.');
  if (parts.length !== 4) return null;
  const [companyId, p, exp, sig] = parts;
  const want = sign(`${companyId}.${p}.${exp}`);
  if (p !== provider || want.length !== sig.length || !timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  if (parseInt(exp, 36) < Date.now()) return null;
  return companyId;
}

export function authorizeUrl(app: OAuthApp, companyId: string, redirectUri: string, extra: Record<string, string> = {}) {
  const q = new URLSearchParams({ client_id: app.clientId, response_type: 'code', redirect_uri: redirectUri, state: signState(app.provider, companyId), ...extra });
  if (app.scope) q.set('scope', app.scope);
  return `${app.authorizeUrl}${app.authorizeUrl.includes('?') ? '&' : '?'}${q}`;
}

async function tokenRequest(app: OAuthApp, body: Record<string, string>): Promise<TokenSet> {
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (app.clientAuth === 'basic') headers.Authorization = `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}`;
  else Object.assign(body, { client_id: app.clientId, client_secret: app.clientSecret });
  let res: Response;
  try {
    res = await fetch(app.tokenUrl, { method: 'POST', headers, body: new URLSearchParams(body) });
  } catch {
    throw new OAuthError('unreachable', `Can't reach ${app.label}.`);
  }
  const text = await res.text();
  let j: any = {};
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok || !j.access_token) {
    const code = j.error === 'invalid_grant' || j.error === 'invalid_client' || res.status === 401 ? 'invalid_grant' : `http_${res.status}`;
    throw new OAuthError(code, `${app.label} token error ${res.status}: ${(j.error_description ?? j.error ?? text).toString().slice(0, 200)}`, res.status);
  }
  return { accessToken: j.access_token, refreshToken: j.refresh_token, expiresAt: Date.now() + Number(j.expires_in ?? 3600) * 1000 };
}

export const exchangeCode = (app: OAuthApp, code: string, redirectUri: string) =>
  tokenRequest(app, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });

/**
 * Tokens with at least minLeftMs of life. Refreshes under a row lock on the company's integration row,
 * and saves the new (rotated) refresh token in the same transaction.
 */
export async function freshTokens(app: OAuthApp, companyId: string, minLeftMs = 120_000, rejected?: string): Promise<Record<string, any>> {
  // rejected: an access token the vendor just refused (401). Refresh even if it hasn't expired, unless
  // another caller already replaced it.
  const ok = (t: Record<string, any>) => t.expiresAt - Date.now() > minLeftMs && (!rejected || t.accessToken !== rejected);
  const cur = await loadIntegration(companyId, app.provider);
  if (!cur?.accessToken) throw new OAuthError('not_connected', `${app.label} is not connected.`);
  if (ok(cur)) return cur;
  return sql.begin(async (tx) => {
    const [r] = await tx`select data from integrations where "companyId" = ${companyId} and provider = ${app.provider} for update`;
    if (!r) throw new OAuthError('not_connected', `${app.label} is not connected.`);
    const t = open(r.data);
    // Someone else refreshed while we waited for the lock.
    if (!t.accessToken) throw new OAuthError('not_connected', `${app.label} is not connected.`);
    if (ok(t)) return t;
    const next = await tokenRequest(app, { grant_type: 'refresh_token', refresh_token: t.refreshToken });
    const saved = { ...t, ...next, refreshToken: next.refreshToken || t.refreshToken };
    await saveIntegration(companyId, app.provider, saved, tx);
    return saved;
  });
}
