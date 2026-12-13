// Collections and days-to-pay (plan 09), through the HTTP API with a fake Resend: aging buckets from broker terms,
// the reminder queue (preview, edit, skip, send once, failures stay, paid invoices drop out, auto only after use),
// broker statements (PDF totals match aging), own and network days-to-pay (opt-in, threshold), authority warning.
// Needs the API started by `./dev.sh api` (RESEND_API_BASE at FAKE_RESEND_PORT, RESEND_WEBHOOK_SECRET, NETWORK_DTP=true).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { inflateSync } from 'node:zlib';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3209') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const CRON = Bun.env.CRON_SECRET ?? 'cron-local';
const SECRET = Bun.env.RESEND_WEBHOOK_SECRET ?? 'whsec_aGF1bGJvb2stZjAxLXRlc3Qtd2ViaG9vay1zZWNyZXQ=';
const PORT = Number(Bun.env.FAKE_RESEND_PORT ?? 4119);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(300).fill(1), 0xff, 0xd9]);
const rnd = () => Math.random().toString(36).slice(2, 8);
const TZ = 'America/Chicago';
const localDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const TODAY = localDay(new Date());
/** A calendar day n days before today (company time). */
const ago = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - n * 864e5).toISOString().slice(0, 10);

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

// ---- fake Resend (sending only)
const rs = { sent: [] as any[], byKey: new Map<string, { id: string }>(), failNext: 0, n: 0 };
let fake: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  fake = Bun.serve({
    port: PORT,
    async fetch(req) {
      const u = new URL(req.url);
      if (req.headers.get('authorization') !== 'Bearer re_test_x') return new Response('unauthorized', { status: 401 });
      if (u.pathname === '/emails' && req.method === 'POST') {
        if (rs.failNext > 0) { rs.failNext--; return new Response('{"message":"rate limited"}', { status: 429 }); }
        const key = req.headers.get('idempotency-key');
        if (key && rs.byKey.has(key)) return Response.json(rs.byKey.get(key));
        const body: any = await req.json();
        const out = { id: `re_c_${++rs.n}_${rnd()}` };
        rs.sent.push({ ...body, id: out.id, key });
        if (key) rs.byKey.set(key, out);
        return Response.json(out);
      }
      if (u.pathname === '/domains') return Response.json({ data: [{ name: 'mail.haulbook.test', status: 'verified' }] });
      return new Response('?', { status: 404 });
    },
  });
});
// ../src/db's pool (opened by the in-process imports below) is shared by all test files: test/setup.ts closes it at the end.
afterAll(() => fake?.stop());
const sentTo = (addr: string) => rs.sent.filter((m) => m.to.includes(addr));

function signed(event: unknown) {
  const body = JSON.stringify(event);
  const id = `msg_${rnd()}${rnd()}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', Buffer.from(SECRET.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
  return { body, headers: { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}`, 'content-type': 'application/json' } };
}

