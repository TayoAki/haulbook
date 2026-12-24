// Broker vetting and credit (plan 15), through the HTTP API against a fake FMCSA QCMobile.
// Start the API with FMCSA_WEBKEY=wk_test_x FMCSA_API_BASE=http://127.0.0.1:4125 (FAKE_FMCSA_PORT) to run the FMCSA
// tests; without FMCSA_WEBKEY only the "off" tests run (no pill, no calls) and the credit tests.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import fixtures from './fixtures/fmcsa.json';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const CRON = Bun.env.CRON_SECRET ?? 'cron-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();
const mcNo = () => String(800000 + Math.floor(Math.random() * 199999)) + String(Math.floor(Math.random() * 10));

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

async function company(name: string) {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `${name} ${rnd()} (safe to delete)`, name: 'Dana Office', email: `brokers-${rnd()}@example.com`, password: 'password123', factorName: 'RTS Pro' });
  expect(r.status).toBe(200);
  return r.json.token as string;
}

// ---- fake FMCSA QCMobile: answers per docket number
type Answer = keyof typeof fixtures | '429' | '500';
const fake = { answers: new Map<string, Answer>(), calls: new Map<string, number[]>(), keys: new Set<string>() };
const server = Bun.serve({
  port: Number(Bun.env.FAKE_FMCSA_PORT ?? 4125),
  fetch(req) {
    const u = new URL(req.url);
    fake.keys.add(u.searchParams.get('webKey') ?? '');
    const m = u.pathname.match(/\/carriers\/docket-number\/(\d+)\/?$/);
    if (!m) return new Response('?', { status: 404 });
    const mc = m[1];
    fake.calls.set(mc, [...(fake.calls.get(mc) ?? []), Date.now()]);
    const a = fake.answers.get(mc);
    if (!a) return Response.json({ content: [] });
    if (a === '429') return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
    if (a === '500') return new Response('down', { status: 500 });
    const body = structuredClone(fixtures[a]) as any;
    const carrier = body.content?.[0]?.carrier;
    if (carrier) carrier.legalName = `${carrier.legalName} ${mc}`;
    return Response.json(body);
  },
});
const callsFor = (mc: string) => fake.calls.get(mc)?.length ?? 0;
afterAll(async () => { server.stop(); await db.close(); });

let fmcsaOn = false;
beforeAll(async () => {
  fmcsaOn = (await call('GET', '/health')).json.fmcsa === true;
  if (!fmcsaOn) console.log('FMCSA_WEBKEY not set on the API: running only the "off" and credit tests.');
});

describe('FMCSA off (no FMCSA_WEBKEY)', () => {
  test('no pill and no calls', async () => {
    if (fmcsaOn) return;
    const office = await company('NoKey');
    const mc = mcNo();
    fake.answers.set(mc, 'authorised');
    const b = await call('POST', '/brokers', office, { name: 'Plain Broker', mc: `MC ${mc}` });
    expect(b.status).toBe(201);
    expect(b.json.fmcsaStatus).toBeUndefined();
    expect((await call('POST', `/brokers/${b.json.id}/fmcsa-check`, office)).status).toBe(501);
    expect((await call('POST', '/cron/brokers', '', undefined, { 'x-cron-secret': CRON })).status).toBe(200);
    expect(callsFor(mc)).toBe(0);
    const snap = (await call('GET', '/snapshot', office)).json;
    expect(snap.settings.integrations.fmcsa).toBe(false);
    expect(snap.brokers[0].fmcsaStatus).toBeUndefined();
    expect(snap.brokerProblems).toEqual([]);
  });
});

