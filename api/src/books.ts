// Books (plan 17): the ledger core. Rules ported from MCPBooks (books.js post / reverse / openPeriod), in Postgres.
//   Money is integer cents; a line's amount is signed: + is a debit, - is a credit. Every entry balances.
//   Entries never change: a mistake gets a reversing entry (once). Nothing posts on or before closedThrough.
//   Control accounts (receivables, factor reserve, payables, driver pay payable, driver advances, escrow held) are
//   written only by their subledgers (books-sync.ts, bills, invoice corrections), never by a manual journal.
// Posting holds a per-company row lock (books_settings ... for update), so concurrent posts can't interleave.
import { id, sql } from './db';

export class BooksError extends Error {
  constructor(public status: 400 | 403 | 404 | 409 | 422, msg: string) {
    super(msg);
  }
}

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';
export const ACCOUNT_TYPES: AccountType[] = ['asset', 'liability', 'equity', 'income', 'expense'];
/** Assets and expenses grow with debits; the rest grow with credits. */
export const DEBIT_NORMAL = new Set<AccountType>(['asset', 'expense']);

export interface ChartAccount { code: string; name: string; type: AccountType; purpose: string }

/** The trucking chart every company starts with. `purpose` is how HaulBook finds an account; codes and names can change. */
export const CHART: ChartAccount[] = [
  { code: '1000', name: 'Operating checking', type: 'asset', purpose: 'bank' },
  { code: '1100', name: 'Accounts receivable', type: 'asset', purpose: 'ar' },
  { code: '1150', name: 'Factor reserve receivable', type: 'asset', purpose: 'factor-reserve' },
  { code: '1200', name: 'Driver advances', type: 'asset', purpose: 'driver-advances' },
  { code: '1500', name: 'Trucks and trailers', type: 'asset', purpose: 'equipment' },
  { code: '1510', name: 'Accumulated depreciation', type: 'asset', purpose: 'accumulated-depreciation' },
  { code: '2000', name: 'Accounts payable', type: 'liability', purpose: 'ap' },
  { code: '2100', name: 'Driver pay payable', type: 'liability', purpose: 'driver-pay-payable' },
  { code: '2150', name: 'Driver escrow held', type: 'liability', purpose: 'escrow' },
  { code: '2200', name: 'Fuel card payable', type: 'liability', purpose: 'fuel-card' },
  { code: '2300', name: 'Payroll taxes payable', type: 'liability', purpose: 'payroll-taxes-payable' },
  { code: '2310', name: 'Payroll deductions payable', type: 'liability', purpose: 'payroll-deductions-payable' },
  { code: '2400', name: 'Equipment loans', type: 'liability', purpose: 'equipment-loans' },
  { code: '3000', name: 'Owner equity', type: 'equity', purpose: 'equity' },
  { code: '3900', name: 'Opening balance equity', type: 'equity', purpose: 'opening' },
  { code: '4000', name: 'Linehaul revenue', type: 'income', purpose: 'linehaul' },
  { code: '4100', name: 'Accessorial revenue', type: 'income', purpose: 'accessorial' },
  { code: '4900', name: 'Other income', type: 'income', purpose: 'other-income' },
  { code: '4950', name: 'Gain or loss on equipment sold', type: 'income', purpose: 'asset-sale' },
  { code: '5000', name: 'Driver pay: employees', type: 'expense', purpose: 'driver-pay-employee' },
  { code: '5010', name: 'Driver pay: contractors and owner-operators', type: 'expense', purpose: 'driver-pay-contractor' },
  { code: '5100', name: 'Fuel', type: 'expense', purpose: 'fuel' },
  { code: '5200', name: 'Lumper and unloading', type: 'expense', purpose: 'lumper' },
  { code: '5250', name: 'Other driver reimbursements', type: 'expense', purpose: 'reimbursements' },
  { code: '5300', name: 'Tolls and scales', type: 'expense', purpose: 'tolls' },
  { code: '5400', name: 'Repairs and maintenance', type: 'expense', purpose: 'repairs' },
  { code: '5500', name: 'Insurance', type: 'expense', purpose: 'insurance' },
  { code: '5600', name: 'Truck and trailer payments', type: 'expense', purpose: 'equipment-payments' },
  { code: '5700', name: 'Permits, licenses and HVUT', type: 'expense', purpose: 'permits' },
  { code: '5800', name: 'IFTA fuel tax', type: 'expense', purpose: 'ifta' },
  { code: '6000', name: 'Factoring fees', type: 'expense', purpose: 'factoring-fees' },
  { code: '6100', name: 'Office and software', type: 'expense', purpose: 'office' },
  { code: '6200', name: 'Bad debt and short pays', type: 'expense', purpose: 'bad-debt' },
  { code: '6300', name: 'Depreciation', type: 'expense', purpose: 'depreciation' },
  { code: '6400', name: 'Interest expense', type: 'expense', purpose: 'interest' },
  { code: '6500', name: 'Office wages', type: 'expense', purpose: 'office-wages' },
  { code: '6510', name: 'Employer payroll taxes', type: 'expense', purpose: 'payroll-taxes' },
];

