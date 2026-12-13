import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { json, sql } from './db';
import { env, has } from './env';
import type { Line } from './billing';
import { decrypt, encrypt, keyring, realmHash, type Key } from './qbo-vault';

/**
 * QuickBooks Online Accounting API adapter.
 * OAuth 2.0 (scope com.intuit.quickbooks.accounting). Access tokens last ~1 hour; refresh tokens last 100 days, roll on
 * use and are capped at 5 years, so every refresh response is saved ("always store the latest values").
 *
 * Tokens and the realm id are encrypted at rest (see qbo-vault). The integrations row holds:
 *   { v: 2, keyId, cipher, realmHash, status, refreshExpiresAt, connectedAt, lastRefreshAt, lastError?, companyName,
 *     incomeAccountId?, itemId?, cachedItemId?, expiryWarnedAt? }
 */
const AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2';
const tokenUrl = () => (env.qbo.oauthBase ? `${env.qbo.oauthBase}/oauth2/v1/tokens/bearer` : 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer');
const revokeUrl = () => (env.qbo.oauthBase ? `${env.qbo.oauthBase}/v2/oauth2/tokens/revoke` : 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke');
const apiBase = () => env.qbo.apiBase || (env.qbo.environment === 'production' ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com');
const MINOR = '75';
const DAY = 864e5;
export const redirectUri = () => `${env.publicUrl}/v1/integrations/quickbooks/callback`;

export type Status = 'connected' | 'needs_reconnect' | 'disconnected';
interface Secret { realmId: string; accessToken: string; refreshToken: string; expiresAt: number }
interface Meta {
  v: 2; keyId?: string; cipher?: string; realmHash?: string; status: Status;
  refreshExpiresAt?: number; connectedAt?: number; lastRefreshAt?: number; lastError?: string; companyName?: string;
  incomeAccountId?: string; itemId?: string; cachedItemId?: string; expiryWarnedAt?: number;
}

// ---------------------------------------------------------------- errors

/** The connection is gone (revoked, expired or never made). Invoices wait until the office reconnects. */
export class QboDisconnected extends Error {
  constructor(msg = 'QuickBooks needs to be reconnected. Reconnect it in Settings.') { super(msg); }
}
/** A QuickBooks API error, in plain words, with Intuit's transaction id for support. */
export class QboFault extends Error {
  constructor(msg: string, public status: number, public code: string, public tid: string) { super(msg); }
}
/** The invoice number is already used in QuickBooks by an invoice HaulBook didn't create. */
export class NumberClash extends Error {
  constructor(public docNumber: string) { super(`Number ${docNumber} is already used in QuickBooks.`); }
}
class InvalidGrant extends Error {}

/** Intuit fault → words an office can act on. */
export function plainFault(status: number, code: string, message: string, detail: string) {
  const all = `${message} ${detail}`;
  if (code === '6240' || /duplicate name/i.test(all)) return 'A customer or item with this name is already in QuickBooks. Names must be unique across customers, vendors and employees.';
  if (code === '6140' || /duplicate document number/i.test(all)) return 'This invoice number is already used in QuickBooks.';
  if (code === '6210' || /closed period|period.*closed|books.*closed|closing date/i.test(all)) return 'The books are closed for this date in QuickBooks. Change the closing date in QuickBooks or ask your accountant.';
  if (code === '2500' || code === '2050' || /invalid reference|account.*(inactive|deleted|not found|missing)|item.*(inactive|deleted)/i.test(all))
    return 'An account or product/service HaulBook uses is missing or inactive in QuickBooks. Pick them again in Settings.';
  if (code === '5010' || /stale object/i.test(all)) return 'This invoice was changed in QuickBooks at the same moment. Try again.';
  if (code === '610' || /object not found/i.test(all)) return 'QuickBooks could not find this record. It may have been deleted there.';
  if (status === 429) return 'QuickBooks is busy (too many requests). Try again in a minute.';
  if (status >= 500) return 'QuickBooks is not answering right now. Try again in a few minutes.';
  return `QuickBooks said: ${[message, detail].filter(Boolean).join(': ') || `error ${status}`}`.slice(0, 280);
}

async function faultFrom(companyId: string, res: Response, what: string): Promise<QboFault> {
  const tid = res.headers.get('intuit_tid') ?? '';
  const text = await res.text();
  let code = '', message = '', detail = '';
  try {
    const j = JSON.parse(text);
    const er = j?.Fault?.Error?.[0] ?? j?.fault?.error?.[0];
    code = String(er?.code ?? '');
    message = String(er?.Message ?? er?.message ?? '');
    detail = String(er?.Detail ?? er?.detail ?? '');
  } catch {
    message = text.slice(0, 200);
  }
  const plain = plainFault(res.status, code, message, detail);
  console.error('QuickBooks error', JSON.stringify({ companyId, what, status: res.status, code, intuitTid: tid, message, detail: detail.slice(0, 300) }));
  await sql`insert into qbo_errors ("companyId", status, code, "intuitTid", message, what) values (${companyId}, ${res.status}, ${code}, ${tid}, ${`${message} ${detail}`.trim().slice(0, 500)}, ${what})`.catch(() => {});
  return new QboFault(plain, res.status, code, tid);
}

// ---------------------------------------------------------------- setup and access

const keys = () => keyring(env.qbo.tokenKey, env.qbo.tokenKeyPrevious);

/** Why Connect is off on this server, in plain words. null = ready. */
export function setupProblem() {
  if (!env.qbo.clientId || !env.qbo.clientSecret || !env.publicUrl) return 'QuickBooks is not set up on this server yet.';
  if (!keys().current) return 'QuickBooks is not set up on this server yet (the token encryption key is missing).';
  return null;
}

/** Whether a company may connect: in production, only beta companies until QuickBooks opens to all. */
export function access(o: { configured: boolean; betaOnly: boolean; companyBeta: boolean }): 'ok' | 'coming_soon' | 'not_configured' {
  if (!o.configured) return 'not_configured';
  if (o.betaOnly && !o.companyBeta) return 'coming_soon';
  return 'ok';
}
export const accessFor = (companyBeta: boolean) => access({ configured: has.qbo(), betaOnly: env.qbo.betaOnly, companyBeta });

// ---------------------------------------------------------------- OAuth state (random nonce, 10 minutes, used once)

const nonceHash = (n: string) => createHash('sha256').update(n).digest('hex');

export async function newState(companyId: string, userId: string, startFresh: boolean) {
  const nonce = randomBytes(24).toString('base64url');
  await sql`delete from qbo_oauth_states where "expiresAt" < now() - interval '1 day'`;
  await sql`insert into qbo_oauth_states ("nonceHash", "companyId", "userId", "startFresh", "expiresAt")
            values (${nonceHash(nonce)}, ${companyId}, ${userId}, ${startFresh}, now() + interval '10 minutes')`;
  return nonce;
}

/** The state from the callback. Each one works once, within 10 minutes. */
export async function takeState(state: string) {
  if (!state) return null;
  const [r] = await sql`delete from qbo_oauth_states where "nonceHash" = ${nonceHash(state)} returning "companyId", "userId", "startFresh", "expiresAt"`;
  if (!r || new Date(r.expiresAt).getTime() < Date.now()) return null;
  return { companyId: r.companyId as string, userId: r.userId as string, startFresh: !!r.startFresh };
}

export function authorizeUrl(state: string) {
  const p = setupProblem();
  if (p) throw new Error(p);
  const q = new URLSearchParams({ client_id: env.qbo.clientId, response_type: 'code', scope: 'com.intuit.quickbooks.accounting', redirect_uri: redirectUri(), state });
  return `${AUTH_URL}?${q}`;
}

// ---------------------------------------------------------------- token storage

const basic = () => `Basic ${Buffer.from(`${env.qbo.clientId}:${env.qbo.clientSecret}`).toString('base64')}`;
const DATA = sql`(case when jsonb_typeof(data) = 'string' then (data #>> '{}')::jsonb else data end)`;
const parse = (d: unknown) => (typeof d === 'string' ? JSON.parse(d) : d) as any;

function requireKey(): Key {
  const k = keys().current;
  if (!k) throw new QboDisconnected('QuickBooks is not set up on this server (the token encryption key is missing).');
  return k;
}

function seal(companyId: string, meta: Omit<Meta, 'keyId' | 'cipher' | 'realmHash'>, s: Secret): Meta {
  const k = requireKey();
  return { ...meta, v: 2, keyId: k.id, cipher: encrypt(k, companyId, s), realmHash: realmHash(k, s.realmId) };
}

function open(companyId: string, m: Meta): Secret {
  const k = keys().all.find((x) => x.id === m.keyId);
  if (!k || !m.cipher) throw new QboDisconnected('QuickBooks is not set up on this server (the token encryption key is missing).');
  return decrypt<Secret>(k, companyId, m.cipher);
}

async function write(companyId: string, m: Meta, tx: any = sql) {
  await tx`insert into integrations ("companyId", provider, data) values (${companyId}, 'quickbooks', (${json(m)}::text)::jsonb)
           on conflict ("companyId", provider) do update set data = excluded.data`;
}

/** Old rows held the tokens readable. Encrypt them (or re-encrypt with the current key). */
function upgrade(companyId: string, d: any): Meta | null {
  if (!d) return null;
  if (d.v === 2) {
    const k = keys().current;
    if (!k || d.keyId === k.id || !d.cipher) return null;
    const s = open(companyId, d);
    return seal(companyId, d, s);
  }
  if (!d.realmId || !keys().current) return null;
  const s: Secret = { realmId: d.realmId, accessToken: d.accessToken, refreshToken: d.refreshToken, expiresAt: Number(d.expiresAt) || 0 };
  return seal(companyId, { v: 2, status: 'connected', connectedAt: Date.now(), lastRefreshAt: Date.now(), refreshExpiresAt: Date.now() + 100 * DAY, cachedItemId: d.itemId }, s);
}

async function readMeta(companyId: string, tx: any = sql, lock = false): Promise<Meta | null> {
  const [r] = lock
    ? await tx`select data from integrations where "companyId" = ${companyId} and provider = 'quickbooks' for update`
    : await tx`select data from integrations where "companyId" = ${companyId} and provider = 'quickbooks'`;
  if (!r) return null;
  const d = parse(r.data);
  const up = upgrade(companyId, d);
  if (up) {
    await write(companyId, up, tx);
    return up;
  }
  return d.v === 2 ? d : null;
}

/** Boot: encrypt any readable token rows left from before the vault, and move rows to the current key. */
export async function migrateVault() {
  if (!keys().current) return 0;
  let n = 0;
  for (const r of await sql`select "companyId", data from integrations where provider = 'quickbooks'`) {
    try {
      const up = upgrade(r.companyId, parse(r.data));
      if (up) { await write(r.companyId, up); n++; }
    } catch (e) {
      console.error('QuickBooks vault upgrade failed for', r.companyId, (e as Error).message);
    }
  }
  return n;
}

/** What the office may see about the connection. Never tokens or the realm id. */
export async function info(companyId: string) {
  const m = await readMeta(companyId).catch(() => null);
  if (!m) return null;
  return {
    status: m.status, companyName: m.companyName ?? '', lastError: m.lastError, refreshExpiresAt: m.refreshExpiresAt,
    connectedAt: m.connectedAt, incomeAccountId: m.incomeAccountId, itemId: m.itemId,
  };
}
const companyBeta = async (companyId: string) => {
  const [r] = await sql`select settings from companies where id = ${companyId}`;
  return !!parse(r?.settings)?.quickbooksBeta;
};

/** What Settings and Billing show: connected company, a broken connection, or why Connect is off. */
export async function integrationInfo(companyId: string) {
  const [st, beta] = await Promise.all([info(companyId), companyBeta(companyId)]);
  const a = accessFor(beta);
  const soon = st?.status === 'connected' && st.refreshExpiresAt && st.refreshExpiresAt - Date.now() < 30 * DAY;
  return {
    quickbooks: st?.status === 'connected',
    quickbooksAvailable: a === 'ok',
    quickbooksStatus: st?.status ?? null,
    quickbooksCompany: st?.companyName || null,
    quickbooksError: st?.status === 'needs_reconnect' ? st.lastError ?? null : null,
    /** Reconnect before this date (the refresh token's 5-year limit is near). */
    quickbooksReconnectBy: soon ? new Date(st!.refreshExpiresAt!).toISOString().slice(0, 10) : null,
    // Until Intuit approves the app and keys are set, QuickBooks reads "Coming soon" (not a setup error).
    quickbooksComingSoon: a !== 'ok' && st?.status !== 'connected' && st?.status !== 'needs_reconnect',
    quickbooksSetupNote: a === 'not_configured' ? setupProblem() : null,
    quickbooksEnvironment: env.qbo.environment,
  };
}

export const isConnected = async (companyId: string) => (await info(companyId))?.status === 'connected';

// ---------------------------------------------------------------- lost connection

type Listener = (companyId: string, reason: string) => Promise<void> | void;
const lostListeners: Listener[] = [];
/** Called once each time a working connection is lost. */
export const onLostConnection = (fn: Listener) => lostListeners.push(fn);

export async function markNeedsReconnect(companyId: string, reason: string) {
  const changed = await sql.begin(async (tx) => {
    const m = await readMeta(companyId, tx, true);
    if (!m || m.status !== 'connected') return false;
    await write(companyId, { ...m, status: 'needs_reconnect', lastError: reason }, tx);
    return true;
  });
  if (changed) for (const fn of lostListeners) await Promise.resolve(fn(companyId, reason)).catch((e) => console.error('QuickBooks lost-connection hook failed', e));
}

// ---------------------------------------------------------------- tokens

async function tokenRequest(body: Record<string, string>) {
  const res = await fetch(tokenUrl(), {
    method: 'POST',
    headers: { Authorization: basic(), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let err = '';
    try { err = JSON.parse(text).error ?? ''; } catch {}
    console.error('QuickBooks token error', JSON.stringify({ status: res.status, error: err, intuitTid: res.headers.get('intuit_tid') ?? '' }));
    if (err === 'invalid_grant') throw new InvalidGrant('invalid_grant');
    throw new Error(`QuickBooks sign-in failed (${res.status}). Try again in a few minutes.`);
  }
  const t = JSON.parse(text) as { access_token: string; refresh_token: string; expires_in: number; x_refresh_token_expires_in?: number };
  return { ...t, refreshExpiresAt: Date.now() + (Number(t.x_refresh_token_expires_in) || 100 * 86400) * 1000 };
}

/**
 * A working access token. Refreshes inside a row lock, so two requests never spend the same refresh token.
 * staleAccess: the token QuickBooks just refused; refresh unless someone already replaced it.
 */
async function fresh(companyId: string, staleAccess?: string, force = false): Promise<Secret> {
  const m = await readMeta(companyId);
  if (!m || m.status !== 'connected') throw new QboDisconnected(m ? undefined : 'Connect QuickBooks in Settings first.');
  const cur = open(companyId, m);
  if (!staleAccess && !force && cur.expiresAt - Date.now() > 120_000) return cur;
  try {
    return await sql.begin(async (tx) => {
      const lm = await readMeta(companyId, tx, true);
      if (!lm || lm.status !== 'connected') throw new QboDisconnected();
      const s = open(companyId, lm);
      const stillGood = staleAccess ? s.accessToken !== staleAccess : force ? s.accessToken !== cur.accessToken : s.expiresAt - Date.now() > 120_000;
      if (stillGood) return s;
      const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: s.refreshToken });
      const next: Secret = { ...s, accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000 };
      await write(companyId, seal(companyId, { ...lm, lastRefreshAt: Date.now(), refreshExpiresAt: t.refreshExpiresAt, lastError: undefined }, next), tx);
      return next;
    });
  } catch (e) {
    if (e instanceof InvalidGrant) {
      await markNeedsReconnect(companyId, 'QuickBooks ended the connection (it was disconnected in QuickBooks, or not used for too long).');
      throw new QboDisconnected();
    }
    throw e;
  }
}

/** One call to the Accounting API. GETs are CorePlus (metered) calls and are counted; POSTs are free Core calls. */
async function request(companyId: string, method: 'GET' | 'POST', path: string, body?: unknown, what = path.split(/[/?]/)[0]): Promise<any> {
  let t = await fresh(companyId);
  for (let attempt = 0; ; attempt++) {
    const sep = path.includes('?') ? '&' : '?';
    const isForm = body instanceof FormData;
    const res = await fetch(`${apiBase()}/v3/company/${t.realmId}/${path}${sep}minorversion=${MINOR}`, {
      method,
      headers: { Authorization: `Bearer ${t.accessToken}`, accept: 'application/json', ...(body && !isForm ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
    await count(companyId, method === 'GET' ? 'reads' : 'writes');
    if (res.status === 401) {
      await res.text();
      if (attempt === 0) { t = await fresh(companyId, t.accessToken); continue; }
      await markNeedsReconnect(companyId, 'QuickBooks refused HaulBook\'s sign-in.');
      throw new QboDisconnected();
    }
    if (!res.ok) throw await faultFrom(companyId, res, what);
    return res.json();
  }
}

async function count(companyId: string, kind: 'reads' | 'writes') {
  const reads = kind === 'reads' ? 1 : 0;
  await sql`insert into qbo_calls ("companyId", day, reads, writes) values (${companyId}, current_date, ${reads}, ${1 - reads})
            on conflict ("companyId", day) do update set reads = qbo_calls.reads + ${reads}, writes = qbo_calls.writes + ${1 - reads}`.catch(() => {});
}

const q = (companyId: string, query: string, what = 'query') => request(companyId, 'GET', `query?query=${encodeURIComponent(query)}`, undefined, what);
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

// ---------------------------------------------------------------- Books cutover (plan 17, phase 4): read only

export interface QboTbRow { id: string; name: string; type: string | null; debitCents: number; creditCents: number }

const cents = (v: unknown) => Math.round(Number(String(v ?? '').replace(/[$,]/g, '') || 0) * 100);

/** The trial balance at a day (accrual): balance sheet accounts cumulative, income and expense from `start`. */
export async function trialBalance(companyId: string, start: string, end: string): Promise<QboTbRow[]> {
  const report = await request(companyId, 'GET', `reports/TrialBalance?start_date=${start}&end_date=${end}&accounting_method=Accrual`, undefined, 'reports');
  const accounts = await q(companyId, 'select Id, Name, FullyQualifiedName, AccountType from Account maxresults 1000', 'accounts');
  const types = new Map<string, string>(((accounts?.QueryResponse?.Account ?? []) as any[]).map((a) => [String(a.Id), String(a.AccountType ?? '')]));
  const out: QboTbRow[] = [];
  const walk = (rows: any[]) => {
    for (const r of rows ?? []) {
      if (r?.Rows?.Row) walk(r.Rows.Row);
      const cols = r?.ColData;
      if (!Array.isArray(cols) || !cols[0]?.id) continue;
      out.push({ id: String(cols[0].id), name: String(cols[0].value ?? ''), type: types.get(String(cols[0].id)) ?? null, debitCents: cents(cols[1]?.value), creditCents: cents(cols[2]?.value) });
    }
  };
  walk(report?.Rows?.Row ?? []);
  return out;
}

/** Bills not fully paid in QuickBooks. */
export async function openBills(companyId: string) {
  const r = await q(companyId, "select Id, DocNumber, TxnDate, DueDate, Balance, VendorRef from Bill where Balance > '0' maxresults 1000", 'bills');
  return ((r?.QueryResponse?.Bill ?? []) as any[]).map((b) => ({
    qboId: String(b.Id), vendor: String(b.VendorRef?.name ?? 'Vendor'), number: String(b.DocNumber ?? ''), date: String(b.TxnDate ?? ''),
    dueDate: String(b.DueDate ?? b.TxnDate ?? ''), balanceCents: cents(b.Balance),
  }));
}

// ---------------------------------------------------------------- connect / disconnect

/**
 * Finish the OAuth flow. Same QuickBooks company as before → resume. A different one is refused unless the office
 * chose "start fresh" (the caller then clears the old QuickBooks ids).
 */
export async function connect(companyId: string, code: string, realmId: string, startFresh: boolean): Promise<'connected' | 'resumed' | 'switched' | 'other_company'> {
  const k = requireKey();
  const prev = await readMeta(companyId);
  const other = !!prev?.realmHash && prev.realmHash !== realmHash(k, realmId);
  if (other && !startFresh) return 'other_company';
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri() });
  const keep = other || !prev ? {} : { incomeAccountId: prev.incomeAccountId, itemId: prev.itemId, cachedItemId: prev.cachedItemId };
  const secret: Secret = { realmId, accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000 };
  await write(companyId, seal(companyId, { v: 2, status: 'connected', connectedAt: Date.now(), lastRefreshAt: Date.now(), refreshExpiresAt: t.refreshExpiresAt, companyName: prev && !other ? prev.companyName : '', ...keep }, secret));
  try {
    const ci = await request(companyId, 'GET', `companyinfo/${encodeURIComponent(realmId)}`, undefined, 'companyinfo');
    const name = String(ci?.CompanyInfo?.CompanyName ?? '');
    if (name) await sql.begin(async (tx) => { const m = await readMeta(companyId, tx, true); if (m) await write(companyId, { ...m, companyName: name }, tx); });
  } catch (e) {
    console.error('QuickBooks company name lookup failed', (e as Error).message);
  }
  return other ? 'switched' : prev ? 'resumed' : 'connected';
}

/** Revoke at Intuit and forget the tokens. The realm hash stays, so a later connect to another company asks first. */
export async function disconnect(companyId: string) {
  const m = await readMeta(companyId).catch(() => null);
  if (!m) return;
  if (m.cipher) {
    try {
      const s = open(companyId, m);
      await fetch(revokeUrl(), { method: 'POST', headers: { Authorization: basic(), 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ token: s.refreshToken }) });
    } catch {}
  }
  const { cipher, keyId, ...rest } = m;
  await write(companyId, { ...rest, status: 'disconnected', lastError: undefined });
}

/**
 * Keep-alive (daily cron): refresh a connection not refreshed in 30 days, so a quiet season doesn't let the
 * 100-day refresh token lapse. Returns warn = true once when the refresh token ends within 30 days (5-year cap).
 */
export async function keepAlive(companyId: string) {
  const m = await readMeta(companyId);
  if (!m || m.status !== 'connected') return { refreshed: false, warn: false };
  let refreshed = false;
  if (!m.lastRefreshAt || Date.now() - m.lastRefreshAt > 30 * DAY) {
    await fresh(companyId, undefined, true);
    refreshed = true;
  }
  const after = (await readMeta(companyId))!;
  let warn = false;
  if (after.status === 'connected' && after.refreshExpiresAt && after.refreshExpiresAt - Date.now() < 30 * DAY && !after.expiryWarnedAt) {
    await sql.begin(async (tx) => { const x = await readMeta(companyId, tx, true); if (x) await write(companyId, { ...x, expiryWarnedAt: Date.now() }, tx); });
    warn = true;
  }
  return { refreshed, warn, refreshExpiresAt: after.refreshExpiresAt };
}

// ---------------------------------------------------------------- mapping (income account and product/service)

export async function mappingOptions(companyId: string) {
  const [a, i] = await Promise.all([
    q(companyId, `select Id, Name from Account where AccountType = 'Income' and Active = true maxresults 200`),
    q(companyId, `select Id, Name, Type from Item where Type = 'Service' and Active = true maxresults 500`),
  ]);
  const m = await readMeta(companyId);
  return {
    accounts: ((a?.QueryResponse?.Account ?? []) as any[]).map((x) => ({ id: String(x.Id), name: String(x.Name ?? x.Id) })),
    items: ((i?.QueryResponse?.Item ?? []) as any[]).map((x) => ({ id: String(x.Id), name: String(x.Name ?? x.Id) })),
    incomeAccountId: m?.incomeAccountId ?? null,
    itemId: m?.itemId ?? null,
  };
}

export async function setMapping(companyId: string, p: { incomeAccountId?: string | null; itemId?: string | null }) {
  await sql.begin(async (tx) => {
    const m = await readMeta(companyId, tx, true);
    if (!m) throw new QboDisconnected('Connect QuickBooks in Settings first.');
    const next: Meta = { ...m, cachedItemId: undefined };
    if (p.incomeAccountId !== undefined) next.incomeAccountId = p.incomeAccountId || undefined;
    if (p.itemId !== undefined) next.itemId = p.itemId || undefined;
    await write(companyId, next, tx);
  });
}

/** The product/service invoice lines go against: the office's choice, else "Freight" (created on the chosen or first income account). */
async function ensureItem(companyId: string) {
  const m = (await readMeta(companyId))!;
  if (m.itemId) return m.itemId;
  if (m.cachedItemId) return m.cachedItemId;
  const name = m.incomeAccountId ? 'HaulBook Freight' : 'Freight';
  const found = await q(companyId, `select Id from Item where Name = '${name}'`);
  let itemId: string | undefined = found?.QueryResponse?.Item?.[0]?.Id;
  if (!itemId) {
    let accountId = m.incomeAccountId;
    if (!accountId) {
      const acct = await q(companyId, `select Id from Account where AccountType = 'Income' maxresults 1`);
      accountId = acct?.QueryResponse?.Account?.[0]?.Id;
    }
    if (!accountId) throw new QboFault('No income account found in QuickBooks. Add one, or pick one in Settings.', 400, '', '');
    const created = await request(companyId, 'POST', 'item', { Name: name, Type: 'Service', IncomeAccountRef: { value: accountId } });
    itemId = String(created.Item.Id);
  }
  await sql.begin(async (tx) => { const x = await readMeta(companyId, tx, true); if (x) await write(companyId, { ...x, cachedItemId: itemId }, tx); });
  return itemId!;
}

// ---------------------------------------------------------------- customers and invoices

/** Find the broker as a QuickBooks customer, or create it. */
export async function ensureCustomer(companyId: string, broker: { name: string; email: string; qboCustomerId?: string }) {
  if (broker.qboCustomerId) return broker.qboCustomerId;
  const found = await q(companyId, `select Id from Customer where DisplayName = '${esc(broker.name)}'`);
  const existing = found?.QueryResponse?.Customer?.[0]?.Id;
  if (existing) return String(existing);
  const created = await request(companyId, 'POST', 'customer', {
    DisplayName: broker.name,
    CompanyName: broker.name,
    ...(broker.email ? { PrimaryEmailAddr: { Address: broker.email } } : {}),
  });
  return String(created.Customer.Id);
}

/** The private-note marker that says HaulBook created this QuickBooks invoice. */
export const marker = (invoiceId: string) => `HaulBook ${invoiceId}`;
const ours = (x: any, invoiceId: string) => String(x?.PrivateNote ?? '').includes(marker(invoiceId));

/**
 * Create the invoice in QuickBooks, or update it if HaulBook made it before. Safe to retry: our saved QuickBooks id
 * first, then an invoice with the same number. A found invoice is only updated when it carries our marker; a number
 * used by any other invoice throws NumberClash and nothing in QuickBooks changes.
 */
export async function upsertInvoice(
  companyId: string,
  inv: { id: string; docNumber: string; lines: Line[]; date: string; qboId?: string | null },
  customerId: string,
  billEmail?: string,
) {
  const itemId = await ensureItem(companyId);
  const docNumber = inv.docNumber.slice(0, 21);
  const body = {
    DocNumber: docNumber,
    TxnDate: inv.date.slice(0, 10),
    CustomerRef: { value: customerId },
    ...(billEmail ? { BillEmail: { Address: billEmail } } : {}),
    Line: inv.lines.map((l) => ({
      Amount: l.amount,
      DetailType: 'SalesItemLineDetail',
      Description: [l.label, l.detail].filter(Boolean).join(' - '),
      SalesItemLineDetail: { ItemRef: { value: itemId }, Qty: 1, UnitPrice: l.amount },
    })),
  };
  let existing: { Id: string; SyncToken: string } | undefined;
  if (inv.qboId) {
    const got = await request(companyId, 'GET', `invoice/${encodeURIComponent(inv.qboId)}`, undefined, 'invoice')
      .then((r) => r.Invoice)
      .catch((e) => { if (e instanceof QboFault && e.status < 500 && e.status !== 429) return undefined; throw e; });
    if (got && ours(got, inv.id)) existing = got;
  }
  if (!existing) {
    const found = await q(companyId, `select Id, SyncToken, PrivateNote from Invoice where DocNumber = '${esc(docNumber)}'`);
    const list = (found?.QueryResponse?.Invoice ?? []) as any[];
    existing = list.find((x) => ours(x, inv.id));
    if (!existing && list.length) throw new NumberClash(docNumber);
  }
  if (existing) {
    const r = await request(companyId, 'POST', 'invoice', { ...body, Id: existing.Id, SyncToken: existing.SyncToken, sparse: true });
    return { id: String(r.Invoice.Id), created: false };
  }
  const created = await request(companyId, 'POST', 'invoice', { ...body, PrivateNote: marker(inv.id) });
  return { id: String(created.Invoice.Id), created: true };
}

/** Attach the invoice packet PDF to the QuickBooks invoice. Returns the Attachable id. */
export async function attachPdf(companyId: string, qboInvoiceId: string, filename: string, pdf: Uint8Array) {
  const form = new FormData();
  const meta = { AttachableRef: [{ EntityRef: { type: 'Invoice', value: qboInvoiceId }, IncludeOnSend: true }], FileName: filename, ContentType: 'application/pdf' };
  form.append('file_metadata_01', new Blob([JSON.stringify(meta)], { type: 'application/json' }), 'metadata.json');
  form.append('file_content_01', new Blob([pdf], { type: 'application/pdf' }), filename);
  const j = await request(companyId, 'POST', 'upload', form, 'upload');
  const a = j?.AttachableResponse?.[0];
  if (a?.Fault) throw new QboFault(plainFault(400, String(a.Fault.Error?.[0]?.code ?? ''), String(a.Fault.Error?.[0]?.Message ?? 'Attaching the packet failed'), ''), 400, '', '');
  return String(a?.Attachable?.Id ?? '');
}

export type QboState = { id: string; state: 'open' | 'partial' | 'paid' | 'voided' | 'deleted'; total: number; balance: number };

/** Where each invoice stands in QuickBooks. Ids QuickBooks no longer returns were deleted there. */
export async function invoiceStates(companyId: string, qboIds: string[]): Promise<QboState[]> {
  const out: QboState[] = [];
  for (let i = 0; i < qboIds.length; i += 200) {
    const chunk = qboIds.slice(i, i + 200);
    const r = await q(companyId, `select Id, Balance, TotalAmt, PrivateNote from Invoice where Id in (${chunk.map((x) => `'${esc(x)}'`).join(',')}) maxresults 1000`, 'reconcile');
    const got = new Map<string, any>(((r?.QueryResponse?.Invoice ?? []) as any[]).map((x) => [String(x.Id), x]));
    for (const qid of chunk) {
      const x = got.get(qid);
      if (!x) { out.push({ id: qid, state: 'deleted', total: 0, balance: 0 }); continue; }
      const total = Number(x.TotalAmt), balance = Number(x.Balance);
      // A voided invoice keeps its number but its total drops to 0.
      const state = total === 0 ? 'voided' : balance === 0 ? 'paid' : balance < total ? 'partial' : 'open';
      out.push({ id: qid, state, total, balance });
    }
  }
  return out;
}

// ---------------------------------------------------------------- webhooks

/** Intuit signs each webhook with the app's verifier token: base64 HMAC-SHA256 of the raw body. */
export function verifyWebhook(rawBody: string, signature: string | undefined) {
  if (!env.qbo.webhookVerifier || !signature) return false;
  const want = createHmac('sha256', env.qbo.webhookVerifier).update(rawBody).digest('base64');
  return want.length === signature.length && timingSafeEqual(Buffer.from(want), Buffer.from(signature));
}

/** Realm ids and changed entities from either webhook format (classic eventNotifications, or CloudEvents). */
export function webhookEvents(body: any): { realmId: string; entity: string; id: string; operation: string }[] {
  if (Array.isArray(body)) {
    return body.map((e: any) => {
      const [, entity = '', operation = ''] = String(e.type ?? '').split('.');
      return { realmId: String(e.intuitaccountid ?? ''), entity: entity.toLowerCase(), id: String(e.intuitentityid ?? ''), operation: operation.toLowerCase() };
    });
  }
  return (body?.eventNotifications ?? []).flatMap((n: any) =>
    (n.dataChangeEvent?.entities ?? []).map((x: any) => ({ realmId: String(n.realmId ?? ''), entity: String(x.name ?? '').toLowerCase(), id: String(x.id ?? ''), operation: String(x.operation ?? '').toLowerCase() })),
  );
}

/** Connected companies for a realm, found by the keyed realm hash. */
export async function companiesForRealm(realmId: string) {
  const k = keys().current;
  if (!k || !realmId) return [];
  const r = await sql`select "companyId" from integrations where provider = 'quickbooks' and ${DATA} ->> 'realmHash' = ${realmHash(k, realmId)} and ${DATA} ->> 'status' = 'connected'`;
  return r.map((x: any) => x.companyId as string);
}

// ---------------------------------------------------------------- call budget and support log

/** CorePlus (read) calls per day: the Builder tier allows 500,000 a month across all companies. */
export async function callReport(companyId?: string, days = 30) {
  const r = companyId
    ? await sql`select "companyId", day::text as day, reads, writes from qbo_calls where "companyId" = ${companyId} and day > current_date - ${days}::int order by day desc`
    : await sql`select "companyId", day::text as day, reads, writes from qbo_calls where day > current_date - ${days}::int order by day desc, reads desc`;
  return r.map((x: any) => ({ companyId: x.companyId, day: x.day, reads: Number(x.reads), writes: Number(x.writes) }));
}

export async function recentErrors(companyId: string, limit = 20) {
  const r = await sql`select at, status, code, "intuitTid", message, what from qbo_errors where "companyId" = ${companyId} order by at desc limit ${limit}`;
  return r.map((x: any) => ({ at: new Date(x.at).toISOString(), status: x.status, code: x.code, intuitTid: x.intuitTid, message: x.message, what: x.what }));
}
