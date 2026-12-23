// Rescan and "Ask the driver" from inside Billing (Needs work list and invoice page). The app reuses the document
// inbox's endpoints, so this checks them the way Billing calls them: a rescan of any scan the driver sent (POD, BOL,
// receipts) reaches the driver's phone with the note in the app, a POD sent back leaves the export, an e-signed
// BOL sent back is logged, the driver's new scan clears it, and asking for missing paperwork notifies and closes.
// Needs the API (./dev.sh api) with EXPO_PUSH_API_BASE pointing at FAKE_EXPO_PORT (dev.sh does both).
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
// The app's own e-sign code builds the request, exactly as the phone does. It is loaded without its types: those
// belong to the app's typecheck (React Native), not the API's.
const APP_ESIGN = '../../app/src/lib/esignCore';
const { buildEsign, esignPart } = (await import(APP_ESIGN)) as any;

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3221') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(300).fill(3), 0xff, 0xd9]);
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();
const sha = (d: string | Uint8Array) => createHash('sha256').update(d).digest('hex');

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

// ---- fake Expo push service (the API's EXPO_PUSH_API_BASE)
type Msg = { to: string; title: string; body: string; data: any };
const sent: Msg[] = [];
const fake = Bun.serve({
  port: Number(Bun.env.FAKE_EXPO_PORT ?? 4721),
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/--/api/v2/push/send') {
      const msgs = (await req.json()) as Msg[];
      sent.push(...msgs);
      return Response.json({ data: msgs.map(() => ({ status: 'ok', id: `tk-${rnd()}` })) });
    }
    if (path === '/--/api/v2/push/getReceipts') return Response.json({ data: {} });
    return new Response('not found', { status: 404 });
  },
});
afterAll(() => { fake.stop(true); });
async function pushFor(token: string, n: number, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const mine = sent.filter((m) => m.to === token);
    if (mine.length >= n) return mine[n - 1];
    if (Date.now() > end) throw new Error(`push ${n} never came (have ${mine.length})`);
    await Bun.sleep(50);
  }
}
const scan = (type: string) => {
  const f = new FormData();
  f.append('type', type);
  f.append('files', new File([JPEG], `${type}.jpg`, { type: 'image/jpeg' }));
  return f;
};

