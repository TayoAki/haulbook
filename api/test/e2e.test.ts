// End-to-end: run against a live server. API_URL defaults to the local test server.
// Covers setup, sign-in, booking, driver status + scans + extras, office review, packet, FTP send, paid.
import { describe, expect, test } from 'bun:test';
import { SQL } from 'bun';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const POD = Bun.env.POD_IMAGE ?? new URL('../demo-assets/pod.jpg', import.meta.url).pathname;
// Local FTP server for the factor upload test (user rts, password secret, with an inbox folder), e.g.
// `python3 -m pyftpdlib -p 2121 -u rts -P secret -w -d <dir>`. Set FTP_HOST='' to skip the send step (e.g. against
// production); when nothing answers on FTP_HOST, the send step is skipped too, instead of failing the steps after it.
const FTP_HOST = await ftpHost(Bun.env.FTP_HOST ?? '127.0.0.1:2121');

async function ftpHost(hostPort: string) {
  if (!hostPort) return '';
  const [hostname, port] = hostPort.split(':');
  try {
    const s = await Bun.connect({ hostname, port: Number(port || 21), socket: { data() {} } });
    s.end();
    return hostPort;
  } catch {
    console.warn(`e2e: no FTP server on ${hostPort}, so the FTP send step is skipped.`);
    return '';
  }
}

let office = '';
let driver = '';
let driverId = '';
let brokerId = '';
let loadId = '';
const email = `owner+${Date.now()}@example.com`;

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}

