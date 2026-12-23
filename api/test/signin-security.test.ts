// Sign-in security (audit S2, S3, S12, S13): a driver's wrong-PIN lock belongs to that driver record and nothing
// else clears it; PINs are 6 to 8 digits; a new PIN or password ends old sessions; "Sign out everywhere";
// and public sign-in routes are limited per network address.
// Needs the API started by scripts/test-env.sh api (CLIENT_IP_HEADER=x-real-ip, RESEND_API_BASE at FAKE_RESEND_PORT).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3290') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const PORT = Number(Bun.env.FAKE_RESEND_PORT ?? 4191);
const rnd = () => Math.random().toString(36).slice(2, 8);
const phone = () => `5${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(API + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : body === 'not json' ? 'not json' : JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}
async function company() {
  const email = `signin-${rnd()}${rnd()}@example.com`;
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Sign-in ${rnd()} (safe to delete)`, name: 'Owner', email, password: 'password123' });
  expect(r.status).toBe(200);
  // The company id is in the session token.
  const companyId = JSON.parse(Buffer.from((r.json.token as string).split('.')[1], 'base64url').toString()).cid as string;
  return { token: r.json.token as string, email, companyId };
}
async function driver(office: string, ph: string, pin: string) {
  const r = await call('POST', '/drivers', office, { name: `Driver ${rnd()}`, phone: ph, pin });
  expect(r.status).toBe(201);
  return r.json.id as string;
}
const signIn = (ph: string, pin: string, companyId?: string) => call('POST', '/auth/driver/login', '', { phone: ph, pin, companyId });

// ---- fake Resend: keeps what the API sends, so a test can follow the link in an email.
const sent: any[] = [];
let fake: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  fake = Bun.serve({
    port: PORT,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === '/emails' && req.method === 'POST') { sent.push(await req.json()); return Response.json({ id: `re_s_${sent.length}_${rnd()}` }); }
      if (u.pathname === '/domains') return Response.json({ data: [] });
      return new Response('?', { status: 404 });
    },
  });
});
afterAll(() => fake.stop(true));
const linkTo = (to: string, path: string) => {
  const m = [...sent].reverse().find((x) => x.to.includes(to) && String(x.html).includes(path));
  return m ? (String(m.html).match(/href="([^"]+)"/)?.[1] ?? '').replace(/&amp;/g, '&') : '';
};

