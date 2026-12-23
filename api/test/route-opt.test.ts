// Route optimization through the HTTP API, against a fake HERE (geocode, truck routes with tolls and alternatives,
// Matrix Routing v8), a fake Mapbox (static images) and a fake Expo push. Needs the API started with MILEAGE_PROVIDER=here
// and the fake URLs on FAKE_HERE_PORT / FAKE_MAPBOX_PORT / FAKE_EXPO_PORT (./dev.sh api + ./dev.sh test do that).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import catalog from '../pricing/catalog.json';
import { ownMapCaches } from './helpers';

// This file's fake map service answers in its own way: start from empty shared map caches (helpers.ts).
ownMapCaches();

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const rnd = () => Math.random().toString(36).slice(2, 8);
const phone = () => `8${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
const MI = 1609.344;
const r2 = (x: number) => Math.round(x * 100) / 100;

async function call(method: string, path: string, token = '', body?: unknown) {
  const res = await fetch(API + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}

// ---- places the fake geocoder knows (cities for long-haul loads, street addresses for the day routes)
const PLACES: Record<string, [number, number]> = {
  'dallas, tx': [32.7767, -96.797], 'houston, tx': [29.7604, -95.3698], 'austin, tx': [30.2672, -97.7431], 'san antonio, tx': [29.4241, -98.4936],
  'waco, tx': [31.5493, -97.1467], 'fort worth, tx': [32.7555, -97.3308], 'tyler, tx': [32.3513, -95.3011],
  '500 yard rd, dallas, tx 75207': [32.7831, -96.8253],
  '100 elm st, dallas, tx 75201': [32.7810, -96.7990], '2200 ross ave, dallas, tx 75201': [32.7880, -96.7980], '300 n akard st, dallas, tx 75201': [32.7830, -96.8000],
  '4000 belt line rd, addison, tx 75001': [32.9530, -96.8370], '1500 marilla st, dallas, tx 75201': [32.7760, -96.7970], '700 n pearl st, dallas, tx 75201': [32.7870, -96.7970],
  '2000 e lamar blvd, arlington, tx 76006': [32.7570, -97.0830], '6000 legacy dr, plano, tx 75024': [33.0750, -96.8240], '3000 n main st, fort worth, tx 76164': [32.7900, -97.3480],
  '1000 w airport fwy, irving, tx 75062': [32.8380, -96.9630], '8000 forest ln, dallas, tx 75243': [32.9090, -96.7500], '400 s houston st, dallas, tx 75202': [32.7770, -96.8080],
};
const haversine = (a: [number, number], b: [number, number]) => {
  const R = 6371000, rad = Math.PI / 180;
  const h = Math.sin(((b[0] - a[0]) * rad) / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(((b[1] - a[1]) * rad) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
/** The fake's road: straight line × 1.25 at 60 mph. */
const road = (a: [number, number], b: [number, number]) => ({ m: Math.round(haversine(a, b) * 1.25), s: Math.round((haversine(a, b) * 1.25) / 26.8224) });
const BLOCKED: [number, number] = [21.3069, -157.8583]; // Honolulu: no truck route from the mainland
const here = { matrix: 0, routes: 0, tollRoutes: 0, geocodes: 0, down: false, lastMatrix: null as any, lastRoute: new URLSearchParams() };
const parseLl = (s: string) => s.split('!')[0].split(',').map(Number) as [number, number];
const fakeHere = Bun.serve({
  port: Number(Bun.env.FAKE_HERE_PORT ?? 4121),
  async fetch(req) {
    const u = new URL(req.url);
    if (u.searchParams.get('apiKey') !== 'here_test_x') return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (here.down) return new Response('down', { status: 503 });
    if (u.pathname === '/geocode') {
      here.geocodes++;
      const hit = PLACES[(u.searchParams.get('q') ?? '').toLowerCase()];
      return Response.json({ items: hit ? [{ title: 'x', position: { lat: hit[0], lng: hit[1] }, address: { label: u.searchParams.get('q') } }] : [] });
    }
    if (u.pathname === '/matrix' && req.method === 'POST') {
      here.matrix++;
      const b = (await req.json()) as any;
      here.lastMatrix = { ...b, async: u.searchParams.get('async') };
      if (b.transportMode !== 'truck') return Response.json({ title: 'Malformed' }, { status: 400 });
      const times: number[] = [], dists: number[] = [], errs: number[] = [];
      for (const o of b.origins) for (const d of b.destinations) {
        const blocked = [o, d].some((p: any) => Math.abs(p.lat - BLOCKED[0]) < 1e-3) && !(o.lat === d.lat && o.lng === d.lng);
        const r = road([o.lat, o.lng], [d.lat, d.lng]);
        times.push(blocked ? 0 : r.s); dists.push(blocked ? 0 : r.m); errs.push(blocked ? 3 : 0);
      }
      return Response.json({ matrixId: 'm1', matrix: { numOrigins: b.origins.length, numDestinations: b.destinations.length, travelTimes: times, distances: dists, errorCodes: errs }, regionDefinition: b.regionDefinition });
    }
    if (u.pathname === '/routes') {
      here.routes++;
      here.lastRoute = u.searchParams;
      if (u.searchParams.get('transportMode') !== 'truck') return Response.json({ title: 'Malformed' }, { status: 400 });
      const pts = [u.searchParams.get('origin')!, ...u.searchParams.getAll('via'), u.searchParams.get('destination')!].map(parseLl);
      let L = 0;
      for (let i = 1; i < pts.length; i++) L += road(pts[i - 1], pts[i]).m;
      const D = L / 26.8224;
      const tolls = (u.searchParams.get('return') ?? '').includes('tolls');
      if (!tolls) return Response.json({ routes: [{ id: 'r', sections: [{ summary: { length: L, duration: D } }] }] });
      here.tollRoutes++;
      const sec = (len: number, dur: number, items: number[][]) => ({ summary: { length: Math.round(len), duration: Math.round(dur) }, tolls: items.map((fares, k) => ({ tollSystem: `Tollway ${k + 1}`, countryCode: 'USA', fares: fares.map((v) => ({ id: 'f', name: 'fare', price: { type: 'value', currency: 'USD', value: v } })) })) });
      const mode = u.searchParams.get('routingMode');
      if (u.searchParams.get('avoid[features]') === 'tollRoad') return Response.json({ routes: [{ id: 'nt', sections: [sec(L * 1.1, D * 1.12, [])] }] });
      if (mode === 'short') return Response.json({ routes: [{ id: 'sh', sections: [sec(L * 0.95, D * 1.15, [[3]])] }] });
      // fastest: a toll road (two tolls; the first can be paid two ways: 14.00 cash or 11.50 transponder) + one alternative
      return Response.json({ routes: [{ id: 'f', sections: [sec(L, D * 0.9, [[14, 11.5], [6.25]])] }, { id: 'a', sections: [sec(L * 1.08, D * 1.04 * 0.9, [])] }] });
    }
    return new Response('?', { status: 404 });
  },
});
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const mapbox = { images: [] as string[] };
const fakeMapbox = Bun.serve({
  port: Number(Bun.env.FAKE_MAPBOX_PORT ?? 4718),
  fetch(req) {
    const u = new URL(req.url);
    if (u.searchParams.get('access_token') !== 'sk.test_x') return Response.json({ message: 'Not Authorized' }, { status: 401 });
    if (u.pathname.startsWith('/styles/v1/')) { mapbox.images.push(decodeURIComponent(u.pathname)); return new Response(PNG, { headers: { 'content-type': 'image/png' } }); }
    return new Response('?', { status: 404 });
  },
});
const pushes: { to: string; title?: string; body?: string; data?: any }[] = [];
const fakeExpo = Bun.serve({
  port: Number(Bun.env.FAKE_EXPO_PORT ?? 4112),
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/--/api/v2/push/send') {
      const msgs = (await req.json()) as any[];
      pushes.push(...msgs);
      return Response.json({ data: msgs.map(() => ({ status: 'ok', id: `tk-${rnd()}` })) });
    }
    if (path === '/--/api/v2/push/getReceipts') return Response.json({ data: {} });
    return new Response('?', { status: 404 });
  },
});
afterAll(async () => { fakeHere.stop(true); fakeMapbox.stop(true); fakeExpo.stop(true); await db.close(); });

const health: any = await fetch(API + '/health').then((r) => r.json()).catch(() => ({}));
const ready = health?.mileage?.provider === 'here' && health?.routing?.matrix === 'here';
if (!ready) console.warn('route-opt.test: API not started with MILEAGE_PROVIDER=here and the fake HERE URLs; skipping the HTTP part.');

test('catalog: route_optimization is live on Fleet, Pro and Enterprise (not Solo)', () => {
  expect((catalog.features as any).route_optimization.status).toBe('live');
  const on = catalog.plans.filter((p) => p.features.includes('route_optimization')).map((p) => p.key);
  for (const k of ['fleet', 'pro', 'enterprise']) expect(on).toContain(k);
  expect(on).not.toContain('solo');
});

describe.skipIf(!ready)('route optimization', () => {
  let office = '', companyId = '';
  const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  const at = (hhmm: string, dayIso = tomorrow) => new Date(`${dayIso}T${hhmm}:00-06:00`).toISOString(); // company time zone: Chicago (CST in December)
  const book = (b: Record<string, unknown>) => call('POST', '/loads', office, { loadNumber: `RO-${rnd()}`, rate: 2500, pickupAt: at('08:00'), deliveryAt: at('20:00', new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10)), ...b });
  async function driver(name: string, truck: string) {
    const p = phone();
    const d = await call('POST', '/drivers', office, { name, phone: p, pin: '654321', truck });
    const token = (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token;
    await call('POST', '/me/push-devices', token, { token: `ExponentPushToken[ro${rnd()}${rnd()}]`, platform: 'ios', appVersion: '1.0.0', lang: 'en' });
    return { id: d.json.id as string, token };
  }

  beforeAll(async () => {
    await db`delete from route_matrix_cache`;
    await db`delete from route_cost_cache`;
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Routes ${rnd()} (safe to delete)`, name: 'Owner', email: `routes-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    office = r.json.token;
    companyId = JSON.parse(atob(office.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid;
  });

  // ---------------------------------------------------------------- matrix
  test('health reports the matrix and tolls through HERE', () => {
    expect(health.routing).toEqual({ matrix: 'here', tolls: true });
  });

  test('matrix: truck mode with the routing profile, costed, then cached (no second call)', async () => {
    const pts = [PLACES['dallas, tx'], PLACES['houston, tx'], PLACES['san antonio, tx']].map(([lat, lng]) => ({ lat, lng }));
    const before = here.matrix;
    const a = await call('POST', '/routing/matrix', office, { points: pts });
    expect(a.status).toBe(200);
    expect(a.json.source).toBe('here');
    expect(here.matrix).toBe(before + 1);
    expect(here.lastMatrix).toMatchObject({ transportMode: 'truck', routingMode: 'fast', async: 'false', vehicle: { height: 411, grossWeight: 36287, axleCount: 5 } });
    expect(here.lastMatrix.matrixAttributes).toEqual(['travelTimes', 'distances']);
    // Long-haul points don't fit a 400 km circle: flexible ("world") mode
    expect(here.lastMatrix.regionDefinition).toEqual({ type: 'world' });
    const dw = road(PLACES['dallas, tx'], PLACES['houston, tx']);
    expect(a.json.seconds[0][1]).toBe(dw.s);
    expect(a.json.meters[0][1]).toBe(dw.m);
    expect(a.json.seconds[1][1]).toBe(0);
    const [cost] = await db`select count(*)::int as n from usage_costs where "companyId" = ${companyId} and kind = 'here_matrix'`;
    expect(cost.n).toBe(1);
    const b = await call('POST', '/routing/matrix', office, { points: pts });
    expect(b.json).toEqual(a.json);
    expect(here.matrix).toBe(before + 1);
  });

  test('matrix: local points use region mode; a point with no truck route comes back empty', async () => {
    const pts = [PLACES['100 elm st, dallas, tx 75201'], PLACES['6000 legacy dr, plano, tx 75024'], BLOCKED].map(([lat, lng]) => ({ lat, lng }));
    const a = await call('POST', '/routing/matrix', office, { points: pts.slice(0, 2) });
    expect(here.lastMatrix.regionDefinition.type).toBe('autoCircle');
    expect(a.json.source).toBe('here');
    const c = await call('POST', '/routing/matrix', office, { points: pts });
    expect(c.json.seconds[0][2]).toBeNull();
    expect(c.json.seconds[2][0]).toBeNull();
    expect(c.json.seconds[0][1]).toBeGreaterThan(0);
  });

  test('matrix: HERE down → straight line × 1.2 at 50 mph, labelled estimate', async () => {
    here.down = true;
    try {
      const pts = [PLACES['tyler, tx'], PLACES['fort worth, tx']].map(([lat, lng]) => ({ lat, lng }));
      const r = await call('POST', '/routing/matrix', office, { points: pts });
      expect(r.json.source).toBe('estimate');
      expect(r.json.estimated).toBe(2);
      expect(r.json.note).toContain('estimate');
      const m = Math.round(haversine(PLACES['tyler, tx'], PLACES['fort worth, tx']) * 1.2);
      expect(Math.abs(r.json.meters[0][1] - m)).toBeLessThanOrEqual(m * 0.002);
      expect(Math.abs(r.json.seconds[0][1] - Math.round(m / ((50 * MI) / 3600)))).toBeLessThanOrEqual(30);
    } finally {
      here.down = false;
    }
    // estimates are not cached: next time HERE answers
    const pts = [PLACES['tyler, tx'], PLACES['fort worth, tx']].map(([lat, lng]) => ({ lat, lng }));
    expect((await call('POST', '/routing/matrix', office, { points: pts })).json.source).toBe('here');
  });

  // ---------------------------------------------------------------- fuel and tolls
  let costLoad = '';
  test('route cost: fuel from the 30-day average fuel price, HERE tolls (cheapest fare), cheapest route within the tolerance', async () => {
    // 100 gal at $4.00 + 50 gal at $3.70 → $3.90/gal. A rejected and an old purchase don't count.
    for (const [gal, ppg, days, status] of [[100, 4, 2, 'confirmed'], [50, 3.7, 5, 'new'], [80, 9, 3, 'rejected'], [80, 9, 60, 'confirmed']] as const)
      await db`insert into fuel_purchases (id, "companyId", "purchasedAt", gallons, "pricePerGallon", "totalAmount", "fuelType", source, status)
        values (${`fp_${rnd()}${rnd()}`}, ${companyId}, ${new Date(Date.now() - days * 864e5)}, ${gal}, ${ppg}, ${gal * ppg}, 'diesel', 'typed', ${status})`;
    const l = await book({ pickupCity: 'Dallas, TX', deliveryCity: 'Houston, TX' });
    expect(l.status).toBe(201);
    costLoad = l.json.id;
    const tollsBefore = here.tollRoutes;
    const r = await call('GET', `/loads/${costLoad}/route-cost`, office);
    expect(r.status).toBe(200);
    expect(here.tollRoutes - tollsBefore).toBe(3); // fastest (+ alternative), shortest, no toll roads
    expect(here.lastRoute.get('return')).toBe('summary,tolls');
    expect(r.json).toMatchObject({ source: 'here', mpg: 6.5, fuelPrice: 3.9, fuelPriceSource: 'purchases', tolerancePct: 10 });
    const by = (label: string) => r.json.options.find((o: any) => o.label === label);
    const fast = by('Fastest');
    expect(fast.tolls).toBe(17.75); // 11.50 (transponder, cheaper than 14.00 cash) + 6.25
    expect(fast.tollList).toEqual([{ name: 'Tollway 1', amount: 11.5 }, { name: 'Tollway 2', amount: 6.25 }]);
    for (const o of r.json.options) {
      expect(o.fuel).toBe(r2((o.meters / MI / 6.5) * 3.9));
      expect(o.total).toBe(r2(o.fuel + (o.tolls ?? 0) + o.driver));
    }
    expect(by('Shortest').tolls).toBe(3);
    expect(by('No toll roads').tolls).toBe(0);
    // Within 10% of the fastest: fastest and the toll-free alternative (4% slower). The alternative's extra fuel is less than the tolls.
    const picked = r.json.options[r.json.picked];
    expect(picked.label).toBe('Other route');
    expect(picked.tags).toContain('picked');
    expect(fast.tags).toContain('fastest');
    // Cached: no new HERE calls.
    await call('GET', `/loads/${costLoad}/route-cost`, office);
    expect(here.tollRoutes - tollsBefore).toBe(3);
  });

  test('route cost: a tight tolerance keeps the fastest; driver cost per hour and truck MPG count', async () => {
    expect((await call('PUT', '/routing/settings', office, { timeTolerancePct: 2, driverCostPerHour: 30 })).status).toBe(200);
    const r = await call('GET', `/loads/${costLoad}/route-cost`, office);
    const picked = r.json.options[r.json.picked];
    expect(picked.label).toBe('Fastest');
    expect(picked.driver).toBe(r2((picked.seconds / 3600) * 30));
    // truck MPG 8: fuel follows
    const t = await call('POST', '/trucks', office, { unit: `MPG-${rnd()}` });
    expect((await call('PATCH', `/routing/trucks/${t.json.id}`, office, { mpg: 8 })).json.mpg).toBe(8);
    await call('PATCH', `/loads/${costLoad}`, office, { truckId: t.json.id });
    const r8 = await call('GET', `/loads/${costLoad}/route-cost`, office);
    expect(r8.json.mpg).toBe(8);
    for (const o of r8.json.options) expect(o.fuel).toBe(r2((o.meters / MI / 8) * 3.9));
    expect((await call('PATCH', `/routing/trucks/${t.json.id}`, office, { mpg: 99 })).status).toBe(422);
    await call('PUT', '/routing/settings', office, { timeTolerancePct: 10, driverCostPerHour: 0 });
  });

  // ---------------------------------------------------------------- stop order on a load
  let multi = '', d1 = { id: '', token: '' };
  test('optimize stop order: preview shows current vs optimized miles, time, cost and late appointments', async () => {
    d1 = await driver('Rosa', `Truck ${rnd()}`);
    // Dallas pickup, then Houston, San Antonio, Waco, ending in Austin: a zig-zag. Waco has an early appointment.
    const l = await book({
      pickupCity: 'Dallas, TX', deliveryCity: 'Austin, TX', driverId: d1.id,
      stops: [{ city: 'Houston, TX', type: 'delivery' }, { city: 'San Antonio, TX', type: 'delivery' }, { city: 'Waco, TX', type: 'delivery', at: at('11:00') }],
    });
    multi = l.json.id;
    const p = await call('POST', `/loads/${multi}/stop-order/preview`, office, {});
    expect(p.status).toBe(200);
    expect(p.json.source).toBe('here');
    expect(p.json.exact).toBe(true);
    expect(p.json.changed).toBe(true);
    expect(p.json.order[0]).toBe('pickup'); // first stop kept
    expect(p.json.order.slice(1, 2)).toEqual(['s2']); // Waco first: on the way, and its appointment
    expect(p.json.optimized.miles).toBeLessThan(p.json.current.miles);
    expect(p.json.optimized.driveMin).toBeLessThan(p.json.current.driveMin);
    expect(p.json.optimized.cost).toBeLessThan(p.json.current.cost);
    expect(p.json.current.problems.some((x: string) => x.includes('Waco') && x.includes('late'))).toBe(true);
    expect(p.json.optimized.problems).toEqual([]);
    expect(p.json.savings.miles).toBe(p.json.current.miles - p.json.optimized.miles);
    expect(p.json.needsConfirm).toBe(false);
  });

  test('apply: the load gets the new order through the normal edit (miles re-routed, driver told)', async () => {
    const p = await call('POST', `/loads/${multi}/stop-order/preview`, office, {});
    const before = (await db`select miles from loads where id = ${multi}`)[0].miles;
    const n0 = pushes.length;
    const a = await call('POST', `/loads/${multi}/stop-order/apply`, office, { order: p.json.order });
    expect(a.status).toBe(200);
    expect(a.json.changed).toBe(true);
    const cities = [a.json.load.pickupCity, ...a.json.load.stops.map((s: any) => s.city), a.json.load.deliveryCity];
    expect(cities).toEqual(p.json.optimized.stops.map((s: any) => s.city));
    expect(a.json.load.stops.find((s: any) => s.city === 'Waco, TX').at).toBe(at('11:00'));
    expect(a.json.load.miles).toBeLessThan(before);
    // the driver's push: stops changed
    for (let i = 0; i < 40 && pushes.length === n0; i++) await Bun.sleep(50);
    expect(pushes.length).toBeGreaterThan(n0);
    // applying the same order again changes nothing
    const again = await call('POST', `/loads/${multi}/stop-order/preview`, office, {});
    expect(again.json.changed).toBe(false);
  });

  test('apply rules: every stop once, pickup first, delivery last', async () => {
    const keys = (await call('POST', `/loads/${multi}/stop-order/preview`, office, {})).json.order as string[];
    expect((await call('POST', `/loads/${multi}/stop-order/apply`, office, { order: keys.slice(1) })).status).toBe(422);
    expect((await call('POST', `/loads/${multi}/stop-order/apply`, office, { order: [keys[0], keys[0], ...keys.slice(2)] })).status).toBe(422);
    const lastFirst = [keys[keys.length - 1], ...keys.slice(0, -1)];
    const r = await call('POST', `/loads/${multi}/stop-order/apply`, office, { order: lastFirst });
    expect(r.status).toBe(422);
    expect(r.json.error).toContain('first stop');
  });

  test('apply rules: a load on the road needs a confirm; stops already reached stay put; delivered loads never change', async () => {
    const l = await book({ pickupCity: 'Dallas, TX', deliveryCity: 'Austin, TX', driverId: d1.id, stops: [{ city: 'Houston, TX', type: 'delivery' }, { city: 'Waco, TX', type: 'delivery' }] });
    const id = l.json.id;
    await call('PATCH', `/loads/${id}`, d1.token, { status: 'in_transit' });
    const p = await call('POST', `/loads/${id}/stop-order/preview`, office, {});
    expect(p.status).toBe(200);
    expect(p.json.needsConfirm).toBe(true);
    expect(p.json.current.stops[0]).toMatchObject({ key: 'pickup', locked: true });
    const order = ['pickup', 's1', 's0', 'delivery'];
    const no = await call('POST', `/loads/${id}/stop-order/apply`, office, { order });
    expect(no.status).toBe(409);
    expect(no.json.needsConfirm).toBe(true);
    // The truck reached Houston (stop index 1): it can't move any more.
    await db`insert into stop_events (id, "companyId", "loadId", "stopIndex", kind, at, source) values (${`se_${rnd()}`}, ${companyId}, ${id}, 1, 'arrive', now(), 'eld')`;
    const moved = await call('POST', `/loads/${id}/stop-order/apply`, office, { order, confirm: true });
    expect(moved.status).toBe(422);
    expect(moved.json.error).toContain('Houston');
    await db`delete from stop_events where "loadId" = ${id}`;
    const yes = await call('POST', `/loads/${id}/stop-order/apply`, office, { order, confirm: true });
    expect(yes.status).toBe(200);
    expect(yes.json.load.stops.map((s: any) => s.city)).toEqual(['Waco, TX', 'Houston, TX']);
    expect(yes.json.load.deliveryCity).toBe('Austin, TX');
    await call('PATCH', `/loads/${id}`, d1.token, { status: 'delivered' });
    expect((await call('POST', `/loads/${id}/stop-order/preview`, office, {})).status).toBe(409);
    expect((await call('POST', `/loads/${id}/stop-order/apply`, office, { order: ['pickup', 's0', 'delivery'], confirm: true })).status).toBe(409);
  });

  // ---------------------------------------------------------------- daily routes
  let trucks: any[] = [], plan: any = null, d2 = { id: '', token: '' }, d3 = { id: '', token: '' };
  test('Routes: the day shows trucks with a driver, where they start, and the day\'s local loads', async () => {
    const s = await call('PUT', '/routing/settings', office, { yardAddress: '500 Yard Rd, Dallas, TX 75207', shiftStart: '07:00', shiftEnd: '19:00', returnToYard: true, serviceMin: 20 });
    expect(s.status).toBe(200);
    expect(s.json.settings.yardLat).toBeCloseTo(32.7831, 3);
    d2 = await driver('Luis', `R1-${rnd()}`);
    d3 = await driver('Mae', `R2-${rnd()}`);
    const v = await call('GET', `/routing/day?day=${tomorrow}`, office);
    expect(v.status).toBe(200);
    trucks = v.json.trucks.filter((t: any) => t.driverId === d2.id || t.driverId === d3.id);
    expect(trucks.length).toBe(2);
    for (const t of trucks) {
      expect(t.ready).toBe(true);
      expect(t.start.label).toBe('Yard');
      expect((await call('PATCH', `/routing/trucks/${t.id}`, office, { capacityPallets: 12 })).status).toBe(200);
    }
    const bad = await call('GET', '/routing/day?day=tomorrow', office);
    expect(bad.status).toBe(422);
  });

  const CSV = [
    'name,address,from,to,pallets,service',
    'Elm Deli,"100 Elm St, Dallas, TX 75201",08:00,11:00,2,15',
    'Ross Market,"2200 Ross Ave, Dallas, TX 75201",,,3,',
    'Akard Cafe,"300 N Akard St, Dallas, TX 75201",13:00,15:00,1,',
    'Addison Foods,"4000 Belt Line Rd, Addison, TX 75001",,,4,',
    'Marilla Bistro,"1500 Marilla St, Dallas, TX 75201",9:30 am,12:00,2,',
    'Pearl Grocer,"700 N Pearl St, Dallas, TX 75201",,,2,',
    'Arlington Mart,"2000 E Lamar Blvd, Arlington, TX 76006",10:00,16:00,3,',
    'Legacy Kitchen,"6000 Legacy Dr, Plano, TX 75024",,,2,',
    'Northside,"3000 N Main St, Fort Worth, TX 76164",,,1,',
    'Big Order,"1000 W Airport Fwy, Irving, TX 75062",,,30,',
    'Nowhere Inc,"1 Nowhere Rd, Atlantis, ZZ 00000",,,1,',
  ].join('\n');

  test('CSV check: stops and plain problems per line', async () => {
    const r = await call('POST', '/routing/csv', office, { csv: CSV + '\nBad Time,"400 S Houston St, Dallas, TX 75202",25:00,,1,' });
    expect(r.json.stops.length).toBe(11);
    expect(r.json.stops[4]).toMatchObject({ name: 'Marilla Bistro', windowStart: '09:30', windowEnd: '12:00', pallets: 2 });
    expect(r.json.problems).toEqual(['Line 13: "25:00" is not a time.']);
    expect((await call('POST', '/routing/csv', office, { csv: 'who,where\nx,y' })).json.problems[0]).toContain('address');
  });

  test('Optimize: per-truck routes inside windows and capacity, unassigned stops with reasons, map pictures', async () => {
    const r = await call('POST', '/routing/plans', office, { day: tomorrow, csv: CSV, truckIds: trucks.map((t) => t.id) });
    expect(r.status).toBe(201);
    plan = r.json;
    expect(plan.source).toBe('here');
    const reasons = Object.fromEntries(plan.unassigned.map((u: any) => [u.label.split(',')[0], u.reason]));
    expect(reasons).toEqual({ 'Big Order': 'capacity', 'Nowhere Inc': 'not_found' });
    const placed = plan.routes.flatMap((x: any) => x.stops);
    expect(placed.length).toBe(9);
    for (const rt of plan.routes) {
      expect(rt.load.pallets).toBeLessThanOrEqual(12);
      expect(Date.parse(rt.endAt)).toBeLessThanOrEqual(Date.parse(at('19:00')));
      for (const s of rt.stops) if (s.windowEnd) expect(Date.parse(s.eta)).toBeLessThanOrEqual(Date.parse(s.windowEnd));
      expect(rt.returnsToYard).toBe(true);
      if (rt.stops.length) expect(Math.abs(rt.fuel - rt.gallons * 3.9)).toBeLessThan(0.3);
    }
    expect(plan.searchMs).toBeLessThan(2000);
    const used = plan.routes.find((x: any) => x.stops.length);
    const img = await fetch(used.mapUrl);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(mapbox.images.at(-1)).toContain('pin-s-1+');
    expect(mapbox.images.at(-1)).toContain('path-3+');
    expect((await fetch(plan.mapUrl)).status).toBe(200);
    expect((await fetch(used.mapUrl.replace(/sig=[^&]+/, 'sig=forged'))).status).toBe(403);
    // the plan can be read back
    expect((await call('GET', `/routing/plans/${plan.id}`, office)).json.routes.length).toBe(2);
  });

  test('Create loads: needs a rate for address stops; then books one load per truck route and the drivers get the push', async () => {
    const no = await call('POST', `/routing/plans/${plan.id}/commit`, office, {});
    expect(no.status).toBe(422);
    expect(no.json.error).toContain('rate');
    const n0 = pushes.length;
    const routes = plan.routes.filter((x: any) => x.stops.length).map((x: any) => ({ truckId: x.truckId, rate: 900 }));
    const ok = await call('POST', `/routing/plans/${plan.id}/commit`, office, { routes });
    expect(ok.status).toBe(200);
    expect(ok.json.failed).toEqual([]);
    expect(ok.json.created.length).toBe(routes.length);
    for (const lid of ok.json.created) {
      const [l] = await db`select * from loads where id = ${lid}`;
      const rt = plan.routes.find((x: any) => x.truckId === l.truckId);
      expect(l.driverId).toBe(rt.driverId);
      expect(Number(l.rate)).toBe(900);
      const stops = typeof l.stops === 'string' ? JSON.parse(l.stops) : l.stops;
      expect(stops.length + 1).toBe(rt.stops.length); // drops in the stops, the last one is the delivery
      expect(l.pickupFacilityId).toBeTruthy(); // the yard
      expect(l.deliveryFacilityId).toBeTruthy();
    }
    for (let i = 0; i < 40 && pushes.length < n0 + routes.length; i++) await Bun.sleep(50);
    expect(pushes.length).toBeGreaterThanOrEqual(n0 + routes.length);
    expect((await call('POST', `/routing/plans/${plan.id}/commit`, office, { routes })).status).toBe(409);
  });

  test('Routes from the day\'s loads: pickup before drop on one truck; Create loads assigns them', async () => {
    const mk = (from: string, to: string) => book({ pickupCity: from, deliveryCity: to, pickupAt: at('08:00'), deliveryAt: at('17:00') });
    const a = await mk('Dallas, TX', 'Fort Worth, TX'), b = await mk('Fort Worth, TX', 'Dallas, TX');
    const v = await call('GET', `/routing/day?day=${tomorrow}`, office);
    const cand = v.json.candidates.filter((c: any) => [a.json.id, b.json.id].includes(c.loadId));
    expect(cand.length).toBe(2);
    expect(cand.every((c: any) => c.local)).toBe(true);
    const p = await call('POST', '/routing/plans', office, { day: tomorrow, loadIds: [a.json.id, b.json.id], truckIds: trucks.map((t) => t.id) });
    expect(p.status).toBe(201);
    expect(p.json.unassigned).toEqual([]);
    for (const rt of p.json.routes)
      for (const s of rt.stops.filter((x: any) => x.kind === 'pickup')) {
        const drop = rt.stops.findIndex((x: any) => x.loadId === s.loadId && x.kind === 'drop');
        expect(drop).toBeGreaterThan(rt.stops.indexOf(s));
      }
    const c = await call('POST', `/routing/plans/${p.json.id}/commit`, office, {});
    expect(c.status).toBe(200);
    expect(c.json.assigned.sort()).toEqual([a.json.id, b.json.id].sort());
    const [la] = await db`select "driverId", "truckId", status from loads where id = ${a.json.id}`;
    const rt = p.json.routes.find((x: any) => x.stops.some((s: any) => s.loadId === a.json.id));
    expect(la).toMatchObject({ driverId: rt.driverId, truckId: rt.truckId, status: 'booked' });
  });

  test('settings: plain errors for bad values', async () => {
    expect((await call('PUT', '/routing/settings', office, { mpg: 0 })).status).toBe(422);
    expect((await call('PUT', '/routing/settings', office, { shiftStart: '7am' })).json.error).toContain('07:00');
    expect((await call('PUT', '/routing/settings', office, { hosMode: 'maybe' })).status).toBe(422);
    const g = await call('GET', '/routing/settings', office);
    expect(g.json.settings).toMatchObject({ mpg: 6.5, serviceMin: 20, shiftStart: '07:00', returnToYard: true });
    expect(g.json.fuelPrice).toMatchObject({ price: 3.9, source: 'purchases' });
  });
});
