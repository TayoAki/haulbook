// Daily caps (audit S5, S6): AI document reads and outgoing email are counted per company and day, and refused over
// the cap. Runs the usage and mail modules in this process against the test database and a fake Resend.
// (The AI cap at the HTTP interface is in tickets-api.test.ts, which runs a server with a fake AI provider.)
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3290') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const rnd = () => Math.random().toString(36).slice(2, 8);
const hasDb = !!Bun.env.DATABASE_URL;

async function company() {
  const res = await fetch(`${API}/auth/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ setupKey: SETUP_KEY, companyName: `Usage ${rnd()} (safe to delete)`, name: 'Owner', email: `usage-${rnd()}${rnd()}@example.com`, password: 'password123' }) });
  expect(res.status).toBe(200);
  const { token } = (await res.json()) as { token: string };
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).cid as string;
}

describe.skipIf(!hasDb)('daily caps', () => {
  let usage: typeof import('../src/usage');
  let mail: typeof import('../src/mail');
  let sql: typeof import('../src/db').sql;
  let env: typeof import('../src/env').env;
  let fake: ReturnType<typeof Bun.serve>;
  const sent: any[] = [];
  let failNext = 0;
  const saved: Record<string, unknown> = {};
  const used = async (cid: string, kind: string) => Number((await sql`select n from usage_daily where "companyId" = ${cid} and day = current_date and kind = ${kind}`)[0]?.n ?? 0);

  beforeAll(async () => {
    fake = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== '/emails') return new Response('?', { status: 404 });
        if (failNext > 0) { failNext--; return new Response('{"message":"down"}', { status: 500 }); }
        sent.push(await req.json());
        return Response.json({ id: `re_u_${sent.length}_${rnd()}` });
      },
    });
    ({ env } = await import('../src/env'));
    // This process sends through the fake, whatever the test runner's own environment says.
    for (const k of ['resendKey', 'emailFrom', 'resendApiBase'] as const) saved[k] = env[k];
    Object.assign(env, { resendKey: 're_test_x', emailFrom: 'HaulBook <billing@mail.haulbook.test>', resendApiBase: `http://127.0.0.1:${fake.port}` });
    usage = await import('../src/usage');
    mail = await import('../src/mail');
    ({ sql } = await import('../src/db'));
  });
  afterAll(() => { Object.assign(env, saved); fake.stop(true); });

  test('the caps: demo, trial, paying; a new company and an established one', async () => {
    expect(await usage.capFor('co_demo', 'ai')).toBe(10);
    expect(await usage.capFor('co_demo', 'email')).toBe(0);
    expect(await usage.capFor('co_nobody', 'ai')).toBe(0);
    const cid = await company();
    expect(await usage.capFor(cid, 'ai')).toBe(50);
    expect(await usage.capFor(cid, 'email')).toBe(100);
    await sql`update companies set "createdAt" = now() - interval '31 days' where id = ${cid}`;
    expect(await usage.capFor(cid, 'email')).toBe(500);
    await sql`update company_plans set status = 'active' where "companyId" = ${cid}`;
    expect(await usage.capFor(cid, 'ai')).toBe(300);
  });

  test('spend counts up to the cap, then refuses and takes nothing', async () => {
    const cid = await company();
    for (let i = 0; i < 50; i++) await usage.spend(cid, 'ai');
    expect(await used(cid, 'ai')).toBe(50);
    await expect(usage.spend(cid, 'ai')).rejects.toThrow("Today's limit of 50 document reads is used up");
    expect(await usage.trySpend(cid, 'ai')).toBe(false);
    expect(await used(cid, 'ai')).toBe(50);
    await usage.refund(cid, 'ai');
    expect(await usage.trySpend(cid, 'ai')).toBe(true);
    expect((await usage.today(cid)).ai).toEqual({ used: 50, limit: 50 });
    // Email is counted apart from AI.
    expect(await used(cid, 'email')).toBe(0);
  });

  test('requests sent at the same moment cannot all slip under the cap', async () => {
    const cid = await company();
    await sql`insert into usage_daily ("companyId", day, kind, n) values (${cid}, current_date, 'ai', 45)`;
    const results = await Promise.all(Array.from({ length: 20 }, () => usage.trySpend(cid, 'ai')));
    expect(results.filter(Boolean).length).toBe(5);
    expect(await used(cid, 'ai')).toBe(50);
  });

  test('a company email counts one per recipient, stops at the cap, and a failed send is given back', async () => {
    const cid = await company();
    const msg = (to: string[]) => ({ kind: 'notice' as const, companyId: cid, to, subject: 'Hello', html: '<p>Hello</p>' });
    await mail.send(msg(['a@broker.example', 'b@broker.example']));
    expect(await used(cid, 'email')).toBe(2);
    await sql`update usage_daily set n = 99 where "companyId" = ${cid} and kind = 'email'`;
    // Two recipients do not fit in the one that is left: refused, nothing sent, nothing counted.
    const before = sent.length;
    await expect(mail.send(msg(['a@broker.example', 'b@broker.example']))).rejects.toThrow("Today's limit of 100 emails is used up");
    expect(sent.length).toBe(before);
    expect(await used(cid, 'email')).toBe(99);
    await mail.send(msg(['a@broker.example']));
    expect(await used(cid, 'email')).toBe(100);
    await expect(mail.send(msg(['a@broker.example']))).rejects.toThrow('limit of 100 emails');
    // The provider is down: the allowance comes back.
    await sql`update usage_daily set n = 10 where "companyId" = ${cid} and kind = 'email'`;
    failNext = 1;
    await expect(mail.send(msg(['a@broker.example']))).rejects.toThrow('Email failed');
    expect(await used(cid, 'email')).toBe(10);
  });

  test("HaulBook's own mail (password reset, feedback) has no company and no cap", async () => {
    const before = sent.length;
    await mail.send({ kind: 'reset', to: ['someone@example.com'], subject: 'Reset your HaulBook password', html: '<p>x</p>' });
    expect(sent.length).toBe(before + 1);
  });
});
