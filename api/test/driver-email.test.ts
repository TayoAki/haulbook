// Driver paperwork by email (driver-email.ts), against a fake Resend (inbound webhook + sending) and, for the POD check,
// a fake OpenRouter behind a second API started on the same database with OPENROUTER_API_KEY=sk_test_x.
// Needs the API started by ./dev.sh api (Resend keys, INBOUND_EMAIL_DOMAIN=in.haulbook.test) and ./dev.sh test.
// Ports: FAKE_RESEND_PORT (4524 under dev.sh), FAKE_OPENROUTER_PORT (4780), DRIVER_EMAIL_AI_PORT (4781).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getFile } from '../src/storage';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3224') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const SECRET = Bun.env.RESEND_WEBHOOK_SECRET ?? 'whsec_aGF1bGJvb2stZjAxLXRlc3Qtd2ViaG9vay1zZWNyZXQ=';
const DOMAIN = 'in.haulbook.test';
const PORT = Number(Bun.env.FAKE_RESEND_PORT ?? 4524);
const OR_PORT = Number(Bun.env.FAKE_OPENROUTER_PORT ?? 4780);
const AI_PORT = Number(Bun.env.DRIVER_EMAIL_AI_PORT ?? 4781);
const AI_API = `http://127.0.0.1:${AI_PORT}/v1`;
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_f24');
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();

/** A phone photo: real JPEG start, a marker we can find again, and enough bytes not to look like a signature logo. */
const photo = (marker: string) => {
  const head = [0xff, 0xd8, 0xff, 0xe0];
  const mark = [...new TextEncoder().encode(` SCENARIO=${marker} `)];
  return new Uint8Array([...head, ...mark, ...new Array(30 * 1024).fill(1), 0xff, 0xd9]);
};
const jpg = (filename: string, marker = filename) => ({ filename, content_type: 'image/jpeg', bytes: photo(marker) });

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}, api = API) {
  const res = await fetch(api + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : body instanceof FormData ? body : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(100);
  }
}

// ---------------------------------------------------------------- fake Resend
type FakeAttachment = { id: string; filename: string; content_type: string; bytes: Uint8Array };
const rs = { sent: [] as any[], n: 0, inbox: new Map<string, { from: string; to: string[]; subject: string; text?: string; headers?: Record<string, string>; attachments: FakeAttachment[] }>() };
const fake = Bun.serve({
  port: PORT,
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname.startsWith('/dl/')) {
      const [, , emailId, attId] = u.pathname.split('/');
      const a = rs.inbox.get(emailId)?.attachments.find((x) => x.id === attId);
      return a ? new Response(a.bytes) : new Response('gone', { status: 404 });
    }
    if (req.headers.get('authorization') !== 'Bearer re_test_x') return new Response('unauthorized', { status: 401 });
    if (u.pathname === '/emails' && req.method === 'POST') {
      const body: any = await req.json();
      const out = { id: `re_${++rs.n}_${rnd()}${rnd()}` };
      rs.sent.push({ ...body, id: out.id });
      return Response.json(out);
    }
    if (u.pathname === '/domains') return Response.json({ data: [] });
    const m = u.pathname.match(/^\/emails\/receiving\/([^/]+)(\/attachments)?$/);
    if (m) {
      const e = rs.inbox.get(m[1]);
      if (!e) return new Response('not found', { status: 404 });
      if (!m[2]) return Response.json({ object: 'email', id: m[1], from: e.from, to: e.to, subject: e.subject, text: e.text ?? '', html: '', headers: e.headers ?? {} });
      return Response.json({ object: 'list', has_more: false, data: e.attachments.map((a) => ({
        id: a.id, filename: a.filename, content_type: a.content_type, size: a.bytes.length, content_disposition: 'attachment',
        download_url: `http://127.0.0.1:${PORT}/dl/${m[1]}/${a.id}`, expires_at: day(1 / 24),
      })) });
    }
    return new Response('?', { status: 404 });
  },
});

