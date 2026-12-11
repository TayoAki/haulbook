import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from './env';
import * as plans from './plans';
import type { Catalog, CatalogPlan } from './plans';

/**
 * Stripe adapter for HaulBook's own subscriptions. Stripe holds the money side (Checkout, Billing, Customer
 * Portal, Tax); the plan catalog decides prices. Each catalog version gets its own Stripe Prices, found by
 * lookup key, so changing pricing never edits a Price that customers are paying.
 *   hb_<plan>_<month|year>_c<catalogId>          base price
 *   hb_<plan>_driver_<month|year>_c<catalogId>   each extra driver
 *   hb_<plan>_seat_<month|year>_c<catalogId>     each extra office seat
 *   hb_<plan>_truck_<month|year>_c<catalogId>    each active truck past the included ones (Track: past 3)
 * Track has a base line ($27, 3 trucks included) and a truck line for every active truck past 3 (quantity 0 until then).
 * A plan with monthlyCents 0 and a truck price would have no base line: its subscription is the truck line alone.
 */

const base = () => env.stripe.apiBase || 'https://api.stripe.com';

/** Stripe takes form-encoded bodies with bracketed keys: items[0][price]=… */
function form(obj: Record<string, unknown>, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function call<T = any>(method: 'GET' | 'POST' | 'DELETE', path: string, params: Record<string, unknown> = {}, idempotencyKey?: string): Promise<T> {
  if (!env.stripe.secretKey) throw new plans.PlanError(503, 'Billing is not set up yet (STRIPE_SECRET_KEY).');
  const q = form(params).toString();
  const res = await fetch(`${base()}/v1/${path}${method === 'GET' && q ? `?${q}` : ''}`, {
    method,
    headers: {
      authorization: `Bearer ${env.stripe.secretKey}`,
      'content-type': 'application/x-www-form-urlencoded',
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    },
    body: method === 'GET' ? undefined : q,
    signal: AbortSignal.timeout(20_000),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new plans.PlanError(res.status === 404 ? 404 : 502, `Stripe: ${body?.error?.message ?? res.status}`);
    (err as any).stripeCode = body?.error?.code;
    throw err;
  }
  return body as T;
}

type Part = '' | 'driver' | 'seat' | 'truck';
const lk = (plan: string, part: Part, interval: 'month' | 'year', catalogId: number) =>
  `hb_${plan}${part ? `_${part}` : ''}_${interval}_c${catalogId}`;

function parseLookup(key: string) {
  const m = /^hb_([a-z0-9_]+?)(?:_(driver|seat|truck))?_(month|year)_c(\d+)$/.exec(key ?? '');
  return m ? { plan: m[1], part: (m[2] ?? '') as Part, interval: m[3] as 'month' | 'year', catalogId: Number(m[4]) } : null;
}

/** Create the Stripe Products and Prices a catalog version needs. Safe to run again. */
export async function syncCatalog(catalogId: number) {
  const cat = await plans.catalogById(catalogId);
  if (!cat) throw new plans.PlanError(404, `No catalog version ${catalogId}`);
  const created: string[] = [];
  for (const p of cat.plans.filter((x) => !x.contactSales)) {
    const productId = `hb_${p.key}`;
    try {
      await call('GET', `products/${productId}`);
      await call('POST', `products/${productId}`, { name: `HaulBook ${p.name}`, active: true });
    } catch (e) {
      if ((e as any).stripeCode !== 'resource_missing' && (e as plans.PlanError).status !== 404) throw e;
      await call('POST', 'products', { id: productId, name: `HaulBook ${p.name}`, metadata: { plan: p.key } });
    }
    for (const interval of ['month', 'year'] as const) {
      const months = interval === 'year' ? cat.annualMonthsCharged : 1;
      const wanted: [string, number][] = perTruckOnly(p) ? [] : [[lk(p.key, '', interval, catalogId), (interval === 'year' && p.annualCents) || p.monthlyCents * months]];
      if (p.drivers.extraCents) wanted.push([lk(p.key, 'driver', interval, catalogId), p.drivers.extraCents * months]);
      if (p.officeSeats.extraCents) wanted.push([lk(p.key, 'seat', interval, catalogId), p.officeSeats.extraCents * months]);
      if (p.trucks?.extraCents) wanted.push([lk(p.key, 'truck', interval, catalogId), p.trucks.extraCents * months]);
      const have = await call<{ data: { lookup_key: string }[] }>('GET', 'prices', { lookup_keys: Object.fromEntries(wanted.map(([k], i) => [i, k])), limit: 10 });
      for (const [key, amount] of wanted) {
        if (have.data.some((x) => x.lookup_key === key)) continue;
        await call('POST', 'prices', {
          product: productId, currency: cat.currency, unit_amount: amount, lookup_key: key, tax_behavior: 'exclusive',
          recurring: { interval }, metadata: { plan: p.key, catalogId, part: parseLookup(key)?.part || 'base' },
        }, `price-${key}`);
        created.push(key);
      }
    }
  }
  return { catalogId, created };
}

async function priceIds(keys: string[]) {
  const r = await call<{ data: { id: string; lookup_key: string }[] }>('GET', 'prices', { lookup_keys: Object.fromEntries(keys.map((k, i) => [i, k])), limit: 10 });
  const map = new Map(r.data.map((p) => [p.lookup_key, p.id]));
  const missing = keys.filter((k) => !map.has(k));
  if (missing.length) throw new plans.PlanError(503, `Prices not set up in Stripe yet (${missing.join(', ')}). Run the pricing sync.`);
  return map;
}

/** A plan with no base price, billed per truck only (none today: Track has a $27 base since catalog 2026-12-11.10). */
const perTruckOnly = (p: CatalogPlan) => !p.monthlyCents && !!p.trucks?.extraCents;

/** The subscription lines for a plan at today's usage: base + extra drivers + extra seats + trucks (Track). */
async function lines(planKey: string, catalogId: number, interval: 'month' | 'year', usage: { drivers: number; officeSeats: number; trucks?: number }) {
  const cat = (await plans.catalogById(catalogId)) as Catalog;
  const p = cat.plans.find((x) => x.key === planKey) as CatalogPlan;
  if (!p || p.contactSales) throw new plans.PlanError(422, p ? `${p.name} is set up with our team. Contact sales.` : `Unknown plan "${planKey}"`);
  const extra = (a: CatalogPlan['drivers'], used: number) => (a.included === null || !a.extraCents ? 0 : Math.max(0, used - a.included));
  const want: [string, number][] = perTruckOnly(p) ? [] : [[lk(p.key, '', interval, catalogId), 1]];
  const d = extra(p.drivers, usage.drivers);
  const s = extra(p.officeSeats, usage.officeSeats);
  if (d) want.push([lk(p.key, 'driver', interval, catalogId), d]);
  if (s) want.push([lk(p.key, 'seat', interval, catalogId), s]);
  // Per-truck plans keep their truck line even at 0 trucks (it is the whole subscription); others add it when over.
  const t = p.trucks ? extra(p.trucks, usage.trucks ?? 0) : 0;
  if (t || perTruckOnly(p)) want.push([lk(p.key, 'truck', interval, catalogId), t]);
  // A hard limit the company is already over must be fixed before moving to that plan.
  if (p.drivers.included !== null && !p.drivers.extraCents && usage.drivers > p.drivers.included)
    throw new plans.PlanError(422, `${p.name} allows ${p.drivers.included} drivers and you have ${usage.drivers}. Turn some off first.`);
  if (p.officeSeats.included !== null && !p.officeSeats.extraCents && usage.officeSeats > p.officeSeats.included)
    throw new plans.PlanError(422, `${p.name} allows ${p.officeSeats.included} office seats and you have ${usage.officeSeats}. Turn some off first.`);
  const ids = await priceIds(want.map(([k]) => k));
  return want.map(([k, quantity]) => ({ price: ids.get(k)!, quantity, key: k }));
}

async function customerFor(companyId: string, name: string, email?: string) {
  const ids = await plans.stripeIds(companyId);
  if (ids.customerId) return ids.customerId;
  const c = await call<{ id: string }>('POST', 'customers', { name, email, metadata: { companyId } }, `customer-${companyId}`);
  await plans.setStripeCustomer(companyId, c.id);
  return c.id;
}

/** Start a subscription in Stripe Checkout. Trial days left carry over, so the first charge lands when the trial ends. */
export async function checkout(companyId: string, company: { name: string; email?: string }, planKey: string, interval: 'month' | 'year') {
  const view = await plans.planFor(companyId);
  if (view.subscribed) throw new plans.PlanError(409, 'You already have a subscription. Change plans instead.');
  const catalogId = view.latestCatalogId;
  const items = await lines(planKey, catalogId, interval, view.usage);
  if (!items.some((x) => x.quantity > 0)) throw new plans.PlanError(422, 'Add your trucks first. The Track plan is billed per truck.');
  const customer = await customerFor(companyId, company.name, company.email);
  const ids = await plans.stripeIds(companyId);
  const trialEnd = ids.trialEndsAt ? Math.floor(Date.parse(ids.trialEndsAt) / 1000) : 0;
  const back = `${env.publicUrl || 'http://localhost:8081'}/settings`;
  const s = await call<{ id: string; url: string }>('POST', 'checkout/sessions', {
    mode: 'subscription',
    customer,
    client_reference_id: companyId,
    line_items: Object.fromEntries(items.map((x, i) => [i, { price: x.price, quantity: x.quantity }])),
    subscription_data: { metadata: { companyId, planKey, catalogId }, ...(trialEnd > Date.now() / 1000 + 172800 ? { trial_end: trialEnd } : {}) },
    metadata: { companyId, planKey, catalogId },
    automatic_tax: { enabled: env.stripe.tax },
    customer_update: env.stripe.tax ? { address: 'auto', name: 'auto' } : undefined,
    tax_id_collection: { enabled: true },
    allow_promotion_codes: true,
    success_url: `${back}?plan=success`,
    cancel_url: `${back}?plan=canceled`,
  });
  return { url: s.url };
}

/** Move an active subscription to another plan or interval, with proration. Usage-based quantities come along. */
export async function changePlan(companyId: string, planKey: string, interval: 'month' | 'year') {
  const view = await plans.planFor(companyId);
  const ids = await plans.stripeIds(companyId);
  if (!ids.subscriptionId) throw new plans.PlanError(409, 'No subscription yet. Choose a plan to subscribe.');
  const catalogId = view.latestCatalogId;
  const items = await lines(planKey, catalogId, interval, view.usage);
  const sub = await call<any>('GET', `subscriptions/${ids.subscriptionId}`);
  const params: Record<string, unknown> = { proration_behavior: 'create_prorations', metadata: { companyId, planKey, catalogId }, items: {} };
  let i = 0;
  if (!items.some((x) => x.quantity > 0)) throw new plans.PlanError(422, 'Add your trucks first. The Track plan is billed per truck.');
  for (const it of sub.items.data) (params.items as any)[i++] = { id: it.id, deleted: true };
  for (const it of items) (params.items as any)[i++] = { price: it.price, quantity: it.quantity };
  const updated = await call<any>('POST', `subscriptions/${ids.subscriptionId}`, params);
  await applyStripeSubscription(updated);
  return plans.planFor(companyId);
}

/** After drivers or seats change, bring the subscription quantities in line (prorated). */
export async function syncQuantities(companyId: string) {
  const ids = await plans.stripeIds(companyId);
  if (!ids.subscriptionId || !env.stripe.secretKey) return;
  const view = await plans.planFor(companyId);
  const want = await lines(view.key, view.catalogId, view.interval, view.usage);
  const sub = await call<any>('GET', `subscriptions/${ids.subscriptionId}`);
  const have = new Map<string, any>(sub.items.data.map((it: any) => [it.price.lookup_key, it]));
  const params: Record<string, unknown> = { proration_behavior: 'create_prorations', items: {} };
  let i = 0;
  for (const w of want) {
    const h = have.get(w.key);
    if (!h) (params.items as any)[i++] = { price: w.price, quantity: w.quantity };
    else if (h.quantity !== w.quantity) (params.items as any)[i++] = { id: h.id, quantity: w.quantity };
    have.delete(w.key);
  }
  for (const h of have.values()) if (parseLookup(h.price.lookup_key)?.part) (params.items as any)[i++] = { id: h.id, deleted: true };
  if (i) await call('POST', `subscriptions/${ids.subscriptionId}`, params, `qty-${ids.subscriptionId}-${JSON.stringify(want.map((w) => [w.key, w.quantity]))}`);
}

export async function portal(companyId: string, company: { name: string; email?: string }) {
  const customer = await customerFor(companyId, company.name, company.email);
  const s = await call<{ url: string }>('POST', 'billing_portal/sessions', { customer, return_url: `${env.publicUrl || 'http://localhost:8081'}/settings` });
  return { url: s.url };
}

/** Bill last month's extra loads as an invoice item on the next invoice. One charge per company per month. */
export async function billOverage(companyId: string, month: string, extraLoads: number, centsEach: number) {
  const ids = await plans.stripeIds(companyId);
  if (!ids.subscriptionId || !ids.customerId || extraLoads <= 0) return null;
  return call('POST', 'invoiceitems', {
    customer: ids.customerId, subscription: ids.subscriptionId, currency: 'usd', amount: extraLoads * centsEach,
    description: `${extraLoads} loads over your plan in ${month} at $${(centsEach / 100).toFixed(2)} each`,
    metadata: { companyId, month, kind: 'load_overage' },
  }, `overage-${companyId}-${month}`);
}

// ---------------------------------------------------------------- webhooks

/** Stripe-Signature: t=<time>,v1=<hmac sha256 of "t.payload">. Five-minute tolerance. */
export function verifyWebhook(raw: string, header: string | undefined, now = Date.now()) {
  if (!env.stripe.webhookSecret || !header) return false;
  const parts = header.split(',').map((x) => x.split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !sigs.length || Math.abs(now / 1000 - Number(t)) > 300) return false;
  const want = createHmac('sha256', env.stripe.webhookSecret).update(`${t}.${raw}`).digest('hex');
  return sigs.some((s) => s.length === want.length && timingSafeEqual(Buffer.from(s), Buffer.from(want)));
}

/** Store what a Stripe subscription says. Stripe doesn't promise event order, so callers re-fetch first. */
export async function applyStripeSubscription(sub: any) {
  const companyId = sub?.metadata?.companyId;
  if (!companyId) return;
  // Per-truck-only subscriptions (Track before 2026-12-11.10) have no base line: their truck line names the plan.
  const baseItem = sub.items?.data?.find((it: any) => parseLookup(it.price?.lookup_key)?.part === '')
    ?? sub.items?.data?.find((it: any) => parseLookup(it.price?.lookup_key)?.part === 'truck') ?? sub.items?.data?.[0];
  const parsed = parseLookup(baseItem?.price?.lookup_key);
  const end = sub.current_period_end ?? baseItem?.current_period_end;
  await plans.applySubscription(companyId, {
    subscriptionId: sub.id,
    customerId: typeof sub.customer === 'string' ? sub.customer : sub.customer?.id,
    status: sub.status,
    planKey: parsed?.plan ?? sub.metadata?.planKey,
    catalogId: parsed?.catalogId ?? (sub.metadata?.catalogId ? Number(sub.metadata.catalogId) : undefined),
    interval: parsed?.interval,
    currentPeriodEnd: end ? new Date(end * 1000).toISOString() : null,
    cancelAtPeriodEnd: !!sub.cancel_at_period_end,
  });
}

export async function handleEvent(event: any) {
  const o = event?.data?.object ?? {};
  if (event.type === 'checkout.session.completed' && o.mode === 'subscription' && o.subscription) {
    const sub = await call('GET', `subscriptions/${o.subscription}`);
    if (!sub.metadata?.companyId && o.metadata?.companyId) sub.metadata = { ...sub.metadata, companyId: o.metadata.companyId };
    await applyStripeSubscription(sub);
  } else if (event.type?.startsWith('customer.subscription.')) {
    // Re-fetch: the event may be older than the subscription's current state.
    const sub = await call('GET', `subscriptions/${o.id}`).catch(() => o);
    await applyStripeSubscription(sub);
  } else if ((event.type === 'invoice.payment_failed' || event.type === 'invoice.paid') && o.subscription) {
    const sub = await call('GET', `subscriptions/${o.subscription}`).catch(() => null);
    if (sub) await applyStripeSubscription(sub);
  }
}

/** Cron: heal any missed webhook by re-reading each live subscription. */
export async function reconcile(companyId: string) {
  const ids = await plans.stripeIds(companyId);
  if (!ids.subscriptionId || !env.stripe.secretKey) return null;
  const sub = await call('GET', `subscriptions/${ids.subscriptionId}`);
  await applyStripeSubscription(sub);
  return sub.status;
}
