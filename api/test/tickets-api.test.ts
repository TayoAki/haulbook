// Ticket and receipt reading through the API (tickets.ts), against a fake OpenRouter.
// The main test server runs without an AI key (the "off" path). For the "on" path this file starts a second API
// on the same database with OPENROUTER_API_KEY=sk_test_x pointed at the fake, so no other suite sees AI turned on.
// Ports: FAKE_OPENROUTER_PORT (4770), TICKETS_API_PORT (4771).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { sql } from '../src/db';

const OFF_API = (Bun.env.API_URL ?? 'http://127.0.0.1:3223') + '/v1';
const FAKE_PORT = Number(Bun.env.FAKE_OPENROUTER_PORT ?? 4770);
const ON_PORT = Number(Bun.env.TICKETS_API_PORT ?? 4771);
const ON_API = `http://127.0.0.1:${ON_PORT}/v1`;
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const fx = (name: string) => readFileSync(`${import.meta.dir}/fixtures/tickets/${name}.txt`, 'utf8');

// ---------------------------------------------------------------- fake OpenRouter

const FIELDS = ['amount', 'date', 'time', 'vendor', 'ticketNumber', 'grossLbs', 'tareLbs', 'netLbs', 'axleLbs', 'gallons', 'pricePerGallon', 'fuelTotal', 'state', 'defGallons', 'defAmount'];
const blank = { amount: 0, date: '', time: '', vendor: '', ticketNumber: '', grossLbs: 0, tareLbs: 0, netLbs: 0, axleLbs: [], gallons: 0, pricePerGallon: 0, fuelTotal: 0, state: '', defGallons: 0, defAmount: 0 };
const answer = (kind: string, fields: Record<string, unknown>, conf: number, low: Record<string, number> = {}) => ({
  kind, ...blank, ...fields,
  confidence: Object.fromEntries(FIELDS.map((k) => [k, k in low ? low[k] : k in fields ? conf : 0])),
});
const COST = { 'fake/fast': 0.0011, 'fake/strong': 0.012 } as Record<string, number>;
/** What each scenario (written into the test image's bytes) answers, per model. null = the call fails. */
const SCENARIOS: Record<string, Record<string, object | null>> = {
  'cap-fast': { 'fake/fast': answer('lumper', { amount: 185, date: '2026-12-09', vendor: 'Capstone Logistics', ticketNumber: 'CL-2291847' }, 0.95) },
  'lumper-fast': { 'fake/fast': answer('lumper', { amount: 185, date: '2026-12-09', vendor: 'Capstone Logistics', ticketNumber: 'CL-2291847' }, 0.95) },
  'lumper-strong': {
    'fake/fast': answer('lumper', { amount: 18.5, vendor: 'Capstone' }, 0.9, { amount: 0.4 }),
    'fake/strong': answer('lumper', { amount: 185, date: '2026-12-09', vendor: 'Capstone Logistics' }, 0.96),
  },
  'lumper-unsure': {
    'fake/fast': answer('lumper', { amount: 210 }, 0.5),
    'fake/strong': answer('lumper', { amount: 210 }, 0.55),
  },
  'scale-heavy': { 'fake/fast': answer('scale', { grossLbs: 81240, axleLbs: [12040, 34420, 34780], amount: 15, vendor: 'Pilot #455' }, 0.95) },
  'fuel-gap': { 'fake/fast': answer('fuel', { gallons: 120.456, pricePerGallon: 3.899, fuelTotal: 469.66, amount: 502.65, state: 'OK', defGallons: 10, defAmount: 32.99, date: '2026-12-09' }, 0.93) },
  'fail': { 'fake/fast': null, 'fake/strong': null },
};
const calls: { scenario: string; model: string; key: string }[] = [];
let fake: ReturnType<typeof Bun.serve>;
let server: ReturnType<typeof Bun.spawn> | null = null;