describe('booking to billing', () => {
  test('setup creates company and office user', async () => {
    const bad = await call('POST', '/auth/setup', '', { setupKey: 'nope', companyName: 'X', name: 'X', email, password: 'password123' });
    expect(bad.status).toBe(403);
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: 'E2E test company (safe to delete)', mcNumber: 'MC 1', name: 'Owner', email, password: 'password123', factorName: 'Test Factoring' });
    expect(r.status).toBe(200);
    office = r.json.token;
    const login = await call('POST', '/auth/office/login', '', { email, password: 'password123' });
    expect(login.status).toBe(200);
    expect((await call('POST', '/auth/office/login', '', { email, password: 'wrong-pass' })).status).toBe(401);
  });

  test('office adds a driver and a broker; driver signs in with phone + PIN', async () => {
    const phone = `555${String(Date.now()).slice(-7)}`;
    const d = await call('POST', '/drivers', office, { name: 'Pat Driver', phone, pin: '654321', truck: 'Truck 1' });
    expect(d.status).toBe(201);
    driverId = d.json.id;
    const b = await call('POST', '/brokers', office, { name: 'Acme Brokerage', email: 'ap@acme.example', mc: 'MC 99' });
    expect(b.status).toBe(201);
    brokerId = b.json.id;
    const l = await call('POST', '/auth/driver/login', '', { phone: `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`, pin: '654321' });
    expect(l.status).toBe(200);
    driver = l.json.token;
  });

  test('office books a load; driver sees it without the rate', async () => {
    const r = await call('POST', '/loads', office, {
      loadNumber: 'T-100', pickupNumber: 'PU 1', brokerId, driverId,
      pickupCity: 'Dallas, TX', pickupAt: new Date(Date.now() - 864e5).toISOString(),
      deliveryCity: 'Atlanta, GA', deliveryAt: new Date().toISOString(), rate: 3500, driverPay: 1050,
    });
    expect(r.status).toBe(201);
    expect(r.json.rate).toBe(3500);
    loadId = r.json.id;
    const snap = await call('GET', '/snapshot', driver);
    expect(snap.json.loads).toHaveLength(1);
    expect(snap.json.loads[0].rate).toBeUndefined();
    expect(snap.json.settings.factorEmail).toBe('');
    expect((await call('POST', '/loads', driver, { loadNumber: 'x' })).status).toBe(403);
  });

  test('driver moves the load forward only', async () => {
    expect((await call('PATCH', `/loads/${loadId}`, driver, { status: 'delivered' })).status).toBe(422);
    expect((await call('PATCH', `/loads/${loadId}`, driver, { status: 'in_transit' })).json.status).toBe('in_transit');
    expect((await call('PATCH', `/loads/${loadId}`, driver, { status: 'delivered' })).json.status).toBe('delivered');
  });

  test('driver scans POD; office uploads rate con; files are served by signed link', async () => {
    const pod = new FormData();
    pod.set('type', 'pod');
    pod.append('files', new File([await Bun.file(POD).arrayBuffer()], 'pod.jpg', { type: 'image/jpeg' }));
    const r = await call('POST', `/loads/${loadId}/documents`, driver, pod);
    expect(r.status).toBe(201);
    const url: string = r.json.pages[0].uri;
    const img = await fetch(url);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/jpeg');
    expect((await fetch(url.replace(/sig=[^&]+/, 'sig=bad'))).status).toBe(403);

    const rc = new FormData();
    rc.set('type', 'rate_con');
    rc.append('files', new File([await Bun.file(POD).arrayBuffer()], 'rc.jpg', { type: 'image/jpeg' }));
    expect((await call('POST', `/loads/${loadId}/documents`, office, rc)).status).toBe(201);
  });

  test('driver reports detention; office approves; invoice includes it', async () => {
    const arrived = new Date(Date.now() - 5 * 36e5).toISOString();
    const departed = new Date(Date.now() - 0.5 * 36e5).toISOString();
    const fd = new FormData();
    fd.set('data', JSON.stringify({ type: 'detention', arrivedAt: arrived, departedAt: departed, note: 'One door open' }));
    const a = await call('POST', `/loads/${loadId}/accessorials`, driver, fd);
    expect(a.status).toBe(201);
    expect(a.json.quantity).toBe(2.5); // 4.5h on site - 2 free
    expect(a.json.status).toBe('pending');

    // Not ready while an extra is pending.
    await call('PATCH', '/settings', office, { factorMethod: 'ftp' });
    await call('PUT', '/settings/factor-ftp', office, { host: FTP_HOST || 'ftp.invalid', user: 'rts', password: 'secret', folder: 'inbox' });
    const blocked = await call('POST', '/packets/send', office, { loadIds: [loadId] });
    expect(blocked.status).toBe(422);
    expect(blocked.json.error).toContain('extra charges to review');

    expect((await call('PATCH', `/accessorials/${a.json.id}`, driver, { status: 'approved' })).status).toBe(403);
    const ok = await call('PATCH', `/accessorials/${a.json.id}`, office, { status: 'approved' });
    expect(ok.json.status).toBe('approved');
    const inv = await call('POST', `/loads/${loadId}/invoice/draft`, office);
    expect(inv.json.total).toBe(3625);
    expect(inv.json.lines).toHaveLength(2);
  });

  test('packet PDF builds and is downloadable', async () => {
    const p = await call('POST', `/loads/${loadId}/packet`, office);
    expect(p.status).toBe(200);
    const pdf = await fetch(p.json.url);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    const bytes = new Uint8Array(await pdf.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
  });

  // A line break in the saved FTP password once ended the server process for every customer: the FTP library threw
  // inside a network callback, where no route could catch it.
  const testFtp = () => ({ host: FTP_HOST || 'ftp.invalid', user: 'rts', password: 'secret', folder: 'inbox' });

  test('FTP details with a line break or hidden character are refused', async () => {
    const good = { host: 'ftp.example.com', user: 'rts', password: 'secret', folder: 'inbox' };
    for (const bad of [{ password: 'sec\r\nret' }, { password: 'secret\n' }, { password: 'a\u0000b' }, { user: 'rts\nNOOP' }, { folder: 'in\rbox' }, { host: 'ftp.exa\nmple.com' }]) {
      const r = await call('PUT', '/settings/factor-ftp', office, { ...good, ...bad });
      expect(r.status).toBe(422);
      expect(r.json.error).toContain('line break');
    }
    // Not text at all: a clear answer, not a server error.
    expect((await call('PUT', '/settings/factor-ftp', office, { ...good, password: 12345 })).status).toBe(422);
    expect((await call('PUT', '/settings/factor-ftp', office, { ...good, host: ['ftp.example.com'] })).status).toBe(422);
    // An ordinary password with spaces and symbols still saves.
    expect((await call('PUT', '/settings/factor-ftp', office, { ...good, password: ' p@ss word!#%&"\' ' })).status).toBe(200);
    expect((await call('PUT', '/settings/factor-ftp', office, testFtp())).status).toBe(200);
  });

  // Details saved before that check (or written straight to the database) are stopped again at send time.
  test.skipIf(!Bun.env.DATABASE_URL)('an FTP password with a line break saved earlier cannot stop the server', async () => {
    const db = new SQL(Bun.env.DATABASE_URL!);
    try {
      const [me] = await db`select "companyId" from users where email = ${email}`;
      await db`update integrations set data = ${JSON.stringify({ ...testFtp(), password: 'sec\r\nret', secure: false })}::jsonb where "companyId" = ${me.companyId} and provider = 'factor_ftp'`;
    } finally {
      await db.close();
    }
    const before = (await call('GET', '/snapshot', office)).json.loads.find((l: any) => l.id === loadId).status;
    const r = await call('POST', '/packets/send', office, { loadIds: [loadId] });
    expect(r.status).toBe(422);
    expect(r.json.error).toContain('line break');
    // The server is still answering and nothing was marked sent.
    expect((await call('GET', '/health', '')).status).toBe(200);
    expect((await call('GET', '/snapshot', office)).json.loads.find((l: any) => l.id === loadId).status).toBe(before);
    expect((await call('PUT', '/settings/factor-ftp', office, testFtp())).status).toBe(200);
  });

  test.skipIf(!FTP_HOST)("a wrong FTP password is reported in plain words, without the server's own text", async () => {
    expect((await call('PUT', '/settings/factor-ftp', office, { ...testFtp(), password: 'not-the-password' })).status).toBe(200);
    const r = await call('POST', '/packets/send', office, { loadIds: [loadId] });
    expect(r.status).toBe(502);
    expect(r.json.error).toContain('refused the user name or password');
    expect(r.json.error).not.toMatch(/530|127\.0\.0\.1|Authentication/i);
    expect((await call('PUT', '/settings/factor-ftp', office, testFtp())).status).toBe(200);
  });

  // With INTEGRATIONS_KEY set (the test harness and production set it), the password is not readable in the database.
  test.skipIf(!Bun.env.DATABASE_URL)('the saved FTP password is sealed in the database', async () => {
    const db = new SQL(Bun.env.DATABASE_URL!);
    try {
      const [me] = await db`select "companyId" from users where email = ${email}`;
      const [row] = await db`select data from integrations where "companyId" = ${me.companyId} and provider = 'factor_ftp'`;
      const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
      expect(data.host).toBe(testFtp().host);
      // ELD connections are only on when the server has INTEGRATIONS_KEY, the same key that seals this row.
      if (!(await call('GET', '/health', '')).json.eld?.geotab) return;
      expect(data.password).toBeUndefined();
      expect(String(data.sealed)).toStartWith('enc:v1:');
      expect(JSON.stringify(data)).not.toContain('secret');
    } finally {
      await db.close();
    }
  });

  test.skipIf(!FTP_HOST)('send by FTP marks invoiced; mark paid', async () => {
    const r = await call('POST', '/packets/send', office, { loadIds: [loadId] });
    expect(r.status).toBe(200);
    expect(r.json[0].status).toBe('sent');
    expect(r.json[0].sentVia).toBe('ftp');
    const snap = await call('GET', '/snapshot', office);
    const load = snap.json.loads.find((l: any) => l.id === loadId);
    expect(load.status).toBe('invoiced');
    const paid = await call('POST', `/invoices/${r.json[0].id}/paid`, office);
    expect(paid.json.status).toBe('paid');

    // Mark paid can be undone: the invoice is sent again, the load is invoiced again, and the payment fields are empty.
    expect((await call('POST', `/invoices/${r.json[0].id}/unpaid`, driver)).status).toBe(403);
    const undone = await call('POST', `/invoices/${r.json[0].id}/unpaid`, office);
    expect(undone.status).toBe(200);
    expect(undone.json.status).toBe('sent');
    expect(undone.json.paidAt ?? null).toBeNull();
    expect(undone.json.amountPaid ?? null).toBeNull();
    expect((await call('GET', '/snapshot', office)).json.loads.find((l: any) => l.id === loadId).status).toBe('invoiced');
    // Nothing to undo twice.
    expect((await call('POST', `/invoices/${r.json[0].id}/unpaid`, office)).status).toBe(409);
    expect((await call('POST', '/invoices/inv_nope/unpaid', office)).status).toBe(404);
    // And it can be marked paid again.
    expect((await call('POST', `/invoices/${r.json[0].id}/paid`, office)).json.status).toBe('paid');
    expect((await call('GET', '/snapshot', office)).json.loads.find((l: any) => l.id === loadId).status).toBe('paid');
  });

  test('integrations report what is configured; AI says so when off', async () => {
    const snap = await call('GET', '/snapshot', office);
    expect(snap.json.settings.integrations.factorFtp).toBe(true);
    const fd = new FormData();
    fd.append('files', new File([await Bun.file(POD).arrayBuffer()], 'rc.jpg', { type: 'image/jpeg' }));
    const r = await call('POST', '/ai/rate-con', office, fd);
    expect([200, 501]).toContain(r.status);
    expect((await call('GET', '/reports/eod', office)).status).toBe(200);
    expect((await call('GET', '/snapshot', '')).status).toBe(401);
  });
});

