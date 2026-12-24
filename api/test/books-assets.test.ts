// Books phase 3 (plan 17): trucks and trailers as fixed assets with depreciation, equipment loans, HVUT, 1099 totals
// and the tax worksheet. Books Check must tie out after every step.
// Run against a live server like books.test.ts: API_URL, SETUP_KEY, DATABASE_URL, PLATFORM_ADMIN_TOKEN (scripts/test-env.sh).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { MACRS, postedMonths, schedule, scheduledThrough, type AssetRow } from '../src/books-depreciation';
import { amortize, levelPayment, monthInterest } from '../src/books-loans';
import { hvutDue, hvutTax, threshold1099 } from '../src/books-tax';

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
  return { status: res.status, json, text };
}
const rnd = () => Math.random().toString(36).slice(2, 8);
const ymd = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);
const TODAY = ymd(new Date());
const YEAR = Number(TODAY.slice(0, 4));
/** The first day of the month `n` months before this one. */
const monthsAgo = (n: number) => new Date(Date.UTC(YEAR, Number(TODAY.slice(5, 7)) - 1 - n, 1)).toISOString().slice(0, 10);

let office = '', companyId = '', truckId = '', driverId = '', loadId = '';
const acct: Record<string, string> = {};

async function tb() {
  const r = await call('GET', '/books/reports/trial-balance', office);
  expect(r.status).toBe(200);
  expect(r.json.balanced).toBe(true);
  const by = new Map<string, number>();
  for (const x of r.json.rows) by.set(x.code, x.debitCents - x.creditCents);
  return by;
}
async function checksOk() {
  const r = await call('GET', '/books/reports/checks', office);
  expect(r.status).toBe(200);
  expect(r.json.unbalancedEntries).toBe(0);
  for (const row of r.json.rows) expect({ key: row.key, diff: row.differenceCents }).toEqual({ key: row.key, diff: 0 });
}
const asset = async (id: string) => (await call('GET', '/books/assets', office)).json.assets.find((a: any) => a.id === id);
const loan = async (id: string) => (await call('GET', '/books/loans', office)).json.loans.find((l: any) => l.id === id);
/** What the schedule says the sync has posted by today for terms like these. */
const expectedPosted = (t: Partial<AssetRow>) => postedMonths({ id: 'x', name: 'x', kind: 'truck', truckId: null, salvageCents: 0, lifeMonths: 0, openingDate: null, priorCents: 0,
  disposedOn: null, proceedsCents: null, voided: false, loanId: null, entryId: '', disposalEntryId: null, ...t } as AssetRow, TODAY).reduce((s, p) => s + p.cents, 0);

