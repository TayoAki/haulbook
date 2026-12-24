// E-signed BOL at pickup over HTTP: the plan-06 e-sign flow reused for the bill of lading, signed by the shipper on
// the driver's phone. Built with the app's own module (app/src/lib/esignCore.ts, type 'bol'). Checks the setting
// (esignBol follows esignPod until set on its own), the stamp and certificate, the edit lock, the packet, verify,
// refusals, the no-paper BOL, retries and the paper-scan BOL path (unchanged). Needs the API (./dev.sh api).
import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHash } from 'node:crypto';
import jpeg from 'jpeg-js';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
// The app's own e-sign code builds the request, exactly as the phone does. It is loaded without its types: those
// belong to the app's typecheck (React Native), not the API's.
const APP_ESIGN = '../../app/src/lib/esignCore';
const { buildEsign, CONSENT_BOL, esignPart, receiptFromLoad } = (await import(APP_ESIGN)) as any;
type Capture = any;
type EsignPayload = any;

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3221') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const db = new SQL({ url: Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_f21', max: 1 });
afterAll(async () => { await db.close(); });
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();
const sha = (d: string | Uint8Array) => createHash('sha256').update(d).digest('hex');

function photo(w: number, h: number, seed = 1) {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = 200 + ((i * seed) % 50);
    data[i * 4] = v; data[i * 4 + 1] = v; data[i * 4 + 2] = v; data[i * 4 + 3] = 255;
  }
  return new Uint8Array(jpeg.encode({ data, width: w, height: h }, 80).data);
}

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const raw = body instanceof Uint8Array;
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : isForm || raw ? (body as any) : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}

const SIG = [[{ x: 0.1, y: 0.6, t: 0 }, { x: 0.25, y: 0.3, t: 50 }, { x: 0.4, y: 0.7, t: 110 }], [{ x: 0.55, y: 0.5, t: 380 }, { x: 0.9, y: 0.4, t: 500 }]];
const BOL = { pieces: 1200, pallets: 22, weightLbs: 41000, sealNumber: 'SL-88412', shipperLoadCount: true };

/** The phone's flow for a BOL: capture with the shipper's fields, hashes, GPS → the payload. */
async function signed(pages: Uint8Array[], o: Partial<Capture> & { gps?: boolean } = {}): Promise<EsignPayload> {
  const files = new Map(pages.map((p, i) => [`file:///bol-${i}.jpg`, p]));
  const now = new Date().toISOString();
  return buildEsign(
    { sha256Hex: async (d: Uint8Array | string) => sha(d), readPage: async (uri: string) => files.get(uri)!, gps: async () => (o.gps === false ? null : { lat: 34.7465, lng: -92.2896, accuracyM: 9, at: now }), appVersion: '1.4.0', deviceId: 'test-phone', tz: 'America/Chicago' },
    { signerName: 'María Peña', lang: 'es', shownAt: now, consentedAt: now, signedAt: now, strokes: SIG, padAspect: 2.5, bol: BOL, ...o },
    [...files.keys()].map((uri) => ({ uri })),
    'bol',
  );
}

function form(pages: Uint8Array[], payload?: EsignPayload | string, type = 'bol') {
  const f = new FormData();
  f.append('type', type);
  pages.forEach((p, i) => f.append('files', new File([p], `bol-${i + 1}.jpg`, { type: 'image/jpeg' })));
  if (payload) f.append('esign', typeof payload === 'string' ? payload : esignPart(payload));
  return f;
}

async function pdfText(url: string) {
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const pdf = await getDocumentProxy(bytes.slice());
  const { text, totalPages } = await extractText(pdf, { mergePages: true });
  return { text: text as string, pages: totalPages, bytes };
}

