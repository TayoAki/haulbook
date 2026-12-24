// Email in and out (plan 01), against a fake Resend. Out: packets carry the carrier's name and reply-to, a retried
// Send is one email (Idempotency-Key), delivery webhooks show on the invoice and flag a bounced broker email.
// In: an emailed rate con becomes a draft load the office books, attaches or dismisses.
// Needs the API started with RESEND_API_KEY=re_test_x EMAIL_FROM=billing@mail.haulbook.test
// RESEND_API_BASE=http://127.0.0.1:<FAKE_RESEND_PORT> RESEND_WEBHOOK_SECRET=<same as here> INBOUND_EMAIL_DOMAIN=in.haulbook.test
// (dev.sh api does this).
import { afterAll, describe, expect, test } from 'bun:test';
import { addOfficeLogin } from './helpers';
import { SQL } from 'bun';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { emailStatus } from '../src/mail';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3201') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const CRON = Bun.env.CRON_SECRET ?? 'cron-local';
const SECRET = Bun.env.RESEND_WEBHOOK_SECRET ?? 'whsec_aGF1bGJvb2stZjAxLXRlc3Qtd2ViaG9vay1zZWNyZXQ=';
const DOMAIN = 'in.haulbook.test';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_f01');
const PORT = Number(Bun.env.FAKE_RESEND_PORT ?? 4111);
const fixture = (n: string) => new Uint8Array(readFileSync(`${import.meta.dir}/fixtures/${n}`));
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(300).fill(1), 0xff, 0xd9]);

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
async function waitFor<T>(fn: () => Promise<T | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(100);
  }
}

// ---- fake Resend: sending (with Idempotency-Key), receiving, attachments, domains
type FakeAttachment = { id: string; filename: string; content_type: string; bytes: Uint8Array; size?: number };
const rs = {
  sent: [] as any[],
  byKey: new Map<string, { id: string }>(),
  acceptThenFail: false,
  failReceive: 0,
  inbox: new Map<string, { from: string; to: string[]; subject: string; text?: string; attachments: FakeAttachment[] }>(),
  n: 0,
};
const fake = Bun.serve({
  port: PORT,
  async fetch(req) {
    const u = new URL(req.url);
    const authed = req.headers.get('authorization') === 'Bearer re_test_x';
    if (u.pathname.startsWith('/dl/')) {
      const [, , emailId, attId] = u.pathname.split('/');
      const a = rs.inbox.get(emailId)?.attachments.find((x) => x.id === attId);
      return a ? new Response(a.bytes) : new Response('gone', { status: 404 });
    }
    if (!authed) return new Response('unauthorized', { status: 401 });
    if (u.pathname === '/emails' && req.method === 'POST') {
      const key = req.headers.get('idempotency-key');
      if (key && rs.byKey.has(key)) return Response.json(rs.byKey.get(key));
      const body: any = await req.json();
      const out = { id: `re_${++rs.n}_${rnd()}${rnd()}` };
      rs.sent.push({ ...body, id: out.id, key });
      if (key) rs.byKey.set(key, out);
      // Resend took the email, but the answer never reached HaulBook.
      if (rs.acceptThenFail) { rs.acceptThenFail = false; return new Response('gateway timeout', { status: 504 }); }
      return Response.json(out);
    }
    if (u.pathname === '/domains') return Response.json({ data: [{ name: 'mail.haulbook.test', status: 'verified' }] });
    const m = u.pathname.match(/^\/emails\/receiving\/([^/]+)(\/attachments)?$/);
    if (m) {
      if (rs.failReceive > 0) { rs.failReceive--; return new Response('busy', { status: 500 }); }
      const e = rs.inbox.get(m[1]);
      if (!e) return new Response('not found', { status: 404 });
      if (!m[2]) return Response.json({ object: 'email', id: m[1], from: e.from, to: e.to, subject: e.subject, text: e.text ?? '', html: '' });
      return Response.json({ object: 'list', has_more: false, data: e.attachments.map((a) => ({
        id: a.id, filename: a.filename, content_type: a.content_type, size: a.size ?? a.bytes.length, content_disposition: 'attachment',
        download_url: `http://127.0.0.1:${PORT}/dl/${m[1]}/${a.id}`, expires_at: day(1 / 24),
      })) });
    }
    return new Response('?', { status: 404 });
  },
});
afterAll(async () => { fake.stop(); await db.close(); });

