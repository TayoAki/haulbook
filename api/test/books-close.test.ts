// Books phase 4 (plan 17): payroll for office staff, the QuickBooks cutover (from QuickBooks' Trial Balance export
// and through the QuickBooks connection), month close and the accountant export. Books Check must tie out after
// every step. Run against a live server like books.test.ts (scripts/test-env.sh), with the fake Intuit (fake-qbo.ts).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { crc32 } from '../src/books-close';
import { parseTrialBalance, suggest } from '../src/books-cutover';
import { connectQuickBooks, fake } from './fake-qbo';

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
  const buf = new Uint8Array(await res.arrayBuffer());
  const text = new TextDecoder().decode(buf);
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, text, buf, type: res.headers.get('content-type') ?? '' };
}
const rnd = () => Math.random().toString(36).slice(2, 8);
const ymd = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);
const TODAY = ymd(new Date());
const lastMonth = (() => { const d = new Date(Date.UTC(Number(TODAY.slice(0, 4)), Number(TODAY.slice(5, 7)) - 2, 1)); return d.toISOString().slice(0, 7); })();

interface Co { office: string; companyId: string; acct: Record<string, string>; loadId: string }
async function company(label: string): Promise<Co> {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `${label} ${rnd()} (safe to delete)`, name: 'Owner', email: `close-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  const office = r.json.token;
  const companyId = (await db`select "companyId" from users where id = ${r.json.user.id}`)[0].companyId;
  expect((await call('PATCH', `/admin/companies/${companyId}/books-beta`, '', { on: true }, { 'x-admin-token': ADMIN })).status).toBe(200);
  const acct: Record<string, string> = {};
  for (const a of (await call('GET', '/books/accounts', office)).json.accounts) acct[a.code] = a.id;
  const l = await call('POST', '/loads', office, { loadNumber: `C-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: new Date(Date.now() - 3 * 864e5).toISOString(), deliveryAt: new Date(Date.now() - 2 * 864e5).toISOString(), rate: 2150 });
  return { office, companyId, acct, loadId: l.json.id };
}
async function tb(co: Co) {
  const r = await call('GET', '/books/reports/trial-balance', co.office);
  expect(r.json.balanced).toBe(true);
  const by = new Map<string, number>();
  for (const x of r.json.rows) by.set(x.code, x.debitCents - x.creditCents);
  return by;
}
async function checksOk(co: Co) {
  const r = await call('GET', '/books/reports/checks', co.office);
  expect(r.json.unbalancedEntries).toBe(0);
  for (const row of r.json.rows) expect({ key: row.key, diff: row.differenceCents }).toEqual({ key: row.key, diff: 0 });
}

// ---------------------------------------------------------------- pure

describe('the parts', () => {
  test('QuickBooks Trial Balance export: account, debit and credit; totals skipped', () => {
    const rows = parseTrialBalance(new TextEncoder().encode('Trucking Co\nTrial Balance\nAs of December 31, 2026\n\n,Debit,Credit\nChecking,"12,150.00",\nFreight Income,,"9,150.00"\nTOTAL,"12,150.00","9,150.00"\n'));
    expect(rows).toEqual([
      { key: 'file:checking', name: 'Checking', qboType: null, qboCents: 1215000 },
      { key: 'file:freight income', name: 'Freight Income', qboType: null, qboCents: -915000 },
    ]);
    expect(() => parseTrialBalance(new TextEncoder().encode('Name,Amount\nA,1\n'))).toThrow();
  });
  test('suggestions by name and QuickBooks type; an expense named for trucks is not a truck', () => {
    const accts = [['bank', 'asset', 'bank'], ['ar', 'asset'], ['equipment', 'asset'], ['repairs', 'expense'], ['linehaul', 'income'], ['equity', 'equity'], ['fuel', 'expense'], ['equipment-loans', 'liability']]
      .map(([purpose, type, register]) => ({ id: purpose, code: purpose, name: purpose, type: type as any, purpose, register: register ?? null }));
    expect(suggest({ name: 'Truck Repairs', qboType: null }, accts)).toBe('repairs');
    expect(suggest({ name: '2021 Peterbilt truck', qboType: null }, accts)).toBe('equipment');
    expect(suggest({ name: 'Truck', qboType: 'Fixed Asset' }, accts)).toBe('equipment');
    expect(suggest({ name: 'Business Checking', qboType: 'Bank' }, accts)).toBe('bank');
    expect(suggest({ name: 'Retained Earnings', qboType: 'Equity' }, accts)).toBe('earnings-before');
    expect(suggest({ name: 'Accounts Receivable (A/R)', qboType: 'Accounts Receivable' }, accts)).toBe('ar');
    expect(suggest({ name: 'Kenworth note', qboType: 'Long Term Liability' }, accts)).toBe('equipment-loans');
    expect(suggest({ name: 'Mystery', qboType: null }, accts)).toBe('');
  });
  test('CRC-32 is the standard one', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });
});

