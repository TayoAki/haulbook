// One fleet, booked load to paid invoice: booking from DAT, driver scans, extra-charge approval, a missing-paperwork
// request, batch packet export, submitted → funded tracked separately, and the optional QuickBooks sync
// (retry-safe, packet attached, webhook reconcile) against a fake QuickBooks.
// Needs the API started with QBO_API_BASE=http://127.0.0.1:3199 QBO_WEBHOOK_VERIFIER=test-verifier QBO_CLIENT_ID=x QBO_CLIENT_SECRET=y.
import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHmac } from 'node:crypto';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(300).fill(1), 0xff, 0xd9]);
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : isForm ? body : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
const scan = (type: string, ocrText = '') => {
  const f = new FormData();
  f.append('type', type);
  if (ocrText) f.append('ocrText', ocrText);
  f.append('files', new File([JPEG], 'p.jpg', { type: 'image/jpeg' }));
  return f;
};

// ---- fake QuickBooks
const REALM = `realm-${rnd()}`;
const qb = { invoices: new Map<string, any>(), creates: 0, updates: 0, attachments: 0, failNextAttach: false, nextId: 100 };
const fake = Bun.serve({
  port: Number(Bun.env.FAKE_QBO_PORT ?? 3199),
  async fetch(req) {
    const u = new URL(req.url);
    const path = u.pathname.replace(/^\/v3\/company\/[^/]+\//, '');
    const ok = (j: unknown) => Response.json(j);
    if (path === 'query') {
      const q = u.searchParams.get('query') ?? '';
      if (/from Customer/i.test(q)) return ok({ QueryResponse: {} });
      if (/from Item/i.test(q)) return ok({ QueryResponse: { Item: [{ Id: '1' }] } });
      if (/from Account/i.test(q)) return ok({ QueryResponse: { Account: [{ Id: '9' }] } });
      const doc = q.match(/DocNumber = '([^']+)'/)?.[1];
      if (doc) return ok({ QueryResponse: { Invoice: [...qb.invoices.values()].filter((i) => i.DocNumber === doc) } });
      const ids = [...q.matchAll(/'([^']+)'/g)].map((m) => m[1]);
      return ok({ QueryResponse: { Invoice: ids.map((i) => qb.invoices.get(i)).filter(Boolean) } });
    }
    if (path === 'customer') return ok({ Customer: { Id: '55' } });
    if (path.startsWith('invoice/') && req.method === 'GET') {
      const inv = qb.invoices.get(path.split('/')[1]);
      return inv ? ok({ Invoice: inv }) : new Response('not found', { status: 400 });
    }
    if (path === 'invoice') {
      const b: any = await req.json();
      const total = b.Line.reduce((t: number, l: any) => t + l.Amount, 0);
      if (b.Id) {
        qb.updates++;
        const cur = qb.invoices.get(b.Id);
        Object.assign(cur, { Line: b.Line, TotalAmt: total, Balance: total - (cur.TotalAmt - cur.Balance), SyncToken: String(Number(cur.SyncToken) + 1) });
        return ok({ Invoice: cur });
      }
      qb.creates++;
      const inv = { Id: String(qb.nextId++), SyncToken: '0', DocNumber: b.DocNumber, Line: b.Line, TotalAmt: total, Balance: total };
      qb.invoices.set(inv.Id, inv);
      return ok({ Invoice: inv });
    }
    if (path === 'upload') {
      if (qb.failNextAttach) { qb.failNextAttach = false; return new Response('busy', { status: 503 }); }
      const f = await req.formData();
      expect(String(f.get('file_metadata_01') instanceof Blob ? await (f.get('file_metadata_01') as Blob).text() : '')).toContain('"Invoice"');
      qb.attachments++;
      return ok({ AttachableResponse: [{ Attachable: { Id: `a${qb.attachments}` } }] });
    }
    return new Response('?', { status: 404 });
  },
});
afterAll(() => { fake.stop(); db.close(); });

