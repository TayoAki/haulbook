// Books phase 2b (plan 17): bills and A/P, invoice credit memos and short-pay write-offs, driver advances and escrow,
// and cash-basis reports. Books Check must tie out after every step.
// Run against a live server like books.test.ts: API_URL, SETUP_KEY, DATABASE_URL, PLATFORM_ADMIN_TOKEN (scripts/test-env.sh).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { allocate, cashTransform } from '../src/books-cash';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const ADMIN = Bun.env.PLATFORM_ADMIN_TOKEN ?? 'admin-test';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_fint');
afterAll(async () => { await db.close(); });

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
const rnd = () => Math.random().toString(36).slice(2, 8);
const ymd = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);
const ago = (n: number) => ymd(new Date(Date.now() - n * 864e5));
const TODAY = ago(0);

interface Co { office: string; companyId: string; acct: Record<string, string>; truckId: string; driverId: string; loadId: string }

async function company(label: string): Promise<Co> {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `${label} ${rnd()} (safe to delete)`, name: 'Owner', email: `pay-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  const office = r.json.token;
  const companyId = (await db`select "companyId" from users where id = ${r.json.user.id}`)[0].companyId;
  expect((await call('PATCH', `/admin/companies/${companyId}/books-beta`, '', { on: true }, { 'x-admin-token': ADMIN })).status).toBe(200);
  const acct: Record<string, string> = {};
  for (const a of (await call('GET', '/books/accounts', office)).json.accounts) acct[a.code] = a.id;
  const truckId = (await call('POST', '/trucks', office, { unit: `T${rnd()}` })).json.id;
  const d = await call('POST', '/drivers', office, { name: `Driver ${rnd()}`, phone: `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`, pin: '654321' });
  expect(d.status).toBe(201);
  const l = await call('POST', '/loads', office, { loadNumber: `P-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: new Date(Date.now() - 12 * 864e5).toISOString(), deliveryAt: new Date(Date.now() - 11 * 864e5).toISOString(), rate: 1000, driverId: d.json.id });
  expect(l.status).toBe(201);
  await db`update loads set "truckId" = ${truckId} where id = ${l.json.id}`;
  return { office, companyId, acct, truckId, driverId: d.json.id, loadId: l.json.id };
}

async function tb(co: Co, basis = 'accrual') {
  const r = await call('GET', `/books/reports/trial-balance?basis=${basis}`, co.office);
  expect(r.status).toBe(200);
  expect(r.json.balanced).toBe(true);
  const by = new Map<string, number>();
  for (const x of r.json.rows) by.set(x.code, x.debitCents - x.creditCents);
  return by;
}
async function checksOk(co: Co) {
  const r = await call('GET', '/books/reports/checks', co.office);
  expect(r.status).toBe(200);
  expect(r.json.unbalancedEntries).toBe(0);
  for (const row of r.json.rows) expect({ key: row.key, diff: row.differenceCents }).toEqual({ key: row.key, diff: 0 });
  return r.json;
}
async function invoice(co: Co, f: { total: number; lines?: unknown[]; billedTo?: string; sentAt?: Date; loadId?: string; createdAt?: Date }) {
  const id = `inv_t${rnd()}${rnd()}`;
  await db`insert into invoices (id, "companyId", number, "loadId", lines, total, status, "sentAt", "billedTo", "createdAt")
    values (${id}, ${co.companyId}, ${`INV-${rnd()}`}, ${f.loadId ?? co.loadId}, ${JSON.stringify(f.lines ?? [{ kind: 'linehaul', amount: f.total }])}::jsonb,
      ${f.total}, 'sent', ${f.sentAt ?? new Date(Date.now() - 5 * 864e5)}, ${f.billedTo ?? 'broker'}, ${f.createdAt ?? new Date(Date.now() - 6 * 864e5)})`;
  return id;
}
const entryOf = async (sourceKey: string) => (await db`select id from books_entries where "sourceKey" = ${sourceKey}`)[0]?.id as string;

// ---------------------------------------------------------------- pure

