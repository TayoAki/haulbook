// GPS arrival and departure (plan 07) over HTTP: facilities on loads (fake HERE geocoder), location uploads and the
// stop-visit rules, detention evidence, office alerts (fake Expo push), the detention record page, purge, and the
// company switch. Needs the API started like `./dev.sh api` (HERE + Expo push pointed at the fakes below):
//   MILEAGE_PROVIDER=here HERE_API_KEY=here_test_x HERE_GEOCODE_URL=http://127.0.0.1:<FAKE_HERE_PORT> HERE_ROUTER_URL=...
//   EXPO_ACCESS_TOKEN=expo_test_x EXPO_PUSH_API_BASE=http://127.0.0.1:<FAKE_EXPO_PORT>
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { extractText, getDocumentProxy } from 'unpdf';
import { ownMapCaches } from './helpers';

// This file's fake map service answers in its own way: start from empty shared map caches (helpers.ts).
ownMapCaches();

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const CRON = Bun.env.CRON_SECRET ?? 'cron-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const rnd = () => Math.random().toString(36).slice(2, 8);
const H = 36e5, M = 6e4;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const phone = () => `8${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}

// ---- fake HERE: geocodes a few facility addresses (and cities, for truck miles); counts calls; can be "down"
const PLACES: Record<string, [number, number]> = {
  '4606 commerce dr, nashville, tn 37211': [36.0901, -86.7406],
  '9035 industrial pkwy, atlanta, ga 30336': [33.7381, -84.5503],
  '77 dock st, memphis, tn 38106': [35.0921, -90.0377],
  'nashville, tn': [36.1627, -86.7816], 'atlanta, ga': [33.749, -84.388], 'memphis, tn': [35.1495, -90.049], 'dallas, tx': [32.7767, -96.797],
};
const here = { geocodes: 0, down: false, queries: [] as string[] };
const fakeHere = Bun.serve({
  port: Number(Bun.env.FAKE_HERE_PORT ?? 4121),
  async fetch(req) {
    const u = new URL(req.url);
    if (u.searchParams.get('apiKey') !== 'here_test_x') return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (u.pathname === '/geocode') {
      if (here.down) return new Response('down', { status: 503 });
      here.geocodes++;
      const q = (u.searchParams.get('q') ?? '').toLowerCase();
      here.queries.push(q);
      const hit = PLACES[q];
      return Response.json({ items: hit ? [{ title: q, position: { lat: hit[0], lng: hit[1] }, address: { label: q } }] : [] });
    }
    if (u.pathname === '/routes') return Response.json({ routes: [{ id: 'r', sections: [{ summary: { length: 400 * 1609.344 } }] }] });
    return new Response('?', { status: 404 });
  },
});

// ---- fake Expo push
type Msg = { to: string; title: string; body: string; data: any };
const pushes: Msg[] = [];
const fakeExpo = Bun.serve({
  port: Number(Bun.env.FAKE_EXPO_PORT ?? 4112),
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/--/api/v2/push/send') {
      const messages = (await req.json()) as Msg[];
      pushes.push(...messages);
      return Response.json({ data: messages.map(() => ({ status: 'ok', id: `tk-${rnd()}` })) });
    }
    if (path === '/--/api/v2/push/getReceipts') return Response.json({ data: {} });
    return new Response('not found', { status: 404 });
  },
});
afterAll(async () => { fakeHere.stop(true); fakeExpo.stop(true); await db.close(); });

async function waitFor<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(50);
  }
}

const health: any = await fetch(API + '/health').then((r) => r.json()).catch(() => ({}));
const ready = health?.gps?.geocoder && health?.mileage?.provider === 'here' && health?.push;
if (!ready) console.warn('gps.test: API not started with the fake HERE and Expo push (./dev.sh api); skipping.');

describe.skipIf(!ready)('GPS arrival and departure', () => {
  let office = '', companyId = '', driverId = '', driver = '', coDriverId = '', coDriver = '', otherDriver = '', brokerId = '';
  const officeToken = `ExponentPushToken[gps-office-${rnd()}]`;
  const book = (b: Record<string, unknown> = {}) =>
    call('POST', '/loads', office, {
      loadNumber: `G-${rnd()}`, brokerId, driverId, pickupCity: 'Nashville, TN', deliveryCity: 'Atlanta, GA',
      pickupAt: ago(-2 * H), deliveryAt: ago(-26 * H), rate: 2500,
      pickupAddress: '4606 Commerce Dr, Nashville, TN 37211', pickupFacilityName: 'Acme Foods DC',
      deliveryAddress: '9035 Industrial Pkwy, Atlanta, GA 30336', deliveryFacilityName: 'Great Plains Packaging', ...b,
    });
  const send = (token: string, loadId: string, events: unknown[], o: { key?: string; deviceTime?: string } = {}) =>
    call('POST', `/loads/${loadId}/location`, token, { deviceTime: o.deviceTime ?? new Date().toISOString(), events }, { 'idempotency-key': o.key ?? `b-${rnd()}${rnd()}` });
  const stops = (token: string, loadId: string) => call('GET', `/loads/${loadId}/stops`, token);
  // At the Atlanta receiver's dock (the pin), and 2 km away.
  const DOCK = { lat: 33.7383, lng: -84.5501, accuracyM: 12 };
  const FAR = { lat: 33.7561, lng: -84.5503, accuracyM: 15 };

  beforeAll(async () => {
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `GPS ${rnd()} (safe to delete)`, name: 'Owner', email: `gps-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    office = r.json.token;
    companyId = JSON.parse(atob(office.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid;
    const mk = async (name: string) => {
      const p = phone();
      const d = await call('POST', '/drivers', office, { name, phone: p, pin: '654321' });
      return { id: d.json.id as string, token: (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token as string };
    };
    ({ id: driverId, token: driver } = await mk('Ana'));
    ({ id: coDriverId, token: coDriver } = await mk('Luis'));
    otherDriver = (await mk('Sam')).token;
    brokerId = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics' })).json.id;
    expect((await call('POST', '/me/push-devices', office, { token: officeToken, platform: 'ios', lang: 'en' })).status).toBe(200);
  });

  // ---- 01 facilities on loads
  test('booking with GPS off keeps the addresses as facilities but makes no geocode call', async () => {
    const before = here.geocodes;
    const r = await book();
    expect(r.status).toBe(201);
    expect(r.json.pickupFacilityId).toBeTruthy();
    expect(r.json.deliveryFacilityId).toBeTruthy();
    expect(here.queries.slice(-4).some((q) => q.includes('commerce dr'))).toBe(false);
    const s = await stops(office, r.json.id);
    expect(s.json.gps.on).toBe(false);
    expect(s.json.stops[0]).toMatchObject({ stopKey: 'pickup', name: 'Acme Foods DC', address: '4606 Commerce Dr, Nashville, TN 37211', lat: null });
    expect(here.geocodes - before).toBeLessThanOrEqual(2); // only the truck-miles cities
  });

  test('turning GPS arrival times on; a new load geocodes each new address once and reuses it after', async () => {
    const st = await call('PATCH', '/settings', office, { gpsArrival: true });
    expect(st.status).toBe(200);
    expect(st.json).toMatchObject({ gpsArrival: true, gps: { on: true, geocoder: true, mergeMinutes: 15, skewMinutes: 5, retentionDays: 30 } });
    const a = await book();
    const s = await stops(office, a.json.id);
    expect(s.json.gps.on).toBe(true);
    // The facility from the first load (stored without a pin while GPS was off) is the same one, now pinned.
    expect(s.json.stops[0]).toMatchObject({ name: 'Acme Foods DC', lat: 36.0901, lng: -86.7406, radiusM: 300 });
    expect(s.json.stops[1]).toMatchObject({ stopKey: 'delivery', lat: 33.7381 });
    const [costs] = await db`select count(*)::int as n from usage_costs where "companyId" = ${companyId} and kind = 'here_geocode'`;
    const n = here.queries.filter((q) => q.includes('commerce dr')).length;
    // Same address, other spelling: no new facility and no new geocode.
    const b = await book({ pickupAddress: '4606 Commerce Drive,  Nashville, TN 37211' });
    expect(b.json.pickupFacilityId).toBe(a.json.pickupFacilityId);
    expect(here.queries.filter((q) => q.includes('commerce dr')).length).toBe(n);
    expect(costs.n).toBeGreaterThan(0);
  });

  test('a failed geocode never blocks booking; the stop shows why and the office can set the pin', async () => {
    here.down = true;
    const r = await book({ deliveryAddress: '1 Nowhere Rd, Atlanta, GA 30301' });
    here.down = false;
    expect(r.status).toBe(201);
    const s = await stops(office, r.json.id);
    expect(s.json.stops[1].lat).toBeNull();
    const f = (await call('GET', '/snapshot', office)).json.facilities.find((x: any) => x.id === r.json.deliveryFacilityId);
    expect(f.geocodeError).toContain('map service');
    // Office drops the pin by hand.
    const pin = await call('PATCH', `/facilities/${f.id}`, office, { lat: 33.75, lng: -84.39 });
    expect(pin.json).toMatchObject({ lat: 33.75, lng: -84.39, source: 'office_pin' });
    expect((await call('PATCH', `/facilities/${f.id}`, office, { lat: 200, lng: 0 })).status).toBe(422);
    expect((await call('PATCH', `/facilities/${f.id}`, driver, { lat: 1, lng: 1 })).status).toBe(403);
  });

  test('the office fixes an address on the load; stops keep their own facilities', async () => {
    const r = await book({ stops: [{ city: 'Memphis, TN', type: 'delivery', address: '77 Dock St, Memphis, TN 38106', name: 'River Cold Storage' }] });
    const s = await stops(office, r.json.id);
    expect(s.json.stops.map((x: any) => x.stopKey)).toEqual(['pickup', 's0', 'delivery']);
    expect(s.json.stops[1]).toMatchObject({ name: 'River Cold Storage', lat: 35.0921, label: 'Extra drop' });
    // Editing other stop fields keeps the stop's facility.
    const same = await call('PATCH', `/loads/${r.json.id}`, office, { stops: [{ ...r.json.stops[0], ref: 'APPT 9' }] });
    expect(same.json.stops[0]).toMatchObject({ ref: 'APPT 9', facilityId: r.json.stops[0].facilityId });
    // A new pickup address is a new facility.
    const p = await call('PATCH', `/loads/${r.json.id}`, office, { pickupAddress: '77 Dock St, Memphis, TN 38106' });
    expect(p.json.pickupFacilityId).toBe(r.json.stops[0].facilityId);
  });

  // ---- 02 / 04 location events and stop visits
  test('taps at the dock: GPS-verified visit, on site time, and detention offered with the GPS times', async () => {
    const l = (await book()).json;
    const r = await send(driver, l.id, [
      { kind: 'tap_arrive', at: ago(5 * H), stopKey: 'delivery', source: 'tap', ...DOCK },
      { kind: 'tap_depart', at: ago(1 * H), stopKey: 'delivery', source: 'tap', ...DOCK },
    ]);
    expect(r.status).toBe(200);
    expect(r.json.accepted).toBe(2);
    const v = r.json.visits.find((x: any) => x.stopKey === 'delivery');
    expect(v).toMatchObject({ arrivedBy: 'tap', departedBy: 'tap', verified: true, onSiteMinutes: 240, flags: [] });
    expect(v.distanceM).toBeLessThan(50);
    expect(r.json.detention).toHaveLength(1);
    expect(r.json.detention[0]).toMatchObject({ visitId: v.id, place: 'Great Plains Packaging', onSiteMinutes: 240 });

    // Report detention from the visit: the extra charge keeps the evidence; times come from GPS.
    const f = new FormData();
    f.set('data', JSON.stringify({ loadId: l.id, type: 'detention', visitId: v.id }));
    const a = await call('POST', `/loads/${l.id}/accessorials`, driver, f);
    expect(a.status).toBe(201);
    expect(a.json).toMatchObject({ visitId: v.id, arrivedAt: v.arrivedAt, departedAt: v.departedAt, quantity: 2 });
    expect(a.json.evidence).toMatchObject({ matchesGps: true, freeHours: 2, stop: { name: 'Great Plains Packaging', address: '9035 Industrial Pkwy, Atlanta, GA 30336' }, visit: { verified: true } });
    // Reported once: no longer offered.
    expect((await stops(driver, l.id)).json.detention).toHaveLength(0);
    // A later driver edit doesn't change what was claimed.
    await send(driver, l.id, [{ kind: 'edit_depart', at: ago(30 * M), stopKey: 'delivery', source: 'driver_edit', reason: 'Was still unloading' }]);
    const snap = (await call('GET', '/snapshot', office)).json.accessorials.find((x: any) => x.id === a.json.id);
    expect(snap.evidence.visit.departedAt).toBe(v.departedAt);
  });

  test('a tap far from the facility is not verified; a tap without GPS stamps the time only', async () => {
    const l = (await book()).json;
    const r = await send(driver, l.id, [
      { kind: 'tap_arrive', at: ago(3 * H), stopKey: 'delivery', source: 'tap', ...FAR },
      { kind: 'tap_arrive', at: ago(3 * H), stopKey: 'pickup', source: 'tap' },
    ]);
    const d = r.json.visits.find((x: any) => x.stopKey === 'delivery');
    expect(d.verified).toBe(false);
    expect(d.flags).toContain('far_from_facility');
    expect(d.distanceM).toBeGreaterThan(1500);
    const p = r.json.visits.find((x: any) => x.stopKey === 'pickup');
    expect(p).toMatchObject({ arrivedBy: 'tap', verified: false });
  });

  test('geofence enter and exit, with a short exit and return merged into one visit', async () => {
    const l = (await book()).json;
    const r = await send(driver, l.id, [
      { kind: 'enter', at: ago(6 * H), stopKey: 'delivery', source: 'geofence' },
      { kind: 'exit', at: ago(5 * H), stopKey: 'delivery', source: 'geofence' },
      { kind: 'enter', at: ago(5 * H - 10 * M), stopKey: 'delivery', source: 'geofence' }, // back 10 minutes later (scale)
      { kind: 'exit', at: ago(2 * H), stopKey: 'delivery', source: 'geofence' },
    ]);
    const vs = r.json.visits.filter((x: any) => x.stopKey === 'delivery');
    expect(vs).toHaveLength(1);
    expect(vs[0]).toMatchObject({ arrivedBy: 'geofence', departedBy: 'geofence', onSiteMinutes: 240, verified: true });
    // Gone for an hour and back: a second visit.
    const r2 = await send(driver, l.id, [{ kind: 'enter', at: ago(1 * H), stopKey: 'delivery', source: 'geofence' }]);
    expect(r2.json.visits.filter((x: any) => x.stopKey === 'delivery')).toHaveLength(2);
  });

  test('out-of-order batches and a retried batch give the same visits, without duplicates', async () => {
    const l = (await book()).json;
    const depart = [{ kind: 'tap_depart', at: ago(1 * H), stopKey: 'delivery', source: 'tap', ...DOCK }];
    await send(driver, l.id, depart);
    const r = await send(driver, l.id, [{ kind: 'tap_arrive', at: ago(4 * H), stopKey: 'delivery', source: 'tap', ...DOCK }], { key: 'retry-me-' + l.id });
    const again = await send(driver, l.id, [{ kind: 'tap_arrive', at: ago(4 * H), stopKey: 'delivery', source: 'tap', ...DOCK }], { key: 'retry-me-' + l.id });
    expect(again.json).toEqual(r.json); // same idempotency key: the first answer
    const dup = await send(driver, l.id, depart); // same event, new batch id
    expect(dup.json).toMatchObject({ accepted: 0, duplicates: 1 });
    const v = (await stops(driver, l.id)).json.visits.filter((x: any) => x.stopKey === 'delivery');
    expect(v).toHaveLength(1);
    expect(v[0].onSiteMinutes).toBe(180);
    const [{ n }] = await db`select count(*)::int as n from location_events where "loadId" = ${l.id}`;
    expect(n).toBe(2);
  });

  test('no exit: departure unknown after 24 hours (never guessed)', async () => {
    const l = (await book()).json;
    const r = await send(driver, l.id, [{ kind: 'enter', at: ago(25 * H), stopKey: 'pickup', source: 'geofence' }]);
    const v = r.json.visits.find((x: any) => x.stopKey === 'pickup');
    expect(v.flags).toContain('no_exit');
    expect(v.departedAt).toBeUndefined();
  });

  test("a phone clock 20 minutes off is flagged and its times aren't verified", async () => {
    const l = (await book()).json;
    const r = await send(driver, l.id, [{ kind: 'tap_arrive', at: ago(3 * H), stopKey: 'delivery', source: 'tap', ...DOCK }], { deviceTime: ago(-20 * M) });
    expect(r.json.clockSkew).toBe(true);
    const v = r.json.visits.find((x: any) => x.stopKey === 'delivery');
    expect(v.flags).toContain('clock_skew');
    expect(v.verified).toBe(false);
  });

  test('team load: either driver records the stop; a driver not on the load and the office get 403', async () => {
    const l = (await book({ coDriverId })).json;
    await send(driver, l.id, [{ kind: 'tap_arrive', at: ago(3 * H), stopKey: 'delivery', source: 'tap', ...DOCK }]);
    const r = await send(coDriver, l.id, [{ kind: 'tap_depart', at: ago(30 * M), stopKey: 'delivery', source: 'tap', ...DOCK }]);
    expect(r.status).toBe(200);
    expect(r.json.visits.find((x: any) => x.stopKey === 'delivery')).toMatchObject({ onSiteMinutes: 150, verified: true });
    expect((await send(otherDriver, l.id, [{ kind: 'tap_arrive', at: ago(H), stopKey: 'delivery', source: 'tap' }])).status).toBe(403);
    expect((await send(office, l.id, [{ kind: 'tap_arrive', at: ago(H), stopKey: 'delivery', source: 'tap' }])).status).toBe(403);
    expect((await stops(otherDriver, l.id)).status).toBe(403);
  });

  test('the driver corrects an automatic time with a reason; the office sees "edited"', async () => {
    const l = (await book()).json;
    await send(driver, l.id, [{ kind: 'enter', at: ago(5 * H), stopKey: 'delivery', source: 'geofence' }]);
    const noReason = await send(driver, l.id, [{ kind: 'edit_arrive', at: ago(4 * H), stopKey: 'delivery', source: 'driver_edit' }]);
    expect(noReason.status).toBe(422);
    const fixed = ago(4 * H);
    const r = await send(driver, l.id, [{ kind: 'edit_arrive', at: fixed, stopKey: 'delivery', source: 'driver_edit', reason: 'Yard next door, not the dock' }]);
    const v = (await stops(office, l.id)).json.visits.find((x: any) => x.stopKey === 'delivery');
    expect(r.status).toBe(200);
    expect(v).toMatchObject({ arrivedBy: 'driver_edit', editReason: 'Yard next door, not the dock' });
    expect(v.flags).toContain('edited');
    expect(Date.parse(v.arrivedAt)).toBe(Date.parse(fixed));
  });

  test('bad batches are refused: unknown stop, fix without a position, raw fixes before pickup', async () => {
    const l = (await book()).json;
    expect((await send(driver, l.id, [{ kind: 'tap_arrive', at: ago(H), stopKey: 's7', source: 'tap' }])).status).toBe(422);
    expect((await send(driver, l.id, [{ kind: 'fix', at: ago(H), source: 'update' }])).status).toBe(422);
    const r = await send(driver, l.id, [{ kind: 'fix', at: ago(H), source: 'update', ...DOCK }]);
    expect(r.json).toMatchObject({ accepted: 0, ignored: 1 }); // booked, not picked up: no tracking points
  });

  test('the phone is told which loads to record and where the geofences are; delivered loads drop off', async () => {
    // Earlier tests left this driver many booked loads; a real driver has one or two.
    await db`update loads set status = 'delivered', "deliveredAt" = now() - interval '2 days' where "driverId" = ${driverId}`;
    const l = (await book()).json;
    const t = await call('GET', '/me/trip-location', driver);
    const mine = t.json.loads.find((x: any) => x.loadId === l.id);
    expect(t.json.on).toBe(true);
    expect(mine.regions.map((x: any) => x.identifier)).toEqual([`${l.id}|pickup`, `${l.id}|delivery`]);
    expect(mine.regions[1]).toMatchObject({ latitude: 33.7381, longitude: -84.5503, radius: 300, place: 'Great Plains Packaging' });
    expect((await call('GET', '/me/trip-location', office)).json.loads).toEqual([]);
    // Delivered long ago: no more recording for that load.
    await db`update loads set status = 'delivered', "deliveredAt" = ${ago(5 * H)} where id = ${l.id}`;
    expect((await call('GET', '/me/trip-location', driver)).json.loads.some((x: any) => x.loadId === l.id)).toBe(false);
    const late = await send(driver, l.id, [{ kind: 'tap_depart', at: ago(M), stopKey: 'delivery', source: 'tap' }]);
    expect(late.status).toBe(409);
    expect(late.json.stop).toBe(true);
  });

  // ---- 05 office alerts and the detention record page
  test('office pushes: truck arrived (once per visit) and free time ending (once, from the cron job)', async () => {
    expect((await call('PATCH', '/me/notifications', office, { truck_arrived: true, free_time_ending: true })).json.gps).toEqual({ truck_arrived: true, free_time_ending: true });
    const l = (await book({ coDriverId })).json;
    await send(driver, l.id, [{ kind: 'enter', at: ago(100 * M), stopKey: 'delivery', source: 'geofence' }]);
    await send(coDriver, l.id, [{ kind: 'tap_arrive', at: ago(95 * M), stopKey: 'delivery', source: 'tap', ...DOCK }]);
    const arrived = await waitFor(() => pushes.find((m) => m.to === officeToken && m.title === `#${l.loadNumber} arrived`));
    expect(arrived.body).toContain('Ana at Great Plains Packaging');
    expect(arrived.data).toEqual({ route: 'load', loadId: l.id });
    // 100 minutes on site with 2 free hours: free time ends in 20 minutes.
    const cron = await call('POST', '/cron/free-time-alerts', '', {}, { 'x-cron-secret': CRON });
    expect(cron.json.sent).toBeGreaterThanOrEqual(1);
    const ending = await waitFor(() => pushes.find((m) => m.to === officeToken && m.title === `#${l.loadNumber}: free time ends in 30 min`));
    expect(ending.body).toContain('Great Plains Packaging. Detention starts at');
    await call('POST', '/cron/free-time-alerts', '', {}, { 'x-cron-secret': CRON });
    await Bun.sleep(300);
    expect(pushes.filter((m) => m.title.startsWith(`#${l.loadNumber}`))).toHaveLength(2);
  });

  test('the packet has a "Detention record" page after the POD for approved detention with evidence', async () => {
    const l = (await book()).json;
    const r = await send(driver, l.id, [
      { kind: 'enter', at: ago(6 * H), stopKey: 'delivery', source: 'geofence' },
      { kind: 'tap_depart', at: ago(1 * H), stopKey: 'delivery', source: 'tap', ...DOCK },
    ]);
    const visitId = r.json.detention[0].visitId;
    const f = new FormData();
    f.set('data', JSON.stringify({ loadId: l.id, type: 'detention', visitId }));
    const a = (await call('POST', `/loads/${l.id}/accessorials`, driver, f)).json;
    expect((await call('PATCH', `/accessorials/${a.id}`, office, { status: 'approved' })).status).toBe(200);
    const pod = new FormData();
    pod.append('type', 'pod');
    pod.append('samples', 'pod');
    expect((await call('POST', `/loads/${l.id}/documents`, driver, pod)).status).toBe(201);
    const p = await call('POST', `/loads/${l.id}/packet`, office);
    const pdf = new Uint8Array(await (await fetch(p.json.url)).arrayBuffer());
    const { text } = await extractText(await getDocumentProxy(pdf), { mergePages: false });
    const pages = text as string[];
    const at = pages.findIndex((t) => t.includes('DETENTION RECORD'));
    expect(at).toBeGreaterThan(0);
    expect(pages[at - 1]).toContain('BILL OF LADING'); // the (sample) POD page comes first
    expect(pages[at]).toContain('Great Plains Packaging');
    expect(pages[at]).toContain('9035 Industrial Pkwy, Atlanta, GA 30336');
    expect(pages[at]).toContain('Automatic (geofence)');
    expect(pages[at]).toContain('Driver tap with GPS');
    expect(pages[at]).toContain('5 h 0 min');
    expect(pages[at]).toContain('3 hours'); // detention billed after 2 free hours
  });

  // ---- integration: GPS (plan 07) and ELD (plan 13) detention on the same stop make one extra charge
  describe('with ELD detention drafting', () => {
    const ATL = { lat: 33.749, lng: -84.388 }; // the ELD's stop point for "Atlanta, GA" (city centre, not the dock)
    let truckId = '';
    const eldDraft = async (loadId: string) => {
      // The ELD sync's own step, run here in-process on positions stored as a sync would store them.
      const { processLoad } = await import('../src/telematics');
      const { row } = await import('../src/db');
      const [l] = await db`select * from loads where id = ${loadId}`;
      const [co] = await db`select settings from companies where id = ${companyId}`;
      return processLoad(companyId, row(l), typeof co.settings === 'string' ? JSON.parse(co.settings) : co.settings);
    };
    const truckAtReceiver = async (loadId: string) => {
      await db`update loads set "truckId" = ${truckId} where id = ${loadId}`;
      await db`delete from truck_positions where "truckId" = ${truckId}`;
      // On site 5 h ago to 1 h ago (every 20 min), then gone.
      const pts = [...Array.from({ length: 13 }, (_, i) => ({ at: ago(5 * H - i * 20 * M), ...ATL })), { at: ago(50 * M), lat: 33.9, lng: -84.2 }];
      for (const p of pts)
        await db`insert into truck_positions ("companyId", "truckId", at, slot, lat, lng, source) values (${companyId}, ${truckId}, ${p.at}, ${Math.floor(Date.parse(p.at) / 300_000)}, ${p.lat}, ${p.lng}, 'samsara')`;
    };
    const gpsReport = async (loadId: string) => {
      const r = await send(driver, loadId, [
        { kind: 'tap_arrive', at: ago(5 * H), stopKey: 'delivery', source: 'tap', ...DOCK },
        { kind: 'tap_depart', at: ago(1 * H), stopKey: 'delivery', source: 'tap', ...DOCK },
      ]);
      const f = new FormData();
      f.set('data', JSON.stringify({ loadId, type: 'detention', visitId: r.json.detention[0].visitId }));
      return call('POST', `/loads/${loadId}/accessorials`, driver, f);
    };
    const detentions = (loadId: string) => db`select id, source, "visitId", evidence, status from accessorials where "loadId" = ${loadId} and type = 'detention'`;

    beforeAll(async () => {
      for (const [key, lat, lng] of [['NASHVILLE, TN', 36.1627, -86.7816], ['ATLANTA, GA', ATL.lat, ATL.lng]] as const)
        await db`insert into places (key, lat, lng, label, provider) values (${key}, ${lat}, ${lng}, ${key}, 'here') on conflict (key) do nothing`;
      truckId = `tk_gps_${rnd()}`;
      await db`insert into trucks (id, "companyId", unit) values (${truckId}, ${companyId}, ${`G${rnd()}`})`;
    });

    test('ELD drafts first: the GPS report attaches its evidence to that pending extra, no second one', async () => {
      const l = (await book()).json;
      await truckAtReceiver(l.id);
      expect((await eldDraft(l.id)).drafted).toBe(1);
      const [eld] = await detentions(l.id);
      expect(eld).toMatchObject({ source: 'eld', status: 'pending' });
      const a = await gpsReport(l.id);
      expect(a.status).toBe(200);
      expect(a.json).toMatchObject({ id: eld.id, source: 'eld', quantity: 2 });
      expect(a.json.visitId).toBeTruthy();
      expect(a.json.evidence).toMatchObject({ matchesGps: true, stop: { name: 'Great Plains Packaging' } });
      expect(await detentions(l.id)).toHaveLength(1);
      // The next ELD sync leaves it alone.
      expect((await eldDraft(l.id)).drafted).toBe(0);
      expect(await detentions(l.id)).toHaveLength(1);
    });

    test('GPS report first: the ELD skips that stop', async () => {
      const l = (await book()).json;
      const a = await gpsReport(l.id);
      expect(a.status).toBe(201);
      expect(a.json.stopCity).toBe('Atlanta, GA');
      await truckAtReceiver(l.id);
      expect((await eldDraft(l.id)).drafted).toBe(0);
      const all = await detentions(l.id);
      expect(all).toHaveLength(1);
      expect(all[0].visitId).toBe(a.json.visitId);
    });
  });

  // ---- 06 retention and the company switch
  test('location-purge deletes raw points past retention and keeps taps, geofence events and evidence', async () => {
    const l = (await book()).json;
    await db`update loads set status = 'in_transit', "pickedUpAt" = now() where id = ${l.id}`;
    await send(driver, l.id, [
      { kind: 'fix', at: ago(2 * H), source: 'update', ...FAR },
      { kind: 'enter', at: ago(90 * M), stopKey: 'delivery', source: 'geofence' },
    ]);
    // Age them past the 30 days.
    await db`update location_events set at = at - interval '31 days' where "loadId" = ${l.id}`;
    const r = await call('POST', '/cron/location-purge', '', {}, { 'x-cron-secret': CRON });
    expect(r.json.deleted).toBeGreaterThanOrEqual(1);
    const left = await db`select kind from location_events where "loadId" = ${l.id}`;
    expect(left.map((x: any) => x.kind)).toEqual(['enter']);
  });

  test('turning GPS off stops recording: uploads get 409 with stop, and the phone gets no loads', async () => {
    const l = (await book()).json;
    expect((await call('PATCH', '/settings', office, { gpsArrival: false })).json.gps.on).toBe(false);
    const r = await send(driver, l.id, [{ kind: 'tap_arrive', at: ago(M), stopKey: 'delivery', source: 'tap' }]);
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ gpsOff: true, stop: true });
    expect((await call('GET', '/me/trip-location', driver)).json).toMatchObject({ on: false, loads: [] });
    expect((await stops(driver, l.id)).json.gps.on).toBe(false);
    expect((await call('PATCH', '/settings', office, { gps: { mergeMinutes: 500 } })).status).toBe(422);
  });
});
