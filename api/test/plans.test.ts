// Pricing and plans, end to end, against a fake Stripe.
// Needs a server started with BILLING_ENFORCE=true, STRIPE_SECRET_KEY=sk_test_x, STRIPE_API_BASE=http://127.0.0.1:3197,
// STRIPE_WEBHOOK_SECRET=whsec_test, PLATFORM_ADMIN_TOKEN=admin-test. Skipped unless PLANS_TESTS=1.
import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHmac } from 'node:crypto';
import catalogFile from '../pricing/catalog.json';

const on = Bun.env.PLANS_TESTS === '1';
const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3101') + '/v1';
const ADMIN = { 'x-admin-token': 'admin-test' };
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const rnd = () => Math.random().toString(36).slice(2, 8);

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const t = await res.text();
  let json: any;
  try { json = JSON.parse(t); } catch { json = t; }
  return { status: res.status, json };
}

// ---- a fake Stripe, just enough of it
/** Stripe's form encoding back into objects: items[0][price]=x → { items: { 0: { price: 'x' } } } */
function parseForm(text: string) {
  const out: any = {};
  for (const [k, v] of new URLSearchParams(text)) {
    const path = k.replace(/\]/g, '').split('[');
    let o = out;
    path.forEach((p, i) => { if (i === path.length - 1) o[p] = v; else o = o[p] ??= {}; });
  }
  return out;
}
const S = { products: new Map<string, any>(), prices: [] as any[], customers: new Map<string, any>(), sessions: [] as any[], subs: new Map<string, any>(), invoiceItems: [] as any[], n: 1 };
const sid = (p: string) => `${p}_${S.n++}`;
const fake = on ? Bun.serve({
  port: Number(Bun.env.FAKE_STRIPE_PORT ?? 3197),
  async fetch(req) {
    const u = new URL(req.url);
    const path = u.pathname.replace(/^\/v1\//, '');
    const body = req.method === 'GET' ? parseForm(u.search.slice(1)) : parseForm(await req.text());
    const ok = (j: unknown) => Response.json(j);
    const missing = () => Response.json({ error: { code: 'resource_missing', message: 'No such object' } }, { status: 404 });
    let m: RegExpExecArray | null;
    if ((m = /^products\/(.+)$/.exec(path))) {
      const p = S.products.get(m[1]);
      if (!p) return missing();
      if (req.method === 'POST') Object.assign(p, body);
      return ok(p);
    }
    if (path === 'products') { S.products.set(body.id, body); return ok(body); }
    if (path === 'prices' && req.method === 'GET') {
      const keys = Object.values(body.lookup_keys ?? {});
      return ok({ data: S.prices.filter((p) => keys.includes(p.lookup_key)) });
    }
    if (path === 'prices') {
      const p = { id: sid('price'), ...body, unit_amount: Number(body.unit_amount) };
      S.prices.push(p);
      return ok(p);
    }
    if (path === 'customers') { const c = { id: sid('cus'), ...body }; S.customers.set(c.id, c); return ok(c); }
    if (path === 'checkout/sessions') { const s = { id: sid('cs'), url: `https://checkout.stripe.test/${S.n}`, ...body }; S.sessions.push(s); return ok(s); }
    if (path === 'billing_portal/sessions') return ok({ url: `https://billing.stripe.test/${body.customer}` });
    if (path === 'invoiceitems') { const it = { id: sid('ii'), ...body, amount: Number(body.amount) }; S.invoiceItems.push(it); return ok(it); }
    if ((m = /^subscriptions\/(.+)$/.exec(path))) {
      const sub = S.subs.get(m[1]);
      if (!sub) return missing();
      if (req.method === 'POST') {
        for (const it of Object.values<any>(body.items ?? {})) {
          if (it.deleted === 'true') sub.items.data = sub.items.data.filter((x: any) => x.id !== it.id);
          else if (it.id) sub.items.data.find((x: any) => x.id === it.id).quantity = Number(it.quantity);
          else sub.items.data.push({ id: sid('si'), quantity: Number(it.quantity), price: S.prices.find((p) => p.id === it.price) });
        }
        if (body.metadata) sub.metadata = { ...sub.metadata, ...body.metadata };
      }
      return ok(sub);
    }
    return new Response('?', { status: 404 });
  },
}) : null;
/** What Stripe would create when the customer finishes Checkout. */
function completeCheckout(session: any) {
  const items = Object.values<any>(session.line_items).map((li) => ({ id: sid('si'), quantity: Number(li.quantity), price: S.prices.find((p) => p.id === li.price), current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 }));
  const sub = { id: sid('sub'), customer: session.customer, status: 'active', cancel_at_period_end: false, metadata: session.subscription_data.metadata, items: { data: items } };
  S.subs.set(sub.id, sub);
  return sub;
}
function signed(event: unknown) {
  const raw = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  return { raw, sig: `t=${t},v1=${createHmac('sha256', 'whsec_test').update(`${t}.${raw}`).digest('hex')}` };
}
afterAll(async () => { fake?.stop(); await db.close(); });

async function newCompany() {
  const r = await call('POST', '/auth/setup', '', { setupKey: Bun.env.SETUP_KEY ?? 'setup-local', companyName: `Plans ${rnd()} (safe to delete)`, name: 'Owner', email: `plans-${rnd()}-${Date.now()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  const token = r.json.token as string;
  const cid = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid as string;
  return { token, cid };
}
const addDriver = (t: string, extra: Record<string, unknown> = {}) =>
  call('POST', '/drivers', t, { name: `D ${rnd()}`, phone: `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`, pin: '123456', ...extra });
const addLoad = (t: string) =>
  call('POST', '/loads', t, { loadNumber: `P-${rnd()}`, pickupNumber: 'PU 1', pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: new Date().toISOString(), deliveryAt: new Date(Date.now() + 864e5).toISOString(), rate: 1500 });
const setPlan = (cid: string, b: object) => call('PATCH', `/admin/companies/${cid}/plan`, '', b, ADMIN);

describe.skipIf(!on)('pricing catalog and plans', () => {
  let fleet = { token: '', cid: '' };

  test('new company: 14-day Fleet trial; plan choices come from the catalog', async () => {
    fleet = await newCompany();
    const r = await call('GET', '/plan', fleet.token);
    expect(r.json.plan.key).toBe(catalogFile.trial.plan);
    expect(r.json.plan.status).toBe('trialing');
    expect(Math.round((Date.parse(r.json.plan.trialEndsAt) - Date.now()) / 864e5)).toBe(catalogFile.trial.days);
    expect(r.json.choices.map((p: any) => p.key)).toEqual(['track', 'solo', 'fleet', 'pro', 'enterprise']);
    expect(r.json.choices.find((p: any) => p.key === 'fleet').annualCents).toBe(9900 * 10);
    expect((await call('GET', '/snapshot', fleet.token)).json.plan.key).toBe('fleet');
  });

  test('admin API needs the platform token; bad catalogs are refused', async () => {
    expect((await call('GET', '/admin/pricing', '')).status).toBe(403);
    expect((await call('GET', '/admin/pricing', '', undefined, { 'x-admin-token': 'nope-nope-' })).status).toBe(403);
    const bad = await call('POST', '/admin/pricing', '', { catalog: { ...catalogFile, version: 'broken', plans: [{ ...catalogFile.plans[0], features: ['teleport'] }] } }, ADMIN);
    expect(bad.status).toBe(422);
    expect(bad.json.error).toContain('teleport');
  });

  test('sync to Stripe creates lookup-keyed prices once', async () => {
    const latest = (await call('GET', '/admin/pricing', '', undefined, ADMIN)).json.latest.id;
    const first = await call('POST', `/admin/pricing/${latest}/sync-stripe`, '', {}, ADMIN);
    expect(first.status).toBe(200);
    expect(first.json.created).toContain(`hb_fleet_month_c${latest}`);
    expect(first.json.created).toContain(`hb_fleet_driver_year_c${latest}`);
    expect(S.prices.find((p) => p.lookup_key === `hb_fleet_driver_year_c${latest}`).unit_amount).toBe(1200 * 10);
    expect(S.prices.some((p) => p.lookup_key.startsWith('hb_enterprise'))).toBe(false);
    expect((await call('POST', `/admin/pricing/${latest}/sync-stripe`, '', {}, ADMIN)).json.created).toEqual([]);
  });

  test('checkout → signed webhook → active subscription; extra drivers become a quantity', async () => {
    for (let i = 0; i < 4; i++) expect((await addDriver(fleet.token)).status).toBe(201); // trial: no charge, no confirm
    const co = await call('POST', '/plan/checkout', fleet.token, { planKey: 'fleet', interval: 'month' });
    expect(co.json.url).toContain('checkout.stripe.test');
    const session = S.sessions.at(-1);
    expect(Object.values<any>(session.line_items).map((l) => Number(l.quantity))).toEqual([1, 1]); // base + 1 driver over 3
    expect(Number(session.subscription_data.trial_end)).toBeGreaterThan(Date.now() / 1000); // trial days carry over
    const sub = completeCheckout(session);
    const ev = { id: `evt_${rnd()}`, type: 'customer.subscription.created', data: { object: { id: sub.id } } };
    expect((await call('POST', '/integrations/stripe/webhook', '', JSON.stringify(ev), { 'stripe-signature': 't=1,v1=bad', 'content-type': 'application/json' })).status).toBe(400);
    const { raw, sig } = signed(ev);
    expect((await call('POST', '/integrations/stripe/webhook', '', raw, { 'stripe-signature': sig, 'content-type': 'application/json' })).json.ok).toBe(true);
    expect((await call('POST', '/integrations/stripe/webhook', '', raw, { 'stripe-signature': sig, 'content-type': 'application/json' })).json.duplicate).toBe(true);
    const p = (await call('GET', '/plan', fleet.token)).json.plan;
    expect(p.status).toBe('active');
    expect(p.subscribed).toBe(true);
    expect(p.price.perMonthCents).toBe(9900 + 1200);
  });

  test('a paid extra driver needs the office to confirm, then the quantity follows', async () => {
    const r = await addDriver(fleet.token);
    expect(r.status).toBe(402);
    expect(r.json.confirm).toBe(true);
    expect(r.json.extraCents).toBe(1200);
    expect((await addDriver(fleet.token, { confirmExtraSeat: true })).status).toBe(201);
    await Bun.sleep(400);
    const sub = [...S.subs.values()].find((x) => x.metadata.companyId === fleet.cid);
    expect(sub.items.data.find((i: any) => i.price.lookup_key.includes('_driver_')).quantity).toBe(2);
  });

  test('features follow the plan: Solo has no factor packets or end-of-day; drivers are hard-limited', async () => {
    const solo = await newCompany();
    await setPlan(solo.cid, { planKey: 'solo', status: 'active' });
    const exp = await call('POST', '/packets/export', solo.token, { loadIds: ['x'] });
    expect(exp.status).toBe(402);
    expect(exp.json.error).toContain('Fleet and Pro');
    expect((await call('GET', '/reports/eod', solo.token)).status).toBe(402);
    expect((await call('POST', '/settlements/draft', solo.token, {})).status).toBe(402); // driver settlements: Fleet and up
    expect((await call('GET', '/reports/eod', fleet.token)).status).toBe(402); // Fleet: no end-of-day
    expect((await addDriver(solo.token)).status).toBe(201);
    expect((await addDriver(solo.token)).status).toBe(201);
    const third = await addDriver(solo.token);
    expect(third.status).toBe(402);
    expect(third.json.upgrade).toBe(true);
    // A deal: one company gets end-of-day added without changing its plan.
    await setPlan(solo.cid, { overrides: { addFeatures: ['eod_reports'] } });
    expect((await call('GET', '/reports/eod', solo.token)).status).toBe(200);
  });

  test('loads are a soft cap: booking keeps working, the plan shows a notice', async () => {
    const c = await newCompany();
    await setPlan(c.cid, { planKey: 'solo', status: 'active', overrides: { loadsPerMonth: { included: 2, overageCents: 40 } } });
    for (let i = 0; i < 3; i++) expect((await addLoad(c.token)).status).toBe(201);
    const p = (await call('GET', '/plan', c.token)).json.plan;
    expect(p.usage.loadsPerMonth).toBe(3);
    expect(p.notices.find((n: any) => n.kind === 'loads').text).toContain('3 of 2 loads');
  });

  test('an ended trial makes the office read-only, but it can still choose a plan and drivers keep working', async () => {
    const c = await newCompany();
    const phone = `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    const d = await call('POST', '/drivers', c.token, { name: 'Read Only Driver', phone, pin: '123456' });
    const l = await call('POST', '/loads', c.token, { loadNumber: `RO-${rnd()}`, pickupNumber: 'PU 1', pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: new Date().toISOString(), deliveryAt: new Date(Date.now() + 864e5).toISOString(), rate: 1500, driverId: d.json.id });
    await setPlan(c.cid, { trialEndsAt: new Date(Date.now() - 864e5).toISOString() });
    expect((await call('GET', '/plan', c.token)).json.plan.status).toBe('expired');
    const blocked = await addLoad(c.token);
    expect(blocked.status).toBe(402);
    expect(blocked.json.upgrade).toBe(true);
    expect((await call('GET', '/snapshot', c.token)).status).toBe(200);
    expect((await call('POST', '/plan/checkout', c.token, { planKey: 'pro', interval: 'year' })).status).toBe(200);
    const driver = (await call('POST', '/auth/driver/login', '', { phone, pin: '123456' })).json.token;
    expect((await call('PATCH', `/loads/${l.json.id}`, driver, { status: 'in_transit' })).status).toBe(200);
  });

  test("extra loads are billed once, on the next invoice", async () => {
    await setPlan(fleet.cid, { overrides: { loadsPerMonth: { included: 1, overageCents: 40 } } });
    const ids = [(await addLoad(fleet.token)).json.id, (await addLoad(fleet.token)).json.id, (await addLoad(fleet.token)).json.id];
    // Move them into last month.
    await db`update loads set "createdAt" = date_trunc('month', now()) - interval '10 days' where id in ${db(ids)}`;
    const cron = (job: string) => call('POST', `/cron/${job}`, '', {}, { 'x-cron-secret': Bun.env.CRON_SECRET ?? 'cron-local' });
    expect((await cron('plans')).json[fleet.cid].overage).toBe(2);
    const item = S.invoiceItems.find((i) => i.metadata.companyId === fleet.cid);
    expect(item.amount).toBe(80);
    expect((await cron('plans')).json[fleet.cid].overage).toBe('already billed');
  });

  test('changing plan swaps the subscription lines', async () => {
    await setPlan(fleet.cid, { overrides: {} });
    const r = await call('POST', '/plan/change', fleet.token, { planKey: 'pro', interval: 'month' });
    expect(r.status).toBe(200);
    expect(r.json.key).toBe('pro');
    const sub = [...S.subs.values()].find((x) => x.metadata.companyId === fleet.cid);
    expect(sub.items.data.map((i: any) => i.price.lookup_key.replace(/_c\d+$/, ''))).toEqual(['hb_pro_month']); // 6 drivers fit in Pro's 10
    expect((await call('GET', '/reports/eod', fleet.token)).status).toBe(200);
    expect((await call('POST', '/plan/portal', fleet.token, {})).json.url).toContain('billing.stripe.test');
  });

  test('new pricing is a new catalog version; existing customers keep theirs (grandfathered)', async () => {
    const before = (await call('GET', '/plan', fleet.token)).json.plan.catalogId;
    const raised = { ...catalogFile, version: `test-${rnd()}`, plans: catalogFile.plans.map((p) => (p.key === 'pro' ? { ...p, monthlyCents: 34900 } : p)) };
    const add = await call('POST', '/admin/pricing', '', { catalog: raised, note: 'test raise', syncStripe: true }, ADMIN);
    expect(add.status).toBe(201);
    expect(add.json.synced.created).toContain(`hb_pro_month_c${add.json.id}`);
    expect((await call('GET', '/plan', fleet.token)).json.plan.catalogId).toBe(before); // still on the old price
    const newer = await newCompany();
    expect((await call('GET', '/plan', newer.token)).json.choices.find((p: any) => p.key === 'pro').monthlyCents).toBe(34900);
    const moved = await setPlan(fleet.cid, { catalogId: 'latest' });
    expect(moved.json.catalogId).toBe(add.json.id);
    // Put the launch catalog back as the newest, so other tests see launch pricing.
    await call('POST', '/admin/pricing', '', { catalog: { ...catalogFile, version: `${catalogFile.version}-restored-${rnd()}` } }, ADMIN);
  });

  test('margin report flags companies under the target', async () => {
    const r = await call('GET', '/admin/companies', '', undefined, ADMIN);
    expect(r.json.targetMarginPercent).toBe(90);
    const row = r.json.companies.find((x: any) => x.companyId === fleet.cid);
    expect(row.revenueCents).toBeGreaterThan(0);
    expect(row.marginPercent).toBeGreaterThan(80);
    expect(typeof row.belowTarget).toBe('boolean');
  });
});

