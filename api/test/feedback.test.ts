// In-app feedback, end to end against a running API (./dev.sh api: FEEDBACK_EMAIL=feedback@haulbook.test,
// PLATFORM_ADMIN_TOKEN=admin-test) and a fake Resend on FAKE_RESEND_PORT (4530 under dev.sh).
// The Track plan's 402 guard and the read-only trial only bite with BILLING_ENFORCE on: those cases are in plans.test.ts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3230') + '/v1';
const ADMIN = { 'x-admin-token': Bun.env.PLATFORM_ADMIN_TOKEN ?? 'admin-test' };
const PORT = Number(Bun.env.FAKE_RESEND_PORT ?? 4530);
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_f30');
const rnd = () => Math.random().toString(36).slice(2, 8);
const ip = () => `10.${(Math.random() * 250) | 0}.${(Math.random() * 250) | 0}.${(Math.random() * 250) | 0}`;

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, text, headers: res.headers };
}

// ---- fake Resend: records every email
const sent: any[] = [];
let fake: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  fake = Bun.serve({
    port: PORT,
    async fetch(req) {
      if (new URL(req.url).pathname === '/emails' && req.method === 'POST') {
        const body: any = await req.json();
        sent.push(body);
        return Response.json({ id: `re_fb_${sent.length}_${rnd()}${rnd()}` });
      }
      return new Response('nope', { status: 404 });
    },
  });
});
afterAll(async () => { fake?.stop(true); await db.close(); });

async function company(name = `Feedback ${rnd()}`) {
  const r = await call('POST', '/auth/setup', '', { setupKey: Bun.env.SETUP_KEY ?? 'setup-local', companyName: `${name} (safe to delete)`, name: 'Olivia Owner', email: `fb-${rnd()}-${Date.now()}@example.com`, password: 'password123', sampleData: true });
  expect(r.status).toBe(200);
  const d = r.json.sample.drivers[0];
  const dl = await call('POST', '/auth/driver/login', '', { phone: d.phone, pin: d.pin });
  expect(dl.status).toBe(200);
  const cid = (await db`select "companyId" from users where id = ${r.json.user.id}`)[0].companyId as string;
  return { token: r.json.token as string, userId: r.json.user.id as string, cid, driver: dl.json.token as string, driverId: dl.json.user.id as string };
}

const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
const context = (over: Record<string, unknown> = {}) => ({
  route: '/billing?token=secret-should-be-dropped', screen: 'Billing › Needs work', tab: 'Needs work',
  params: { loadId: 'l_123', loadNumber: 'BW-11092', invoiceId: 'inv_9', password: 'hunter2' },
  breadcrumb: [{ route: '/home', screen: 'Today' }, { route: '/schedule', screen: 'Loads' }, { route: '/load/l_123', screen: 'Load page' }, { route: '/billing', screen: 'Billing › Ready', tab: 'Ready' }, { route: '/billing', screen: 'Billing › Needs work', tab: 'Needs work' }, { route: '/x', screen: 'sixth (dropped: only last 5)' }].slice(0, 5),
  appVersion: '1.4.0', build: '42', platform: 'web', userAgent: 'Mozilla/5.0 Test', screenSize: { width: 1440, height: 900, scale: 2 }, language: 'en-US', timeZone: 'America/Chicago', online: true,
  lastError: { message: 'Could not send the packet', endpoint: '/invoices/send?sig=abc', status: 502, at: new Date().toISOString() },
  demo: false, formValues: { rate: 3500 }, token: 'eyJ.secret',
  ...over,
});

let A: Awaited<ReturnType<typeof company>>;
let B: Awaited<ReturnType<typeof company>>;
beforeAll(async () => { A = await company('Feedback A'); B = await company('Feedback B'); });

