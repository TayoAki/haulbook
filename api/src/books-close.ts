// Books month close and accountant export (plan 17, phase 4), after MCPBooks month-close.js and report-package.js.
//   readiness: what still stands in the way of closing a month. Blockers (the month hasn't ended, bank lines from
//   the month still in review, Books Check differences) stop the close; warnings (registers not reconciled through
//   the month end, delivered loads not invoiced, draft settlements) are shown but don't.
//   close: the period lock moves to the month end (only forward) and the close is recorded with its numbers.
//   export: a ZIP of CSV files for any date range, the month-close packet when the range is a month.
import { BooksError, closeThrough, isDay, localDay } from './books';
import { listAssets } from './books-assets';
import { listReconciliations } from './books-bank';
import { listLoans } from './books-loans';
import { apAging } from './books-payables';
import { listPayroll } from './books-payroll';
import { listReceivables } from './books-receivables';
import { balanceSheet, checks, generalLedger, profitLoss, trialBalance } from './books-reports';
import { sweep } from './books-sync';
import { csv1099, report1099 } from './books-tax';
import { json, sql } from './db';

const lastDay = (period: string) => new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).toISOString().slice(0, 10);
const isPeriod = (p: unknown): p is string => typeof p === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(p);
const dollars = (c: number) => (c / 100).toFixed(2);

export async function readiness(companyId: string, period: string, tz: string, today: string) {
  if (!isPeriod(period)) throw new BooksError(400, 'Pick a month (YYYY-MM).');
  await sweep(companyId);
  const from = `${period}-01`, to = lastDay(period);
  const blockers: string[] = [], warnings: string[] = [];
  if (to >= today) blockers.push(`The month isn’t over yet (it ends ${to}).`);
  const review = await sql`select a.name, count(*)::int as n from books_bank_lines b join books_accounts a on a.id = b."accountId"
    where b."companyId" = ${companyId} and b.state = 'review' and b.date between ${from}::date and ${to}::date group by a.name order by a.name`;
  for (const r of review) blockers.push(`${r.n} ${r.n === 1 ? 'line' : 'lines'} from ${r.name} still to review in Bank.`);
  const c = await checks(companyId, tz, today);
  for (const r of c.rows) if (r.differenceCents) blockers.push(`Books Check: ${r.label} is off by $${dollars(Math.abs(r.differenceCents))}.`);
  if (c.unbalancedEntries) blockers.push(`${c.unbalancedEntries} entries don’t balance.`);
  // Registers with money in them or activity this month, and the statement they are reconciled through.
  const regs = await sql`select a.id, a.name, a.register,
      (select max("statementDate")::text from books_reconciliations r where r."accountId" = a.id) as "reconciledThrough",
      exists (select 1 from books_lines l join books_entries e on e.id = l."entryId" where l."accountId" = a.id and e.date <= ${to}::date) as used
    from books_accounts a where a."companyId" = ${companyId} and a.register is not null and a.active order by a.code`;
  for (const r of regs) {
    if (!r.used) continue;
    if (!r.reconciledThrough || r.reconciledThrough < to) warnings.push(`${r.name} is ${r.reconciledThrough ? `reconciled through ${r.reconciledThrough}` : 'not reconciled'}; reconcile its statement through ${to}.`);
  }
  const loads = await sql`select l."loadNumber", l."deliveredAt" from loads l where l."companyId" = ${companyId} and l."deliveredAt" is not null and l.status <> 'cancelled'
    and not exists (select 1 from invoices i where i."loadId" = l.id and (i."sentAt" is not null or i."exportedAt" is not null or i.status <> 'draft')) order by l."deliveredAt" limit 200`;
  const unbilled = loads.filter((l: any) => { const d = localDay(l.deliveredAt, tz); return d >= from && d <= to; });
  if (unbilled.length) warnings.push(`${unbilled.length} ${unbilled.length === 1 ? 'load' : 'loads'} delivered this month without an invoice sent: ${unbilled.slice(0, 8).map((l: any) => l.loadNumber).join(', ')}${unbilled.length > 8 ? '…' : ''}.`);
  const [drafts] = await sql`select count(*)::int as n from settlements where "companyId" = ${companyId} and status = 'draft' and "periodEnd" between ${from}::date and ${to}::date`;
  if (drafts.n) warnings.push(`${drafts.n} driver ${drafts.n === 1 ? 'statement' : 'statements'} for periods ending this month still in draft.`);
  const [s] = await sql`select "closedThrough"::text as "closedThrough" from books_settings where "companyId" = ${companyId}`;
  const [closed] = await sql`select "closedAt", "closedBy", summary from books_month_closes where "companyId" = ${companyId} and period = ${period}`;
  const pl = await profitLoss(companyId, { from, to }, today);
  return {
    period, from, to, blockers, warnings, ready: !blockers.length,
    closedThrough: s?.closedThrough ?? null, closed: !!(s?.closedThrough && s.closedThrough >= to),
    closedAt: closed?.closedAt ?? undefined,
    summary: { incomeCents: pl.incomeCents, expenseCents: pl.expenseCents, netCents: pl.netCents },
  };
}

