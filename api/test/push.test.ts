// Push notifications (plan 02) over HTTP against a fake Expo push service: which phones get which text,
// that the office action still succeeds when Expo fails, batching, receipts, office preferences,
// and the store-readiness endpoints (company deletion, privacy page, version gate).
// Needs the API started with EXPO_ACCESS_TOKEN=expo_test_x EXPO_PUSH_API_BASE=http://127.0.0.1:4112
// (FAKE_EXPO_PORT), e.g. `EXPO_ACCESS_TOKEN=expo_test_x EXPO_PUSH_API_BASE=http://127.0.0.1:4112 ./dev.sh api`.
import { afterAll, describe, expect, test } from 'bun:test';
import { addOfficeLogin } from './helpers';
import { SQL } from 'bun';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const CRON = Bun.env.CRON_SECRET ?? 'cron-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(300).fill(1), 0xff, 0xd9]);
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();
const phone = () => `8${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
const tok = (tag = '') => `ExponentPushToken[${tag}${rnd()}${rnd()}]`;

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

// ---- fake Expo push service
type Msg = { to: string; title: string; body: string; data: any; channelId: string };
const ex = {
  requests: [] as { auth: string; messages: Msg[] }[],
  fail500: 0,
  /** Tokens whose receipt says DeviceNotRegistered (the app was deleted). */
  deadLater: new Set<string>(),
  /** Tokens Expo refuses at send time. */
  deadNow: new Set<string>(),
  tickets: new Map<string, string>(),
  receiptCalls: 0,
};
const fake = Bun.serve({
  port: Number(Bun.env.FAKE_EXPO_PORT ?? 4112),
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/--/api/v2/push/send') {
      if (ex.fail500 > 0) { ex.fail500--; return new Response('{"errors":[{"code":"INTERNAL"}]}', { status: 500 }); }
      const messages = (await req.json()) as Msg[];
      ex.requests.push({ auth: req.headers.get('authorization') ?? '', messages });
      return Response.json({
        data: messages.map((m) => {
          if (ex.deadNow.has(m.to)) return { status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered', expoPushToken: m.to } };
          const id = `tk-${rnd()}${rnd()}`;
          ex.tickets.set(id, m.to);
          return { status: 'ok', id };
        }),
      });
    }
    if (path === '/--/api/v2/push/getReceipts') {
      ex.receiptCalls++;
      const { ids } = (await req.json()) as { ids: string[] };
      const data: Record<string, unknown> = {};
      for (const id of ids) {
        const to = ex.tickets.get(id);
        if (!to) continue;
        data[id] = ex.deadLater.has(to) ? { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' };
      }
      return Response.json({ data });
    }
    return new Response('not found', { status: 404 });
  },
});
afterAll(async () => { fake.stop(true); await db.close(); });

const sentTo = (token: string) => ex.requests.flatMap((r) => r.messages).filter((m) => m.to === token);
async function waitFor<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 10000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(40);
  }
}
/** Pushes are sent in the background; give a send that should NOT happen time to show up. */
const settle = () => Bun.sleep(400);

// ---- fixtures
async function company() {
  const email = `push-${rnd()}@example.com`;
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Push test ${rnd()} (safe to delete)`, name: 'Owner Olga', email, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  return { token: r.json.token as string, id: r.json.user.id as string, email };
}
async function driver(office: string, name = `Driver ${rnd()}`) {
  const p = phone();
  const d = await call('POST', '/drivers', office, { name, phone: p, pin: '654321', confirmExtraSeat: true });
  expect(d.status).toBe(201);
  const login = await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' });
  expect(login.status).toBe(200);
  return { id: d.json.id as string, token: login.json.token as string };
}
const register = (token: string, pushToken: string, lang: 'en' | 'es' = 'en', platform = 'ios') =>
  call('POST', '/me/push-devices', token, { token: pushToken, platform, appVersion: '1.0.0', lang });
const book = (office: string, extra: Record<string, unknown> = {}) =>
  call('POST', '/loads', office, { loadNumber: `P-${rnd()}`, pickupNumber: 'PU 1', pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: day(1), deliveryAt: day(2), rate: 2875, driverPay: 912, ...extra });
const pushOf = async (office: string, driverId: string) => (await call('GET', '/snapshot', office)).json.drivers.find((d: any) => d.id === driverId)?.push;
const noMoney = (m: Msg) => { expect(`${m.title} ${m.body}`).not.toMatch(/\$|2875|912|\d+\.\d\d/); };