// ---------------------------------------------------------------- fake OpenRouter (POD check) + the AI-on API
const PODS: Record<string, object> = {
  'pod-signed': { isDeliveryDocument: true, legible: true, signed: true, note: '' },
  'pod-unsigned': { isDeliveryDocument: true, legible: true, signed: false, note: 'No receiver signature found' },
  'pod-blurry': { isDeliveryDocument: true, legible: false, signed: true, note: 'Page is blurry' },
};
const orCalls: string[] = [];
const openrouter = Bun.serve({
  port: OR_PORT,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const body: any = await req.json().catch(() => ({}));
    if (path.endsWith('/systemone')) return Response.json({ error: { message: 'not faked' } }, { status: 404 });
    if (!path.endsWith('/chat/completions')) return new Response('not found', { status: 404 });
    const img = (body.messages?.[0]?.content ?? []).find((p: any) => p.type === 'image_url')?.image_url?.url ?? '';
    const scenario = Buffer.from(String(img).split(',')[1] ?? '', 'base64').toString('latin1').match(/SCENARIO=([\w-]+)/)?.[1] ?? 'none';
    orCalls.push(scenario);
    const a = PODS[scenario] ?? PODS['pod-signed'];
    return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify(a) }, finish_reason: 'stop' }], usage: { cost: 0.0004 } });
  },
});
let aiServer: ReturnType<typeof Bun.spawn> | null = null;