describe('POST /v1/feedback (signed in)', () => {
  test('office: stores the message, the whitelisted context and who/where from the session; drops unknown keys', async () => {
    const r = await call('POST', '/feedback', A.token, { type: 'change', message: 'Let me filter Needs work by driver', trying: 'Find Marcus loads missing PODs', impact: 'slows', contactOk: true, context: context(), rate: 3500, password: 'x', status: 'done', companyId: B.cid, notes: 'internal' });
    expect(r.status).toBe(201);
    expect(r.json.id).toMatch(/^fb_/);
    expect(r.json.status).toBe('new');
    const [f] = await db`select * from feedback where id = ${r.json.id}`;
    expect([f.companyId, f.userId, f.role, f.type, f.impact, f.contactOk, f.status, f.notes]).toEqual([A.cid, A.userId, 'office', 'change', 'slows', true, 'new', null]);
    expect(f.companyName).toContain('Feedback A');
    expect(f.userName).toBe('Olivia Owner');
    expect(f.userEmail).toMatch(/@example\.com$/);
    expect(f.planKey).toBeTruthy();
    expect([f.route, f.screen, f.tab]).toEqual(['/billing', 'Billing › Needs work', 'Needs work']);
    const cx = typeof f.context === 'string' ? JSON.parse(f.context) : f.context;
    expect(cx.params).toEqual({ loadId: 'l_123', loadNumber: 'BW-11092', invoiceId: 'inv_9' });
    expect(cx.breadcrumb).toHaveLength(5);
    expect(cx.breadcrumb[3]).toMatchObject({ route: '/billing', screen: 'Billing › Ready', tab: 'Ready' });
    expect([cx.appVersion, cx.build, cx.platform, cx.userAgent, cx.language, cx.timeZone, cx.online, cx.demo]).toEqual(['1.4.0', '42', 'web', 'Mozilla/5.0 Test', 'en-US', 'America/Chicago', true, false]);
    expect(cx.screenSize).toEqual({ width: 1440, height: 900, scale: 2 });
    expect(cx.lastError).toMatchObject({ message: 'Could not send the packet', endpoint: '/invoices/send', status: 502 });
    // Nothing sensitive: no form values, tokens, passwords, query strings.
    const all = JSON.stringify(f);
    for (const bad of ['hunter2', 'eyJ.secret', 'secret-should-be-dropped', 'sig=abc', 'formValues', '3500', 'internal']) expect(all).not.toContain(bad);
  });

  test('driver: works, role driver, own list only', async () => {
    const r = await call('POST', '/feedback', A.driver, { type: 'bug', message: 'El botón de escanear no abre la cámara', impact: 'blocks', context: { route: '/trips', screen: 'Driver › My loads', platform: 'android', language: 'es', online: true } });
    expect(r.status).toBe(201);
    const [f] = await db`select role, "userId", screen from feedback where id = ${r.json.id}`;
    expect([f.role, f.userId, f.screen]).toEqual(['driver', A.driverId, 'Driver › My loads']);
    const mine = await call('GET', '/feedback', A.driver);
    expect(mine.json.items.map((x: any) => x.id)).toEqual([r.json.id]);
  });

  test('validation: type and message required, message size capped', async () => {
    expect((await call('POST', '/feedback', A.token, { type: 'rant', message: 'x' })).status).toBe(422);
    expect((await call('POST', '/feedback', A.token, { type: 'idea', message: '   ' })).status).toBe(422);
    expect((await call('POST', '/feedback', A.token, { type: 'idea', message: 'x'.repeat(4001) })).status).toBe(422);
    expect((await call('POST', '/feedback', '', { type: 'idea', message: 'hi' })).status).toBe(401);
  });

  test('outbox retry with the same clientKey makes one item', async () => {
    const key = `ck-${rnd()}`;
    const a = await call('POST', '/feedback', A.driver, { type: 'idea', message: 'Offline idea', clientKey: key });
    const b = await call('POST', '/feedback', A.driver, { type: 'idea', message: 'Offline idea', clientKey: key });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.json.id).toBe(a.json.id);
    expect(Number((await db`select count(*)::int as n from feedback where "clientKey" = ${key}`)[0].n)).toBe(1);
  });

  test('Track plan company and an expired trial can send (no 402 without enforcement either)', async () => {
    const t = await call('POST', '/auth/setup', '', { setupKey: 'setup-local', companyName: `Track fb ${rnd()} (safe to delete)`, name: 'T', email: `fbt-${rnd()}@example.com`, password: 'password123', use: 'track', factorName: 'Test Factoring' });
    expect((await call('POST', '/feedback', t.json.token, { type: 'question', message: 'Can I see the truck trail?', context: { route: '/map', screen: 'Map' } })).status).toBe(201);
    await db`update company_plans set "trialEndsAt" = now() - interval '2 days' where "companyId" = ${B.cid}`;
    expect((await call('POST', '/feedback', B.token, { type: 'praise', message: 'Love it', context: { route: '/settings', screen: 'Settings' } })).status).toBe(201);
    const [f] = await db`select "planKey", "planStatus" from feedback where "companyId" = ${B.cid} order by "createdAt" desc limit 1`;
    expect(f.planStatus).toBe('expired');
  });

  test('rate limit: 20 per user per hour', async () => {
    const c = await company('Feedback RL');
    for (let i = 0; i < 20; i++) expect((await call('POST', '/feedback', c.driver, { type: 'idea', message: `idea ${i}` })).status).toBe(201);
    const over = await call('POST', '/feedback', c.driver, { type: 'idea', message: 'one too many' });
    expect(over.status).toBe(429);
    // Another user in the same company is not affected.
    expect((await call('POST', '/feedback', c.token, { type: 'idea', message: 'office still fine' })).status).toBe(201);
  });
});

