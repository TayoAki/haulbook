// Live fuel card feeds (plan 16 ticket 08). One adapter for now: the AtoB Partner API.
//   connectFeed(companyId, 'atob', accountId)   the owner links their AtoB account (checked against AtoB)
//   acceptWebhook(raw, headers)                  settled purchases pushed by AtoB (Standard Webhooks signature)
//   syncFeed(companyId)                          daily catch-up pull by time window (cron job "fuel-cards")
// Every purchase lands through fuel-cards.ts landLines() -> plan 12 importFuel(), so the feed and a statement CSV of
// the same card dedupe against each other (same provider + AtoB transaction id). Read-only: no card controls, no money.
// The AtoB response shapes below (customers, transactions, line_items, transaction.settled) are what the fake in
// test/fuel-cards.test.ts serves; confirm them against AtoB's partner reference when credentials arrive.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql } from './db';
import { env, has } from './env';
import type { FuelInput } from './fuel';
import { CardError, landLines, type CardProvider } from './fuel-cards';
import { productOf } from './fuel';
import { send } from './mail';
import { allows } from './plans';

const DAY = 864e5;
/** A feed that has failed this long tells the office (once) and the office goes back to file import. */
export const FAILING_AFTER_MS = 2 * DAY;
const FIRST_PULL_DAYS = 14;
/** Each pull goes back this far before the last good one: AtoB settles purchases a day or more after the fill. */
const OVERLAP_DAYS = 3;

export type FeedProvider = Extract<CardProvider, 'atob'>;
export const FEED_PROVIDERS: FeedProvider[] = ['atob'];

interface FeedAdapter {
  configured(): boolean;
  account(accountId: string): Promise<{ id: string; name: string }>;
  transactions(accountId: string, from: Date, to: Date): Promise<FuelInput[]>;
  verify(raw: string, h: (name: string) => string | undefined, now?: number): boolean;
  /** A webhook body -> the account it is for and its purchase lines (null = not a purchase event). */
  fromWebhook(body: any): { eventId?: string; accountId: string; lines: FuelInput[] } | null;
}

// ---------------------------------------------------------------- AtoB

/** One AtoB transaction -> purchase lines (one per fuel line item). Only settled purchases count. */
export function atobLines(t: any): FuelInput[] {
  if (!t || t.status !== 'settled') return [];
  const items: any[] = Array.isArray(t.line_items) && t.line_items.length ? t.line_items : [{ product: t.product, gallons: t.gallons, price_per_gallon: t.price_per_gallon, amount: t.net_amount ?? t.gross_amount }];
  return items.map((it, i) => ({
    purchasedAt: String(t.authorized_at ?? t.transaction_at ?? t.settled_at ?? ''),
    jurisdiction: t.merchant?.state ? String(t.merchant.state).toUpperCase() : null,
    city: t.merchant?.city ?? null,
    seller: t.merchant?.name ?? null,
    gallons: it.gallons != null ? Number(it.gallons) : null,
    pricePerGallon: it.price_per_gallon != null ? Number(it.price_per_gallon) : null,
    totalAmount: it.amount != null ? Number(it.amount) : null,
    fuelType: productOf(String(it.product ?? '')) || 'other',
    cardRef: t.card?.last_four ? String(t.card.last_four).replace(/\D/g, '').slice(-4) : null,
    truckUnit: t.vehicle?.name ?? null,
    externalId: items.length > 1 ? `${t.id}:${i + 1}` : String(t.id),
  }));
}