describe('cash-basis arithmetic', () => {
  test('allocate splits exactly, by largest remainder', () => {
    expect(allocate([-1000, -200], -600, -1200)).toEqual([-500, -100]);
    expect(allocate([-100, -100, -100], -100, -300)).toEqual([-34, -33, -33]);
    expect(allocate([-100, -100, -100], -300, -300)).toEqual([-100, -100, -100]);
    expect(allocate([500, -200], 0, 300)).toEqual([0, 0]);
  });
  test('a document paid in two parts recognizes exactly its amounts', () => {
    const e = (id: string, date: string, source: string, sourceKey: string | null, seq: number) => ({ id, date, source, sourceKey, reversesId: null, seq });
    const l = (entryId: string, accountId: string, purpose: string | null, amountCents: number) => ({ entryId, accountId, purpose, amountCents, truckId: null, loadId: null, driverId: null, docKey: null });
    const out = cashTransform(
      [e('i', '2026-01-01', 'sync', 'invoice:X', 1), e('p1', '2026-01-10', 'sync', 'paid:X', 2), e('p2', '2026-02-10', 'sync', 'paid:X', 3)],
      [l('i', 'ar', 'ar', 1001), l('i', 'lh', 'linehaul', -667), l('i', 'acc', 'accessorial', -334),
        l('p1', 'bank', 'bank', 500), l('p1', 'ar', 'ar', -500), l('p2', 'bank', 'bank', 501), l('p2', 'ar', 'ar', -501)]);
    const sum = (acct: string, month?: string) => out.filter((x) => x.accountId === acct && (!month || x.date.startsWith(month))).reduce((s, x) => s + x.amountCents, 0);
    expect(sum('ar')).toBe(0);
    expect(sum('lh')).toBe(-667);
    expect(sum('acc')).toBe(-334);
    expect(sum('lh', '2026-01') + sum('acc', '2026-01')).toBe(-500);
    expect(out.reduce((s, x) => s + x.amountCents, 0)).toBe(0);
  });
});

// ---------------------------------------------------------------- bills