/** Accounts only their subledger may post to. Driver advances and escrow joined in 2b; equipment and loans in 3. */
export const CONTROL = new Set(['ar', 'factor-reserve', 'ap', 'driver-pay-payable', 'driver-advances', 'escrow',
  'equipment', 'accumulated-depreciation', 'equipment-loans', 'payroll-taxes-payable', 'payroll-deductions-payable']);

const MAX_CENTS = 100_000_000_000; // $1 billion, as in MCPBooks
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Dollars (number or numeric string) -> integer cents. */
export function toCents(v: unknown): number {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n)) throw new BooksError(400, 'An amount is not a number.');
  return Math.round(n * 100);
}

export const isDay = (d: unknown): d is string => typeof d === 'string' && DAY.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));

/** The calendar day of an instant in a time zone, YYYY-MM-DD. */
export const localDay = (at: string | number | Date, tz = 'America/Chicago') =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));

export const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** docKey: the document a payable or receivable line belongs to (bill:<id>, invoice:<id>). */
export interface LineIn { accountId: string; amountCents: number; memo?: string; truckId?: string | null; loadId?: string | null; driverId?: string | null; docKey?: string | null }
export interface EntryIn { date: string; description: string; source: string; sourceKey?: string | null; reversesId?: string | null; actorId?: string | null; lines: LineIn[] }
type Tx = any; // a Bun SQL transaction

/**
 * Set up a company's Books (settings row and the trucking chart). Safe to call any number of times. A company set up
 * before an account joined the chart gets it here; if its code is taken by the company's own account, a suffixed code.
 */
export async function ensureBooks(companyId: string) {
  const [s] = await sql`select (select count(*)::int from books_accounts where "companyId" = ${companyId} and purpose in ${sql(CHART.map((a) => a.purpose))}) as n
    from books_settings where "companyId" = ${companyId}`;
  if (s && s.n >= CHART.length) return;
  await sql.begin(async (tx: Tx) => {
    await tx`insert into books_settings ("companyId") values (${companyId}) on conflict do nothing`;
    const have = new Set((await tx`select purpose, code from books_accounts where "companyId" = ${companyId}`).flatMap((r: any) => [`p:${r.purpose}`, `c:${r.code}`]));
    for (const a of CHART) {
      if (have.has(`p:${a.purpose}`)) continue;
      const register = a.purpose === 'bank' ? 'bank' : a.purpose === 'fuel-card' ? 'card' : null;
      const code = [a.code, `${a.code}-1`, `${a.code}-2`, `${a.code}-HB`].find((c) => !have.has(`c:${c}`));
      if (!code) continue;
      await tx`insert into books_accounts (id, "companyId", code, name, type, purpose, register)
        values (${id('ba')}, ${companyId}, ${code}, ${a.name}, ${a.type}, ${a.purpose}, ${register}) on conflict do nothing`;
      have.add(`c:${code}`);
    }
  });
}

