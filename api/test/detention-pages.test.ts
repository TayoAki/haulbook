// Per-broker detention terms, the broker notice, and missing POD pages, over HTTP.
// This file starts its own API (same database) with fakes for everything it needs, so no other suite sees AI or
// these fakes turned on: OpenRouter (the AI POD check), Resend (the notice email) and Expo push (the office alert).
// Ports: DETENTION_FAKE_AI_PORT (4790), DETENTION_API_PORT (4791), DETENTION_FAKE_RESEND_PORT (4792), DETENTION_FAKE_EXPO_PORT (4793).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { readFileSync } from 'node:fs';
import { extractText, getDocumentProxy } from 'unpdf';

const AI_PORT = Number(Bun.env.DETENTION_FAKE_AI_PORT ?? 4790);
const API_PORT = Number(Bun.env.DETENTION_API_PORT ?? 4791);
const RESEND_PORT = Number(Bun.env.DETENTION_FAKE_RESEND_PORT ?? 4792);
const EXPO_PORT = Number(Bun.env.DETENTION_FAKE_EXPO_PORT ?? 4793);
const API = `http://127.0.0.1:${API_PORT}/v1`;
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const CRON = Bun.env.CRON_SECRET ?? 'cron-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const rnd = () => Math.random().toString(36).slice(2, 8);
const H = 36e5, M = 6e4;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const phone = () => `7${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
const fx = (n: string) => readFileSync(`${import.meta.dir}/fixtures/pages/${n}.txt`, 'utf8');

// ---------------------------------------------------------------- fakes

/** The AI POD check: each test photo says which page it is ("SCENARIO=pod:<page>:<of>:<signed 0|1>"). */
const aiCalls: { schemaHasPages: boolean; scenarios: string[] }[] = [];
const fakeAi = Bun.serve({
  port: AI_PORT,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const body: any = await req.json().catch(() => ({}));
    if (!path.endsWith('/chat/completions')) return Response.json({ error: { message: 'not faked' } }, { status: 404 });
    const imgs = (body.messages?.[0]?.content ?? []).filter((p: any) => p.type === 'image_url').map((p: any) => Buffer.from(String(p.image_url.url).split(',')[1] ?? '', 'base64').toString('latin1'));
    const scenarios = imgs.map((b: string) => b.match(/SCENARIO=([\w:]+)/)?.[1] ?? 'none');
    const schemaHasPages = !!body.response_format?.json_schema?.schema?.properties?.pages;
    aiCalls.push({ schemaHasPages, scenarios });
    if (!schemaHasPages) return Response.json({ error: { message: 'model down' } }, { status: 503 });
    const pages = scenarios.map((s: string, i: number) => {
      const [, p, of, signed] = s.split(':');
      return { photo: i + 1, pageNumber: Number(p ?? 0), pageCount: Number(of ?? 0), receiverSignatureBlock: signed === '1', receiverSigned: signed === '1', signatureOnPage: 0 };
    });
    const signed = pages.some((p: any) => p.receiverSigned);
    const answer = { isDeliveryDocument: true, legible: true, signed, note: signed ? '' : 'No receiver signature found', pages };
    return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: 'stop' }], usage: { cost: 0.0004 } });
  },
});

const emails: { to: string[]; subject: string; html: string; reply_to?: string[] }[] = [];
const fakeResend = Bun.serve({
  port: RESEND_PORT,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === 'POST' && path === '/emails') {
      const b: any = await req.json();
      emails.push(b);
      return Response.json({ id: `re_${rnd()}${rnd()}` });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  },
});

type Push = { to: string; title: string; body: string; data: any };
const pushes: Push[] = [];
const fakeExpo = Bun.serve({
  port: EXPO_PORT,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/--/api/v2/push/send') {
      const m = (await req.json()) as Push[];
      pushes.push(...m);
      return Response.json({ data: m.map(() => ({ status: 'ok', id: `tk-${rnd()}` })) });
    }
    if (path === '/--/api/v2/push/getReceipts') return Response.json({ data: {} });
    return new Response('not found', { status: 404 });
  },
});

let server: ReturnType<typeof Bun.spawn> | null = null;
beforeAll(async () => {
  server = Bun.spawn(['bun', 'src/index.ts'], {
    cwd: `${import.meta.dir}/..`,
    env: {
      ...Bun.env, SAMPLE_PAGES: 'true', PORT: String(API_PORT), PUBLIC_URL: `http://127.0.0.1:${API_PORT}`,
      OPENROUTER_API_KEY: 'sk_test_x', OPENROUTER_API_BASE: `http://127.0.0.1:${AI_PORT}/api/v1`, AI_MODEL_FAST: 'fake/fast', AI_MODEL_STRONG: 'fake/strong', AI_FALLBACK_MODELS: '', ANTHROPIC_API_KEY: '',
      RESEND_API_KEY: 're_test_x', EMAIL_FROM: 'billing@mail.haulbook.test', RESEND_API_BASE: `http://127.0.0.1:${RESEND_PORT}`,
      EXPO_ACCESS_TOKEN: 'expo_test_x', EXPO_PUSH_API_BASE: `http://127.0.0.1:${EXPO_PORT}`,
      MILEAGE_PROVIDER: '', HERE_API_KEY: '', TELEMATICS_PROVIDERS: '', BILLING_ENFORCE: '',
    },
    stdout: 'ignore', stderr: Bun.env.DETENTION_API_LOG ? Bun.file(Bun.env.DETENTION_API_LOG) : 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${API}/health`)).ok) return; } catch { /* booting */ }
    await Bun.sleep(150);
  }
  throw new Error('detention test server did not start');
}, 30_000);
afterAll(async () => {
  server?.kill();
  fakeAi.stop(true);
  fakeResend.stop(true);
  fakeExpo.stop(true);
  await db.close();
});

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

async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(60);
  }
}

// ---------------------------------------------------------------- the fleet

let office = '', companyId = '', driverId = '', driver = '', brokerId = '', plainBrokerId = '';
const officeToken = `ExponentPushToken[det-office-${rnd()}]`;
const TERMS = { freeHours: 1, rate: 80, incrementMinutes: 30, maxAmount: 400, noticeMinutes: 15, noticeFrom: 'arrival', noticeEmail: 'tracking@bluewater.example', noticeTo: 'Track and trace', docs: ['in_out_times', 'gps_record'], note: '' };

const book = (b: Record<string, unknown> = {}) =>
  call('POST', '/loads', office, {
    loadNumber: `DT-${rnd()}`, pickupNumber: 'PU-1', brokerId, driverId, pickupCity: 'Nashville, TN', deliveryCity: 'Atlanta, GA',
    pickupAt: ago(10 * H), deliveryAt: ago(6 * H), rate: 2500,
    deliveryAddress: '9035 Industrial Pkwy, Atlanta, GA 30336', deliveryFacilityName: 'Great Plains Packaging', ...b,
  }).then((r) => { expect(r.status).toBe(201); return r.json; });
const report = (loadId: string, data: Record<string, unknown>) => {
  const f = new FormData();
  f.set('data', JSON.stringify({ loadId, type: 'detention', ...data }));
  return call('POST', `/loads/${loadId}/accessorials`, driver, f);
};
const gpsSend = (loadId: string, events: unknown[]) =>
  call('POST', `/loads/${loadId}/location`, driver, { deviceTime: new Date().toISOString(), events }, { 'idempotency-key': `b-${rnd()}${rnd()}` });
const cron = () => call('POST', '/cron/free-time-alerts', '', {}, { 'x-cron-secret': CRON });

beforeAll(async () => {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Detention ${rnd()} (safe to delete)`, mcNumber: 'MC 778899', name: 'Olga Office', email: `det-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  office = r.json.token;
  companyId = JSON.parse(atob(office.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid;
  const p = phone();
  driverId = (await call('POST', '/drivers', office, { name: 'Ana Driver', phone: p, pin: '654321' })).json.id;
  driver = (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token;
  brokerId = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: 'billing@bluewater.example' })).json.id;
  plainBrokerId = (await call('POST', '/brokers', office, { name: 'Plain Freight', email: 'ap@plain.example' })).json.id;
  expect((await call('POST', '/me/push-devices', office, { token: officeToken, platform: 'ios', lang: 'en' })).status).toBe(200);
  expect((await call('PATCH', '/me/notifications', office, { free_time_ending: true })).status).toBe(200);
  expect((await call('PATCH', '/settings', office, { gpsArrival: true })).status).toBe(200);
}, 30_000);

// ---------------------------------------------------------------- detention terms

describe('per-broker detention terms', () => {
  test('saved on the broker (bad values refused), shown with the broker; null clears them', async () => {
    expect((await call('PUT', `/brokers/${brokerId}/detention-terms`, office, { terms: { ...TERMS, freeHours: 30 } })).status).toBe(422);
    expect((await call('PUT', `/brokers/${brokerId}/detention-terms`, office, { terms: { ...TERMS, noticeEmail: 'not-an-email' } })).status).toBe(422);
    expect((await call('PUT', `/brokers/${brokerId}/detention-terms`, driver, { terms: TERMS })).status).toBe(403);
    const r = await call('PUT', `/brokers/${brokerId}/detention-terms`, office, { terms: TERMS });
    expect(r.status).toBe(200);
    expect(r.json.detentionTerms).toMatchObject({ freeHours: 1, rate: 80, incrementMinutes: 30, maxAmount: 400, noticeMinutes: 15, noticeFrom: 'arrival', noticeEmail: 'tracking@bluewater.example' });
    const snap = await call('GET', '/snapshot', office);
    expect(snap.json.brokers.find((b: any) => b.id === brokerId).detentionTerms.rate).toBe(80);
    expect(snap.json.brokers.find((b: any) => b.id === plainBrokerId).detentionTerms).toBeNull();
    const tmp = (await call('POST', '/brokers', office, { name: `Tmp ${rnd()}` })).json.id;
    await call('PUT', `/brokers/${tmp}/detention-terms`, office, { terms: TERMS });
    expect((await call('PUT', `/brokers/${tmp}/detention-terms`, office, { terms: null })).json.detentionTerms).toBeNull();
  });

  test("driver-reported detention: the broker's free time, rate and 30-minute steps; another broker keeps the company rule", async () => {
    const l = await book();
    // On site 4 h 10 min. Broker: 1 h free, $80/h, 30-min steps: 3 h 10 min -> 3.5 h = $280.
    const a = await report(l.id, { arrivedAt: ago(6 * H), departedAt: ago(6 * H - 250 * M) });
    expect(a.status).toBe(201);
    expect(a.json).toMatchObject({ unit: 'hour', quantity: 3.5, customerRate: 80, driverRate: 25 });
    // Company default: 2 h free, $50/h, quarter hours: 2 h 10 min -> 2.25 h.
    const other = await book({ brokerId: plainBrokerId });
    const b = await report(other.id, { arrivedAt: ago(6 * H), departedAt: ago(6 * H - 250 * M) });
    expect(b.json).toMatchObject({ quantity: 2.25, customerRate: 50, driverRate: 25 });
  });

  test('over the cap: one flat line at the maximum on the invoice; the driver share follows the company % of the broker rate', async () => {
    const snap = await call('GET', '/snapshot', office);
    const rules = snap.json.settings.rules;
    expect((await call('PATCH', '/settings', office, { rules: { ...rules, detention: { ...rules.detention, driverSharePct: 40 } } })).status).toBe(200);
    const l = await book();
    // 8 h on site: 7 h x $80 = $560, capped at $400. Driver: 7 h x $32 (40%) = $224, cut by 400/560 = $160.
    const a = await report(l.id, { arrivedAt: ago(9 * H), departedAt: ago(1 * H) });
    expect(a.json).toMatchObject({ unit: 'flat', quantity: 1, customerRate: 400, driverRate: 160 });
    expect((await call('PATCH', `/accessorials/${a.json.id}`, office, { status: 'approved' })).status).toBe(200);
    const inv = await call('POST', `/loads/${l.id}/invoice/draft`, office);
    expect(inv.json.lines.find((x: any) => x.label === 'Detention')).toEqual({ kind: 'accessorial', label: 'Detention', detail: 'Broker maximum per terms', amount: 400 });
    expect(inv.json.total).toBe(2900);
    // Driver pay: the settlements report counts the capped share.
    await db`update loads set status = 'delivered', "deliveredAt" = now() - interval '1 hour' where id = ${l.id}`;
    const rep = await call('GET', `/reports/settlements?from=${encodeURIComponent(ago(48 * H))}&to=${encodeURIComponent(ago(-H))}`, office);
    const item = rep.json.drivers.flatMap((d: any) => d.items).find((i: any) => i.loadId === l.id);
    expect(item.extras).toBe(160);
    // Back to the plain company rule for the tests below.
    await call('PATCH', '/settings', office, { rules });
  });

  test("GPS visits: the stop list, the report and its evidence use the broker's free time", async () => {
    const l = await book({ pickupAt: ago(8 * H), deliveryAt: ago(5 * H) });
    await db`update loads set status = 'in_transit' where id = ${l.id}`;
    const g = await gpsSend(l.id, [
      { kind: 'tap_arrive', at: ago(5 * H), stopKey: 'delivery', source: 'tap' },
      { kind: 'tap_depart', at: ago(3 * H + 20 * M), stopKey: 'delivery', source: 'tap' },
    ]);
    expect(g.status).toBe(200);
    // 1 h 40 min on site: over the broker's 1 h free time (under the company's 2 h).
    expect(g.json.detention).toHaveLength(1);
    const st = await call('GET', `/loads/${l.id}/stops`, office);
    expect(st.json.gps.freeHours).toBe(1);
    const a = await report(l.id, { visitId: g.json.detention[0].visitId });
    expect(a.status).toBe(201);
    expect(a.json).toMatchObject({ quantity: 1, customerRate: 80 }); // 40 min -> one 30-min step... rounded up to 1 h
    expect(a.json.evidence.freeHours).toBe(1);
  });

  test('ELD drafts priced by the broker terms', async () => {
    const ATL = { lat: 33.749, lng: -84.388 };
    for (const [key, lat, lng] of [['NASHVILLE, TN', 36.1627, -86.7816], ['ATLANTA, GA', ATL.lat, ATL.lng]] as const)
      await db`insert into places (key, lat, lng, label, provider) values (${key}, ${lat}, ${lng}, ${key}, 'here') on conflict (key) do nothing`;
    const truckId = `tk_det_${rnd()}`;
    await db`insert into trucks (id, "companyId", unit) values (${truckId}, ${companyId}, ${`D${rnd()}`})`;
    const l = await book();
    await db`update loads set "truckId" = ${truckId} where id = ${l.id}`;
    // At the receiver 5 h ago to 1 h ago (every 20 min), then gone: 4 h on site.
    const pts = [...Array.from({ length: 13 }, (_, i) => ({ at: ago(5 * H - i * 20 * M), ...ATL })), { at: ago(50 * M), lat: 33.9, lng: -84.2 }];
    for (const p of pts)
      await db`insert into truck_positions ("companyId", "truckId", at, slot, lat, lng, source) values (${companyId}, ${truckId}, ${p.at}, ${Math.floor(Date.parse(p.at) / 300_000)}, ${p.lat}, ${p.lng}, 'samsara')`;
    const { processLoad } = await import('../src/telematics');
    const { row } = await import('../src/db');
    const [lr] = await db`select * from loads where id = ${l.id}`;
    const [co] = await db`select settings from companies where id = ${companyId}`;
    expect((await processLoad(companyId, row(lr), typeof co.settings === 'string' ? JSON.parse(co.settings) : co.settings)).drafted).toBe(1);
    const [d] = await db`select unit, quantity, "customerRate", source from accessorials where "loadId" = ${l.id} and type = 'detention'`;
    // ~4 h on site, 1 h free, $80 in 30-min steps: 3 h (or 3.5 if the stop events round up) = $240-$280 (under the $400 cap).
    expect(d.source).toBe('eld');
    expect(Number(d.customerRate)).toBe(80);
    expect([3, 3.5]).toContain(Number(d.quantity));
  });
});

// ---------------------------------------------------------------- the broker notice

describe('Notify broker', () => {
  let loadId = '', loadNumber = '', noticeId = '';

  test('GPS arrival: the cron raises the office alert (push) when the broker notice comes due; nothing is emailed', async () => {
    const l = await book({ pickupAt: ago(5 * H), deliveryAt: ago(10 * M) });
    loadId = l.id;
    loadNumber = l.loadNumber;
    await db`update loads set status = 'in_transit' where id = ${l.id}`;
    // Arrived 10 minutes ago. Broker: notice within 15 min of arrival -> alert now (deadline in 5 min).
    expect((await gpsSend(l.id, [{ kind: 'tap_arrive', at: ago(10 * M), stopKey: 'delivery', source: 'tap' }])).status).toBe(200);
    const before = emails.length;
    const c = await cron();
    expect(c.status).toBe(200);
    expect(c.json.notices.alerted).toBeGreaterThanOrEqual(1);
    const push = await waitFor(() => pushes.find((m) => m.to === officeToken && m.title.startsWith(`#${loadNumber}: tell the broker by`)));
    expect(push.body).toContain('Great Plains Packaging');
    expect(push.body).not.toContain('Bluewater'); // no broker names on the lock screen
    expect(push.data).toEqual({ route: 'load', loadId });
    const open = await call('GET', '/detention-notices', office);
    const n = open.json.find((x: any) => x.loadId === loadId);
    expect(n).toMatchObject({ stopKey: 'delivery', arrivedFrom: 'gps', place: 'Great Plains Packaging', loadNumber, sentAt: null });
    noticeId = n.id;
    // Once per stop.
    await cron();
    await Bun.sleep(200);
    expect(pushes.filter((m) => m.title.startsWith(`#${loadNumber}: tell the broker`))).toHaveLength(1);
    expect(emails.length).toBe(before);
  });

  test('the pre-written email: load #, facility, arrival from GPS, appointment, free time end, the rate per terms', async () => {
    const r = await call('GET', `/loads/${loadId}/detention`, office);
    expect(r.status).toBe(200);
    expect(r.json.rule).toMatchObject({ source: 'broker', freeHours: 1, rate: 80, incrementMinutes: 30, maxAmount: 400 });
    expect(r.json.termsLine).toBe('1 h free, then $80/h in 30-min steps, up to $400. Notice within 15 min of arrival to tracking@bluewater.example.');
    const n = r.json.notices.find((x: any) => x.id === noticeId);
    expect(n.draft.to).toEqual(['tracking@bluewater.example']);
    expect(n.draft.subject).toBe(`Detention notice: load #${loadNumber} at Great Plains Packaging`);
    const t = n.draft.text as string;
    expect(t).toStartWith('Hello Track and trace,');
    expect(t).toContain(`detention notice for load #${loadNumber}`);
    expect(t).toContain('Facility: Great Plains Packaging, Atlanta, GA (Delivery)');
    expect(t).toMatch(/Arrived: .+ \(from GPS on the driver's phone\)/);
    expect(t).toMatch(/Appointment: \w{3} \d+, \d+:\d\d [AP]M/);
    expect(t).toMatch(/Free time ends: \w{3} \d+, \d+:\d\d [AP]M/);
    expect(t).toContain('Detention rate per your terms: $80/hour after 1 hour free, billed in 30-minute steps, up to $400');
    expect(t).toContain('The truck is still on site.');
    expect(t).toContain('in and out times on the BOL / POD, GPS or ELD record of arrival and departure');
    expect(t).toContain('Olga Office');
    // Free time ends 1 h after arrival (the broker's), not 2 h (the company's).
    expect(Date.parse(n.freeEndsAt) - Date.parse(n.arrivedAt)).toBe(H);
    expect(Date.parse(n.dueAt) - Date.parse(n.arrivedAt)).toBe(15 * M);
  });

  test('the office sends it (reviewed text); who and when is kept; a second send is refused', async () => {
    expect((await call('POST', `/detention-notices/${noticeId}/send`, driver, {})).status).toBe(403);
    expect((await call('POST', `/detention-notices/${noticeId}/send`, office, { to: ['nope'] })).status).toBe(422);
    const r = await call('POST', `/detention-notices/${noticeId}/send`, office, { to: ['tracking@bluewater.example', 'rep@bluewater.example'], body: 'Hello,\nTruck checked in at 10:05. Detention per your terms.\nOlga' });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ sentByName: 'Olga Office', sentTo: ['tracking@bluewater.example', 'rep@bluewater.example'] });
    expect(Date.now() - Date.parse(r.json.sentAt)).toBeLessThan(60_000);
    const mail = emails.find((e) => e.subject === `Detention notice: load #${loadNumber} at Great Plains Packaging`)!;
    expect(mail.to).toEqual(['tracking@bluewater.example', 'rep@bluewater.example']);
    expect(mail.html).toContain('Truck checked in at 10:05.');
    expect(mail.reply_to?.[0]).toMatch(/^det-.*@example\.com$/);
    expect((await call('POST', `/detention-notices/${noticeId}/send`, office, {})).status).toBe(409);
    const after = await call('GET', `/loads/${loadId}/detention`, office);
    const sentNotice = after.json.notices.find((x: any) => x.id === noticeId);
    expect(sentNotice).toMatchObject({ sentByName: 'Olga Office', message: 'Hello,\nTruck checked in at 10:05. Detention per your terms.\nOlga' });
    expect(sentNotice.draft).toBeUndefined();
    expect((await call('GET', '/detention-notices', office)).json.some((x: any) => x.id === noticeId)).toBe(false);
  });

  test('ELD arrival with no GPS: the alert comes from the truck, with a free-time push', async () => {
    const l = await book({ brokerId: plainBrokerId, pickupAt: ago(5 * H), deliveryAt: ago(H) });
    await db`update loads set status = 'in_transit' where id = ${l.id}`;
    // Company rule: 2 h free, no notice rule. Arrived 100 min ago: free time ends in 20 min.
    await db`insert into stop_events (id, "companyId", "loadId", "stopIndex", kind, at, source) values (${`se_${rnd()}`}, ${companyId}, ${l.id}, 1, 'arrive', ${ago(100 * M)}, 'eld')`;
    await cron();
    const push = await waitFor(() => pushes.find((m) => m.to === officeToken && m.title === `#${l.loadNumber}: free time ends in 30 min`));
    expect(push.body).toContain('Atlanta, GA');
    const n = (await call('GET', '/detention-notices', office)).json.find((x: any) => x.loadId === l.id);
    expect(n).toMatchObject({ arrivedFrom: 'eld', stopKey: 'delivery', dueAt: null });
    const d = (await call('GET', `/loads/${l.id}/detention`, office)).json;
    expect(d.rule.source).toBe('company');
    expect(d.notices[0].draft.to).toEqual(['ap@plain.example']);
    expect(d.notices[0].draft.text).toContain("(from the truck's ELD)");
    expect(d.notices[0].draft.text).toContain('Detention rate: $50/hour after 2 hours free');
  });

  test('driver-reported detention: Notify broker is offered from the load with the driver\'s times', async () => {
    const l = await book();
    await report(l.id, { arrivedAt: ago(7 * H), departedAt: ago(4 * H) });
    const d = (await call('GET', `/loads/${l.id}/detention`, office)).json;
    expect(d.notices).toHaveLength(1);
    expect(d.notices[0]).toMatchObject({ arrivedFrom: 'driver', stopKey: 'delivery', alertedAt: null });
    expect(d.notices[0].draft.text).toContain("(from the driver's report)");
  });

  test('the packet\'s detention record page says "Broker notified at ..."', async () => {
    const l = await book({ pickupAt: ago(8 * H), deliveryAt: ago(6 * H) });
    await db`update loads set status = 'in_transit' where id = ${l.id}`;
    const g = await gpsSend(l.id, [
      { kind: 'tap_arrive', at: ago(6 * H), stopKey: 'delivery', source: 'tap' },
      { kind: 'tap_depart', at: ago(3 * H), stopKey: 'delivery', source: 'tap' },
    ]);
    const a = await report(l.id, { visitId: g.json.detention[0].visitId });
    expect((await call('PATCH', `/accessorials/${a.json.id}`, office, { status: 'approved' })).status).toBe(200);
    const n = (await call('GET', `/loads/${l.id}/detention`, office)).json.notices[0];
    expect((await call('POST', `/detention-notices/${n.id}/send`, office, {})).status).toBe(200);
    const pod = new FormData();
    pod.append('type', 'pod');
    pod.append('samples', 'pod');
    expect((await call('POST', `/loads/${l.id}/documents`, driver, pod)).status).toBe(201);
    const p = await call('POST', `/loads/${l.id}/packet`, office);
    const pdf = new Uint8Array(await (await fetch(p.json.url)).arrayBuffer());
    const pages = (await extractText(await getDocumentProxy(pdf), { mergePages: false })).text as string[];
    const rec = pages.find((t) => t.includes('DETENTION RECORD'))!;
    expect(rec).toMatch(/Broker notified at \w{3} \d+, \d{4},? \d+:\d\d [AP]M/);
    expect(rec).toContain('tracking@bluewater.example');
    expect(rec).toContain('1 hours'); // free time per the broker's terms
    expect(rec).toContain('2 hours'); // 3 h on site, 1 h free
  });
});