function startFake() {
  fake = Bun.serve({
    port: FAKE_PORT,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body: any = await req.json().catch(() => ({}));
      if (path.endsWith('/systemone')) {
        // Jev sorting "other" scans: text mentioning a scale is a scale ticket.
        const state = typeof body.state === 'string' ? body.state : '';
        if (!body.questions?.type) return Response.json({ error: { message: 'not faked' } }, { status: 404 });
        return Response.json({ answers: { type: { type: 'choice', choice: /SCALE/i.test(state) ? 'scale' : 'other', probabilities: {}, confidence: 0.97 } } });
      }
      if (!path.endsWith('/chat/completions')) return new Response('not found', { status: 404 });
      const content = body.messages?.[0]?.content ?? [];
      const img = content.find((p: any) => p.type === 'image_url')?.image_url?.url ?? '';
      const bytes = Buffer.from(String(img).split(',')[1] ?? '', 'base64').toString('latin1');
      const scenario = bytes.match(/SCENARIO=([\w-]+)/)?.[1] ?? 'none';
      calls.push({ scenario, model: body.model, key: req.headers.get('authorization') ?? '' });
      const a = SCENARIOS[scenario]?.[body.model];
      if (!a) return Response.json({ error: { message: 'model down' } }, { status: 503 });
      return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify(a) }, finish_reason: 'stop' }], usage: { cost: COST[body.model] ?? 0 } });
    },
  });
}

async function startAiServer() {
  server = Bun.spawn(['bun', 'src/index.ts'], {
    cwd: `${import.meta.dir}/..`,
    env: {
      ...Bun.env, SAMPLE_PAGES: 'true', PORT: String(ON_PORT), PUBLIC_URL: `http://127.0.0.1:${ON_PORT}`,
      OPENROUTER_API_KEY: 'sk_test_x', OPENROUTER_API_BASE: `http://127.0.0.1:${FAKE_PORT}/api/v1`,
      AI_MODEL_FAST: 'fake/fast', AI_MODEL_STRONG: 'fake/strong', AI_FALLBACK_MODELS: '', ANTHROPIC_API_KEY: '',
    },
    stdout: 'ignore', stderr: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${ON_API}/health`)).ok) return; } catch { /* booting */ }
    await Bun.sleep(150);
  }
  throw new Error('AI test server did not start');
}

beforeAll(async () => {
  startFake();
  await startAiServer();
}, 30_000);
afterAll(() => {
  server?.kill();
  fake?.stop(true);
});

// ---------------------------------------------------------------- helpers

async function call(api: string, method: string, path: string, token: string, body?: unknown) {
  const isForm = body instanceof FormData;
  const r = await fetch(`${api}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && !isForm ? { 'content-type': 'application/json' } : {}) }, body: isForm ? body : body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
}