// Track plan (tracking only, $27 a month for up to 3 trucks, then $9 per truck): the trimmed office answers 402 upgrade,
// trucks past 3 are the Stripe quantity,
// and the upgrade to Fleet keeps everything.
describe.skipIf(!on)('Track plan with billing on', () => {
  let t = { token: '', cid: '' };
  const addTruck = (unit: string, extra: Record<string, unknown> = {}) => call('POST', '/trucks', t.token, { unit, ...extra });
  const subOf = (cid: string) => [...S.subs.values()].find((x) => x.metadata.companyId === cid);
  const truckQty = (cid: string) => subOf(cid)?.items.data.find((i: any) => i.price.lookup_key.includes('_truck_'))?.quantity;
  async function until(fn: () => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await Bun.sleep(50);
  }

  test('Stripe sync: a $27 base price ($270 a year) and a $9 truck price ($90 a year) for Track', async () => {
    const latest = (await call('GET', '/admin/pricing', '', undefined, ADMIN)).json.latest.id;
    await call('POST', `/admin/pricing/${latest}/sync-stripe`, '', {}, ADMIN);
    const price = (k: string) => S.prices.find((p) => p.lookup_key === `${k}_c${latest}`)?.unit_amount;
    expect([price('hb_track_month'), price('hb_track_year'), price('hb_track_truck_month'), price('hb_track_truck_year')]).toEqual([2700, 27000, 900, 9000]);
    const choice = (await call('GET', '/plan', (await newCompany()).token)).json.choices.find((p: any) => p.key === 'track');
    expect(choice).toMatchObject({ monthlyCents: 2700, annualCents: 27000, annualTruckCents: 9000, trucks: { included: 3, extraCents: 900 } });
  });

  test('tracking-only office: Map, Trucks, Drivers, Settings and Plan work; everything else is 402 upgrade', async () => {
    const r = await call('POST', '/auth/setup', '', { setupKey: Bun.env.SETUP_KEY ?? 'setup-local', companyName: `Track ${rnd()} (safe to delete)`, name: 'Owner', email: `trk-${rnd()}-${Date.now()}@example.com`, password: 'password123', use: 'track', factorName: 'Test Factoring' });
    t = { token: r.json.token, cid: JSON.parse(atob(r.json.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid };
    expect((await call('GET', '/plan', t.token)).json.plan.key).toBe('track');
    for (const [m, path, body] of [['GET', '/map/trucks'], ['GET', '/trucks'], ['GET', '/snapshot'], ['GET', '/plan'], ['GET', '/users'], ['PATCH', '/settings', { shareOnDuty: true }], ['GET', '/eld']] as [string, string, unknown?][])
      expect([m, path, (await call(m, path, t.token, body)).status]).toEqual([m, path, 200]);
    for (const [m, path, body] of [['GET', '/loads'], ['POST', '/loads', {}], ['GET', '/dispatch/board?days=7'], ['GET', '/reports/eod'], ['GET', '/collections'], ['POST', '/packets/export', { loadIds: ['x'] }], ['GET', '/eld/hours'], ['GET', '/reports/miles?from=2026-01-01&to=2026-02-01&group=truck']] as [string, string, unknown?][]) {
      const x = await call(m, path, t.token, body);
      expect([m, path, x.status, x.json.upgrade]).toEqual([m, path, 402, true]);
    }
    expect((await call('GET', '/loads', t.token)).json.error).toContain('Upgrade to Fleet');
    // Track includes route optimization: planning from addresses and exports work; loads and truck match stay Fleet+.
    expect((await call('GET', '/routing/settings', t.token)).status).toBe(200);
    expect((await call('POST', '/routing/csv', t.token, { csv: 'address\n100 Main St, Dallas, TX' })).status).toBe(200);
    for (const [m, path, body] of [['POST', '/routing/plans/rp_x/commit', {}], ['POST', '/loads/x/stop-order/preview', {}], ['GET', '/loads/x/route-cost'], ['POST', '/truck-match/suggest', {}], ['GET', '/truck-match/board']] as [string, string, unknown?][]) {
      const x = await call(m, path, t.token, body);
      expect([m, path, x.status, x.json.upgrade]).toEqual([m, path, 402, true]);
    }
    const fromLoads = await call('POST', '/routing/plans', t.token, { day: '2026-12-14', loadIds: ['l_x'] });
    expect([fromLoads.status, fromLoads.json.upgrade]).toEqual([402, true]);
    // A plan without the map (Solo) gets the feature's 402.
    const solo = await newCompany();
    await setPlan(solo.cid, { planKey: 'solo', status: 'active' });
    const m = await call('GET', '/map/trucks', solo.token);
    expect(m.status).toBe(402);
    expect(m.json.feature).toBe('truck_tracking');
    const fl = await newCompany();
    await setPlan(fl.cid, { planKey: 'fleet', status: 'active' });
    expect((await call('GET', '/map/trucks', fl.token)).status).toBe(200); // Fleet and up have the map
  });

  test('drivers on a Track company go on duty and share without a load, with billing on', async () => {
    const phone = `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    expect((await call('POST', '/drivers', t.token, { name: 'Track Driver', phone, pin: '123456', truck: 'K1' })).status).toBe(201);
    const d = (await call('POST', '/auth/driver/login', '', { phone, pin: '123456' })).json.token;
    expect((await call('POST', '/me/duty', d, { onDuty: true })).json.onDuty).toBe(true);
    const up = await call('POST', '/me/duty/locations', d, { events: [{ at: new Date().toISOString(), lat: 32.7, lng: -96.8 }] });
    expect(up.json.accepted).toBe(1);
    expect((await call('GET', '/map/trucks', t.token)).json.trucks[0].position.source).toBe('phone');
  });

  test('Track checkout: $27 base covers 3 trucks; the 4th asks to confirm and goes on a truck line; out of service drops it', async () => {
    await call('PATCH', `/trucks/${(await call('GET', '/trucks', t.token)).json.trucks[0].id}`, t.token, { active: false });
    expect((await call('GET', '/plan', t.token)).json.plan.usage.trucks).toBe(0);
    expect((await addTruck('K2')).status).toBe(201); // trial, not subscribed: no confirm
    expect((await addTruck('K3')).status).toBe(201);
    const co = await call('POST', '/plan/checkout', t.token, { planKey: 'track', interval: 'month' });
    expect(co.status).toBe(200);
    const session = S.sessions.at(-1);
    // 2 trucks: the base line only (no truck line until a 4th truck).
    expect(Object.values<any>(session.line_items).map((l) => [S.prices.find((p) => p.id === l.price).lookup_key.replace(/_c\d+$/, ''), Number(l.quantity)])).toEqual([['hb_track_month', 1]]);
    const sub = completeCheckout(session);
    const { raw, sig } = signed({ id: `evt_${rnd()}`, type: 'customer.subscription.created', data: { object: { id: sub.id } } });
    expect((await call('POST', '/integrations/stripe/webhook', '', raw, { 'stripe-signature': sig, 'content-type': 'application/json' })).json.ok).toBe(true);
    const p = (await call('GET', '/plan', t.token)).json.plan;
    expect([p.key, p.status, p.price.perMonthCents]).toEqual(['track', 'active', 2700]);
    // The 3rd truck is included: no confirmation.
    expect((await addTruck('K4')).status).toBe(201);
    const ask = await addTruck('K5');
    expect(ask.status).toBe(402);
    expect(ask.json).toMatchObject({ confirm: true, limit: 'trucks', extraCents: 900 });
    expect(ask.json.error).toContain('$9.00 a month');
    expect(ask.json.error).toContain('3 included');
    expect((await addTruck('K5', { confirmExtraTruck: true })).status).toBe(201);
    await until(() => truckQty(t.cid) === 1);
    expect(truckQty(t.cid)).toBe(1);
    expect((await call('GET', '/plan', t.token)).json.plan.price.perMonthCents).toBe(3600);
    // Out of service: back to 3 trucks, the truck line goes. Back in service asks again.
    const k5 = (await call('GET', '/trucks', t.token)).json.trucks.find((x: any) => x.unit === 'K5');
    expect((await call('PATCH', `/trucks/${k5.id}`, t.token, { active: false })).status).toBe(200);
    await until(() => truckQty(t.cid) === undefined);
    expect(truckQty(t.cid)).toBeUndefined();
    expect(subOf(t.cid).items.data.map((i: any) => i.price.lookup_key.replace(/_c\d+$/, ''))).toEqual(['hb_track_month']);
    expect((await call('PATCH', `/trucks/${k5.id}`, t.token, { active: true })).json.confirm).toBe(true);
  });

  test('Upgrade to Fleet: the subscription becomes Fleet, loads open up, trucks and positions stay', async () => {
    const points = (await db`select count(*)::int as n from duty_locations where "companyId" = ${t.cid}`)[0].n;
    const r = await call('POST', '/plan/change', t.token, { planKey: 'fleet', interval: 'month' });
    expect(r.status).toBe(200);
    expect(r.json.key).toBe('fleet');
    expect(r.json.officeScope).toBe('full');
    expect(subOf(t.cid).items.data.map((i: any) => i.price.lookup_key.replace(/_c\d+$/, ''))).toEqual(['hb_fleet_month']);
    expect((await addLoad(t.token)).status).toBe(201);
    expect((await call('GET', '/trucks', t.token)).json.trucks.length).toBe(5);
    expect((await db`select count(*)::int as n from duty_locations where "companyId" = ${t.cid}`)[0].n).toBe(points);
    expect((await call('GET', '/map/trucks', t.token)).status).toBe(200);
    // Fleet doesn't bill trucks: a new one needs no confirmation.
    expect((await addTruck('K6')).status).toBe(201);
  });
});

// In-app feedback works for every plan and state: the Track plan's tracking-only office (402 elsewhere), a trial that ran
// out (read-only office), and its drivers. Same 402 guards as above, so it runs here with BILLING_ENFORCE on.
describe.skipIf(!on)('feedback on every plan', () => {
  const fb = (t: string, screen: string) => call('POST', '/feedback', t, { type: 'idea', message: `From ${screen}`, context: { route: '/map', screen } });
  test('Track office: POST and GET /feedback answer, /loads is still 402', async () => {
    const r = await call('POST', '/auth/setup', '', { setupKey: Bun.env.SETUP_KEY ?? 'setup-local', companyName: `Track fb ${rnd()} (safe to delete)`, name: 'Owner', email: `trkfb-${rnd()}-${Date.now()}@example.com`, password: 'password123', use: 'track', factorName: 'Test Factoring' });
    const sent = await fb(r.json.token, 'Map');
    expect(sent.status).toBe(201);
    expect((await call('GET', '/feedback', r.json.token)).json.items.map((x: any) => x.id)).toEqual([sent.json.id]);
    expect((await call('GET', '/loads', r.json.token)).status).toBe(402);
    expect((await call('GET', `/admin/feedback?company=${JSON.parse(atob(r.json.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid}`, '', undefined, ADMIN)).json.items[0].planKey).toBe('track');
  });
  test('expired trial: the read-only office can still send feedback (other writes are 402)', async () => {
    const c = await newCompany();
    await setPlan(c.cid, { trialEndsAt: new Date(Date.now() - 864e5).toISOString() });
    expect((await addLoad(c.token)).status).toBe(402);
    expect((await fb(c.token, 'Plan and billing')).status).toBe(201);
    expect((await call('GET', '/feedback', c.token)).json.items[0].message).toBe('From Plan and billing');
  });
});