describe('driver PIN lock', () => {
  test('the lock is on the driver record: another company with the same phone cannot clear it', async () => {
    const a = await company(), b = await company();
    const ph = phone();
    await driver(a.token, ph, '111111');
    await driver(b.token, ph, '222222');

    for (let i = 0; i < 5; i++) expect((await signIn(ph, '000000', a.companyId)).status).toBe(401);
    expect((await signIn(ph, '000000', a.companyId)).status).toBe(429);

    // The other company's driver signs in fine, with and without naming the company...
    expect((await signIn(ph, '222222', b.companyId)).status).toBe(200);
    expect((await signIn(ph, '222222')).status).toBe(200);
    // ...and the first record is still locked, for a wrong PIN and for the right one.
    expect((await signIn(ph, '000001', a.companyId)).status).toBe(429);
    // Without naming the company, a PIN that fits no record says the same: one of this phone's logins is locked.
    // (The right PIN for the locked record lands here too, so "wrong PIN" would be the wrong thing to tell its driver.)
    const unnamed = await signIn(ph, '111111');
    expect(unnamed.status).toBe(429);
    expect(unnamed.json.error).toContain('Too many wrong PINs');
    const right = await signIn(ph, '111111', a.companyId);
    expect(right.status).toBe(429);
    expect(right.json.error).toContain('Too many wrong PINs');
  });

  test('a PIN that fits another record still counts as a wrong try on this one', async () => {
    const a = await company(), b = await company();
    const ph = phone();
    await driver(a.token, ph, '111111');
    await driver(b.token, ph, '222222');
    // Signing in as the second record without naming the company tries the PIN on both records.
    for (let i = 0; i < 5; i++) expect((await signIn(ph, '222222')).status).toBe(200);
    expect((await signIn(ph, '111111', a.companyId)).status).toBe(429);
    // The second record was never locked.
    expect((await signIn(ph, '222222', b.companyId)).status).toBe(200);
  });

  test('the same PIN at two carriers still asks which one', async () => {
    const a = await company(), b = await company();
    const ph = phone();
    await driver(a.token, ph, '654321');
    await driver(b.token, ph, '654321');
    const r = await signIn(ph, '654321');
    expect(r.status).toBe(409);
    expect(r.json.choices.map((x: any) => x.companyId).sort()).toEqual([a.companyId, b.companyId].sort());
    expect((await signIn(ph, '654321', a.companyId)).status).toBe(200);
  });

  test('an unknown phone number locks the same way, so the answer does not show which numbers exist', async () => {
    const ph = phone();
    for (let i = 0; i < 5; i++) expect((await signIn(ph, '000000')).status).toBe(401);
    expect((await signIn(ph, '000000')).status).toBe(429);
  });

  test('the office gives a new PIN: the lock is cleared and the old PIN stops working', async () => {
    const a = await company();
    const ph = phone();
    const id = await driver(a.token, ph, '111111');
    for (let i = 0; i < 5; i++) await signIn(ph, '000000');
    expect((await signIn(ph, '111111')).status).toBe(429);
    expect((await call('PATCH', `/drivers/${id}`, a.token, { pin: '333333' })).status).toBe(200);
    expect((await signIn(ph, '111111')).status).toBe(401);
    expect((await signIn(ph, '333333')).status).toBe(200);
  });
});

describe('PIN length', () => {
  test('new and changed PINs need 6 to 8 digits', async () => {
    const a = await company();
    for (const pin of ['1234', '12345', '123456789', '12a456', '']) {
      const r = await call('POST', '/drivers', a.token, { name: 'Short', phone: phone(), pin });
      expect(r.status).toBe(422);
      expect(r.json.error).toContain('6');
    }
    const id = await driver(a.token, phone(), '123456');
    expect((await call('PATCH', `/drivers/${id}`, a.token, { pin: '1234' })).status).toBe(422);
    expect((await call('PATCH', `/drivers/${id}`, a.token, { pin: '87654321' })).status).toBe(200);
  });

  test.skipIf(!Bun.env.DATABASE_URL)('a driver with an older, shorter PIN is told to choose a new one, and can', async () => {
    const { SQL } = await import('bun');
    const db = new SQL(Bun.env.DATABASE_URL!);
    const a = await company();
    const ph = phone();
    const id = await driver(a.token, ph, '123456');
    // A PIN set before the 6-digit rule.
    await db`update users set "passwordHash" = ${await Bun.password.hash('4321', { algorithm: 'argon2id' })} where id = ${id}`;
    await db.close();

    const old = await signIn(ph, '4321');
    expect(old.status).toBe(200);
    expect(old.json.pinTooShort).toBe(true);

    expect((await call('POST', '/auth/driver/pin', old.json.token, { current: '0000', pin: '246810' })).status).toBe(403);
    expect((await call('POST', '/auth/driver/pin', old.json.token, { current: '4321', pin: '2468' })).status).toBe(422);
    const changed = await call('POST', '/auth/driver/pin', old.json.token, { current: '4321', pin: '246810' });
    expect(changed.status).toBe(200);
    // The new token works, the one from before the change does not.
    expect((await call('GET', '/snapshot', changed.json.token)).status).toBe(200);
    expect((await call('GET', '/snapshot', old.json.token)).status).toBe(401);
    const fresh = await signIn(ph, '246810');
    expect(fresh.status).toBe(200);
    expect(fresh.json.pinTooShort).toBeUndefined();
  });
});

