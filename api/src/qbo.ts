import { createHmac } from 'node:crypto';
import { json, sql } from './db';
import { env, has } from './env';
import type { Line } from './billing';

/**
 * QuickBooks Online Accounting API.
 * OAuth 2.0 (scope com.intuit.quickbooks.accounting). Access tokens last ~1 hour; refresh tokens rotate,
 * so every refresh response is saved.
 */
const AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const apiBase = () => (env.qbo.environment === 'production' ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com');
const MINOR = '75';
export const redirectUri = () => `${env.publicUrl}/v1/integrations/quickbooks/callback`;

interface Tokens { realmId: string; accessToken: string; refreshToken: string; expiresAt: number; itemId?: string }

const basic = () => `Basic ${Buffer.from(`${env.qbo.clientId}:${env.qbo.clientSecret}`).toString('base64')}`;
const signState = (companyId: string) => `${companyId}.${createHmac('sha256', env.jwtSecret).update(`qbo:${companyId}`).digest('base64url').slice(0, 24)}`;

export function verifyState(state: string) {
  const companyId = state.split('.')[0];
  return signState(companyId) === state ? companyId : null;
}

export function authorizeUrl(companyId: string) {
  if (!has.qbo()) throw new Error('QuickBooks is not configured (set QBO_CLIENT_ID, QBO_CLIENT_SECRET and PUBLIC_URL).');
  const q = new URLSearchParams({
    client_id: env.qbo.clientId,
    response_type: 'code',
    scope: 'com.intuit.quickbooks.accounting',
    redirect_uri: redirectUri(),
    state: signState(companyId),
  });
  return `${AUTH_URL}?${q}`;
}

async function tokenRequest(body: Record<string, string>) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: basic(), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(body),
  });
  if (!res.ok) throw new Error(`QuickBooks token error ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
}

async function save(companyId: string, t: Tokens) {
  await sql`insert into integrations ("companyId", provider, data) values (${companyId}, 'quickbooks', ${json(t)}::jsonb)
            on conflict ("companyId", provider) do update set data = excluded.data`;
}

export async function load(companyId: string): Promise<Tokens | null> {
  const [r] = await sql`select data from integrations where "companyId" = ${companyId} and provider = 'quickbooks'`;
  if (!r) return null;
  return typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
}

export async function exchangeCode(companyId: string, code: string, realmId: string) {
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri() });
  await save(companyId, { realmId, accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000 });
}

export async function disconnect(companyId: string) {
  const t = await load(companyId);
  if (t) {
    await fetch(REVOKE_URL, { method: 'POST', headers: { Authorization: basic(), 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ token: t.refreshToken }) }).catch(() => {});
  }
  await sql`delete from integrations where "companyId" = ${companyId} and provider = 'quickbooks'`;
}

async function fresh(companyId: string): Promise<Tokens> {
  const t = await load(companyId);
  if (!t) throw new Error('QuickBooks is not connected.');
  if (t.expiresAt - Date.now() > 120_000) return t;
  const r = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refreshToken });
  const next = { ...t, accessToken: r.access_token, refreshToken: r.refresh_token, expiresAt: Date.now() + r.expires_in * 1000 };
  await save(companyId, next);
  return next;
}

async function api<T = any>(companyId: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const t = await fresh(companyId);
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${apiBase()}/v3/company/${t.realmId}/${path}${sep}minorversion=${MINOR}`, {
    method,
    headers: { Authorization: `Bearer ${t.accessToken}`, accept: 'application/json', 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`QuickBooks ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T;
}

const q = (companyId: string, query: string) => api(companyId, 'GET', `query?query=${encodeURIComponent(query)}`);
const esc = (s: string) => s.replace(/'/g, "\\'");

/** Find the broker as a QuickBooks customer, or create it. */
export async function ensureCustomer(companyId: string, broker: { name: string; email: string; qboCustomerId?: string }) {
  if (broker.qboCustomerId) return broker.qboCustomerId;
  const found = await q(companyId, `select Id from Customer where DisplayName = '${esc(broker.name)}'`);
  const existing = found?.QueryResponse?.Customer?.[0]?.Id;
  if (existing) return existing as string;
  const created = await api(companyId, 'POST', 'customer', {
    DisplayName: broker.name,
    CompanyName: broker.name,
    ...(broker.email ? { PrimaryEmailAddr: { Address: broker.email } } : {}),
  });
  return created.Customer.Id as string;
}

/** A service item named "Freight" to put invoice lines against. Created on first use. */
async function ensureItem(companyId: string) {
  const t = await fresh(companyId);
  if (t.itemId) return t.itemId;
  const found = await q(companyId, `select Id from Item where Name = 'Freight'`);
  let itemId: string | undefined = found?.QueryResponse?.Item?.[0]?.Id;
  if (!itemId) {
    const acct = await q(companyId, `select Id from Account where AccountType = 'Income' maxresults 1`);
    const accountId = acct?.QueryResponse?.Account?.[0]?.Id;
    if (!accountId) throw new Error('No income account found in QuickBooks.');
    const created = await api(companyId, 'POST', 'item', { Name: 'Freight', Type: 'Service', IncomeAccountRef: { value: accountId } });
    itemId = created.Item.Id as string;
  }
  await save(companyId, { ...t, itemId });
  return itemId!;
}

export async function pushInvoice(
  companyId: string,
  inv: { number: string; lines: Line[]; date: string },
  customerId: string,
  billEmail?: string,
) {
  const itemId = await ensureItem(companyId);
  const created = await api(companyId, 'POST', 'invoice', {
    DocNumber: inv.number.slice(0, 21),
    TxnDate: inv.date.slice(0, 10),
    CustomerRef: { value: customerId },
    ...(billEmail ? { BillEmail: { Address: billEmail } } : {}),
    Line: inv.lines.map((l) => ({
      Amount: l.amount,
      DetailType: 'SalesItemLineDetail',
      Description: [l.label, l.detail].filter(Boolean).join(' - '),
      SalesItemLineDetail: { ItemRef: { value: itemId }, Qty: 1, UnitPrice: l.amount },
    })),
  });
  return created.Invoice.Id as string;
}

/** Balance 0 in QuickBooks means paid. Returns the ids that are now paid. */
export async function paidInvoiceIds(companyId: string, qboIds: string[]) {
  if (!qboIds.length) return [];
  const list = qboIds.map((i) => `'${esc(i)}'`).join(',');
  const r = await q(companyId, `select Id, Balance from Invoice where Id in (${list})`);
  return ((r?.QueryResponse?.Invoice ?? []) as { Id: string; Balance: number }[]).filter((i) => Number(i.Balance) === 0).map((i) => i.Id);
}
