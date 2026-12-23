// Regression tests for the gaps found by the 1,000-user persona simulation (Dec 2026).
// Run against a live server like e2e.test.ts: API_URL (default http://127.0.0.1:3100), SETUP_KEY.
import { describe, expect, test } from 'bun:test';
import { addOfficeLogin } from './helpers';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(200).fill(1), 0xff, 0xd9]);
const HEIC = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode('ftypheic'), 0, 0, 0, 0, ...new TextEncoder().encode('mif1heic'), ...new Array(200).fill(7)]);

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
const form = (fields: Record<string, string>, files: { bytes: Uint8Array; type: string }[] = []) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  files.forEach((x, i) => f.append('files', new File([x.bytes], `p${i}`, { type: x.type })));
  return f;
};
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();
const rnd = () => Math.random().toString(36).slice(2, 8);
const phone = () => `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;

async function company() {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Gap test ${rnd()} (safe to delete)`, name: 'Owner', email: `gap-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  return r.json.token as string;
}
async function driver(office: string, p = phone(), pin = '654321') {
  const d = await call('POST', '/drivers', office, { name: `Driver ${rnd()}`, phone: p, pin });
  expect(d.status).toBe(201);
  const login = await call('POST', '/auth/driver/login', '', { phone: p, pin });
  return { id: d.json.id as string, phone: p, pin, token: login.json?.token as string, login };
}
const book = (office: string, extra: Record<string, unknown> = {}) =>
  call('POST', '/loads', office, { loadNumber: `T-${rnd()}`, pickupNumber: 'PU 1', pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: day(0), deliveryAt: day(1), rate: 1500, ...extra });

describe('booking validation', () => {
  test('duplicate load number is refused unless confirmed', async () => {
    const o = await company();
    const a = await book(o, { loadNumber: 'DUP-1' });
    expect(a.status).toBe(201);
    expect((await book(o, { loadNumber: 'dup-1' })).status).toBe(409);
    expect((await book(o, { loadNumber: 'DUP-1', allowDuplicate: true })).status).toBe(201);
  });
  test('delivery before pickup and free-text dates are refused (no 500)', async () => {
    const o = await company();
    expect((await book(o, { pickupAt: day(3), deliveryAt: day(1) })).status).toBe(422);
    expect((await book(o, { pickupAt: 'tomorrow 8am', deliveryAt: 'friday' })).status).toBe(422);
  });
  test('multi-stop loads keep their stops', async () => {
    const o = await company();
    const r = await book(o, { stops: [{ city: 'Little Rock, AR', type: 'delivery' }] });
    expect(r.status).toBe(201);
    expect(r.json.stops).toEqual([{ city: 'Little Rock, AR', type: 'delivery' }]);
  });
  test("a load can't point at another company's broker", async () => {
    const a = await company(), b = await company();
    const br = await call('POST', '/brokers', b, { name: 'Other broker' });
    const l = await book(a);
    expect((await call('PATCH', `/loads/${l.json.id}`, a, { brokerId: br.json.id })).status).toBe(422);
  });
  test('owner-operator can put themselves on a load', async () => {
    const o = await company();
    const me = await call('GET', '/me', o);
    expect((await book(o, { driverId: me.json.id })).status).toBe(201);
  });
});

describe('drivers', () => {
  test('driver can undo a status tap within 30 minutes', async () => {
    const o = await company();
    const d = await driver(o);
    const l = await book(o, { driverId: d.id });
    expect((await call('PATCH', `/loads/${l.json.id}`, d.token, { status: 'in_transit' })).status).toBe(200);
    expect((await call('PATCH', `/loads/${l.json.id}`, d.token, { status: 'delivered' })).status).toBe(200);
    const undo = await call('PATCH', `/loads/${l.json.id}`, d.token, { status: 'in_transit' });
    expect(undo.status).toBe(200);
    expect(undo.json.deliveredAt).toBeUndefined();
  });
  test('team co-driver can scan the shared load', async () => {
    const o = await company();
    const d1 = await driver(o), d2 = await driver(o);
    const l = await book(o, { driverId: d1.id, coDriverId: d2.id });
    const r = await call('POST', `/loads/${l.json.id}/documents`, d2.token, form({ type: 'bol' }, [{ bytes: JPEG, type: 'image/jpeg' }]));
    expect(r.status).toBe(201);
    const snap = await call('GET', '/snapshot', d2.token);
    expect(snap.json.loads.some((x: any) => x.id === l.json.id)).toBe(true);
  });
  test('lease driver at two carriers picks which one to sign in to', async () => {
    const a = await company(), b = await company();
    const p = phone();
    await driver(a, p, '555555');
    const second = await call('POST', '/drivers', b, { name: 'Lease', phone: p, pin: '555555' });
    expect(second.status).toBe(201);
    const login = await call('POST', '/auth/driver/login', '', { phone: p, pin: '555555' });
    expect(login.status).toBe(409);
    expect(login.json.choices.length).toBe(2);
    const pick = await call('POST', '/auth/driver/login', '', { phone: p, pin: '555555', companyId: login.json.choices[1].companyId });
    expect(pick.status).toBe(200);
  });
  test('wrong PINs lock the login after 5 tries', async () => {
    const o = await company();
    const d = await driver(o);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await call('POST', '/auth/driver/login', '', { phone: d.phone, pin: '000000' })).status);
    expect(codes.slice(0, 5).every((c) => c === 401)).toBe(true);
    expect(codes[5]).toBe(429);
    expect((await call('POST', '/auth/driver/login', '', { phone: d.phone, pin: d.pin })).status).toBe(429);
  });
});

describe('uploads and extras', () => {
  test('a retried upload with the same key does not duplicate', async () => {
    const o = await company();
    const d = await driver(o);
    const l = await book(o, { driverId: d.id });
    const send = () => call('POST', `/loads/${l.json.id}/accessorials`, d.token, form({ data: JSON.stringify({ type: 'fuel', amountPaid: 184.6 }) }, [{ bytes: JPEG, type: 'image/jpeg' }]), { 'idempotency-key': 'same-key-1' });
    const [r1, r2] = await Promise.all([send(), send()]);
    expect(r1.status).toBe(201);
    expect(r2.json.id).toBe(r1.json.id);
    const snap = await call('GET', '/snapshot', d.token);
    expect(snap.json.accessorials.filter((a: any) => a.type === 'fuel').length).toBe(1);
  });
  test('a cut-off request is a 422, not a crash', async () => {
    const o = await company();
    const l = await book(o);
    expect((await call('POST', `/loads/${l.json.id}/accessorials`, o, form({ data: '{"type":"detention","arrivedAt":"2026-' }))).status).toBe(422);
  });
  test('lumper and TONU charges price from the amount', async () => {
    const o = await company();
    const l = await book(o);
    const lumper = await call('POST', `/loads/${l.json.id}/accessorials`, o, form({ data: JSON.stringify({ type: 'lumper', amountPaid: 185 }) }));
    expect(lumper.status).toBe(201);
    expect(lumper.json.customerRate).toBe(185);
    const tonu = await call('POST', `/loads/${l.json.id}/accessorials`, o, form({ data: JSON.stringify({ type: 'tonu' }) }));
    expect(tonu.status).toBe(201);
    expect(tonu.json.customerRate).toBe(250);
  });
  test('iPhone HEIC photos are refused with a clear message', async () => {
    const o = await company();
    const l = await book(o);
    const r = await call('POST', `/loads/${l.json.id}/documents`, o, form({ type: 'pod' }, [{ bytes: HEIC, type: 'image/jpeg' }]));
    expect(r.status).toBe(422);
    expect(r.json.error).toContain('HEIC');
  });
});

describe('office', () => {
  test('second office login, settings, settlements, history', async () => {
    const o = await company();
    const email = `clerk-${rnd()}@example.com`;
    expect((await addOfficeLogin(API, o, { name: 'Clerk', email, password: 'password123' })).status).toBe(201);
    expect((await call('POST', '/auth/office/login', '', { email, password: 'password123' })).status).toBe(200);
    const s = await call('PATCH', '/settings', o, { billingMode: 'direct', timeZone: 'America/Los_Angeles' });
    expect(s.json.billingMode).toBe('direct');
    expect(s.json.timeZone).toBe('America/Los_Angeles');
    expect(s.json.rules.lumper).toBeDefined();
    expect((await call('PATCH', '/settings', o, { timeZone: 'Mars/Base' })).status).toBe(422);
    expect((await call('GET', '/reports/settlements', o)).status).toBe(200);
    const h = await call('GET', '/loads?offset=0&limit=10', o);
    expect(h.status).toBe(200);
    expect(typeof h.json.total).toBe('number');
  });
  test('a draft invoice cannot be marked paid', async () => {
    const o = await company();
    const l = await book(o);
    const inv = await call('POST', `/loads/${l.json.id}/invoice/draft`, o);
    expect((await call('POST', `/invoices/${inv.json.id}/paid`, o, {})).status).toBe(409);
  });
});
