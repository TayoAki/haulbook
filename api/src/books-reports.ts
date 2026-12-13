// Books reports (plan 17), from the ledger, accrual basis or (phase 2b) cash basis (books-cash.ts). Amounts are
// integer cents.
// Signs: a line's amount is + debit / - credit. Reports show each account in its normal direction: assets and
// expenses as debits, liabilities, equity and income as credits (so all usually read positive).
// The balance sheet adds one "Earnings to date" line (all income less all expenses to the day), as MCPBooks does:
// assets = liabilities + equity + earnings to date.
import { BooksError, DEBIT_NORMAL, isDay, type AccountType } from './books';
import { cashTransform, type CEntry, type CLine, type Emitted } from './books-cash';
import { assetBooks } from './books-assets';
import { loanBalancesCents } from './books-loans';
import { openBillsCents } from './books-payables';
import { payrollLiabilities } from './books-payroll';
import { desiredFor } from './books-sync';
import { sql } from './db';

export type Basis = 'accrual' | 'cash';
const basisOf = (v: unknown): Basis => {
  if (v === undefined || v === null || v === '' || v === 'accrual') return 'accrual';
  if (v === 'cash') return 'cash';
  throw new BooksError(400, 'Basis is accrual or cash.');
};

/** The company's ledger on a cash basis (every line, all dates). */
export async function cashLedger(companyId: string): Promise<Emitted[]> {
  const es = await sql`select id, date::text as date, source, "sourceKey", "reversesId" from books_entries where "companyId" = ${companyId} order by date, "createdAt", id`;
  const entries: CEntry[] = es.map((e: any, i: number) => ({ id: e.id, date: e.date, source: e.source, sourceKey: e.sourceKey ?? null, reversesId: e.reversesId ?? null, seq: i }));
  const ls = await sql`select l."entryId", l."accountId", a.purpose, l."amountCents"::bigint as cents, l."truckId", l."loadId", l."driverId", l."docKey"
    from books_lines l join books_accounts a on a.id = l."accountId" where l."companyId" = ${companyId}`;
  const lines: CLine[] = ls.map((l: any) => ({ entryId: l.entryId, accountId: l.accountId, purpose: l.purpose ?? null, amountCents: Number(l.cents),
    truckId: l.truckId ?? null, loadId: l.loadId ?? null, driverId: l.driverId ?? null, docKey: l.docKey ?? null }));
  return cashTransform(entries, lines);
}

const yearStart = (today: string) => `${today.slice(0, 4)}-01-01`;
const normal = (type: AccountType, cents: number) => (DEBIT_NORMAL.has(type) ? cents : -cents);

function range(q: { from?: string; to?: string }, today: string) {
  const to = q.to ?? today, from = q.from ?? yearStart(to);
  if (!isDay(from) || !isDay(to)) throw new BooksError(400, 'Dates are YYYY-MM-DD.');
  if (from > to) throw new BooksError(400, 'The start date is after the end date.');
  return { from, to };
}

interface AcctSum { id: string; code: string; name: string; type: AccountType; purpose: string | null; cents: number }

/** Per-account sums over a date range (from = null: from the beginning). */
async function sums(companyId: string, from: string | null, to: string, basis: Basis = 'accrual'): Promise<AcctSum[]> {
  if (basis === 'cash') {
    const accts = await sql`select id, code, name, type, purpose from books_accounts where "companyId" = ${companyId} order by code`;
    const by = new Map<string, number>();
    for (const l of await cashLedger(companyId)) {
      if (l.date > to || (from && l.date < from)) continue;
      by.set(l.accountId, (by.get(l.accountId) ?? 0) + l.amountCents);
    }
    return accts.map((r: any) => ({ id: r.id, code: r.code, name: r.name, type: r.type as AccountType, purpose: r.purpose ?? null, cents: by.get(r.id) ?? 0 }));
  }
  const rs = await sql`select a.id, a.code, a.name, a.type, a.purpose,
      coalesce(sum(l."amountCents") filter (where e.id is not null), 0)::bigint as cents
    from books_accounts a
      left join books_lines l on l."accountId" = a.id
      left join books_entries e on e.id = l."entryId" and e.date <= ${to}::date and (${from}::date is null or e.date >= ${from}::date)
    where a."companyId" = ${companyId} group by a.id order by a.code`;
  return rs.map((r: any) => ({ id: r.id as string, code: r.code as string, name: r.name as string, type: r.type as AccountType, purpose: r.purpose as string | null, cents: Number(r.cents) }));
}

