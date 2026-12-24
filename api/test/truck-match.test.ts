// Truck match ("best truck for each load"): the hours rule and the assignment solve as pure functions, then over HTTP
// against fake HERE (truck routing), fake Geotab (positions and hours left) and fake Expo push: ranking with reasons,
// disqualifications, the board hint, fleet-wide suggestions with conflicts, applying through the load PATCH (push
// sent, pay prefilled, overlap refused) and the estimate fallback when HERE is down.
// Needs the API started like `./dev.sh api` (MILEAGE_PROVIDER=here, Geotab and Expo pointed at the fakes:
// FAKE_HERE_PORT, FAKE_ELD_PORT, FAKE_EXPO_PORT).
import { afterAll, describe, expect, test } from 'bun:test';
import { dayIn } from '../src/dispatch';
import { drive, freshDay, hosFrom, hungarian, INFEASIBLE, Legs, rest, scoreDriver, type World } from '../src/match';
import { ownMapCaches } from './helpers';

// This file's fake map service answers in its own way: start from empty shared map caches (helpers.ts).
ownMapCaches();

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const rnd = () => Math.random().toString(36).slice(2, 8);
const phone = () => `8${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
const MIN = 60_000, H = 3600_000;

async function call(method: string, path: string, token = '', body?: unknown) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}

// ---------------------------------------------------------------- pure: the hours rule

describe('hours rule', () => {
  const T = Date.parse('2026-03-02T12:00:00Z');
  test('drives straight when the day has room; 30-minute break after 8 hours', () => {
    const r = drive(T, freshDay(), 300);
    expect(r).toMatchObject({ ok: true, resets: 0 });
    expect(r.t).toBe(T + 300 * MIN);
    expect(r.s).toMatchObject({ drive: 360, shift: 540, cycle: 4200 - 300 });
    const long = drive(T, freshDay(), 600); // 8 h, a 30-minute break, 2 h
    expect(long.t).toBe(T + 630 * MIN);
    expect(long.resets).toBe(0);
  });
  test('a 10-hour break when the 11-hour drive or 14-hour shift runs out', () => {
    const r = drive(T, { drive: 60, shift: 120, cycle: 3000, sinceBreak: 0 }, 180); // 1 h, 10 h break, 2 h
    expect(r).toMatchObject({ ok: true, resets: 1 });
    expect(r.t).toBe(T + (60 + 600 + 120) * MIN);
    const shiftShort = drive(T, { drive: 600, shift: 30, cycle: 3000, sinceBreak: 0 }, 60);
    expect(shiftShort.t).toBe(T + (30 + 600 + 30) * MIN);
  });
  test('the 70-hour cycle running out is a fail (no 34-hour restart)', () => {
    expect(drive(T, { drive: 660, shift: 840, cycle: 100, sinceBreak: 0 }, 120).ok).toBe(false);
    expect(drive(T, { drive: 660, shift: 840, cycle: 120, sinceBreak: 0 }, 120).ok).toBe(true);
  });
  test('waiting 10 hours is a reset; shorter waits use the shift; ELD gaps become a fresh day', () => {
    expect(rest({ drive: 10, shift: 20, cycle: 500, sinceBreak: 400 }, 600)).toEqual({ drive: 660, shift: 840, cycle: 500, sinceBreak: 0 });
    expect(rest({ drive: 100, shift: 300, cycle: 500, sinceBreak: 400 }, 45)).toEqual({ drive: 100, shift: 255, cycle: 500, sinceBreak: 0 });
    expect(hosFrom(null)).toEqual(freshDay());
    expect(hosFrom({ driveMin: 300, shiftMin: null, cycleMin: 900 })).toEqual({ drive: 300, shift: 840, cycle: 900, sinceBreak: 360 });
  });
});

describe('assignment solve', () => {
  test('Hungarian picks the cheapest one-to-one plan, and leaves rows with only infeasible columns', () => {
    expect(hungarian([[4, 1, 3], [2, 0, 5], [3, 2, 2]])).toEqual([1, 0, 2]);
    // Greedy would give load 0 the 10-mile driver and load 1 the 100-mile one (110); the solve finds 20 + 30.
    expect(hungarian([[10, 20], [30, 100]])).toEqual([1, 0]);
    // More loads than drivers: one load gets no column; 5 + 2 beats 1 + infeasible.
    expect(hungarian([[5, INFEASIBLE], [INFEASIBLE, INFEASIBLE], [1, 2]])).toEqual([0, -1, 1]);
  });
});

// ---------------------------------------------------------------- pure-ish: one driver, one load, appointment edges

describe('appointment and hours edges (estimate legs, no routing provider in this process)', () => {
  const now = Date.parse('2026-03-02T12:00:00Z');
  const DALLAS = { lat: 32.7767, lng: -96.797 };
  const world = (clock: any, seen = DALLAS): World => ({
    companyId: 'co_test', now, settings: {}, profile: { heightCm: 411, grossWeightKg: 36287, axleCount: 5, hazmat: '' },
    drivers: [{ id: 'd1', name: 'Dee', active: true, truckId: 't1' }],
    trucks: new Map([['t1', { id: 't1', unit: 'Truck 1', active: true, equipment: 'van', heightCm: null, hazmat: null, grossWeightKg: null, axleCount: null }]]),
    loads: [], clocks: new Map(clock ? [['d1', { ...clock, asOf: new Date(now).toISOString() }]] : []), hoursError: null, eldConnected: !!clock,
    truckSeen: new Map([['t1', { at: new Date(now).toISOString(), point: seen, source: 'eld' }]]), phoneSeen: new Map(),
  });
  // 100 straight-line miles west of Dallas: 120 estimated road miles = 2 h 24 m at 50 mph.
  const WEST = { lat: 32.7767, lng: -98.513 };
  const load = (pickupInMin: number, extra: Record<string, unknown> = {}) => ({
    id: 'l1', loadNumber: 'E1', status: 'booked', pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', rate: 1500, miles: 450,
    pickupAt: new Date(now + pickupInMin * MIN).toISOString(), deliveryAt: new Date(now + pickupInMin * MIN + 20 * H).toISOString(), ...extra,
  });
  const score = async (w: World, l: any) => scoreDriver(w, w.drivers[0], l, new Legs('co_test', w.profile));

  test('on time to the minute is fine; a minute late is not', async () => {
    const w = world({ driveMin: 600, shiftMin: 800, cycleMin: 3000 }, WEST);
    const probe = await score(w, load(600));
    expect('ok' in probe).toBe(true);
    const c = (probe as any).ok;
    expect(c).toMatchObject({ estimate: true, emptyFromKind: 'eld' });
    const need = Math.round((Date.parse(c.arriveAt) - now) / MIN);
    expect((await score(w, load(need)) as any).ok.slackMin).toBe(0);
    const late = (await score(w, load(need - 1))) as any;
    expect(late.no.reason).toBe("Can't make the pickup: 1 m late");
  });
  test('low drive hours: a 10-hour break is added, and can make it late', async () => {
    const w = world({ driveMin: 60, shiftMin: 120, cycleMin: 3000 }, WEST);
    const late = (await score(w, load(300))) as any;
    expect(late.no.reason).toMatch(/^Can't make the pickup: .* late \(with a 10-hour break\)$/);
    const ok = (await score(w, load(16 * 60))) as any;
    expect(ok.ok.reasons.join(' · ')).toMatch(/makes pickup with .* to spare after a 10-hour break/);
  });
  test('cycle hours too short for the load disqualify; unknown hours say so', async () => {
    const short = (await score(world({ driveMin: 600, shiftMin: 800, cycleMin: 300 }), load(120))) as any;
    expect(short.no.reason).toMatch(/^Not enough cycle hours for this load/);
    const unknown = (await score(world(null), load(120))) as any;
    expect(unknown.ok.reasons).toContain('hours not known');
    expect(unknown.ok.hoursLeftAfterMin).toBeNull();
  });
  test('equipment, hazmat and height from the truck vs the load', async () => {
    const w = world(null);
    expect(((await score(w, load(120, { needsEquipment: 'reefer' }))) as any).no.reason).toBe('Needs reefer; Truck 1 is van');
    expect(((await score(w, load(120, { needsHazmat: true }))) as any).no.reason).toBe("Hazmat load; Truck 1 isn't set up for hazmat");
    expect(((await score(w, load(120, { maxHeightCm: 400 }))) as any).no.reason).toBe('Truck 1 is 411 cm tall; this load allows 400 cm');
    expect('ok' in (await score(w, load(120, { needsEquipment: 'van', maxHeightCm: 420 })))).toBe(true);
  });
});

// ---------------------------------------------------------------- over HTTP, against the fakes

const CITIES: Record<string, [number, number]> = {
  'Dallas, TX': [32.7767, -96.797], 'Memphis, TN': [35.1495, -90.049], 'Houston, TX': [29.7604, -95.3698], 'Fort Worth, TX': [32.7555, -97.3308],
  'Oklahoma City, OK': [35.4676, -97.5164], 'Little Rock, AR': [34.7465, -92.2896], 'Waco, TX': [31.5493, -97.1467], 'Tulsa, OK': [36.154, -95.9928],
};
const hav = (a: [number, number], b: [number, number]) => {
  const R = 3958.8, rad = Math.PI / 180;
  const h = Math.sin(((b[0] - a[0]) * rad) / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(((b[1] - a[1]) * rad) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
/** Fake HERE: road miles = straight line × 1.15. */
const here = { down: false, routes: 0 };
const fakeHere = Bun.serve({
  port: Number(Bun.env.FAKE_HERE_PORT ?? 4830),
  async fetch(req) {
    const u = new URL(req.url);
    if (u.searchParams.get('apiKey') !== 'here_test_x') return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (here.down) return new Response('down', { status: 503 });
    if (u.pathname === '/geocode') {
      const q = (u.searchParams.get('q') ?? '').toLowerCase();
      const hit = Object.entries(CITIES).find(([k]) => k.toLowerCase() === q);
      return Response.json({ items: hit ? [{ title: hit[0], position: { lat: hit[1][0], lng: hit[1][1] }, address: { label: hit[0] } }] : [] });
    }
    if (u.pathname === '/routes') {
      here.routes++;
      const p = (s: string) => s.split(',').map(Number) as [number, number];
      const mi = hav(p(u.searchParams.get('origin')!), p(u.searchParams.get('destination')!)) * 1.15;
      return Response.json({ routes: [{ id: 'r1', sections: [{ id: 's1', type: 'vehicle', summary: { length: Math.round(mi * 1609.344), duration: mi * 60 } }] }] });
    }
    return new Response('?', { status: 404 });
  },
});

// Fake Geotab: three trucks with positions, three drivers with hours left.
const now = Date.now();
const fakeEld = Bun.serve({
  port: Number(Bun.env.FAKE_ELD_PORT ?? 4831),
  async fetch(req) {
    const { method, params } = (await req.json()) as any;
    if (method === 'Authenticate') return Response.json({ result: { credentials: { database: params.database, userName: params.userName, sessionId: 's1' }, path: 'my.geotab.com' } });
    if (params.typeName === 'Device') return Response.json({ result: [{ id: 'gbA', name: 'Truck A' }, { id: 'gbB', name: 'Truck B' }, { id: 'gbG', name: 'Truck G' }] });
    if (params.typeName === 'User') return Response.json({ result: [{ id: 'gxA', firstName: 'Ana' }, { id: 'gxB', firstName: 'Ben' }, { id: 'gxG', firstName: 'Gus' }] });
    if (params.typeName === 'DutyStatusAvailability')
      return Response.json({ result: [
        { driver: { id: 'gxA' }, driving: '08:00:00', duty: '13:00:00', cycle: '40:00:00' },
        { driver: { id: 'gxB' }, driving: '01:00:00', duty: '02:00:00', cycle: '50:00:00' },
        { driver: { id: 'gxG' }, driving: '11:00:00', duty: '14:00:00', cycle: '03:00:00' },
      ] });
    if (method === 'GetFeed' && params.typeName === 'LogRecord') {
      const at = new Date(now - 5 * MIN).toISOString();
      const rec = (dev: string, c: [number, number]) => ({ device: { id: dev }, dateTime: at, latitude: c[0], longitude: c[1] });
      return Response.json({ result: { data: [rec('gbA', CITIES['Fort Worth, TX']), rec('gbB', CITIES['Houston, TX']), rec('gbG', CITIES['Dallas, TX'])], toVersion: '0000000000000001' } });
    }
    if (method === 'GetFeed') return Response.json({ result: { data: [], toVersion: '0000000000000001' } });
    return Response.json({ result: [] });
  },
});

// Fake Expo push.
const pushes: { to: string; title: string; body: string }[] = [];
const fakeExpo = Bun.serve({
  port: Number(Bun.env.FAKE_EXPO_PORT ?? 4832),
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/--/api/v2/push/send') {
      const messages = (await req.json()) as any[];
      pushes.push(...messages);
      return Response.json({ data: messages.map(() => ({ status: 'ok', id: `tk-${rnd()}` })) });
    }
    if (path === '/--/api/v2/push/getReceipts') return Response.json({ data: {} });
    return new Response('not found', { status: 404 });
  },
});
afterAll(() => { fakeHere.stop(true); fakeEld.stop(true); fakeExpo.stop(true); });

const health: any = await fetch(API + '/health').then((r) => r.json()).catch(() => ({}));
const ready = health?.mileage?.provider === 'here' && health?.eld?.geotab && health?.push;
if (!ready) console.warn('truck-match.test: API not started like ./dev.sh api (HERE, Geotab and push on fakes); skipping the HTTP part.');

async function waitFor<T>(fn: () => T | undefined | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(40);
  }
}

describe.skipIf(!ready)('truck match over HTTP', () => {
  let o = '';
  const D: Record<string, { id: string; token: string; truckId?: string }> = {};
  const L: Record<string, any> = {};
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const book = async (from: string, to: string, puMs: number, deMs: number, extra: Record<string, unknown> = {}) => {
    const r = await call('POST', '/loads', o, { loadNumber: `TM-${rnd()}`, pickupNumber: 'PU', pickupCity: from, deliveryCity: to, pickupAt: iso(puMs), deliveryAt: iso(deMs), rate: 2400, miles: 450, ...extra });
    expect(r.status).toBe(201);
    return r.json;
  };
  const from = dayIn(new Date(now), 'America/Chicago');

  test('setup: drivers, trucks, ELD positions and hours', async () => {
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Match ${rnd()} (safe to delete)`, name: 'Mia Match', email: `match-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    expect(r.status).toBe(200);
    o = r.json.token;
    for (const k of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']) {
      const p = phone();
      const d = await call('POST', '/drivers', o, { name: `${k} Driver`, phone: p, pin: '654321', confirmExtraSeat: true });
      expect(d.status).toBe(201);
      const login = await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' });
      D[k] = { id: d.json.id, token: login.json.token };
      if (k !== 'H') {
        const t = await call('POST', '/trucks', o, { unit: `Truck ${k}-${rnd()}`, driverId: d.json.id });
        expect(t.status).toBe(201);
        D[k].truckId = t.json.id;
        expect((await call('PUT', `/truck-match/trucks/${t.json.id}/equipment`, o, { equipment: k === 'F' ? 'reefer' : 'van' })).status).toBe(200);
      }
    }
    expect((await call('PUT', `/truck-match/trucks/${D.A.truckId}/equipment`, o, { equipment: 'boat' })).status).toBe(422);
    expect((await call('PATCH', `/drivers/${D.D.id}`, o, { active: false })).status).toBe(200);
    const g = await call('POST', '/eld/geotab', o, { database: `hb_match_${rnd()}`, userName: 'haulbook-api', password: 'x' });
    expect(g.status).toBe(200);
    expect((await call('POST', '/eld/sync', o, {})).status).toBe(200);
    const m = await call('POST', '/eld/match', o, {
      vehicles: [['gbA', 'A'], ['gbB', 'B'], ['gbG', 'G']].map(([ext, k]) => ({ provider: 'geotab', externalId: ext, truckId: D[k].truckId })),
      drivers: [['gxA', 'A'], ['gxB', 'B'], ['gxG', 'G']].map(([ext, k]) => ({ provider: 'geotab', externalId: ext, driverId: D[k].id })),
    });
    expect(m.status).toBe(200);
    const s = await call('POST', '/eld/sync', o, {});
    expect(s.json.geotab.positions).toBeGreaterThanOrEqual(3);
    // Pay basis for the apply check.
    expect((await call('PUT', `/drivers/${D.A.id}/pay`, o, { payBasis: { kind: 'per_mile', rate: 0.6 } })).status).toBe(200);
    expect((await call('PUT', `/drivers/${D.C.id}/pay`, o, { payBasis: { kind: 'per_mile', rate: 0.5 } })).status).toBe(200);
    for (const k of ['A', 'C']) expect((await call('POST', '/me/push-devices', D[k].token, { token: `ExponentPushToken[tm-${k}-${rnd()}]`, platform: 'ios', appVersion: '1.0.0', lang: 'en' })).status).toBe(200);

    // Loads already on drivers: C brings a load into Dallas before L1's pickup; E has one at the same time as L1.
    L.cPrev = await book('Memphis, TN', 'Dallas, TX', 1 * H, 12 * H, { driverId: D.C.id });
    L.eBusy = await book('Waco, TX', 'Tulsa, OK', 13 * H, 20 * H, { driverId: D.E.id, miles: 300 });
    L.one = await book('Dallas, TX', 'Memphis, TN', 14 * H, 26 * H);
    expect((await call('PUT', `/truck-match/loads/${L.one.id}/needs`, o, { needsEquipment: 'van' })).status).toBe(200);
    expect((await call('PUT', `/truck-match/loads/${L.one.id}/needs`, o, { needsEquipment: 'spaceship' })).status).toBe(422);
  });

  test('ranking for a load: empty miles, appointment, hours, RPM, and who is out and why', async () => {
    const r = await call('GET', `/loads/${L.one.id}/truck-match`, o);
    expect(r.status).toBe(200);
    const { ranked, disqualified } = r.json;
    expect(r.json.routing).toBe('routed');
    expect(r.json.eld.connected).toBe(true);
    const byName = (n: string) => ranked.find((c: any) => c.driverId === D[n].id);
    const out = (n: string) => disqualified.find((c: any) => c.driverId === D[n].id)?.reason;

    // A: ELD position in Fort Worth, routed by HERE (fake: straight line × 1.15), hours known.
    const a = byName('A');
    expect(ranked[0].driverId).toBe(D.A.id);
    expect(a.emptyMiles).toBe(Math.round(hav(CITIES['Fort Worth, TX'], CITIES['Dallas, TX']) * 1.15));
    expect(a).toMatchObject({ estimate: false, emptyFromKind: 'eld', hoursKnown: true, loadedMiles: 450, loadedRpm: 5.33 });
    expect(a.allInRpm).toBe(Math.round((2400 / (450 + a.emptyMiles)) * 100) / 100);
    expect(a.summary).toMatch(/^\d+ empty mi · makes pickup with \d+ h( \d+ m)? to spare · (\d+ h ?)?(\d+ m)? left after$/);
    expect(a.hoursLeftAfterMin).toBeGreaterThan(0);

    // C: empty where the previous load delivers (Dallas) = 0 empty miles; no ELD match, so hours aren't known.
    const c = byName('C');
    expect(c).toMatchObject({ emptyMiles: 0, emptyFromKind: 'previous_load', emptyFrom: 'Dallas, TX', hoursKnown: false });
    expect(c.reasons).toContain('hours not known');

    expect(out('B')).toMatch(/^Can't make the pickup: .* late \(with a 10-hour break\)$/);
    expect(out('D')).toBe('Driver is inactive');
    expect(out('E')).toBe(`Has #${L.eBusy.loadNumber} at that time`);
    expect(out('F')).toMatch(/^Needs van; Truck F-\w+ is reefer$/);
    expect(out('G')).toMatch(/^Not enough cycle hours for this load/);
    expect(out('H')).toBe('No truck assigned');
    expect(ranked.length + disqualified.length).toBe(8);
    expect(ranked.length).toBeLessThanOrEqual(5);
  });

  test('Book a load: the same ranking before saving', async () => {
    const r = await call('POST', '/truck-match/quote', o, { pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: iso(14 * H), deliveryAt: iso(26 * H), rate: 2400, miles: 450 });
    expect(r.status).toBe(200);
    expect(r.json.ranked[0].driverId).toBe(D.A.id);
    expect((await call('POST', '/truck-match/quote', o, { pickupCity: '', deliveryCity: 'Memphis, TN' })).status).toBe(422);
  });

  test('fleet-wide: one plan without clashes, shown on the board first', async () => {
    L.two = await book('Dallas, TX', 'Memphis, TN', 14 * H, 26 * H, { rate: 2000 });
    const hint = await call('GET', `/truck-match/board?from=${from}&days=3`, o);
    expect(hint.status).toBe(200);
    // Each load on its own: both would like A.
    expect(hint.json.best[L.one.id].driverId).toBe(D.A.id);
    expect(hint.json.best[L.two.id].driverId).toBe(D.A.id);
    expect(hint.json.best[L.one.id].emptyMiles).toBeGreaterThan(0);

    const s = await call('POST', '/truck-match/suggest', o, { from, days: 3 });
    expect(s.status).toBe(200);
    expect(s.json.method).toBe('hungarian');
    const got = new Map(s.json.suggestions.map((x: any) => [x.loadId, x.candidate.driverId]));
    expect(got.size).toBe(2);
    expect(new Set(got.values()).size).toBe(2); // the same time: two different drivers
    expect([...got.values()].sort()).toEqual([D.A.id, D.C.id].sort());
    expect(s.json.unmatched).toEqual([]);
    L.plan = s.json.suggestions;
  });

  test('a later load gets a pick too; the two same-time loads still get two different drivers', async () => {
    // A later load from Memphis: whoever takes a Dallas→Memphis load can run it next.
    L.three = await book('Memphis, TN', 'Little Rock, AR', 40 * H, 48 * H, { miles: 140, rate: 900 });
    const s = await call('POST', '/truck-match/suggest', o, { from, days: 3 });
    expect(s.status).toBe(200);
    const pick = (id: string) => s.json.suggestions.find((x: any) => x.loadId === id)?.candidate;
    expect(new Set([pick(L.one.id).driverId, pick(L.two.id).driverId]).size).toBe(2);
    expect(pick(L.three.id)).toBeTruthy();
    await call('DELETE', `/loads/${L.three.id}`, o);
  });

  test('apply goes through the load PATCH: push sent, pay prefilled; a clash since the preview is refused', async () => {
    const items = L.plan.map((x: any) => ({ loadId: x.loadId, driverId: x.candidate.driverId }));
    const r = await call('POST', '/truck-match/apply', o, { items });
    expect(r.status).toBe(200);
    expect(r.json.applied).toBe(2);
    for (const res of r.json.results) {
      expect(res).toMatchObject({ ok: true, status: 200, before: { driverId: null } });
      const l = (await call('GET', '/loads?limit=200', o)).json.loads.find((x: any) => x.id === res.loadId);
      expect(l.driverId).toBe(res.driverId);
      const rate = res.driverId === D.A.id ? 0.6 : 0.5;
      expect(Number(l.driverPay)).toBe(450 * rate);
      expect(l.truckId).toBe(res.driverId === D.A.id ? D.A.truckId : D.C.truckId);
    }
    await waitFor(() => pushes.filter((m) => m.to.includes('tm-A-')).length >= 1 && pushes.filter((m) => m.to.includes('tm-C-')).length >= 1);

    // Nothing left to suggest; and putting A on the other (same-time) load now clashes: refused, not forced.
    expect((await call('POST', '/truck-match/suggest', o, { from, days: 3 })).json.suggestions).toEqual([]);
    const other = r.json.results.find((x: any) => x.driverId !== D.A.id).loadId;
    const clash = await call('POST', '/truck-match/apply', o, { items: [{ loadId: other, driverId: D.A.id }] });
    expect(clash.json.applied).toBe(0);
    expect(clash.json.results[0]).toMatchObject({ ok: false, status: 409 });
    expect(clash.json.results[0].error).toContain('already has');
    // Assigned load, ranked again: the current driver is marked.
    const again = await call('GET', `/loads/${r.json.results[0].loadId}/truck-match`, o);
    expect(again.json.ranked.find((c: any) => c.current)?.driverId).toBe(r.json.results[0].driverId);
  });

  test('HERE down: empty miles fall back to an estimate (straight line × 1.2), labelled', async () => {
    const l = await book('Oklahoma City, OK', 'Little Rock, AR', 30 * H, 40 * H, { miles: 340 });
    here.down = true;
    try {
      const r = await call('GET', `/loads/${l.id}/truck-match`, o);
      expect(r.status).toBe(200);
      const a = r.json.ranked[0];
      expect(a.emptyMiles).not.toBeNull(); // a driver we can't place ranks last
      expect(a.estimate).toBe(true);
      expect(a.summary).toContain('empty mi (estimate)');
      expect(['estimate', 'mixed']).toContain(r.json.routing);
      expect(a).toMatchObject({ driverId: D.E.id, emptyFromKind: 'previous_load', emptyFrom: 'Tulsa, OK' });
      expect(a.emptyMiles).toBe(Math.round(hav(CITIES['Tulsa, OK'], CITIES['Oklahoma City, OK']) * 1.2));
      expect(r.json.ranked.at(-1).summary).toMatch(/^Location unknown/);
    } finally {
      here.down = false;
    }
  });

  test('locked loads, other companies and drivers are refused', async () => {
    expect((await call('GET', `/loads/nope/truck-match`, o)).status).toBe(404);
    expect((await call('GET', `/loads/${L.one.id}/truck-match`, D.A.token)).status).toBe(403);
    expect((await call('POST', '/truck-match/apply', o, { items: [] })).status).toBe(422);
    expect((await call('GET', `/truck-match/board?from=nope`, o)).status).toBe(422);
    await call('PATCH', `/loads/${L.cPrev.id}`, o, { status: 'delivered', deliveredAt: iso(12 * H) });
    expect((await call('GET', `/loads/${L.cPrev.id}/truck-match`, o)).status).toBe(409);
  });
});