/** Text drawn on a pdf-lib PDF: inflate the content streams and decode the hex strings. */
function pdfText(bytes: Uint8Array) {
  const raw = Buffer.from(bytes).toString('latin1');
  const out: string[] = [];
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
    let s = m[1];
    try { s = inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { /* not compressed */ }
    for (const t of s.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out.push(Buffer.from(t[1], 'hex').toString('latin1'));
    for (const t of s.matchAll(/\(((?:[^()\\]|\\.)*)\)\s*Tj/g)) out.push(t[1]);
  }
  return out.join('\n');
}

async function company(name: string, settings: Record<string, unknown> = {}) {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `${name} ${rnd()}`, mcNumber: 'MC 1048837', name: 'Owner', email: `col-${rnd()}${rnd()}@fleet.example`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  const token = r.json.token as string;
  if (Object.keys(settings).length) expect((await call('PATCH', '/settings', token, settings)).status).toBe(200);
  return token;
}

/** Book, scan, deliver, export and record as submitted on a given day: one invoice per rate. */
async function invoices(office: string, brokerId: string, rates: number[], submittedOn: string) {
  const loadIds: string[] = [];
  for (const rate of rates) {
    const l = await call('POST', '/loads', office, { loadNumber: `C-${rnd()}`, pickupNumber: 'PU 1', brokerId, pickupCity: 'Dallas, TX', deliveryCity: 'Tulsa, OK',
      pickupAt: `${submittedOn}T08:00:00Z`, deliveryAt: `${submittedOn}T09:00:00Z`, rate });
    expect(l.status).toBe(201);
    for (const type of ['rate_con', 'pod']) {
      const f = new FormData();
      f.append('type', type);
      f.append('files', new File([JPEG], 'p.jpg', { type: 'image/jpeg' }));
      expect((await call('POST', `/loads/${l.json.id}/documents`, office, f)).status).toBe(201);
    }
    expect((await call('PATCH', `/loads/${l.json.id}`, office, { status: 'delivered', deliveredAt: `${submittedOn}T10:00:00Z` })).status).toBe(200);
    loadIds.push(l.json.id);
  }
  const ex = await call('POST', '/packets/export', office, { loadIds });
  expect(ex.status).toBe(201);
  const ids = ex.json.invoices.map((i: any) => i.id) as string[];
  const sub = await call('POST', '/invoices/submitted', office, { invoiceIds: ids, reference: 'portal', submittedOn });
  expect(sub.status).toBe(200);
  // Same order as rates.
  const byLoad = new Map(sub.json.map((i: any) => [i.loadId, i]));
  return loadIds.map((l) => byLoad.get(l) as any);
}
const paid = (office: string, invId: string, paidOn: string, amount?: number) => call('POST', `/invoices/${invId}/paid`, office, { paidOn, ...(amount ? { amount } : {}) });

describe('due dates and aging', () => {
  let office = '', brokerId = '', brokerEmail = '';
  const inv: Record<string, any> = {};

  test('broker terms set the due date: terms 45, submitted on a day, due 45 days later', async () => {
    office = await company('Pecos Freight', { billingMode: 'direct' });
    expect((await call('POST', '/brokers', office, { name: 'Bad Terms', termsDays: 200 })).status).toBe(422);
    const b = await call('POST', '/brokers', office, { name: 'Lone Star Brokerage', email: `ap-${rnd()}@lonestar.example`, mc: 'MC 445566', termsDays: 45 });
    expect(b.status).toBe(201);
    expect(b.json.termsDays).toBe(45);
    const [i] = await invoices(office, b.json.id, [1500], ago(5));
    expect(i.dueAt.slice(0, 10)).toBe(new Date(Date.parse(`${ago(5)}T12:00:00Z`) + 45 * 864e5).toISOString().slice(0, 10));
    expect(i.billedTo).toBe('broker');
    // Terms default to 30 and can be changed; the snapshot carries them.
    const d = await call('POST', '/brokers', office, { name: 'Default Terms' });
    expect(d.json.termsDays).toBe(30);
    expect((await call('PATCH', `/brokers/${d.json.id}`, office, { termsDays: 15 })).json.termsDays).toBe(15);
    expect((await call('GET', '/snapshot', office)).json.brokers.find((x: any) => x.id === d.json.id).termsDays).toBe(15);
    // A submitted date in the future is refused.
    expect((await call('POST', '/invoices/submitted', office, { invoiceIds: [i.id], submittedOn: '2999-01-01' })).status).toBe(422);
  });

  test('aging: unpaid invoices by broker in buckets, with short-pay balances', async () => {
    brokerEmail = `billing-${rnd()}@bluewater.example`;
    brokerId = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: brokerEmail, mc: 'MC 712455' })).json.id;
    // Terms 30: sent 10 days ago is not due; 45 -> 15 late; 75 -> 45; 105 -> 75; 140 -> 110.
    [inv.current] = await invoices(office, brokerId, [1000], ago(10));
    [inv.d15] = await invoices(office, brokerId, [2000], ago(45));
    [inv.d45] = await invoices(office, brokerId, [3000], ago(75));
    [inv.d75] = await invoices(office, brokerId, [4000], ago(105));
    [inv.d110] = await invoices(office, brokerId, [5000], ago(140));
    [inv.short] = await invoices(office, brokerId, [6000], ago(50));
    expect((await paid(office, inv.short.id, ago(2), 4000)).status).toBe(200);
    [inv.full] = await invoices(office, brokerId, [700], ago(60));
    expect((await paid(office, inv.full.id, ago(1))).status).toBe(200);

    const a = await call('GET', '/collections', office);
    expect(a.status).toBe(200);
    expect(a.json.asOf).toBe(TODAY);
    const g = a.json.brokers.find((x: any) => x.brokerId === brokerId);
    expect(g.buckets).toEqual({ current: 1000, '1-30': 4000, '31-60': 3000, '61-90': 4000, '90+': 5000 });
    expect(g.total).toBe(17000);
    const s = g.invoices.find((i: any) => i.id === inv.short.id);
    expect(s).toMatchObject({ shortPaid: true, total: 6000, paid: 4000, balance: 2000, daysLate: 20, bucket: '1-30' });
    expect(g.invoices.some((i: any) => i.id === inv.full.id)).toBe(false);
    expect(g.invoices.find((i: any) => i.id === inv.d110.id).daysLate).toBe(110);
    // Overdue across brokers: everything late, including the other broker's 45-day invoice (not late yet).
    expect(a.json.overdue.count).toBe(5);
    expect(a.json.overdue.amount).toBe(16000);

    // A fixed "as of" day: 30 days ago, only invoices sent by then, each 30 days less late.
    const past = (await call('GET', `/collections?asOf=${ago(30)}`, office)).json.brokers.find((x: any) => x.brokerId === brokerId);
    expect(past.invoices.some((i: any) => i.id === inv.current.id)).toBe(false);
    expect(past.invoices.find((i: any) => i.id === inv.d110.id).daysLate).toBe(80);
  });

  test('factored invoices: funded but unpaid listed apart, never reminded', async () => {
    const fo = await company('Factor Fleet');
    const fb = (await call('POST', '/brokers', fo, { name: 'Coyote', email: `ap-${rnd()}@coyote.example`, mc: 'MC 1' })).json.id;
    const [a, b] = await invoices(fo, fb, [2500, 1800], ago(40));
    expect(a.billedTo).toBe('factor');
    expect((await call('POST', `/invoices/${a.id}/funded`, fo, { amount: 2400 })).status).toBe(200);
    const ag = (await call('GET', '/collections', fo)).json;
    expect(ag.brokers).toHaveLength(0);
    expect(ag.fundedUnpaid.map((i: any) => i.id)).toEqual([a.id]);
    expect(ag.fundedUnpaid[0]).toMatchObject({ daysLate: 10, brokerName: 'Coyote', fundedAmount: 2400 });
    expect(ag.awaitingFunding.map((i: any) => i.id)).toEqual([b.id]);
    expect((await call('GET', '/collections/reminders', fo)).json.reminders).toHaveLength(0);
  });

  describe('reminder queue', () => {
    const queue = async () => (await call('GET', '/collections/reminders', office)).json;
    const mine = (q: any) => q.reminders.filter((r: any) => r.brokerId === brokerId);

    test('the queue: latest step per late invoice, preview text; auto-send not offered before the queue is used', async () => {
      const q = await queue();
      const r = mine(q);
      const byInv = Object.fromEntries(r.map((x: any) => [x.invoiceId, x]));
      // 15 late -> 14-day step; 45, 75, 110 late -> 30-day step; not due and paid invoices -> nothing.
      expect(Object.keys(byInv).sort()).toEqual([inv.d15.id, inv.d45.id, inv.d75.id, inv.d110.id].sort());
      expect(byInv[inv.d15.id].kind).toBe('due+14');
      expect(byInv[inv.d110.id].kind).toBe('due+30');
      expect(byInv[inv.d15.id]).toMatchObject({ status: 'queued', to: brokerEmail, daysLate: 15, balance: 2000 });
      expect(byInv[inv.d15.id].subject).toContain(inv.d15.number);
      expect(byInv[inv.d15.id].subject).toContain('15 days past due');
      expect(byInv[inv.d15.id].message).toContain('$2,000.00');
      expect(q.settings).toEqual({ auto: false, schedule: [0, 7, 14, 30] });
      expect(q.canAuto).toBe(false);
      expect((await call('PUT', '/collections/settings', office, { auto: true })).status).toBe(409);
      // Building again changes nothing.
      expect(mine(await queue()).length).toBe(4);
      // Nothing was emailed just by listing.
      expect(sentTo(brokerEmail)).toHaveLength(0);
    });

    test('edit, skip, then send: one email each with the packet attached; sending again sends nothing', async () => {
      const r = mine(await queue());
      const d15 = r.find((x: any) => x.invoiceId === inv.d15.id), d45 = r.find((x: any) => x.invoiceId === inv.d45.id), d75 = r.find((x: any) => x.invoiceId === inv.d75.id);
      const e = await call('PATCH', `/collections/reminders/${d15.id}`, office, { message: 'Hi Sam, checking on this one. Thanks!' });
      expect(e.status).toBe(200);
      expect(e.json.edited).toBe(true);
      expect(e.json.message).toBe('Hi Sam, checking on this one. Thanks!');
      expect((await call('POST', '/collections/reminders/skip', office, { ids: [d75.id] })).json.skipped).toBe(1);
      const s = await call('POST', '/collections/reminders/send', office, { ids: [d15.id, d45.id] });
      expect(s.status).toBe(200);
      expect(s.json.results.map((x: any) => x.status)).toEqual(['sent', 'sent']);
      const out = sentTo(brokerEmail);
      expect(out).toHaveLength(2);
      const m15 = out.find((m) => m.subject.includes(inv.d15.number));
      expect(m15.html).toContain('Hi Sam, checking on this one. Thanks!');
      expect(m15.from).toMatch(/via HaulBook/);
      expect(m15.attachments[0].filename).toMatch(/\.pdf$/);
      expect(m15.tags).toEqual([{ name: 'kind', value: 'reminder' }]);
      // Double click / retry: nothing new.
      const again = await call('POST', '/collections/reminders/send', office, { ids: [d15.id, d45.id] });
      expect(again.json.results.map((x: any) => x.status)).toEqual(['not_waiting', 'not_waiting']);
      expect(sentTo(brokerEmail)).toHaveLength(2);
      const left = mine(await queue()).map((x: any) => x.invoiceId);
      expect(left).toEqual([inv.d110.id]);
    });

    test('a failed send stays in the queue with the error, and goes on retry', async () => {
      const [r] = mine(await queue());
      rs.failNext = 1;
      const s = await call('POST', '/collections/reminders/send', office, { ids: [r.id] });
      expect(s.json.results[0].status).toBe('failed');
      expect(s.json.results[0].error).toContain('429');
      const q = mine(await queue());
      expect(q[0]).toMatchObject({ id: r.id, status: 'failed' });
      expect(q[0].error).toContain('429');
      expect((await call('POST', '/collections/reminders/send', office, { ids: [r.id] })).json.results[0].status).toBe('sent');
      expect(sentTo(brokerEmail)).toHaveLength(3);
    });

    test('a paid invoice drops out of the queue and is never reminded', async () => {
      // A new late invoice gets its first reminder; the broker pays before the office sends it.
      const [late] = await invoices(office, brokerId, [900], ago(38));
      const r = mine(await queue()).find((x: any) => x.invoiceId === late.id);
      expect(r.kind).toBe('due+7');
      expect((await paid(office, late.id, TODAY)).status).toBe(200);
      expect(mine(await queue()).some((x: any) => x.invoiceId === late.id)).toBe(false);
      const s = await call('POST', '/collections/reminders/send', office, { ids: [r.id] });
      expect(s.json.results[0].status).not.toBe('sent');
      expect(sentTo(brokerEmail)).toHaveLength(3);
    });

    test('log of reminders sent and skipped; a bounced reminder flags the billing email', async () => {
      const log = (await call('GET', `/collections/log?brokerId=${brokerId}`, office)).json;
      expect(log.filter((x: any) => x.type === 'reminder' && x.status === 'sent')).toHaveLength(3);
      expect(log.filter((x: any) => x.status === 'skipped')).toHaveLength(1);
      expect(log[0].by).toBe('Owner');
      const last = sentTo(brokerEmail).at(-1);
      const h = signed({ type: 'email.bounced', created_at: new Date().toISOString(), data: { email_id: last.id } });
      expect((await call('POST', '/integrations/resend/webhook', '', h.body, h.headers)).status).toBe(200);
      const after = (await call('GET', `/collections/log?brokerId=${brokerId}`, office)).json;
      expect(after.some((x: any) => x.emailStatus === 'bounced')).toBe(true);
      expect((await call('GET', '/snapshot', office)).json.brokers.find((b: any) => b.id === brokerId).emailBouncedAt).toBeTruthy();
      expect((await call('GET', '/collections', office)).json.brokers.find((x: any) => x.brokerId === brokerId).emailBounced).toBe(true);
      expect((await call('PATCH', `/brokers/${brokerId}`, office, { email: brokerEmail })).status).toBe(200);
    });

    test('automatic sending: offered after the queue was used; the cron job then sends new reminders', async () => {
      // Off by default: the cron job builds the queue but sends nothing.
      const [late] = await invoices(office, brokerId, [1100], ago(31));
      let cron = await call('POST', '/cron/reminders', '', undefined, { 'x-cron-secret': CRON });
      expect(cron.status).toBe(200);
      expect(sentTo(brokerEmail).filter((m) => m.subject.includes(late.number))).toHaveLength(0);
      expect((await queue()).canAuto).toBe(true);
      expect((await call('PUT', '/collections/settings', office, { schedule: [0, 200] })).status).toBe(422);
      const on = await call('PUT', '/collections/settings', office, { auto: true });
      expect(on.status).toBe(200);
      expect(on.json.auto).toBe(true);
      cron = await call('POST', '/cron/reminders', '', undefined, { 'x-cron-secret': CRON });
      const auto = sentTo(brokerEmail).filter((m) => m.subject.includes(late.number));
      expect(auto).toHaveLength(1);
      expect(auto[0].subject).toContain('1 day past due');
      // Running it twice sends nothing more.
      await call('POST', '/cron/reminders', '', undefined, { 'x-cron-secret': CRON });
      expect(sentTo(brokerEmail).filter((m) => m.subject.includes(late.number))).toHaveLength(1);
      const log = (await call('GET', `/collections/log?brokerId=${brokerId}`, office)).json;
      expect(log.find((x: any) => x.text.includes(late.number)).by).toBe('Automatic');
      expect((await call('PUT', '/collections/settings', office, { auto: false })).json.auto).toBe(false);
    });
  });

  test('broker statement: PDF lists the open invoices and its total matches aging; emailed to the billing address', async () => {
    const g = (await call('GET', '/collections', office)).json.brokers.find((x: any) => x.brokerId === brokerId);
    const s = await call('POST', '/collections/statements', office, { brokerId });
    expect(s.status).toBe(201);
    expect(s.json.total).toBe(g.total);
    expect(s.json.invoiceCount).toBe(g.invoices.length);
    const res = await fetch(s.json.url);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    const text = pdfText(new Uint8Array(await res.arrayBuffer()));
    for (const i of g.invoices) expect(text).toContain(i.number);
    expect(text).toContain(`$${g.total.toLocaleString('en-US', { minimumFractionDigits: 2 })}`);
    expect(text).toContain('$2,000.00'); // short-paid balance
    expect(text).toContain('STATEMENT');

    const before = sentTo(brokerEmail).length;
    const e = await call('POST', `/collections/statements/${s.json.id}/email`, office);
    expect(e.status).toBe(200);
    expect(e.json.emailedTo).toEqual([brokerEmail]);
    // Twice is still one email.
    await call('POST', `/collections/statements/${s.json.id}/email`, office);
    const m = sentTo(brokerEmail).slice(before);
    expect(m).toHaveLength(1);
    expect(m[0].subject).toContain('statement of open invoices');
    expect(m[0].attachments[0].filename).toMatch(/^Statement_.*\.pdf$/);
    const log = (await call('GET', `/collections/log?brokerId=${brokerId}`, office)).json;
    expect(log.some((x: any) => x.type === 'statement')).toBe(true);
    // A broker with nothing open has no statement.
    const empty = (await call('POST', '/brokers', office, { name: 'Paid Up Inc' })).json.id;
    expect((await call('POST', '/collections/statements', office, { brokerId: empty })).status).toBe(409);
  });
});