beforeAll(async () => {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Assets ${rnd()} (safe to delete)`, name: 'Owner', email: `assets-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  office = r.json.token;
  companyId = (await db`select "companyId" from users where id = ${r.json.user.id}`)[0].companyId;
  expect((await call('PATCH', `/admin/companies/${companyId}/books-beta`, '', { on: true }, { 'x-admin-token': ADMIN })).status).toBe(200);
  for (const a of (await call('GET', '/books/accounts', office)).json.accounts) acct[a.code] = a.id;
  truckId = (await call('POST', '/trucks', office, { unit: `T${rnd()}` })).json.id;
  await db`update trucks set "grossWeightKg" = 36287 where id = ${truckId}`; // 80,000 lb
  const d = await call('POST', '/drivers', office, { name: `Driver ${rnd()}`, phone: `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`, pin: '654321' });
  driverId = d.json.id;
  const l = await call('POST', '/loads', office, { loadNumber: `A-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: new Date(Date.now() - 6 * 864e5).toISOString(), deliveryAt: new Date(Date.now() - 5 * 864e5).toISOString(), rate: 1500, driverId });
  loadId = l.json.id;
});

// ---------------------------------------------------------------- pure

describe('the arithmetic', () => {
  test('depreciation schedules: straight-line, declining, MACRS by IRS percentages, opening assets', () => {
    const sl = schedule({ acquiredOn: '2026-03-15', costCents: 12000000, salvageCents: 2000000, method: 'straight-line', lifeMonths: 60 });
    expect(sl.length).toBe(60);
    expect(sl[0].date).toBe('2026-03-31');
    expect(sl.reduce((s, p) => s + p.cents, 0)).toBe(10000000);
    const dd = schedule({ acquiredOn: '2026-03-15', costCents: 12000000, salvageCents: 2000000, method: 'double-declining', lifeMonths: 60 });
    expect(dd[0].cents).toBe(400000);
    expect(dd.reduce((s, p) => s + p.cents, 0)).toBe(10000000);
    const m5 = schedule({ acquiredOn: '2025-07-01', costCents: 6000000, salvageCents: 999, method: 'macrs-5', lifeMonths: 0 });
    const year = (y: string) => m5.filter((p) => p.month.startsWith(y)).reduce((s, p) => s + p.cents, 0);
    expect(year('2025')).toBe(6000000 * MACRS[5][0] / 10000);
    expect(year('2026')).toBe(6000000 * MACRS[5][1] / 10000);
    expect(m5.reduce((s, p) => s + p.cents, 0)).toBe(6000000); // salvage ignored
    const t = { acquiredOn: '2023-01-15', costCents: 15000000, salvageCents: 3000000, method: 'straight-line' as const, lifeMonths: 60 };
    const prior = scheduledThrough(t, '2025-12-31');
    expect(prior).toBe(Math.floor(12000000 * 36 / 60));
    const after = schedule({ ...t, openingDate: '2025-12-31', priorCents: prior });
    expect(after[0].month).toBe('2026-01');
    expect(prior + after.reduce((s, p) => s + p.cents, 0)).toBe(12000000);
  });
  test('loans amortize to zero; HVUT follows Form 2290; the 1099 threshold moves in 2026', () => {
    const pay = levelPayment(10000000, 800, 60);
    expect(pay).toBe(202764); // $100,000 at 8% over 5 years: $2,027.64
    const rows = amortize(10000000, 800, pay, '2026-01-01');
    expect(rows.length).toBe(60);
    expect(rows.at(-1)!.balanceCents).toBe(0);
    expect(monthInterest(10000000, 800)).toBe(66667);
    expect(hvutTax(80000, 7)).toBe(55000);
    expect(hvutTax(75000, 7)).toBe(54000);
    expect(hvutTax(55001, 7)).toBe(12200);
    expect(hvutTax(55000, 7)).toBe(10000);
    expect(hvutTax(54999, 7)).toBe(0);
    expect(hvutTax(80000, 8)).toBe(50417); // first used in August: 11/12 of $550
    expect(hvutTax(80000, 6)).toBe(4583);
    expect(hvutTax(80000, 7, true)).toBe(0);
    expect(hvutDue(2026, 7)).toBe('2026-08-31');
    expect(hvutDue(2026, 9)).toBe('2026-10-31');
    expect(hvutDue(2026, 2)).toBe('2027-03-31');
    expect(threshold1099(2025)).toBe(60000);
    expect(threshold1099(2026)).toBe(200000);
  });
});

describe('companies set up before phase 3', () => {
  test('get the new accounts the next time Books opens, with a suffixed code when theirs is taken', async () => {
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Old books ${rnd()} (safe to delete)`, name: 'Owner', email: `oldbooks-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    const o = r.json.token;
    const cid = (await db`select "companyId" from users where id = ${r.json.user.id}`)[0].companyId;
    expect((await call('PATCH', `/admin/companies/${cid}/books-beta`, '', { on: true }, { 'x-admin-token': ADMIN })).status).toBe(200);
    // As a company from before phase 3: no 4950 or 6400, and its own account already using 6400.
    await db`delete from books_accounts where "companyId" = ${cid} and purpose in ('asset-sale', 'interest')`;
    await db`insert into books_accounts (id, "companyId", code, name, type) values (${`ba_t${rnd()}`}, ${cid}, '6400', 'Truck washes', 'expense')`;
    expect((await call('GET', '/books', o)).status).toBe(200);
    const accounts = (await call('GET', '/books/accounts', o)).json.accounts;
    expect(accounts.find((a: any) => a.purpose === 'asset-sale')).toMatchObject({ code: '4950', name: 'Gain or loss on equipment sold' });
    expect(accounts.find((a: any) => a.purpose === 'interest')).toMatchObject({ code: '6400-1', name: 'Interest expense' });
    expect(accounts.find((a: any) => a.code === '6400')).toMatchObject({ name: 'Truck washes', purpose: null });
  });
});

// ---------------------------------------------------------------- assets

describe('trucks and trailers', () => {
  let tractor = '', trailer = '', trailerLoan = '', old = '';
  const tractorTerms = { acquiredOn: monthsAgo(3), costCents: 12000000, salvageCents: 2000000, method: 'straight-line' as const, lifeMonths: 60 };

  test('a tractor paid from checking: on the books at cost, depreciation posts each month, tagged with the truck', async () => {
    const r = await call('POST', '/books/assets', office, { name: 'Freightliner #12', kind: 'truck', truckId, acquiredOn: monthsAgo(3), cost: 120000, salvage: 20000, method: 'straight-line', lifeMonths: 60, funding: 'paid', fundingAccountId: acct['1000'] });
    expect(r.status).toBe(201);
    tractor = r.json.id;
    const dep = expectedPosted(tractorTerms);
    expect(dep).toBe(Math.floor(10000000 * 3 / 60));
    const by = await tb();
    expect(by.get('1500')).toBe(12000000);
    expect(by.get('1000')).toBe(-12000000);
    expect(by.get('6300')).toBe(dep);
    expect(by.get('1510')).toBe(-dep);
    const a = await asset(tractor);
    expect(a).toMatchObject({ accumulatedCents: dep, bookValueCents: 12000000 - dep, truckId, method: 'straight-line' });
    const pl = await call('GET', '/books/reports/profit-loss?by=truck&from=2000-01-01', office);
    expect(pl.json.groups.find((g: any) => g.key === truckId).expenseCents).toBe(dep);
    await checksOk();
    // Equipment is HaulBook's now: journals can't post to it, and the ledger's own reverse refuses the purchase.
    expect((await call('POST', '/books/journal', office, { date: TODAY, lines: [{ accountId: acct['1500'], debit: 10 }, { accountId: acct['1000'], credit: 10 }] })).status).toBe(422);
    const entry = (await db`select id from books_entries where "sourceKey" = ${`asset:${tractor}`}`)[0].id;
    expect((await call('POST', `/books/entries/${entry}/reverse`, office, {})).status).toBe(409);
  });

  test('a shorter life re-posts the difference', async () => {
    expect((await call('PATCH', `/books/assets/${tractor}`, office, { lifeMonths: 36 })).status).toBe(200);
    const dep = expectedPosted({ ...tractorTerms, lifeMonths: 36 });
    expect(dep).toBe(Math.floor(10000000 * 3 / 36));
    expect((await tb()).get('1510')).toBe(-dep);
    await checksOk();
  });

  test('a financed trailer: a loan for most of it, the down payment from checking; payments split interest and principal', async () => {
    const r = await call('POST', '/books/assets', office, { name: 'Great Dane reefer', kind: 'trailer', acquiredOn: monthsAgo(2), cost: 50000, method: 'macrs-5', funding: 'loan',
      fundingAccountId: acct['1000'], loan: { lender: 'Commercial Credit', principal: 40000, ratePct: 7.5, termMonths: 48 } });
    expect(r.status).toBe(201);
    trailer = r.json.id;
    trailerLoan = r.json.loanId;
    let by = await tb();
    expect(by.get('2400')).toBe(-4000000);
    expect(by.get('1000')).toBe(-12000000 - 1000000);
    let l = await loan(trailerLoan);
    expect(l).toMatchObject({ lender: 'Commercial Credit', balanceCents: 4000000, paymentCents: levelPayment(4000000, 750, 48), funding: 'asset', assetName: 'Great Dane reefer' });
    expect(l.next).toMatchObject({ interestCents: monthInterest(4000000, 750) });
    await checksOk();
    const p1 = await call('POST', `/books/loans/${trailerLoan}/payments`, office, { date: monthsAgo(1), fundingAccountId: acct['1000'] });
    expect(p1.status).toBe(201);
    expect(p1.json).toMatchObject({ amountCents: levelPayment(4000000, 750, 48), interestCents: 25000, principalCents: levelPayment(4000000, 750, 48) - 25000 });
    const p2 = await call('POST', `/books/loans/${trailerLoan}/payments`, office, { date: TODAY, fundingAccountId: acct['1000'] });
    expect(p2.json.interestCents).toBe(monthInterest(4000000 - p1.json.principalCents, 750));
    by = await tb();
    expect(by.get('6400')).toBe(p1.json.interestCents + p2.json.interestCents);
    expect(by.get('2400')).toBe(-(4000000 - p1.json.principalCents - p2.json.principalCents));
    await checksOk();
    // Guards: paying more than pays it off, out of order, voiding out of order.
    expect((await call('POST', `/books/loans/${trailerLoan}/payments`, office, { date: TODAY, amount: 50000, fundingAccountId: acct['1000'] })).status).toBe(409);
    expect((await call('POST', `/books/loans/${trailerLoan}/payments`, office, { date: monthsAgo(1), fundingAccountId: acct['1000'] })).status).toBe(400);
    expect((await call('POST', `/books/loan-payments/${p1.json.id}/void`, office)).status).toBe(409);
    // A financed purchase with payments can't be voided until they are.
    expect((await call('POST', `/books/assets/${trailer}/void`, office)).status).toBe(409);
    expect((await call('POST', `/books/loan-payments/${p2.json.id}/void`, office)).status).toBe(200);
    expect((await call('POST', `/books/loan-payments/${p1.json.id}/void`, office)).status).toBe(200);
    l = await loan(trailerLoan);
    expect(l.balanceCents).toBe(4000000);
    await checksOk();
  });

  test('a truck owned before Books: prior depreciation comes with it, the rest is spread over what is left', async () => {
    const opening = `${YEAR - 1}-12-31`;
    const r = await call('POST', '/books/assets', office, { name: 'Old Kenworth', kind: 'truck', acquiredOn: `${YEAR - 3}-01-15`, cost: 150000, salvage: 30000, method: 'straight-line', lifeMonths: 60,
      funding: 'opening', openingDate: opening });
    expect(r.status).toBe(201);
    old = r.json.id;
    const terms = { acquiredOn: `${YEAR - 3}-01-15`, costCents: 15000000, salvageCents: 3000000, method: 'straight-line' as const, lifeMonths: 60 };
    const prior = scheduledThrough(terms, opening);
    const a = await asset(old);
    expect(a.priorCents).toBe(prior);
    expect(a.accumulatedCents).toBe(prior + expectedPosted({ ...terms, openingDate: opening, priorCents: prior }));
    expect((await tb()).get('3900')).toBe(-(15000000 - prior));
    await checksOk();
    expect((await call("POST", "/books/assets", office, { name: "Bad", acquiredOn: `${YEAR - 3}-01-15`, cost: 1000, lifeMonths: 60, funding: "opening", openingDate: opening, prior: 1000.01 })).status).toBe(400);
  });

  test('sold: the loss is booked, depreciation stops; a backdated sale takes back later months; undo brings it back', async () => {
    const before = (await asset(tractor)).accumulatedCents;
    const s = await call('POST', `/books/assets/${tractor}/dispose`, office, { date: TODAY, proceeds: 110000, fundingAccountId: acct['1000'] });
    expect(s.status).toBe(200);
    expect(s.json.accumulatedCents).toBe(before);
    expect(s.json.gainCents).toBe(11000000 - (12000000 - before));
    let by = await tb();
    expect(by.get('4950')).toBe(-s.json.gainCents);
    await checksOk();
    expect((await call('POST', `/books/assets/${tractor}/dispose`, office, { date: TODAY })).status).toBe(409);
    expect((await call('PATCH', `/books/assets/${tractor}`, office, { lifeMonths: 48 })).status).toBe(409);
    // The trailer, sold for scrap at the start of last month: last month's depreciation comes back off.
    const postedBefore = Number((await db`select coalesce(sum(l."amountCents"), 0)::bigint as c from books_lines l join books_entries e on e.id = l."entryId"
      where e."sourceKey" like ${`depreciation:${trailer}:%`} and l."accountId" = ${acct['6300']}`)[0].c);
    const d = await call('POST', `/books/assets/${trailer}/dispose`, office, { date: monthsAgo(1) });
    expect(d.status).toBe(200);
    const postedAfter = Number((await db`select coalesce(sum(l."amountCents"), 0)::bigint as c from books_lines l join books_entries e on e.id = l."entryId"
      where e."sourceKey" like ${`depreciation:${trailer}:%`} and l."accountId" = ${acct['6300']}`)[0].c);
    expect(postedAfter).toBeLessThan(postedBefore);
    expect(postedAfter).toBe(d.json.accumulatedCents);
    await checksOk();
    expect((await call('POST', `/books/assets/${trailer}/undo-disposal`, office)).status).toBe(200);
    by = await tb();
    const back = Number((await db`select coalesce(sum(l."amountCents"), 0)::bigint as c from books_lines l join books_entries e on e.id = l."entryId"
      where e."sourceKey" like ${`depreciation:${trailer}:%`} and l."accountId" = ${acct['6300']}`)[0].c);
    expect(back).toBe(postedBefore);
    await checksOk();
  });

  test('voiding a purchase reverses it, its loan and its depreciation', async () => {
    expect((await call('POST', `/books/assets/${trailer}/void`, office)).status).toBe(200);
    expect((await call('POST', `/books/assets/${trailer}/void`, office)).status).toBe(409);
    expect(await loan(trailerLoan)).toMatchObject({ voided: true, balanceCents: 0 });
    const left = Number((await db`select coalesce(sum(l."amountCents"), 0)::bigint as c from books_lines l join books_entries e on e.id = l."entryId"
      where e."sourceKey" like ${`depreciation:${trailer}:%`}`)[0].c);
    expect(left).toBe(0);
    await checksOk();
  });
});

// ---------------------------------------------------------------- loans on their own, and from the bank

describe('equipment loans', () => {
  let cash = '';
  test('cash borrowed into checking, and a loan from before Books', async () => {
    const r = await call('POST', '/books/loans', office, { funding: 'cash', fundingAccountId: acct['1000'], lender: 'First Bank', principal: 25000, ratePct: 0, termMonths: 10, startDate: monthsAgo(1), truckId });
    expect(r.status).toBe(201);
    cash = r.json.id;
    expect(r.json.paymentCents).toBe(250000);
    const o = await call('POST', '/books/loans', office, { funding: 'opening', lender: 'Paccar Financial', name: 'Old Kenworth', principal: 80000, ratePct: 9, termMonths: 36, startDate: `${YEAR - 1}-12-31` });
    expect(o.status).toBe(201);
    await checksOk();
    expect((await call('POST', '/books/loans', office, { funding: 'cash', fundingAccountId: acct['1000'], lender: 'X', principal: 1000, ratePct: 200, termMonths: 10, startDate: TODAY })).status).toBe(400);
    expect((await call('POST', '/books/loans', office, { funding: 'cash', fundingAccountId: acct['1000'], lender: 'X', principal: 1000, ratePct: 5, termMonths: 10, startDate: TODAY, payment: 1 })).status).toBe(400);
  });

  test('a bank line of the monthly payment offers it, records it and is matched', async () => {
    const csv = `Date,Description,Amount\n${TODAY},FIRST BANK LOAN PMT,-2500.00\n`;
    expect((await call('POST', '/books/bank/import', office, { accountId: acct['1000'], text: csv, filename: 's.csv' })).status).toBe(201);
    const line = (await call('GET', `/books/bank/${acct['1000']}/lines`, office)).json.lines.find((l: any) => l.description === 'FIRST BANK LOAN PMT');
    expect(line.loans).toEqual([{ loanId: cash, lender: 'First Bank', paymentCents: 250000 }]);
    const r = await call('POST', `/books/bank/lines/${line.id}/loan-payment`, office, { loanId: cash });
    expect(r.status).toBe(200);
    expect(r.json.state).toBe('matched');
    const l = await loan(cash);
    expect(l.balanceCents).toBe(2500000 - 250000);
    expect(l.payments[0]).toMatchObject({ date: TODAY, interestCents: 0, principalCents: 250000 });
    // Matched: it can't be voided until the match is undone.
    expect((await call('POST', `/books/loan-payments/${l.payments[0].id}/void`, office)).status).toBe(409);
    expect((await call('POST', `/books/loans/${cash}/void`, office)).status).toBe(409);
    await checksOk();
  });
});

// ---------------------------------------------------------------- taxes

describe('HVUT, 1099s and the tax worksheet', () => {
  test('HVUT: the worksheet knows the truck is 80,000 lb; paying it is an expense on that truck', async () => {
    const w = (await call('GET', `/books/hvut?period=${YEAR}`, office)).json;
    expect(w.trucks.find((t: any) => t.truckId === truckId)).toMatchObject({ weightLbs: 80000, taxCents: 55000, paid: null });
    const r = await call('POST', '/books/hvut', office, { periodYear: YEAR, paidOn: TODAY, fundingAccountId: acct['1000'], lines: [{ truckId, weightLbs: 80000, firstUsedMonth: 7 }] });
    expect(r.status).toBe(201);
    expect(r.json.totalCents).toBe(55000);
    const pl = await call('GET', '/books/reports/profit-loss?by=truck&from=2000-01-01', office);
    expect(pl.json.expense.find((a: any) => a.code === '5700').cents).toBe(55000);
    expect((await call('POST', '/books/hvut', office, { periodYear: YEAR, paidOn: TODAY, fundingAccountId: acct['1000'], lines: [{ truckId, weightLbs: 80000 }] })).status).toBe(409);
    expect((await call('GET', `/books/hvut?period=${YEAR}`, office)).json.trucks.find((t: any) => t.truckId === truckId).paid.amountCents).toBe(55000);
    expect((await call('POST', `/books/hvut/${r.json.id}/void`, office)).status).toBe(200);
    // Suspended (5,000 miles or less): filed at $0, nothing posts.
    const s = await call('POST', '/books/hvut', office, { periodYear: YEAR, paidOn: TODAY, fundingAccountId: acct['1000'], lines: [{ truckId, weightLbs: 80000, suspended: true }] });
    expect(s.json).toMatchObject({ totalCents: 0, entryId: null });
    await checksOk();
  });

  test('1099s: contractor driver pay paid this year, and 1099 vendors paid other than by card', async () => {
    const sid = `stl_t${rnd()}`;
    await db`insert into settlements (id, "companyId", "driverId", number, "periodStart", "periodEnd", status, lines, gross, net, "approvedAt", "paidAt")
      values (${sid}, ${companyId}, ${driverId}, ${`S-${rnd()}`}, ${TODAY}, ${TODAY}, 'paid',
        ${JSON.stringify([{ key: `load:${loadId}`, kind: 'load', label: 'Load pay', amount: 1500, loadId }, { key: 'x', kind: 'reimbursement', label: 'Lumper', amount: 75 }])}::jsonb, 1500, 1575, now(), now())`;
    const bill = await call('POST', '/books/bills', office, { vendor: 'Joe Smith Repair', date: TODAY, lines: [{ accountId: acct['5400'], amount: 700 }] });
    expect((await call('POST', '/books/bill-payments', office, { date: TODAY, fundingAccountId: acct['1000'], bills: [{ billId: bill.json.id, amount: 700 }] })).status).toBe(201);
    expect((await call('POST', '/books/expenses', office, { date: TODAY, payee: 'joe smith repair', fundingAccountId: acct['2200'], lines: [{ accountId: acct['5400'], amount: 300 }] })).status).toBe(201);
    expect((await call('POST', '/books/expenses', office, { date: TODAY, payee: 'Joe Smith Repair', fundingAccountId: acct['1000'], lines: [{ accountId: acct['5400'], amount: 200 }] })).status).toBe(201);
    expect((await call('PATCH', `/books/vendors/${bill.json.vendorId}`, office, { is1099: true, w9OnFile: true })).status).toBe(200);
    const r = (await call('GET', `/books/1099?year=${YEAR}&threshold=600`, office)).json;
    expect(r.thresholdCents).toBe(60000);
    expect(r.payees.find((p: any) => p.kind === 'driver' && p.id === driverId)).toMatchObject({ paidCents: 150000, reimbursementsCents: 7500, reportable: true });
    expect(r.payees.find((p: any) => p.kind === 'vendor')).toMatchObject({ name: 'Joe Smith Repair', paidCents: 90000, cardCents: 30000, w9OnFile: true, reportable: true });
    expect((await call('GET', `/books/1099?year=${YEAR}`, office)).json.thresholdCents).toBe(threshold1099(YEAR));
    const csv = await call('GET', `/books/1099?year=${YEAR}&threshold=600&format=csv`, office);
    expect(csv.status).toBe(200);
    expect(csv.text.split('\n')[0]).toMatch(/^Name,Kind,Paid in /);
    expect(csv.text).toContain('Joe Smith Repair,Vendor,900.00,yes,yes,300.00');
    expect((await call('GET', `/books/1099?year=${YEAR - 1}&threshold=600`, office)).json.payees.every((p: any) => !p.reportable)).toBe(true);
  });

  test('the tax worksheet maps trucking accounts to Schedule C lines, and any account can be moved', async () => {
    const w = (await call('GET', `/books/tax-worksheet?form=schedule-c&year=${YEAR}&basis=accrual`, office)).json;
    const line = (n: string, ws = w) => ws.lines.find((l: any) => l.number === n).cents;
    const pl = (await call('GET', `/books/reports/profit-loss?from=${YEAR}-01-01&to=${YEAR}-12-31`, office)).json;
    const acctCents = (code: string) => pl.expense.find((a: any) => a.code === code)?.cents ?? 0;
    expect(line('13')).toBe(acctCents('6300'));
    expect(line('16b')).toBe(acctCents('6400'));
    expect(line('21')).toBe(acctCents('5400'));
    expect(line('11')).toBe(acctCents('5010'));
    // Gain or loss on equipment sold goes on Form 4797, so it is left unmapped.
    expect(w.accounts.find((a: any) => a.code === '4950')).toMatchObject({ line: null, mapping: 'unmapped' });
    expect((await call('PUT', '/books/tax-worksheet/mappings', office, { form: 'schedule-c', accountId: acct['5400'], line: '27b' })).status).toBe(200);
    let w2 = (await call('GET', `/books/tax-worksheet?form=schedule-c&year=${YEAR}&basis=accrual`, office)).json;
    expect(line('21', w2)).toBe(0);
    expect(w2.accounts.find((a: any) => a.code === '5400')).toMatchObject({ line: '27b', mapping: 'manual' });
    expect((await call('PUT', '/books/tax-worksheet/mappings', office, { form: 'schedule-c', accountId: acct['5400'], line: '1' })).status).toBe(400);
    expect((await call('PUT', '/books/tax-worksheet/mappings', office, { form: 'schedule-c', accountId: acct['5400'] })).status).toBe(200);
    w2 = (await call('GET', `/books/tax-worksheet?form=1120-s&year=${YEAR}&basis=cash`, office)).json;
    expect(w2).toMatchObject({ form: '1120-s', basis: 'cash' });
    expect(w2.lines.find((l: any) => l.number === '14').cents).toBeGreaterThan(0);
    expect((await call('GET', `/books/tax-worksheet?form=990&year=${YEAR}`, office)).status).toBe(400);
    await checksOk();
  });
});
