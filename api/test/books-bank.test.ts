// Books phase 2a (plan 17): expenses, bank and card statement import, the review queue (match one line or a group,
// add, exclude, undo), category rules, and statement reconciliation. Modeled on MCPBooks' banking tests.
// Run against a live server like e2e.test.ts: API_URL, SETUP_KEY, DATABASE_URL, PLATFORM_ADMIN_TOKEN (scripts/test-env.sh).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';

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
const us = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;

let office = '', companyId = '', truckId = '', loadId = '';
const acct: Record<string, string> = {};

async function tb() {
  const r = await call('GET', '/books/reports/trial-balance', office);
  expect(r.json.balanced).toBe(true);
  return new Map<string, number>(r.json.rows.map((x: any) => [x.code, x.debitCents - x.creditCents]));
}
async function lines(accountId = acct['1000'], state?: string) {
  const r = await call('GET', `/books/bank/${accountId}/lines${state ? `?state=${state}` : ''}`, office);
  expect(r.status).toBe(200);
  return r.json.lines as any[];
}
const byDesc = (ls: any[], d: string) => ls.find((l) => l.description.includes(d));
async function importCsv(text: string, accountId = acct['1000'], flip = false) {
  const r = await call('POST', '/books/bank/import', office, { accountId, text, filename: 'statement.csv', flip });
  expect(r.status).toBe(201);
  return r.json;
}

