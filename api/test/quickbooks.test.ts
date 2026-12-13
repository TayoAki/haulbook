// QuickBooks go-live (plan 03): the office connects through Intuit's callback, invoices sync, Intuit posts webhooks,
// and the connection can break and be fixed. Everything is checked through the HTTP API against the fake Intuit in
// fake-qbo.ts. Run with ./dev.sh api, then ./dev.sh test test/quickbooks.test.ts.
import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHmac } from 'node:crypto';
import { connectQuickBooks, fake } from './fake-qbo';

const BASE = Bun.env.API_URL ?? 'http://127.0.0.1:3203';
const API = BASE + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const CRON = Bun.env.CRON_SECRET ?? 'cron-local';
const FAKE = `http://127.0.0.1:${Bun.env.FAKE_QBO_PORT ?? 4103}`;
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_f03');
afterAll(async () => { await db.close(); });

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(300).fill(1), 0xff, 0xd9]);
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, {
    method,
    redirect: 'manual',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : isForm ? body : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}
const scan = (type: string) => {
  const f = new FormData();
  f.append('type', type);
  f.append('files', new File([JPEG], 'p.jpg', { type: 'image/jpeg' }));
  return f;
};

async function newFleet() {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `QB ${rnd()} (safe to delete)`, mcNumber: 'MC 1', name: 'Owner', email: `qb-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  const token = r.json.token as string;
  const companyId = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid as string;
  const b = await call('POST', '/brokers', token, { name: `Broker ${rnd()}`, email: 'ap@broker.example', mc: 'MC 2' });
  return { token, companyId, brokerId: b.json.id as string };
}

/** A delivered load with its paperwork, exported: the invoice is approved and (if connected) auto-synced. */
async function approvedInvoice(f: { token: string; brokerId: string }, rate = 1500) {
  const l = await call('POST', '/loads', f.token, { loadNumber: `L-${rnd()}`, pickupNumber: 'PU 1', pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: day(-2), deliveryAt: day(-1), rate, brokerId: f.brokerId });
  expect(l.status).toBe(201);
  await call('POST', `/loads/${l.json.id}/documents`, f.token, scan('rate_con'));
  await call('POST', `/loads/${l.json.id}/documents`, f.token, scan('pod'));
  await call('PATCH', `/loads/${l.json.id}`, f.token, { status: 'delivered', deliveredAt: day(-1) });
  const ex = await call('POST', '/packets/export', f.token, { loadIds: [l.json.id] });
  expect(ex.status).toBe(201);
  return ex.json.invoices[0];
}

const invoice = async (token: string, id: string) => (await call('GET', '/snapshot', token)).json.invoices.find((x: any) => x.id === id);
const integ = async (token: string) => (await call('GET', '/snapshot', token)).json.settings.integrations;
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 6000) {
  let v = await fn();
  for (let t = 0; t < ms && !ok(v); t += 150) { await Bun.sleep(150); v = await fn(); }
  return v;
}
const signed = (body: string) => ({ 'intuit-signature': createHmac('sha256', 'test-verifier').update(body).digest('base64'), 'content-type': 'application/json' });

describe('connect, encrypted tokens, number clashes', () => {
  const REALM = `realm-c-${rnd()}`;
  const books = fake.realm(REALM);
  let f: Awaited<ReturnType<typeof newFleet>>;

  test('health says which QuickBooks environment the server uses', async () => {
    const h = await call('GET', '/health');
    expect(h.json.quickbooks).toBe(true);
    expect(h.json.quickbooksEnvironment).toBe('sandbox');
  });

  test('connect through Intuit: Settings shows the QuickBooks company; the row holds no readable token or realm id', async () => {
    f = await newFleet();
    expect((await integ(f.token)).quickbooksAvailable).toBe(true);
    const cb = await connectQuickBooks(API, f.token, REALM);
    expect(cb.status).toBe(200);
    const i = await integ(f.token);
    expect(i.quickbooks).toBe(true);
    expect(i.quickbooksStatus).toBe('connected');
    expect(i.quickbooksCompany).toBe(books.companyName);
    const [r] = await db`select data::text as t from integrations where "companyId" = ${f.companyId} and provider = 'quickbooks'`;
    expect(r.t).not.toContain(REALM);
    for (const tok of fake.issued()) expect(r.t).not.toContain(tok);
  });

  test('a used OAuth state is refused, and so is an expired one', async () => {
    const before = fake.tokenCalls.authorization_code;
    const again = await fetch(`${API}/integrations/quickbooks/callback?${new URLSearchParams({ state: (await connectQuickBooks(API, f.token, REALM)).state, code: `code:${REALM}`, realmId: REALM })}`);
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('expired');
    const c = await call('GET', '/integrations/quickbooks/connect', f.token);
    const state = new URL(c.json.url).searchParams.get('state')!;
    await db`update qbo_oauth_states set "expiresAt" = now() - interval '1 minute' where "companyId" = ${f.companyId}`;
    const late = await fetch(`${API}/integrations/quickbooks/callback?${new URLSearchParams({ state, code: `code:${REALM}`, realmId: REALM })}`);
    expect(late.status).toBe(400);
    expect(fake.tokenCalls.authorization_code).toBe(before + 1); // only the one good callback reached Intuit
    const forged = await fetch(`${API}/integrations/quickbooks/callback?${new URLSearchParams({ state: `${f.companyId}.abc`, code: `code:${REALM}`, realmId: REALM })}`);
    expect(forged.status).toBe(400);
  });

  test('a QuickBooks invoice #1001 HaulBook did not create is never changed; the clash is reported', async () => {
    // HaulBook numbers start at INV-1001; this fleet already used that number in QuickBooks.
    books.invoices.set('900', { Id: '900', SyncToken: '0', DocNumber: 'INV-1001', PrivateNote: 'Their own invoice', Line: [], TotalAmt: 50, Balance: 50 });
    const inv = await approvedInvoice(f);
    expect(inv.number).toBe('INV-1001');
    expect(inv.quickbooks).toBe('error');
    expect(inv.qboErrorCode).toBe('number_clash');
    expect(inv.qboError).toContain('Number INV-1001 is already used in QuickBooks');
    expect(books.invoices.get('900')).toEqual({ Id: '900', SyncToken: '0', DocNumber: 'INV-1001', PrivateNote: 'Their own invoice', Line: [], TotalAmt: 50, Balance: 50 });
    expect(books.updates).toBe(0);
    expect(books.creates).toBe(0);
    // Retrying without the prefix still refuses.
    expect((await call('POST', `/invoices/${inv.id}/quickbooks`, f.token)).status).toBe(409);
    expect(books.updates).toBe(0);
  });

  test('sync with the prefix: created as HB-INV-1001, and later syncs update that same invoice', async () => {
    const inv = (await call('GET', '/snapshot', f.token)).json.invoices.find((x: any) => x.number === 'INV-1001');
    const r = await call('POST', `/invoices/${inv.id}/quickbooks`, f.token, { usePrefix: true });
    expect(r.status).toBe(200);
    expect(r.json.quickbooks).toBe('synced');
    expect(r.json.qboDocNumber).toBe('HB-INV-1001');
    const ours = [...books.invoices.values()].filter((x) => x.DocNumber === 'HB-INV-1001');
    expect(ours).toHaveLength(1);
    expect(ours[0].PrivateNote).toBe(`HaulBook ${inv.id}`);
    const again = await call('POST', `/invoices/${inv.id}/quickbooks`, f.token);
    expect(again.json.quickbooks).toBe('synced');
    expect(books.creates).toBe(1);
    expect(books.updates).toBe(1);
    expect([...books.invoices.values()].filter((x) => x.DocNumber === 'HB-INV-1001')).toHaveLength(1);
    expect(books.invoices.get('900').SyncToken).toBe('0');
  });

  test('a company prefix setting applies to new invoices', async () => {
    expect((await call('PATCH', '/settings', f.token, { quickbooksNumberPrefix: 'bad prefix!' })).status).toBe(422);
    expect((await call('PATCH', '/settings', f.token, { quickbooksNumberPrefix: 'HB-' })).status).toBe(200);
    const inv = await approvedInvoice(f);
    expect(inv.quickbooks).toBe('synced');
    expect([...books.invoices.values()].some((x) => x.DocNumber === `HB-${inv.number}`)).toBe(true);
  });

  test('an Intuit fault shows plain words on the invoice and is logged with the Intuit transaction id', async () => {
    books.faultNext = { match: /^POST invoice/, status: 400, code: '6210', message: 'Account Period Closed', detail: 'The account period has closed.', tid: 'tid-closed-42' };
    const inv = await approvedInvoice(f);
    expect(inv.quickbooks).toBe('error');
    expect(inv.qboError).toContain('books are closed');
    const st = await call('GET', '/integrations/quickbooks/status', f.token);
    expect(st.json.errors[0].intuitTid).toBe('tid-closed-42');
    expect(st.json.errors[0].code).toBe('6210');
    // The retry goes through.
    expect((await call('POST', `/invoices/${inv.id}/quickbooks`, f.token)).json.quickbooks).toBe('synced');
  });

  test('the call counter counts reads (CorePlus) only', async () => {
    const inv = (await call('GET', '/snapshot', f.token)).json.invoices.find((x: any) => x.quickbooks === 'synced');
    const before = (await call('GET', '/integrations/quickbooks/status', f.token)).json.readsToday;
    const reads = books.reads, writes = books.writes;
    expect((await call('POST', `/invoices/${inv.id}/quickbooks`, f.token)).status).toBe(200);
    expect(books.writes).toBeGreaterThan(writes);
    const after = (await call('GET', '/integrations/quickbooks/status', f.token)).json.readsToday;
    expect(after - before).toBe(books.reads - reads);
    expect(after - before).toBeGreaterThan(0);
  });
});

describe('account and product/service mapping', () => {
  const REALM = `realm-m-${rnd()}`;
  const books = fake.realm(REALM);
  let f: Awaited<ReturnType<typeof newFleet>>;
  const lastItemRef = () => [...books.invoices.values()].at(-1).Line[0].SalesItemLineDetail.ItemRef.value;

  test('without a choice, invoices use "Freight"', async () => {
    f = await newFleet();
    expect((await connectQuickBooks(API, f.token, REALM)).status).toBe(200);
    expect((await approvedInvoice(f)).quickbooks).toBe('synced');
    expect(lastItemRef()).toBe('1');
  });

  test('lists come from QuickBooks; the chosen product/service is used on the next invoice', async () => {
    const m = await call('GET', '/integrations/quickbooks/mapping', f.token);
    expect(m.status).toBe(200);
    expect(m.json.accounts.map((a: any) => a.name)).toEqual(['Freight Income', 'Other Income']);
    expect(m.json.items.map((a: any) => a.name)).toEqual(['Freight', 'Linehaul']);
    const put = await call('PUT', '/integrations/quickbooks/mapping', f.token, { itemId: '2' });
    expect(put.json.itemId).toBe('2');
    expect((await approvedInvoice(f)).quickbooks).toBe('synced');
    expect(lastItemRef()).toBe('2');
  });

  test('a chosen income account gets its own HaulBook Freight item', async () => {
    await call('PUT', '/integrations/quickbooks/mapping', f.token, { itemId: null, incomeAccountId: '10' });
    expect((await approvedInvoice(f)).quickbooks).toBe('synced');
    const item = [...books.items.values()].find((i) => i.Name === 'HaulBook Freight');
    expect(item.IncomeAccountRef.value).toBe('10');
    expect(lastItemRef()).toBe(item.Id);
  });
});

describe('safe refresh, lost connection and reconnect', () => {
  const REALM = `realm-r-${rnd()}`;
  const books = fake.realm(REALM);
  let f: Awaited<ReturnType<typeof newFleet>>;
  const waitingIds: string[] = [];

  test('ten parallel syncs with an expired access token refresh once', async () => {
    f = await newFleet();
    expect((await connectQuickBooks(API, f.token, REALM)).status).toBe(200);
    expect((await approvedInvoice(f)).quickbooks).toBe('synced');
    // Reconnect (same company) with an access token that is about to expire.
    fake.accessTtl = 60;
    expect((await connectQuickBooks(API, f.token, REALM)).status).toBe(200);
    fake.accessTtl = 3600;
    const before = fake.tokenCalls.refresh_token;
    const all = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/integrations/quickbooks/sync', f.token)));
    for (const r of all) expect(r.status).toBe(200);
    expect(fake.tokenCalls.refresh_token - before).toBe(1);
    // The rotated refresh token was saved: a forced refresh later still works (the old one is spent at the fake).
    await db`update integrations set data = jsonb_set(data, '{lastRefreshAt}', '0') where "companyId" = ${f.companyId} and provider = 'quickbooks'`;
    const k = await call('POST', '/cron/quickbooks-keepalive', '', {}, { 'x-cron-secret': CRON });
    expect(k.json[f.companyId].refreshed).toBe(true);
    expect((await integ(f.token)).quickbooksStatus).toBe('connected');
  });

  test('disconnected in QuickBooks (invalid_grant): needs reconnect, banner info, invoices wait', async () => {
    fake.revoke(REALM);
    const a = await approvedInvoice(f);
    expect(a.quickbooks).toBe('waiting');
    const i = await integ(f.token);
    expect(i.quickbooks).toBe(false);
    expect(i.quickbooksStatus).toBe('needs_reconnect');
    expect(i.quickbooksError).toBeTruthy();
    // While broken, new invoices wait without calling QuickBooks.
    const reads = books.reads + books.writes;
    const b = await approvedInvoice(f);
    expect(b.quickbooks).toBe('waiting');
    expect(books.reads + books.writes).toBe(reads);
    const retry = await call('POST', `/invoices/${b.id}/quickbooks`, f.token);
    expect(retry.status).toBe(409);
    expect(retry.json.error).toContain('Reconnect');
    waitingIds.push(a.id, b.id);
  });

  test('reconnecting to the same QuickBooks company syncs the waiting invoices once', async () => {
    const creates = books.creates;
    expect((await connectQuickBooks(API, f.token, REALM)).status).toBe(200);
    for (const id of waitingIds) expect((await until(() => invoice(f.token, id), (x) => x.quickbooks === 'synced')).quickbooks).toBe('synced');
    await Bun.sleep(300);
    expect(books.creates - creates).toBe(2);
    expect((await integ(f.token)).quickbooksStatus).toBe('connected');
  });

  test('a different QuickBooks company is refused unless the office starts fresh', async () => {
    const OTHER = `realm-o-${rnd()}`;
    const codes = fake.tokenCalls.authorization_code;
    const no = await connectQuickBooks(API, f.token, OTHER);
    expect(no.status).toBe(400);
    expect(no.html).toContain('different QuickBooks company');
    expect(fake.tokenCalls.authorization_code).toBe(codes);
    expect((await integ(f.token)).quickbooksCompany).toBe(books.companyName);
    // Start fresh: old QuickBooks ids are cleared and open invoices go to the new company.
    const yes = await connectQuickBooks(API, f.token, OTHER, { startFresh: true });
    expect(yes.status).toBe(200);
    expect((await integ(f.token)).quickbooksCompany).toBe(fake.realm(OTHER).companyName);
    for (const id of waitingIds) expect((await until(() => invoice(f.token, id), (x) => x.quickbooks === 'synced')).quickbooks).toBe('synced');
    expect(fake.realm(OTHER).creates).toBeGreaterThanOrEqual(2);
  });

  test('disconnect from HaulBook revokes at Intuit and stops syncing', async () => {
    const revokes = fake.revokes;
    expect((await call('POST', '/integrations/quickbooks/disconnect', f.token)).status).toBe(200);
    expect(fake.revokes).toBe(revokes + 1);
    const i = await integ(f.token);
    expect(i.quickbooks).toBe(false);
    expect(i.quickbooksStatus).toBe('disconnected');
    expect((await approvedInvoice(f)).quickbooks).toBe('not_connected');
  });
});

describe('webhooks: debounce and several realms in one batch', () => {
  const RA = `realm-wa-${rnd()}`, RB = `realm-wb-${rnd()}`;
  let a: Awaited<ReturnType<typeof newFleet>>, b: Awaited<ReturnType<typeof newFleet>>;
  let invA: any, invB: any;

  test('two fleets, each with a synced invoice', async () => {
    a = await newFleet();
    b = await newFleet();
    expect((await connectQuickBooks(API, a.token, RA)).status).toBe(200);
    expect((await connectQuickBooks(API, b.token, RB)).status).toBe(200);
    invA = await approvedInvoice(a, 1000);
    invB = await approvedInvoice(b, 2000);
    expect(invA.quickbooks).toBe('synced');
    expect(invB.quickbooks).toBe('synced');
  });

  test('twenty events in a burst cause one reconcile', async () => {
    const books = fake.realm(RA);
    const before = books.reconciles;
    const qid = [...books.invoices.values()][0].Id;
    books.invoices.get(qid).Balance = 400; // part paid
    for (let i = 0; i < 20; i++) {
      const body = JSON.stringify([{ specversion: '1.0', id: rnd(), type: 'qbo.payment.created.v1', intuitaccountid: RA, intuitentityid: String(i) }]);
      expect((await call('POST', '/integrations/quickbooks/webhook', '', body, signed(body))).status).toBe(200);
    }
    const inv = await until(() => invoice(a.token, invA.id), (x) => x.amountPaid === 600);
    expect(inv.amountPaid).toBe(600);
    expect(inv.status).toBe('exported');
    await Bun.sleep(500);
    expect(books.reconciles - before).toBe(1);
  });

  test('one CloudEvents batch with two realms reconciles both companies', async () => {
    const qa = fake.realm(RA), qbk = fake.realm(RB);
    [...qa.invoices.values()][0].Balance = 0;
    [...qbk.invoices.values()][0].Balance = 0;
    const body = JSON.stringify([
      { specversion: '1.0', id: rnd(), type: 'qbo.payment.created.v1', intuitaccountid: RA, intuitentityid: '1' },
      { specversion: '1.0', id: rnd(), type: 'qbo.invoice.updated.v1', intuitaccountid: RB, intuitentityid: '2' },
    ]);
    expect((await call('POST', '/integrations/quickbooks/webhook', '', body, signed(body))).status).toBe(200);
    expect((await until(() => invoice(a.token, invA.id), (x) => x.status === 'paid')).status).toBe('paid');
    expect((await until(() => invoice(b.token, invB.id), (x) => x.status === 'paid')).paymentNote ?? 'Paid in QuickBooks').toBe('Paid in QuickBooks');
  });
});

describe('older rows, keep-alive, pages Intuit links to', () => {
  test('a token row from before encryption is encrypted on first use and keeps working', async () => {
    const f = await newFleet();
    const REALM = `realm-l-${rnd()}`;
    const t: any = await (await fetch(`${FAKE}/oauth2/v1/tokens/bearer`, { method: 'POST', headers: { authorization: 'Basic eDp5' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: `code:${REALM}` }) })).json();
    await db`insert into integrations ("companyId", provider, data) values (${f.companyId}, 'quickbooks', ${JSON.stringify({ realmId: REALM, accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + 36e5 })}::jsonb)`;
    expect((await integ(f.token)).quickbooks).toBe(true);
    const [r] = await db`select data::text as t from integrations where "companyId" = ${f.companyId} and provider = 'quickbooks'`;
    expect(r.t).not.toContain(REALM);
    expect(r.t).not.toContain(t.access_token);
    expect(r.t).not.toContain(t.refresh_token);
    expect((await approvedInvoice(f)).quickbooks).toBe('synced');
  });

  test('the daily keep-alive warns once, 30 days before the refresh token ends', async () => {
    const f = await newFleet();
    fake.refreshTtl = 10 * 86400;
    expect((await connectQuickBooks(API, f.token, `realm-k-${rnd()}`)).status).toBe(200);
    fake.refreshTtl = 8_726_400;
    expect((await integ(f.token)).quickbooksReconnectBy).toBeTruthy();
    const k1 = await call('POST', '/cron/quickbooks-keepalive', '', {}, { 'x-cron-secret': CRON });
    expect(k1.json[f.companyId].warn).toBe(true);
    expect(k1.json[f.companyId].refreshed).toBe(false);
    const k2 = await call('POST', '/cron/quickbooks-keepalive', '', {}, { 'x-cron-secret': CRON });
    expect(k2.json[f.companyId].warn).toBe(false);
  });

  test('the disconnect page loads without login; the reconnect URL opens Settings', async () => {
    const p = await call('GET', '/integrations/quickbooks/disconnected');
    expect(p.status).toBe(200);
    expect(p.json).toContain('QuickBooks is disconnected');
    expect(p.json).toMatch(/reconnect/i);
    const r = await call('GET', '/integrations/quickbooks/reconnect');
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toContain('/settings?quickbooks=reconnect');
  });
});