/** Close a month: nothing can be dated on or before its last day after this. Refused while anything blocks it. */
export async function closeMonth(companyId: string, period: string, actorId: string, tz: string, today: string) {
  const r = await readiness(companyId, period, tz, today);
  if (r.closed) throw new BooksError(409, `Books are already closed through ${r.closedThrough}.`);
  if (r.blockers.length) throw new BooksError(409, `Not ready to close: ${r.blockers.join(' ')}`);
  await closeThrough(companyId, r.to, today);
  await sql`insert into books_month_closes ("companyId", period, "closedBy", summary) values (${companyId}, ${period}, ${actorId}, ${json({ ...r.summary, warnings: r.warnings })}::jsonb)
    on conflict ("companyId", period) do update set "closedAt" = now(), "closedBy" = excluded."closedBy", summary = excluded.summary`;
  return { period, closedThrough: r.to, warnings: r.warnings };
}

export async function listCloses(companyId: string) {
  const rs = await sql`select c.period, c."closedAt", c.summary, u.name as "closedBy" from books_month_closes c left join users u on u.id = c."closedBy"
    where c."companyId" = ${companyId} order by c.period desc limit 36`;
  return rs.map((r: any) => ({ period: r.period, closedAt: new Date(r.closedAt).toISOString(), closedBy: r.closedBy ?? undefined, summary: typeof r.summary === 'string' ? JSON.parse(r.summary) : r.summary }));
}

// ---------------------------------------------------------------- the export

const cell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s; // no spreadsheet formulas from names
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const csv = (rows: unknown[][]) => rows.map((r) => r.map(cell).join(',')).join('\n') + '\n';