// ---------------------------------------------------------------- payroll

describe('payroll for office staff', () => {
  let co: Co, dispatcher = '', bookkeeper = '', run1 = '', remit = '';
  beforeAll(async () => { co = await company('Payroll'); });

  test('a run posts wages, employer taxes, net pay from checking, and what is owed', async () => {
    dispatcher = (await call('POST', '/books/payroll/employees', co.office, { name: 'Dana Dispatcher', title: 'Dispatcher' })).json.id;
    bookkeeper = (await call('POST', '/books/payroll/employees', co.office, { name: 'Bo Bookkeeper' })).json.id;
    expect((await call('POST', '/books/payroll/employees', co.office, { name: 'dana dispatcher' })).status).toBe(409);
    const r = await call('POST', '/books/payroll/runs', co.office, { payDate: TODAY, periodStart: TODAY, periodEnd: TODAY, reference: 'GUSTO-1001', provider: 'Gusto', fundingAccountId: co.acct['1000'],
      lines: [{ employeeId: dispatcher, gross: 4000, withheld: 600, deductions: 100, employer: 306 }, { employeeId: bookkeeper, gross: 3000, withheld: 450, employer: 229.5 }] });
    expect(r.status).toBe(201);
    run1 = r.json.id;
    expect(r.json).toMatchObject({ grossCents: 700000, netCents: 700000 - 105000 - 10000, taxesCents: 105000 + 53550 });
    const by = await tb(co);
    expect(by.get('6500')).toBe(700000);
    expect(by.get('6510')).toBe(53550);
    expect(by.get('1000')).toBe(-(700000 - 105000 - 10000));
    expect(by.get('2300')).toBe(-(105000 + 53550));
    expect(by.get('2310')).toBe(-10000);
    await checksOk(co);
    expect((await call('POST', '/books/payroll/runs', co.office, { payDate: TODAY, periodStart: TODAY, periodEnd: TODAY, reference: 'gusto-1001', fundingAccountId: co.acct['1000'], lines: [{ employeeId: dispatcher, gross: 10 }] })).status).toBe(409);
    expect((await call('POST', '/books/payroll/runs', co.office, { payDate: TODAY, periodStart: TODAY, periodEnd: TODAY, reference: 'X', fundingAccountId: co.acct['1000'], lines: [{ employeeId: dispatcher, gross: 10, withheld: 11 }] })).status).toBe(400);
    expect((await call('POST', '/books/payroll/runs', co.office, { payDate: TODAY, periodStart: TODAY, periodEnd: TODAY, reference: 'Y', fundingAccountId: co.acct['2200'], lines: [{ employeeId: dispatcher, gross: 10 }] })).status).toBe(400);
    expect((await call('POST', '/books/journal', co.office, { date: TODAY, lines: [{ accountId: co.acct['2300'], debit: 10 }, { accountId: co.acct['1000'], credit: 10 }] })).status).toBe(422);
  });

  test('paying the taxes clears what is owed; a run whose taxes were paid can’t be voided until the payment is', async () => {
    expect((await call('POST', '/books/payroll/remittances', co.office, { date: TODAY, fundingAccountId: co.acct['1000'], taxes: 2000 })).status).toBe(409);
    const m = await call('POST', '/books/payroll/remittances', co.office, { date: TODAY, fundingAccountId: co.acct['1000'], taxes: 1585.5, deductions: 100, memo: 'EFTPS' });
    expect(m.status).toBe(201);
    remit = m.json.id;
    let by = await tb(co);
    expect(by.get('2300') ?? 0).toBe(0);
    expect(by.get('2310') ?? 0).toBe(0);
    await checksOk(co);
    expect((await call('POST', `/books/payroll/runs/${run1}/void`, co.office)).status).toBe(409);
    expect((await call('POST', `/books/payroll/remittances/${remit}/void`, co.office)).status).toBe(200);
    expect((await call('POST', `/books/payroll/runs/${run1}/void`, co.office)).status).toBe(200);
    by = await tb(co);
    expect(by.get('6500') ?? 0).toBe(0);
    await checksOk(co);
  });

  test('taxes paid with the run leave nothing owed; year to date per employee', async () => {
    const r = await call('POST', '/books/payroll/runs', co.office, { payDate: TODAY, periodStart: TODAY, periodEnd: TODAY, reference: 'GUSTO-1002', fundingAccountId: co.acct['1000'], taxesPaidNow: true,
      lines: [{ employeeId: dispatcher, gross: 4000, withheld: 600, employer: 306 }] });
    expect(r.status).toBe(201);
    const by = await tb(co);
    expect(by.get('2300') ?? 0).toBe(0);
    expect(by.get('1000')).toBe(-(340000 + 90600));
    const p = (await call('GET', '/books/payroll', co.office)).json;
    expect(p.owed).toEqual({ taxesCents: 0, deductionsCents: 0 });
    expect(p.employees.find((e: any) => e.id === dispatcher).ytd).toMatchObject({ grossCents: 400000, withheldCents: 60000, employerCents: 30600, runs: 1 });
    expect(p.runs.map((x: any) => [x.reference, x.voided])).toEqual([['GUSTO-1002', false], ['GUSTO-1001', true]]);
    await checksOk(co);
  });
});

