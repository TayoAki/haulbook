import { createHmac, timingSafeEqual } from 'node:crypto';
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
const apiBase = () => env.qbo.apiBase || (env.qbo.environment === 'production' ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com');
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

/**
 * Create the invoice in QuickBooks, or update it if it is already there. Safe to retry: we look for our saved
 * QuickBooks id first, then for an invoice with the same number, and only create when neither exists.
 */
export async function upsertInvoice(
  companyId: string,
  inv: { number: string; lines: Line[]; date: string; qboId?: string | null },
  customerId: string,
  billEmail?: string,
) {
  const itemId = await ensureItem(companyId);
  const docNumber = inv.number.slice(0, 21);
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
    existing = await api(companyId, 'GET', `invoice/${encodeURIComponent(inv.qboId)}`).then((r) => r.Invoice).catch(() => undefined);
  }
  if (!existing) {
    const found = await q(companyId, `select Id, SyncToken from Invoice where DocNumber = '${esc(docNumber)}'`);
    existing = found?.QueryResponse?.Invoice?.[0];
  }
  if (existing) {
    const r = await api(companyId, 'POST', 'invoice', { ...body, Id: existing.Id, SyncToken: existing.SyncToken, sparse: true });
    return { id: r.Invoice.Id as string, created: false };
  }
  const created = await api(companyId, 'POST', 'invoice', body);
  return { id: created.Invoice.Id as string, created: true };
}

/** Attach the invoice packet PDF to the QuickBooks invoice. Returns the Attachable id. */
export async function attachPdf(companyId: string, qboInvoiceId: string, filename: string, pdf: Uint8Array) {
  const t = await fresh(companyId);
  const form = new FormData();
  const meta = { AttachableRef: [{ EntityRef: { type: 'Invoice', value: qboInvoiceId }, IncludeOnSend: true }], FileName: filename, ContentType: 'application/pdf' };
  form.append('file_metadata_01', new Blob([JSON.stringify(meta)], { type: 'application/json' }), 'metadata.json');
  form.append('file_content_01', new Blob([pdf], { type: 'application/pdf' }), filename);
  const res = await fetch(`${apiBase()}/v3/company/${t.realmId}/upload?minorversion=${MINOR}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${t.accessToken}`, accept: 'application/json' },
    body: form,
  });
  if (!res.ok) throw new Error(`QuickBooks attach ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j: any = await res.json();
  const a = j?.AttachableResponse?.[0];
  if (a?.Fault) throw new Error(`QuickBooks attach: ${a.Fault.Error?.[0]?.Message ?? 'failed'}`);
  return String(a?.Attachable?.Id ?? '');
}

export type QboState = { id: string; state: 'open' | 'partial' | 'paid' | 'voided' | 'deleted'; total: number; balance: number };

/** Where each invoice stands in QuickBooks. Ids QuickBooks no longer returns were deleted there. */
export async function invoiceStates(companyId: string, qboIds: string[]): Promise<QboState[]> {
  const out: QboState[] = [];
  for (let i = 0; i < qboIds.length; i += 200) {
    const chunk = qboIds.slice(i, i + 200);
    const r = await q(companyId, `select Id, Balance, TotalAmt, PrivateNote from Invoice where Id in (${chunk.map((x) => `'${esc(x)}'`).join(',')}) maxresults 1000`);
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

export async function companiesForRealm(realmId: string) {
  const r = await sql`select "companyId" from integrations where provider = 'quickbooks'
    and (case when jsonb_typeof(data) = 'string' then (data #>> '{}')::jsonb else data end) ->> 'realmId' = ${realmId}`;
  return r.map((x: any) => x.companyId as string);
}

/** Balance 0 in QuickBooks means paid. Returns the ids that are now paid. */
export async function paidInvoiceIds(companyId: string, qboIds: string[]) {
  if (!qboIds.length) return [];
  const list = qboIds.map((i) => `'${esc(i)}'`).join(',');
  const r = await q(companyId, `select Id, Balance from Invoice where Id in (${list})`);
  return ((r?.QueryResponse?.Invoice ?? []) as { Id: string; Balance: number }[]).filter((i) => Number(i.Balance) === 0).map((i) => i.Id);
}