describe('screenshots', () => {
  test('data URL (web capture): stored in file storage, signed link from the admin API', async () => {
    const r = await call('POST', '/feedback', A.token, { type: 'bug', message: 'Total looks wrong', screenshot: `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`, context: { route: '/invoice/l_1', screen: 'Invoice packet', params: { loadId: 'l_1' } } });
    expect(r.status).toBe(201);
    const [f] = await db`select "screenshotKey" from feedback where id = ${r.json.id}`;
    expect(f.screenshotKey).toBe(`${A.cid}/feedback/${r.json.id}.png`);
    const one = await call('GET', `/admin/feedback/${r.json.id}`, '', undefined, ADMIN);
    expect(one.status).toBe(200);
    expect(one.json.screenshotUrl).toContain('/v1/files/');
    const img = await fetch(one.json.screenshotUrl);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);
    // Tampered signature: refused.
    expect((await fetch(one.json.screenshotUrl.replace(/sig=./, 'sig=A'))).status).toBe(403);
    // The owner's list says there's a screenshot but gives no link.
    const mine = await call('GET', '/feedback', A.token);
    const item = mine.json.items.find((x: any) => x.id === r.json.id);
    expect(item.hasScreenshot).toBe(true);
    expect(JSON.stringify(item)).not.toContain('/v1/files/');
  });

  test('multipart (native photo) works; too big, not an image, or a fake image is refused', async () => {
    const fd = new FormData();
    fd.append('payload', JSON.stringify({ type: 'bug', message: 'Photo attached', context: { route: '/trips', screen: 'Driver › My loads', platform: 'ios' } }));
    fd.append('screenshot', new File([Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9])], 'shot.jpg', { type: 'image/jpeg' }));
    const r = await call('POST', '/feedback', A.driver, fd);
    expect(r.status).toBe(201);
    expect((await db`select "screenshotKey" from feedback where id = ${r.json.id}`)[0].screenshotKey).toEndWith('.jpg');

    const big = new FormData();
    big.append('payload', JSON.stringify({ type: 'bug', message: 'big' }));
    big.append('screenshot', new File([new Uint8Array(3 * 1024 * 1024 + 10).fill(0xff)], 'big.jpg', { type: 'image/jpeg' }));
    expect((await call('POST', '/feedback', A.token, big)).status).toBe(413);
    expect((await call('POST', '/feedback', A.token, { type: 'bug', message: 'svg', screenshot: 'data:image/svg+xml;base64,PHN2Zz4=' })).status).toBe(415);
    expect((await call('POST', '/feedback', A.token, { type: 'bug', message: 'fake png', screenshot: `data:image/png;base64,${Buffer.from('<html>').toString('base64')}` })).status).toBe(415);
  });
});