beforeAll(async () => {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Bank ${rnd()} (safe to delete)`, name: 'Owner', email: `bank-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  office = r.json.token;
  companyId = (await db`select "companyId" from users where id = ${r.json.user.id}`)[0].companyId;
  expect((await call('PATCH', `/admin/companies/${companyId}/books-beta`, '', { on: true }, { 'x-admin-token': ADMIN })).status).toBe(200);
  for (const a of (await call('GET', '/books/accounts', office)).json.accounts) acct[a.code] = a.id;
  truckId = (await call('POST', '/trucks', office, { unit: `T${rnd()}` })).json.id;
  const l = await call('POST', '/loads', office, { loadNumber: `K-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: new Date(Date.now() - 12 * 864e5).toISOString(), deliveryAt: new Date(Date.now() - 11 * 864e5).toISOString(), rate: 1000 });
  loadId = l.json.id;
  await db`update loads set "truckId" = ${truckId} where id = ${loadId}`;
});

describe('expenses', () => {
  let repair = '';
  test('a repair paid from checking: expense tagged to the truck, checking down', async () => {
    const r = await call('POST', '/books/expenses', office, { date: ago(9), payee: "Joe's Diesel", fundingAccountId: acct['1000'], memo: 'Brakes', lines: [{ accountId: acct['5400'], amount: 850, truckId }] });
    expect(r.status).toBe(201);
    repair = r.json.id;
    const by = await tb();
    expect(by.get('5400')).toBe(85000);
    expect(by.get('1000')).toBe(-85000);
    const pl = await call('GET', '/books/reports/profit-loss?by=truck&from=2000-01-01', office);
    expect(pl.json.groups.find((g: any) => g.key === truckId).expenseCents).toBe(85000);
  });
  test('split across accounts, paid by card', async () => {
    const r = await call('POST', '/books/expenses', office, { date: ago(8), payee: 'TxTag and CAT Scale', fundingAccountId: acct['2200'], lines: [{ accountId: acct['5300'], amount: 40 }, { accountId: acct['5300'], amount: 12.5, memo: 'Scale' }] });
    expect(r.status).toBe(201);
    expect(r.json.totalCents).toBe(5250);
    expect((await tb()).get('2200')).toBe(-5250);
  });
  test('guards: a control account, a non-bank funding account, a zero line', async () => {
    expect((await call('POST', '/books/expenses', office, { date: ago(1), payee: 'X', fundingAccountId: acct['1000'], lines: [{ accountId: acct['1100'], amount: 5 }] })).status).toBe(422);
    expect((await call('POST', '/books/expenses', office, { date: ago(1), payee: 'X', fundingAccountId: acct['5400'], lines: [{ accountId: acct['5500'], amount: 5 }] })).status).toBe(400);
    expect((await call('POST', '/books/expenses', office, { date: ago(1), payee: 'X', fundingAccountId: acct['1000'], lines: [{ accountId: acct['5500'], amount: 0 }] })).status).toBe(400);
  });
  test('void: a reversal, listed as void; the ledger route refuses it; twice refused', async () => {
    const x = await call('POST', '/books/expenses', office, { date: ago(7), payee: 'Wrong entry', fundingAccountId: acct['1000'], lines: [{ accountId: acct['5500'], amount: 99 }] });
    const list = (await call('GET', '/books/expenses', office)).json.expenses;
    const entryId = list.find((e: any) => e.id === x.json.id).entryId;
    expect((await call('POST', `/books/entries/${entryId}/reverse`, office, {})).status).toBe(409);
    expect((await call('POST', `/books/expenses/${x.json.id}/void`, office, {})).status).toBe(200);
    expect((await call('POST', `/books/expenses/${x.json.id}/void`, office, {})).status).toBe(409);
    expect((await tb()).get('5500') ?? 0).toBe(0);
    expect((await call('GET', '/books/expenses', office)).json.expenses.find((e: any) => e.id === x.json.id).voided).toBe(true);
    expect(repair).toBeTruthy();
  });
});

describe('statement import', () => {
  test('CSV with an id column: preview, import, then the same file again is all duplicates', async () => {
    const csv = `Date,Description,Amount,Transaction ID\n${ago(9)},JOES DIESEL REPAIR,-850.00,T1\n${us(ago(6))},VERIZON WIRELESS,-64.99,T2\n${ago(5)},PILOT 4471 FUEL,-312.40,T3\n${ago(4)},LOVES 512 FUEL,-280.00,T4\n${ago(3)},OWNER DEPOSIT,"2,000.00",T5\n`;
    const p = await call('POST', '/books/bank/preview', office, { accountId: acct['1000'], text: csv });
    expect(p.status).toBe(200);
    expect({ count: p.json.count, fresh: p.json.newRows, in: p.json.inCents, out: p.json.outCents }).toEqual({ count: 5, fresh: 5, in: 200000, out: 85000 + 6499 + 31240 + 28000 });
    expect((await importCsv(csv)).newRows).toBe(5);
    const again = await importCsv(csv);
    expect({ n: again.newRows, d: again.duplicateRows }).toEqual({ n: 0, d: 5 });
  });
  test('debit and credit columns, US dates; identical rows without an id are both kept, and not twice', async () => {
    const csv = `Posting Date,Description,Debit,Credit\n${us(ago(2))},ATM FEE,3.00,\n${us(ago(2))},ATM FEE,3.00,\n`;
    expect((await importCsv(csv)).newRows).toBe(2);
    expect((await importCsv(csv)).duplicateRows).toBe(2);
  });
  test('OFX/QFX', async () => {
    const ofx = `OFXHEADER:100\nDATA:OFXSGML\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${ago(2).replace(/-/g, '')}120000<TRNAMT>-45.10<FITID>F-1<NAME>NAPA AUTO PARTS<MEMO>Filters</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>${ago(2).replace(/-/g, '')}<TRNAMT>15.00<FITID>F-2<NAME>REFUND</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    const r = await call('POST', '/books/bank/import', office, { accountId: acct['1000'], text: ofx, filename: 'stmt.qfx' });
    expect(r.status).toBe(201);
    expect(r.json.newRows).toBe(2);
    expect(byDesc(await lines(), 'NAPA AUTO PARTS · Filters').amountCents).toBe(-4510);
  });
  test('bad files are refused with a reason', async () => {
    expect((await call('POST', '/books/bank/preview', office, { accountId: acct['1000'], text: 'Name,Notes\nA,B\n' })).status).toBe(422);
    expect((await call('POST', '/books/bank/preview', office, { accountId: acct['1000'], file: Buffer.from('%PDF-1.4 x').toString('base64') })).status).toBe(422);
    expect((await call('POST', '/books/bank/preview', office, { accountId: acct['5400'], text: 'Date,Amount\n2026-01-01,1\n' })).status).toBe(400);
  });
});