describe('e-signed BOL at pickup', () => {
  let office = '', driver = { id: '', token: '' }, brokerId = '', companyName = '';
  const page1 = photo(120, 160, 4);
  const page2 = photo(160, 120, 6);

  async function newLoad(status: 'in_transit' | 'delivered' = 'in_transit') {
    const r = await call('POST', '/loads', office, { loadNumber: `BL-${rnd()}`, pickupNumber: 'PU 31', brokerId, driverId: driver.id, pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY',
      pickupAt: day(-2), deliveryAt: day(-1), rate: 2100, commodity: 'Paper towels', weightLbs: 41000 });
    expect(r.status).toBe(201);
    const rc = new FormData();
    rc.append('type', 'rate_con');
    rc.append('files', new File([photo(100, 130)], 'rc.jpg', { type: 'image/jpeg' }));
    expect((await call('POST', `/loads/${r.json.id}/documents`, office, rc)).status).toBe(201);
    await call('PATCH', `/loads/${r.json.id}`, driver.token, { status: 'in_transit' });
    if (status === 'delivered') await call('PATCH', `/loads/${r.json.id}`, driver.token, { status: 'delivered' });
    return r.json;
  }
  const bols = async (loadId: string) => (await call('GET', '/snapshot', office)).json.documents.filter((d: any) => d.loadId === loadId && d.type === 'bol');

  test('setup: fleet, driver, broker; health says e-signed BOL is per company', async () => {
    companyName = `Esign BOL ${rnd()} (safe to delete)`;
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName, mcNumber: 'MC 2', name: 'Owner', email: `bol-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    expect(r.status).toBe(200);
    office = r.json.token;
    const p = `7${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    driver.id = (await call('POST', '/drivers', office, { name: 'Dana Cole', phone: p, pin: '654321' })).json.id;
    driver.token = (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token;
    brokerId = (await call('POST', '/brokers', office, { name: 'Northline', email: 'billing@northline.example' })).json.id;
    expect((await call('GET', '/health')).json.esignBol).toBe('per_company');
  });

  test('off by default: refused, the paper BOL scan still works and is unchanged', async () => {
    const load = await newLoad();
    expect((await call('GET', '/snapshot', driver.token)).json.settings.esignBol).toBe(false);
    const r = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1])));
    expect(r.status).toBe(403);
    expect(r.json.error).toContain('BOL is off');
    const paper = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1]));
    expect(paper.status).toBe(201);
    expect(paper.json.esign).toBeUndefined();
    expect(paper.json.check ?? null).toBeNull();
  });

  test('esignBol follows esignPod until the owner sets it on its own; null goes back to following', async () => {
    const load = await newLoad();
    await call('PATCH', '/settings', office, { esignPod: true });
    expect((await call('GET', '/snapshot', driver.token)).json.settings.esignBol).toBe(true);
    expect((await call('PATCH', '/settings', office, { esignBol: false })).json.esignBol).toBe(false);
    expect((await call('GET', '/snapshot', driver.token)).json.settings).toMatchObject({ esignPod: true, esignBol: false });
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1])))).status).toBe(403);
    const back = await call('PATCH', '/settings', office, { esignBol: null });
    expect(back.json.esignBol).toBeUndefined();
    expect((await call('GET', '/snapshot', driver.token)).json.settings.esignBol).toBe(true);
    // BOL on with POD off: a POD e-signature is still refused.
    await call('PATCH', '/settings', office, { esignPod: false, esignBol: true });
    const pod = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1]), 'pod'));
    expect(pod.status).toBe(403);
    expect(pod.json.error).toContain('POD is off');
  });

  let mainLoad: any, mainDoc: any, paperBol: any;
  test('shipper signs on the phone: BOL fields kept, no AI check, BOL request closed, the paper BOL stays', async () => {
    mainLoad = await newLoad();
    paperBol = (await call('POST', `/loads/${mainLoad.id}/documents`, driver.token, form([page2]))).json;
    expect((await call('POST', `/loads/${mainLoad.id}/paperwork-request`, office, { types: ['bol'] })).status).toBe(201);
    const r = await call('POST', `/loads/${mainLoad.id}/documents`, driver.token, form([page1, page2], await signed([page1, page2], { exceptions: '1 pallet wrap torn' })), { 'idempotency-key': `bol-${rnd()}` });
    expect(r.status).toBe(201);
    mainDoc = r.json;
    expect(r.json.type).toBe('bol');
    expect(r.json.check).toEqual({ signed: true, legible: true, by: 'esign' });
    expect(r.json.esign).toMatchObject({ signerName: 'María Peña', signerRole: 'shipper', bol: BOL, flags: [], exceptions: '1 pallet wrap torn' });
    expect(r.json.esign.strokes).toBeUndefined();
    const snap = (await call('GET', '/snapshot', office)).json;
    expect(snap.paperworkRequests.filter((x: any) => x.loadId === mainLoad.id)).toHaveLength(0);
    expect((await bols(mainLoad.id)).map((d: any) => d.id).sort()).toEqual([paperBol.id, mainDoc.id].sort());
  });

  test('office record: shipper role, hashes, events; the stamped BOL has the stamp and a certificate', async () => {
    const r = await call('GET', `/documents/${mainDoc.id}/esign`, office);
    expect(r.status).toBe(200);
    expect(r.json.signerRole).toBe('shipper');
    expect(r.json.pagesSha256).toEqual([sha(page1), sha(page2)]);
    expect(r.json.consentText).toBe(CONSENT_BOL.es);
    expect(r.json.events.map((e: any) => e.kind)).toEqual(['shown', 'consented', 'signed', 'uploaded', 'stamped', 'viewed']);
    const cert = await pdfText(r.json.certificateUrl);
    expect(sha(cert.bytes)).toBe(r.json.stampedSha256);
    expect(cert.pages).toBe(3);
    for (const s of ['SHIPPED BY (SHIPPER SIGNATURE)', 'Printed name (shipper)', 'Bill of lading signed electronically on HaulBook', 'Signature certificate', 'Seal # SL-88412', '1,200 pieces', '22 pallets', 'Shipper load and count', '1 pallet wrap torn', 'Shipper signed', sha(page1)])
      expect(cert.text).toContain(s);
    expect(cert.text).not.toContain('CONSIGNEE');
  });

  test('locked from editing like an e-signed POD (HaulBook PDF save and restore refused, reason given)', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('TAMPERED', { x: 50, y: 700, font: await pdf.embedFont(StandardFonts.Helvetica) });
    const r = await call('POST', `/documents/${mainDoc.id}/versions`, office, await pdf.save(), { 'content-type': 'application/pdf' });
    expect(r.status).toBe(409);
    expect(r.json.error).toContain('BOL was e-signed by the shipper');
    expect((await call('POST', `/documents/${mainDoc.id}/versions/1/restore`, office)).status).toBe(409);
    expect((await call('GET', `/documents/${mainDoc.id}/versions`, office)).json.editBlocked).toContain('new BOL');
    // The paper BOL on the same load can still be edited.
    expect((await call('GET', `/documents/${paperBol.id}/versions`, office)).json.editBlocked).toBeUndefined();
  });

  test('the packet uses the stamped BOL with its certificate; sending it is logged on the BOL', async () => {
    await call('PATCH', `/loads/${mainLoad.id}`, driver.token, { status: 'delivered' });
    await call('POST', `/loads/${mainLoad.id}/documents`, driver.token, (() => { const f = new FormData(); f.append('type', 'pod'); f.append('files', new File([photo(110, 140, 2)], 'pod.jpg', { type: 'image/jpeg' })); return f; })());
    const p = await call('POST', `/loads/${mainLoad.id}/packet`, office);
    expect(p.status).toBe(200);
    const { text, pages } = await pdfText(p.json.url);
    expect(text).toContain('SHIPPED BY (SHIPPER SIGNATURE)');
    expect(text).toContain('Bill of lading signed electronically on HaulBook');
    // invoice, rate con, POD, stamped BOL (2 pages + certificate), paper BOL
    expect(pages).toBe(1 + 1 + 1 + 3 + 1);
    expect((await call('POST', '/packets/export', office, { loadIds: [mainLoad.id] })).status).toBe(201);
    const ev = (await call('GET', `/documents/${mainDoc.id}/esign`, office)).json.events.map((e: any) => e.kind);
    expect(ev).toContain('sent_in_packet');
  });

  test('verify: the stamped BOL matches (type bol); an edited copy does not', async () => {
    const url = (await call('GET', `/documents/${mainDoc.id}/esign`, office)).json.certificateUrl;
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    const ok = new FormData();
    ok.append('file', new File([bytes], 'bol.pdf', { type: 'application/pdf' }));
    expect((await call('POST', '/esign/verify', office, ok)).json).toMatchObject({ match: true, documentId: mainDoc.id, type: 'bol', loadNumber: mainLoad.loadNumber });
    const edited = bytes.slice();
    edited[edited.length - 12] ^= 1;
    const bad = new FormData();
    bad.append('file', new File([edited], 'bol.pdf', { type: 'application/pdf' }));
    expect((await call('POST', '/esign/verify', office, bad)).json.match).toBe(false);
  });

  test('a retried upload with the same key returns the same BOL, once', async () => {
    const load = await newLoad();
    const payload = await signed([page1]);
    const key = `bol-retry-${rnd()}`;
    const a = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], payload), { 'idempotency-key': key });
    const b = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], payload), { 'idempotency-key': key });
    expect(a.status).toBe(201);
    expect(b.json.id).toBe(a.json.id);
    expect(await bols(load.id)).toHaveLength(1);
    const [n] = await db`select count(*)::int as n from signature_events where "documentId" = ${a.json.id} and kind = 'signed'`;
    expect(n.n).toBe(1);
  });

  test('shipper refused to sign: recorded, BOL request stays open, never in the packet', async () => {
    const load = await newLoad();
    await call('POST', `/loads/${load.id}/paperwork-request`, office, { types: ['bol'] });
    const receipt = receiptFromLoad(load, companyName);
    const r = await call('POST', `/loads/${load.id}/documents`, driver.token, form([], await signed([], { receipt, refused: { reason: 'Company policy: paper only' }, consentedAt: undefined, strokes: [] })));
    expect(r.status).toBe(201);
    expect(r.json.check.signed).toBe(false);
    expect(r.json.check.note).toBe('Shipper refused to sign: Company policy: paper only');
    expect((await call('GET', '/snapshot', office)).json.paperworkRequests.filter((x: any) => x.loadId === load.id)).toHaveLength(1);
    expect((await pdfText(r.json.esign.certificateUrl)).text).toContain('SHIPPER REFUSED TO SIGN');
    await call('PATCH', `/loads/${load.id}`, driver.token, { status: 'delivered' });
    const pk = await pdfText((await call('POST', `/loads/${load.id}/packet`, office)).json.url);
    expect(pk.text).not.toContain('REFUSED');
  });

  test('no paper at pickup: a BOL made from the load is signed and stamped', async () => {
    const load = await newLoad();
    const receipt = receiptFromLoad(load, companyName);
    const r = await call('POST', `/loads/${load.id}/documents`, driver.token, form([], await signed([], { receipt })));
    expect(r.status).toBe(201);
    expect(r.json.esign).toMatchObject({ receipt: true, flags: [], signerRole: 'shipper' });
    const { text, pages } = await pdfText(r.json.esign.certificateUrl);
    expect(pages).toBe(2);
    for (const s of ['BILL OF LADING', 'No paper bill of lading at pickup', 'Shipped', load.loadNumber, 'Paper towels', 'Bill of lading made from the load']) expect(text).toContain(s);
    expect(text).not.toContain('DELIVERY RECEIPT');
    expect(text).not.toContain('2,100');
  });

  test('tampering and bad records: page swap flagged; bad fields cleaned; refusals name the shipper', async () => {
    const load = await newLoad();
    const swapped = await call('POST', `/loads/${load.id}/documents`, driver.token, form([photo(120, 160, 11)], await signed([page1])));
    expect(swapped.json.esign.flags).toContain('hash_mismatch');
    const messy = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1], { bol: { pieces: -4, pallets: 3.6, sealNumber: '  ' + 'S'.repeat(60), weightLbs: Number.NaN } })));
    expect(messy.json.esign.bol).toEqual({ pallets: 4, sealNumber: 'S'.repeat(40) });
    expect((await call('POST', `/loads/${load.id}/documents`, office, form([page1], await signed([page1])))).status).toBe(403);
    const noName = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1], { signerName: ' ' })));
    expect(noName.status).toBe(422);
    expect(noName.json.error).toContain("shipper's printed name");
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1], { consentedAt: undefined })))).json.error).toContain('shipper must agree');
    expect((await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], await signed([page1]), 'lumper'))).status).toBe(422);
  });

  test('BOL fields are ignored on a POD (the receiver signs no BOL fields)', async () => {
    await call('PATCH', '/settings', office, { esignPod: true });
    const load = await newLoad('delivered');
    const now = new Date().toISOString();
    const pod = await buildEsign(
      { sha256Hex: async (d: Uint8Array | string) => sha(d), readPage: async () => page1, gps: async () => null, appVersion: '1.4.0', deviceId: 't', tz: 'UTC' },
      { signerName: 'R. Diaz', lang: 'en', shownAt: now, consentedAt: now, signedAt: now, strokes: SIG, padAspect: 2.5, bol: BOL },
      [{ uri: 'file:///p.jpg' }],
      'pod',
    );
    expect(pod.bol).toBeUndefined();
    const r = await call('POST', `/loads/${load.id}/documents`, driver.token, form([page1], JSON.stringify({ ...pod, bol: BOL, uploadClock: new Date().toISOString() }), 'pod'));
    expect(r.status).toBe(201);
    expect(r.json.esign.signerRole).toBe('receiver');
    expect(r.json.esign.bol).toBeUndefined();
  });
});