async function fleet(api: string) {
  const email = `tk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  const o = await call(api, 'POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: 'Ticket test fleet (safe to delete)', mcNumber: 'MC 7', name: 'Owner', email, password: 'password123', factorName: 'Test Factoring' });
  const office = o.json.token as string;
  const phone = `555${String(Date.now()).slice(-7)}`;
  const d = await call(api, 'POST', '/drivers', office, { name: 'Ana Driver', phone, pin: '654321', truck: 'Truck 7' });
  const driver = (await call(api, 'POST', '/auth/driver/login', '', { phone, pin: '654321' })).json.token as string;
  const l = await call(api, 'POST', '/loads', office, {
    loadNumber: `TK-${Math.random().toString(36).slice(2, 7)}`, pickupNumber: 'PU 9', driverId: d.json.id, pickupCity: 'Memphis, TN', deliveryCity: 'Chicago, IL',
    pickupAt: new Date(Date.now() - 864e5).toISOString(), deliveryAt: new Date().toISOString(), rate: 2400,
  });
  expect(l.status).toBe(201);
  const companyId = (await call(api, 'GET', '/me', office)).json?.companyId ?? (await sql`select "companyId" from users where email = ${email}`)[0].companyId;
  return { office, driver, loadId: l.json.id as string, companyId: companyId as string };
}

const photo = (scenario: string) => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), ` fake jpeg SCENARIO=${scenario} `, new Uint8Array([0xff, 0xd9])], 'receipt.jpg', { type: 'image/jpeg' });
function form(parts: Record<string, string | File | undefined>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(parts)) if (v !== undefined) f.append(k, v);
  return f;
}
const callsFor = (s: string) => calls.filter((c) => c.scenario === s).map((c) => c.model);
async function costs(companyId: string) {
  const r = await sql`select "costMicros" from usage_costs where "companyId" = ${companyId} and kind = 'ai_ticket'`;
  return r.reduce((s: number, x: any) => s + Number(x.costMicros), 0);
}
async function until<T>(f: () => Promise<T | undefined | null>, ms = 10_000) {
  for (let t = 0; t < ms; t += 200) {
    const v = await f();
    if (v) return v;
    await Bun.sleep(200);
  }
  return null;
}

// ---------------------------------------------------------------- on: the cascade

describe('ticket reading with AI on (fake OpenRouter)', () => {
  test('/v1/health reports the reader', async () => {
    expect((await call(ON_API, 'GET', '/health', '')).json.tickets).toEqual({ reading: true, provider: 'openrouter' });
  });

  test("today's document reads are capped per company: over the cap the reader says so and no model is called", async () => {
    const f = await fleet(ON_API);
    // A trial company gets 50 reads a day. Use them up in the database, then ask for one more.
    await sql`insert into usage_daily ("companyId", day, kind, n) values (${f.companyId}, current_date, 'ai', 50)`;
    const modelCalls = () => calls.filter((c) => c.scenario === 'cap-fast').length;
    const before = modelCalls();
    const r = await call(ON_API, 'POST', '/ai/receipt', f.driver, form({ kind: 'lumper', files: photo('cap-fast') }));
    expect(r.status).toBe(200);
    expect(r.json.reading.status).toBe('not_read');
    expect(JSON.stringify(r.json.reading)).toContain('limit');
    expect(modelCalls()).toBe(before);
    expect((await sql`select n from usage_daily where "companyId" = ${f.companyId} and kind = 'ai'`)[0].n).toBe(50);
    // One fewer than the cap: the read goes through and is counted.
    await sql`update usage_daily set n = 49 where "companyId" = ${f.companyId} and kind = 'ai'`;
    const ok = await call(ON_API, 'POST', '/ai/receipt', f.driver, form({ kind: 'lumper', files: photo('cap-fast') }));
    expect(ok.json.reading.status).toBe('read');
    expect(modelCalls()).toBe(before + 1);
    expect((await sql`select n from usage_daily where "companyId" = ${f.companyId} and kind = 'ai'`)[0].n).toBe(50);
  });

  test('rules first: a receipt whose text adds up is read without any model', async () => {
    const f = await fleet(ON_API);
    const r = await call(ON_API, 'POST', '/ai/receipt', f.driver, form({ kind: 'lumper', ocrText: fx('lumper-capstone'), files: photo('rules-only') }));
    expect(r.status).toBe(200);
    expect(r.json.reading).toMatchObject({ status: 'read', source: 'rules', cost: 0, fields: { amount: 185, ticketNumber: 'CL-2291847' } });
    expect(callsFor('rules-only')).toEqual([]);
    expect(await costs(f.companyId)).toBe(0);
  });

  test('fast model when there is no text; the cost is recorded', async () => {
    const f = await fleet(ON_API);
    const r = await call(ON_API, 'POST', '/ai/receipt', f.driver, form({ kind: 'lumper', files: photo('lumper-fast') }));
    expect(r.json.reading).toMatchObject({ status: 'read', source: 'fake/fast', fields: { amount: 185 }, lowConfidence: [] });
    expect(r.json.reading.confidence.amount).toBe(0.95);
    expect(r.json.readingId).toStartWith('tr_');
    expect(r.json.pages[0].key).toContain('/receipts/');
    expect(callsFor('lumper-fast')).toEqual(['fake/fast']);
    expect(calls.find((c) => c.scenario === 'lumper-fast')!.key).toBe('Bearer sk_test_x');
    expect(await costs(f.companyId)).toBe(1100);
  });

  test('strong model only when the fast answer is unsure; both costs recorded', async () => {
    const f = await fleet(ON_API);
    const r = await call(ON_API, 'POST', '/ai/receipt', f.driver, form({ kind: 'lumper', files: photo('lumper-strong') }));
    expect(r.json.reading).toMatchObject({ status: 'read', source: 'fake/strong', fields: { amount: 185 } });
    expect(callsFor('lumper-strong')).toEqual(['fake/fast', 'fake/strong']);
    expect(await costs(f.companyId)).toBe(1100 + 12000);
  });

  test('still unsure after both models: the best answer, amount flagged low confidence', async () => {
    const f = await fleet(ON_API);
    const r = await call(ON_API, 'POST', '/ai/receipt', f.driver, form({ kind: 'lumper', files: photo('lumper-unsure') }));
    expect(r.json.reading.status).toBe('read');
    expect(r.json.reading.fields.amount).toBe(210);
    expect(r.json.reading.lowConfidence).toContain('amount');
  });

  test('driver extra with the reading: office sees the read amount and a mismatch', async () => {
    const f = await fleet(ON_API);
    const read = await call(ON_API, 'POST', '/ai/receipt', f.driver, form({ kind: 'lumper', files: photo('lumper-fast') }));
    const off = await call(ON_API, 'POST', `/loads/${f.loadId}/accessorials`, f.driver, form({ data: JSON.stringify({ type: 'lumper', amountPaid: 150, readingId: read.json.readingId }) }));
    expect(off.status).toBe(201);
    expect(off.json.reading).toMatchObject({ status: 'read', fields: { amount: 185 }, mismatch: true });
    expect(off.json.receipt).toHaveLength(1); // the pages stored by the reading, not uploaded twice
    const same = await call(ON_API, 'POST', `/loads/${f.loadId}/accessorials`, f.driver, form({ data: JSON.stringify({ type: 'lumper', amountPaid: 185, readingId: read.json.readingId }) }));
    expect(same.json.reading.mismatch).toBe(false);
    const snap = await call(ON_API, 'GET', '/snapshot', f.office);
    expect(snap.json.accessorials.find((a: any) => a.id === off.json.id).reading.mismatch).toBe(true);
    // Another company's reading id is refused.
    const other = await fleet(ON_API);
    const steal = await call(ON_API, 'POST', `/loads/${other.loadId}/accessorials`, other.driver, form({ data: JSON.stringify({ type: 'lumper', amountPaid: 150, readingId: read.json.readingId }) }));
    expect(steal.status).toBe(422);
  });

  test('extra sent with a photo but no reading (offline): read in the background', async () => {
    const f = await fleet(ON_API);
    const r = await call(ON_API, 'POST', `/loads/${f.loadId}/accessorials`, f.driver, form({ data: JSON.stringify({ type: 'lumper', amountPaid: 185 }), files: photo('lumper-fast') }));
    expect(r.status).toBe(201);
    const reading = await until(async () => (await call(ON_API, 'GET', '/snapshot', f.office)).json.accessorials.find((a: any) => a.id === r.json.id)?.reading);
    expect(reading).toMatchObject({ status: 'read', fields: { amount: 185 }, mismatch: false });
  });

  test('scale ticket on a load: weights on the document, over 80,000 flagged', async () => {
    const f = await fleet(ON_API);
    const up = await call(ON_API, 'POST', `/loads/${f.loadId}/documents`, f.driver, form({ type: 'scale', files: photo('scale-heavy') }));
    expect(up.status).toBe(201);
    const reading = await until(async () => (await call(ON_API, 'GET', '/snapshot', f.office)).json.documents.find((d: any) => d.id === up.json.id)?.reading);
    expect(reading).toMatchObject({ status: 'read', kind: 'scale', overweight: true, fields: { grossLbs: 81240, axleLbs: [12040, 34420, 34780] } });
  });

  test('a scan sorted as a scale ticket by Jev is read too; rules from the text when it adds up', async () => {
    const f = await fleet(ON_API);
    const up = await call(ON_API, 'POST', '/documents', f.driver, form({ type: 'other', ocrText: fx('cat-scale'), files: photo('scale-sorted') }));
    expect(up.status).toBe(201);
    const doc = await until(async () => {
      const d = (await call(ON_API, 'GET', '/snapshot', f.office)).json.documents.find((x: any) => x.id === up.json.id);
      return d?.reading ? d : null;
    });
    expect(doc.type).toBe('scale');
    expect(doc.reading).toMatchObject({ source: 'rules', overweight: false, fields: { grossLbs: 79880 } });
    expect(callsFor('scale-sorted')).toEqual([]);
  });

  test('fuel scan: the phone text missed gallons and state, the photo fills them', async () => {
    const f = await fleet(ON_API);
    const r = await call(ON_API, 'POST', '/fuel/read', f.driver, form({ ocrText: 'PILOT\nTOTAL $502.65', files: photo('fuel-gap') }));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ gallons: 120.456, jurisdiction: 'OK', totalAmount: 502.65, defGallons: 10, defAmount: 32.99, aiStatus: 'read' });
    expect(r.json.aiFilled).toEqual(expect.arrayContaining(['gallons', 'jurisdiction']));
    expect(r.json.aiFilled).not.toContain('totalAmount');
    // Complete phone text: no model call, same answer as before.
    const n = calls.length;
    const full = await call(ON_API, 'POST', '/fuel/read', f.driver, form({ ocrText: fx('fuel-pilot-def'), files: photo('fuel-gap') }));
    expect(full.json.gallons).toBe(120.456);
    expect(full.json.aiFilled).toBeUndefined();
    expect(calls.length).toBe(n);
  });

  test('both models down: "failed", and the driver can still send the extra by hand', async () => {
    const f = await fleet(ON_API);
    const r = await call(ON_API, 'POST', '/ai/receipt', f.driver, form({ kind: 'lumper', files: photo('fail') }));
    expect(r.status).toBe(200);
    expect(r.json.reading.status).toBe('failed');
    const a = await call(ON_API, 'POST', `/loads/${f.loadId}/accessorials`, f.driver, form({ data: JSON.stringify({ type: 'lumper', amountPaid: 90, readingId: r.json.readingId }) }));
    expect(a.status).toBe(201);
    expect(a.json.reading.mismatch).toBe(false);
  });
});

// ---------------------------------------------------------------- off: no key

describe('ticket reading off (no OpenRouter key)', () => {
  test('health says off; the reader returns not_read; extras work as today', async () => {
    expect((await call(OFF_API, 'GET', '/health', '')).json.tickets).toEqual({ reading: false, provider: null });
    const f = await fleet(OFF_API);
    const r = await call(OFF_API, 'POST', '/ai/receipt', f.driver, form({ kind: 'lumper', ocrText: fx('lumper-capstone'), files: photo('lumper-fast') }));
    expect(r.status).toBe(200);
    expect(r.json.reading).toMatchObject({ status: 'not_read', fields: {} });
    const missing = await call(OFF_API, 'POST', `/loads/${f.loadId}/accessorials`, f.driver, form({ data: JSON.stringify({ type: 'lumper', readingId: r.json.readingId }) }));
    expect(missing.status).toBe(422); // the driver still types the amount
    const a = await call(OFF_API, 'POST', `/loads/${f.loadId}/accessorials`, f.driver, form({ data: JSON.stringify({ type: 'lumper', amountPaid: 185, readingId: r.json.readingId }) }));
    expect(a.status).toBe(201);
    expect(a.json.receipt).toHaveLength(1);
    expect(a.json.reading.status).toBe('not_read');
    const plain = await call(OFF_API, 'POST', `/loads/${f.loadId}/accessorials`, f.driver, form({ data: JSON.stringify({ type: 'lumper', amountPaid: 40 }), files: photo('x') }));
    expect(plain.status).toBe(201);
    expect(plain.json.reading).toBeUndefined();
    const up = await call(OFF_API, 'POST', `/loads/${f.loadId}/documents`, f.driver, form({ type: 'scale', files: photo('scale-heavy') }));
    expect(up.status).toBe(201);
    expect(up.json.reading).toBeUndefined();
    const fuel = await call(OFF_API, 'POST', '/fuel/read', f.driver, form({ ocrText: 'PILOT\nTOTAL $502.65', files: photo('fuel-gap') }));
    expect(fuel.json).toMatchObject({ totalAmount: 502.65, aiStatus: 'not_read' });
    expect(fuel.json.gallons).toBeUndefined();
    expect(callsFor('x')).toEqual([]);
  });
});