describe('document inbox with phone OCR', () => {
  let inboxLoad = '';
  test('scan anything: OCR text matches the right load', async () => {
    const l = await call('POST', '/loads', office, {
      loadNumber: 'BW-77881', pickupNumber: 'PU 553771', brokerId, driverId,
      pickupCity: 'Memphis, TN', pickupAt: new Date().toISOString(), deliveryCity: 'Chicago, IL', deliveryAt: new Date(Date.now() + 864e5).toISOString(), rate: 2850,
    });
    inboxLoad = l.json.id;
    const fd = new FormData();
    fd.set('type', 'pod');
    fd.set('ocrText', 'STRAIGHT BILL OF LADING\nBOL # 99812\nShipper ref / PU# 553771\nPO: 4410\nReceived by: J Ruiz 12/10/2026\nConsignee signature');
    fd.append('files', new File([await Bun.file(POD).arrayBuffer()], 'pod.jpg', { type: 'image/jpeg' }));
    const r = await call('POST', '/documents', driver, fd);
    expect(r.status).toBe(201);
    expect(r.json.loadId).toBe(inboxLoad);
    expect(r.json.matchedBy).toBe('ocr');
    expect(r.json.fields.bol).toBe('99812');
    expect(r.json.fields.hasSignatureLine).toBe(true);
    expect(r.json.fields.mentionsLoad).toBe(true);
    expect(r.json.reviewStatus).toBe('new');
  });

  test('unmatched scan waits in the inbox; office attaches it, asks for a rescan', async () => {
    const fd = new FormData();
    fd.set('type', 'lumper');
    fd.set('ocrText', 'LUMPER RECEIPT total 185.00 warehouse 7');
    fd.append('files', new File([await Bun.file(POD).arrayBuffer()], 'l.jpg', { type: 'image/jpeg' }));
    const r = await call('POST', '/documents', driver, fd);
    expect(r.json.loadId).toBeUndefined();
    const snap = await call('GET', '/snapshot', office);
    expect(snap.json.documents.some((d: any) => d.id === r.json.id && !d.loadId)).toBe(true);
    const attach = await call('PATCH', `/documents/${r.json.id}`, office, { loadId: inboxLoad, reviewStatus: 'accepted' });
    expect(attach.json.loadId).toBe(inboxLoad);
    expect(attach.json.matchedBy).toBe('office');

    const pod = snap.json.documents.find((d: any) => d.loadId === inboxLoad && d.type === 'pod');
    const rescan = await call('PATCH', `/documents/${pod.id}`, office, { reviewStatus: 'rescan', reviewNote: 'Signature is cut off' });
    expect(rescan.json.reviewStatus).toBe('rescan');
    expect((await call('PATCH', `/documents/${pod.id}`, driver, { reviewStatus: 'accepted' })).status).toBe(403);
  });
});