beforeAll(async () => {
  aiServer = Bun.spawn(['bun', 'src/index.ts'], {
    cwd: `${import.meta.dir}/..`,
    env: {
      ...Bun.env, SAMPLE_PAGES: 'true', PORT: String(AI_PORT), PUBLIC_URL: `http://127.0.0.1:${AI_PORT}`,
      DATABASE_URL: Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_f24',
      JWT_SECRET: Bun.env.JWT_SECRET ?? 'sim-secret-0123456789abcdef', SETUP_KEY,
      RESEND_API_KEY: 're_test_x', EMAIL_FROM: 'billing@mail.haulbook.test', RESEND_API_BASE: `http://127.0.0.1:${PORT}`,
      RESEND_WEBHOOK_SECRET: SECRET, INBOUND_EMAIL_DOMAIN: DOMAIN,
      OPENROUTER_API_KEY: 'sk_test_x', OPENROUTER_API_BASE: `http://127.0.0.1:${OR_PORT}/api/v1`,
      AI_MODEL_FAST: 'fake/fast', AI_MODEL_STRONG: 'fake/strong', AI_FALLBACK_MODELS: '', ANTHROPIC_API_KEY: '', EXPO_ACCESS_TOKEN: '',
    },
    stdout: 'ignore', stderr: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${AI_API}/health`)).ok) return; } catch { /* booting */ }
    await Bun.sleep(150);
  }
  throw new Error('AI test server did not start');
}, 30_000);
afterAll(async () => {
  aiServer?.kill();
  fake.stop(true);
  openrouter.stop(true);
  await db.close();
});

// ---------------------------------------------------------------- email in

function signed(event: unknown) {
  const body = JSON.stringify(event);
  const id = `msg_${rnd()}${rnd()}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', Buffer.from(SECRET.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
  return { body, headers: { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}`, 'content-type': 'application/json' } };
}

/** Deliver an email to the inbound address and wait until HaulBook has handled it. */
async function emailIn(to: string, from: string, attachments: Omit<FakeAttachment, 'id'>[], opts: { subject?: string; text?: string; headers?: Record<string, string>; api?: string } = {}) {
  const emailId = `rcv_${rnd()}${rnd()}`;
  const atts = attachments.map((a, i) => ({ ...a, id: `att_${i}_${rnd()}` }));
  const subject = opts.subject ?? 'Paperwork';
  rs.inbox.set(emailId, { from, to: [to], subject, text: opts.text, headers: opts.headers, attachments: atts });
  const before = rs.sent.length;
  const s = signed({ type: 'email.received', created_at: new Date().toISOString(), data: {
    email_id: emailId, created_at: new Date().toISOString(), from, to: [to], cc: [], bcc: [], received_for: [], message_id: `<${emailId}@mail.example>`, subject,
    attachments: atts.map((a) => ({ id: a.id, filename: a.filename, content_type: a.content_type, content_disposition: 'attachment' })),
  } });
  const r = await call('POST', '/integrations/resend/webhook', '', s.body, s.headers, opts.api ?? API);
  expect(r.status).toBe(200);
  const row = await waitFor(async () => {
    const [x] = await db`select * from inbound_emails where "resendEmailId" = ${emailId} and status in ('processed', 'ignored')`;
    return x;
  });
  // The reply (if any) goes out before the email is marked processed.
  const bareFrom = (from.match(/<([^>]+)>/)?.[1] ?? from).toLowerCase();
  const replies = rs.sent.slice(before).filter((m) => m.to?.[0] === bareFrom && !isNewLoad(m));
  return { emailId, row, replies };
}
/** The "New load" email sent when a driver is put on a load. It is not a reply or a request, so those checks skip it. */
const isNewLoad = (m: any) => (m?.tags ?? []).some((t: any) => t?.name === 'kind' && t?.value === 'new_load');
const docsOf = async (inboundId: string) => db`select * from documents where "inboundEmailId" = ${inboundId} order by "uploadedAt"`;
const textOf = (m: any) => String(m?.html ?? '').replace(/<[^>]+>/g, '\n').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');

// ---------------------------------------------------------------- fleet

async function fleet(api = API) {
  const o = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Driver Mail ${rnd()}`, mcNumber: 'MC 4242', name: 'Owner', email: `dm-${rnd()}${rnd()}@fleet.example`, password: 'password123', factorName: 'Test Factoring' }, {}, api);
  expect(o.status).toBe(200);
  const office = o.json.token as string;
  const s = (await call('GET', '/snapshot', office, undefined, {}, api)).json.settings;
  return { office, address: s.inboundEmail.address as string, settings: s };
}
async function driver(office: string, emails: string[], extra: Record<string, unknown> = {}, api = API) {
  const phone = `555${String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-7)}`;
  const d = await call('POST', '/drivers', office, { name: `Ana ${rnd()}`, phone, pin: '654321', truck: 'Truck 7', emails, ...extra }, {}, api);
  expect(d.status).toBe(201);
  return { id: d.json.id as string, phone, json: d.json };
}
async function load(office: string, driverId: string, status: 'booked' | 'in_transit' | 'delivered', n = `BW-${Math.floor(10000 + Math.random() * 89999)}`, api = API) {
  const l = await call('POST', '/loads', office, { loadNumber: n, pickupNumber: `PU ${rnd()}`, driverId, pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY', pickupAt: day(-2), deliveryAt: day(-1), rate: 2400 }, {}, api);
  expect(l.status).toBe(201);
  if (status !== 'booked') expect((await call('PATCH', `/loads/${l.json.id}`, office, { status, ...(status === 'delivered' ? { deliveredAt: day(-1) } : {}) }, {}, api)).status).toBe(200);
  return { id: l.json.id as string, n };
}

// ---------------------------------------------------------------- tests

describe('driver emails on the record and settings', () => {
  test('a driver can have one or more emails; bad and duplicate addresses are refused; Settings shows the card', async () => {
    const f = await fleet();
    expect(f.settings.driverEmail).toEqual({ enabled: true, alsoEmailRequests: false, newLoads: true, address: f.address, available: true, canSend: true });
    const mail = `ana-${rnd()}@gmail.example`;
    const d = await driver(f.office, [mail, `Ana.Two-${rnd()}@Yahoo.example`]);
    expect(d.json.emails).toHaveLength(2);
    expect(d.json.emails[1]).toBe(d.json.emails[1].toLowerCase());
    expect((await call('PATCH', `/drivers/${d.id}`, f.office, { emails: ['not-an-email'] })).status).toBe(422);
    const other = await driver(f.office, []);
    const dup = await call('PATCH', `/drivers/${other.id}`, f.office, { emails: [mail] });
    expect(dup.status).toBe(422);
    expect(dup.json.error).toContain('already on');
    const ok = await call('PATCH', `/drivers/${other.id}`, f.office, { emails: `jo-${rnd()}@gmail.example`, emailLang: 'es' });
    expect(ok.status).toBe(200);
    expect(ok.json.emailLang).toBe('es');
    const snap = (await call('GET', '/snapshot', f.office)).json;
    expect(snap.drivers.find((x: any) => x.id === d.id).emails).toContain(mail);
    const s = await call('PATCH', '/settings', f.office, { driverEmail: { alsoEmailRequests: true } });
    expect(s.json.driverEmail).toMatchObject({ enabled: true, alsoEmailRequests: true });
    expect((await call('GET', '/health')).json.driverEmail).toBe(true);
  });
});

describe('driver paperwork by email', () => {
  let f: Awaited<ReturnType<typeof fleet>>;
  let ana: Awaited<ReturnType<typeof driver>>;
  const anaMail = `ana-${rnd()}@gmail.example`;
  let moving: { id: string; n: string }, delivered: { id: string; n: string };

  beforeAll(async () => {
    f = await fleet();
    ana = await driver(f.office, [anaMail]);
    moving = await load(f.office, ana.id, 'in_transit');
    delivered = await load(f.office, ana.id, 'delivered');
  });

  test('POD photos with the load number in the subject: one 2-page POD on that load, like an app scan, and a short reply', async () => {
    const e = await emailIn(f.address, `Ana <${anaMail}>`, [jpg('IMG_0002.jpg', 'page-two'), jpg('IMG_0001.jpg', 'page-one')], { subject: `POD ${delivered.n}`, text: 'here you go' });
    const docs = await docsOf(e.row.id);
    expect(docs).toHaveLength(1);
    const d = docs[0];
    expect(d.loadId).toBe(delivered.id);
    expect(d.type).toBe('pod');
    expect(d.source).toBe('email');
    expect(d.uploadedBy).toBe('driver');
    expect(d.uploadedById).toBe(ana.id);
    expect(d.matchedBy).toBe('email');
    expect(d.reviewStatus).toBe('new');
    expect(d.mail.subject).toBe(`POD ${delivered.n}`);
    // Pages in file-name order.
    const pages = (typeof d.pages === "string" ? JSON.parse(d.pages) : d.pages) as { key: string }[];
    expect(pages).toHaveLength(2);
    const first = new TextDecoder('latin1').decode((await getFile(pages[0].key))!.data);
    expect(first).toContain('SCENARIO=page-one');
    // The original email is kept.
    expect(e.row.kind).toBe('driver_docs');
    expect(e.row.bodyText).toContain('here you go');
    expect(e.replies).toHaveLength(1);
    expect(textOf(e.replies[0])).toContain(`Got it: POD for load #${delivered.n} (2 pages).`);
    expect(e.replies[0].headers['Auto-Submitted']).toBe('auto-replied');
    expect(e.replies[0].reply_to).toEqual([f.address]);
    // The office sees it as a normal document on the load.
    const snap = (await call('GET', '/snapshot', f.office)).json;
    expect(snap.documents.find((x: any) => x.id === d.id).source).toBe('email');
  });

  test('no number: the driver\'s load in transit; the file name says lumper', async () => {
    const e = await emailIn(f.address, anaMail, [jpg('lumper receipt.jpg')], { subject: 'receipt', text: 'paid the lumper' });
    const [d] = await docsOf(e.row.id);
    expect(d.loadId).toBe(moving.id);
    expect(d.type).toBe('lumper');
    expect(textOf(e.replies[0])).toContain(`Got it: lumper receipt for load #${moving.n} (1 page).`);
  });

  test('a page we can\'t read is named in the reply; the good pages are still filed', async () => {
    const e = await emailIn(f.address, anaMail, [jpg('bol.jpg'), { filename: 'scan2.jpg', content_type: 'image/jpeg', bytes: new Uint8Array(40 * 1024).fill(7) }], { subject: `BOL for ${moving.n}` });
    const docs = await docsOf(e.row.id);
    expect(docs).toHaveLength(1);
    expect(docs[0].type).toBe('bol');
    const t = textOf(e.replies[0]);
    expect(t).toContain(`Got it: BOL for load #${moving.n} (1 page).`);
    expect(t).toContain("We couldn't read page 2 — please resend it flat in good light.");
  });

  test('unknown load: the paperwork waits in the inbox with the email, the driver is asked which load; the answer files it', async () => {
    const bob = `bob-${rnd()}@gmail.example`;
    const b = await driver(f.office, [bob]);
    const e = await emailIn(f.address, bob, [jpg('pod.jpg')], { subject: 'delivered', text: 'signed pod attached' });
    const [d] = await docsOf(e.row.id);
    expect(d.loadId).toBeNull();
    expect(d.type).toBe('pod');
    const inbox = (await call('GET', '/snapshot', f.office)).json.documents.find((x: any) => x.id === d.id);
    expect(inbox.loadId).toBeUndefined();
    expect(inbox.mail.from).toBe(bob);
    expect(inbox.mail.text).toContain('signed pod attached');
    const ask = e.replies[0];
    expect(textOf(ask)).toContain('Which load is this for?');
    const tag = ask.subject.match(/\[HB-REQ-([a-z0-9]+)\]/)[1];
    expect(ask.reply_to[0]).toBe(f.address.replace('@', `+${tag}@`));
    // Bob answers with just the number (his mail app quotes our question below).
    const l = await load(f.office, b.id, 'delivered');
    const ans = await emailIn(ask.reply_to[0], bob, [], { subject: `Re: ${ask.subject}`, text: `${l.n}\n\nOn Tue, HaulBook wrote:\n> Which load is this for? BW-00000` });
    const [moved] = await db`select * from documents where id = ${d.id}`;
    expect(moved.loadId).toBe(l.id);
    expect(textOf(ans.replies[0])).toContain(`Your paperwork is filed on load #${l.n}.`);
  });

  test('loops: auto-replies and bounces are never filed or answered; replies are rate-limited; strangers get no reply', async () => {
    for (const headers of [{ 'Auto-Submitted': 'auto-replied' }, { Precedence: 'bulk' }, { 'X-Autoreply': 'yes' }] as Record<string, string>[]) {
      const e = await emailIn(f.address, anaMail, [jpg('pod.jpg')], { subject: `Out of the truck ${delivered.n}`, headers });
      expect(e.row.status).toBe('ignored');
      expect(await docsOf(e.row.id)).toHaveLength(0);
      expect(e.replies).toHaveLength(0);
    }
    const ooo = await emailIn(f.address, anaMail, [], { subject: 'Automatic reply: Paperwork needed' });
    expect(ooo.replies).toHaveLength(0);
    // A stranger (or a bounce from mailer-daemon) goes to the rate con flow as before: no reply to them.
    const replyCount = () => rs.sent.filter((m) => !isNewLoad(m)).length;
    const before = replyCount();
    await emailIn(f.address, 'MAILER-DAEMON@mx.example', [], { subject: 'Undeliverable: Got it' });
    await emailIn(f.address, `stranger-${rnd()}@gmail.example`, [jpg('pod.jpg')], { subject: 'pod' });
    expect(replyCount()).toBe(before);
    // Five replies in the last hour already: the paperwork is filed, the reply is not sent.
    const busy = `busy-${rnd()}@gmail.example`;
    const bz = await driver(f.office, [busy]);
    await load(f.office, bz.id, 'in_transit');
    for (let i = 0; i < 5; i++) await db`insert into email_messages (id, kind, "to", status) values (${`em_t${rnd()}${i}`}, 'driver_reply', ${JSON.stringify([busy])}::text::jsonb, 'sent')`;
    const e = await emailIn(f.address, busy, [jpg('pod.jpg')], { subject: 'pod' });
    expect(await docsOf(e.row.id)).toHaveLength(1);
    expect(e.replies).toHaveLength(0);
    expect(e.row.replyStatus).toBe('limited');
  });

  test('an e-signed POD is never replaced by an emailed one', async () => {
    const l = await load(f.office, ana.id, 'delivered');
    const [co] = await db`select "companyId" from users where id = ${ana.id}`;
    const signedId = `doc_es${rnd()}`;
    await db`insert into documents (id, "companyId", "loadId", type, pages, "uploadedBy", "uploadedById", "reviewStatus", esign)
      values (${signedId}, ${co.companyId}, ${l.id}, 'pod', '[]'::jsonb, 'driver', ${ana.id}, 'accepted', ${JSON.stringify({ signer: 'R. Diaz' })}::jsonb)`;
    const e = await emailIn(f.address, anaMail, [jpg('pod.jpg')], { subject: `POD #${l.n}` });
    const pods = await db`select id, "reviewStatus", source from documents where "loadId" = ${l.id} and type = 'pod' order by "uploadedAt"`;
    expect(pods.map((x: any) => x.id)).toContain(signedId);
    expect(pods).toHaveLength(2);
    expect(pods.find((x: any) => x.id !== signedId).reviewStatus).toBe('new');
    expect(textOf(e.replies[0])).toContain(`Got it: POD for load #${l.n}`);
  });

  test('Spanish: the reply is in the driver\'s language', async () => {
    const maria = `maria-${rnd()}@gmail.example`;
    const m = await driver(f.office, [maria], { emailLang: 'es' });
    const l = await load(f.office, m.id, 'delivered');
    const e = await emailIn(f.address, maria, [jpg('foto.jpg')], { subject: `POD carga ${l.n}` });
    expect(textOf(e.replies[0])).toContain(`Recibido: POD de la carga #${l.n} (1 página).`);
    const n = await emailIn(f.address, maria, [], { subject: 'hola' });
    expect(textOf(n.replies[0])).toContain('No encontramos fotos ni PDF');
  });

  test('rate cons by email still work for the office and brokers', async () => {
    await call('POST', '/brokers', f.office, { name: 'Bluewater Logistics', email: 'billing@bluewater.example', mc: 'MC 712455' });
    const bytes = new Uint8Array(readFileSync(`${import.meta.dir}/fixtures/ratecon-bluewater.pdf`));
    const subject = `Load BW-88907 ${rnd()}`;
    const e = await emailIn(f.address, 'dispatch@bluewater.example', [{ filename: 'RateCon.pdf', content_type: 'application/pdf', bytes }], { subject });
    expect(e.row.kind).toBe('mail');
    expect(await docsOf(e.row.id)).toHaveLength(0);
    const drafts = (await call('GET', '/rate-con-drafts', f.office)).json;
    expect(drafts.find((d: any) => d.subject === subject).fields.loadNumber).toBe('BW-88907');
    expect(e.replies).toHaveLength(0);
  });
});

describe('office requests by email', () => {
  test('paperwork request: emailed to a driver without push; the reply files on the load and closes the request', async () => {
    const f = await fleet();
    const mail = `cruz-${rnd()}@gmail.example`;
    const d = await driver(f.office, [mail]);
    const l = await load(f.office, d.id, 'delivered');
    const before = rs.sent.length;
    const r = await call('POST', `/loads/${l.id}/paperwork-request`, f.office, { types: ['lumper'], note: 'The Kroger one' });
    expect(r.status).toBe(201);
    expect(r.json.emailedAt).toBeTruthy();
    expect(r.json.emailedTo).toEqual([mail]);
    const out = rs.sent.slice(before).find((m) => m.to[0] === mail && !isNewLoad(m));
    expect(out.subject).toContain(`load #${l.n}`);
    const tag = out.subject.match(/\[HB-REQ-([a-z0-9]+)\]/)[1];
    expect(out.reply_to[0]).toBe(f.address.replace('@', `+${tag}@`));
    expect(textOf(out)).toContain('lumper receipt');
    expect(textOf(out)).toContain('The Kroger one');
    // The driver hits Reply and attaches a photo with a camera name: it is the lumper receipt for that load.
    const e = await emailIn(out.reply_to[0], mail, [jpg('IMG_4411.jpg')], { subject: `Re: ${out.subject}` });
    const [doc] = await docsOf(e.row.id);
    expect(doc.loadId).toBe(l.id);
    expect(doc.type).toBe('lumper');
    const [req] = await db`select "closedAt" from paperwork_requests where id = ${r.json.id}`;
    expect(req.closedAt).toBeTruthy();
    expect(textOf(e.replies[0])).toContain(`Got it: lumper receipt for load #${l.n} (1 page).`);
  });

  test('a driver with working push is not emailed, unless "Also email requests to drivers" is on', async () => {
    const f = await fleet();
    const mail = `pat-${rnd()}@gmail.example`;
    const d = await driver(f.office, [mail]);
    const token = (await call('POST', '/auth/driver/login', '', { phone: d.phone, pin: '654321' })).json.token;
    expect((await call('POST', '/me/push-devices', token, { token: `ExponentPushToken[${rnd()}${rnd()}]`, platform: 'ios', lang: 'en' })).status).toBe(200);
    const l = await load(f.office, d.id, 'delivered');
    const a = await call('POST', `/loads/${l.id}/paperwork-request`, f.office, { types: ['pod'] });
    expect(a.json.emailedAt ?? null).toBeNull();
    await call('PATCH', '/settings', f.office, { driverEmail: { alsoEmailRequests: true } });
    const b = await call('POST', `/loads/${l.id}/paperwork-request`, f.office, { types: ['pod'] });
    expect(b.json.emailedAt).toBeTruthy();
    // Off switch: nothing is filed from drivers, mail goes to the rate con flow.
    await call('PATCH', '/settings', f.office, { driverEmail: { enabled: false } });
    const c = await call('POST', `/loads/${l.id}/paperwork-request`, f.office, { types: ['pod'] });
    expect(c.json.emailedAt ?? null).toBeNull();
  });

  test('rescan request: emailed with a reply tag; the reply replaces the scan the office asked to redo', async () => {
    const f = await fleet();
    const mail = `lee-${rnd()}@gmail.example`;
    const d = await driver(f.office, [mail], { emailLang: 'en' });
    const l = await load(f.office, d.id, 'in_transit');
    const token = (await call('POST', '/auth/driver/login', '', { phone: d.phone, pin: '654321' })).json.token;
    const form = new FormData();
    form.append('type', 'bol');
    form.append('files', new File([photo('app-bol')], 'bol.jpg', { type: 'image/jpeg' }));
    const scan = await call('POST', `/loads/${l.id}/documents`, token, form);
    expect(scan.status).toBe(201);
    const before = rs.sent.length;
    const rv = await call('PATCH', `/documents/${scan.json.id}`, f.office, { reviewStatus: 'rescan', reviewNote: 'Bottom is cut off' });
    expect(rv.json.rescanEmailedAt).toBeTruthy();
    const out = rs.sent.slice(before).find((m) => m.to[0] === mail && !isNewLoad(m));
    expect(out.subject).toContain(`Please resend the BOL for load #${l.n}`);
    expect(textOf(out)).toContain('Bottom is cut off');
    const e = await emailIn(out.reply_to[0], mail, [jpg('IMG_9.jpg')], { subject: `Re: ${out.subject}` });
    const [doc] = await docsOf(e.row.id);
    expect(doc.loadId).toBe(l.id);
    expect(doc.type).toBe('bol');
    const [old] = await db`select "reviewStatus" from documents where id = ${scan.json.id}`;
    expect(old.reviewStatus).toBe('rejected');
  });
});

describe('new loads by email', () => {
  const newLoadTo = (to: string, loadNumber: string) => rs.sent.find((m) => m.to?.[0] === to && isNewLoad(m) && String(m.subject).includes(`#${loadNumber}`));

  test('a driver with an email gets what they need to run the load, in their language, and no money', async () => {
    const f = await fleet();
    const mail = `leo-${rnd()}@gmail.example`, mailEs = `rosa-${rnd()}@gmail.example`;
    const leo = await driver(f.office, [mail], { name: 'Leo Marsh' });
    const rosa = await driver(f.office, [mailEs], { name: 'Rosa Diaz', emailLang: 'es' });
    const n = `NL-${rnd()}`;
    const l = await call('POST', '/loads', f.office, {
      loadNumber: n, pickupNumber: 'PU 55402', driverId: leo.id, coDriverId: rosa.id, pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY',
      pickupAt: '2026-12-28T15:00:00.000Z', deliveryAt: '2026-12-28T23:00:00.000Z', rate: 4321.55, driverPay: 987.65, coDriverPay: 876.54, fuelSurcharge: 123.45,
      deliveryNumber: 'DL 88019', commodity: 'Paper rolls', weightLbs: 42180, notes: 'Call the guard shack on arrival.', needsEquipment: 'reefer', temperature: '34 F',
      pickupFacilityName: 'Gulf Coast Paper Co.', pickupAddress: '4400 Mill Rd, Little Rock, AR 72206', stops: [{ city: 'Memphis, TN', type: 'delivery' }],
    });
    expect(l.status).toBe(201);

    const en = await waitFor(async () => newLoadTo(mail, n));
    expect(en.subject).toBe(`New load #${n}: Little Rock, AR to Louisville, KY`);
    expect(en.to).toEqual([mail]);
    // Replies go to the company's own address, where driver paperwork is filed.
    expect(en.reply_to).toEqual([f.address]);
    const text = textOf(en);
    for (const want of ['Hi Leo,', 'Pickup', 'Gulf Coast Paper Co.', '4400 Mill Rd, Little Rock, AR 72206', 'Mon, Dec 28, 9:00 AM CST', 'Pickup number: PU 55402', 'Stop 1 (drop)', 'Memphis, TN',
      'Delivery', 'Louisville, KY', 'Mon, Dec 28, 5:00 PM CST', 'Delivery number: DL 88019', 'Load details', 'Freight: Paper rolls, 42,180 lbs', 'Equipment: Reefer set to 34 F', 'From dispatch: Call the guard shack on arrival.', 'Team load: you are running it with Rosa Diaz.', 'sent by HaulBook'])
      expect(text).toContain(want);
    // Nothing about the rate, the fuel surcharge or anyone's pay.
    for (const never of ['4321.55', '4,321', '987.65', '876.54', '123.45', '$']) expect(text).not.toContain(never);

    const es = await waitFor(async () => newLoadTo(mailEs, n));
    expect(es.subject).toBe(`Nueva carga #${n}: Little Rock, AR a Louisville, KY`);
    const texto = textOf(es);
    for (const want of ['Hola Rosa:', 'Recogida', 'Número de recogida: PU 55402', 'Parada 1 (entrega)', 'Entrega', 'Número de entrega: DL 88019', 'Detalles de la carga', 'Equipo: Refrigerado a 34 F', 'Carga en equipo: la lleva con Leo Marsh.', 'enviado por HaulBook']) expect(texto).toContain(want);
    for (const never of ['4321.55', '987.65', '876.54', '$']) expect(texto).not.toContain(never);
    // One email each, not one per address list or per driver pair.
    await Bun.sleep(400);
    expect(rs.sent.filter((m) => isNewLoad(m) && String(m.subject).includes(`#${n}`))).toHaveLength(2);
  });

  test('assigned later sends it then; no pickup number says to ask; the switch turns it off', async () => {
    const f = await fleet();
    const mail = `kim-${rnd()}@gmail.example`;
    const kim = await driver(f.office, [mail, `kim2-${rnd()}@gmail.example`]);
    const open = await call('POST', '/loads', f.office, { loadNumber: `NL-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: day(1), deliveryAt: day(2), rate: 1500 });
    expect(open.status).toBe(201);
    await Bun.sleep(300);
    expect(newLoadTo(mail, open.json.loadNumber)).toBeUndefined();
    expect((await call('PATCH', `/loads/${open.json.id}`, f.office, { driverId: kim.id })).status).toBe(200);
    const m = await waitFor(async () => newLoadTo(mail, open.json.loadNumber));
    // Both of the driver's addresses, in one email.
    expect(m.to).toHaveLength(2);
    expect(textOf(m)).toContain('Pickup number: ask dispatch');
    expect(textOf(m)).toContain('It is in HaulBook under My loads.');
    // A change that keeps the same driver is not a new load.
    expect((await call('PATCH', `/loads/${open.json.id}`, f.office, { notes: 'Gate 4' })).status).toBe(200);
    await Bun.sleep(400);
    expect(rs.sent.filter((x) => isNewLoad(x) && String(x.subject).includes(`#${open.json.loadNumber}`))).toHaveLength(1);

    const off = await call('PATCH', '/settings', f.office, { driverEmail: { newLoads: false } });
    expect(off.json.driverEmail).toMatchObject({ newLoads: false, enabled: true });
    const quiet = await load(f.office, kim.id, 'booked');
    await Bun.sleep(500);
    expect(newLoadTo(mail, quiet.n)).toBeUndefined();
    // Back on, and a driver with no address simply gets none.
    expect((await call('PATCH', '/settings', f.office, { driverEmail: { newLoads: true } })).json.driverEmail.newLoads).toBe(true);
    const noMail = await driver(f.office, []);
    const before = rs.sent.length;
    const l2 = await load(f.office, noMail.id, 'booked');
    await Bun.sleep(400);
    expect(rs.sent.slice(before).filter((x) => isNewLoad(x) && String(x.subject).includes(`#${l2.n}`))).toHaveLength(0);
  });
});

describe('POD check on emailed paperwork (AI on)', () => {
  test('the POD check runs and the reply says what is wrong', async () => {
    const f = await fleet(AI_API);
    const mail = `kim-${rnd()}@gmail.example`;
    const d = await driver(f.office, [mail], {}, AI_API);
    const l = await load(f.office, d.id, 'delivered', undefined, AI_API);
    const e = await emailIn(f.address, mail, [jpg('pod.jpg', 'pod-unsigned')], { subject: `POD ${l.n}`, api: AI_API });
    const [doc] = await docsOf(e.row.id);
    expect((typeof doc.check === 'string' ? JSON.parse(doc.check) : doc.check).signed).toBe(false);
    expect(orCalls).toContain('pod-unsigned');
    const t = textOf(e.replies[0]);
    expect(t).toContain(`Got it: POD for load #${l.n} (1 page).`);
    expect(t).toContain(`The POD for load #${l.n} doesn't show a receiver signature.`);
    const blurry = await emailIn(f.address, mail, [jpg('pod.jpg', 'pod-blurry')], { subject: `POD ${l.n}`, api: AI_API });
    expect(textOf(blurry.replies[0])).toContain(`We couldn't read the POD for load #${l.n} — please resend it flat in good light.`);
  }, 30_000);
});