describe('FMCSA check on a known MC', () => {
  let a = '', b = '';
  beforeAll(async () => { if (fmcsaOn) [a, b] = [await company('Vetting A'), await company('Vetting B')]; });

  test('health says FMCSA is set up; the webKey is sent', async () => {
    if (!fmcsaOn) return;
    const mc = mcNo();
    fake.answers.set(mc, 'authorised');
    await call('POST', '/brokers', a, { mc });
    expect(fake.keys.has('wk_test_x')).toBe(true);
  });

  test('adding a broker by MC alone fills its legal name and DOT; two fleets cost one FMCSA call', async () => {
    if (!fmcsaOn) return;
    const mc = mcNo();
    fake.answers.set(mc, 'authorised');
    const r = await call('POST', '/brokers', a, { mc: `MC ${mc}`, email: 'ap@summit.example' });
    expect(r.status).toBe(201);
    expect(r.json.name).toBe(`SUMMIT FREIGHT BROKERAGE LLC ${mc}`);
    expect(r.json.legalName).toBe(`SUMMIT FREIGHT BROKERAGE LLC ${mc}`);
    expect(r.json.dot).toBe('3012345');
    expect(r.json.fmcsaStatus).toBe('authorised');
    expect(r.json.fmcsa.label).toBe('Authorised');
    const r2 = await call('POST', '/brokers', b, { name: 'Summit', mc: `${mc}` });
    expect(r2.json.fmcsaStatus).toBe('authorised');
    expect(callsFor(mc)).toBe(1);
    const snap = (await call('GET', '/snapshot', a)).json;
    expect(snap.brokers.find((x: any) => x.id === r.json.id).fmcsaStatus).toBe('authorised');
  });

  test('fake answers map to not authorised, out of service, not found, and authority not confirmed', async () => {
    if (!fmcsaOn) return;
    const cases: [Answer, string, string][] = [
      ['not_allowed', 'not_authorised', 'Not authorised'],
      ['broker_authority_inactive', 'not_authorised', 'Not authorised'],
      ['out_of_service', 'out_of_service', 'Out of service'],
      ['documented_names', 'authorised', 'Allowed to operate (authority not confirmed)'],
    ];
    for (const [answer, status, label] of cases) {
      const mc = mcNo();
      fake.answers.set(mc, answer);
      const r = await call('POST', '/brokers', a, { name: `Broker ${answer}`, mc: `MC ${mc}` });
      expect([answer, r.json.fmcsaStatus, r.json.fmcsa.label]).toEqual([answer, status, label]);
    }
    const r = await call('POST', '/brokers', a, { name: 'Ghost Freight', mc: `MC ${mcNo()}` });
    expect(r.json.fmcsaStatus).toBe('not_found');
    expect(r.json.name).toBe('Ghost Freight');
  });

  test('a 429 or 500 says "Couldn\'t check FMCSA", never "Not authorised", and keeps the last good result', async () => {
    if (!fmcsaOn) return;
    const busy = mcNo();
    fake.answers.set(busy, '429');
    const r = await call('POST', '/brokers', a, { name: 'Busy Broker', mc: `MC ${busy}` });
    expect(r.json.fmcsa.status).toBe('error');
    expect(r.json.fmcsa.label).toBe("Couldn't check FMCSA");
    expect(r.json.fmcsaStatus).toBeUndefined();
    expect(callsFor(busy)).toBe(3); // backoff: two retries, then give up

    const mc = mcNo();
    fake.answers.set(mc, 'authorised');
    const good = await call('POST', '/brokers', a, { name: 'Steady Broker', mc: `MC ${mc}` });
    fake.answers.set(mc, '500');
    const now = await call('POST', `/brokers/${good.json.id}/fmcsa-check`, a);
    expect(now.status).toBe(200);
    expect(now.json.check.status).toBe('error');
    expect(now.json.check.lastGood.status).toBe('authorised');
    expect(now.json.check.lastGood.checkedAt).toBe(good.json.fmcsaCheckedAt);
    expect(now.json.broker.fmcsaStatus).toBe('authorised');
    expect(now.json.broker.fmcsaCheckedAt).toBe(good.json.fmcsaCheckedAt);
    // An error is not cached: the next check asks FMCSA again.
    fake.answers.set(mc, 'authorised');
    expect((await call('POST', `/brokers/${good.json.id}/fmcsa-check`, a)).json.check.status).toBe('authorised');
  }, 20_000);

  test('calls to FMCSA are spaced out (at most 2 a second)', async () => {
    if (!fmcsaOn) return;
    const mcs = [mcNo(), mcNo(), mcNo()];
    mcs.forEach((m) => fake.answers.set(m, 'authorised'));
    await Promise.all(mcs.map((m) => call('POST', '/brokers', b, { name: `Fast ${m}`, mc: m })));
    const times = mcs.map((m) => fake.calls.get(m)![0]).sort((x, y) => x - y);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(450);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(450);
  }, 20_000);

  test('another company never sees the history or the broker', async () => {
    if (!fmcsaOn) return;
    const mc = mcNo();
    fake.answers.set(mc, 'authorised');
    const r = await call('POST', '/brokers', a, { name: 'Private Broker', mc });
    expect((await call('GET', `/brokers/${r.json.id}`, b)).status).toBe(404);
    expect((await call('POST', `/brokers/${r.json.id}/fmcsa-check`, b)).status).toBe(404);
    const mine = await call('GET', `/brokers/${r.json.id}`, a);
    expect(mine.json.events.map((e: any) => e.status)).toEqual(['authorised']);
  });
});