describe('sign-in screen (public)', () => {
  test('email required, stored with no company; spam honeypot stores nothing', async () => {
    const h = { 'x-forwarded-for': ip() };
    expect((await call('POST', '/feedback/public', '', { type: 'bug', message: "Can't sign in" }, h)).status).toBe(422);
    const email = `locked-${rnd()}@example.com`;
    const r = await call('POST', '/feedback/public', '', { type: 'bug', message: "Can't sign in, it says my PIN is wrong", email, context: { route: '/', screen: 'Sign in', tab: 'Driver' }, contactOk: false }, h);
    expect(r.status).toBe(201);
    const [f] = await db`select * from feedback where id = ${r.json.id}`;
    expect([f.companyId, f.role, f.email, f.contactOk, f.screen]).toEqual([null, 'public', email, true, 'Sign in']);
    const bot = await call('POST', '/feedback/public', '', { type: 'idea', message: 'cheap pills', email: `bot-${rnd()}@example.com`, website: 'http://spam.example' }, { 'x-forwarded-for': ip() });
    expect(bot.status).toBe(201);
    expect((await db`select 1 from feedback where id = ${bot.json.id}`).length).toBe(0);
  });

  test('rate limit: 3 per email and 10 per address an hour', async () => {
    const email = `rl-${rnd()}@example.com`;
    for (let i = 0; i < 3; i++) expect((await call('POST', '/feedback/public', '', { type: 'bug', message: `try ${i}`, email }, { 'x-forwarded-for': ip() })).status).toBe(201);
    expect((await call('POST', '/feedback/public', '', { type: 'bug', message: 'again', email }, { 'x-forwarded-for': ip() })).status).toBe(429);
    const addr = ip();
    for (let i = 0; i < 10; i++) expect((await call('POST', '/feedback/public', '', { type: 'bug', message: `n ${i}`, email: `ip-${i}-${rnd()}@example.com` }, { 'x-forwarded-for': addr })).status).toBe(201);
    expect((await call('POST', '/feedback/public', '', { type: 'bug', message: 'n 11', email: `ip-x-${rnd()}@example.com` }, { 'x-forwarded-for': addr })).status).toBe(429);
  });
});

describe('admin API and the owner list', () => {
  test('admin token required', async () => {
    expect((await call('GET', '/admin/feedback')).status).toBe(403);
    expect((await call('GET', '/admin/feedback', '', undefined, { 'x-admin-token': 'wrong-token' })).status).toBe(403);
    expect((await call('GET', '/admin/feedback', A.token)).status).toBe(403);
  });

  test('list and filter by type, screen, plan, status and company', async () => {
    const byCo = await call('GET', `/admin/feedback?company=${A.cid}`, '', undefined, ADMIN);
    expect(byCo.status).toBe(200);
    expect(byCo.json.items.length).toBeGreaterThanOrEqual(5);
    expect(byCo.json.items.every((x: any) => x.companyId === A.cid)).toBe(true);
    expect(byCo.json.items.every((x: any) => x.ipHash === undefined)).toBe(true);
    const bugs = await call('GET', `/admin/feedback?company=${A.cid}&type=bug`, '', undefined, ADMIN);
    expect(bugs.json.items.length).toBeGreaterThan(0);
    expect(bugs.json.items.every((x: any) => x.type === 'bug')).toBe(true);
    const screen = await call('GET', `/admin/feedback?company=${A.cid}&screen=${encodeURIComponent('Needs work')}`, '', undefined, ADMIN);
    expect(screen.json.items.map((x: any) => x.message)).toEqual(['Let me filter Needs work by driver']);
    const plan = screen.json.items[0].planKey;
    expect((await call('GET', `/admin/feedback?company=${A.cid}&plan=${plan}`, '', undefined, ADMIN)).json.items.length).toBe(byCo.json.items.length);
    expect((await call('GET', `/admin/feedback?company=${A.cid}&plan=no-such-plan`, '', undefined, ADMIN)).json.items.length).toBe(0);
    expect((await call('GET', `/admin/feedback?company=${A.cid}&status=new`, '', undefined, ADMIN)).json.items.length).toBe(byCo.json.items.length);
  });

  test('status and notes; the owner sees status and reply (never notes), only for their own company', async () => {
    const [f] = await db`select id from feedback where "companyId" = ${A.cid} and message = 'Let me filter Needs work by driver'`;
    expect((await call('PATCH', `/admin/feedback/${f.id}`, '', { status: 'shipped' }, ADMIN)).status).toBe(422);
    const t = await call('PATCH', `/admin/feedback/${f.id}`, '', { status: 'triaged', notes: 'Dup of #44, talk to Sam' }, ADMIN);
    expect([t.status, t.json.status, t.json.notes]).toEqual([200, 'triaged', 'Dup of #44, talk to Sam']);
    const p = await call('PATCH', `/admin/feedback/${f.id}`, '', { status: 'planned', reply: 'Coming in January.' }, ADMIN);
    expect(p.json.status).toBe('planned');
    expect(p.json.notes).toBe('Dup of #44, talk to Sam');

    const own = await call('GET', '/feedback', A.token);
    expect(own.status).toBe(200);
    const item = own.json.items.find((x: any) => x.id === f.id);
    expect([item.status, item.statusLabel, item.reply]).toEqual(['planned', 'Planned', 'Coming in January.']);
    expect(JSON.stringify(own.json)).not.toContain('talk to Sam');
    // Office sees the whole company (the driver's too), nothing from company B.
    expect(own.json.items.some((x: any) => x.role === 'driver')).toBe(true);
    const other = await call('GET', '/feedback', B.token);
    expect(other.json.items.length).toBeGreaterThan(0);
    expect(other.json.items.some((x: any) => x.id === f.id)).toBe(false);
    const aIds = new Set(own.json.items.map((x: any) => x.id));
    expect(other.json.items.some((x: any) => aIds.has(x.id))).toBe(false);
  });

  test('CSV export with filters', async () => {
    const r = await fetch(`${API}/admin/feedback/export.csv?company=${A.cid}&type=change`, { headers: ADMIN });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/csv');
    const text = await r.text();
    const lines = text.trim().split('\n');
    expect(lines[0]).toStartWith('id,createdAt,status,type,impact,screen');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('Let me filter Needs work by driver');
    expect(lines[1]).toContain('Billing › Needs work');
  });
});

