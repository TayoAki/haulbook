// Dispatch board over HTTP: the board data (days in the company time zone, rows, warnings, ELD hours), the overlap
// check, and assign / reassign / unassign through the existing load PATCH (push to the driver, pay prefill, truck,
// delivered and invoiced loads refused). Needs the API started like `./dev.sh api` (Expo push and Geotab pointed at
// the fakes below: FAKE_EXPO_PORT, FAKE_ELD_PORT).
import { afterAll, describe, expect, test } from 'bun:test';
import { addDay, dayIn, hoursShort, mondayOf, overlaps } from '../src/dispatch';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const rnd = () => Math.random().toString(36).slice(2, 8);
const phone = () => `8${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
const TZ = 'America/Chicago';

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

// ---- fake Expo push
type Msg = { to: string; title: string; body: string; data: any };
const pushes: Msg[] = [];
const fakeExpo = Bun.serve({
  port: Number(Bun.env.FAKE_EXPO_PORT ?? 4760),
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

// ---- fake Geotab (hours left)
const fakeEld = Bun.serve({
  port: Number(Bun.env.FAKE_ELD_PORT ?? 4761),
  async fetch(req) {
    const { method, params } = (await req.json()) as any;
    if (method === 'Authenticate') return Response.json({ result: { credentials: { database: params.database, userName: params.userName, sessionId: 's1' }, path: 'my.geotab.com' } });
    if (params.typeName === 'Device') return Response.json({ result: [{ id: 'gb1', name: 'Truck 77' }] });
    if (params.typeName === 'User') return Response.json({ result: [{ id: 'gx1', name: 'hal@x', firstName: 'Hal', lastName: 'Low' }] });
    if (params.typeName === 'DutyStatusAvailability') return Response.json({ result: [{ driver: { id: 'gx1' }, driving: '02:00:00', duty: '05:00:00', cycle: '10:00:00' }] });
    if (method === 'GetFeed') return Response.json({ result: { data: [], toVersion: '0000000000000000' } });
    return Response.json({ result: [] });
  },
});
afterAll(() => { fakeExpo.stop(true); fakeEld.stop(true); });

const sentTo = (token: string) => pushes.filter((m) => m.to === token);
async function waitFor<T>(fn: () => T | undefined | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(40);
  }
}

// ---- fixtures
async function company() {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Dispatch ${rnd()} (safe to delete)`, name: 'Dee Spatch', email: `dispatch-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  return r.json.token as string;
}
async function driver(o: string, name = `Driver ${rnd()}`) {
  const p = phone();
  const d = await call('POST', '/drivers', o, { name, phone: p, pin: '654321', confirmExtraSeat: true });
  expect(d.status).toBe(201);
  const login = await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' });
  expect(login.status).toBe(200);
  return { id: d.json.id as string, name, token: login.json.token as string };
}
async function truck(o: string, unit: string, driverId?: string) {
  const t = await call('POST', '/trucks', o, { unit, ...(driverId ? { driverId } : {}) });
  expect(t.status).toBe(201);
  return t.json.id as string;
}
/** A load from `pu` to `de` (ISO). */
async function book(o: string, pu: string, de: string, extra: Record<string, unknown> = {}) {
  const r = await call('POST', '/loads', o, { loadNumber: `D-${rnd()}`, pickupNumber: 'PU 1', pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: pu, deliveryAt: de, rate: 2400, miles: 450, ...extra });
  expect(r.status).toBe(201);
  return r.json;
}
/** Two weeks out, in Chicago: Monday of that week and an instant on day n at hh:00 Chicago (CST, UTC-6 in winter or -5 in summer). */
const WEEK = mondayOf(new Date(Date.now() + 14 * 864e5), TZ);
const at = (n: number, hh: number) => {
  const day = addDay(WEEK, n);
  const [y, m, d] = day.split('-').map(Number);
  for (const off of [6, 5]) {
    const iso = new Date(Date.UTC(y, m - 1, d, hh + off)).toISOString();
    if (dayIn(iso, TZ) === day && Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(new Date(iso))) === hh) return iso;
  }
  throw new Error('bad time');
};
const assign = (o: string, loadId: string, body: Record<string, unknown>) => call('PATCH', `/loads/${loadId}`, o, { confirmOverlap: false, ...body });

describe('pure rules', () => {
  test('overlap: touching end to start is fine, any shared time is an overlap', () => {
    const a = { id: 'a', pickupAt: '2026-01-01T10:00:00Z', deliveryAt: '2026-01-02T10:00:00Z' };
    expect(overlaps(a, { id: 'b', pickupAt: '2026-01-02T10:00:00Z', deliveryAt: '2026-01-03T10:00:00Z' })).toBe(false);
    expect(overlaps(a, { id: 'c', pickupAt: '2026-01-02T09:59:00Z', deliveryAt: '2026-01-03T10:00:00Z' })).toBe(true);
    expect(overlaps(a, { id: 'd', pickupAt: '2025-12-31T10:00:00Z', deliveryAt: '2026-01-05T10:00:00Z' })).toBe(true);
  });
  test('hours: cycle shorter than the drive, or drive time short on a pickup within a day', () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const soon = { pickupAt: '2026-01-01T20:00:00Z', miles: 500, status: 'booked' }; // 600 min
    expect(hoursShort({ driveMin: 700, shiftMin: 800, cycleMin: 3000 }, soon, now)).toBe(false);
    expect(hoursShort({ driveMin: 300, shiftMin: 800, cycleMin: 3000 }, soon, now)).toBe(true);
    expect(hoursShort({ driveMin: 300, shiftMin: 800, cycleMin: 3000 }, { ...soon, pickupAt: '2026-01-04T12:00:00Z' }, now)).toBe(false);
    expect(hoursShort({ driveMin: 700, shiftMin: 800, cycleMin: 500 }, { ...soon, pickupAt: '2026-01-04T12:00:00Z' }, now)).toBe(true);
    expect(hoursShort(null, soon, now)).toBe(false);
    expect(hoursShort({ driveMin: 1, shiftMin: 1, cycleMin: 1 }, { ...soon, miles: undefined }, now)).toBe(false);
    expect(hoursShort({ driveMin: 1, shiftMin: 1, cycleMin: 1 }, { ...soon, status: 'in_transit' }, now)).toBe(false);
  });
  test('weeks start Monday in the company time zone', () => {
    // Monday 03:00 UTC is still Sunday evening in Chicago: that week started six days earlier.
    expect(mondayOf(new Date('2026-12-14T03:00:00Z'), TZ)).toBe('2026-12-07');
    expect(mondayOf(new Date('2026-12-14T12:00:00Z'), TZ)).toBe('2026-12-14');
    expect(mondayOf(new Date('2026-12-14T03:00:00Z'), 'UTC')).toBe('2026-12-14');
  });
});

describe('dispatch board', () => {
  let o = '', ana: Awaited<ReturnType<typeof driver>>, bob: Awaited<ReturnType<typeof driver>>, cal: Awaited<ReturnType<typeof driver>>;
  let t1 = '', t2 = '';
  const L: Record<string, any> = {};

  test('board data: rows, days, spans, warnings', async () => {
    o = await company();
    ana = await driver(o, 'Ana Board');
    bob = await driver(o, 'Bob Board');
    cal = await driver(o, 'Cal NoTruck');
    t1 = await truck(o, `A${rnd()}`, ana.id);
    t2 = await truck(o, `B${rnd()}`, bob.id);
    L.ana1 = await book(o, at(0, 8), at(2, 14), { driverId: ana.id });
    L.ana2 = await book(o, at(1, 9), at(1, 18), { driverId: ana.id }); // overlaps ana1
    L.cal1 = await book(o, at(3, 8), at(3, 16), { driverId: cal.id }); // no truck
    L.open = await book(o, at(4, 7), at(5, 12));
    L.late = await book(o, at(6, 22), at(7, 6)); // Sunday night into next Monday
    L.next = await book(o, at(8, 8), at(8, 12)); // next week

    const r = await call('GET', `/dispatch/board?from=${WEEK}`, o);
    expect(r.status).toBe(200);
    const b = r.json;
    expect(b).toMatchObject({ from: WEEK, days: 7, to: addDay(WEEK, 6), timeZone: TZ });
    expect(b.dayList).toHaveLength(7);
    const ids = b.loads.map((l: any) => l.id);
    expect(ids).toContain(L.late.id);
    expect(ids).not.toContain(L.next.id);
    const one = (id: string) => b.loads.find((l: any) => l.id === id);
    expect(one(L.ana1.id)).toMatchObject({ startDay: WEEK, endDay: addDay(WEEK, 2), driverId: ana.id, truckId: t1, loadNumber: L.ana1.loadNumber });
    expect(one(L.late.id)).toMatchObject({ startDay: addDay(WEEK, 6), endDay: addDay(WEEK, 7), driverId: null });
    const kinds = (id: string) => one(id).warnings.map((w: any) => w.kind).sort();
    expect(kinds(L.ana1.id)).toEqual(['overlap', 'paperwork']);
    expect(one(L.ana1.id).warnings.find((w: any) => w.kind === 'overlap')).toMatchObject({ loadIds: [L.ana2.id] });
    expect(one(L.ana2.id).warnings.find((w: any) => w.kind === 'overlap').text).toContain(L.ana1.loadNumber);
    expect(kinds(L.cal1.id)).toEqual(['no_truck', 'paperwork']);
    expect(kinds(L.open.id)).toEqual(['paperwork']);
    const row = (id: string) => b.drivers.find((d: any) => d.id === id);
    expect(row(ana.id)).toMatchObject({ name: 'Ana Board', truckId: t1, active: true, status: 'available', hours: null });
    expect(row(cal.id).truckId).toBeNull();
    expect(b.trucks.map((x: any) => x.id)).toEqual(expect.arrayContaining([t1, t2]));
    expect(b.eld.connected).toBe(false);

    // One day / three days, default week, bad input, drivers can't see it.
    const d3 = (await call('GET', `/dispatch/board?from=${addDay(WEEK, 3)}&days=3`, o)).json;
    expect(d3.dayList).toEqual([addDay(WEEK, 3), addDay(WEEK, 4), addDay(WEEK, 5)]);
    expect(d3.loads.map((l: any) => l.id).sort()).toEqual([L.cal1.id, L.open.id].sort());
    const def = (await call('GET', '/dispatch/board', o)).json;
    expect(def.from).toBe(mondayOf(new Date(), TZ));
    expect((await call('GET', '/dispatch/board?from=next-week', o)).status).toBe(422);
    expect((await call('GET', `/dispatch/board?from=${WEEK}`, ana.token)).status).toBe(403);
  });

  test('a load on the board with a rate con has no paperwork warning', async () => {
    const f = new FormData();
    f.append('type', 'rate_con');
    f.append('files', new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(300).fill(1), 0xff, 0xd9])], 'rc.jpg', { type: 'image/jpeg' }));
    const up = await fetch(`${API}/loads/${L.open.id}/documents`, { method: 'POST', headers: { authorization: `Bearer ${o}` }, body: f });
    expect(up.status).toBeLessThan(300);
    const b = (await call('GET', `/dispatch/board?from=${WEEK}`, o)).json;
    expect(b.loads.find((l: any) => l.id === L.open.id).warnings).toEqual([]);
  });

  test('overlap check: 409 with details unless confirmed; the same answer from /dispatch/overlaps', async () => {
    // Bob's load runs Tue 06:00 → Wed 10:00; the open load (Fri→Sat) is free, ana2 (Tue) clashes.
    L.bob1 = await book(o, at(1, 6), at(2, 10), { driverId: bob.id });
    const check = await call('GET', `/dispatch/overlaps?loadId=${L.ana2.id}&driverId=${bob.id}`, o);
    expect(check.json.overlaps).toEqual([expect.objectContaining({ loadId: L.bob1.id, loadNumber: L.bob1.loadNumber, driverId: bob.id })]);

    const r = await assign(o, L.ana2.id, { driverId: bob.id });
    expect(r.status).toBe(409);
    expect(r.json.overlap).toBe(true);
    expect(r.json.error).toContain('Bob Board');
    expect(r.json.overlaps[0]).toMatchObject({ loadId: L.bob1.id, loadNumber: L.bob1.loadNumber });
    // Nothing changed.
    const snap = (await call('GET', '/snapshot', o)).json;
    expect(snap.loads.find((l: any) => l.id === L.ana2.id).driverId).toBe(ana.id);

    // Ending exactly when the other starts is not an overlap.
    const edge = await book(o, at(1, 0), at(1, 6));
    expect((await call('GET', `/dispatch/overlaps?loadId=${edge.id}&driverId=${bob.id}`, o)).json.overlaps).toEqual([]);
    expect((await call('GET', `/dispatch/overlaps?loadId=nope&driverId=${bob.id}`, o)).status).toBe(404);

    // Older callers (no confirmOverlap) keep today's behaviour.
    const legacy = await book(o, at(1, 7), at(1, 9));
    expect((await call('PATCH', `/loads/${legacy.id}`, o, { driverId: bob.id })).status).toBe(200);
  });

  test('assign from the board: the driver gets the push, pay is prefilled, the truck follows', async () => {
    const pt = `ExponentPushToken[disp${rnd()}${rnd()}]`;
    expect((await call('POST', '/me/push-devices', bob.token, { token: pt, platform: 'ios', appVersion: '1.0.0', lang: 'en' })).status).toBe(200);
    const pta = `ExponentPushToken[dispa${rnd()}${rnd()}]`;
    expect((await call('POST', '/me/push-devices', ana.token, { token: pta, platform: 'ios', appVersion: '1.0.0', lang: 'en' })).status).toBe(200);
    expect((await call('PUT', `/drivers/${bob.id}/pay`, o, { payBasis: { kind: 'per_mile', rate: 0.6 } })).status).toBe(200);
    expect((await call('PUT', `/drivers/${ana.id}/pay`, o, { payBasis: { kind: 'percent', rate: 25 } })).status).toBe(200);

    const r = await assign(o, L.open.id, { driverId: bob.id });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ driverId: bob.id, truckId: t2, driverPay: 270 });
    const m = await waitFor(() => sentTo(pt).find((x) => x.title === `New load #${L.open.loadNumber}`));
    expect(m.data).toMatchObject({ route: 'trip', loadId: L.open.id });

    // Reassign: Ana hears about it, her pay basis fills the pay, her truck comes along.
    const re = await assign(o, L.open.id, { driverId: ana.id });
    expect(re.status).toBe(200);
    expect(re.json).toMatchObject({ driverId: ana.id, truckId: t1, driverPay: 600 });
    await waitFor(() => sentTo(pta).find((x) => x.title === `New load #${L.open.loadNumber}`));

    const b = (await call('GET', `/dispatch/board?from=${WEEK}`, o)).json;
    expect(b.loads.find((l: any) => l.id === L.open.id)).toMatchObject({ driverId: ana.id, truckId: t1, driverPay: 600 });

    // Undo (the board sends the previous driver and pay back, confirmed).
    const undo = await assign(o, L.open.id, { driverId: bob.id, driverPay: 270, truckId: t2, confirmOverlap: true });
    expect(undo.json).toMatchObject({ driverId: bob.id, driverPay: 270, truckId: t2 });

    // Unassign (Unassigned row): no driver, no truck.
    const un = await assign(o, L.open.id, { driverId: '', coDriverId: '' });
    expect(un.status).toBe(200);
    expect(un.json.driverId ?? null).toBeNull();
    expect(un.json.truckId ?? null).toBeNull();
  });

  test('truck view: dropping on a truck sets the truck only', async () => {
    const r = await assign(o, L.cal1.id, { truckId: t2 });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ truckId: t2, driverId: cal.id });
    const b = (await call('GET', `/dispatch/board?from=${WEEK}`, o)).json;
    expect(b.loads.find((l: any) => l.id === L.cal1.id).warnings.map((w: any) => w.kind)).not.toContain('no_truck');
  });

  test('delivered and invoiced loads keep their driver', async () => {
    expect((await call('PATCH', `/loads/${L.cal1.id}`, o, { status: 'delivered', pickedUpAt: at(3, 8), deliveredAt: at(3, 16) })).status).toBe(200);
    const r = await assign(o, L.cal1.id, { driverId: bob.id, confirmOverlap: true });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ locked: true, status: 'delivered' });
    expect((await assign(o, L.cal1.id, { driverId: '' })).status).toBe(409);
    expect((await call('PATCH', `/loads/${L.cal1.id}`, o, { status: 'invoiced' })).status).toBe(200);
    expect((await assign(o, L.cal1.id, { driverId: bob.id })).json.locked).toBe(true);
    const snap = (await call('GET', '/snapshot', o)).json;
    expect(snap.loads.find((l: any) => l.id === L.cal1.id).driverId).toBe(cal.id);
  });

  test('ELD hours show on the driver row and warn on a load that needs more', async () => {
    const health = (await call('GET', '/health')).json;
    if (!health?.eld?.geotab) return; // Geotab not configured on this server
    const g = await call('POST', '/eld/geotab', o, { database: 'hb_dispatch', userName: 'haulbook-api', password: 'x' });
    expect(g.status).toBe(200);
    expect((await call('POST', '/eld/match', o, { drivers: [{ provider: 'geotab', externalId: 'gx1', driverId: bob.id }] })).status).toBe(200);
    // Tomorrow, 1,000 miles (20 h of driving) for Bob, who has 2 h of driving and 10 h of cycle left.
    const soon = new Date(Date.now() + 6 * 36e5).toISOString(), end = new Date(Date.now() + 40 * 36e5).toISOString();
    const long = await book(o, soon, end, { driverId: bob.id, miles: 1000 });
    const from = mondayOf(new Date(), TZ);
    const b = (await call('GET', `/dispatch/board?from=${from}&days=14`, o)).json;
    expect(b.eld.connected).toBe(true);
    expect(b.drivers.find((d: any) => d.id === bob.id).hours).toMatchObject({ driveMin: 120, cycleMin: 600 });
    expect(b.drivers.find((d: any) => d.id === ana.id).hours).toBeNull();
    const l = b.loads.find((x: any) => x.id === long.id);
    expect(l.minutesNeeded).toBe(1200);
    expect(l.warnings.map((w: any) => w.kind)).toContain('hours');
  });
});