describe('check at booking', () => {
  test('rate con with an out-of-service MC shows the red line and the email-domain hint; booking still works', async () => {
    if (!fmcsaOn) return;
    const office = await company('Booking');
    // The sample rate con reads Bluewater Logistics, MC 712455, billing@bluewater.example.
    await db`delete from fmcsa_checks where mc = '712455'`;
    fake.answers.set('712455', 'out_of_service');
    const br = await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: 'ap@bluewater-logistics.example', mc: 'MC 712455' });
    const f = new FormData();
    f.append('samples', 'ratecon');
    const r = await call('POST', '/ai/rate-con', office, f);
    expect(r.status).toBe(200);
    expect(r.json.fields.brokerId).toBe(br.json.id);
    expect(r.json.brokerCheck.fmcsa.status).toBe('out_of_service');
    expect(r.json.brokerCheck.fmcsa.label).toBe('Out of service');
    expect(r.json.brokerCheck.fmcsa.legalName).toBe('BLUEWATER LOGISTICS INC 712455');
    expect(r.json.brokerCheck.emailMismatch).toEqual({ rateCon: 'bluewater.example', saved: 'bluewater-logistics.example' });
    const load = await call('POST', '/loads', office, { loadNumber: `BW-${rnd()}`, brokerId: br.json.id, pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY', pickupAt: day(1), deliveryAt: day(2), rate: 3500 });
    expect(load.status).toBe(201);
  });

  test('editing a broker\'s MC checks it and fills the legal name', async () => {
    if (!fmcsaOn) return;
    const office = await company('Edit');
    const br = await call('POST', '/brokers', office, { name: 'Prairie', email: 'invoices@prairie.example' });
    expect(br.json.fmcsaStatus).toBeUndefined();
    const mc = mcNo();
    fake.answers.set(mc, 'authorised');
    const r = await call('PATCH', `/brokers/${br.json.id}`, office, { mc: `MC ${mc}` });
    expect(r.json.fmcsaStatus).toBe('authorised');
    expect(r.json.legalName).toBe(`SUMMIT FREIGHT BROKERAGE LLC ${mc}`);
    expect(r.json.name).toBe('Prairie');
  });
});