test('server reports push as configured', async () => {
  const h = await call('GET', '/health');
  expect(h.json.push).toBe(true);
  expect(h.json).toHaveProperty('minAppVersion');
  expect(h.json.storeUrls).toBeDefined();
});

describe('phones register for push', () => {
  test('a driver phone registers; the office sees on / off / never', async () => {
    const o = await company();
    const a = await driver(o.token), b = await driver(o.token), c = await driver(o.token);
    expect((await register(a.token, tok())).status).toBe(200);
    expect((await call('POST', '/me/push-devices', b.token, { permission: 'denied' })).status).toBe(200);
    expect(await pushOf(o.token, a.id)).toBe('on');
    expect(await pushOf(o.token, b.id)).toBe('off');
    expect(await pushOf(o.token, c.id)).toBe('never');
    expect((await register(a.token, 'not-a-token')).status).toBe(422);
  });

  test('the same phone signing in as another driver moves to them; sign-out removes it', async () => {
    const o = await company();
    const a = await driver(o.token), b = await driver(o.token);
    const t = tok('shared');
    await register(a.token, t);
    await register(b.token, t);
    expect(await pushOf(o.token, a.id)).toBe('never');
    expect(await pushOf(o.token, b.id)).toBe('on');
    // Assigned to the driver who left the phone: nothing. To the one holding it: one push.
    const la = await book(o.token, { driverId: a.id });
    expect(la.status).toBe(201);
    const lb = await book(o.token, { driverId: b.id });
    const m = await waitFor(() => sentTo(t).find((x) => x.data.loadId === lb.json.id));
    expect(m.title).toBe(`New load #${lb.json.loadNumber}`);
    await settle();
    expect(sentTo(t).some((x) => x.data.loadId === la.json.id)).toBe(false);
    // Only the phone's own user can remove it.
    expect((await call('DELETE', `/me/push-devices/${encodeURIComponent(t)}`, a.token)).status).toBe(404);
    expect((await call('DELETE', `/me/push-devices/${encodeURIComponent(t)}`, b.token)).status).toBe(200);
    const lc = await book(o.token, { driverId: b.id });
    await settle();
    expect(sentTo(t).some((x) => x.data.loadId === lc.json.id)).toBe(false);
  });

  test('pushes never cross companies', async () => {
    const o1 = await company(), o2 = await company();
    const d1 = await driver(o1.token), d2 = await driver(o2.token);
    const t1 = tok(), t2 = tok();
    await register(d1.token, t1);
    await register(d2.token, t2);
    const l = await book(o1.token, { driverId: d1.id });
    await waitFor(() => sentTo(t1).length);
    await settle();
    expect(sentTo(t2)).toHaveLength(0);
    // Company 2 can't point its load at company 1's driver either.
    expect((await book(o2.token, { driverId: d1.id })).status).toBe(422);
    expect(l.status).toBe(201);
  });

  test('the old single-token endpoint still works for old builds', async () => {
    const o = await company();
    const d = await driver(o.token);
    const t = tok('old');
    expect((await call('POST', '/me/push-token', d.token, { token: t })).status).toBe(200);
    await book(o.token, { driverId: d.id });
    await waitFor(() => sentTo(t).length);
  });
});