/** Lock the company's Books for this transaction and return its period lock. */
export async function lockBooks(tx: Tx, companyId: string): Promise<{ closedThrough: string | null }> {
  const [s] = await tx`select "closedThrough"::text as "closedThrough" from books_settings where "companyId" = ${companyId} for update`;
  if (!s) throw new BooksError(409, 'Books are not set up for this company yet.');
  return { closedThrough: s.closedThrough ?? null };
}

/** Accounts by purpose, for postings that name accounts by what they're for. */
export async function accountsByPurpose(tx: Tx, companyId: string): Promise<Map<string, string>> {
  const rs = await tx`select id, purpose from books_accounts where "companyId" = ${companyId} and purpose is not null`;
  return new Map(rs.map((r: any) => [r.purpose as string, r.id as string]));
}

/** Post one balanced entry inside a transaction that already holds the lock. Returns the entry id. */
export async function postIn(tx: Tx, companyId: string, e: EntryIn, opts: { closedThrough: string | null; allowControl?: boolean }): Promise<string> {
  if (!isDay(e.date)) throw new BooksError(400, 'Pick a valid date.');
  if (opts.closedThrough && e.date <= opts.closedThrough) throw new BooksError(409, `Books are closed through ${opts.closedThrough}. Date this after that.`);
  const lines = e.lines.filter((l) => l.amountCents !== 0);
  for (const l of lines) {
    if (!Number.isSafeInteger(l.amountCents) || Math.abs(l.amountCents) > MAX_CENTS) throw new BooksError(400, 'An amount is too large or not in whole cents.');
  }
  if (lines.length < 2) throw new BooksError(400, 'An entry needs at least two lines with amounts.');
  const sum = lines.reduce((s, l) => s + l.amountCents, 0);
  if (sum !== 0) throw new BooksError(400, `Debits and credits differ by $${(Math.abs(sum) / 100).toFixed(2)}.`);
  const ids = [...new Set(lines.map((l) => l.accountId))];
  const accts = await tx`select id, purpose, active from books_accounts where "companyId" = ${companyId} and id in ${tx(ids)}`;
  if (accts.length !== ids.length) throw new BooksError(400, 'An account in this entry does not exist.');
  if (!opts.allowControl) {
    const ctl = accts.find((a: any) => a.purpose && CONTROL.has(a.purpose));
    if (ctl) throw new BooksError(422, 'HaulBook keeps receivables, payables, driver pay, advances, escrow, equipment and loans. Change the invoice, settlement, bill, advance, asset or loan instead.');
    if (accts.some((a: any) => !a.active)) throw new BooksError(422, 'An account in this entry is inactive.');
  }
  const entryId = id('be');
  await tx`insert into books_entries (id, "companyId", date, description, source, "sourceKey", "reversesId", "actorId")
    values (${entryId}, ${companyId}, ${e.date}, ${(e.description || '').slice(0, 300)}, ${e.source}, ${e.sourceKey ?? null}, ${e.reversesId ?? null}, ${e.actorId ?? null})`;
  for (const l of lines) {
    await tx`insert into books_lines (id, "companyId", "entryId", "accountId", "amountCents", memo, "truckId", "loadId", "driverId", "docKey")
      values (${id('bl')}, ${companyId}, ${entryId}, ${l.accountId}, ${l.amountCents}, ${(l.memo ?? '').slice(0, 300)}, ${l.truckId ?? null}, ${l.loadId ?? null}, ${l.driverId ?? null}, ${l.docKey ?? null})`;
  }
  return entryId;
}

/** Post one entry in its own transaction. */
export async function post(companyId: string, e: EntryIn, opts: { allowControl?: boolean } = {}) {
  return sql.begin(async (tx: Tx) => {
    const s = await lockBooks(tx, companyId);
    return postIn(tx, companyId, e, { ...opts, closedThrough: s.closedThrough });
  });
}