export async function trialBalance(companyId: string, q: { to?: string; basis?: string }, today: string) {
  const { to } = range({ from: '1900-01-01', to: q.to }, today);
  const basis = basisOf(q.basis);
  const rows = (await sums(companyId, null, to, basis)).filter((a) => a.cents !== 0)
    .map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type, debitCents: Math.max(0, a.cents), creditCents: Math.max(0, -a.cents) }));
  const debitCents = rows.reduce((s, r) => s + r.debitCents, 0), creditCents = rows.reduce((s, r) => s + r.creditCents, 0);
  return { to, basis, rows, debitCents, creditCents, balanced: debitCents === creditCents };
}

export async function profitLoss(companyId: string, q: { from?: string; to?: string; by?: string; basis?: string }, today: string) {
  const { from, to } = range(q, today);
  const basis = basisOf(q.basis);
  const accounts = (await sums(companyId, from, to, basis)).filter((a) => a.type === 'income' || a.type === 'expense');
  const income = accounts.filter((a) => a.type === 'income').map((a) => ({ id: a.id, code: a.code, name: a.name, cents: normal(a.type, a.cents) }));
  const expense = accounts.filter((a) => a.type === 'expense').map((a) => ({ id: a.id, code: a.code, name: a.name, cents: normal(a.type, a.cents) }));
  const incomeCents = income.reduce((s, a) => s + a.cents, 0), expenseCents = expense.reduce((s, a) => s + a.cents, 0);
  const out: any = { from, to, basis, income: income.filter((a) => a.cents), expense: expense.filter((a) => a.cents), incomeCents, expenseCents, netCents: incomeCents - expenseCents };
  if (q.by) out.groups = await byDimension(companyId, q.by, from, to, basis);
  return out;
}

/** Profit by truck, load or driver: income less expense per tag, plus what carries no tag. */
async function byDimension(companyId: string, by: string, from: string, to: string, basis: Basis = 'accrual') {
  const col = by === 'truck' ? 'truckId' : by === 'load' ? 'loadId' : by === 'driver' ? 'driverId' : null;
  if (!col) throw new BooksError(400, 'Group by truck, load or driver.');
  const tagOf = (r: any) => (col === 'truckId' ? r.truckId : col === 'loadId' ? r.loadId : r.driverId) ?? null;
  let raw: any[];
  if (basis === 'cash') {
    const types = new Map<string, string>((await sql`select id, type from books_accounts where "companyId" = ${companyId}`).map((a: any) => [a.id, a.type]));
    raw = (await cashLedger(companyId)).filter((l) => l.date >= from && l.date <= to && (types.get(l.accountId) === 'income' || types.get(l.accountId) === 'expense'))
      .map((l) => ({ truckId: l.truckId, loadId: l.loadId, driverId: l.driverId, type: types.get(l.accountId), cents: l.amountCents }));
  } else {
    raw = await sql`select l."truckId", l."loadId", l."driverId", a.type, sum(l."amountCents")::bigint as cents
      from books_lines l join books_entries e on e.id = l."entryId" join books_accounts a on a.id = l."accountId"
      where l."companyId" = ${companyId} and a.type in ('income', 'expense') and e.date between ${from}::date and ${to}::date
      group by 1, 2, 3, 4`;
  }
  const rs = raw.map((r: any) => ({ tag: tagOf(r), type: r.type, cents: r.cents }));
  const tags = [...new Set(rs.map((r: any) => r.tag).filter(Boolean))] as string[];
  const names = new Map<string, string>();
  if (tags.length) {
    const named = col === 'truckId' ? await sql`select id, unit as label from trucks where id in ${sql(tags)}`
      : col === 'loadId' ? await sql`select id, "loadNumber" as label from loads where id in ${sql(tags)}`
      : await sql`select id, name as label from users where id in ${sql(tags)}`;
    for (const n of named) names.set(n.id, n.label);
  }
  const groups = new Map<string, { key: string | null; label: string; incomeCents: number; expenseCents: number }>();
  for (const r of rs) {
    const key = r.tag ?? null;
    const g = groups.get(key ?? '') ?? { key, label: key ? names.get(key) ?? key : 'Not tagged', incomeCents: 0, expenseCents: 0 };
    if (r.type === 'income') g.incomeCents += -Number(r.cents);
    else g.expenseCents += Number(r.cents);
    groups.set(key ?? '', g);
  }
  return [...groups.values()].map((g) => ({ ...g, netCents: g.incomeCents - g.expenseCents }))
    .sort((a, b) => (a.key === null ? 1 : b.key === null ? -1 : b.netCents - a.netCents));
}