describe('vendors, bills and bill payments', () => {
  let co: Co, bill = '', partial = '', card = '';
  beforeAll(async () => { co = await company('Bills'); });

  test('a bill from a new vendor: expenses up, A/P owed, due on the vendor terms', async () => {
    const r = await call('POST', '/books/bills', co.office, { vendor: 'Peterbilt of Dallas', termsDays: 30, number: 'PB-100', date: ago(10), memo: 'Brake job',
      lines: [{ accountId: co.acct['5400'], amount: 1200, truckId: co.truckId }, { accountId: co.acct['5300'], amount: 50 }] });
    expect(r.status).toBe(201);
    bill = r.json.id;
    expect(r.json.totalCents).toBe(125000);
    expect(r.json.dueDate).toBe(ymd(new Date(Date.parse(`${ago(10)}T12:00:00Z`) + 30 * 864e5)));
    const by = await tb(co);
    expect(by.get('5400')).toBe(120000);
    expect(by.get('2000')).toBe(-125000);
    // The same vendor by any spelling of case; the same bill number is refused.
    expect((await call('POST', '/books/bills', co.office, { vendor: 'PETERBILT OF DALLAS', number: 'pb-100', date: ago(9), lines: [{ accountId: co.acct['5400'], amount: 10 }] })).status).toBe(409);
    expect((await call('GET', '/books/vendors', co.office)).json.vendors).toEqual([expect.objectContaining({ name: 'Peterbilt of Dallas', termsDays: 30, owedCents: 125000 })]);
    await checksOk(co);
  });

  test('guards: control and register accounts, empty lines, a due date before the bill', async () => {
    const base = { vendor: 'Love’s', date: ago(5) };
    expect((await call('POST', '/books/bills', co.office, { ...base, lines: [{ accountId: co.acct['1100'], amount: 10 }] })).status).toBe(422);
    expect((await call('POST', '/books/bills', co.office, { ...base, lines: [{ accountId: co.acct['1200'], amount: 10 }] })).status).toBe(422);
    expect((await call('POST', '/books/bills', co.office, { ...base, lines: [{ accountId: co.acct['1000'], amount: 10 }] })).status).toBe(422);
    expect((await call('POST', '/books/bills', co.office, { ...base, lines: [] })).status).toBe(400);
    expect((await call('POST', '/books/bills', co.office, { ...base, dueDate: ago(6), lines: [{ accountId: co.acct['5100'], amount: 10 }] })).status).toBe(400);
    // The ledger's own reverse refuses a bill: it is voided from Bills.
    expect((await call('POST', `/books/entries/${await entryOf(`bill:${bill}`)}/reverse`, co.office, {})).status).toBe(409);
  });

  test('paid in two parts, from checking then by card; never more than is owed', async () => {
    const p1 = await call('POST', '/books/bill-payments', co.office, { date: ago(4), fundingAccountId: co.acct['1000'], reference: 'Check 1001', bills: [{ billId: bill, amount: 500 }] });
    expect(p1.status).toBe(201);
    partial = p1.json.id;
    let b = (await call('GET', '/books/bills?status=open', co.office)).json.bills.find((x: any) => x.id === bill);
    expect(b).toMatchObject({ status: 'partial', paidCents: 50000, openCents: 75000 });
    expect((await call('POST', '/books/bill-payments', co.office, { date: ago(3), fundingAccountId: co.acct['2200'], bills: [{ billId: bill, amount: 750.01 }] })).status).toBe(409);
    expect((await call('POST', '/books/bill-payments', co.office, { date: ago(3), fundingAccountId: co.acct['5400'], bills: [{ billId: bill, amount: 10 }] })).status).toBe(400);
    const p2 = await call('POST', '/books/bill-payments', co.office, { date: ago(3), fundingAccountId: co.acct['2200'], bills: [{ billId: bill, amount: 750 }] });
    expect(p2.status).toBe(201);
    card = p2.json.id;
    b = (await call('GET', '/books/bills?status=all', co.office)).json.bills.find((x: any) => x.id === bill);
    expect(b).toMatchObject({ status: 'paid', openCents: 0 });
    const by = await tb(co);
    expect(by.get('2000') ?? 0).toBe(0);
    expect(by.get('1000')).toBe(-50000);
    expect(by.get('2200')).toBe(-75000);
    await checksOk(co);
  });

  test('void: a paid bill is refused; voiding a payment reopens the bill', async () => {
    expect((await call('POST', `/books/bills/${bill}/void`, co.office)).status).toBe(409);
    expect((await call('POST', `/books/bill-payments/${card}/void`, co.office)).status).toBe(200);
    expect((await call('POST', `/books/bill-payments/${card}/void`, co.office)).status).toBe(409);
    const b = (await call('GET', '/books/bills?status=open', co.office)).json.bills.find((x: any) => x.id === bill);
    expect(b).toMatchObject({ status: 'partial', openCents: 75000 });
    expect((await tb(co)).get('2200') ?? 0).toBe(0);
    await checksOk(co);
    const pays = (await call('GET', '/books/bill-payments', co.office)).json.payments;
    expect(pays.find((p: any) => p.id === partial)).toMatchObject({ voided: false, totalCents: 50000, bills: [{ billId: bill, amountCents: 50000, number: 'PB-100' }] });
  });

  test('A/P aging buckets by days past due; one payment can’t pay two vendors', async () => {
    const old = await call('POST', '/books/bills', co.office, { vendor: 'TA Truck Service', date: ago(80), dueDate: ago(50), lines: [{ accountId: co.acct['5400'], amount: 300 }] });
    expect(old.status).toBe(201);
    const a = (await call('GET', '/books/ap-aging', co.office)).json;
    expect(a.totalCents).toBe(75000 + 30000);
    expect(a.buckets['31-60']).toBe(30000);
    expect(a.vendors.map((v: any) => v.vendor)).toEqual(['Peterbilt of Dallas', 'TA Truck Service']);
    // As of 60 days ago, only the old bill existed, and it was not due yet.
    expect((await call('GET', `/books/ap-aging?asOf=${ago(60)}`, co.office)).json).toMatchObject({ totalCents: 30000, buckets: { current: 30000 } });
    expect((await call('POST', '/books/bill-payments', co.office, { date: TODAY, fundingAccountId: co.acct['1000'], bills: [{ billId: bill, amount: 1 }, { billId: old.json.id, amount: 1 }] })).status).toBe(400);
    // A bill with nothing paid voids cleanly.
    expect((await call('POST', `/books/bills/${old.json.id}/void`, co.office)).status).toBe(200);
    expect((await call('GET', '/books/ap-aging', co.office)).json.totalCents).toBe(75000);
    await checksOk(co);
  });
});