/** Every file of the accountant export for a date range, as [name, CSV text]. */
export async function exportFiles(companyId: string, from: string, to: string, tz: string, today: string): Promise<[string, string][]> {
  if (!isDay(from) || !isDay(to) || from > to) throw new BooksError(400, 'Pick the dates to export.');
  await sweep(companyId);
  const [co] = await sql`select name from companies where id = ${companyId}`;
  const files: [string, string][] = [];
  const tb = await trialBalance(companyId, { to }, today);
  files.push(['trial-balance.csv', csv([['Code', 'Account', 'Type', 'Debit', 'Credit'], ...tb.rows.map((r: any) => [r.code, r.name, r.type, dollars(r.debitCents), dollars(r.creditCents)]),
    ['', 'Total', '', dollars(tb.debitCents), dollars(tb.creditCents)]])]);
  for (const basis of ['accrual', 'cash'] as const) {
    const pl = await profitLoss(companyId, { from, to, basis }, today);
    files.push([basis === 'cash' ? 'profit-loss-cash.csv' : 'profit-loss.csv', csv([['Section', 'Code', 'Account', 'Amount'],
      ...pl.income.map((a: any) => ['Income', a.code, a.name, dollars(a.cents)]), ['Income', '', 'Total income', dollars(pl.incomeCents)],
      ...pl.expense.map((a: any) => ['Expense', a.code, a.name, dollars(a.cents)]), ['Expense', '', 'Total expenses', dollars(pl.expenseCents)],
      ['', '', 'Net profit', dollars(pl.netCents)]])]);
  }
  const bs = await balanceSheet(companyId, { to }, today);
  files.push(['balance-sheet.csv', csv([['Section', 'Code', 'Account', 'Amount'],
    ...bs.assets.map((a: any) => ['Assets', a.code, a.name, dollars(a.cents)]), ['Assets', '', 'Total assets', dollars(bs.assetsCents)],
    ...bs.liabilities.map((a: any) => ['Liabilities', a.code, a.name, dollars(a.cents)]), ['Liabilities', '', 'Total liabilities', dollars(bs.liabilitiesCents)],
    ...bs.equity.map((a: any) => ['Equity', a.code, a.name, dollars(a.cents)]), ['Equity', '', 'Earnings to date', dollars(bs.earningsCents)], ['Equity', '', 'Total equity', dollars(bs.equityCents)]])]);
  const gl = await generalLedger(companyId, { from, to }, today);
  const all = gl.accounts.flatMap((a: any) => a.lines.map((l: any) => ({ ...l, code: a.code, account: a.name })));
  const ids = (k: string) => [...new Set(all.map((l: any) => l[k]).filter(Boolean))] as string[];
  const map = (rows: any[]) => new Map<string, string>(rows.map((r: any) => [r.id, r.label]));
  const t = ids('truckId'), ld = ids('loadId'), d = ids('driverId');
  const trucks = map(t.length ? await sql`select id, unit as label from trucks where id in ${sql(t)}` : []);
  const loads = map(ld.length ? await sql`select id, "loadNumber" as label from loads where id in ${sql(ld)}` : []);
  const drivers = map(d.length ? await sql`select id, name as label from users where id in ${sql(d)}` : []);
  all.sort((a: any, b: any) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));
  files.push(['general-ledger.csv', csv([['Date', 'Entry', 'Source', 'Description', 'Code', 'Account', 'Debit', 'Credit', 'Memo', 'Truck', 'Load', 'Driver'],
    ...all.map((l: any) => [l.date, l.entryId, l.source, l.description, l.code, l.account, dollars(l.debitCents), dollars(l.creditCents), l.memo ?? '',
      trucks.get(l.truckId) ?? '', loads.get(l.loadId) ?? '', drivers.get(l.driverId) ?? ''])])]);
  const ar = await listReceivables(companyId, {});
  files.push(['receivables-open.csv', csv([['Invoice', 'Load', 'Broker', 'Sent', 'Total', 'Paid', 'Open in Books', 'Rebilled as'],
    ...ar.map((i: any) => [i.number, i.loadNumber, i.broker ?? '', i.sentAt?.slice(0, 10) ?? '', dollars(i.totalCents), dollars(i.paidCents), dollars(i.openCents), i.rebilledAs ?? ''])])]);
  const ap = await apAging(companyId, to);
  files.push(['payables-aging.csv', csv([['Vendor', 'Bill', 'Date', 'Due', 'Days past due', 'Bucket', 'Open'],
    ...ap.vendors.flatMap((v: any) => v.bills.map((b: any) => [v.vendor, b.number ?? '', b.date, b.dueDate, b.daysPastDue, b.bucket, dollars(b.openCents)]))])]);
  const assets = await listAssets(companyId, to);
  files.push(['fixed-assets.csv', csv([['Asset', 'Kind', 'Truck', 'Bought', 'Cost', 'Method', 'Life (months)', 'Salvage', `Depreciated through ${to}`, 'Book value', 'Sold', 'Proceeds', 'Void'],
    ...assets.map((a: any) => [a.name, a.kind, a.truckUnit ?? '', a.acquiredOn, dollars(a.costCents), a.method, a.lifeMonths, dollars(a.salvageCents), dollars(a.depreciatedCents),
      dollars(a.bookValueCents), a.disposedOn ?? '', a.proceedsCents != null ? dollars(a.proceedsCents) : '', a.voided ? 'yes' : ''])])]);
  const loans = await listLoans(companyId, today);
  files.push(['loans.csv', csv([['Lender', 'For', 'Borrowed', 'Rate %', 'Months', 'Payment', 'Balance now', 'Interest paid', 'Void'],
    ...loans.map((l: any) => [l.lender, l.assetName ?? l.name ?? '', dollars(l.principalCents), l.ratePct, l.termMonths, dollars(l.paymentCents), dollars(l.balanceCents), dollars(l.interestPaidCents), l.voided ? 'yes' : ''])])]);
  const pay = await listPayroll(companyId);
  files.push(['payroll.csv', csv([['Pay date', 'Reference', 'Employee', 'Gross', 'Taxes withheld', 'Deductions', 'Employer taxes', 'Net', 'Void'],
    ...pay.runs.filter((r: any) => r.payDate >= from && r.payDate <= to).flatMap((r: any) => r.lines.map((l: any) => [r.payDate, r.reference, l.name, dollars(l.grossCents),
      dollars(l.withheldCents), dollars(l.deductionsCents), dollars(l.employerCents), dollars(l.netCents), r.voided ? 'yes' : '']))])]);
  files.push([`1099-${to.slice(0, 4)}.csv`, csv1099(await report1099(companyId, { year: Number(to.slice(0, 4)) }))]);
  const regs = await sql`select id, name from books_accounts where "companyId" = ${companyId} and register is not null order by code`;
  const recs: unknown[][] = [['Account', 'Statement date', 'Opening', 'Ending', 'Lines cleared']];
  for (const r of regs) for (const x of await listReconciliations(companyId, r.id)) recs.push([r.name, x.statementDate, dollars(x.openingCents), dollars(x.endingCents), x.lines]);
  files.push(['reconciliations.csv', csv(recs)]);
  const c = await checks(companyId, tz, today);
  files.push(['books-check.csv', csv([['Check', 'Ledger', 'HaulBook records', 'Difference'], ...c.rows.map((r: any) => [r.label, dollars(r.ledgerCents), dollars(r.recordsCents), dollars(r.differenceCents)]),
    ['Entries that do not balance', '', '', c.unbalancedEntries]])]);
  files.unshift(['README.txt', [
    `HaulBook Books export for ${co?.name ?? 'the company'}`, `Period: ${from} to ${to} (balances as of ${to}). Made ${today}.`, '',
    'Amounts are US dollars. Debits and credits are positive numbers in their own columns.',
    'profit-loss.csv is on an accrual basis; profit-loss-cash.csv counts income and costs when paid.',
    'general-ledger.csv has every line in the period, with the truck, load and driver it is tagged with.',
    'Invoices, factoring, settlements, fuel and depreciation post themselves from HaulBook; books-check.csv shows the ledger agrees with those records.',
    `fixed-assets.csv shows depreciation through ${to}; loans.csv and receivables-open.csv are as of the day of the export.`,
  ].join('\n') + '\n']);
  return files;
}