export async function balanceSheet(companyId: string, q: { to?: string; basis?: string }, today: string) {
  const { to } = range({ from: '1900-01-01', to: q.to }, today);
  const basis = basisOf(q.basis);
  const all = await sums(companyId, null, to, basis);
  const section = (type: AccountType) => all.filter((a) => a.type === type && a.cents !== 0).map((a) => ({ id: a.id, code: a.code, name: a.name, cents: normal(type, a.cents) }));
  const assets = section('asset'), liabilities = section('liability'), equity = section('equity');
  const earningsCents = -all.filter((a) => a.type === 'income' || a.type === 'expense').reduce((s, a) => s + a.cents, 0);
  const sum = (xs: { cents: number }[]) => xs.reduce((s, a) => s + a.cents, 0);
  const assetsCents = sum(assets), liabilitiesCents = sum(liabilities), equityCents = sum(equity) + earningsCents;
  return { to, basis, assets, liabilities, equity, earningsCents, assetsCents, liabilitiesCents, equityCents, balanced: assetsCents === liabilitiesCents + equityCents };
}

export async function generalLedger(companyId: string, q: { from?: string; to?: string; accountId?: string }, today: string) {
  const { from, to } = range(q, today);
  const accts = await sql`select id, code, name, type from books_accounts where "companyId" = ${companyId}
    and (${q.accountId ?? null}::text is null or id = ${q.accountId ?? null}) order by code`;
  if (q.accountId && !accts.length) throw new BooksError(404, 'Account not found.');
  const opening = new Map<string, number>(
    (await sql`select l."accountId", sum(l."amountCents")::bigint as cents from books_lines l join books_entries e on e.id = l."entryId"
      where l."companyId" = ${companyId} and e.date < ${from}::date group by 1`).map((r: any) => [r.accountId, Number(r.cents)]));
  const lines = await sql`select l.id, l."accountId", l."amountCents"::bigint as cents, l.memo, l."truckId", l."loadId", l."driverId",
      e.id as "entryId", e.date::text as date, e.description, e.source, e."reversesId"
    from books_lines l join books_entries e on e.id = l."entryId"
    where l."companyId" = ${companyId} and e.date between ${from}::date and ${to}::date
      and (${q.accountId ?? null}::text is null or l."accountId" = ${q.accountId ?? null})
    order by e.date, e."createdAt", l.id`;
  const byAcct = new Map<string, any[]>();
  for (const l of lines) (byAcct.get(l.accountId) ?? byAcct.set(l.accountId, []).get(l.accountId)!).push(l);
  const out = [];
  for (const a of accts) {
    const ls = byAcct.get(a.id) ?? [];
    const open = opening.get(a.id) ?? 0;
    if (!ls.length && !open && !q.accountId) continue;
    let bal = open;
    out.push({
      id: a.id, code: a.code, name: a.name, type: a.type, openingCents: open,
      lines: ls.map((l: any) => {
        bal += Number(l.cents);
        return { id: l.id, entryId: l.entryId, date: l.date, description: l.description, memo: l.memo || undefined, source: l.source, debitCents: Math.max(0, Number(l.cents)), creditCents: Math.max(0, -Number(l.cents)), balanceCents: bal, truckId: l.truckId ?? undefined, loadId: l.loadId ?? undefined, driverId: l.driverId ?? undefined };
      }),
      closingCents: bal,
    });
  }
  return { from, to, accounts: out };
}

/**
 * Books Check: the ledger agrees with HaulBook's own records. Each control account's balance is compared with what
 * the records call for (open receivables less credits and write-offs, factor reserves held, driver pay owed, open
 * bills, advances not yet taken back, escrow held), and every entry must balance. All differences zero = the books
 * tie out.
 */