describe('sessions', () => {
  test('a new PIN from the office signs the driver out everywhere', async () => {
    const a = await company();
    const ph = phone();
    const id = await driver(a.token, ph, '111111');
    const t = (await signIn(ph, '111111')).json.token;
    expect((await call('GET', '/snapshot', t)).status).toBe(200);
    // A name change alone leaves the session alone.
    expect((await call('PATCH', `/drivers/${id}`, a.token, { name: 'Renamed' })).status).toBe(200);
    expect((await call('GET', '/snapshot', t)).status).toBe(200);
    expect((await call('PATCH', `/drivers/${id}`, a.token, { pin: '333333' })).status).toBe(200);
    expect((await call('GET', '/snapshot', t)).status).toBe(401);
    expect((await call('GET', '/snapshot', a.token)).status).toBe(200);
  });

  test('a password reset signs the office user out everywhere, and the link works once', async () => {
    const a = await company();
    const second = (await call('POST', '/auth/office/login', '', { email: a.email, password: 'password123' })).json.token;
    expect((await call('POST', '/auth/password/forgot', '', { email: a.email })).status).toBe(200);
    const link = linkTo(a.email, '/auth/password/reset');
    expect(link).toContain('token=');
    const token = new URL(link).searchParams.get('token');
    expect((await call('POST', '/auth/password/reset', '', { token, password: 'a-new-password' })).status).toBe(200);
    expect((await call('GET', '/snapshot', a.token)).status).toBe(401);
    expect((await call('GET', '/snapshot', second)).status).toBe(401);
    expect((await call('POST', '/auth/office/login', '', { email: a.email, password: 'password123' })).status).toBe(401);
    expect((await call('POST', '/auth/office/login', '', { email: a.email, password: 'a-new-password' })).status).toBe(200);
    expect((await call('POST', '/auth/password/reset', '', { token, password: 'another-password' })).status).toBe(400);
  });

  test('"Sign out everywhere" ends every session of that user and nobody else', async () => {
    const a = await company();
    const other = (await call('POST', '/auth/office/login', '', { email: a.email, password: 'password123' })).json.token;
    const ph = phone();
    await driver(a.token, ph, '111111');
    const d = (await signIn(ph, '111111')).json.token;

    expect((await call('POST', '/auth/sign-out-everywhere', a.token)).status).toBe(200);
    expect((await call('GET', '/snapshot', a.token)).status).toBe(401);
    expect((await call('GET', '/snapshot', other)).status).toBe(401);
    expect((await call('GET', '/snapshot', d)).status).toBe(200);
    // Signing in again works and gives a session that lasts.
    const again = (await call('POST', '/auth/office/login', '', { email: a.email, password: 'password123' })).json.token;
    expect((await call('GET', '/snapshot', again)).status).toBe(200);

    expect((await call('POST', '/auth/sign-out-everywhere', d)).status).toBe(200);
    expect((await call('GET', '/snapshot', d)).status).toBe(401);
    expect((await call('GET', '/snapshot', again)).status).toBe(200);
    expect((await call('POST', '/auth/sign-out-everywhere', '')).status).toBe(401);
  });
});

describe('the demo company', () => {
  // The test server runs with the demo off. A session for the demo company, however it was made, is refused.
  test.skipIf(!Bun.env.JWT_SECRET)('demo sessions end when the demo is switched off', async () => {
    const { sign } = await import('hono/jwt');
    if ((await call('GET', '/health')).json.demo) return;
    const token = await sign({ sub: 'u_demo_office', cid: 'co_demo', role: 'office', exp: Math.floor(Date.now() / 1000) + 600 }, Bun.env.JWT_SECRET!, 'HS256');
    const r = await call('GET', '/snapshot', token);
    expect(r.status).toBe(401);
    expect(r.json.error).toContain('demo');
  });
});

