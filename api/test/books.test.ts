// Books (plan 17): HaulBook's own ledger. HaulBook events (invoices, factoring, payments, settlements, company fuel)
// post themselves through the sync; Books Check ties the ledger to HaulBook's records after every step.
// Run against a live server like e2e.test.ts: API_URL, SETUP_KEY, DATABASE_URL, PLATFORM_ADMIN_TOKEN (scripts/test-env.sh).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const ADMIN = Bun.env.PLATFORM_ADMIN_TOKEN ?? 'admin-test';
// Arranges invoices, settlements and fuel in given states (the flows that make them have their own suites).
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
const TODAY = ymd(new Date());
const daysAgo = (n: number) => new Date(Date.now() - n * 864e5);

let office = '', companyId = '', loadId = '', truckId = '', driverId = '';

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
  return r.json;
}
async function invoice(fields: Record<string, unknown>) {
  const id = `inv_t${rnd()}${rnd()}`;
  await db`insert into invoices (id, "companyId", number, "loadId", lines, total, status, "sentAt", "billedTo", "createdAt")
    values (${id}, ${companyId}, ${`INV-${rnd()}`}, ${loadId}, ${JSON.stringify(fields.lines ?? [{ kind: 'linehaul', label: 'Line haul', amount: 2000 }, { kind: 'accessorial', label: 'Detention', amount: 150 }])}::jsonb,
      ${fields.total ?? 2150}, ${fields.status ?? 'sent'}, ${fields.sentAt ?? daysAgo(3)}, ${fields.billedTo ?? 'factor'}, ${daysAgo(4)})`;
  return id;
}