describe('the review queue', () => {
  test('match one: the bank line for the repair matches the expense already in the books; the expense can no longer be voided', async () => {
    const ls = await lines();
    const joe = byDesc(ls, 'JOES DIESEL');
    expect(joe.candidates.length).toBeGreaterThan(0);
    const r = await call('POST', `/books/bank/lines/${joe.id}/match`, office, { lineIds: joe.candidates[0].lineIds });
    expect(r.status).toBe(200);
    const repair = (await call('GET', '/books/expenses', office)).json.expenses.find((e: any) => e.payee === "Joe's Diesel");
    expect((await call('POST', `/books/expenses/${repair.id}/void`, office, {})).status).toBe(409);
  });
  test('match a group: one factor deposit for two invoices funded the same day; a wrong total is refused', async () => {
    const day = new Date(Date.now() - 4 * 864e5);
    for (const amt of [950, 1425.5]) {
      await db`insert into invoices (id, "companyId", number, "loadId", lines, total, status, "sentAt", "billedTo", "fundedAt", "fundedAmount", "fundedFee", "reserveAmount")
        values (${`inv_k${rnd()}${rnd()}`}, ${companyId}, ${`INV-${rnd()}`}, ${loadId}, ${JSON.stringify([{ kind: 'linehaul', amount: amt + 50 }])}::jsonb, ${amt + 50}, 'sent', ${day}, 'factor', ${day}, ${amt}, 50, 0)`;
    }
    await importCsv(`Date,Description,Amount,Transaction ID\n${ymd(day)},RTS FINANCIAL ADVANCE,"2,375.50",G1\n${ymd(day)},RTS FINANCIAL ADVANCE 2,999.99,G2\n`);
    const ls = await lines();
    const dep = ls.find((l) => l.description === 'RTS FINANCIAL ADVANCE');
    const group = dep.candidates.find((c: any) => c.count === 2);
    expect(group.amountCents).toBe(237550);
    const wrong = ls.find((l) => l.description === 'RTS FINANCIAL ADVANCE 2');
    expect((await call('POST', `/books/bank/lines/${wrong.id}/match`, office, { lineIds: group.lineIds })).status).toBe(409);
    expect((await call('POST', `/books/bank/lines/${dep.id}/match`, office, { lineIds: group.lineIds })).status).toBe(200);
    expect((await call('POST', `/books/bank/lines/${wrong.id}/match`, office, { lineIds: group.lineIds })).status).toBe(409); // already linked
  });
  test('add, undo, add again: three register lines, history kept (MCPBooks)', async () => {
    const vz = byDesc(await lines(), 'VERIZON');
    expect((await call('POST', `/books/bank/lines/${vz.id}/add`, office, { categoryAccountId: acct['6100'] })).status).toBe(200);
    expect((await tb()).get('6100')).toBe(6499);
    expect((await call('POST', `/books/bank/lines/${vz.id}/undo`, office, {})).status).toBe(200);
    expect((await tb()).get('6100') ?? 0).toBe(0);
    expect((await call('POST', `/books/bank/lines/${vz.id}/add`, office, { categoryAccountId: acct['6100'] })).status).toBe(200);
    const [n] = await db`select count(*)::int as n from books_lines l join books_entries e on e.id = l."entryId"
      where e."companyId" = ${companyId} and l."accountId" = ${acct['1000']} and e.description like '%VERIZON WIRELESS'`;
    expect(n.n).toBe(3);
  });
  test('add to a control account is refused; exclude and restore', async () => {
    const owner = byDesc(await lines(), 'OWNER DEPOSIT');
    expect((await call('POST', `/books/bank/lines/${owner.id}/add`, office, { categoryAccountId: acct['1100'] })).status).toBe(422);
    const atm = byDesc(await lines(), 'ATM FEE');
    expect((await call('POST', `/books/bank/lines/${atm.id}/exclude`, office, {})).status).toBe(200);
    expect((await lines(acct['1000'], 'excluded')).length).toBe(1);
    expect((await call('POST', `/books/bank/lines/${atm.id}/restore`, office, {})).status).toBe(200);
    expect((await call('POST', `/books/bank/lines/${owner.id}/add`, office, { categoryAccountId: acct['3000'] })).status).toBe(200);
  });
});

