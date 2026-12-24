// Truck miles and rate per mile (plan 11), through the HTTP API, against a fake HERE (geocode + truck routes).
// Needs the API started with:
//   MILEAGE_PROVIDER=here HERE_API_KEY=here_test_x HERE_GEOCODE_URL=http://127.0.0.1:4121 HERE_ROUTER_URL=http://127.0.0.1:4121
// (port = FAKE_HERE_PORT, default 4121). Skipped when the server isn't set up that way.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { ownMapCaches } from './helpers';

// This file's fake map service answers in its own way: start from empty shared map caches (helpers.ts).
ownMapCaches();

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(300).fill(1), 0xff, 0xd9]);
const rnd = () => Math.random().toString(36).slice(2, 8);
const H = 36e5;
const at = (hoursFromNow: number) => new Date(Date.now() + hoursFromNow * H).toISOString();

async function call(method: string, path: string, token = '', body?: unknown) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
const scan = (type: string, ocrText = '') => {
  const f = new FormData();
  f.append('type', type);
  if (ocrText) f.append('ocrText', ocrText);
  f.append('files', new File([JPEG], 'p.jpg', { type: 'image/jpeg' }));
  return f;
};
const extraForm = (r: object) => {
  const f = new FormData();
  f.set('data', JSON.stringify(r));
  return f;
};

// ---- fake HERE: a few cities, fixed road miles between them, call counters and failure switches
const CITIES: Record<string, [number, number]> = {
  'Dallas, TX': [32.7767, -96.797], 'Atlanta, GA': [33.749, -84.388], 'Memphis, TN': [35.1495, -90.049], 'Nashville, TN': [36.1627, -86.7816],
  'Jacksonville, FL': [30.3322, -81.6557], 'Houston, TX': [29.7604, -95.3698], 'Toronto, ON': [43.6532, -79.3832], 'Chicago, IL': [41.8781, -87.6298],
  'Honolulu, HI': [21.3069, -157.8583],
};
const MILES: Record<string, number> = {
  'Dallas, TX|Atlanta, GA': 781, 'Dallas, TX|Memphis, TN': 452, 'Memphis, TN|Atlanta, GA': 392, 'Memphis, TN|Nashville, TN': 212, 'Nashville, TN|Atlanta, GA': 249,
  'Atlanta, GA|Jacksonville, FL': 346, 'Houston, TX|Dallas, TX': 239, 'Toronto, ON|Chicago, IL': 521, 'Houston, TX|Atlanta, GA': 789,
};
const nameAt = (ll: string) => {
  const [lat, lng] = ll.split('!')[0].split(',').map(Number);
  return Object.entries(CITIES).find(([, p]) => Math.abs(p[0] - lat) < 1e-4 && Math.abs(p[1] - lng) < 1e-4)?.[0];
};
const leg = (a?: string, b?: string) => (a && b ? MILES[`${a}|${b}`] ?? MILES[`${b}|${a}`] : undefined);
const here = { geocodes: 0, routes: 0, slow: false, fail429Once: false, down: false, lastRoute: new URLSearchParams() };
const fakeHere = Bun.serve({
  port: Number(Bun.env.FAKE_HERE_PORT ?? 4121),
  async fetch(req) {
    const u = new URL(req.url);
    if (u.searchParams.get('apiKey') !== 'here_test_x') return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (here.slow) await Bun.sleep(6000);
    if (here.down) return new Response('down', { status: 503 });
    if (here.fail429Once) { here.fail429Once = false; return Response.json({ title: 'Too Many Requests' }, { status: 429 }); }
    if (u.pathname === '/geocode') {
      here.geocodes++;
      const q = u.searchParams.get('q') ?? '';
      const hit = Object.entries(CITIES).find(([k]) => k.toLowerCase() === q.toLowerCase());
      return Response.json({ items: hit ? [{ title: hit[0], position: { lat: hit[1][0], lng: hit[1][1] }, address: { label: hit[0] } }] : [] });
    }
    if (u.pathname === '/routes') {
      here.routes++;
      here.lastRoute = u.searchParams;
      if (u.searchParams.get('transportMode') !== 'truck') return Response.json({ title: 'Malformed request' }, { status: 400 });
      const pts = [u.searchParams.get('origin')!, ...u.searchParams.getAll('via'), u.searchParams.get('destination')!].map(nameAt);
      const sections = [];
      for (let i = 1; i < pts.length; i++) {
        const mi = leg(pts[i - 1], pts[i]);
        if (mi === undefined) return Response.json({ routes: [], notices: [{ title: 'Route calculation failed: Couldn\'t find a route.', code: 'couldNotMatchOrigin' }] });
        sections.push({ id: `s${i}`, type: 'vehicle', summary: { length: Math.round(mi * 1609.344), duration: mi * 60 } });
      }
      return Response.json({ routes: [{ id: 'r1', sections }] });
    }
    return new Response('?', { status: 404 });
  },
});
afterAll(async () => { fakeHere.stop(true); await db.close(); });