// ---------------------------------------------------------------- a small ZIP writer (stored, no compression)

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(data: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A ZIP archive of the files, stored uncompressed (every unzip tool reads it). */
export function zip(files: [string, string | Uint8Array][], when = new Date()): Uint8Array {
  const enc = new TextEncoder();
  const dosTime = (when.getUTCHours() << 11) | (when.getUTCMinutes() << 5) | (when.getUTCSeconds() >> 1);
  const dosDate = ((when.getUTCFullYear() - 1980) << 9) | ((when.getUTCMonth() + 1) << 5) | when.getUTCDate();
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = enc.encode(name), data = typeof content === 'string' ? enc.encode(content) : content;
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); local.setUint16(8, 0, true);
    local.setUint16(10, dosTime, true); local.setUint16(12, dosDate, true); local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true); local.setUint32(22, data.length, true); local.setUint16(26, nameBytes.length, true); local.setUint16(28, 0, true);
    parts.push(new Uint8Array(local.buffer), nameBytes, data);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true); cd.setUint16(10, 0, true);
    cd.setUint16(12, dosTime, true); cd.setUint16(14, dosDate, true); cd.setUint32(16, crc, true); cd.setUint32(20, data.length, true); cd.setUint32(24, data.length, true);
    cd.setUint16(28, nameBytes.length, true); cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of all) { out.set(p, at); at += p.length; }
  return out;
}