describe('notify: driver events', () => {
  test('assigning a load reaches every phone of the driver and co-driver, in their language, never the office', async () => {
    const o = await company();
    const d = await driver(o.token), co = await driver(o.token);
    const en = tok('en'), es = tok('es'), coT = tok('co'), officeT = tok('office');
    await register(d.token, en, 'en');
    await register(d.token, es, 'es', 'android');
    await register(co.token, coT, 'es');
    await register(o.token, officeT);
    const before = ex.requests.length;
    const l = await book(o.token, { driverId: d.id, coDriverId: co.id });
    expect(l.status).toBe(201);
    const mEn = await waitFor(() => sentTo(en)[0]);
    const mEs = await waitFor(() => sentTo(es)[0]);
    await waitFor(() => sentTo(coT)[0]);
    expect(mEn.title).toBe(`New load #${l.json.loadNumber}`);
    expect(mEn.body).toBe('Dallas → Memphis');
    expect(mEs.title).toBe(`Nueva carga #${l.json.loadNumber}`);
    expect(mEn.data).toEqual({ route: 'trip', loadId: l.json.id });
    expect(mEn.channelId).toBe('loads');
    [mEn, mEs].forEach(noMoney);
    expect(ex.requests.slice(before).every((r) => r.auth === 'Bearer expo_test_x')).toBe(true);
    await settle();
    expect(sentTo(officeT)).toHaveLength(0);
  });

  test('Expo failing (500) never fails the office action', async () => {
    const o = await company();
    const d = await driver(o.token);
    await register(d.token, tok());
    ex.fail500 = 1;
    const l = await book(o.token, { driverId: d.id });
    expect(l.status).toBe(201);
    await waitFor(() => ex.fail500 === 0);
    // And the next push goes out normally.
    const t = tok();
    await register(d.token, t);
    await call('PATCH', `/loads/${l.json.id}`, o.token, { pickupNumber: 'PU 77' });
    await waitFor(() => sentTo(t).length);
  });

  test('250 phones go out as three requests of at most 100', async () => {
    const o = await company();
    const d = await driver(o.token);
    const tokens = Array.from({ length: 250 }, (_, i) => tok(`bulk${i}-`));
    for (let i = 0; i < tokens.length; i += 25) await Promise.all(tokens.slice(i, i + 25).map((t) => register(d.token, t)));
    const set = new Set(tokens);
    const before = ex.requests.length;
    await book(o.token, { driverId: d.id });
    await waitFor(() => tokens.every((t) => sentTo(t).length === 1), 20000);
    const mine = ex.requests.slice(before).filter((r) => r.messages.some((m) => set.has(m.to)));
    expect(mine).toHaveLength(3);
    expect(mine.map((r) => r.messages.length).sort((a, b) => a - b)).toEqual([50, 100, 100]);
  });

  test('office edits to pickup time, pickup number or stops tell the driver; other edits and driver taps do not', async () => {
    const o = await company();
    const d = await driver(o.token);
    const t = tok();
    await register(d.token, t, 'es');
    const l = await book(o.token, { driverId: d.id });
    await waitFor(() => sentTo(t).length === 1);
    await call('PATCH', `/loads/${l.json.id}`, o.token, { notes: 'call ahead', rate: 3000 });
    await call('PATCH', `/loads/${l.json.id}`, o.token, { pickupAt: l.json.pickupAt }); // same time: no change
    await settle();
    expect(sentTo(t)).toHaveLength(1);
    await call('PATCH', `/loads/${l.json.id}`, o.token, { pickupNumber: 'PU 9', stops: [{ city: 'Texarkana, TX', type: 'pickup' }] });
    const m = await waitFor(() => sentTo(t)[1]);
    expect(m.title).toBe(`Cambió la carga #${l.json.loadNumber}`);
    expect(m.body).toContain('número de recogida');
    expect(m.body).toContain('paradas');
    noMoney(m);
    // The driver's own status tap: no push to the driver.
    expect((await call('PATCH', `/loads/${l.json.id}`, d.token, { status: 'in_transit' })).status).toBe(200);
    await settle();
    expect(sentTo(t)).toHaveLength(2);
  });

  test('paperwork and rescan requests open the scan screen', async () => {
    const o = await company();
    const d = await driver(o.token);
    const t = tok();
    await register(d.token, t);
    const l = await book(o.token, { driverId: d.id });
    await waitFor(() => sentTo(t).length === 1);
    expect((await call('POST', `/loads/${l.json.id}/paperwork-request`, o.token, { types: ['pod', 'bol'], note: 'Lumper was $300' })).status).toBe(201);
    const p = await waitFor(() => sentTo(t)[1]);
    expect(p.title).toBe(`Paperwork needed for #${l.json.loadNumber}`);
    expect(p.body).toBe('Please scan: POD, BOL');
    expect(p.data).toMatchObject({ route: 'scan', loadId: l.json.id, type: 'pod' });
    expect(p.channelId).toBe('paperwork');
    noMoney(p);
    const f = new FormData();
    f.append('type', 'pod');
    f.append('files', new File([JPEG], 'p.jpg', { type: 'image/jpeg' }));
    const doc = await call('POST', `/loads/${l.json.id}/documents`, d.token, f);
    expect(doc.status).toBe(201);
    await call('PATCH', `/documents/${doc.json.id}`, o.token, { reviewStatus: 'rescan', reviewNote: 'Blurry' });
    const r = await waitFor(() => sentTo(t)[2]);
    expect(r.title).toBe('Please rescan your paperwork');
    expect(r.data).toMatchObject({ route: 'scan', loadId: l.json.id, type: 'pod' });
  });

  test('an approved or rejected extra charge tells the driver, without amounts', async () => {
    const o = await company();
    const d = await driver(o.token);
    const t = tok();
    await register(d.token, t);
    const l = await book(o.token, { driverId: d.id });
    await waitFor(() => sentTo(t).length === 1);
    const f = new FormData();
    f.append('data', JSON.stringify({ type: 'lumper', amountPaid: 185 }));
    const a = await call('POST', `/loads/${l.json.id}/accessorials`, d.token, f);
    expect(a.status).toBe(201);
    await call('PATCH', `/accessorials/${a.json.id}`, o.token, { status: 'approved' });
    const m = await waitFor(() => sentTo(t)[1]);
    expect(m.title).toBe('Extra charge approved');
    expect(m.body).toBe(`Lumper on load #${l.json.loadNumber}`);
    noMoney(m);
    expect(m.body).not.toContain('185');
    // Saving again with the same status doesn't repeat it.
    await call('PATCH', `/accessorials/${a.json.id}`, o.token, { status: 'approved', quantity: 1 });
    await settle();
    expect(sentTo(t)).toHaveLength(2);
  });
});