/** A manual journal from the office: lines in dollars as debit or credit. Control accounts are refused. */
export async function journal(companyId: string, b: { date?: string; description?: string; lines?: { accountId?: string; debit?: number; credit?: number; memo?: string; truckId?: string; loadId?: string; driverId?: string }[] }, actorId: string) {
  if (!Array.isArray(b.lines)) throw new BooksError(400, 'Add the lines of the entry.');
  const lines = b.lines.map((l) => {
    if (!l.accountId) throw new BooksError(400, 'Pick an account for every line.');
    const debit = toCents(l.debit ?? 0), credit = toCents(l.credit ?? 0);
    if (debit < 0 || credit < 0 || (debit && credit)) throw new BooksError(400, 'Each line is a debit or a credit, not both, and never negative.');
    return { accountId: l.accountId, amountCents: debit - credit, memo: l.memo, truckId: l.truckId || null, loadId: l.loadId || null, driverId: l.driverId || null };
  });
  return post(companyId, { date: b.date ?? '', description: b.description?.trim() || 'Journal entry', source: 'journal', actorId, lines });
}

/** Reverse an entry with a new one that negates every line. Once per entry; dated on or after the original. */
export async function reverse(companyId: string, entryId: string, opts: { date?: string; actorId?: string; today: string }) {
  return sql.begin(async (tx: Tx) => {
    const s = await lockBooks(tx, companyId);
    return reverseIn(tx, companyId, entryId, { ...opts, closedThrough: s.closedThrough });
  });
}

/** Entries made by a Books screen, and the message pointing there. They reverse only through that screen (via). */
const OWNED: Record<string, string> = {
  expense: 'This is an expense. Void it from Expenses.',
  bank: 'This came from a bank line. Undo it in Bank.',
  bill: 'This is a bill. Void it from Bills.',
  'bill-payment': 'This is a bill payment. Void it from Bills.',
  'credit-memo': 'This is a credit memo. Void it from Receivables.',
  'write-off': 'This is a write-off. Void it from Receivables.',
  asset: 'This is an equipment purchase. Void it from Assets.',
  'asset-disposal': 'This is an equipment sale. Undo it from Assets.',
  loan: 'This is a loan. It is kept in Assets.',
  'loan-payment': 'This is a loan payment. Void it from Assets.',
  hvut: 'This is an HVUT payment. Void it from Taxes.',
  payroll: 'This is a payroll run. Void it from Payroll.',
  'payroll-remittance': 'This is a payroll tax payment. Void it from Payroll.',
  opening: 'These are opening balances from QuickBooks. Undo the cutover from Accounts.',
};
export type ReverseVia = 'expense' | 'bank' | 'bill' | 'bill-payment' | 'credit-memo' | 'write-off' | 'asset' | 'asset-disposal' | 'loan' | 'loan-payment' | 'hvut'
  | 'payroll' | 'payroll-remittance' | 'opening';

/**
 * reverse() inside a transaction that holds the lock. Expenses, bank lines, bills, bill payments and invoice
 * corrections reverse only through their own screens (via), so those lists never disagree with the ledger.
 */
export async function reverseIn(tx: Tx, companyId: string, entryId: string,
  o: { date?: string; actorId?: string; today: string; closedThrough: string | null; via?: ReverseVia }): Promise<string> {
  const [e] = await tx`select id, date::text as date, description, source from books_entries where id = ${entryId} and "companyId" = ${companyId}`;
  if (!e) throw new BooksError(404, 'Entry not found.');
  if (e.source === 'reverse') throw new BooksError(409, 'A reversal cannot be reversed. Post a new entry instead.');
  if (e.source === 'sync') throw new BooksError(409, 'This entry comes from an invoice, settlement or fuel purchase. Change it there and Books follows.');
  if (OWNED[e.source] && o.via !== e.source) throw new BooksError(409, OWNED[e.source]);
  const [done] = await tx`select id from books_entries where "reversesId" = ${entryId}`;
  if (done) throw new BooksError(409, 'This entry is already reversed.');
  await assertUnlinked(tx, entryId, o.via === 'bank');
  const date = o.date ?? (o.closedThrough && o.today <= o.closedThrough ? nextDay(o.closedThrough) : o.today < e.date ? e.date : o.today);
  if (!isDay(date)) throw new BooksError(400, 'Pick a valid date.');
  if (date < e.date) throw new BooksError(400, 'A reversal is dated on or after the entry it reverses.');
  const lines = await tx`select "accountId", "amountCents"::bigint as cents, memo, "truckId", "loadId", "driverId", "docKey" from books_lines where "entryId" = ${entryId}`;
  return postIn(tx, companyId, {
    date, description: `Reversal: ${e.description}`, source: 'reverse', reversesId: entryId, actorId: o.actorId,
    lines: lines.map((l: any) => ({ accountId: l.accountId, amountCents: -Number(l.cents), memo: l.memo, truckId: l.truckId, loadId: l.loadId, driverId: l.driverId, docKey: l.docKey })),
  }, { closedThrough: o.closedThrough, allowControl: true });
}

