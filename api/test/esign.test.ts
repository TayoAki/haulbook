// E-signed POD (plan 06) over HTTP, the way the phone sends it: pages plus an `esign` part built with the app's own
// module (app/src/lib/esignCore.ts). Checks what the office and the packet show, the evidence flags, refusals,
// no-paper receipts, retries, the replacement rule and the append-only event log. Needs the API (./dev.sh api).
import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHash } from 'node:crypto';
import jpeg from 'jpeg-js';
import { extractText, getDocumentProxy } from 'unpdf';
// The app's own e-sign code builds the request, exactly as the phone does. It is loaded without its types: those
// belong to the app's typecheck (React Native), not the API's.
const APP_ESIGN = '../../app/src/lib/esignCore';
const { buildEsign, esignPart, receiptFromLoad } = (await import(APP_ESIGN)) as any;
type Capture = any;
type EsignPayload = any;

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3206') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const db = new SQL({ url: Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_f06', max: 1 });
afterAll(async () => { await db.close(); });
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const sha = (d: string | Uint8Array) => createHash('sha256').update(d).digest('hex');

/** A real (decodable) JPEG, so pdf-lib can place it. */
function photo(w: number, h: number, seed = 1) {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = 200 + ((i * seed) % 50);
    data[i * 4] = v; data[i * 4 + 1] = v; data[i * 4 + 2] = v; data[i * 4 + 3] = 255;
  }
  return new Uint8Array(jpeg.encode({ data, width: w, height: h }, 80).data);
}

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

const SIG = [[{ x: 0.1, y: 0.6, t: 0 }, { x: 0.2, y: 0.3, t: 40 }, { x: 0.35, y: 0.7, t: 90 }, { x: 0.5, y: 0.4, t: 150 }], [{ x: 0.6, y: 0.5, t: 400 }, { x: 0.9, y: 0.45, t: 520 }]];

/** The phone's flow: capture, hashes, GPS → the payload. */
async function signed(pages: Uint8Array[], o: Partial<Capture> & { gps?: boolean } = {}): Promise<EsignPayload> {
  const files = new Map(pages.map((p, i) => [`file:///page-${i}.jpg`, p]));
  const now = new Date().toISOString();
  return buildEsign(
    {
      sha256Hex: async (d: Uint8Array | string) => sha(d),
      readPage: async (uri: string) => files.get(uri)!,
      gps: async () => (o.gps === false ? null : { lat: 38.2527, lng: -85.7585, accuracyM: 12, at: now }),
      appVersion: '1.3.0',
      deviceId: 'test-phone',
      tz: 'America/Chicago',
    },
    { signerName: 'José Ruiz', lang: 'es', shownAt: now, consentedAt: now, signedAt: now, strokes: SIG, padAspect: 2.5, ...o },
    [...files.keys()].map((uri) => ({ uri })),
  );
}

function form(pages: Uint8Array[], payload?: EsignPayload | string, clock?: Date) {
  const f = new FormData();
  f.append('type', 'pod');
  pages.forEach((p, i) => f.append('files', new File([p], `page-${i + 1}.jpg`, { type: 'image/jpeg' })));
  if (payload) f.append('esign', typeof payload === 'string' ? payload : esignPart(payload, clock));
  return f;
}

async function pdfText(url: string) {
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const pdf = await getDocumentProxy(bytes.slice());
  const { text, totalPages } = await extractText(pdf, { mergePages: true });
  return { text: text as string, pages: totalPages, bytes };
}