describe('email (fake Resend)', () => {
  test('each new item goes to FEEDBACK_EMAIL with screen, type, impact, message and links; the submitter hears about planned/done if they opted in', async () => {
    const health = await call('GET', '/health');
    if (!health.json.feedback?.email) { console.warn('FEEDBACK_EMAIL or Resend not set on this server: email checks skipped'); return; }
    const before = sent.length;
    const r = await call('POST', '/feedback', A.token, { type: 'idea', message: 'Email me a weekly billing summary', impact: 'nice', contactOk: true, screenshot: `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`, context: { route: '/billing', screen: 'Billing › Ready', tab: 'Ready' } });
    expect(r.status).toBe(201);
    const team = sent.slice(before).find((m) => m.to.includes('feedback@haulbook.test') && m.html.includes('Email me a weekly billing summary'));
    expect(team).toBeTruthy();
    expect(team.subject).toContain('Idea');
    expect(team.subject).toContain('Billing › Ready');
    expect(team.html).toContain('Nice to have');
    expect(team.html).toContain('/v1/files/');
    expect(team.html).toContain(`/v1/admin/feedback/${r.json.id}`);
    expect((await db`select "emailedAt" from feedback where id = ${r.json.id}`)[0].emailedAt).toBeTruthy();

    const n = sent.length;
    const d = await call('PATCH', `/admin/feedback/${r.json.id}`, '', { status: 'done', reply: 'It is in Settings › Email.' }, ADMIN);
    expect(d.json.emailed).toBe(true);
    const back = sent.slice(n).find((m) => m.subject === 'Your HaulBook feedback is done');
    expect(back.to[0]).toMatch(/^fb-.*@example\.com$/);
    expect(back.html).toContain('It is in Settings › Email.');
    // Didn't opt in: no email to them.
    const quiet = await call('POST', '/feedback', A.token, { type: 'idea', message: 'No email please', contactOk: false });
    const m = sent.length;
    expect((await call('PATCH', `/admin/feedback/${quiet.json.id}`, '', { status: 'done' }, ADMIN)).json.emailed).toBe(false);
    expect(sent.slice(m).some((x) => x.subject?.startsWith('Your HaulBook feedback'))).toBe(false);
  });
});