describe('notify: receipts', () => {
  test('a phone Expo reports as not registered is turned off by the receipts job', async () => {
    const o = await company();
    const d = await driver(o.token);
    const dead = tok('dead'), alive = tok('alive');
    await register(d.token, dead);
    await register(d.token, alive);
    ex.deadLater.add(dead);
    await book(o.token, { driverId: d.id });
    await waitFor(() => sentTo(dead).length && sentTo(alive).length);
    // Tickets are stored after Expo answers.
    await waitFor(async () => (await db`select count(*)::int as n from push_tickets t join push_devices p on p.id = t."deviceId" where p."userId" = ${d.id}`)[0].n >= 2);
    // Receipts are read 15 minutes after sending: move this test's tickets back in time.
    await db`update push_tickets set "sentAt" = now() - interval '20 minutes' where "deviceId" in (select id from push_devices where "userId" = ${d.id})`;
    const r = await call('POST', '/cron/push-receipts', '', undefined, { 'x-cron-secret': CRON });
    expect(r.status).toBe(200);
    expect(r.json.disabled).toBeGreaterThanOrEqual(1);
    expect(await pushOf(o.token, d.id)).toBe('on'); // the other phone still works
    await book(o.token, { driverId: d.id });
    await waitFor(() => sentTo(alive).length === 2);
    await settle();
    expect(sentTo(dead)).toHaveLength(1);
  });

  test('a phone refused at send time is turned off straight away', async () => {
    const o = await company();
    const d = await driver(o.token);
    const t = tok('gone');
    ex.deadNow.add(t);
    await register(d.token, t);
    await book(o.token, { driverId: d.id });
    await waitFor(() => sentTo(t).length);
    await waitFor(async () => (await pushOf(o.token, d.id)) === 'off');
  });

  test('the receipts job needs the cron secret', async () => {
    expect((await call('POST', '/cron/push-receipts', '', undefined, { 'x-cron-secret': 'nope' })).status).toBe(403);
  });
});