// ---------------------------------------------------------------- QuickBooks cutover

const TB_CSV = (day: string) => `Trucking Co\nTrial Balance\nAs of ${day}\n\n,Debit,Credit\nChecking,"12,150.00",\nAccounts Receivable (A/R),"5,000.00",\nTruck Repairs,"1,000.00",\nFuel,"3,000.00",\n` +
  `Accounts Payable (A/P),,"1,000.00"\nOwner's Equity,,"2,000.00"\nRetained Earnings,,"9,000.00"\nFreight Income,,"9,150.00"\nMisc Clearing,250.00,\nSuspense,,250.00\nTOTAL,"21,400.00","21,400.00"\n`;

describe('QuickBooks cutover from its Trial Balance export', () => {
  let co: Co, cut = '';
  beforeAll(async () => {
    co = await company('Cutover');
    // HaulBook already has this: an invoice paid in full by the broker (so Books has $2,150 in checking and revenue).
    const id = `inv_t${rnd()}${rnd()}`;
    await db`insert into invoices (id, "companyId", number, "loadId", lines, total, status, "sentAt", "billedTo", "paidAt", "amountPaid", "createdAt")
      values (${id}, ${co.companyId}, ${`INV-${rnd()}`}, ${co.loadId}, ${JSON.stringify([{ kind: 'linehaul', amount: 2150 }])}::jsonb, 2150, 'paid', now(), 'broker', now(), 2150, now())`;
  });

  test('the preview matches each account and shows both sides; receivables and payables are only compared', async () => {
    const p = await call('POST', '/books/cutover/preview', co.office, { source: 'file', date: TODAY, text: TB_CSV(TODAY) });
    expect(p.status).toBe(200);
    const row = (n: string) => p.json.rows.find((r: any) => r.name === n);
    const code = (id: string) => p.json.accounts.find((a: any) => a.id === id)?.code;
    expect(code(row('Checking').suggestion)).toBe('1000');
    expect(code(row('Truck Repairs').suggestion)).toBe('5400');
    expect(code(row('Freight Income').suggestion)).toBe('4000');
    expect(row('Freight Income').kind).toBe('pl');
    expect(row('Retained Earnings')).toMatchObject({ suggestion: 'earnings-before', kind: 'retained' });
    expect(row('Accounts Receivable (A/R)')).toMatchObject({ control: true });
    expect(row('Accounts Payable (A/P)')).toMatchObject({ control: true });
    expect(row('Misc Clearing').suggestion).toBe('');
    expect(p.json.accounts.find((a: any) => a.code === '1000').booksCents).toBe(215000);
    expect(p.json.accounts.find((a: any) => a.code === '4000').booksCents).toBe(-215000);
  });

  test('posting brings Books to QuickBooks’ balances: only the differences, the rest to Opening balance equity', async () => {
    const p = (await call('POST', '/books/cutover/preview', co.office, { source: 'file', date: TODAY, text: TB_CSV(TODAY) })).json;
    const rows = p.rows.map((r: any) => ({ key: r.key, name: r.name, qboCents: r.qboCents,
      target: r.name === 'Misc Clearing' ? 'new' : r.name === 'Suspense' ? 'skip' : r.suggestion, newType: r.name === 'Misc Clearing' ? 'asset' : undefined }));
    const r = await call('POST', '/books/cutover', co.office, { source: 'file', date: TODAY, rows });
    expect(r.status).toBe(201);
    cut = r.json.id;
    expect(r.json.accountsAdded).toEqual([{ name: 'Misc Clearing', code: '1600' }]);
    const by = await tb(co);
    expect(by.get('1000')).toBe(1215000);
    expect(by.get('4000')).toBe(-915000);
    expect(by.get('5100')).toBe(300000);
    expect(by.get('5400')).toBe(100000);
    expect(by.get('3000')).toBe(-200000);
    expect(by.get('1600')).toBe(25000);
    // Receivables and payables are HaulBook's: not posted.
    expect(by.get('1100') ?? 0).toBe(0);
    expect(by.get('2000') ?? 0).toBe(0);
    expect(by.get('3900')).toBe(-(1000000 - 700000 + 300000 + 100000 - 200000 + 25000));
    await checksOk(co);
    expect((await call('POST', '/books/cutover', co.office, { source: 'file', date: TODAY, rows })).status).toBe(409);
    // The ledger's own reverse refuses it: undo it from the cutover.
    const entry = (await db`select id from books_entries where "sourceKey" = ${`cutover:${cut}`}`)[0].id;
    expect((await call('POST', `/books/entries/${entry}/reverse`, co.office, {})).status).toBe(409);
  });

  test('undo reverses it; the cutover can then be done again', async () => {
    expect((await call('POST', `/books/cutovers/${cut}/undo`, co.office)).status).toBe(200);
    const by = await tb(co);
    expect(by.get('1000')).toBe(215000);
    expect(by.get('3900') ?? 0).toBe(0);
    expect((await call('GET', '/books/cutovers', co.office)).json.cutovers[0]).toMatchObject({ id: cut, undone: true });
    await checksOk(co);
  });
});