const health: any = await fetch(API + '/health').then((r) => r.json()).catch(() => ({}));
const ready = health?.mileage?.provider === 'here' && health?.mileage?.configured;
if (!ready) console.warn('mileage.test: API not started with MILEAGE_PROVIDER=here and the fake HERE URLs; skipping.');

describe.skipIf(!ready)('truck miles and rate per mile', () => {
  let office = '', companyId = '', driverId = '', driverToken = '', brokerId = '';
  const book = (b: Record<string, unknown>) =>
    call('POST', '/loads', office, { loadNumber: `M-${rnd()}`, pickupNumber: 'PU 1', brokerId, pickupAt: at(24), deliveryAt: at(48), rate: 3500, ...b });

  beforeAll(async () => {
    // Fresh caches, so call counts are this run's.
    await db`delete from places`;
    await db`delete from route_cache`;
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Miles ${rnd()} (safe to delete)`, name: 'Owner', email: `miles-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    office = r.json.token;
    companyId = JSON.parse(atob(office.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid;
    const p = `8${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    const d = await call('POST', '/drivers', office, { name: 'Ana', phone: p, pin: '654321', truck: 'Truck 9 · Cascadia' });
    driverId = d.json.id;
    driverToken = (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token;
    brokerId = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics' })).json.id;
  });

  // ---- 01 routed truck miles when booking
  test('health and settings say truck miles are on', async () => {
    const s = await call('GET', '/snapshot', office);
    expect(s.json.settings.integrations.mileage).toEqual({ provider: 'here', configured: true });
    expect(s.json.settings.autoMiles).toBe(true);
  });

  test('a load booked without miles gets HERE truck miles, and the HERE calls are costed', async () => {
    const r = await book({ pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA' });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ miles: 781, milesSource: 'here', routedMiles: 781, milesLocked: false });
    expect(r.json.routeVersion).toContain('here');
    expect(r.json.routedAt).toBeTruthy();
    expect(here.lastRoute.get('transportMode')).toBe('truck');
    const [c] = await db`select count(*)::int as n from usage_costs where "companyId" = ${companyId} and kind like 'here_%'`;
    expect(c.n).toBe(3); // 2 geocodes + 1 route
  });

  test('a second save with the same cities makes no new HERE call', async () => {
    const before = { ...here };
    const r = await book({ pickupCity: 'dallas,  tx', deliveryCity: 'Atlanta, GA' });
    expect(r.json.miles).toBe(781);
    expect(here.geocodes).toBe(before.geocodes);
    expect(here.routes).toBe(before.routes);
  });

  test('rate con miles stay; HERE miles are kept next to them, with a warning past 5%', async () => {
    const r = await book({ pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA', miles: 700, milesSource: 'rate_con' });
    expect(r.json).toMatchObject({ miles: 700, milesSource: 'rate_con', rateConMiles: 700, routedMiles: 781 });
    const q = await call('POST', '/mileage/quote', office, { pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA', miles: 700, milesSource: 'rate_con', rate: 3500 });
    expect(q.status).toBe(200);
    expect(q.json.warnings).toContain('Rate con: 700 mi. Truck route: 781 mi (12% more).');
    expect(q.json.miles).toBe(700);
    expect(q.json.rpm.loaded).toBe(5);
    // Close enough: no warning.
    const q2 = await call('POST', '/mileage/quote', office, { pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA', miles: 770, rate: 3500 });
    expect(q2.json.warnings).toEqual([]);
    // The office switches the load to the HERE miles, and back.
    const sw = await call('PATCH', `/loads/${r.json.id}`, office, { milesSource: 'here' });
    expect(sw.json).toMatchObject({ miles: 781, milesSource: 'here' });
    const back = await call('PATCH', `/loads/${r.json.id}`, office, { milesSource: 'rate_con' });
    expect(back.json).toMatchObject({ miles: 700, milesSource: 'rate_con' });
  });

  test('a city that can\'t be found still saves the load, with a plain message', async () => {
    const r = await book({ pickupCity: 'Sprngfield, MO', deliveryCity: 'Atlanta, GA' });
    expect(r.status).toBe(201);
    expect(r.json.miles ?? null).toBeNull();
    expect(r.json.milesNote).toBe("We couldn't find Sprngfield, MO. Check the spelling.");
    // Fixing the city fills the miles.
    const f = await call('PATCH', `/loads/${r.json.id}`, office, { pickupCity: 'Dallas, TX' });
    expect(f.json).toMatchObject({ miles: 781, milesSource: 'here' });
    expect(f.json.milesNote ?? null).toBeNull();
  });

  test('no truck route (e.g. overseas) says so plainly', async () => {
    const r = await book({ pickupCity: 'Honolulu, HI', deliveryCity: 'Dallas, TX' });
    expect(r.status).toBe(201);
    expect(r.json.milesNote).toBe('No truck route found from Honolulu, HI to Dallas, TX.');
  });

  test('a load into Canada routes', async () => {
    const r = await book({ pickupCity: 'Toronto, ON', deliveryCity: 'Chicago, IL' });
    expect(r.json.miles).toBe(521);
  });

  test('a slow map service doesn\'t hold up booking: saved without miles, then "Retry miles"', async () => {
    here.slow = true;
    const t0 = Date.now();
    const r = await book({ pickupCity: 'Houston, TX', deliveryCity: 'Dallas, TX' });
    here.slow = false;
    expect(r.status).toBe(201);
    expect(Date.now() - t0).toBeLessThan(5500);
    expect(r.json.miles ?? null).toBeNull();
    expect(r.json.milesNote).toContain('Retry miles');
    const retry = await call('POST', `/loads/${r.json.id}/miles`, office);
    expect(retry.status).toBe(200);
    expect(retry.json).toMatchObject({ miles: 239, milesSource: 'here' });
    expect(retry.json.milesNote ?? null).toBeNull();
  }, 20000);

  test('a 429 is retried once; a down service saves the load anyway', async () => {
    here.fail429Once = true;
    const r = await book({ pickupCity: 'Houston, TX', deliveryCity: 'Atlanta, GA' });
    expect(r.json.miles).toBe(789);
    here.down = true;
    const d = await book({ pickupCity: 'Memphis, TN', deliveryCity: 'Jacksonville, FL' });
    here.down = false;
    expect(d.status).toBe(201);
    expect(d.json.milesNote).toBe('Miles not calculated: the map service is unavailable. Retry miles.');
  });

  // ---- 02 stops, edits and locked miles
  test('multi-stop loads route through every stop in order; editing a stop recalculates', async () => {
    const r = await book({ pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA', stops: [{ city: 'Memphis, TN', type: 'pickup' }, { city: 'Nashville, TN', type: 'delivery' }] });
    expect(r.json.miles).toBe(452 + 212 + 249);
    expect(here.lastRoute.getAll('via').length).toBe(2);
    const e = await call('PATCH', `/loads/${r.json.id}`, office, { stops: [{ city: 'Memphis, TN', type: 'pickup' }] });
    expect(e.json).toMatchObject({ miles: 452 + 392, milesSource: 'here' });
  });

  test('typed miles are locked: later edits keep them and show the new routed miles next to them', async () => {
    const r = await book({ pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA' });
    const t = await call('PATCH', `/loads/${r.json.id}`, office, { miles: 800 });
    expect(t.json).toMatchObject({ miles: 800, milesSource: 'typed', milesLocked: true });
    const e = await call('PATCH', `/loads/${r.json.id}`, office, { stops: [{ city: 'Memphis, TN', type: 'pickup' }] });
    expect(e.json).toMatchObject({ miles: 800, milesSource: 'typed', routedMiles: 844 });
    // Sending the same miles back (a full-form save) doesn't change the source.
    const same = await call('PATCH', `/loads/${r.json.id}`, office, { miles: 800, notes: 'x' });
    expect(same.json.milesSource).toBe('typed');
    // Clearing typed miles goes back to routed miles.
    const clr = await call('PATCH', `/loads/${r.json.id}`, office, { miles: null });
    expect(clr.json).toMatchObject({ miles: 844, milesSource: 'here', milesLocked: false });
  });

  test('once the invoice is exported, a stop edit doesn\'t change the miles', async () => {
    const r = await book({ pickupCity: 'Atlanta, GA', deliveryCity: 'Jacksonville, FL', pickupAt: at(-30), deliveryAt: at(-20) });
    expect(r.json.miles).toBe(346);
    await call('POST', `/loads/${r.json.id}/documents`, office, scan('rate_con'));
    await call('POST', `/loads/${r.json.id}/documents`, office, scan('pod', 'BILL OF LADING received by consignee'));
    await call('PATCH', `/loads/${r.json.id}`, office, { status: 'delivered', deliveredAt: at(-20) });
    const ex = await call('POST', '/packets/export', office, { loadIds: [r.json.id] });
    expect(ex.status).toBe(201);
    const routesBefore = here.routes;
    const e = await call('PATCH', `/loads/${r.json.id}`, office, { stops: [{ city: 'Memphis, TN', type: 'pickup' }], pickupCity: 'Dallas, TX' });
    expect(e.status).toBe(200);
    expect(e.json).toMatchObject({ miles: 346, routedMiles: 346, milesLocked: true });
    expect(here.routes).toBe(routesBefore);
    expect((await call('POST', `/loads/${r.json.id}/miles`, office)).status).toBe(409);
    expect((await call('PATCH', `/loads/${r.json.id}`, office, { miles: 400 })).status).toBe(422);
  });

  // ---- 03 empty miles and all-in RPM
  test('empty miles come from the truck\'s previous delivery; RPM loaded and all-in', async () => {
    const prev = await book({ pickupCity: 'Atlanta, GA', deliveryCity: 'Dallas, TX', driverId, pickupAt: at(100), deliveryAt: at(110) });
    expect(prev.json.truckId).toBeTruthy(); // from the driver's truck
    const r = await book({ pickupCity: 'Memphis, TN', deliveryCity: 'Atlanta, GA', driverId, pickupAt: at(120), deliveryAt: at(130), rate: 2000 });
    expect(r.json).toMatchObject({ miles: 392, deadheadMiles: 452, deadheadFrom: 'Dallas, TX', truckId: prev.json.truckId });
    // Live RPM on Book a load (quote), as the rate is typed: no new map calls.
    const calls = here.routes + here.geocodes;
    for (const rate of [1800, 2000]) {
      const q = await call('POST', '/mileage/quote', office, { pickupCity: 'Memphis, TN', deliveryCity: 'Atlanta, GA', driverId, pickupAt: at(120), rate });
      expect(q.json).toMatchObject({ routedMiles: 392, deadheadMiles: 452, miles: 392 });
      if (rate === 2000) expect(q.json.rpm).toMatchObject({ loaded: 5.1, allIn: 2.37 });
    }
    expect(here.routes + here.geocodes).toBe(calls);
    // Outside the lookback window: blank, with a reason.
    const far = await book({ pickupCity: 'Memphis, TN', deliveryCity: 'Atlanta, GA', driverId, pickupAt: at(300), deliveryAt: at(310) });
    expect(far.json.deadheadMiles ?? null).toBeNull();
  });

  test('no driver: empty miles blank, "Assign a driver to see empty miles"', async () => {
    const q = await call('POST', '/mileage/quote', office, { pickupCity: 'Memphis, TN', deliveryCity: 'Atlanta, GA', pickupAt: at(120), rate: 2000 });
    expect(q.json.deadheadMiles).toBeNull();
    expect(q.json.deadheadNote).toBe('Assign a driver to see empty miles.');
  });

  test('drivers see trip miles but never the rate, RPM or where the miles came from', async () => {
    const s = await call('GET', '/snapshot', driverToken);
    const l = s.json.loads.find((x: any) => x.miles === 392);
    expect(l).toBeTruthy();
    for (const k of ['rate', 'routedMiles', 'rateConMiles', 'deadheadMiles', 'milesSource', 'routeHash']) expect(k in l).toBe(false);
    expect((await call('POST', '/mileage/quote', driverToken, { pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA' })).status).toBe(403);
    expect((await call('GET', '/reports/miles', driverToken)).status).toBe(403);
  });

  // ---- 04 weekly miles and RPM report
  test('miles report by truck, driver and broker; TONU left out; team load counted once; CSV with totals', async () => {
    const p2 = `7${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    const co = await call('POST', '/drivers', office, { name: 'Bo', phone: p2, pin: '654321' });
    const team = await book({ pickupCity: 'Houston, TX', deliveryCity: 'Dallas, TX', driverId, coDriverId: co.json.id, pickupAt: at(140), deliveryAt: at(150), rate: 1000 });
    expect(team.json.miles).toBe(239);
    const tonu = await book({ pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', driverId, pickupAt: at(160), deliveryAt: at(170), rate: 1500 });
    const a = await call('POST', `/loads/${tonu.json.id}/accessorials`, office, extraForm({ type: 'tonu', amountPaid: 250 }));
    expect(a.status).toBe(201);
    const from = at(90), to = at(200);
    const byDriver = await call('GET', `/reports/miles?group=driver&from=${from}&to=${to}`, office);
    expect(byDriver.status).toBe(200);
    const ana = byDriver.json.groups.find((g: any) => g.key === driverId);
    // Atlanta→Dallas 781, Memphis→Atlanta 392 (+452 empty), team Houston→Dallas 239 (+ empty from Atlanta, 789). TONU excluded.
    expect(ana).toMatchObject({ loads: 3, loadedMiles: 781 + 392 + 239, excluded: 1, revenue: 3500 + 2000 + 1000 });
    expect(ana.emptyMiles).toBe(452 + 789);
    expect(ana.rpm).toBe(Math.round((6500 / 1412) * 100) / 100);
    expect(ana.emptyPct).toBe(Math.round((1241 / 2653) * 1000) / 10);
    expect(byDriver.json.groups.find((g: any) => g.key === co.json.id)).toBeUndefined();
    const byTruck = await call('GET', `/reports/miles?group=truck&from=${from}&to=${to}`, office);
    expect(byTruck.json.groups[0]).toMatchObject({ label: 'Truck 9', loadedMiles: 1412 });
    const byBroker = await call('GET', `/reports/miles?group=broker&from=${from}&to=${to}`, office);
    expect(byBroker.json.groups[0].label).toBe('Bluewater Logistics');
    const csv = await call('GET', `/reports/miles/csv?group=truck&from=${from}&to=${to}`, office);
    const text = await (await fetch(csv.json.url)).text();
    const rowsOut = text.replace(/^﻿/, '').trim().split('\r\n');
    expect(rowsOut[0]).toStartWith('Load,Pickup date,From,To,Truck');
    expect(rowsOut.length).toBe(1 + 4 + 1); // header, 4 loads, totals
    expect(rowsOut.at(-1)).toStartWith('Total,');
    expect(rowsOut.at(-1)).toContain(',1412,1241,');
    expect(text).toContain('TONU / cancelled: not in totals');
  });

  test('settlements show loaded and empty miles per driver', async () => {
    const d = await book({ pickupCity: 'Houston, TX', deliveryCity: 'Atlanta, GA', driverId, pickupAt: at(-10), deliveryAt: at(-2), rate: 2500 });
    await call('PATCH', `/loads/${d.json.id}`, office, { status: 'delivered', deliveredAt: at(-2) });
    const s = await call('GET', `/reports/settlements?from=${at(-24)}&to=${at(1)}`, office);
    const me = s.json.drivers.find((x: any) => x.driverId === driverId);
    expect(me.loadedMiles).toBe(789);
    expect(me.items[0].miles).toBe(789);
    expect('emptyMiles' in me).toBe(true);
  });

  // ---- 05 truck profile
  test('truck profile: defaults labelled, saved in settings, sent to the provider, changes the routing hash, locked loads untouched', async () => {
    const s0 = (await call('GET', '/snapshot', office)).json.settings;
    expect(s0.truckProfile).toMatchObject({ heightCm: 411, grossWeightKg: 36287 });
    expect(s0.truckProfileDefaults).toContain('heightCm');
    const locked = await book({ pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA', miles: 790 });
    expect(locked.json.milesLocked).toBe(true);
    expect((await call('PATCH', '/settings', office, { truckProfile: { heightCm: 99 } })).status).toBe(422);
    const s1 = await call('PATCH', '/settings', office, { truckProfile: { heightCm: 380, grossWeightKg: 30000, hazmat: 'flammable' } });
    expect(s1.json.truckProfile).toMatchObject({ heightCm: 380, grossWeightKg: 30000, hazmat: 'flammable' });
    expect(s1.json.truckProfileDefaults).not.toContain('heightCm');
    const before = here.routes;
    const r = await book({ pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA' });
    expect(r.json.miles).toBe(781);
    expect(here.routes).toBe(before + 1); // new profile, new route
    expect(here.lastRoute.get('vehicle[height]')).toBe('380');
    expect(here.lastRoute.get('vehicle[grossWeight]')).toBe('30000');
    expect(here.lastRoute.get('vehicle[shippedHazardousGoods]')).toBe('flammable');
    const still = (await call('GET', '/snapshot', office)).json.loads.find((l: any) => l.id === locked.json.id);
    expect(still).toMatchObject({ miles: 790, milesSource: 'typed' });
  });

  // ---- trucks as records (shared with plans 12 and 13)
  test('trucks: the driver\'s truck text became a record; create, assign, deactivate', async () => {
    const t0 = await call('GET', '/trucks', office);
    const nine = t0.json.trucks.find((t: any) => t.unit === 'Truck 9');
    expect(nine.driverIds).toEqual([driverId]);
    expect((await call('POST', '/trucks', office, { unit: 'Truck 9' })).status).toBe(409);
    expect((await call('POST', '/trucks', office, { unit: 'T20', vin: 'BAD' })).status).toBe(422);
    const t = await call('POST', '/trucks', office, { unit: 'T20', vin: '1FUJGLDR5CLBP8834', plate: 'abc123', plateState: 'tx', heightCm: 400, driverId });
    expect(t.status).toBe(201);
    expect(t.json).toMatchObject({ unit: 'T20', vin: '1FUJGLDR5CLBP8834', plate: 'ABC123', fuelType: 'diesel', iftaQualified: true, heightCm: 400, driverIds: [driverId] });
    const snap = (await call('GET', '/snapshot', office)).json;
    expect(snap.drivers.find((d: any) => d.id === driverId).truck).toBe('T20');
    expect(snap.trucks.find((x: any) => x.unit === 'Truck 9').driverIds).toEqual([]);
    // New loads take the driver's current truck, and its own height.
    const l = await book({ pickupCity: 'Memphis, TN', deliveryCity: 'Nashville, TN', driverId });
    expect(l.json.truckId).toBe(t.json.id);
    expect(here.lastRoute.get('vehicle[height]')).toBe('400');
    // The old driver form still works.
    await call('PATCH', `/drivers/${driverId}`, office, { truck: 'Truck 9' });
    expect((await call('GET', '/trucks', office)).json.trucks.find((x: any) => x.unit === 'Truck 9').driverIds).toEqual([driverId]);
    const off = await call('PATCH', `/trucks/${t.json.id}`, office, { active: false });
    expect(off.json.active).toBe(false);
  });

  test('turned off for the company: booking behaves like before (typed miles only)', async () => {
    await call('PATCH', '/settings', office, { autoMiles: false });
    const before = here.routes + here.geocodes;
    const r = await book({ pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN' });
    expect(r.json.miles ?? null).toBeNull();
    expect(r.json.routedMiles ?? null).toBeNull();
    expect(here.routes + here.geocodes).toBe(before);
    await call('PATCH', '/settings', office, { autoMiles: true });
  });
});