describe('e-signed POD', () => {
  let office = '', driver = { id: '', token: '' }, brokerId = '', companyName = '';
  const page1 = photo(120, 160, 3);
  const page2 = photo(160, 120, 7); // landscape

  async function newLoad(extra: Record<string, unknown> = {}) {
    const r = await call('POST', '/loads', office, { loadNumber: `ES-${rnd()}`, pickupNumber: 'PU 77', brokerId, driverId: driver.id, pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY',
      pickupAt: day(-2), deliveryAt: day(-1), rate: 2400, commodity: 'Canned goods', weightLbs: 41000, ...extra });
    expect(r.status).toBe(201);
    const rc = new FormData();
    rc.append('type', 'rate_con');
    rc.append('files', new File([photo(100, 130)], 'rc.jpg', { type: 'image/jpeg' }));
    expect((await call('POST', `/loads/${r.json.id}/documents`, office, rc)).status).toBe(201);
    await call('PATCH', `/loads/${r.json.id}`, driver.token, { status: 'in_transit' });
    await call('PATCH', `/loads/${r.json.id}`, driver.token, { status: 'delivered' });
    return r.json;
  }
  const docs = async (loadId: string) => (await call('GET', '/snapshot', office)).json.documents.filter((d: any) => d.loadId === loadId && d.type === 'pod');

  test('setup: fleet, driver, broker; health says e-sign is per company', async () => {
    companyName = `Esign ${rnd()} (safe to delete)`;
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName, mcNumber: 'MC 1', name: 'Owner', email: `es-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    expect(r.status).toBe(200);
    office = r.json.token;
    const p = `8${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    driver.id = (await call('POST', '/drivers', office, { name: 'Marcus Lee', phone: p, pin: '654321' })).json.id;
    driver.token = (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token;
    brokerId = (await call('POST', '/brokers', office, { name: 'Bluewater', email: 'billing@bluewater.example' })).json.id;
    expect((await call('GET', '/health')).json.esignPod).toBe('per_company');
  });

  test('off by default: the e-signed upload is refused, the paper scan still works', async () => {
    const load = await newLoad();
    expect((await call('GET', '/snapshot', driver.token)).json.settings.esignPod).toBe(false);
    const r = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1])));
    expect(r.status).toBe(403);
    expect(r.json.error).toContain('off');
    const paper = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1]));
    expect(paper.status).toBe(201);
    expect(paper.json.esign).toBeUndefined();
  });

  test('owner turns it on; brokers can need paper', async () => {
    const s = await call('PATCH', '/settings', office, { esignPod: true });
    expect(s.json.esignPod).toBe(true);
    expect((await call('GET', '/snapshot', driver.token)).json.settings.esignPod).toBe(true);
    const b = await call('POST', '/brokers', office, { name: 'Paper Only Inc', needsPaperPod: true });
    expect(b.json.needsPaperPod).toBe(true);
    expect((await call('PATCH', `/brokers/${b.json.id}`, office, { needsPaperPod: false })).json.needsPaperPod).toBe(false);
    await call('PATCH', `/brokers/${b.json.id}`, office, { needsPaperPod: true });
    const drv = (await call('GET', '/snapshot', driver.token)).json.brokers.find((x: any) => x.id === b.json.id);
    expect(drv.needsPaperPod).toBe(true);
  });

  let mainLoad: any, mainDoc: any;
  test('signed on the phone: no AI check, closes the POD request, office sees signer, time, GPS', async () => {
    mainLoad = await newLoad();
    expect((await call('POST', `/loads/${mainLoad.id}/paperwork-request`, office, { types: ['pod'] })).status).toBe(201);
    const payload = await signed([page1, page2], { exceptions: '2 cases damaged' });
    const r = await call('POST', `/loads/${mainLoad.id}/documents`, driver.token, form([page1, page2], payload), { 'idempotency-key': `es-${rnd()}` });
    expect(r.status).toBe(201);
    mainDoc = r.json;
    expect(r.json.check).toEqual({ signed: true, legible: true, by: 'esign' });
    expect(r.json.esign.signerName).toBe('José Ruiz');
    expect(r.json.esign.flags).toEqual([]);
    expect(r.json.esign.gps.lat).toBeCloseTo(38.2527);
    expect(r.json.esign.exceptions).toBe('2 cases damaged');
    expect(r.json.esign.strokes).toBeUndefined();
    expect(r.json.esign.certificateUrl).toContain('/files/');
    const snap = await call('GET', '/snapshot', office);
    expect(snap.json.paperworkRequests.filter((x: any) => x.loadId === mainLoad.id)).toHaveLength(0);
  });

  test('office opens the record: hashes match, events in order, opening is logged', async () => {
    const r = await call('GET', `/documents/${mainDoc.id}/esign`, office);
    expect(r.status).toBe(200);
    expect(r.json.pagesSha256).toEqual([sha(page1), sha(page2)]);
    expect(r.json.strokes).toHaveLength(2);
    expect(r.json.consentText).toContain('firmar');
    expect(r.json.handedByName).toBe('Marcus Lee');
    expect(r.json.events.map((e: any) => e.kind)).toEqual(['shown', 'consented', 'signed', 'uploaded', 'stamped', 'viewed']);
    const cert = await pdfText(r.json.certificateUrl);
    expect(sha(cert.bytes)).toBe(r.json.stampedSha256);
    expect(cert.pages).toBe(3); // two POD pages (signature stamped on the last) + certificate
    expect(cert.text).toContain('Signed electronically on HaulBook');
    expect(cert.text).toContain('Signature certificate');
    expect(cert.text).toContain('José Ruiz');
    expect(cert.text).toContain('2 cases damaged');
    expect(cert.text).toContain(sha(page1));
    // Drivers can't open the office record.
    expect((await call('GET', `/documents/${mainDoc.id}/esign`, driver.token)).status).toBe(403);
  });

  test('packet uses the stamped POD and certificate; sending it is logged', async () => {
    const p = await call('POST', `/loads/${mainLoad.id}/packet`, office);
    expect(p.status).toBe(200);
    const { text, pages } = await pdfText(p.json.url);
    expect(text).toContain('INVOICE');
    expect(text).toContain('Signed electronically on HaulBook');
    expect(text).toContain('Signature certificate');
    expect(pages).toBe(1 + 1 + 3); // invoice, rate con, 2 POD pages + certificate
    const ex = await call('POST', '/packets/export', office, { loadIds: [mainLoad.id] });
    expect(ex.status).toBe(201);
    const ev = (await call('GET', `/documents/${mainDoc.id}/esign`, office)).json.events.map((e: any) => e.kind);
    expect(ev).toContain('sent_in_packet');
  });

  test('a stamped PDF verifies; an edited copy does not', async () => {
    const url = (await call('GET', `/documents/${mainDoc.id}/esign`, office)).json.certificateUrl;
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    const ok = new FormData();
    ok.append('file', new File([bytes], 'pod.pdf', { type: 'application/pdf' }));
    const v = await call('POST', '/esign/verify', office, ok);
    expect(v.json.sha256).toBe(sha(bytes));
    expect(v.json).toMatchObject({ match: true, documentId: mainDoc.id });
    const edited = bytes.slice();
    edited[edited.length - 10] ^= 1;
    const bad = new FormData();
    bad.append('file', new File([edited], 'pod.pdf', { type: 'application/pdf' }));
    expect((await call('POST', '/esign/verify', office, bad)).json.match).toBe(false);
  });

  test('a retried upload with the same key returns the same document, once', async () => {
    const load = await newLoad();
    const payload = await signed([page1]);
    const key = `retry-${rnd()}`;
    const a = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], payload), { 'idempotency-key': key });
    const b = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], payload), { 'idempotency-key': key });
    expect(a.status).toBe(201);
    expect(b.json.id).toBe(a.json.id);
    expect(await docs(load.id)).toHaveLength(1);
    const [n] = await db`select count(*)::int as n from signature_events where "documentId" = ${a.json.id} and kind = 'signed'`;
    expect(n.n).toBe(1);
  });

  test('a page swapped in transit is flagged for review', async () => {
    const load = await newLoad();
    const payload = await signed([page1]);
    const r = await call('POST', `/loads/${load.id}/documents`, driver.token, form([photo(120, 160, 9)], payload));
    expect(r.status).toBe(201);
    expect(r.json.esign.flags).toContain('hash_mismatch');
    expect(r.json.check.note).toContain('pages changed');
    expect(r.json.reviewStatus).toBe('new');
    const strokesTampered = { ...(await signed([page1])), strokes: [[{ x: 0.5, y: 0.5, t: 0 }]] };
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], strokesTampered))).json.esign.flags).toContain('hash_mismatch');
  });

  test('clock: offline time is fine, a wrong phone clock is flagged; no GPS is flagged', async () => {
    const load = await newLoad();
    // Signed 3 hours ago with no signal, sent now from a phone with the right clock.
    const offline = await signed([page1], { signedAt: ago(180), shownAt: ago(182), consentedAt: ago(181) });
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], offline))).json.esign.flags).toEqual([]);
    // Same, but the phone's clock is an hour off.
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], offline, new Date(Date.now() + 3600e3)))).json.esign.flags).toContain('clock_skew');
    // Old signedAt and no upload clock: can't tell offline from wrong clock.
    const raw = JSON.stringify(await signed([page1], { signedAt: ago(60) }));
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], raw))).json.esign.flags).toContain('clock_skew');
    const noGps = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1], { gps: false })));
    expect(noGps.json.esign.flags).toEqual(['no_gps']);
  });

  test('only a driver on the installed app makes e-signatures; bad records are refused', async () => {
    const load = await newLoad();
    expect((await call('POST', `/loads/${load.id}/documents`, office, form([page1], await signed([page1])))).status).toBe(403);
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1], { strokes: [] })))).status).toBe(422);
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1], { consentedAt: undefined })))).status).toBe(422);
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1], { signerName: ' ' })))).status).toBe(422);
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], 'not json'))).status).toBe(422);
  });

  test('no paper: a delivery receipt made from the load is signed and stamped', async () => {
    const load = await newLoad();
    const receipt = receiptFromLoad(load, companyName);
    const r = await call('POST', `/loads/${load.id}/documents`, driver.token, form([], await signed([], { receipt })));
    expect(r.status).toBe(201);
    expect(r.json.esign.receipt).toBe(true);
    expect(r.json.esign.flags).toEqual([]);
    const { text, pages } = await pdfText(r.json.esign.certificateUrl);
    expect(pages).toBe(2);
    expect(text).toContain('DELIVERY RECEIPT');
    expect(text).toContain(load.loadNumber);
    expect(text).toContain('Canned goods');
    expect(text).not.toContain('2,400');
    // A receipt that doesn't match the load is flagged.
    const off = await call('POST', `/loads/${load.id}/documents`, driver.token, form([], await signed([], { receipt: { ...receipt, weightLbs: 1 } })));
    expect(off.json.esign.flags).toContain('receipt_differs');
  });

  test('refused to sign: recorded, office sees it, the POD request stays open, an existing POD stays', async () => {
    const load = await newLoad();
    await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1]));
    await call('POST', `/loads/${load.id}/paperwork-request`, office, { types: ['pod'] });
    const receipt = receiptFromLoad(load, companyName);
    const r = await call('POST', `/loads/${load.id}/documents`, driver.token, form([], await signed([], { receipt, refused: { reason: 'Company policy: paper only' }, consentedAt: undefined, strokes: [] })));
    expect(r.status).toBe(201);
    expect(r.json.check.signed).toBe(false);
    expect(r.json.check.note).toContain('refused');
    expect(r.json.esign.refused.reason).toBe('Company policy: paper only');
    const snap = (await call('GET', '/snapshot', office)).json;
    expect(snap.paperworkRequests.filter((x: any) => x.loadId === load.id)).toHaveLength(1);
    expect(snap.documents.filter((d: any) => d.loadId === load.id && d.type === 'pod')).toHaveLength(2);
    const { text } = await pdfText(r.json.esign.certificateUrl);
    expect(text).toContain('REFUSED TO SIGN');
    const ev = (await call('GET', `/documents/${r.json.id}/esign`, office)).json.events.map((e: any) => e.kind);
    expect(ev).toContain('refused');
    expect(ev).not.toContain('signed');
  });

  test('a later paper POD does not silently replace an accepted e-signed POD', async () => {
    const load = await newLoad();
    const es = (await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1])))).json;
    expect((await call('PATCH', `/documents/${es.id}`, office, { reviewStatus: 'accepted' })).status).toBe(200);
    const paper = (await call('POST', `/loads/${load.id}/documents`, driver.token, form([page2]))).json;
    const both = await docs(load.id);
    expect(both.map((d: any) => d.id).sort()).toEqual([es.id, paper.id].sort());
    expect(both.find((d: any) => d.id === paper.id).reviewStatus).toBe('new');
    // The packet still carries the accepted e-signed POD.
    expect((await pdfText((await call('POST', `/loads/${load.id}/packet`, office)).json.url)).text).toContain('Signed electronically');
    // The office picks the paper one: the e-signed POD goes, its full record stays in the log.
    await call('PATCH', `/documents/${paper.id}`, office, { reviewStatus: 'accepted' });
    expect((await docs(load.id)).map((d: any) => d.id)).toEqual([paper.id]);
    const [kept] = await db`select detail from signature_events where "documentId" = ${es.id} and kind = 'rejected'`;
    const detail = typeof kept.detail === 'string' ? JSON.parse(kept.detail) : kept.detail;
    expect(detail.record.signerName).toBe('José Ruiz');
    expect(detail.replacedBy).toBe(paper.id);
  });

  test('office can still ask for a rescan of an e-signed POD (logged)', async () => {
    const load = await newLoad();
    const es = (await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1])))).json;
    const r = await call('PATCH', `/documents/${es.id}`, office, { reviewStatus: 'rescan', reviewNote: 'Name unreadable' });
    expect(r.json.reviewStatus).toBe('rescan');
    const ev = (await call('GET', `/documents/${es.id}/esign`, office)).json.events;
    expect(ev.find((e: any) => e.kind === 'rejected').detail.note).toBe('Name unreadable');
  });

  test('the event log is append-only', async () => {
    for (const m of ['PATCH', 'DELETE', 'PUT']) expect((await call(m, `/documents/${mainDoc.id}/esign`, office, m === 'DELETE' ? undefined : {})).status).toBe(404);
    expect(db`update signature_events set kind = 'signed' where "documentId" = ${mainDoc.id}`.then(() => 'changed')).rejects.toThrow('append-only');
    expect(db`delete from signature_events where "documentId" = ${mainDoc.id}`.then(() => 'deleted')).rejects.toThrow('append-only');
    const [n] = await db`select count(*)::int as n from signature_events where "documentId" = ${mainDoc.id}`;
    expect(n.n).toBeGreaterThanOrEqual(6);
  });
});