describe('days-to-pay', () => {
  test('own history: median and 75th percentile from sent to paid; needs 3 paid invoices', async () => {
    const office = await company('Red River Carriers');
    const b = (await call('POST', '/brokers', office, { name: 'Prairie Freight', mc: 'MC 33221' })).json.id;
    const list = await invoices(office, b, [1000, 1000, 1000, 1000, 1000], ago(100));
    expect((await call('GET', `/brokers/${b}/days-to-pay`, office)).json).toEqual({ own: null, network: null });
    const days = [20, 30, 40, 50, 60];
    await paid(office, list[0].id, ago(100 - days[0]));
    await paid(office, list[1].id, ago(100 - days[1]));
    expect((await call('GET', `/brokers/${b}/days-to-pay`, office)).json.own).toBeNull();
    for (let i = 2; i < 5; i++) await paid(office, list[i].id, ago(100 - days[i]));
    const d = await call('GET', `/brokers/${b}/days-to-pay`, office);
    expect(d.json.own).toEqual({ median: 40, p75: 50, invoices: 5 });
    expect((await call('GET', '/collections/days-to-pay', office)).json[b].own.median).toBe(40);
    // A paid date before the invoice was sent is refused.
    const [x] = await invoices(office, b, [500], ago(10));
    expect((await paid(office, x.id, ago(20))).status).toBe(422);
  });

  test('network: only fleets that share, shown at 5+ companies and 20+ invoices, aggregates only, opt-out takes effect', async () => {
    const mc = `MC ${100000 + Math.floor(Math.random() * 899999)}`;
    const fleet = async (share: boolean, days: number) => {
      const office = await company('Network Fleet');
      const b = (await call('POST', '/brokers', office, { name: 'Shared Broker', mc })).json.id;
      const list = await invoices(office, b, [1000, 1000, 1000, 1000, 1000], ago(90));
      for (const i of list) await paid(office, i.id, ago(90 - days));
      if (share) {
        const s = await call('PUT', '/settings/share-days-to-pay', office, { on: true });
        expect(s.json.on).toBe(true);
        expect(s.json.by).toBeTruthy();
        expect(s.json.at).toBeTruthy();
      }
      return { office, b };
    };
    const sharing = [await fleet(true, 30), await fleet(true, 30), await fleet(true, 40), await fleet(true, 40)];
    // A big fleet that doesn't share: if it were counted, 5 companies would be behind the figure.
    const quiet = await fleet(false, 90);
    const net = async (f: { office: string; b: string }) => (await call('GET', `/brokers/${f.b}/days-to-pay`, f.office)).json.network;
    expect(await net(sharing[0])).toBeNull();
    expect(await net(quiet)).toBeNull();
    // A fifth sharing company: shown, and only the aggregate.
    const fifth = await fleet(true, 50);
    const shown = await net(sharing[0]);
    expect(shown).toEqual({ median: 40, p75: 40, invoices: 25, companies: 5 });
    expect((await call('GET', '/collections/days-to-pay', fifth.office)).json[fifth.b].network.invoices).toBe(25);
    // The company that doesn't share never sees it (give to get).
    expect(await net(quiet)).toBeNull();
    expect((await call('GET', '/snapshot', fifth.office)).json.settings.shareDaysToPay.on).toBe(true);
    // One company stops sharing: hidden on the next read.
    await call('PUT', '/settings/share-days-to-pay', sharing[3].office, { on: false });
    expect(await net(sharing[0])).toBeNull();
  });
});