describe('rules', () => {
  test('rules suggest; apply adds only the lines a rule covers, in one go', async () => {
    expect((await call('POST', '/books/bank/rules', office, { phrase: 'fuel', direction: 'out', categoryAccountId: acct['5100'] })).status).toBe(201);
    expect((await call('POST', '/books/bank/rules', office, { phrase: 'FUEL', direction: 'out', categoryAccountId: acct['5100'] })).status).toBe(409);
    expect((await call('POST', '/books/bank/rules', office, { phrase: 'rts', categoryAccountId: acct['1100'] })).status).toBe(422);
    const pilot = byDesc(await lines(), 'PILOT');
    expect(pilot.rule.categoryAccountId).toBe(acct['5100']);
    const before = (await lines(acct['1000'], 'review')).length;
    const r = await call('POST', `/books/bank/${acct['1000']}/apply-rules`, office, {});
    expect(r.json.added).toBe(2); // PILOT and LOVES
    expect((await lines(acct['1000'], 'review')).length).toBe(before - 2);
    expect((await tb()).get('5100')).toBe(31240 + 28000);
  });
});

describe('reconciliation', () => {
  let recId = '';
  test('the statement must tie exactly; then its lines are locked', async () => {
    // Clear what is left in review the simple way.
    for (const l of await lines(acct['1000'], 'review')) {
      if (l.description.includes('RTS FINANCIAL ADVANCE 2')) await call('POST', `/books/bank/lines/${l.id}/exclude`, office, {});
      else await call('POST', `/books/bank/lines/${l.id}/add`, office, { categoryAccountId: l.amountCents > 0 ? acct['4900'] : acct['6100'] });
    }
    const date = ago(1);
    const v = await call('GET', `/books/bank/${acct['1000']}/reconcile?date=${date}`, office);
    expect(v.status).toBe(200);
    expect(v.json.openingCents).toBe(0);
    const cleared = v.json.lines.filter((l: any) => l.cleared);
    const sum = cleared.reduce((s: number, l: any) => s + l.amountCents, 0);
    const off = await call('POST', `/books/bank/${acct['1000']}/reconcile`, office, { statementDate: date, endingCents: sum + 1, lineIds: cleared.map((l: any) => l.lineId) });
    expect(off.status).toBe(409);
    expect(off.json.error).toContain('Off by $0.01');
    const ok = await call('POST', `/books/bank/${acct['1000']}/reconcile`, office, { statementDate: date, endingCents: sum, lineIds: cleared.map((l: any) => l.lineId) });
    expect(ok.status).toBe(201);
    recId = ok.json.id;
    const vz = byDesc(await lines(), 'VERIZON');
    expect((await call('POST', `/books/bank/lines/${vz.id}/undo`, office, {})).status).toBe(409);
    expect((await call('POST', `/books/bank/${acct['1000']}/reconcile`, office, { statementDate: date, endingCents: sum, lineIds: [] })).status).toBe(409);
    const next = await call('GET', `/books/bank/${acct['1000']}/reconcile?date=${ymd(new Date())}`, office);
    expect(next.json.openingCents).toBe(sum);
  });
  test('the owner reopens the latest statement; then undo works again', async () => {
    expect((await call('DELETE', `/books/bank/reconciliations/${recId}`, office)).status).toBe(200);
    const vz = byDesc(await lines(), 'VERIZON');
    expect((await call('POST', `/books/bank/lines/${vz.id}/undo`, office, {})).status).toBe(200);
  });
  test('Books Check still ties out and every report balances', async () => {
    const c = await call('GET', '/books/reports/checks', office);
    expect(c.json.ok).toBe(true);
    expect((await call('GET', '/books/reports/balance-sheet', office)).json.balanced).toBe(true);
    const regs = (await call('GET', '/books/bank', office)).json.registers;
    expect(regs.map((r: any) => r.code)).toEqual(['1000', '2200']);
  });
});