describe('notify: office events and preferences', () => {
  test('extra charge waiting is on by default; others only after opting in; never to the actor', async () => {
    const o = await company();
    const d = await driver(o.token, 'Rosa Diaz');
    // A second office user (the dispatcher) with the app installed.
    const email = `disp-${rnd()}@example.com`;
    expect((await addOfficeLogin(API, o.token, { name: 'Dispatch Dan', email, password: 'password123', confirmExtraSeat: true })).status).toBe(201);
    const disp = (await call('POST', '/auth/office/login', '', { email, password: 'password123' })).json.token as string;
    const ownerT = tok('owner'), dispT = tok('disp');
    await register(o.token, ownerT);
    await register(disp, dispT);
    const prefs = await call('GET', '/me/notifications', disp);
    expect(prefs.json.prefs).toEqual({ extra_reported: true, pod_arrived: false, scan_unmatched: false, load_delivered: false });
    expect((await call('PATCH', '/me/notifications', d.token, { pod_arrived: true })).status).toBe(403);

    const l = await book(o.token, { driverId: d.id });
    const f = new FormData();
    f.append('data', JSON.stringify({ type: 'detention', arrivedAt: day(1), departedAt: new Date(Date.parse(day(1)) + 5 * 3600e3).toISOString() }));
    expect((await call('POST', `/loads/${l.json.id}/accessorials`, d.token, f)).status).toBe(201);
    const m = await waitFor(() => sentTo(dispT).find((x) => x.data.route === 'extra'));
    expect(m.title).toBe('Extra charge to review');
    expect(m.body).toBe(`#${l.json.loadNumber}: Detention reported by Rosa Diaz`);
    noMoney(m);
    await waitFor(() => sentTo(ownerT).find((x) => x.data.route === 'extra'));

    // Delivered + POD: off by default.
    await call('PATCH', `/loads/${l.json.id}`, d.token, { status: 'in_transit' });
    await call('PATCH', `/loads/${l.json.id}`, d.token, { status: 'delivered' });
    await settle();
    expect(sentTo(dispT).some((x) => x.title.endsWith('delivered'))).toBe(false);

    expect((await call('PATCH', '/me/notifications', disp, { pod_arrived: true, load_delivered: true, scan_unmatched: true })).json.prefs.pod_arrived).toBe(true);
    const pod = new FormData();
    pod.append('type', 'pod');
    pod.append('files', new File([JPEG], 'p.jpg', { type: 'image/jpeg' }));
    expect((await call('POST', `/loads/${l.json.id}/documents`, d.token, pod)).status).toBe(201);
    const p = await waitFor(() => sentTo(dispT).find((x) => x.title.startsWith('POD in')));
    expect(p.data).toEqual({ route: 'load', loadId: l.json.id });

    // An unmatched scan, uploaded by the dispatcher: the dispatcher (the actor) gets nothing.
    const scan = new FormData();
    scan.append('type', 'other');
    scan.append('files', new File([JPEG], 'p.jpg', { type: 'image/jpeg' }));
    expect((await call('POST', '/documents', disp, scan)).status).toBe(201);
    // From the driver: the dispatcher hears about it.
    expect((await call('POST', '/documents', d.token, scan)).status).toBe(201);
    const u = await waitFor(() => sentTo(dispT).find((x) => x.data.route === 'doc'));
    expect(u.body).toBe('From Rosa Diaz. File it in the inbox.');
    await settle();
    expect(sentTo(dispT).filter((x) => x.data.route === 'doc')).toHaveLength(1);
    // The owner kept the defaults: no POD or scan pushes.
    expect(sentTo(ownerT).some((x) => x.data.route === 'doc' || x.title.startsWith('POD in'))).toBe(false);
  });
});

describe('store readiness', () => {
  test('privacy policy page is served', async () => {
    const res = await fetch(`${API}/privacy`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('privacy policy');
  });

  test('only the owner can delete the company; it turns off every login and phone at once', async () => {
    const o = await company();
    const d = await driver(o.token);
    const t = tok();
    await register(d.token, t);
    const email = `second-${rnd()}@example.com`;
    await addOfficeLogin(API, o.token, { name: 'Second', email, password: 'password123', confirmExtraSeat: true });
    const second = (await call('POST', '/auth/office/login', '', { email, password: 'password123' })).json.token as string;
    expect((await call('GET', '/me/company/deletion', o.token)).json.canDelete).toBe(true);
    expect((await call('GET', '/me/company/deletion', second)).json.canDelete).toBe(false);
    expect((await call('POST', '/me/company/delete', second, { confirm: 'x' })).status).toBe(403);
    expect((await call('POST', '/me/company/delete', d.token, { confirm: 'x' })).status).toBe(403);
    expect((await call('POST', '/me/company/delete', o.token, { confirm: 'wrong name' })).status).toBe(422);
    const snap = await call('GET', '/snapshot', o.token);
    const del = await call('POST', '/me/company/delete', o.token, { confirm: snap.json.settings.companyName.toUpperCase() });
    expect(del.status).toBe(200);
    for (const tk of [o.token, second, d.token]) expect((await call('GET', '/me', tk)).status).toBe(401);
    expect((await call('POST', '/auth/office/login', '', { email: o.email, password: 'password123' })).status).toBe(401);
    const [q] = await db`select status from company_deletions where "companyId" = (select "companyId" from users where id = ${o.id})`;
    expect(q.status).toBe('queued');
    const [n] = await db`select count(*)::int as n from push_devices where token = ${t}`;
    expect(n.n).toBe(0);
  });
});