describe('weekly recheck and alerts', () => {
  test('a broker that loses authority shows on Today and the end-of-day report, once', async () => {
    if (!fmcsaOn) return;
    const office = await company('Recheck');
    const [open, idle] = [mcNo(), mcNo()];
    fake.answers.set(open, 'authorised');
    fake.answers.set(idle, 'authorised');
    const bw = await call('POST', '/brokers', office, { name: 'Bluewater Logistics', mc: open });
    await call('POST', '/brokers', office, { name: 'Idle Brokerage', mc: idle });
    for (const n of [1, 2]) expect((await call('POST', '/loads', office, { loadNumber: `RC-${n}-${rnd()}`, brokerId: bw.json.id, pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA', pickupAt: day(1), deliveryAt: day(2), rate: 3500 })).status).toBe(201);
    expect((await call('GET', '/snapshot', office)).json.brokerProblems).toEqual([]);

    // A week later FMCSA says not allowed (the shared cache is older than a day by then).
    fake.answers.set(open, 'not_allowed');
    await db`update fmcsa_checks set "checkedAt" = now() - interval '7 days' where mc in (${open}, ${idle})`;
    const idleCalls = callsFor(idle);
    for (let i = 0; i < 2; i++) expect((await call('POST', '/cron/brokers', '', undefined, { 'x-cron-secret': CRON })).status).toBe(200);
    expect(callsFor(idle)).toBe(idleCalls);
    expect(callsFor(open)).toBe(2); // once at add, once in the first cron run (then cached)

    const snap = (await call('GET', '/snapshot', office)).json;
    expect(snap.brokerProblems).toHaveLength(1);
    const p = snap.brokerProblems[0];
    expect(p).toMatchObject({ brokerId: bw.json.id, status: 'not_authorised', openLoads: 2, unpaid: 7000 });
    expect(p.line).toMatch(/^Bluewater Logistics: FMCSA authority not active since \w+day\. 2 loads open, \$7,000 unpaid\.$/);
    const eod = await call('GET', '/reports/eod', office);
    expect(eod.json.brokerProblems[0].line).toBe(p.line);
    const detail = await call('GET', `/brokers/${bw.json.id}`, office);
    expect(detail.json.events.filter((e: any) => e.kind === 'fmcsa').map((e: any) => [e.prevStatus ?? null, e.status])).toEqual([['authorised', 'not_authorised'], [null, 'authorised']]);
  }, 30_000);
});

describe('credit record and factor link', () => {
  test('"Declined by RTS" shows on the broker and in Book a load; history kept; stale checks need a recheck', async () => {
    const office = await company('Credit');
    const br = await call('POST', '/brokers', office, { name: 'Lakeside Freight', email: 'ap@lakeside.example' });
    expect(br.json.creditStatus).toBe('unknown');
    expect(br.json.creditNudge).toBe('unknown'); // factoring fleet: nudge on by default
    expect((await call('PUT', `/brokers/${br.json.id}/credit`, office, { status: 'maybe' })).status).toBe(422);
    const d = await call('PUT', `/brokers/${br.json.id}/credit`, office, { status: 'declined', source: 'RTS', note: 'Slow payer' });
    expect(d.status).toBe(200);
    expect(d.json).toMatchObject({ creditStatus: 'declined', creditSource: 'RTS', creditBy: 'Dana Office', creditNote: 'Slow payer', creditNudge: 'declined' });
    const snapB = (await call('GET', '/snapshot', office)).json.brokers.find((x: any) => x.id === br.json.id);
    expect(snapB).toMatchObject({ creditStatus: 'declined', creditSource: 'RTS', creditNudge: 'declined' });

    const ok = await call('PUT', `/brokers/${br.json.id}/credit`, office, { status: 'approved' });
    expect(ok.json.creditSource).toBe('RTS Pro'); // the fleet's factor by default
    expect(ok.json.creditNudge).toBeUndefined();
    const detail = await call('GET', `/brokers/${br.json.id}`, office);
    expect(detail.json.events.map((e: any) => [e.kind, e.status, e.by])).toEqual([['credit', 'approved', 'Dana Office'], ['credit', 'declined', 'Dana Office']]);
    expect(detail.json.links.factor).toBe('https://www.rtsinc.com/product/rts-credit');
    expect(detail.json.links.highway).toBe('https://highway.com/highway-for-carriers');

    // 31 days later, with the default of 30 days: "Recheck credit".
    await db`update brokers set "creditCheckedAt" = now() - interval '31 days' where id = ${br.json.id}`;
    expect((await call('GET', '/snapshot', office)).json.brokers.find((x: any) => x.id === br.json.id).creditNudge).toBe('recheck');
    const s = await call('PATCH', '/settings', office, { brokerChecks: { recheckDays: 45, factorCreditUrl: 'https://factor.example/credit' } });
    expect(s.json.brokerChecks).toEqual({ creditNudge: true, recheckDays: 45, factorCreditUrl: 'https://factor.example/credit' });
    expect((await call('GET', '/snapshot', office)).json.brokers.find((x: any) => x.id === br.json.id).creditNudge).toBeUndefined();
    expect((await call('PATCH', '/settings', office, { brokerChecks: { recheckDays: 0 } })).status).toBe(422);
    expect((await call('PATCH', '/settings', office, { brokerChecks: { factorCreditUrl: 'javascript:alert(1)' } })).status).toBe(422);
  });

  test('direct-billing fleets see no nudge unless they turn it on', async () => {
    const office = await company('Direct');
    await call('PATCH', '/settings', office, { billingMode: 'direct' });
    const br = await call('POST', '/brokers', office, { name: 'Direct Broker' });
    const get = async () => (await call('GET', '/snapshot', office)).json.brokers.find((x: any) => x.id === br.json.id);
    expect((await get()).creditNudge).toBeUndefined();
    await call('PATCH', '/settings', office, { brokerChecks: { creditNudge: true } });
    expect((await get()).creditNudge).toBe('unknown');
  });

  test('another company never sees this company\'s credit notes; drivers never see credit', async () => {
    const [a, b] = [await company('Private A'), await company('Private B')];
    const br = await call('POST', '/brokers', a, { name: 'Shared Name Freight' });
    await call('PUT', `/brokers/${br.json.id}/credit`, a, { status: 'declined', note: 'Our private note' });
    expect((await call('PUT', `/brokers/${br.json.id}/credit`, b, { status: 'approved' })).status).toBe(404);
    expect((await call('GET', `/brokers/${br.json.id}`, b)).status).toBe(404);
    expect(JSON.stringify((await call('GET', '/snapshot', b)).json)).not.toContain('Our private note');
    const phone = `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    await call('POST', '/drivers', a, { name: 'Marcus', phone, pin: '654321' });
    const drv = (await call('POST', '/auth/driver/login', '', { phone, pin: '654321' })).json.token;
    const snap = (await call('GET', '/snapshot', drv)).json;
    expect(JSON.stringify(snap)).not.toContain('Our private note');
    expect(JSON.stringify(snap)).not.toContain('creditStatus');
    expect((await call('GET', `/brokers/${br.json.id}`, drv)).status).toBe(403);
  });
});