/**
 * An entry can't be reversed while one of its lines is reconciled, or stands for a bank line (undo that bank line
 * first). allowBankAdded: the bank review's own undo, reversing the entry its "add" made.
 */
export async function assertUnlinked(tx: Tx, entryId: string, allowBankAdded = false) {
  const [rec] = await tx`select 1 from books_reconciled r join books_lines l on l.id = r."lineId" where l."entryId" = ${entryId} limit 1`;
  if (rec) throw new BooksError(409, 'Part of this entry is on a reconciled statement. Reopen that reconciliation first.');
  if (allowBankAdded) return;
  const [m] = await tx`select 1 from books_bank_matches m join books_lines l on l.id = m."lineId" where l."entryId" = ${entryId} limit 1`;
  if (m) throw new BooksError(409, 'Part of this entry is matched to a bank line. Undo the match in Bank first.');
}

/** Close the books through a day: nothing can be dated on or before it. Only moves forward (as in MCPBooks). */
export async function closeThrough(companyId: string, through: string, today: string) {
  if (!isDay(through)) throw new BooksError(400, 'Pick a valid date.');
  if (through > today) throw new BooksError(400, 'You can only close days that have passed.');
  return sql.begin(async (tx: Tx) => {
    const s = await lockBooks(tx, companyId);
    if (s.closedThrough && through < s.closedThrough) throw new BooksError(409, `Books are already closed through ${s.closedThrough}.`);
    await tx`update books_settings set "closedThrough" = ${through} where "companyId" = ${companyId}`;
    return { closedThrough: through };
  });
}

/** The company's accounts with balances to a day (cumulative), in cents. */
export async function accounts(companyId: string, to?: string) {
  const rs = await sql`select a.id, a.code, a.name, a.type, a.purpose, a.active, a.register,
      coalesce((select sum(l."amountCents") from books_lines l join books_entries e on e.id = l."entryId"
        where l."accountId" = a.id and (${to ?? null}::date is null or e.date <= ${to ?? null}::date)), 0)::bigint as cents
    from books_accounts a where a."companyId" = ${companyId} order by a.code`;
  return rs.map((r: any) => ({ id: r.id, code: r.code, name: r.name, type: r.type as AccountType, purpose: r.purpose ?? null, active: r.active, control: !!r.purpose && CONTROL.has(r.purpose), register: (r.register ?? null) as 'bank' | 'card' | null, balanceCents: Number(r.cents) }));
}

/** Add an account. Codes are unique per company; new accounts have no HaulBook purpose. */
export async function addAccount(companyId: string, b: { code?: string; name?: string; type?: string; register?: string }) {
  const code = (b.code ?? '').trim(), name = (b.name ?? '').trim();
  if (!/^[0-9A-Za-z.-]{1,12}$/.test(code)) throw new BooksError(400, 'Give the account a code of up to 12 letters or digits, like 5450.');
  if (!name || name.length > 80) throw new BooksError(400, 'Give the account a name (up to 80 characters).');
  if (!ACCOUNT_TYPES.includes(b.type as AccountType)) throw new BooksError(400, 'Pick the account type: asset, liability, equity, income or expense.');
  // A bank or card register: a bank is an asset, a card a liability (as in MCPBooks).
  const register = b.register === 'bank' || b.register === 'card' ? b.register : null;
  if (register === 'bank' && b.type !== 'asset') throw new BooksError(400, 'A bank account is an asset.');
  if (register === 'card' && b.type !== 'liability') throw new BooksError(400, 'A credit or fuel card is a liability.');
  const [dup] = await sql`select 1 from books_accounts where "companyId" = ${companyId} and code = ${code}`;
  if (dup) throw new BooksError(409, `Code ${code} is already used.`);
  const accountId = id('ba');
  await sql`insert into books_accounts (id, "companyId", code, name, type, register) values (${accountId}, ${companyId}, ${code}, ${name}, ${b.type}, ${register})`;
  return { id: accountId, code, name, type: b.type as AccountType, register };
}