describe.skipIf(!ready)('equipment and load needs through the normal routes', () => {
  let o = '';
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const drivers: Record<string, { id: string; truckId: string }> = {};
  test('trucks: equipment on POST / PATCH /trucks, with the routing profile (height, hazmat); company default in settings', async () => {
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Needs ${rnd()} (safe to delete)`, name: 'Nia Needs', email: `needs-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    o = r.json.token;
    const mk = async (k: string, truck: Record<string, unknown>) => {
      const d = await call('POST', '/drivers', o, { name: `${k} Needs`, phone: phone(), pin: '654321', confirmExtraSeat: true });
      const t = await call('POST', '/trucks', o, { unit: `N-${k}-${rnd()}`, driverId: d.json.id, ...truck });
      expect(t.status).toBe(201);
      drivers[k] = { id: d.json.id, truckId: t.json.id };
      return t.json;
    };
    expect((await mk('van', { equipment: 'van' })).equipment).toBe('van');
    expect((await mk('reefer', { equipment: 'van' })).equipment).toBe('van');
    await mk('plain', {});
    await mk('tall', { equipment: 'van', heightCm: 425 });
    // PATCH: change equipment and the routing profile's hazmat; blank clears back to the default.
    const p = await call('PATCH', `/trucks/${drivers.reefer.truckId}`, o, { equipment: 'reefer' });
    expect(p.status).toBe(200);
    expect(p.json.equipment).toBe('reefer');
    expect((await call('PATCH', `/trucks/${drivers.van.truckId}`, o, { hazmat: 'flammable' })).json.hazmat).toBe('flammable');
    expect((await call('PATCH', `/trucks/${drivers.van.truckId}`, o, { equipment: 'boat' })).status).toBe(422);
    expect((await call('POST', '/trucks', o, { unit: `N-bad-${rnd()}`, equipment: 'boat' })).status).toBe(422);
    const list = (await call('GET', '/trucks', o)).json.trucks;
    expect(list.find((t: any) => t.id === drivers.reefer.truckId).equipment).toBe('reefer');
    // Company default ("Your truck"): equipment for trucks that don't set their own.
    const s = await call('PATCH', '/settings', o, { truckProfile: { heightCm: 411, grossWeightKg: 36287, equipment: 'flatbed' } });
    expect(s.status).toBe(200);
    expect((await call('PATCH', '/settings', o, { truckProfile: { heightCm: 411, grossWeightKg: 36287, equipment: 'boat' } })).status).toBe(422);
  });

  test('loads: needs on POST and PATCH /loads, checked; matching uses them', async () => {
    const bad = await call('POST', '/loads', o, { loadNumber: `N-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: iso(30 * H), deliveryAt: iso(50 * H), rate: 2000, miles: 450, needsEquipment: 'boat' });
    expect(bad.status).toBe(422);
    const l = await call('POST', '/loads', o, { loadNumber: `N-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: iso(30 * H), deliveryAt: iso(50 * H), rate: 2000, miles: 450, needsEquipment: 'van', needsHazmat: true });
    expect(l.status).toBe(201);
    expect(l.json).toMatchObject({ needsEquipment: 'van', needsHazmat: true });
    const out = async () => Object.fromEntries((await call('GET', `/loads/${l.json.id}/truck-match`, o)).json.disqualified.map((d: any) => [d.driverId, d.reason]));
    let o1 = await out();
    expect(o1[drivers.reefer.id]).toMatch(/^Needs van; N-reefer-\w+ is reefer$/);
    expect(o1[drivers.plain.id]).toMatch(/^Needs van; N-plain-\w+ is flatbed$/); // company default
    expect(o1[drivers.tall.id]).toMatch(/isn't set up for hazmat$/);
    expect(o1[drivers.van.id]).toBeUndefined(); // van + hazmat on its routing profile

    // PATCH: no hazmat, max height 420 cm: the tall truck is out for height, the hazmat-only reason goes.
    const p = await call('PATCH', `/loads/${l.json.id}`, o, { needsHazmat: false, maxHeightCm: 420 });
    expect(p.status).toBe(200);
    expect(p.json).toMatchObject({ needsHazmat: false, maxHeightCm: 420 });
    o1 = await out();
    expect(o1[drivers.tall.id]).toMatch(/is 425 cm tall; this load allows 420 cm$/);
    expect((await call('PATCH', `/loads/${l.json.id}`, o, { maxHeightCm: 99 })).status).toBe(422);
    // Cleared: nothing filters.
    const c = await call('PATCH', `/loads/${l.json.id}`, o, { needsEquipment: '', maxHeightCm: null });
    expect(c.json.needsEquipment ?? null).toBeNull();
    expect(Object.keys(await out())).toEqual([]);
  });
});