describe('a login that is turned off', () => {
  test('turning a driver or an office login off ends its sessions, and turning it back on does not bring them back', async () => {
    const a = await company();
    const ph = phone();
    const id = await driver(a.token, ph, '111111');
    const d = (await signIn(ph, '111111')).json.token;
    expect((await call('PATCH', `/drivers/${id}`, a.token, { active: false })).status).toBe(200);
    expect((await call('GET', '/snapshot', d)).status).toBe(401);
    expect((await call('PATCH', `/drivers/${id}`, a.token, { active: true })).status).toBe(200);
    expect((await call('GET', '/snapshot', d)).status).toBe(401);
    expect((await signIn(ph, '111111')).status).toBe(200);

    const email = `second-${rnd()}${rnd()}@example.com`;
    const added = await call('POST', '/users', a.token, { name: 'Second', email });
    expect(added.status).toBe(201);
    const token = new URL(linkTo(email, '/auth/password/reset')).searchParams.get('token');
    expect((await call('POST', '/auth/password/reset', '', { token, password: 'second-password' })).status).toBe(200);
    const second = (await call('POST', '/auth/office/login', '', { email, password: 'second-password' })).json.token;
    expect((await call('GET', '/snapshot', second)).status).toBe(200);
    expect((await call('PATCH', `/users/${added.json.id}`, a.token, { active: false })).status).toBe(200);
    expect((await call('GET', '/snapshot', second)).status).toBe(401);
    expect((await call('PATCH', `/users/${added.json.id}`, a.token, { active: true, confirmExtraSeat: true })).status).toBe(200);
    expect((await call('GET', '/snapshot', second)).status).toBe(401);
    expect((await call('POST', '/auth/office/login', '', { email, password: 'second-password' })).status).toBe(200);
  });
});

describe('emails to one person are limited, whoever asks', () => {
  const from = (n: number) => ({ 'x-real-ip': `192.0.2.${n}` });
  const count = (to: string, path: string) => sent.filter((x) => x.to.includes(to) && String(x.html).includes(path)).length;

  test('at most three password reset emails an hour for one login, from any number of addresses', async () => {
    const a = await company();
    const before = count(a.email, '/auth/password/reset');
    for (let i = 1; i <= 6; i++) expect((await call('POST', '/auth/password/forgot', '', { email: a.email }, from(i))).status).toBe(200);
    expect(count(a.email, '/auth/password/reset') - before).toBe(3);
  });

  test('at most three invitations an hour to one person', async () => {
    const a = await company();
    const email = `often-${rnd()}${rnd()}@example.com`;
    const added = await call('POST', '/users', a.token, { name: 'Often Invited', email });
    expect(added.status).toBe(201);
    expect((await call('POST', `/users/${added.json.id}/invite`, a.token)).status).toBe(200);
    expect((await call('POST', `/users/${added.json.id}/invite`, a.token)).status).toBe(200);
    const fourth = await call('POST', `/users/${added.json.id}/invite`, a.token);
    expect(fourth.status).toBe(429);
    expect(fourth.json.error).toContain('already');
    expect(count(email, '/auth/password/reset')).toBe(3);
  });
});

describe('office password lock', () => {
  test('five wrong passwords lock that login, and the right password waits too', async () => {
    const a = await company();
    for (let i = 0; i < 5; i++) expect((await call('POST', '/auth/office/login', '', { email: a.email, password: 'wrong-one' })).status).toBe(401);
    expect((await call('POST', '/auth/office/login', '', { email: a.email, password: 'wrong-one' })).status).toBe(429);
    expect((await call('POST', '/auth/office/login', '', { email: a.email, password: 'password123' })).status).toBe(429);
    // Someone who is already signed in keeps working.
    expect((await call('GET', '/snapshot', a.token)).status).toBe(200);
    // An email with no account answers the same way.
    const nobody = `nobody-${rnd()}@example.com`;
    for (let i = 0; i < 5; i++) expect((await call('POST', '/auth/office/login', '', { email: nobody, password: 'x' })).status).toBe(401);
    expect((await call('POST', '/auth/office/login', '', { email: nobody, password: 'x' })).status).toBe(429);
  });
});