/** Rename an account or turn it off. The type never changes once it has lines; HaulBook's own accounts stay on. */
export async function updateAccount(companyId: string, accountId: string, b: { name?: string; active?: boolean }) {
  const [a] = await sql`select id, purpose from books_accounts where id = ${accountId} and "companyId" = ${companyId}`;
  if (!a) throw new BooksError(404, 'Account not found.');
  if (b.name !== undefined) {
    const name = b.name.trim();
    if (!name || name.length > 80) throw new BooksError(400, 'Give the account a name (up to 80 characters).');
    await sql`update books_accounts set name = ${name} where id = ${accountId}`;
  }
  if (b.active !== undefined) {
    if (b.active === false && a.purpose) throw new BooksError(422, 'HaulBook posts to this account, so it stays on.');
    await sql`update books_accounts set active = ${b.active === true} where id = ${accountId}`;
  }
  return { ok: true };
}

/**
 * Delete a company's Books entirely: the demo reset and the company purge job. This is the only way rows leave the
 * ledger; the immutability triggers allow deletes only while hb.books_purge is on in the transaction.
 */
export async function purgeBooks(companyId: string) {
  await sql.begin(async (tx: Tx) => {
    await tx`select set_config('hb.books_purge', 'on', true)`;
    await tx`delete from books_reconciled where "companyId" = ${companyId}`;
    await tx`delete from books_reconciliations where "companyId" = ${companyId}`;
    await tx`delete from books_bank_matches where "companyId" = ${companyId}`;
    await tx`delete from books_bank_lines where "companyId" = ${companyId}`;
    await tx`delete from books_bank_imports where "companyId" = ${companyId}`;
    await tx`delete from books_bank_rules where "companyId" = ${companyId}`;
    await tx`delete from books_expenses where "companyId" = ${companyId}`;
    await tx`delete from books_bill_applications where "companyId" = ${companyId}`;
    await tx`delete from books_bill_payments where "companyId" = ${companyId}`;
    await tx`delete from books_bills where "companyId" = ${companyId}`;
    await tx`delete from books_vendors where "companyId" = ${companyId}`;
    await tx`delete from books_invoice_adjustments where "companyId" = ${companyId}`;
    await tx`delete from books_advance_funding where "companyId" = ${companyId}`;
    await tx`delete from books_month_closes where "companyId" = ${companyId}`;
    await tx`delete from books_cutovers where "companyId" = ${companyId}`;
    await tx`delete from books_payroll_remittances where "companyId" = ${companyId}`;
    await tx`delete from books_payroll_runs where "companyId" = ${companyId}`;
    await tx`delete from books_employees where "companyId" = ${companyId}`;
    await tx`delete from books_tax_mappings where "companyId" = ${companyId}`;
    await tx`delete from books_hvut where "companyId" = ${companyId}`;
    await tx`delete from books_loan_payments where "companyId" = ${companyId}`;
    await tx`delete from books_loans where "companyId" = ${companyId}`;
    await tx`delete from books_assets where "companyId" = ${companyId}`;
    await tx`delete from books_lines where "companyId" = ${companyId}`;
    await tx`delete from books_entries where "companyId" = ${companyId}`;
    await tx`delete from books_accounts where "companyId" = ${companyId}`;
    await tx`delete from books_settings where "companyId" = ${companyId}`;
  });
}