// ---------------------------------------------------------------- receivables

describe('credit memos and short-pay write-offs', () => {
  let co: Co, short = '', disputed = '', first = '';
  beforeAll(async () => { co = await company('Receivables'); });

  test('a broker short pay is written off: A/R cleared, bad debt booked, collections stops chasing it', async () => {
    short = await invoice(co, { total: 1000 });
    expect((await call('POST', `/invoices/${short}/paid`, co.office, { amount: 900 })).status).toBe(200);
    const list = (await call('GET', '/books/receivables', co.office)).json.invoices;
    expect(list.find((i: any) => i.id === short)).toMatchObject({ openCents: 10000, paidCents: 90000, totalCents: 100000 });
    const chased = async () => (await call('GET', '/collections', co.office)).json.brokers.flatMap((b: any) => b.invoices).find((i: any) => i.id === short);
    expect((await chased())?.balance).toBe(100);
    expect((await call('POST', `/books/receivables/${short}/adjust`, co.office, { kind: 'write-off', amount: 100.01 })).status).toBe(409);
    expect((await call('POST', `/books/receivables/${short}/adjust`, co.office, { kind: 'write-off', accountId: co.acct['4000'] })).status).toBe(400);
    const w = await call('POST', `/books/receivables/${short}/adjust`, co.office, { kind: 'write-off', reason: 'Broker deducted a late fee' });
    expect(w.status).toBe(201);
    expect(w.json).toMatchObject({ amountCents: 10000, openCents: 0 });
    const by = await tb(co);
    expect(by.get('1100') ?? 0).toBe(0);
    expect(by.get('6200')).toBe(10000);
    expect(await chased()).toBeUndefined();
    expect((await call('POST', `/books/receivables/${short}/adjust`, co.office, { kind: 'write-off' })).status).toBe(409);
    await checksOk(co);
  });

  test('a credit memo lowers what is owed and the revenue it came from; it needs a reason; void restores it', async () => {
    disputed = await invoice(co, { total: 2150, lines: [{ kind: 'linehaul', amount: 2000 }, { kind: 'accessorial', amount: 150 }] });
    expect((await call('POST', `/books/receivables/${disputed}/adjust`, co.office, { kind: 'credit', amount: 150, accountId: co.acct['4100'] })).status).toBe(400);
    const c = await call('POST', `/books/receivables/${disputed}/adjust`, co.office, { kind: 'credit', amount: 150, accountId: co.acct['4100'], reason: 'Detention refused' });
    expect(c.status).toBe(201);
    let by = await tb(co);
    expect(by.get('4100') ?? 0).toBe(0);
    expect(by.get('1100')).toBe(200000);
    await checksOk(co);
    expect((await call('POST', `/books/entries/${await entryOf(`credit:${c.json.id}`)}/reverse`, co.office, {})).status).toBe(409);
    expect((await call('POST', `/books/adjustments/${c.json.id}/void`, co.office)).status).toBe(200);
    by = await tb(co);
    expect(by.get('4100')).toBe(-15000);
    expect(by.get('1100')).toBe(215000);
    await checksOk(co);
  });

  test('a rebilled load is flagged, and the first invoice credited in full', async () => {
    first = disputed;
    const again = await invoice(co, { total: 2150, lines: [{ kind: 'linehaul', amount: 2150 }], createdAt: new Date(Date.now() - 2 * 864e5) });
    let list = (await call('GET', '/books/receivables', co.office)).json.invoices;
    const number = (await db`select number from invoices where id = ${again}`)[0].number;
    expect(list.find((i: any) => i.id === first).rebilledAs).toBe(number);
    const c = await call('POST', `/books/receivables/${first}/adjust`, co.office, { kind: 'credit', reason: `Rebilled as ${number}` });
    expect(c.status).toBe(201);
    expect(c.json.amountCents).toBe(215000);
    list = (await call('GET', '/books/receivables', co.office)).json.invoices;
    expect(list.some((i: any) => i.id === first)).toBe(false);
    expect((await tb(co)).get('1100')).toBe(215000);
    await checksOk(co);
  });

  test('a factored invoice has no A/R left to correct', async () => {
    const f = await invoice(co, { total: 1500, billedTo: 'factor' });
    await db`update invoices set "fundedAt" = now(), "fundedAmount" = 1455, "fundedFee" = 45 where id = ${f}`;
    const r = await call('POST', `/books/receivables/${f}/adjust`, co.office, { kind: 'write-off', amount: 10 });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/factor funded/);
    await checksOk(co);
  });
});