describe('broker authority (FMCSA lookup from plan 15)', () => {
  test('without a lookup on the server: checking a broker says it is not set up; health says so', async () => {
    const office = await company('Authority Fleet');
    const b = (await call('POST', '/brokers', office, { name: 'Gone Broker', mc: 'MC 990011' })).json.id;
    // Integration: with plan 15's FMCSA set up (FMCSA_WEBKEY), the lookup is plugged in at boot.
    const fmcsaOn = (await call('GET', '/health')).json.fmcsa === true;
    if (!fmcsaOn) expect((await call('POST', `/brokers/${b}/authority`, office)).status).toBe(501);
    expect((await call('GET', '/health')).json.collections).toEqual({ reminders: true, brokerAuthority: fmcsaOn, networkDaysToPay: true });
  });

  test('nightly check with a lookup: a broker with open invoices that lost authority is warned about', async () => {
    // The lookup is an interface (plan 15 supplies the FMCSA client). Here a fake answers, in this process.
    const { setBrokerAuthority } = await import('../src/brokerAuthority');
    const col = await import('../src/collections');
    const asked: string[] = [];
    // FMCSA answers are cached for 24 h in the shared fmcsa_checks table; a run earlier the same day would answer
    // these two MCs from the cache instead of the fake below, so clear them first.
    const { sql } = await import('../src/db');
    await sql`delete from fmcsa_checks where mc like '%990012%' or mc like '%990013%'`;
    setBrokerAuthority({
      configured: () => true,
      lookup: async (mc) => { asked.push(mc); return { legalName: 'GONE BROKER LLC', dotNumber: '3001', brokerAuthority: mc.includes('990012') ? 'inactive' : 'active', checkedAt: new Date().toISOString() }; },
    });
    const office = await company('Authority Fleet');
    const cid = JSON.parse(atob(office.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid;
    const gone = (await call('POST', '/brokers', office, { name: 'Gone Broker', mc: 'MC 990012' })).json.id;
    const fine = (await call('POST', '/brokers', office, { name: 'Fine Broker', mc: 'MC 990013' })).json.id;
    await (call('PATCH', '/settings', office, { billingMode: 'direct' }));
    await invoices(office, gone, [3200], ago(20));
    await invoices(office, fine, [1200], ago(20));
    const r = await col.authorityJob(cid);
    expect(r).toEqual({ checked: 2, inactive: 1 });
    // Checked recently: the next nightly run skips them.
    expect((await col.authorityJob(cid)).checked).toBe(0);
    const a = (await call('GET', '/collections', office)).json;
    expect(a.warnings).toHaveLength(1);
    expect(a.warnings[0].brokerId).toBe(gone);
    expect(a.warnings[0].message).toContain('$3,200.00');
    expect(a.brokers.find((x: any) => x.brokerId === gone).authority).toMatchObject({ legalName: 'GONE BROKER LLC', brokerAuthority: 'inactive' });
    expect((await call('GET', '/reports/eod', office)).json.authorityWarnings[0]).toContain('Gone Broker');
    setBrokerAuthority(null);
  });
});