describe('one fleet: booked load to paid invoice', () => {
  let office = '', companyId = '', driver = { id: '', token: '' }, loadId = '', invId = '';

  test('fleet login, driver, QuickBooks connected', async () => {
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Fleet ${rnd()} (safe to delete)`, mcNumber: 'MC 1048837', name: 'Owner', email: `fleet-${rnd()}@example.com`, password: 'password123' });
    expect(r.status).toBe(200);
    office = r.json.token;
    companyId = JSON.parse(atob(office.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid;
    const p = `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    const d = await call('POST', '/drivers', office, { name: 'Marcus', phone: p, pin: '4321' });
    driver = { id: d.json.id, token: (await call('POST', '/auth/driver/login', '', { phone: p, pin: '4321' })).json.token };
    // Stand-in for the OAuth callback: tokens that won't need refreshing.
    await db`insert into integrations ("companyId", provider, data) values (${companyId}, 'quickbooks', ${JSON.stringify({ realmId: REALM, accessToken: 'x', refreshToken: 'y', expiresAt: Date.now() + 36e5 })}::jsonb)`;
    const snap = await call('GET', '/snapshot', office);
    expect(snap.json.settings.integrations.quickbooks).toBe(true);
    expect(snap.json.settings.integrations.dat.mode).toBe('link');
    expect(snap.json.settings.factorMethod).toBe('export');
  });

  test('load booked on DAT, entered by hand', async () => {
    const b = await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: 'billing@bluewater.example', mc: 'MC 712455' });
    const r = await call('POST', '/loads', office, { source: 'dat', sourceRef: 'DAT 88231', loadNumber: `BW-${rnd()}`, pickupNumber: 'PU 55377', brokerId: b.json.id, driverId: driver.id,
      pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY', pickupAt: day(-2), deliveryAt: day(-1), rate: 3500 });
    expect(r.status).toBe(201);
    expect(r.json.source).toBe('dat');
    expect(r.json.sourceRef).toBe('DAT 88231');
    loadId = r.json.id;
    // Unknown "Booked from" is refused with a plain message (plan 14), not silently dropped.
    expect((await call('POST', '/loads', office, { source: 'craigslist', loadNumber: 'X1', pickupCity: 'A, TX', deliveryCity: 'B, TX', pickupAt: day(0), deliveryAt: day(1), rate: 9 })).status).toBe(422);
  });

  test('driver runs it; office asks for the missing POD; driver scan closes the request', async () => {
    expect((await call('POST', `/loads/${loadId}/documents`, office, scan('rate_con'))).status).toBe(201);
    await call('PATCH', `/loads/${loadId}`, driver.token, { status: 'in_transit' });
    await call('PATCH', `/loads/${loadId}`, driver.token, { status: 'delivered' });
    expect((await call('POST', `/loads/${loadId}/paperwork-request`, office, { types: [] })).status).toBe(422);
    const req = await call('POST', `/loads/${loadId}/paperwork-request`, office, { types: ['pod', 'lumper'], note: 'Need the signed copy' });
    expect(req.status).toBe(201);
    expect((await call('GET', '/snapshot', driver.token)).json.paperworkRequests[0].types).toEqual(['pod', 'lumper']);
    expect((await call('POST', `/loads/${loadId}/documents`, driver.token, scan('pod', 'BILL OF LADING received by consignee'))).status).toBe(201);
    expect((await call('GET', '/snapshot', driver.token)).json.paperworkRequests[0].types).toEqual(['lumper']);
    expect((await call('POST', `/paperwork-requests/${req.json.id}/close`, office)).status).toBe(200);
    expect((await call('GET', '/snapshot', office)).json.paperworkRequests).toHaveLength(0);
  });

  test('extra charge needs approval before export', async () => {
    const f = new FormData();
    f.append('data', JSON.stringify({ type: 'detention', arrivedAt: day(-1.2), departedAt: day(-1.05) }));
    const a = await call('POST', `/loads/${loadId}/accessorials`, driver.token, f);
    expect(a.status).toBe(201);
    const blocked = await call('POST', '/packets/export', office, { loadIds: [loadId] });
    expect(blocked.status).toBe(422);
    expect((await call('PATCH', `/accessorials/${a.json.id}`, office, { status: 'approved' })).status).toBe(200);
  });

  test('send by email is refused for an upload factor', async () => {
    expect((await call('POST', '/packets/send', office, { loadIds: [loadId] })).status).toBe(409);
  });

  test('batch export: one PDF + CSV, invoice exported, synced to QuickBooks with the packet attached', async () => {
    qb.failNextAttach = true; // first attachment fails: the retry must update, not duplicate
    const r = await call('POST', '/packets/export', office, { loadIds: [loadId] });
    expect(r.status).toBe(201);
    expect(r.json.count).toBe(1);
    const inv = r.json.invoices[0];
    invId = inv.id;
    expect(inv.status).toBe('exported');
    expect(inv.exportedAt).toBeTruthy();
    expect(inv.sentAt ?? null).toBeNull();
    expect(inv.total).toBeGreaterThan(3500); // detention added
    const pdf = new Uint8Array(await (await fetch(r.json.pdfUrl)).arrayBuffer());
    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe('%PDF-');
    expect(await (await fetch(r.json.csvUrl)).text()).toContain(inv.number);
    expect(inv.quickbooks).toBe('error');
    expect(qb.creates).toBe(1);
    // Retry: same QuickBooks invoice, now with the packet attached.
    const again = await call('POST', `/invoices/${invId}/quickbooks`, office);
    expect(again.status).toBe(200);
    expect(again.json.quickbooks).toBe('synced');
    expect(qb.creates).toBe(1);
    expect(qb.updates).toBe(1);
    expect(qb.attachments).toBe(1);
    // Exporting the same load again re-downloads; it doesn't make a second invoice.
    const re = await call('POST', '/packets/export', office, { loadIds: [loadId] });
    expect(re.json.invoices[0].number).toBe(inv.number);
    expect(qb.creates).toBe(1);
    expect(qb.attachments).toBe(1);
  });

  test('submitted, then funded, tracked separately from paid', async () => {
    expect((await call('POST', `/invoices/${invId}/funded`, office, {})).status).toBe(409);
    const sub = await call('POST', '/invoices/submitted', office, { invoiceIds: [invId], reference: 'RTS schedule 4471' });
    expect(sub.json[0].status).toBe('sent');
    expect(sub.json[0].submissionRef).toBe('RTS schedule 4471');
    expect(sub.json[0].sentVia).toBe('upload');
    const fund = await call('POST', `/invoices/${invId}/funded`, office, { amount: 3400 });
    expect(fund.json.fundedAmount).toBe(3400);
    expect(fund.json.status).toBe('sent');
  });

  test('QuickBooks webhook: bad signature refused; payment reconciles to paid', async () => {
    const qid = [...qb.invoices.keys()][0];
    const body = JSON.stringify({ eventNotifications: [{ realmId: REALM, dataChangeEvent: { entities: [{ name: 'Payment', id: '7', operation: 'Create' }] } }] });
    expect((await call('POST', '/integrations/quickbooks/webhook', '', body, { 'intuit-signature': 'nope', 'content-type': 'application/json' })).status).toBe(401);
    qb.invoices.get(qid).Balance = 0;
    const sig = createHmac('sha256', 'test-verifier').update(body).digest('base64');
    expect((await call('POST', '/integrations/quickbooks/webhook', '', body, { 'intuit-signature': sig, 'content-type': 'application/json' })).status).toBe(200);
    let inv: any;
    for (let i = 0; i < 20; i++) {
      await Bun.sleep(200);
      inv = (await call('GET', '/snapshot', office)).json.invoices.find((x: any) => x.id === invId);
      if (inv.status === 'paid') break;
    }
    expect(inv.status).toBe('paid');
    expect(inv.fundedAmount).toBe(3400);
  });

  test('voided in QuickBooks is flagged, not marked paid', async () => {
    // A second load, exported and synced, then voided in QuickBooks (CloudEvents webhook format).
    const l = await call('POST', '/loads', office, { loadNumber: `V-${rnd()}`, pickupNumber: 'PU 2', pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: day(-2), deliveryAt: day(-1), rate: 1200, brokerId: (await call('GET', '/snapshot', office)).json.brokers[0].id });
    await call('POST', `/loads/${l.json.id}/documents`, office, scan('rate_con'));
    await call('POST', `/loads/${l.json.id}/documents`, office, scan('pod'));
    await call('PATCH', `/loads/${l.json.id}`, office, { status: 'delivered', deliveredAt: day(-1) });
    const ex = await call('POST', '/packets/export', office, { loadIds: [l.json.id] });
    expect(ex.json.invoices[0].quickbooks).toBe('synced');
    const qinv = [...qb.invoices.values()].find((x) => x.DocNumber === ex.json.invoices[0].number);
    qinv.TotalAmt = 0; qinv.Balance = 0;
    const body = JSON.stringify([{ specversion: '1.0', id: rnd(), type: 'qbo.invoice.voided.v1', intuitaccountid: REALM, intuitentityid: qinv.Id }]);
    const sig = createHmac('sha256', 'test-verifier').update(body).digest('base64');
    expect((await call('POST', '/integrations/quickbooks/webhook', '', body, { 'intuit-signature': sig })).status).toBe(200);
    let inv: any;
    for (let i = 0; i < 20; i++) {
      await Bun.sleep(200);
      inv = (await call('GET', '/snapshot', office)).json.invoices.find((x: any) => x.id === ex.json.invoices[0].id);
      if (inv.quickbooks === 'voided') break;
    }
    expect(inv.quickbooks).toBe('voided');
    expect(inv.status).toBe('exported');
  });

  test('QuickBooks auto-sync can be turned off', async () => {
    const s = await call('PATCH', '/settings', office, { quickbooksAutoSync: false });
    expect(s.json.quickbooksAutoSync).toBe(false);
    expect((await call('PATCH', '/settings', office, { factorMethod: 'fax' })).status).toBe(422);
  });
});