describe('limits per network address', () => {
  const from = (ip: string) => ({ 'x-real-ip': ip });
  const ip = () => `203.0.113.${1 + Math.floor(Math.random() * 250)}`;

  test('sign-in tries are limited per address, whatever account they name', async () => {
    const mine = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
    let limited = 0;
    for (let i = 0; i < 40; i++) {
      const r = await call('POST', '/auth/driver/login', '', { phone: phone(), pin: '000000' }, from(mine));
      if (r.status === 429) { limited++; expect(r.json.error).toContain('Too many'); } else expect(r.status).toBe(401);
    }
    expect(limited).toBe(10);
    // The office route shares the same allowance; another address is not affected.
    expect((await call('POST', '/auth/office/login', '', { email: 'x@example.com', password: 'x' }, from(mine))).status).toBe(429);
    expect((await call('POST', '/auth/office/login', '', { email: `n-${rnd()}@example.com`, password: 'x' }, from(ip()))).status).toBe(401);
  });

  test('password reset emails and new companies are limited per address', async () => {
    const mine = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await call('POST', '/auth/password/forgot', '', { email: `r-${rnd()}@example.com` }, from(mine))).status);
    expect(codes.filter((s) => s === 200).length).toBe(5);
    expect(codes.filter((s) => s === 429).length).toBe(2);

    const setups: number[] = [];
    for (let i = 0; i < 12; i++) setups.push((await call('POST', '/auth/setup', '', { setupKey: 'not-the-key', companyName: 'x', name: 'x', email: `s-${rnd()}@example.com`, password: 'password123' }, from(mine))).status);
    expect(setups.filter((s) => s === 403).length).toBe(10);
    expect(setups.filter((s) => s === 429).length).toBe(2);
  });

  test('an address named in the header is limited even when it claims to be this machine', async () => {
    // Only a connection that really comes from this machine is exempt, never one that says so in a header.
    let limited = 0;
    const local = `127.${1 + Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
    for (let i = 0; i < 34; i++) if ((await call('POST', '/auth/driver/login', '', { phone: phone(), pin: '000000' }, { 'x-real-ip': local })).status === 429) limited++;
    expect(limited).toBe(4);
    // A request with no such header, from this machine, is still not limited (the rest of this suite relies on it).
    expect((await call('POST', '/auth/driver/login', '', { phone: phone(), pin: '000000' })).status).toBe(401);
  });

  test('very long values are cut or refused, so they cannot pile up in memory or in the database', async () => {
    const long = `${rnd()}${rnd()}` + 'x'.repeat(300_000);
    // Sign-in with a huge unknown email or phone still answers and still locks after five tries: counted under a short key.
    for (let i = 0; i < 5; i++) expect((await call('POST', '/auth/office/login', '', { email: `${long}@example.com`, password: 'x' })).status).toBe(401);
    expect((await call('POST', '/auth/office/login', '', { email: `${long}@example.com`, password: 'x' })).status).toBe(429);
    expect([401, 429]).toContain((await call('POST', '/auth/driver/login', '', { phone: '5'.repeat(300_000), pin: '000000' })).status);
    // Wrong kinds of value and unreadable bodies get an answer, not a server error.
    for (const body of [{ email: 5, password: ['x'] }, { email: { a: 1 } }, 'not json', []])
      expect([401, 429]).toContain((await call('POST', '/auth/office/login', '', body)).status);
    for (const body of [{ phone: 5551234567, pin: 123456 }, { phone: ['5'], pin: { a: 1 }, companyId: 7 }, 'not json'])
      expect([401, 429]).toContain((await call('POST', '/auth/driver/login', '', body)).status);
    expect((await call('POST', '/auth/password/forgot', '', { email: { a: 1 } })).status).toBe(200);
    expect((await call('POST', '/auth/password/forgot', '', 'not json')).status).toBe(200);
    for (const body of ['not json', { token: ['x'], password: { a: 1 } }, { token: 'x', password: 'p'.repeat(5000) }]) expect((await call('POST', '/auth/password/reset', '', body)).status).toBe(422);
    const co = await company();
    for (const body of [{ name: 5, email: 'x@example.com' }, { name: 'X', email: ['x@example.com'] }, 'not json']) expect((await call('POST', '/users', co.token, body)).status).toBe(422);
    const ph = phone();
    await driver(co.token, ph, '111111');
    const d = (await signIn(ph, '111111')).json.token;
    for (const body of [{ current: 111111, pin: 222222 }, { current: '111111', pin: ['222222'] }, 'not json']) expect((await call('POST', '/auth/driver/pin', d, body)).status).toBe(422);
    // Sign-up refuses oversized fields.
    for (const body of [{ companyName: long }, { email: `${long}@example.com` }, { password: long }, { name: long }, { email: 5 }]) {
      const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: 'Long Co', name: 'Owner', email: `long-${rnd()}@example.com`, password: 'password123', ...body });
      expect(r.status).toBe(422);
    }
  });

  test('a JSON body over 1 MB is refused before it is read', async () => {
    const a = await company();
    const big = 'x'.repeat(1024 * 1024 + 10);
    const r = await call('POST', '/auth/office/login', '', { email: a.email, password: big });
    expect(r.status).toBe(413);
    const ok = await call('PATCH', '/settings', a.token, { companyName: 'y'.repeat(100) });
    expect(ok.status).not.toBe(413);
  });
});

describe('office logins are added by invitation', () => {
  test('the person chooses their own password from the link; until then the login waits', async () => {
    const a = await company();
    const email = `invitee-${rnd()}${rnd()}@example.com`;
    const added = await call('POST', '/users', a.token, { name: 'Bea Bookkeeper', email, password: 'ignored-by-the-server' });
    expect(added.status).toBe(201);
    expect(added.json).toMatchObject({ email, active: true, pending: true });
    // No password works yet, not even the one the office typed.
    expect((await call('POST', '/auth/office/login', '', { email, password: 'ignored-by-the-server' })).status).toBe(401);
    expect((await call('GET', '/users', a.token)).json.find((u: any) => u.email === email).pending).toBe(true);

    const m = [...sent].reverse().find((x) => x.to.includes(email));
    expect(m.subject).toContain('on HaulBook');
    expect(m.html).toContain('Owner added you to');
    const link = linkTo(email, '/auth/password/reset');
    const token = new URL(link).searchParams.get('token');

    // The invitation can be sent again while it is waiting.
    const again = await call('POST', `/users/${added.json.id}/invite`, a.token);
    expect(again.status).toBe(200);
    expect(again.json.sentTo).toBe(email);

    expect((await call('POST', '/auth/password/reset', '', { token, password: 'my-own-password' })).status).toBe(200);
    const mine = await call('POST', '/auth/office/login', '', { email, password: 'my-own-password' });
    expect(mine.status).toBe(200);
    expect((await call('GET', '/users', mine.json.token)).json.find((u: any) => u.email === email).pending).toBe(false);
    // Nothing left to invite.
    expect((await call('POST', `/users/${added.json.id}/invite`, a.token)).status).toBe(409);
    // Another company cannot send invitations for this login.
    const b = await company();
    expect((await call('POST', `/users/${added.json.id}/invite`, b.token)).status).toBe(404);
  });

  test('a name and an email address are required; a taken address is refused', async () => {
    const a = await company();
    expect((await call('POST', '/users', a.token, { name: '', email: 'x@example.com' })).status).toBe(422);
    expect((await call('POST', '/users', a.token, { name: 'X', email: 'not-an-email' })).status).toBe(422);
    expect((await call('POST', '/users', a.token, { name: 'X', email: a.email })).status).toBe(409);
  });
});