// ---------------------------------------------------------------- driver money

describe('driver advances and escrow', () => {
  let co: Co, express = '';
  beforeAll(async () => { co = await company('Drivers'); });

  test('an advance recorded in HaulBook posts its payout; it is taken back on the statement', async () => {
    const d = await call('POST', `/drivers/${co.driverId}/deductions`, co.office, { kind: 'advance', amount: 300, note: 'Cash at Dallas yard' });
    expect(d.status).toBe(201);
    let by = await tb(co);
    expect(by.get('1200')).toBe(30000);
    expect(by.get('1000')).toBe(-30000);
    await checksOk(co);
    const sid = `stl_t${rnd()}`;
    await db`insert into settlements (id, "companyId", "driverId", number, "periodStart", "periodEnd", status, lines, gross, deductions, net, "approvedAt")
      values (${sid}, ${co.companyId}, ${co.driverId}, ${`S-${rnd()}`}, ${TODAY}, ${TODAY}, 'approved',
        ${JSON.stringify([{ key: 'x', kind: 'extra', label: 'Pay', amount: 1000 }, { key: `ded:${d.json.id}`, kind: 'deduction', label: 'Advance', amount: -300, deductionId: d.json.id }])}::jsonb, 1000, 300, 700, now())`;
    await db`update deductions set "settlementId" = ${sid} where id = ${d.json.id}`;
    by = await tb(co);
    expect(by.get('1200') ?? 0).toBe(0);
    await checksOk(co);
    const dm = (await call('GET', '/books/drivers', co.office)).json.drivers.find((x: any) => x.driverId === co.driverId);
    expect(dm.advancesCents).toBe(0);
    expect(dm.advances[0]).toMatchObject({ amountCents: 30000, takenBack: expect.stringMatching(/^Statement #/), paidFrom: '1000 · Operating checking' });
  });

  test('an express code from the fuel card: given from Books, then moved to checking', async () => {
    const g = await call('POST', '/books/advances', co.office, { driverId: co.driverId, amount: 200, accountId: co.acct['2200'], note: 'Express code', date: ago(2) });
    expect(g.status).toBe(201);
    express = g.json.id;
    let by = await tb(co);
    expect(by.get('1200')).toBe(20000);
    expect(by.get('2200')).toBe(-20000);
    expect((await db`select date::text as date from books_entries where "sourceKey" = ${`advance:${express}`}`)[0].date).toBe(ago(2));
    expect((await call('POST', '/books/advances', co.office, { driverId: co.driverId, amount: 50, accountId: co.acct['5100'] })).status).toBe(400);
    expect((await call('PATCH', `/books/advances/${express}`, co.office, { accountId: co.acct['1000'] })).status).toBe(200);
    by = await tb(co);
    expect(by.get('2200') ?? 0).toBe(0);
    expect(by.get('1000')).toBe(-50000);
    await checksOk(co);
    // Driver advances is HaulBook's now: expenses and journals can't post to it.
    expect((await call('POST', '/books/expenses', co.office, { date: TODAY, payee: 'Driver', fundingAccountId: co.acct['1000'], lines: [{ accountId: co.acct['1200'], amount: 10 }] })).status).toBe(422);
    expect((await call('POST', '/books/journal', co.office, { date: TODAY, lines: [{ accountId: co.acct['1200'], debit: 10 }, { accountId: co.acct['1000'], credit: 10 }] })).status).toBe(422);
  });

  test('a bank line added as an advance is matched to its payout, which then can’t move', async () => {
    const csv = `Date,Description,Amount\n${ago(1)},COMDATA EXPRESS 778,-125.00\n`;
    expect((await call('POST', '/books/bank/import', co.office, { accountId: co.acct['1000'], text: csv, filename: 's.csv' })).status).toBe(201);
    const line = (await call('GET', `/books/bank/${co.acct['1000']}/lines`, co.office)).json.lines.find((l: any) => l.description === 'COMDATA EXPRESS 778');
    const r = await call('POST', `/books/bank/lines/${line.id}/advance`, co.office, { driverId: co.driverId });
    expect(r.status).toBe(200);
    expect(r.json.state).toBe('matched');
    const dm = (await call('GET', '/books/drivers', co.office)).json.drivers.find((x: any) => x.driverId === co.driverId);
    expect(dm.advancesCents).toBe(20000 + 12500);
    expect(dm.advances.find((a: any) => a.id === r.json.advanceId)).toMatchObject({ locked: true, date: ago(1), note: 'COMDATA EXPRESS 778' });
    expect((await call('PATCH', `/books/advances/${r.json.advanceId}`, co.office, { accountId: co.acct['2200'] })).status).toBe(409);
    await checksOk(co);
  });

  test('escrow returned on the next statement comes out of escrow held, not driver pay; escrow applied is other income', async () => {
    const esc = `ded_t${rnd()}`;
    await db`insert into deductions (id, "companyId", "driverId", kind, amount) values (${esc}, ${co.companyId}, ${co.driverId}, 'escrow', 400)`;
    const s1 = `stl_t${rnd()}`;
    await db`insert into settlements (id, "companyId", "driverId", number, "periodStart", "periodEnd", status, lines, gross, deductions, net, "approvedAt")
      values (${s1}, ${co.companyId}, ${co.driverId}, ${`S-${rnd()}`}, ${'2026-01-05'}, ${'2026-01-11'}, 'approved',
        ${JSON.stringify([{ key: 'p', kind: 'extra', label: 'Pay', amount: 1000 }, { key: `ded:${esc}`, kind: 'deduction', label: 'Escrow', amount: -400, deductionId: esc }])}::jsonb, 1000, 400, 600, now())`;
    await db`insert into escrow_ledger (id, "companyId", "driverId", amount, kind, "settlementId", note) values (${`esc_t${rnd()}`}, ${co.companyId}, ${co.driverId}, 400, 'deposit', ${s1}, 'test')`;
    let by = await tb(co);
    expect(by.get('2150')).toBe(-40000);
    const pay = by.get('5010')!;
    await checksOk(co);
    // Apply $100 of escrow to a damage charge, then return the rest.
    expect((await call('POST', `/drivers/${co.driverId}/escrow`, co.office, { kind: 'withdrawal', amount: 100, note: 'Broken mirror' })).status).toBe(200);
    by = await tb(co);
    expect(by.get('2150')).toBe(-30000);
    expect(by.get('4900')).toBe(-10000);
    expect((await call('POST', `/drivers/${co.driverId}/escrow`, co.office, { kind: 'return' })).status).toBe(200);
    const ret = (await db`select id, amount, source from deductions where "driverId" = ${co.driverId} and kind = 'adjustment' order by "createdAt" desc limit 1`)[0];
    expect(ret.source).toBe('escrow');
    // Not paid out yet: Books still holds it, and the check knows the return is pending.
    expect((await tb(co)).get('2150')).toBe(-30000);
    await checksOk(co);
    const s2 = `stl_t${rnd()}`;
    await db`insert into settlements (id, "companyId", "driverId", number, "periodStart", "periodEnd", status, lines, gross, net, "approvedAt")
      values (${s2}, ${co.companyId}, ${co.driverId}, ${`S-${rnd()}`}, ${'2026-01-12'}, ${'2026-01-18'}, 'approved',
        ${JSON.stringify([{ key: `ded:${ret.id}`, kind: 'adjustment', label: 'Adjustment', amount: 300, deductionId: ret.id }])}::jsonb, 300, 300, now())`;
    await db`update deductions set "settlementId" = ${s2} where id = ${ret.id}`;
    by = await tb(co);
    expect(by.get('2150') ?? 0).toBe(0);
    expect(by.get('5010')).toBe(pay);
    await checksOk(co);
    const dm = (await call('GET', '/books/drivers', co.office)).json.drivers.find((x: any) => x.driverId === co.driverId);
    expect(dm).toMatchObject({ escrowHeldCents: 0, escrowRecordsCents: 0 });
  });
});

// ---------------------------------------------------------------- bank: pay a bill

describe('paying a bill from the bank review', () => {
  let co: Co;
  beforeAll(async () => { co = await company('Bank bills'); });

  test('a money-out line equal to an open bill offers it, pays it and is matched', async () => {
    const b = await call('POST', '/books/bills', co.office, { vendor: 'Acme Tire', number: 'A-77', date: ago(20), lines: [{ accountId: co.acct['5400'], amount: 612.4, truckId: co.truckId }] });
    expect(b.status).toBe(201);
    const csv = `Date,Description,Amount\n${ago(2)},CHECK 1044 ACME TIRE,-612.40\n${ago(2)},DEPOSIT,612.40\n`;
    expect((await call('POST', '/books/bank/import', co.office, { accountId: co.acct['1000'], text: csv, filename: 's.csv' })).status).toBe(201);
    const lines = (await call('GET', `/books/bank/${co.acct['1000']}/lines`, co.office)).json.lines;
    const out = lines.find((l: any) => l.amountCents === -61240), inn = lines.find((l: any) => l.amountCents === 61240);
    expect(out.bills).toEqual([expect.objectContaining({ billId: b.json.id, vendor: 'Acme Tire', number: 'A-77', openCents: 61240 })]);
    expect(inn.bills).toBeUndefined();
    expect((await call('POST', `/books/bank/lines/${inn.id}/pay-bill`, co.office, { billId: b.json.id })).status).toBe(400);
    const r = await call('POST', `/books/bank/lines/${out.id}/pay-bill`, co.office, { billId: b.json.id });
    expect(r.status).toBe(200);
    expect(r.json.state).toBe('matched');
    const bill = (await call('GET', '/books/bills?status=all', co.office)).json.bills.find((x: any) => x.id === b.json.id);
    expect(bill.status).toBe('paid');
    // Matched, so the payment can't be voided until the match is undone.
    expect((await call('POST', `/books/bill-payments/${r.json.paymentId}/void`, co.office)).status).toBe(409);
    expect((await call('POST', `/books/bank/lines/${out.id}/undo`, co.office)).status).toBe(200);
    expect((await call('POST', `/books/bill-payments/${r.json.paymentId}/void`, co.office)).status).toBe(200);
    await checksOk(co);
  });
});

// ---------------------------------------------------------------- cash basis

describe('cash basis', () => {
  let co: Co;
  beforeAll(async () => { co = await company('Cash'); });
  const pl = async (basis: string, by = '') => {
    const r = await call('GET', `/books/reports/profit-loss?from=2000-01-01&basis=${basis}${by ? `&by=${by}` : ''}`, co.office);
    expect(r.status).toBe(200);
    const m = new Map<string, number>();
    for (const a of [...r.json.income, ...r.json.expense]) m.set(a.code, a.cents);
    return { m, net: r.json.netCents as number, groups: r.json.groups };
  };

  test('income counts when paid, in the invoice’s own mix; factoring counts the advance and fee, then the reserve', async () => {
    const a = await invoice(co, { total: 1200, lines: [{ kind: 'linehaul', amount: 1000 }, { kind: 'accessorial', amount: 200 }] });
    await invoice(co, { total: 700 }); // sent, never paid: no cash income
    expect((await call('POST', `/invoices/${a}/paid`, co.office, { amount: 600 })).status).toBe(200);
    let c = await pl('cash');
    expect(c.m.get('4000')).toBe(50000);
    expect(c.m.get('4100')).toBe(10000);
    const acc = await pl('accrual');
    expect(acc.m.get('4000')).toBe(170000);
    expect((await call('POST', `/invoices/${a}/paid`, co.office, { amount: 1200 })).status).toBe(200);
    c = await pl('cash');
    expect(c.m.get('4000')).toBe(100000);
    expect(c.m.get('4100')).toBe(20000);
    const f = await invoice(co, { total: 2000, billedTo: 'factor' });
    await db`update invoices set "fundedAt" = now(), "fundedAmount" = 1900, "fundedFee" = 60 where id = ${f}`;
    c = await pl('cash');
    expect(c.m.get('4000')).toBe(100000 + 196000);
    expect(c.m.get('6000')).toBe(6000);
    await db`update invoices set status = 'paid', "paidAt" = now() where id = ${f}`;
    c = await pl('cash');
    expect(c.m.get('4000')).toBe(100000 + 200000);
    await checksOk(co);
  });

  test('bills count when paid; write-offs never show; credit memos keep the mix exact', async () => {
    const b = await call('POST', '/books/bills', co.office, { vendor: 'Shop', date: ago(6), lines: [{ accountId: co.acct['5400'], amount: 300, truckId: co.truckId }] });
    expect((await call('POST', '/books/bill-payments', co.office, { date: ago(5), fundingAccountId: co.acct['1000'], bills: [{ billId: b.json.id, amount: 100 }] })).status).toBe(201);
    let c = await pl('cash');
    expect(c.m.get('5400')).toBe(10000);
    expect((await pl('accrual')).m.get('5400')).toBe(30000);

    const before = (await pl('cash')).m.get('4000')!;
    const d = await invoice(co, { total: 500 });
    expect((await call('POST', `/invoices/${d}/paid`, co.office, { amount: 450 })).status).toBe(200);
    expect((await call('POST', `/books/receivables/${d}/adjust`, co.office, { kind: 'write-off' })).status).toBe(201);
    c = await pl('cash');
    expect(c.m.get('4000')).toBe(before + 45000);
    expect(c.m.has('6200')).toBe(false);
    expect((await pl('accrual')).m.get('6200')).toBe(5000);

    const e = await invoice(co, { total: 1200, lines: [{ kind: 'linehaul', amount: 1000 }, { kind: 'accessorial', amount: 200 }] });
    expect((await call('POST', `/books/receivables/${e}/adjust`, co.office, { kind: 'credit', amount: 200, accountId: co.acct['4100'], reason: 'Detention refused' })).status).toBe(201);
    expect((await call('POST', `/invoices/${e}/paid`, co.office, { amount: 1000 })).status).toBe(200);
    c = await pl('cash');
    expect(c.m.get('4000')).toBe(before + 45000 + 100000);
    expect(c.m.get('4100')).toBe(20000); // only invoice A's detention
    await checksOk(co);
  });

  test('driver pay counts when the settlement is paid; by truck and the balance sheet work on cash too', async () => {
    const sid = `stl_t${rnd()}`;
    await db`insert into settlements (id, "companyId", "driverId", number, "periodStart", "periodEnd", status, lines, gross, net, "approvedAt")
      values (${sid}, ${co.companyId}, ${co.driverId}, ${`S-${rnd()}`}, ${TODAY}, ${TODAY}, 'approved',
        ${JSON.stringify([{ key: `load:${co.loadId}`, kind: 'load', label: 'Load pay', amount: 400, loadId: co.loadId }])}::jsonb, 400, 400, now())`;
    expect((await pl('cash')).m.has('5010')).toBe(false);
    await db`update settlements set status = 'paid', "paidAt" = now() where id = ${sid}`;
    const c = await pl('cash', 'truck');
    expect(c.m.get('5010')).toBe(40000);
    const truck = c.groups.find((g: any) => g.key === co.truckId);
    expect(truck.expenseCents).toBe(10000 + 40000 + 6000); // the repair paid so far, the driver pay and the factoring fee on this truck's loads
    const bs = (await call('GET', '/books/reports/balance-sheet?basis=cash', co.office)).json;
    expect(bs.basis).toBe('cash');
    expect(bs.balanced).toBe(true);
    const codes = [...bs.assets, ...bs.liabilities].map((a: any) => a.code);
    expect(codes).not.toContain('1100');
    expect(codes).not.toContain('2000');
    expect(codes).not.toContain('1150');
    const cashTb = await tb(co, 'cash');
    expect(cashTb.get('1000')).toBe((await tb(co)).get('1000'));
    expect(bs.earningsCents).toBe((await pl('cash')).net);
    expect((await call('GET', '/books/reports/profit-loss?basis=weird', co.office)).status).toBe(400);
    await checksOk(co);
  });
});
