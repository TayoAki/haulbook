// Emails are proven before they are bound (audit S4), on a server where companies sign themselves up.
// Run with: scripts/test-env.sh open-api (in one shell), then scripts/test-env.sh open-test.
// A company that signs itself up can look around at once, but HaulBook sends no email and reads no documents for it
// until the link in the confirmation email is used. A company made with the setup key is trusted as it is.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3490') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const PORT = Number(Bun.env.FAKE_RESEND_PORT ?? 4191);
const rnd = () => Math.random().toString(36).slice(2, 8);

async function call(method: string, path: string, token = '', body?: unknown) {
  const res = await fetch(API + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}
const health: any = await fetch(API + '/health').then((r) => r.json()).catch(() => ({}));
const ready = health?.signup === true && health?.email === true;
if (!ready) console.warn('open-signup.test: needs the API from scripts/test-env.sh open-api (OPEN_SIGNUP=true, email on); skipping.');

const sent: any[] = [];
let fake: ReturnType<typeof Bun.serve> | undefined;
beforeAll(() => {
  if (!ready) return;
  fake = Bun.serve({
    port: PORT,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === '/emails' && req.method === 'POST') { sent.push(await req.json()); return Response.json({ id: `re_o_${sent.length}_${rnd()}` }); }
      if (u.pathname === '/domains') return Response.json({ data: [] });
      return new Response('?', { status: 404 });
    },
  });
});
afterAll(() => fake?.stop(true));
const mailTo = (to: string, subject: RegExp) => [...sent].reverse().find((x) => x.to.includes(to) && subject.test(x.subject));
const linkIn = (m: any) => (String(m?.html ?? '').match(/href="([^"]+)"/)?.[1] ?? '').replace(/&amp;/g, '&');
const signUp = (email: string, extra: Record<string, unknown> = {}) => call('POST', '/auth/setup', '', { companyName: `Open ${rnd()} (safe to delete)`, name: 'Olive Owner', email, password: 'password123', ...extra });
const confirmed = async (token: string) => (await call('GET', '/snapshot', token)).json.settings.integrations.emailConfirmed;

describe.skipIf(!ready)('a company that signs itself up', () => {
  test('works at once, but sends no email and reads no documents until its email is confirmed', async () => {
    const email = `open-${rnd()}${rnd()}@example.com`;
    const r = await signUp(email);
    expect(r.status).toBe(200);
    expect(r.json.emailConfirmed).toBe(false);
    const office = r.json.token as string;
    expect(await confirmed(office)).toBe(false);

    // Looking around and entering data works.
    expect((await call('POST', '/brokers', office, { name: 'Acme Brokerage', email: 'ap@acme.example' })).status).toBe(201);
    expect((await call('POST', '/drivers', office, { name: 'Dan Driver', phone: `5${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`, pin: '123456' })).status).toBe(201);

    // Email is locked: inviting a colleague is refused, and nothing is left behind.
    const before = sent.length;
    const invite = await call('POST', '/users', office, { name: 'Cal Clerk', email: `cal-${rnd()}@example.com` });
    expect(invite.status).toBe(403);
    expect(invite.json.confirmEmail).toBe(true);
    expect(invite.json.error).toContain('Confirm your email first');
    expect((await call('GET', '/users', office)).json.length).toBe(1);
    expect(sent.length).toBe(before);

    // The confirmation email went to the address, with a link to the server.
    const m = mailTo(email, /^Confirm your email for HaulBook$/);
    expect(m).toBeTruthy();
    const link = linkIn(m);
    expect(link).toContain('/v1/auth/email/confirm?token=');

    // A wrong token changes nothing.
    expect((await fetch(`${API}/auth/email/confirm?token=nope`)).status).toBe(400);
    expect(await confirmed(office)).toBe(false);

    const page = await fetch(link);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Email confirmed');
    expect(await confirmed(office)).toBe(true);
    // The link works once.
    expect((await fetch(link)).status).toBe(400);
    // Now the invitation goes out.
    expect((await call('POST', '/users', office, { name: 'Cal Clerk', email: `cal-${rnd()}@example.com` })).status).toBe(201);
  });

  test('the confirmation email can be sent again, and says so when there is nothing to confirm', async () => {
    const email = `again-${rnd()}${rnd()}@example.com`;
    const office = (await signUp(email)).json.token as string;
    const before = sent.filter((x) => x.to.includes(email)).length;
    const r = await call('POST', '/auth/email/resend', office);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ confirmed: false, sentTo: email });
    expect(sent.filter((x) => x.to.includes(email)).length).toBe(before + 1);
    // The newest link works.
    expect((await fetch(linkIn(mailTo(email, /^Confirm/)))).status).toBe(200);
    expect((await call('POST', '/auth/email/resend', office)).json.confirmed).toBe(true);
    expect((await call('POST', '/auth/email/resend', '')).status).toBe(401);
  });

  test('a password reset link proves the address too', async () => {
    const email = `reset-${rnd()}${rnd()}@example.com`;
    const office = (await signUp(email)).json.token as string;
    expect(await confirmed(office)).toBe(false);
    await call('POST', '/auth/password/forgot', '', { email });
    const token = new URL(linkIn(mailTo(email, /^Reset your HaulBook password$/))).searchParams.get('token');
    expect((await call('POST', '/auth/password/reset', '', { token, password: 'a-new-password' })).status).toBe(200);
    const again = (await call('POST', '/auth/office/login', '', { email, password: 'a-new-password' })).json.token as string;
    expect(await confirmed(again)).toBe(true);
  });

  test('a company made with the setup key is trusted as it is', async () => {
    const email = `keyed-${rnd()}${rnd()}@example.com`;
    const r = await signUp(email, { setupKey: SETUP_KEY });
    expect(r.json.emailConfirmed).toBe(true);
    expect(await confirmed(r.json.token)).toBe(true);
    expect(mailTo(email, /^Confirm/)).toBeUndefined();
    // A wrong key is not an invitation: the company still has to confirm.
    const other = await signUp(`wrongkey-${rnd()}${rnd()}@example.com`, { setupKey: 'not-the-key' });
    expect(other.status).toBe(200);
    expect(other.json.emailConfirmed).toBe(false);
  });

  test('an invitation nobody accepted does not hold the address', async () => {
    const owner = (await signUp(`inviter-${rnd()}${rnd()}@example.com`, { setupKey: SETUP_KEY })).json.token as string;
    const email = `wanted-${rnd()}${rnd()}@example.com`;
    expect((await call('POST', '/users', owner, { name: 'Wanted', email })).status).toBe(201);
    // The person sets up their own company with that address instead.
    const own = await signUp(email);
    expect(own.status).toBe(200);
    // The unused invitation is gone from the inviter's team, and its link no longer signs anyone in.
    const team = (await call('GET', '/users', owner)).json;
    expect(team.find((u: any) => u.email === email)).toBeUndefined();
    // An address with a real account is still taken.
    const dup = await signUp(email);
    expect(dup.status).toBe(409);
    expect(dup.json.error).toContain('Forgot password');
  });
});