async function atobGet(path: string) {
  let res: Response;
  try {
    res = await fetch(`${env.atob.apiBase}${path}`, { headers: { authorization: `Bearer ${env.atob.apiKey}`, accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new CardError(502, `AtoB did not answer: ${(e as Error).message}`);
  }
  if (res.status === 401 || res.status === 403) throw new CardError(502, 'AtoB refused HaulBook\'s partner key.');
  if (res.status === 404) throw new CardError(422, 'AtoB has no account with that ID, or it has not shared it with HaulBook.');
  if (!res.ok) throw new CardError(502, `AtoB answered ${res.status}.`);
  return res.json() as Promise<any>;
}

/**
 * Standard Webhooks: HMAC-SHA256 over "<webhook-id>.<webhook-timestamp>.<raw body>" with the base64 secret after
 * "whsec_"; the signature header holds "v1,<base64>" entries. Older than 5 minutes is refused (replays).
 */
export function verifyStandardWebhook(secret: string, raw: string, h: (name: string) => string | undefined, now = Date.now()) {
  const wid = h('webhook-id'), ts = h('webhook-timestamp'), sig = h('webhook-signature');
  if (!secret || !wid || !ts || !sig) return false;
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > 300) return false;
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
  const expected = createHmac('sha256', key).update(`${wid}.${ts}.${raw}`).digest();
  return sig.split(' ').some((part) => {
    const [ver, s] = part.split(',');
    if (ver !== 'v1' || !s) return false;
    const got = Buffer.from(s, 'base64');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

const atob: FeedAdapter = {
  configured: has.atob,
  async account(accountId) {
    const c = await atobGet(`/v1/customers/${encodeURIComponent(accountId)}`);
    return { id: String(c.id ?? accountId), name: String(c.name ?? '') };
  },
  async transactions(accountId, from, to) {
    const out: FuelInput[] = [];
    let cursor = '';
    for (let page = 0; page < 200; page++) {
      const q = new URLSearchParams({ customer_id: accountId, start_time: from.toISOString(), end_time: to.toISOString(), status: 'settled', limit: '100', ...(cursor ? { cursor } : {}) });
      const r = await atobGet(`/v1/transactions?${q}`);
      for (const t of r.data ?? []) out.push(...atobLines(t));
      cursor = r.next_cursor ?? '';
      if (!cursor) break;
    }
    return out;
  },
  verify: (raw, h, now) => verifyStandardWebhook(env.atob.webhookSecret, raw, h, now),
  fromWebhook(body) {
    if (body?.type !== 'transaction.settled' || !body.data) return null;
    const accountId = String(body.data.customer_id ?? '');
    return accountId ? { accountId, lines: atobLines(body.data) } : null;
  },
};

const ADAPTERS: Record<FeedProvider, FeedAdapter> = { atob };
const isFeed = (p: unknown): p is FeedProvider => typeof p === 'string' && (FEED_PROVIDERS as string[]).includes(p);
export const feedStatus = () => Object.fromEntries(FEED_PROVIDERS.map((p) => [p, ADAPTERS[p].configured()]));

// ---------------------------------------------------------------- connect

function feedOut(r: any) {
  if (!r) return null;
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return {
    provider: r.provider as FeedProvider, accountId: r.accountId as string, accountName: r.accountName ?? null, status: r.status as 'connected' | 'failing',
    connectedAt: iso(r.connectedAt), lastOkAt: iso(r.lastOkAt), lastError: r.lastError ?? null, failingSince: iso(r.failingSince),
  };
}

export async function feeds(companyId: string) {
  const list = await sql`select * from fuel_card_feeds where "companyId" = ${companyId}`;
  return FEED_PROVIDERS.map((p) => ({ provider: p, configured: ADAPTERS[p].configured(), connection: feedOut(list.find((r: any) => r.provider === p)) }));
}

export async function connectFeed(companyId: string, provider: unknown, b: { accountId?: unknown }) {
  if (!isFeed(provider)) throw new CardError(404, 'No live feed for that card company. Use statement import.');
  const a = ADAPTERS[provider];
  if (!a.configured()) throw new CardError(501, 'The AtoB connection isn\'t set up on this server yet. Use statement import.');
  const accountId = String(b.accountId ?? '').trim();
  if (!/^[A-Za-z0-9_-]{3,80}$/.test(accountId)) throw new CardError(422, 'Enter your AtoB account ID.');
  const acct = await a.account(accountId);
  const [other] = await sql`select "companyId" from fuel_card_feeds where provider = ${provider} and "accountId" = ${acct.id} and "companyId" <> ${companyId}`;
  if (other) throw new CardError(409, 'That AtoB account is already connected to another HaulBook company.');
  await sql`insert into fuel_card_feeds ("companyId", provider, "accountId", "accountName", status, "syncedUntil", "lastOkAt")
    values (${companyId}, ${provider}, ${acct.id}, ${acct.name || null}, 'connected', null, now())
    on conflict ("companyId", provider) do update set "accountId" = excluded."accountId", "accountName" = excluded."accountName", status = 'connected',
      "connectedAt" = now(), "syncedUntil" = null, "lastOkAt" = now(), "lastError" = null, "failingSince" = null, "alertedAt" = null`;
  const first = await syncFeed(companyId, provider);
  return { ...(await feeds(companyId)).find((f) => f.provider === provider)!, firstPull: first };
}

export async function disconnectFeed(companyId: string, provider: unknown) {
  if (!isFeed(provider)) throw new CardError(404, 'No live feed for that card company.');
  await sql`delete from fuel_card_feeds where "companyId" = ${companyId} and provider = ${provider}`;
  return feeds(companyId);
}

// ---------------------------------------------------------------- webhook

/** POST /v1/integrations/fuel-cards/atob/webhook. Bad signatures are refused; a delivery seen before changes nothing. */
export async function acceptWebhook(provider: string, raw: string, h: (name: string) => string | undefined) {
  if (!isFeed(provider)) return { status: 404 as const, body: { error: 'Unknown feed' } };
  const a = ADAPTERS[provider];
  if (!a.configured()) return { status: 501 as const, body: { error: 'Not set up' } };
  if (!a.verify(raw, h)) return { status: 401 as const, body: { error: 'Bad signature' } };
  let body: any;
  try { body = JSON.parse(raw); } catch { return { status: 400 as const, body: { error: 'Not JSON' } }; }
  const ev = a.fromWebhook(body);
  if (!ev) return { status: 200 as const, body: { ok: true, ignored: true } };
  const [feed] = await sql`select "companyId" from fuel_card_feeds where provider = ${provider} and "accountId" = ${ev.accountId}`;
  if (!feed) return { status: 200 as const, body: { ok: true, ignored: 'no company' } };
  const eventId = h('webhook-id')!;
  const [fresh] = await sql`insert into fuel_feed_events (provider, id) values (${provider}, ${eventId}) on conflict do nothing returning id`;
  if (!fresh) return { status: 200 as const, body: { ok: true, duplicate: true } };
  if (env.billingEnforce && !(await allows(feed.companyId, 'fuel_cards'))) return { status: 200 as const, body: { ok: true, ignored: 'not on plan' } };
  try {
    const r = await landLines(feed.companyId, ev.lines, { provider, source: 'card_feed' });
    return { status: 200 as const, body: { ok: true, added: r.added, merged: r.merged, duplicates: r.duplicates } };
  } catch (e) {
    // Let AtoB retry: forget the delivery.
    await sql`delete from fuel_feed_events where provider = ${provider} and id = ${eventId}`;
    throw e;
  }
}

// ---------------------------------------------------------------- daily catch-up

/** Pull settled purchases since the last good pull (3 days of overlap; duplicates are skipped). */
export async function syncFeed(companyId: string, provider: FeedProvider = 'atob', now = Date.now()) {
  const [f] = await sql`select * from fuel_card_feeds where "companyId" = ${companyId} and provider = ${provider}`;
  if (!f) return 'not connected';
  const a = ADAPTERS[provider];
  if (!a.configured()) return 'not set up';
  const to = new Date(now);
  const from = f.syncedUntil ? new Date(new Date(f.syncedUntil).getTime() - OVERLAP_DAYS * DAY) : new Date(now - FIRST_PULL_DAYS * DAY);
  try {
    const lines = await a.transactions(f.accountId, from, to);
    const r = await landLines(companyId, lines, { provider, source: 'card_feed' });
    await sql`update fuel_card_feeds set "syncedUntil" = ${to.toISOString()}, "lastOkAt" = ${to.toISOString()}, "lastError" = null, "failingSince" = null,
      "alertedAt" = null, status = 'connected' where "companyId" = ${companyId} and provider = ${provider}`;
    return { added: r.added, merged: r.merged, duplicates: r.duplicates, problems: r.problems.length };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 300);
    const since = f.failingSince ? new Date(f.failingSince).getTime() : now;
    const failing = now - since >= FAILING_AFTER_MS;
    await sql`update fuel_card_feeds set "lastError" = ${msg}, "failingSince" = ${new Date(since).toISOString()}, status = ${failing ? 'failing' : f.status}
      where "companyId" = ${companyId} and provider = ${provider}`;
    if (failing && !f.alertedAt) {
      await sql`update fuel_card_feeds set "alertedAt" = now() where "companyId" = ${companyId} and provider = ${provider}`;
      await alertOffice(companyId, provider, since).catch((err) => console.error('fuel feed alert email failed', err));
    }
    return { error: msg, failing };
  }
}

async function alertOffice(companyId: string, provider: FeedProvider, since: number) {
  if (!has.email()) return;
  const to = (await sql`select email from users where "companyId" = ${companyId} and role = 'office' and active and email is not null`).map((u: any) => u.email as string);
  if (!to.length) return;
  const day = new Date(since).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  await send({
    to, kind: 'notice', companyId, idempotencyKey: `fuelfeed:${companyId}:${provider}:${since}`,
    subject: 'AtoB fuel purchases stopped coming in',
    html: `<p>HaulBook has not been able to get fuel purchases from AtoB since ${day}.</p><p>Until it works again, download the transactions from AtoB and upload them in HaulBook under Settings → Fuel cards → Import statement, so driver settlements and IFTA are not short.</p>`,
  });
}

/** Cron "fuel-cards": every connected feed of one company. */
export async function feedsJob(companyId: string) {
  const list = await sql`select provider from fuel_card_feeds where "companyId" = ${companyId}`;
  if (!list.length) return 'no feeds';
  const out: Record<string, unknown> = {};
  for (const { provider } of list) out[provider] = isFeed(provider) ? await syncFeed(companyId, provider) : 'unknown';
  return out;
}