/** A Resend webhook as Svix signs it. */
function signed(event: unknown, opts: { secret?: string; id?: string; ts?: number } = {}) {
  const body = JSON.stringify(event);
  const id = opts.id ?? `msg_${rnd()}${rnd()}`;
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const key = Buffer.from((opts.secret ?? SECRET).slice(6), 'base64');
  const sig = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
  return { body, headers: { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}`, 'content-type': 'application/json' } };
}
const hook = (s: ReturnType<typeof signed>) => call('POST', '/integrations/resend/webhook', '', s.body, s.headers);

/** Put an email in the fake inbox and deliver its email.received webhook. */
async function emailIn(to: string, attachments: Omit<FakeAttachment, 'id'>[], opts: { from?: string; subject?: string; text?: string; emailId?: string } = {}) {
  const emailId = opts.emailId ?? `rcv_${rnd()}${rnd()}`;
  const atts = attachments.map((a, i) => ({ ...a, id: `att_${i}_${rnd()}` }));
  rs.inbox.set(emailId, { from: opts.from ?? 'Dispatch <dispatch@bluewater.example>', to: [to], subject: opts.subject ?? 'Rate confirmation', text: opts.text, attachments: atts });
  const r = await hook(signed({ type: 'email.received', created_at: new Date().toISOString(), data: {
    email_id: emailId, created_at: new Date().toISOString(), from: opts.from ?? 'dispatch@bluewater.example', to: [to], cc: [], bcc: [], received_for: [],
    message_id: `<${emailId}@mail.example>`, subject: opts.subject ?? 'Rate confirmation',
    attachments: atts.map((a) => ({ id: a.id, filename: a.filename, content_type: a.content_type, content_disposition: 'attachment' })),
  } }));
  return { emailId, status: r.status, json: r.json };
}
const pdf = (name: string, file: string) => ({ filename: name, content_type: 'application/pdf', bytes: fixture(file) });

async function company(name: string) {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `${name} ${rnd()}`, mcNumber: 'MC 1048837', name: 'Owner', email: `email-${rnd()}${rnd()}@fleet.example`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  return r.json.token as string;
}

describe('email out', () => {
  let office = '', loadId = '', brokerId = '', invId = '';
  let delivered: ReturnType<typeof signed>;

  test('direct billing: packet email has the carrier as sender name and the office as reply-to; a retried Send is one email', async () => {
    office = await company('Reed Transport');
    await call('PATCH', '/settings', office, { billingMode: 'direct', officeEmails: ['office@reed.example'] });
    const b = await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: `billing-${rnd()}@bluewater.example`, mc: 'MC 712455' });
    brokerId = b.json.id;
    const l = await call('POST', '/loads', office, { loadNumber: `BW-${rnd()}`, pickupNumber: 'PU 1', brokerId, pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY', pickupAt: day(-2), deliveryAt: day(-1), rate: 3500 });
    loadId = l.json.id;
    for (const type of ['rate_con', 'pod']) {
      const f = new FormData();
      f.append('type', type);
      f.append('files', new File([JPEG], 'p.jpg', { type: 'image/jpeg' }));
      expect((await call('POST', `/loads/${loadId}/documents`, office, f)).status).toBe(201);
    }
    await call('PATCH', `/loads/${loadId}`, office, { status: 'delivered', deliveredAt: day(-1) });

    const before = rs.sent.length;
    rs.acceptThenFail = true;
    const first = await call('POST', '/packets/send', office, { loadIds: [loadId] });
    expect(first.status).toBe(502);
    const again = await call('POST', '/packets/send', office, { loadIds: [loadId] });
    expect(again.status).toBe(200);
    expect(again.json[0].status).toBe('sent');
    invId = again.json[0].id;
    const mine = rs.sent.slice(before);
    expect(mine).toHaveLength(1);
    expect(mine[0].from).toMatch(/^"Reed Transport [a-z0-9]+ via HaulBook" <billing@mail\.haulbook\.test>$/);
    expect(mine[0].reply_to).toEqual(['office@reed.example']);
    expect(mine[0].attachments[0].filename).toMatch(/\.pdf$/);
    expect(mine[0].key).toBeTruthy();
  });

  test('delivery webhook: bad or stale signature refused; delivered shows on the invoice; email status is Working', async () => {
    const resendId = rs.sent.at(-1).id;
    const ev = { type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: resendId } };
    expect((await hook(signed(ev, { secret: 'whsec_' + btoa('wrong-secret-wrong-secret') }))).status).toBe(401);
    expect((await hook(signed(ev, { ts: Math.floor(Date.now() / 1000) - 3600 }))).status).toBe(401);
    expect((await call('POST', '/integrations/resend/webhook', '', JSON.stringify(ev), { 'content-type': 'application/json' })).status).toBe(401);
    delivered = signed(ev);
    expect((await hook(delivered)).status).toBe(200);
    const inv = (await call('GET', '/snapshot', office)).json.invoices.find((i: any) => i.id === invId);
    expect(inv.emailStatus.status).toBe('delivered');
    const st = await call('GET', '/email/status', office);
    expect(st.json.state).toBe('working');
    expect(st.json.title).toBe('Working');
    expect(st.json.domain.status).toBe('verified');
  });

  test('bounce: invoice shows Bounced but stays sent, broker email flagged; a replayed event changes nothing', async () => {
    const resendId = rs.sent.at(-1).id;
    expect((await hook(signed({ type: 'email.bounced', created_at: new Date().toISOString(), data: { email_id: resendId } }))).status).toBe(200);
    // The earlier "delivered" delivery, replayed (same svix-id): ignored.
    const replay = await hook(delivered);
    expect(replay.status).toBe(200);
    expect(replay.json.duplicate).toBe(true);
    const snap = (await call('GET', '/snapshot', office)).json;
    const inv = snap.invoices.find((i: any) => i.id === invId);
    expect(inv.emailStatus.status).toBe('bounced');
    expect(inv.status).toBe('sent');
    expect(snap.brokers.find((b: any) => b.id === brokerId).emailBouncedAt).toBeTruthy();
    expect((await call('GET', '/email/status', office)).json.state).toBe('warning');
    // Fixing the email clears the flag; "Fix email and resend" sends it to the new address.
    const fixed = await call('PATCH', `/brokers/${brokerId}`, office, { email: 'ap@bluewater.example' });
    expect(fixed.json.emailBouncedAt ?? null).toBeNull();
    const before = rs.sent.length;
    const re = await call('POST', `/invoices/${invId}/resend`, office);
    expect(re.status).toBe(200);
    expect(rs.sent.slice(before).map((m) => m.to[0])).toEqual(['ap@bluewater.example']);
    const after = (await call('GET', '/snapshot', office)).json.invoices.find((i: any) => i.id === invId);
    expect(after.emailStatus.status).toBe('sent');
    expect(after.emailStatus.to).toEqual(['ap@bluewater.example']);
  });

  test('password reset email goes out from HaulBook', async () => {
    const email = `reset-${rnd()}@fleet.example`;
    await addOfficeLogin(API, office, { name: 'Clerk', email, password: 'password123' });
    const before = rs.sent.length;
    expect((await call('POST', '/auth/password/forgot', '', { email })).status).toBe(200);
    const m = rs.sent.slice(before).find((x) => x.to[0] === email);
    expect(m.subject).toBe('Reset your HaulBook password');
    expect(m.html).toContain('/v1/auth/password/reset?token=');
  });

  test('health says email and inbound are configured', async () => {
    const h = await call('GET', '/health');
    expect(h.json.email).toBe(true);
    expect(h.json.inboundEmail).toBe(true);
  });
});

describe('rate cons by email', () => {
  let office = '', address = '', brokerId = '', bookedLoadId = '', firstDraft: any;
  const drafts = async () => (await call('GET', '/rate-con-drafts', office)).json as any[];
  const draftsFrom = async (emailId: string, n = 1) => waitFor(async () => {
    const subj = rs.inbox.get(emailId)!.subject;
    const d = (await drafts()).filter((x) => x.subject === subj);
    return d.length >= n ? d : undefined;
  });

  test('each company has a rate con address in Settings', async () => {
    office = await company('Summit Haulers');
    brokerId = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: 'billing@bluewater.example', mc: 'MC 712455' })).json.id;
    const s = (await call('GET', '/snapshot', office)).json.settings;
    expect(s.integrations.inboundEmail).toBe(true);
    address = s.inboundEmail.address;
    expect(address).toMatch(new RegExp(`^summit-haulers-[a-z0-9]+-[a-z0-9]{8,}@${DOMAIN.replace(/\./g, '\\.')}$`));
    expect(s.inboundEmail.retired).toEqual([]);
  });

  test('an emailed PDF becomes one draft with the reader fields; the same webhook twice is still one draft', async () => {
    const e = await emailIn(address, [pdf('RateCon BW-88907.pdf', 'ratecon-bluewater.pdf')], { subject: `Load BW-88907 ${rnd()}` });
    expect(e.status).toBe(200);
    const [d] = await draftsFrom(e.emailId);
    expect(d.fields.loadNumber).toBe('BW-88907');
    expect(d.fields.rate).toBe(2500);
    expect(d.fields.pickupCity).toBeTruthy();
    expect(d.fields.brokerId).toBe(brokerId);
    expect(d.source).toBe('rules');
    expect(Array.isArray(d.lowConfidence)).toBe(true);
    expect(d.knownSender).toBe(true);
    expect(d.fromAddr).toBe('dispatch@bluewater.example');
    expect(d.pages).toHaveLength(1);
    expect(d.duplicateOf ?? null).toBeNull();
    // Resend retries the same email (new delivery id, same email id).
    const again = await emailIn(address, [pdf('RateCon BW-88907.pdf', 'ratecon-bluewater.pdf')], { emailId: e.emailId, subject: rs.inbox.get(e.emailId)!.subject });
    expect(again.json.duplicate).toBe(true);
    await Bun.sleep(300);
    expect((await drafts()).filter((x) => x.subject === d.subject)).toHaveLength(1);
    // It is in the snapshot too.
    expect((await call('GET', '/snapshot', office)).json.rateConDrafts.some((x: any) => x.id === d.id)).toBe(true);
    firstDraft = d;
  });

  test('mail to an unknown address: 200, nothing stored', async () => {
    const before = (await call('GET', '/inbound-emails', office)).json.length;
    const e = await emailIn(`nobody-zzzzzzzzzz@${DOMAIN}`, [pdf('x.pdf', 'ratecon-summit-1.pdf')]);
    expect(e.status).toBe(200);
    expect(e.json.ignored).toBe('unknown address');
    const [{ n }] = await db`select count(*)::int as n from inbound_emails where "resendEmailId" = ${e.emailId}`;
    expect(n).toBe(0);
    expect((await call('GET', '/inbound-emails', office)).json.length).toBe(before);
  });

  test('booking from the draft creates the load with the same pages as its rate con, and closes the draft', async () => {
    const f = firstDraft.fields;
    const r = await call('POST', '/loads', office, { ...f, draftId: firstDraft.id, pickupNumber: f.pickupNumber || 'PU 1' });
    expect(r.status).toBe(201);
    bookedLoadId = r.json.id;
    const snap = (await call('GET', '/snapshot', office)).json;
    expect(snap.rateConDrafts.some((x: any) => x.id === firstDraft.id)).toBe(false);
    const doc = snap.documents.find((d: any) => d.loadId === bookedLoadId && d.type === 'rate_con');
    expect(doc.pages.map((p: any) => p.key)).toEqual(firstDraft.pages.map((p: any) => p.key));
    // Booking the same draft again is refused.
    expect((await call('POST', '/loads', office, { ...f, loadNumber: `X-${rnd()}`, draftId: firstDraft.id })).status).toBe(409);
  });

  test('a revised rate con for a booked load offers Attach, and attaching replaces the load rate con', async () => {
    const e = await emailIn(address, [pdf('Revised BW-88907.pdf', 'ratecon-bluewater.pdf')], { subject: `Revised BW-88907 ${rnd()}` });
    const [d] = await draftsFrom(e.emailId);
    expect(d.duplicateOf.loadId).toBe(bookedLoadId);
    expect(d.duplicateOf.loadNumber).toBe('BW-88907');
    const r = await call('POST', `/rate-con-drafts/${d.id}/attach`, office, {});
    expect(r.status).toBe(200);
    const snap = (await call('GET', '/snapshot', office)).json;
    const docs = snap.documents.filter((x: any) => x.loadId === bookedLoadId && x.type === 'rate_con');
    expect(docs).toHaveLength(1);
    expect(docs[0].pages[0].key).toBe(d.pages[0].key);
    expect(snap.rateConDrafts.some((x: any) => x.id === d.id)).toBe(false);
  });

  test('two PDFs make two drafts; a small logo image is ignored', async () => {
    const logo = { filename: 'logo.png', content_type: 'image/png', bytes: new Uint8Array(4000).fill(7) };
    const e = await emailIn(address, [pdf('SF-27342.pdf', 'ratecon-summit-1.pdf'), logo, pdf('SF-68800.pdf', 'ratecon-summit-2.pdf')], { subject: `Two loads ${rnd()}` });
    const ds = await draftsFrom(e.emailId, 2);
    await Bun.sleep(300);
    expect((await drafts()).filter((x) => x.subject === ds[0].subject)).toHaveLength(2);
    expect(ds.map((x) => x.fields.loadNumber).sort()).toEqual(['SF-27342', 'SF-68800']);
  });

  test('files that cannot be read say why, in plain words', async () => {
    const heic = { filename: 'IMG_2231.HEIC', content_type: 'image/heic', bytes: new Uint8Array(30000).fill(3) };
    const big = { filename: 'scan.pdf', content_type: 'application/pdf', bytes: new Uint8Array(100), size: 16 * 1024 * 1024 };
    const locked = { filename: 'locked.pdf', content_type: 'application/pdf', bytes: new TextEncoder().encode(`%PDF-1.7\n1 0 obj << /Encrypt 2 0 R >> endobj\n${'x'.repeat(500)}\n%%EOF`) };
    const photo = { filename: 'ratecon.jpg', content_type: 'image/jpeg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(30000).fill(9), 0xff, 0xd9]) };
    const e = await emailIn(address, [heic, big, locked, photo], { subject: `Bad files ${rnd()}` });
    const ds = await draftsFrom(e.emailId, 4);
    const why = (name: string) => ds.find((x) => x.fileName === name)?.reason ?? '';
    expect(why('IMG_2231.HEIC')).toContain('HEIC');
    expect(why('scan.pdf')).toContain('over 15 MB');
    expect(why('locked.pdf')).toContain('password-protected');
    // This test server has no AI key: a photo is kept, with the reason, for the office to fill in.
    expect(why('ratecon.jpg')).toContain('AI reading is off');
    expect(ds.find((x) => x.fileName === 'ratecon.jpg').pages).toHaveLength(1);

    const word = await emailIn(address, [{ filename: 'ratecon.docx', content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: new Uint8Array(5000) }], { subject: `Word file ${rnd()}` });
    expect((await draftsFrom(word.emailId))[0].reason).toContain('not a PDF or photo');
    const none = await emailIn(address, [], { subject: `Body only ${rnd()}` });
    expect((await draftsFrom(none.emailId))[0].reason).toBe('No attachment. Open the email to see the rate con.');
  });

  test('with no AI, a PDF the rules cannot fully read is still a draft, with the doubtful fields flagged', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const lines = ['RATE CONFIRMATION', 'Bluewater Logistics  MC 712455', 'Load #: BW-55120', 'Carrier: Summit Haulers',
      'Pickup: Memphis, TN  12/20/2026 08:00', 'Delivery: Atlanta, GA  12/21/2026 14:00', 'Commodity: Paper rolls  Weight: 40000 lbs',
      'Please sign and return. Detention after 2 hours. Lumper reimbursed with receipt. Call dispatch for any changes to this load.'];
    lines.forEach((t, i) => page.drawText(t, { x: 40, y: 740 - i * 22, size: 11, font }));
    const e = await emailIn(address, [{ filename: 'BW-55120.pdf', content_type: 'application/pdf', bytes: await doc.save() }], { subject: `No rate ${rnd()}` });
    const [d] = await draftsFrom(e.emailId);
    expect(d.source).toBe('rules');
    expect(d.lowConfidence).toContain('rate');
    expect(d.reason ?? null).toBeNull();
  });

  test('unknown senders are labelled; a draft can be dismissed', async () => {
    const e = await emailIn(address, [pdf('rc.pdf', 'ratecon-summit-1.pdf')], { from: 'loads@random-sender.example', subject: `Spoof ${rnd()}` });
    const [d] = await draftsFrom(e.emailId);
    expect(d.knownSender).toBe(false);
    expect((await call('POST', `/rate-con-drafts/${d.id}/dismiss`, office)).status).toBe(200);
    expect((await drafts()).some((x) => x.id === d.id)).toBe(false);
  });

  test('a Gmail forwarding confirmation shows its link and makes no draft', async () => {
    const before = (await drafts()).length;
    const link = 'https://mail-settings.google.com/mail/vf-%5BANGjdJ_example%5D-abc123';
    const e = await emailIn(address, [], { from: 'forwarding-noreply@google.com', subject: `(#123456) Gmail Forwarding Confirmation ${rnd()}`, text: `To allow forwarding, click the link below:\n${link}\nIf you did not request this, ignore it.` });
    const v = await waitFor(async () => (await call('GET', '/snapshot', office)).json.emailVerifications.find((x: any) => x.subject === rs.inbox.get(e.emailId)!.subject));
    expect(v.verifyLink).toBe(link);
    expect((await drafts()).length).toBe(before);
  });

  test('Resend down: the email waits as failed, and the inbound cron job makes the draft', async () => {
    rs.failReceive = 1;
    const e = await emailIn(address, [pdf('SF-27342.pdf', 'ratecon-summit-1.pdf')], { subject: `Retry ${rnd()}` });
    const row = await waitFor(async () => (await call('GET', '/inbound-emails', office)).json.find((x: any) => x.subject === rs.inbox.get(e.emailId)!.subject && x.status === 'failed'));
    expect(row.error).toContain('500');
    const cron = await call('POST', '/cron/inbound', '', {}, { 'x-cron-secret': CRON });
    expect(cron.status).toBe(200);
    expect((await draftsFrom(e.emailId))[0].fields.loadNumber).toBe('SF-27342');
  });

  test('after 3 failed tries an empty draft says why', async () => {
    rs.failReceive = 3;
    const e = await emailIn(address, [pdf('SF-27342.pdf', 'ratecon-summit-1.pdf')], { subject: `Gives up ${rnd()}` });
    const subj = rs.inbox.get(e.emailId)!.subject;
    await waitFor(async () => (await call('GET', '/inbound-emails', office)).json.find((x: any) => x.subject === subj && x.status === 'failed'));
    await call('POST', '/cron/inbound', '', {}, { 'x-cron-secret': CRON });
    await call('POST', '/cron/inbound', '', {}, { 'x-cron-secret': CRON });
    const [d] = await waitFor(async () => { const r = (await drafts()).filter((x) => x.reason?.includes('could not fetch')); return r.length ? r : undefined; });
    expect(d.pages).toHaveLength(0);
    expect(d.reason).toContain('Ask the broker to send it again');
  });

  test('rotating the address retires the old one at once', async () => {
    const r = await call('POST', '/settings/inbound-address/rotate', office);
    expect(r.status).toBe(200);
    expect(r.json.address).not.toBe(address);
    expect(r.json.retired[0].address).toBe(address);
    const e = await emailIn(address, [pdf('x.pdf', 'ratecon-summit-1.pdf')]);
    expect(e.json.ignored).toBe('unknown address');
    address = r.json.address;
    const ok = await emailIn(address, [pdf('SF-68800.pdf', 'ratecon-summit-2.pdf')], { subject: `New address ${rnd()}` });
    expect((await draftsFrom(ok.emailId))[0].fields.loadNumber).toBe('SF-68800');
  });

  test('the daily cap: past 200 drafts a day, the email is stored as ignored with the reason', async () => {
    const t = await company('Busy Fleet');
    const s = (await call('GET', '/snapshot', t)).json.settings;
    const cid = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid;
    await db`insert into rate_con_drafts (id, "companyId", status) select 'rcd_cap_' || ${cid} || '_' || g, ${cid}, 'dismissed' from generate_series(1, 200) g`;
    const e = await emailIn(s.inboundEmail.address, [pdf('x.pdf', 'ratecon-summit-1.pdf')], { subject: `Over the cap ${rnd()}` });
    const row = await waitFor(async () => (await call('GET', '/inbound-emails', t)).json.find((x: any) => x.subject === rs.inbox.get(e.emailId)!.subject && x.status !== 'new'));
    expect(row.status).toBe('ignored');
    expect(row.error).toBe('Daily limit reached');
    expect((await call('GET', '/rate-con-drafts', t)).json).toHaveLength(0);
  });
});

describe('Settings → Email go-live status', () => {
  test('no key: "Email is off" and what to set', () => {
    const s = emailStatus({ configured: false, domain: null });
    expect(s.title).toBe('Email is off');
    expect(s.detail).toContain('RESEND_API_KEY');
  });
  test('key set, domain not verified yet: says which DNS records', () => {
    expect(emailStatus({ configured: true, domain: { name: 'mail.haulbook.app', status: 'pending' } }).detail).toContain('SPF and DKIM');
  });
  test('key set and a recent delivery: Working', () => {
    expect(emailStatus({ configured: true, domain: { name: 'mail.haulbook.app', status: 'verified' }, lastDelivered: { at: new Date().toISOString(), to: ['ap@broker.example'] } }).title).toBe('Working');
  });
});