describe('QuickBooks cutover through the connection, with open bills', () => {
  const REALM = `realm-cut-${rnd()}`;
  let co: Co;
  beforeAll(async () => {
    co = await company('Cutover QBO');
    const realm = fake.realm(REALM);
    realm.tb = [
      { Id: 'q1', Name: 'Business Checking', AccountType: 'Bank', cents: 800000 },
      { Id: 'q2', Name: 'Accounts Payable (A/P)', AccountType: 'Accounts Payable', cents: -120000 },
      { Id: 'q3', Name: 'Opening Balance Equity', AccountType: 'Equity', cents: -680000 },
    ];
    realm.bills = [
      { Id: 'b1', DocNumber: 'TA-55', TxnDate: '2026-01-02', DueDate: '2026-01-30', Balance: 700, VendorRef: { name: 'TA Truck Service' } },
      { Id: 'b2', DocNumber: '', TxnDate: '2026-01-05', DueDate: '2026-02-04', Balance: 500, VendorRef: { name: 'Love’s' } },
    ];
    expect((await connectQuickBooks(API, co.office, REALM)).status).toBe(200);
  });

  test('the trial balance and open bills come from QuickBooks; bills arrive as bills owed', async () => {
    const p = await call('POST', '/books/cutover/preview', co.office, { source: 'quickbooks', date: TODAY });
    expect(p.status).toBe(200);
    expect(p.json.rows.map((r: any) => [r.name, r.qboType, r.qboCents])).toEqual([
      ['Business Checking', 'Bank', 800000], ['Accounts Payable (A/P)', 'Accounts Payable', -120000], ['Opening Balance Equity', 'Equity', -680000]]);
    expect(p.json.bills.map((b: any) => [b.vendor, b.number, b.dueDate, b.balanceCents])).toEqual([['TA Truck Service', 'TA-55', '2026-01-30', 70000], ['Love’s', '', '2026-02-04', 50000]]);
    const rows = p.json.rows.map((r: any) => ({ key: r.key, name: r.name, qboCents: r.qboCents, target: r.suggestion }));
    const r = await call('POST', '/books/cutover', co.office, { source: 'quickbooks', date: TODAY, rows, bills: p.json.bills, closeBooks: true });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ bills: 2, closedThrough: TODAY });
    const by = await tb(co);
    expect(by.get('1000')).toBe(800000);
    expect(by.get('2000')).toBe(-120000); // matches QuickBooks' A/P through the bills
    expect(by.get('3900')).toBe(-680000);
    const bills = (await call('GET', '/books/bills?status=open', co.office)).json.bills;
    expect(bills.map((b: any) => [b.vendor, b.number ?? '', b.dueDate, b.openCents]).sort()).toEqual([['Love’s', '', '2026-02-04', 50000], ['TA Truck Service', 'TA-55', '2026-01-30', 70000]]);
    expect((await call('GET', '/books', co.office)).json.closedThrough).toBe(TODAY);
    await checksOk(co);
  });
});