export async function checks(companyId: string, tz: string, today: string) {
  const wanted = await desiredFor(companyId, tz, today);
  const expect = (purpose: string) => wanted.reduce((s, c) => s + c.lines.filter((l) => l.purpose === purpose).reduce((t, l) => t + l.cents, 0), 0);
  const ledger = new Map<string, number>(
    (await sql`select a.purpose, coalesce(sum(l."amountCents"), 0)::bigint as cents from books_accounts a left join books_lines l on l."accountId" = a.id
      where a."companyId" = ${companyId} and a.purpose in ('ar', 'factor-reserve', 'driver-pay-payable', 'ap', 'driver-advances', 'escrow',
        'equipment', 'accumulated-depreciation', 'equipment-loans', 'payroll-taxes-payable', 'payroll-deductions-payable') group by a.purpose`).map((r: any) => [r.purpose, Number(r.cents)]));
  const [adj] = await sql`select coalesce(sum("amountCents"), 0)::bigint as cents from books_invoice_adjustments where "companyId" = ${companyId} and "voidedAt" is null`;
  const assets = await assetBooks(companyId, today);
  const payroll = await payrollLiabilities(companyId);
  // Escrow HaulBook holds per its escrow ledger, plus returns recorded there that no approved statement has paid out yet.
  const [esc] = await sql`select coalesce((select sum(amount) from escrow_ledger where "companyId" = ${companyId}), 0) as held,
      coalesce((select sum(d.amount) from deductions d left join settlements s on s.id = d."settlementId"
        where d."companyId" = ${companyId} and d.kind = 'adjustment' and d.source = 'escrow' and d.active
          and (s.id is null or s.status not in ('approved', 'paid'))), 0) as pending`;
  const rows = [
    { key: 'ar', label: 'Accounts receivable vs open invoices, less credits and write-offs', ledgerCents: ledger.get('ar') ?? 0, recordsCents: expect('ar') - Number(adj.cents) },
    { key: 'factor-reserve', label: 'Factor reserve vs reserves still held', ledgerCents: ledger.get('factor-reserve') ?? 0, recordsCents: expect('factor-reserve') },
    { key: 'driver-pay-payable', label: 'Driver pay payable vs approved, unpaid settlements', ledgerCents: -(ledger.get('driver-pay-payable') ?? 0), recordsCents: -expect('driver-pay-payable') },
    { key: 'ap', label: 'Accounts payable vs open bills', ledgerCents: -(ledger.get('ap') ?? 0), recordsCents: await openBillsCents(companyId) },
    { key: 'driver-advances', label: 'Driver advances vs advances not yet taken back', ledgerCents: ledger.get('driver-advances') ?? 0, recordsCents: expect('driver-advances') },
    { key: 'escrow', label: 'Driver escrow held vs escrow balances', ledgerCents: -(ledger.get('escrow') ?? 0), recordsCents: Math.round((Number(esc.held) + Number(esc.pending)) * 100) },
    { key: 'equipment', label: 'Trucks and trailers vs assets on the books', ledgerCents: ledger.get('equipment') ?? 0, recordsCents: assets.costCents },
    { key: 'accumulated-depreciation', label: 'Accumulated depreciation vs depreciation schedules', ledgerCents: -(ledger.get('accumulated-depreciation') ?? 0), recordsCents: assets.accumulatedCents },
    { key: 'equipment-loans', label: 'Equipment loans vs loan balances', ledgerCents: -(ledger.get('equipment-loans') ?? 0), recordsCents: await loanBalancesCents(companyId) },
    { key: 'payroll-taxes-payable', label: 'Payroll taxes payable vs payroll runs less tax payments', ledgerCents: -(ledger.get('payroll-taxes-payable') ?? 0), recordsCents: payroll.taxesCents },
    { key: 'payroll-deductions-payable', label: 'Payroll deductions payable vs payroll runs less payments', ledgerCents: -(ledger.get('payroll-deductions-payable') ?? 0), recordsCents: payroll.deductionsCents },
  ].map((r) => ({ ...r, differenceCents: r.ledgerCents - r.recordsCents }));
  const [bad] = await sql`select count(*)::int as n from (
      select e.id from books_entries e left join books_lines l on l."entryId" = e.id where e."companyId" = ${companyId}
      group by e.id having count(l.id) < 2 or coalesce(sum(l."amountCents"), 0) <> 0) x`;
  const unbalanced = bad?.n ?? 0;
  return { rows, unbalancedEntries: unbalanced, ok: unbalanced === 0 && rows.every((r) => r.differenceCents === 0) };
}