// ---------------------------------------------------------------- missing pages

describe('missing POD pages', () => {
  const samplePod = (text: string, form?: FormData) => {
    const f = form ?? new FormData();
    f.append('type', 'pod');
    f.append('samples', 'pod');
    f.append('ocrText', text);
    return f;
  };
  const photo = (scenario: string) => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), ` fake jpeg SCENARIO=${scenario} `, new Uint8Array([0xff, 0xd9])], 'pod.jpg', { type: 'image/jpeg' });
  const parse = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);
  const docRow = async (id: string) => {
    const [r] = await db`select id, pages, "check", "pageCheck", "reviewStatus" from documents where id = ${id}`;
    return { ...r, check: parse(r.check), pageCheck: parse(r.pageCheck) };
  };
  const deliveredLoad = async (broker = plainBrokerId) => {
    const l = await book({ brokerId: broker });
    await db`update loads set status = 'delivered', "deliveredAt" = now() where id = ${l.id}`;
    const rc = new FormData();
    rc.append('type', 'rate_con');
    rc.append('samples', 'ratecon');
    await call('POST', `/loads/${l.id}/documents`, office, rc);
    return l;
  };

  test('from the phone\'s text: "page 2 of 2 is missing" and "signature is on page 2"; blocks billing; the request is prefilled', async () => {
    const l = await deliveredLoad();
    const d = await call('POST', `/loads/${l.id}/documents`, driver, samplePod(fx('pod-1of2-see-page2')));
    expect(d.status).toBe(201);
    expect(d.json.pageCheck).toMatchObject({ total: 2, missing: [2], signaturePage: 2, required: false, note: 'POD page 2 of 2 is missing', ask: "Please send POD page 2 with the receiver's signature", by: 'text' });
    // The signature is on the missing page, so the load can't be billed (even though nobody requires every page).
    const ex = await call('POST', '/packets/export', office, { loadIds: [l.id] });
    expect(ex.status).toBe(422);
    expect(ex.json.error).toContain(`#${l.loadNumber}: POD page 2 of 2 is missing, POD signature is on page 2, which we don't have`);
    // "Ask the driver" with no note: the note says which page.
    const req = await call('POST', `/loads/${l.id}/paperwork-request`, office, { types: ['pod'] });
    expect(req.json.note).toBe("Please send POD page 2 with the receiver's signature");
  });

  test('the missing page arrives from the driver: merged into the same POD in page order, checked again, request closed', async () => {
    const l = await deliveredLoad();
    const first = (await call('POST', `/loads/${l.id}/documents`, driver, samplePod(fx('pod-1of2-see-page2')))).json;
    await call('POST', `/loads/${l.id}/paperwork-request`, office, { types: ['pod'] });
    const second = await call('POST', `/loads/${l.id}/documents`, driver, samplePod(fx('pod-2of2-signed')));
    expect(second.status).toBe(201);
    expect(second.json.id).toBe(first.id);
    expect(second.json.pages).toHaveLength(2);
    expect(second.json.pageCheck).toMatchObject({ total: 2, have: [1, 2], missing: [], note: '' });
    const pods = await db`select id from documents where "loadId" = ${l.id} and type = 'pod'`;
    expect(pods).toHaveLength(1);
    expect((await db`select "closedAt" from paperwork_requests where "loadId" = ${l.id}`)[0].closedAt).not.toBeNull();
  });

  test('page 2 sent first, page 1 later: stored in page order', async () => {
    const l = await deliveredLoad();
    const p2 = (await call('POST', `/loads/${l.id}/documents`, driver, samplePod(fx('pod-2of2-signed')))).json;
    expect(p2.pageCheck).toMatchObject({ missing: [1], signatureMissing: false, note: 'POD page 1 of 2 is missing' });
    const merged = (await call('POST', `/loads/${l.id}/documents`, driver, samplePod(fx('pod-1of2-see-page2')))).json;
    expect(merged.id).toBe(p2.id);
    const [row] = await db`select "ocrText" from documents where id = ${p2.id}`;
    expect(row.ocrText.indexOf('Page 1 of 2')).toBeLessThan(row.ocrText.indexOf('Page 2 of 2'));
    expect(merged.pageCheck.pageNumbers).toEqual([1, 2]);
  });

  test('the broker (or the rate con) requires every page: a missing page blocks billing; a full rescan still replaces', async () => {
    expect((await call('PUT', `/brokers/${brokerId}/detention-terms`, office, { podAllPages: true })).json.podAllPages).toBe(true);
    const l = await deliveredLoad(brokerId);
    const d = (await call('POST', `/loads/${l.id}/documents`, driver, samplePod(fx('pod-2of2-signed')))).json;
    expect(d.pageCheck).toMatchObject({ required: true, requiredBy: 'broker', signatureMissing: false });
    const ex = await call('POST', '/packets/export', office, { loadIds: [l.id] });
    expect(ex.json.error).toContain('POD page 1 of 2 is missing');
    // Turning it off updates the open loads.
    await call('PUT', `/brokers/${brokerId}/detention-terms`, office, { podAllPages: false });
    expect((await docRow(d.id)).pageCheck.required).toBe(false);
    // Rate con text "ALL PAGES of the signed BOL/POD".
    const l2 = await deliveredLoad();
    await db`update documents set "ocrText" = ${fx('ratecon-all-pages')} where "loadId" = ${l2.id} and type = 'rate_con'`;
    const d2 = (await call('POST', `/loads/${l2.id}/documents`, driver, samplePod(fx('pod-2of2-signed')))).json;
    expect(d2.pageCheck).toMatchObject({ required: true, requiredBy: 'rate_con' });
    // Two pages that are not the missing one: a new POD, not a merge.
    const full = (await call('POST', `/loads/${l2.id}/documents`, driver, samplePod(`${fx('pod-1of2-see-page2')}\n--- page ---\n${fx('pod-2of2-signed')}`, (() => { const f = new FormData(); f.append('samples', 'pod'); return f; })()))).json;
    expect(full.id).not.toBe(d2.id);
    expect(full.pages).toHaveLength(2);
    expect(full.pageCheck.missing).toEqual([]);
  });

  test('from the inbox: a scan filed to the load joins the POD', async () => {
    const l = await deliveredLoad();
    const first = (await call('POST', `/loads/${l.id}/documents`, driver, samplePod(fx('pod-1of2-see-page2')))).json;
    const f = new FormData();
    f.append('type', 'pod');
    f.append('samples', 'pod');
    f.append('ocrText', 'Receiver signature: R. Diaz\nPage 2 of 2');
    const inbox = (await call('POST', '/documents', driver, f)).json;
    expect(inbox.loadId ?? null).toBeNull();
    const filed = await call('PATCH', `/documents/${inbox.id}`, office, { loadId: l.id });
    expect(filed.status).toBe(200);
    expect(filed.json.id).toBe(first.id);
    expect(filed.json.pages).toHaveLength(2);
    expect((await db`select id from documents where id = ${inbox.id}`)).toHaveLength(0);
  });

  test('AI path: the POD check returns page markers and signature blocks; the missing page merges and the check runs again', async () => {
    const l = await deliveredLoad();
    const f = new FormData();
    f.append('type', 'pod');
    f.append('files', photo('pod:1:2:0'));
    const d = (await call('POST', `/loads/${l.id}/documents`, driver, f)).json;
    expect(d.pageCheck ?? null).toBeNull(); // no text on the photo: the AI decides
    const checked = await waitFor(async () => { const r = await docRow(d.id); return r.pageCheck && r.check ? r : null; });
    expect(aiCalls.some((c) => c.schemaHasPages && c.scenarios.join() === 'pod:1:2:0')).toBe(true);
    expect(checked.check).toMatchObject({ signed: false, by: 'fake/fast' });
    expect(checked.pageCheck).toMatchObject({ by: 'ai', total: 2, missing: [2], signaturePage: 2, note: 'POD page 2 of 2 is missing', ask: "Please send POD page 2 with the receiver's signature" });
    const ex = await call('POST', '/packets/export', office, { loadIds: [l.id] });
    expect(ex.json.error).toContain("POD signature is on page 2, which we don't have");
    expect(ex.json.error).not.toContain('POD not signed');
    // Page 2 arrives (a photo, no text): merged, then the AI reads both pages.
    const g = new FormData();
    g.append('type', 'pod');
    g.append('files', photo('pod:2:2:1'));
    const m = (await call('POST', `/loads/${l.id}/documents`, driver, g)).json;
    expect(m.id).toBe(d.id);
    expect(m.pages).toHaveLength(2);
    const done = await waitFor(async () => { const r = await docRow(d.id); return r.check?.signed && r.pageCheck ? r : null; });
    expect(aiCalls.some((c) => c.scenarios.join() === 'pod:1:2:0,pod:2:2:1')).toBe(true);
    expect(done.pageCheck).toMatchObject({ missing: [], have: [1, 2] });
    const ex2 = await call('POST', '/packets/export', office, { loadIds: [l.id] });
    expect(String(ex2.json.error ?? '')).not.toContain('POD');
  });
});