// ---------------------------------------------------------------- month close and export

describe('month close and the accountant export', () => {
  let co: Co;
  beforeAll(async () => { co = await company('Close'); });

  test('a month not over can’t close; bank lines to review block it', async () => {
    const thisMonth = TODAY.slice(0, 7);
    const csv = `Date,Description,Amount\n${TODAY},MYSTERY DEBIT,-12.00\n`;
    expect((await call('POST', '/books/bank/import', co.office, { accountId: co.acct['1000'], text: csv, filename: 's.csv' })).status).toBe(201);
    const r = (await call('GET', `/books/months/${thisMonth}`, co.office)).json;
    expect(r.ready).toBe(false);
    expect(r.blockers.join(' ')).toMatch(/isn’t over yet/);
    expect(r.blockers.join(' ')).toMatch(/1 line from Operating checking still to review/);
    expect((await call('POST', `/books/months/${thisMonth}/close`, co.office)).status).toBe(409);
    expect((await call('GET', '/books/months/2026-13', co.office)).status).toBe(400);
  });

  test('the export is a ZIP of CSVs with a README, the ledger and the statements', async () => {
    const id = `inv_t${rnd()}${rnd()}`;
    await db`insert into invoices (id, "companyId", number, "loadId", lines, total, status, "sentAt", "billedTo", "createdAt")
      values (${id}, ${co.companyId}, ${`INV-${rnd()}`}, ${co.loadId}, ${JSON.stringify([{ kind: 'linehaul', amount: 2150 }])}::jsonb, 2150, 'sent', now(), 'broker', now())`;
    const r = await call('GET', `/books/export?from=${TODAY.slice(0, 7)}-01&to=${TODAY}`, co.office);
    expect(r.status).toBe(200);
    expect(r.type).toBe('application/zip');
    // Walk the central directory: names, and each file's CRC matches its bytes.
    const v = new DataView(r.buf.buffer, r.buf.byteOffset, r.buf.byteLength);
    const end = r.buf.length - 22;
    expect(v.getUint32(end, true)).toBe(0x06054b50);
    const count = v.getUint16(end + 10, true);
    let at = v.getUint32(end + 16, true);
    const files = new Map<string, string>();
    for (let i = 0; i < count; i++) {
      const crc = v.getUint32(at + 16, true), size = v.getUint32(at + 20, true), nameLen = v.getUint16(at + 28, true), local = v.getUint32(at + 42, true);
      const name = new TextDecoder().decode(r.buf.slice(at + 46, at + 46 + nameLen));
      const start = local + 30 + v.getUint16(local + 26, true);
      const data = r.buf.slice(start, start + size);
      expect(crc32(data)).toBe(crc);
      files.set(name, new TextDecoder().decode(data));
      at += 46 + nameLen;
    }
    expect([...files.keys()]).toEqual(expect.arrayContaining(['README.txt', 'trial-balance.csv', 'profit-loss.csv', 'profit-loss-cash.csv', 'balance-sheet.csv', 'general-ledger.csv',
      'receivables-open.csv', 'payables-aging.csv', 'fixed-assets.csv', 'loans.csv', 'payroll.csv', `1099-${TODAY.slice(0, 4)}.csv`, 'reconciliations.csv', 'books-check.csv']));
    expect(files.get('general-ledger.csv')).toContain('Accounts receivable');
    expect(files.get('trial-balance.csv')!.split('\n').at(-2)).toBe(',Total,,2150.00,2150.00');
    expect(files.get('profit-loss-cash.csv')).toContain('Net profit,0.00');
  });

  test('last month closes when nothing blocks it, and is recorded', async () => {
    const r = (await call('GET', `/books/months/${lastMonth}`, co.office)).json;
    expect(r.blockers).toEqual([]);
    const c = await call('POST', `/books/months/${lastMonth}/close`, co.office);
    expect(c.status).toBe(200);
    expect((await call('GET', '/books', co.office)).json.closedThrough).toBe(c.json.closedThrough);
    expect((await call('GET', '/books/months', co.office)).json.closes[0]).toMatchObject({ period: lastMonth, closedBy: 'Owner' });
    expect((await call('POST', `/books/months/${lastMonth}/close`, co.office)).status).toBe(409);
  });
});