beforeAll(async () => {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Books ${rnd()} (safe to delete)`, name: 'Owner', email: `books-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  office = r.json.token;
  const [u] = await db`select "companyId" from users where id = ${r.json.user.id}`;
  companyId = u.companyId;
  const tr = await call('POST', '/trucks', office, { unit: `T${rnd()}` });
  truckId = tr.json?.id ?? '';
  const d = await call('POST', '/drivers', office, { name: `Driver ${rnd()}`, phone: `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`, pin: '654321' });
  expect(d.status).toBe(201);
  driverId = d.json.id;
  const l = await call('POST', '/loads', office, { loadNumber: `B-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: daysAgo(6).toISOString(), deliveryAt: daysAgo(5).toISOString(), rate: 2000, miles: 450, driverId });
  expect(l.status).toBe(201);
  loadId = l.json.id;
  if (truckId) await db`update loads set "truckId" = ${truckId} where id = ${loadId}`;
});

describe('Books is off until the admin turns it on', () => {
  test('off: 403; on: the trucking chart is set up', async () => {
    expect((await call('GET', '/books', office)).status).toBe(403);
    const on = await call('PATCH', `/admin/companies/${companyId}/books-beta`, '', { on: true }, { 'x-admin-token': ADMIN });
    expect(on.status).toBe(200);
    const s = await call('GET', '/books', office);
    expect(s.status).toBe(200);
    expect(s.json.isOwner).toBe(true);
    const a = await call('GET', '/books/accounts', office);
    expect(a.json.accounts.length).toBe(37);
    expect(a.json.accounts.find((x: any) => x.code === '1100')).toMatchObject({ name: 'Accounts receivable', control: true });
  });
});

describe('invoices, factoring and payments post themselves', () => {
  let factored = '';
  test('a sent invoice: A/R against linehaul and accessorial revenue, tagged with the load and truck', async () => {
    factored = await invoice({});
    const by = await tb();
    expect(by.get('1100')).toBe(215000);
    expect(by.get('4000')).toBe(-200000);
    expect(by.get('4100')).toBe(-15000);
    const pl = await call('GET', '/books/reports/profit-loss?by=load', office);
    expect(pl.json.incomeCents).toBe(215000);
    const g = pl.json.groups.find((x: any) => x.key === loadId);
    expect(g.incomeCents).toBe(215000);
    await checksOk();
  });
  test('funded by the factor: advance to the bank, fee and reserve, A/R cleared', async () => {
    await db`update invoices set "fundedAt" = ${daysAgo(2)}, "fundedAmount" = 1956.50, "fundedFee" = 64.50, "reserveAmount" = 129 where id = ${factored}`;
    const by = await tb();
    expect(by.get('1100') ?? 0).toBe(0);
    expect(by.get('1000')).toBe(195650);
    expect(by.get('6000')).toBe(6450);
    expect(by.get('1150')).toBe(12900);
    await checksOk();
  });
  test('the broker pays the factor: the reserve comes back', async () => {
    const r = await call('POST', `/invoices/${factored}/paid`, office, {});
    expect(r.status).toBe(200);
    const by = await tb();
    expect(by.get('1150') ?? 0).toBe(0);
    expect(by.get('1000')).toBe(195650 + 12900);
    await checksOk();
  });
  test('a factor import undone (funding and payment cleared): Books reverses both', async () => {
    await db`update invoices set "fundedAt" = null, "fundedAmount" = null, "fundedFee" = null, "reserveAmount" = null, status = 'sent', "paidAt" = null, "amountPaid" = null where id = ${factored}`;
    const by = await tb();
    expect(by.get('1100')).toBe(215000);
    expect(by.get('1000') ?? 0).toBe(0);
    expect(by.get('6000') ?? 0).toBe(0);
    await checksOk();
    const gl = await call('GET', `/books/reports/general-ledger?accountId=${(await call('GET', '/books/accounts', office)).json.accounts.find((a: any) => a.code === '6000').id}&from=2000-01-01`, office);
    expect(gl.json.accounts[0].lines.length).toBe(2); // the fee, then its reversal: history kept
    expect(gl.json.accounts[0].lines[1].description).toMatch(/^Invoice INV-.*funded by the factor \(undone\)$/);
  });
  test('billed straight to the broker and short paid: the rest stays in A/R', async () => {
    const direct = await invoice({ billedTo: 'broker', total: 1000, lines: [{ kind: 'linehaul', amount: 1000 }] });
    const r = await call('POST', `/invoices/${direct}/paid`, office, { amount: 900 });
    expect(r.status).toBe(200);
    const by = await tb();
    expect(by.get('1100')).toBe(215000 + 10000);
    expect(by.get('1000')).toBe(90000);
    await checksOk();
  });
});

describe('settlements and company fuel', () => {
  test('approved, then paid: pay and reimbursements expensed, deductions credited, payable cleared', async () => {
    const esc = `ded_t${rnd()}`, card = `ded_t${rnd()}`;
    await db`insert into deductions (id, "companyId", "driverId", kind, amount) values (${esc}, ${companyId}, ${driverId}, 'escrow', 50)`;
    await db`insert into deductions (id, "companyId", "driverId", kind, amount, source) values (${card}, ${companyId}, ${driverId}, 'chargeback', 80, 'fuel_card')`;
    const lines = [
      { key: `load:${loadId}`, kind: 'load', label: 'Load pay', amount: 800, loadId },
      { key: 'fuel:fp1', kind: 'reimbursement', label: 'Fuel paid by driver', amount: 120 },
      { key: `ded:${esc}`, kind: 'deduction', label: 'Escrow', amount: -50, deductionId: esc },
      { key: `ded:${card}`, kind: 'deduction', label: 'Fuel card', amount: -80, deductionId: card },
    ];
    const sid = `stl_t${rnd()}`;
    await db`insert into settlements (id, "companyId", "driverId", number, "periodStart", "periodEnd", status, lines, gross, reimbursements, deductions, net, "approvedAt")
      values (${sid}, ${companyId}, ${driverId}, ${`S-${rnd()}`}, ${TODAY}, ${TODAY}, 'approved', ${JSON.stringify(lines)}::jsonb, 800, 120, 130, 790, now())`;
    // What approve() records in the escrow ledger (Books Check ties escrow held to it).
    await db`insert into escrow_ledger (id, "companyId", "driverId", amount, kind, "settlementId", note) values (${`esc_t${rnd()}`}, ${companyId}, ${driverId}, 50, 'deposit', ${sid}, 'test')`;
    let by = await tb();
    expect(by.get('5010')).toBe(80000); // contractor pay (no pay type set)
    expect(by.get('5100')).toBe(12000 - 8000); // driver-paid fuel reimbursed, less the fuel card recovered
    expect(by.get('2150')).toBe(-5000);
    expect(by.get('2100')).toBe(-79000);
    await checksOk();
    await db`update settlements set status = 'paid', "paidAt" = now() where id = ${sid}`;
    by = await tb();
    expect(by.get('2100') ?? 0).toBe(0);
    expect(by.get('1000')).toBe(90000 - 79000);
    await checksOk();
  });
  test('a voided settlement is reversed', async () => {
    const sid = `stl_t${rnd()}`;
    await db`insert into settlements (id, "companyId", "driverId", number, "periodStart", "periodEnd", status, lines, gross, net, "approvedAt")
      values (${sid}, ${companyId}, ${driverId}, ${`S-${rnd()}`}, ${'2020-01-06'}, ${'2020-01-12'}, 'approved', ${JSON.stringify([{ key: 'm', kind: 'extra', label: 'Bonus', amount: 100 }])}::jsonb, 100, 100, now())`;
    expect((await tb()).get('2100')).toBe(-10000);
    await db`update settlements set status = 'void' where id = ${sid}`;
    expect((await tb()).get('2100') ?? 0).toBe(0);
    await checksOk();
  });
  test('company-paid fuel: fuel expense against the fuel card, profit by truck', async () => {
    const fid = `fp_t${rnd()}`;
    await db`insert into fuel_purchases (id, "companyId", "truckId", "driverId", "purchasedAt", jurisdiction, gallons, "totalAmount", status, "paidBy", source)
      values (${fid}, ${companyId}, ${truckId || null}, ${driverId}, ${daysAgo(1)}, 'TX', 100, 300, 'confirmed', 'company', 'typed')`;
    const by = await tb();
    expect(by.get('2200')).toBe(-30000);
    expect(by.get('5100')).toBe(4000 + 30000);
    expect(truckId).toBeTruthy();
    const pl = await call('GET', '/books/reports/profit-loss?by=truck', office);
    const g = pl.json.groups.find((x: any) => x.key === truckId);
    expect(g.expenseCents).toBe(30000 + 80000); // its fuel, and the driver pay on its load
    expect(g.incomeCents).toBe(215000 + 100000);
  });
});

describe('journals, reversals and the rules that keep books honest', () => {
  let bank = '', opening = '', ar = '', journalId = '';
  beforeAll(async () => {
    const a = (await call('GET', '/books/accounts', office)).json.accounts;
    bank = a.find((x: any) => x.code === '1000').id; opening = a.find((x: any) => x.code === '3900').id; ar = a.find((x: any) => x.code === '1100').id;
  });
  test('opening balance journal; unbalanced and control-account journals are refused', async () => {
    const ok = await call('POST', '/books/journal', office, { date: TODAY, description: 'Opening bank balance', lines: [{ accountId: bank, debit: 5000 }, { accountId: opening, credit: 5000 }] });
    expect(ok.status).toBe(201);
    journalId = ok.json.id;
    expect((await call('POST', '/books/journal', office, { date: TODAY, lines: [{ accountId: bank, debit: 10 }, { accountId: opening, credit: 9 }] })).status).toBe(400);
    expect((await call('POST', '/books/journal', office, { date: TODAY, lines: [{ accountId: ar, debit: 10 }, { accountId: opening, credit: 10 }] })).status).toBe(422);
  });
  test('reverse once; never a sync entry', async () => {
    expect((await call('POST', `/books/entries/${journalId}/reverse`, office, {})).status).toBe(201);
    expect((await call('POST', `/books/entries/${journalId}/reverse`, office, {})).status).toBe(409);
    const [s] = await db`select id from books_entries where "companyId" = ${companyId} and source = 'sync' limit 1`;
    expect((await call('POST', `/books/entries/${s.id}/reverse`, office, {})).status).toBe(409);
  });
  test('the database refuses changed lines and entries that do not balance', async () => {
    const [l] = await db`select id from books_lines where "companyId" = ${companyId} limit 1`;
    await expect(db`update books_lines set "amountCents" = 1 where id = ${l.id}`).rejects.toThrow();
    await expect(db`delete from books_lines where id = ${l.id}`).rejects.toThrow();
    await expect(db.begin(async (tx) => {
      await tx`insert into books_entries (id, "companyId", date, source) values (${`be_t${rnd()}`}, ${companyId}, ${TODAY}, 'journal')`;
      const [e] = await tx`select id from books_entries where "companyId" = ${companyId} order by "createdAt" desc limit 1`;
      await tx`insert into books_lines (id, "companyId", "entryId", "accountId", "amountCents") values (${`bl_t${rnd()}`}, ${companyId}, ${e.id}, ${bank}, 100)`;
    })).rejects.toThrow();
  });
  test('closing the books: nothing dated in a closed period; later changes post on the first open day', async () => {
    const yesterday = ymd(daysAgo(1));
    expect((await call('PUT', '/books/close', office, { through: yesterday })).status).toBe(200);
    expect((await call('POST', '/books/journal', office, { date: yesterday, lines: [{ accountId: bank, debit: 1 }, { accountId: opening, credit: 1 }] })).status).toBe(409);
    // A payment recorded now for an invoice paid three days ago lands today, not in the closed period.
    const late = await invoice({ billedTo: 'broker', total: 500, lines: [{ kind: 'linehaul', amount: 500 }], sentAt: daysAgo(10) });
    await db`update invoices set status = 'paid', "amountPaid" = 500, "paidAt" = ${daysAgo(3)} where id = ${late}`;
    await tb();
    const dates = await db`select e.date::text as d from books_entries e where e."companyId" = ${companyId} and e."sourceKey" in (${`invoice:${late}`}, ${`paid:${late}`})`;
    expect(dates.map((x: any) => x.d)).toEqual([TODAY, TODAY]);
    expect((await call('PUT', '/books/close', office, { through: ymd(daysAgo(5)) })).status).toBe(409);
    await checksOk();
  });
  test('balance sheet balances; P&L nets income less expense', async () => {
    const bs = await call('GET', '/books/reports/balance-sheet', office);
    expect(bs.json.balanced).toBe(true);
    const pl = await call('GET', '/books/reports/profit-loss?from=2000-01-01', office);
    expect(pl.json.netCents).toBe(pl.json.incomeCents - pl.json.expenseCents);
    expect(bs.json.earningsCents).toBe(pl.json.netCents);
  });
});

describe('purging a company\'s Books (demo reset, company purge job)', () => {
  test('purgeBooks removes every ledger row of that company and no other', async () => {
    const { purgeBooks } = await import('../src/books');
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Books purge ${rnd()} (safe to delete)`, name: 'Owner', email: `books-purge-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    const [u] = await db`select "companyId" from users where id = ${r.json.user.id}`;
    expect((await call('PATCH', `/admin/companies/${u.companyId}/books-beta`, '', { on: true }, { 'x-admin-token': ADMIN })).status).toBe(200);
    const a = (await call('GET', '/books/accounts', r.json.token)).json.accounts;
    const bank = a.find((x: any) => x.code === '1000').id, opening = a.find((x: any) => x.code === '3900').id;
    expect((await call('POST', '/books/journal', r.json.token, { date: TODAY, lines: [{ accountId: bank, debit: 100 }, { accountId: opening, credit: 100 }] })).status).toBe(201);
    const before = await db`select count(*)::int as n from books_entries where "companyId" = ${companyId}`;
    await purgeBooks(u.companyId);
    for (const t of ['books_lines', 'books_entries', 'books_accounts', 'books_settings']) {
      const [x] = await db.unsafe(`select count(*)::int as n from ${t} where "companyId" = $1`, [u.companyId]);
      expect({ t, n: x.n }).toEqual({ t, n: 0 });
    }
    const after = await db`select count(*)::int as n from books_entries where "companyId" = ${companyId}`;
    expect(after[0].n).toBe(before[0].n);
    // Outside a purge the triggers still refuse deletes.
    await expect(db`delete from books_entries where "companyId" = ${companyId}`).rejects.toThrow();
  });
});

// Only when the server runs with DEMO_MODE=true (the demo company and its reset exist then).
const DEMO_ON = (await call('GET', '/health')).json?.demo === true;
describe('the demo company keeps Books through a demo reset', () => {
  test.skipIf(!DEMO_ON)('reset with Books on succeeds; Books stays on and the ledger is rebuilt from the new sample data', async () => {
    expect((await call('PATCH', '/admin/companies/co_demo/books-beta', '', { on: true }, { 'x-admin-token': ADMIN })).status).toBe(200);
    const demo = (await call('POST', '/auth/demo', '', { as: 'office' })).json.token;
    expect((await call('GET', '/books', demo)).status).toBe(200);
    await checksOkFor(demo);
    expect((await call('POST', '/auth/demo/reset', '', {})).status).toBe(200);
    const again = (await call('POST', '/auth/demo', '', { as: 'office' })).json.token;
    expect((await call('GET', '/books', again)).status).toBe(200);
    await checksOkFor(again);
    // The demo's other settings survive: an object, or the JSON-string-in-jsonb the codebase already reads; never an array.
    const [co] = await db`select jsonb_typeof(settings) as t, settings from companies where id = 'co_demo'`;
    let st: any = co.settings;
    for (let i = 0; i < 2 && typeof st === 'string'; i++) st = JSON.parse(st);
    expect(co.t).not.toBe('array');
    expect(st.booksBeta).toBe(true);
    expect(st.factorEmail).toBe('schedules@factor.example');
  });
});

async function checksOkFor(token: string) {
  const r = await call('GET', '/books/reports/checks', token);
  expect(r.status).toBe(200);
  expect(r.json.ok).toBe(true);
}