describe('rescan and "Ask the driver" from Billing', () => {
  let office = '', driver = { id: '', token: '' }, phone = '', load: any;
  const docs = async () => (await call('GET', '/snapshot', office)).json.documents.filter((d: any) => d.loadId === load.id);

  test('setup: a delivered load with the driver\'s POD, BOL and lumper receipt; the office\'s rate con', async () => {
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Billing rescan ${rnd()} (safe to delete)`, mcNumber: 'MC 3', name: 'Owner', email: `br-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    office = r.json.token;
    const p = `6${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    driver.id = (await call('POST', '/drivers', office, { name: 'Dana Cole', phone: p, pin: '654321' })).json.id;
    driver.token = (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token;
    phone = `ExponentPushToken[br${rnd()}${rnd()}]`;
    expect((await call('POST', '/me/push-devices', driver.token, { token: phone, platform: 'ios', appVersion: '1.4.0', lang: 'en' })).status).toBe(200);
    const brokerId = (await call('POST', '/brokers', office, { name: 'Northline', email: 'b@northline.example' })).json.id;
    load = (await call('POST', '/loads', office, { loadNumber: `BR-${rnd()}`, pickupNumber: 'PU 4', brokerId, driverId: driver.id, pickupCity: 'Dallas, TX', deliveryCity: 'Tulsa, OK', pickupAt: day(-2), deliveryAt: day(-1), rate: 1500 })).json;
    await pushFor(phone, 1); // "new load"
    expect((await call('POST', `/loads/${load.id}/documents`, office, scan('rate_con'))).status).toBe(201);
    await call('PATCH', `/loads/${load.id}`, driver.token, { status: 'in_transit' });
    await call('PATCH', `/loads/${load.id}`, driver.token, { status: 'delivered' });
    for (const t of ['pod', 'bol', 'lumper']) expect((await call('POST', `/loads/${load.id}/documents`, driver.token, scan(t))).status).toBe(201);
    expect((await call('POST', '/packets/export', office, { loadIds: [load.id] })).status).toBe(201);
  });

  test('"Ask for rescan" on the POD: the driver gets the push, the note shows in the app, the load is not ready', async () => {
    // A second load: the first one was exported above (re-downloads skip the check).
    const n0 = sent.filter((m) => m.to === phone).length;
    const l2 = (await call('POST', '/loads', office, { ...load, id: undefined, loadNumber: `BR-${rnd()}` })).json;
    await pushFor(phone, n0 + 1); // "new load" first
    await call('POST', `/loads/${l2.id}/documents`, office, scan('rate_con'));
    await call('PATCH', `/loads/${l2.id}`, driver.token, { status: 'in_transit' });
    await call('PATCH', `/loads/${l2.id}`, driver.token, { status: 'delivered' });
    const pod = (await call('POST', `/loads/${l2.id}/documents`, driver.token, scan('pod'))).json;
    const before = sent.filter((m) => m.to === phone).length;
    const r = await call('PATCH', `/documents/${pod.id}`, office, { reviewStatus: 'rescan', reviewNote: 'Signature is missing' });
    expect(r.json).toMatchObject({ reviewStatus: 'rescan', reviewNote: 'Signature is missing' });
    const m = await pushFor(phone, before + 1);
    expect(m.title).toBe('Please rescan your paperwork');
    expect(m.body).not.toContain('Signature');
    expect(m.data).toMatchObject({ route: 'scan', loadId: l2.id, type: 'pod' });
    const mine = (await call('GET', '/snapshot', driver.token)).json.documents.find((d: any) => d.id === pod.id);
    expect(mine).toMatchObject({ reviewStatus: 'rescan', reviewNote: 'Signature is missing' });
    const ex = await call('POST', '/packets/export', office, { loadIds: [l2.id] });
    expect(ex.status).toBe(422);
    expect(ex.json.error).toContain('POD rescan requested');
    // Asking twice doesn't push twice.
    await call('PATCH', `/documents/${pod.id}`, office, { reviewStatus: 'rescan', reviewNote: 'Signature is missing' });
    await Bun.sleep(300);
    expect(sent.filter((m) => m.to === phone)).toHaveLength(before + 1);
    // The driver's new scan replaces it and the load can be billed.
    const fresh = (await call('POST', `/loads/${l2.id}/documents`, driver.token, scan('pod'))).json;
    expect(fresh.reviewStatus ?? 'new').toBe('new');
    expect((await call('GET', '/snapshot', office)).json.documents.filter((d: any) => d.loadId === l2.id && d.type === 'pod').map((d: any) => d.id)).toEqual([fresh.id]);
    expect((await call('POST', '/packets/export', office, { loadIds: [l2.id] })).status).toBe(201);
  });

  test('BOL and receipts can be sent back too; each push names the document type', async () => {
    const d = await docs();
    for (const type of ['bol', 'lumper']) {
      const doc = d.find((x: any) => x.type === type);
      const before = sent.filter((m) => m.to === phone).length;
      expect((await call('PATCH', `/documents/${doc.id}`, office, { reviewStatus: 'rescan', reviewNote: 'Page is blurry' })).json.reviewStatus).toBe('rescan');
      expect((await pushFor(phone, before + 1)).data).toMatchObject({ route: 'scan', type });
    }
    // The driver can't send their own scans back.
    expect((await call('PATCH', `/documents/${d[0].id}`, driver.token, { reviewStatus: 'rescan' })).status).toBe(403);
  });

  test('an e-signed BOL sent back for a rescan is logged in its audit trail', async () => {
    await call('PATCH', '/settings', office, { esignBol: true });
    const n0 = sent.filter((m) => m.to === phone).length;
    const l3 = (await call('POST', '/loads', office, { ...load, id: undefined, loadNumber: `BR-${rnd()}` })).json;
    await pushFor(phone, n0 + 1);
    await call('PATCH', `/loads/${l3.id}`, driver.token, { status: 'in_transit' });
    const now = new Date().toISOString();
    const payload = await buildEsign({ sha256Hex: async (x: Uint8Array | string) => sha(x), readPage: async () => JPEG, gps: async () => null, appVersion: '1.4.0', deviceId: 't', tz: 'UTC' },
      { signerName: 'M. Peña', lang: 'en', shownAt: now, consentedAt: now, signedAt: now, strokes: [[{ x: 0.1, y: 0.2, t: 0 }, { x: 0.4, y: 0.5, t: 40 }]], padAspect: 2.5, bol: { sealNumber: 'S1' } }, [{ uri: 'file:///b.jpg' }], 'bol');
    const f = scan('bol');
    f.append('esign', esignPart(payload));
    const bol = (await call('POST', `/loads/${l3.id}/documents`, driver.token, f)).json;
    expect(bol.esign.signerRole).toBe('shipper');
    await call('PATCH', `/documents/${bol.id}`, office, { reviewStatus: 'rescan', reviewNote: 'Seal # not on the page' });
    const ev = (await call('GET', `/documents/${bol.id}/esign`, office)).json.events;
    expect(ev.find((e: any) => e.kind === 'rejected').detail).toMatchObject({ status: 'rescan', note: 'Seal # not on the page' });
  });

  test('"Ask the driver" for missing paperwork: push, shown on the load, closes as each type is scanned', async () => {
    const n0 = sent.filter((m) => m.to === phone).length;
    const l4 = (await call('POST', '/loads', office, { ...load, id: undefined, loadNumber: `BR-${rnd()}` })).json;
    expect((await pushFor(phone, n0 + 1)).title).toBe(`New load #${l4.loadNumber}`);
    const before = n0 + 1;
    const r = await call('POST', `/loads/${l4.id}/paperwork-request`, office, { types: ['pod', 'bol'], note: 'Need both before Friday' });
    expect(r.status).toBe(201);
    const m = await pushFor(phone, before + 1);
    expect(m.title).toBe(`Paperwork needed for #${l4.loadNumber}`);
    const open = async () => (await call('GET', '/snapshot', office)).json.paperworkRequests.filter((x: any) => x.loadId === l4.id);
    expect((await open())[0]).toMatchObject({ types: ['pod', 'bol'], note: 'Need both before Friday' });
    expect((await call('GET', '/snapshot', driver.token)).json.paperworkRequests.find((x: any) => x.loadId === l4.id)).toBeTruthy();
    await call('POST', `/loads/${l4.id}/documents`, driver.token, scan('bol'));
    expect((await open())[0].types).toEqual(['pod']);
    await call('POST', `/loads/${l4.id}/documents`, driver.token, scan('pod'));
    expect(await open()).toHaveLength(0);
    // Asking with nothing picked, or with no driver on the load, is refused with a reason.
    expect((await call('POST', `/loads/${l4.id}/paperwork-request`, office, { types: [] })).status).toBe(422);
    const noDriver = (await call('POST', '/loads', office, { ...load, id: undefined, driverId: null, loadNumber: `BR-${rnd()}` })).json;
    expect((await call('POST', `/loads/${noDriver.id}/paperwork-request`, office, { types: ['pod'] })).json.error).toContain('Assign a driver');
  });
});
