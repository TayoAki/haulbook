// Books bank (plan 17, phase 2a): bank and card statement import, the review queue, category rules and statement
// reconciliation. Ported from MCPBooks banking.js, with two changes for trucking:
//   - a bank line can match a GROUP of register lines that add up to it (one factor deposit covering several invoices,
//     one payroll run paying several settlements), not only one line;
//   - CSV columns are found by name (one signed amount, or separate debit and credit columns; ISO or US dates), so the
//     office can upload what its bank gives it.
// Amount signs follow the ledger: + is money into the account (a debit to it), - is money out. On a card (a
// liability) a purchase is - and a payment +. Card files that show charges as positive are flipped at upload.
import { createHash } from 'node:crypto';
import { BooksError, CONTROL, isDay, lockBooks, postIn, reverseIn } from './books';
import { giveAdvance } from './books-drivers';
import { payLoanIn } from './books-loans';
import { payBillsIn } from './books-payables';
import { parseCsv } from './csv';
import { id, sql } from './db';
import { day as parseDay, money as parseMoney } from './factor-import';
import { isXlsx, readXlsx } from './xlsx';

type Tx = any;

// ---------------------------------------------------------------- parsing (pure)

export interface StatementRow { date: string; description: string; amountCents: number; bankId?: string; fitId?: string }
export interface Parsed { format: 'csv' | 'xlsx' | 'ofx'; rows: StatementRow[]; columns?: Record<string, string> }

const MAX_BYTES = 5_000_000, MAX_ROWS = 5000;

/** Read a statement file: OFX/QFX, Excel, or CSV. flip = the file shows charges (money out) as positive. */
export function parseStatement(bytes: Uint8Array, opts: { flip?: boolean } = {}): Parsed {
  if (bytes.length > MAX_BYTES) throw new BooksError(422, 'The file is over 5 MB. Download a shorter date range.');
  if (bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    throw new BooksError(422, 'This is a PDF statement. Download the transactions as CSV, Excel or OFX/QFX from your bank instead.');
  }
  const head = new TextDecoder().decode(bytes.slice(0, 4000));
  const parsed: Parsed = /OFXHEADER|<OFX>/i.test(head) ? parseOfx(new TextDecoder().decode(bytes))
    : isXlsx(bytes) ? { format: 'xlsx', ...rowsFromTable(readXlsx(bytes)) }
    : { format: 'csv', ...rowsFromTable(parseCsv(new TextDecoder().decode(bytes))) };
  if (!parsed.rows.length) throw new BooksError(422, 'No transactions found in the file.');
  if (parsed.rows.length > MAX_ROWS) throw new BooksError(422, 'Over 5,000 transactions. Download a shorter date range.');
  if (opts.flip) for (const r of parsed.rows) r.amountCents = -r.amountCents;
  return parsed;
}

/** OFX 1.x (SGML) and 2.x (XML): every <STMTTRN>. */
export function parseOfx(text: string): Parsed {
  const rows: StatementRow[] = [];
  const blocks = text.split(/<STMTTRN>/i).slice(1).map((b) => b.split(/<\/STMTTRN>|<\/BANKTRANLIST>/i)[0]);
  const tag = (b: string, t: string) => (b.match(new RegExp(`<${t}>([^<\\r\\n]*)`, 'i'))?.[1] ?? '').trim();
  for (const b of blocks) {
    const posted = tag(b, 'DTPOSTED').match(/^(\d{4})(\d{2})(\d{2})/);
    const amount = Number(tag(b, 'TRNAMT').replace(/,/g, ''));
    if (!posted || !Number.isFinite(amount)) continue;
    const cents = Math.round(amount * 100);
    if (!cents) continue;
    const name = tag(b, 'NAME'), memo = tag(b, 'MEMO');
    rows.push({
      date: `${posted[1]}-${posted[2]}-${posted[3]}`, amountCents: cents,
      description: [name, memo && memo !== name ? memo : ''].filter(Boolean).join(' · ').replace(/&amp;/g, '&').slice(0, 300),
      fitId: tag(b, 'FITID') || undefined,
    });
  }
  return { format: 'ofx', rows };
}

const HEADERS = {
  date: /^(transaction |trans\.? |posting |posted |post )?date$|^date posted$|^posted on$|^booking date$/i,
  description: /^(description|transaction description|details|narrative)$/i,
  payee: /^(payee|merchant|name|counterparty|merchant name)$/i,
  memo: /^(memo|notes?|reference description|extended description)$/i,
  amount: /^(amount|transaction amount|amount \(usd\)|net amount)$/i,
  debit: /^(debit|debits|withdrawal|withdrawals|money out|paid out|charges?|debit amount)$/i,
  credit: /^(credit|credits|deposit|deposits|money in|paid in|payments?|credit amount)$/i,
  id: /^((transaction|trans\.?) ?id|fitid|id|reference( number| no\.?)?|transaction reference)$/i,
};
type Col = keyof typeof HEADERS;

/** Find the header row and columns by name, then read every row. */
export function rowsFromTable(table: string[][]): { rows: StatementRow[]; columns: Record<string, string> } {
  const clean = table.map((r) => r.map((c) => (c ?? '').toString().trim()));
  let at = -1;
  const cols: Partial<Record<Col, number>> = {};
  for (let i = 0; i < Math.min(clean.length, 15) && at < 0; i++) {
    const found: Partial<Record<Col, number>> = {};
    clean[i].forEach((h, j) => {
      for (const k of Object.keys(HEADERS) as Col[]) if (found[k] === undefined && HEADERS[k].test(h)) found[k] = j;
    });
    if (found.date !== undefined && (found.amount !== undefined || found.debit !== undefined || found.credit !== undefined)) {
      at = i;
      Object.assign(cols, found);
    }
  }
  if (at < 0) throw new BooksError(422, 'Could not find the Date and Amount columns. The file needs a header row with a date column and an amount (or debit and credit) column.');
  const rows: StatementRow[] = [];
  for (let i = at + 1; i < clean.length; i++) {
    const r = clean[i];
    if (!r.some((c) => c)) continue;
    const date = parseDay(r[cols.date!]);
    if (!date) throw new BooksError(422, `Row ${i + 1}: "${r[cols.date!]}" is not a date.`);
    let dollars: number | null;
    if (cols.amount !== undefined) dollars = parseMoney(r[cols.amount]);
    else {
      const debit = cols.debit !== undefined ? parseMoney(r[cols.debit]) : null, credit = cols.credit !== undefined ? parseMoney(r[cols.credit]) : null;
      dollars = debit === null && credit === null ? null : Math.abs(credit ?? 0) - Math.abs(debit ?? 0);
    }
    if (dollars === null) throw new BooksError(422, `Row ${i + 1}: no amount.`);
    const cents = Math.round(dollars * 100);
    if (!cents) continue;
    const text = [cols.description, cols.payee, cols.memo].filter((c): c is number => c !== undefined).map((c) => r[c]).filter(Boolean);
    rows.push({ date, amountCents: cents, description: [...new Set(text)].join(' · ').slice(0, 300), bankId: cols.id !== undefined && r[cols.id] ? r[cols.id].slice(0, 120) : undefined });
  }
  const columns = Object.fromEntries((Object.keys(cols) as Col[]).map((k) => [k, clean[at][cols[k]!]]));
  return { rows, columns };
}

/** Duplicate keys: the bank's id, the OFX FITID, or a hash of the row plus how many times it appeared in this file. */
export function keysFor(rows: StatementRow[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    if (r.bankId) return `id:${r.bankId}`;
    if (r.fitId) return `ofx:${r.fitId}`;
    const h = createHash('sha256').update(JSON.stringify([r.date, r.description.toLowerCase(), r.amountCents])).digest('hex').slice(0, 32);
    const n = (seen.get(h) ?? 0) + 1;
    seen.set(h, n);
    return `row:${h}:${n}`;
  });
}

function bytesFrom(b: { file?: unknown; text?: unknown }) {
  if (typeof b.file === 'string' && b.file) return new Uint8Array(Buffer.from(b.file.replace(/^data:[^,]*,/, ''), 'base64'));
  if (typeof b.text === 'string' && b.text.trim()) return new TextEncoder().encode(b.text);
  throw new BooksError(422, 'Choose the statement file (CSV, Excel, OFX or QFX).');
}

// ---------------------------------------------------------------- registers and import

async function register(tx: Tx, companyId: string, accountId: unknown) {
  const [a] = await tx`select id, name, register, active from books_accounts where id = ${String(accountId ?? '')} and "companyId" = ${companyId}`;
  if (!a || !a.register) throw new BooksError(400, 'Pick the bank account or card.');
  return a as { id: string; name: string; register: 'bank' | 'card'; active: boolean };
}

/** Bank and card accounts with their balance, lines waiting for review, and the last reconciled statement. */
export async function registers(companyId: string) {
  const rs = await sql`select a.id, a.code, a.name, a.register, a.active,
      coalesce((select sum(l."amountCents") from books_lines l where l."accountId" = a.id), 0)::bigint as cents,
      (select count(*) from books_bank_lines b where b."accountId" = a.id and b.state = 'review')::int as review,
      (select max(r."statementDate")::text from books_reconciliations r where r."accountId" = a.id) as "reconciledThrough",
      (select max(b.date)::text from books_bank_lines b where b."accountId" = a.id) as "importedThrough"
    from books_accounts a where a."companyId" = ${companyId} and a.register is not null order by a.code`;
  return rs.map((r: any) => ({ id: r.id, code: r.code, name: r.name, register: r.register, active: r.active, balanceCents: Number(r.cents), review: r.review, reconciledThrough: r.reconciledThrough ?? null, importedThrough: r.importedThrough ?? null }));
}

async function planImport(tx: Tx, companyId: string, b: { accountId?: unknown; file?: unknown; text?: unknown; flip?: unknown }) {
  const acct = await register(tx, companyId, b.accountId);
  const parsed = parseStatement(bytesFrom(b), { flip: b.flip === true });
  const keys = keysFor(parsed.rows);
  const existing = new Set<string>((await tx`select "sourceKey" from books_bank_lines where "accountId" = ${acct.id} and "sourceKey" in ${tx(keys)}`).map((r: any) => r.sourceKey));
  const rows = parsed.rows.map((r, i) => ({ ...r, key: keys[i], duplicate: existing.has(keys[i]) }));
  return { acct, parsed, rows };
}

/** Preview an upload: what would be imported and what is already there. Nothing changes. */
export async function previewImport(companyId: string, b: any) {
  const { acct, parsed, rows } = await planImport(sql, companyId, b);
  const fresh = rows.filter((r) => !r.duplicate);
  return {
    accountId: acct.id, format: parsed.format, columns: parsed.columns ?? null,
    rows: rows.slice(0, 300).map((r) => ({ date: r.date, description: r.description, amountCents: r.amountCents, duplicate: r.duplicate })),
    count: rows.length, newRows: fresh.length, duplicateRows: rows.length - fresh.length,
    inCents: fresh.filter((r) => r.amountCents > 0).reduce((s, r) => s + r.amountCents, 0),
    outCents: fresh.filter((r) => r.amountCents < 0).reduce((s, r) => s - r.amountCents, 0),
    from: rows.reduce((m, r) => (r.date < m ? r.date : m), rows[0].date), to: rows.reduce((m, r) => (r.date > m ? r.date : m), rows[0].date),
  };
}

/** Import the new rows of an upload into the review queue. Safe to repeat: duplicates are skipped. */
export async function importStatement(companyId: string, b: any, actorId: string) {
  return sql.begin(async (tx: Tx) => {
    await lockBooks(tx, companyId);
    const { acct, parsed, rows } = await planImport(tx, companyId, b);
    const fresh = rows.filter((r) => !r.duplicate);
    const importId = id('bi');
    await tx`insert into books_bank_imports (id, "companyId", "accountId", filename, format, rows, "newRows", "duplicateRows", "createdBy")
      values (${importId}, ${companyId}, ${acct.id}, ${String(b.filename ?? '').slice(0, 200)}, ${parsed.format}, ${rows.length}, ${fresh.length}, ${rows.length - fresh.length}, ${actorId})`;
    for (const r of fresh) {
      await tx`insert into books_bank_lines (id, "companyId", "accountId", "importId", "sourceKey", date, description, "amountCents")
        values (${id('bk')}, ${companyId}, ${acct.id}, ${importId}, ${r.key}, ${r.date}, ${r.description}, ${r.amountCents}) on conflict do nothing`;
    }
    return { importId, newRows: fresh.length, duplicateRows: rows.length - fresh.length };
  });
}

// ---------------------------------------------------------------- rules

export interface Rule { id: string; accountId: string | null; phrase: string; direction: 'in' | 'out' | 'either'; categoryAccountId: string; truckId: string | null }

/** The rule for a bank line: case-insensitive "contains"; its account before any account, longer phrase first, a direction before either. */
export function ruleFor(line: { accountId: string; description: string; amountCents: number }, rules: Rule[]): Rule | null {
  const text = line.description.toLowerCase(), dir = line.amountCents > 0 ? 'in' : 'out';
  const fits = rules.filter((r) => (r.accountId === null || r.accountId === line.accountId) && (r.direction === 'either' || r.direction === dir) && text.includes(r.phrase.toLowerCase()));
  fits.sort((a, b) => Number(b.accountId !== null) - Number(a.accountId !== null) || b.phrase.length - a.phrase.length || Number(b.direction !== 'either') - Number(a.direction !== 'either'));
  return fits[0] ?? null;
}

async function rulesOf(tx: Tx, companyId: string): Promise<Rule[]> {
  return (await tx`select id, "accountId", phrase, direction, "categoryAccountId", "truckId" from books_bank_rules where "companyId" = ${companyId}`)
    .map((r: any) => ({ id: r.id, accountId: r.accountId ?? null, phrase: r.phrase, direction: r.direction, categoryAccountId: r.categoryAccountId, truckId: r.truckId ?? null }));
}

export async function listRules(companyId: string) {
  return sql`select r.id, r."accountId", r.phrase, r.direction, r."categoryAccountId", c.code, c.name, r."truckId"
    from books_bank_rules r join books_accounts c on c.id = r."categoryAccountId" where r."companyId" = ${companyId} order by lower(r.phrase)`;
}

export async function addRule(companyId: string, b: { accountId?: string; phrase?: string; direction?: string; categoryAccountId?: string; truckId?: string }) {
  const phrase = (b.phrase ?? '').trim();
  if (phrase.length < 2 || phrase.length > 80) throw new BooksError(400, 'Give the rule a word or phrase from the bank description (2 to 80 characters).');
  const direction = b.direction === 'in' || b.direction === 'out' ? b.direction : 'either';
  const [cat] = await sql`select id, purpose, register, active from books_accounts where id = ${b.categoryAccountId ?? ''} and "companyId" = ${companyId}`;
  if (!cat || !cat.active) throw new BooksError(400, 'Pick the account these lines go to.');
  if (cat.purpose && CONTROL.has(cat.purpose)) throw new BooksError(422, 'Rules can’t post to receivables, factor reserve, payables or driver pay payable.');
  if (b.accountId) await register(sql, companyId, b.accountId);
  const [dup] = await sql`select 1 from books_bank_rules where "companyId" = ${companyId} and coalesce("accountId", '') = ${b.accountId ?? ''} and lower(phrase) = ${phrase.toLowerCase()} and direction = ${direction}`;
  if (dup) throw new BooksError(409, 'There is already a rule for that phrase.');
  const ruleId = id('br');
  await sql`insert into books_bank_rules (id, "companyId", "accountId", phrase, direction, "categoryAccountId", "truckId")
    values (${ruleId}, ${companyId}, ${b.accountId || null}, ${phrase}, ${direction}, ${cat.id}, ${b.truckId || null})`;
  return { id: ruleId };
}

export async function deleteRule(companyId: string, ruleId: string) {
  await sql`delete from books_bank_rules where id = ${ruleId} and "companyId" = ${companyId}`;
  return { ok: true };
}

// ---------------------------------------------------------------- the review queue

interface RegLine { id: string; date: string; description: string; amountCents: number; entryId: string }

/** Register lines a bank line could stand for: on its account, not linked to another bank line, not reconciled, not part of a reversed pair. */
async function openRegisterLines(tx: Tx, accountId: string, from: string, to: string): Promise<RegLine[]> {
  return (await tx`select l.id, e.date::text as date, e.description, l."amountCents"::bigint as cents, e.id as "entryId"
    from books_lines l join books_entries e on e.id = l."entryId"
    where l."accountId" = ${accountId} and e.date between ${from}::date and ${to}::date
      and e.source <> 'reverse' and not exists (select 1 from books_entries r where r."reversesId" = e.id)
      and not exists (select 1 from books_bank_matches m where m."lineId" = l.id)
      and not exists (select 1 from books_reconciled c where c."lineId" = l.id)
    order by e.date`).map((r: any) => ({ id: r.id, date: r.date, description: r.description, amountCents: Number(r.cents), entryId: r.entryId }));
}

const daysApart = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

/** Match suggestions: single lines of the same amount within 30 days (nearest first), then same-day groups that add up to it. */
export function candidatesFor(line: { date: string; amountCents: number }, open: RegLine[]) {
  const singles = open.filter((r) => r.amountCents === line.amountCents && daysApart(r.date, line.date) <= 30)
    .sort((a, b) => daysApart(a.date, line.date) - daysApart(b.date, line.date)).slice(0, 5)
    .map((r) => ({ lineIds: [r.id], date: r.date, description: r.description, amountCents: r.amountCents, count: 1 }));
  const byDay = new Map<string, RegLine[]>();
  for (const r of open) if (Math.sign(r.amountCents) === Math.sign(line.amountCents) && daysApart(r.date, line.date) <= 7) (byDay.get(r.date) ?? byDay.set(r.date, []).get(r.date)!).push(r);
  const groups = [...byDay.entries()].filter(([, rs]) => rs.length > 1 && rs.reduce((s, r) => s + r.amountCents, 0) === line.amountCents)
    .map(([d, rs]) => ({ lineIds: rs.map((r) => r.id), date: d, description: `${rs.length} entries on ${d}: ${rs.map((r) => r.description).join('; ').slice(0, 160)}`, amountCents: line.amountCents, count: rs.length }));
  return [...singles, ...groups];
}

/** Bank lines of an account (review first), each in review with its match suggestions and its rule's category. */
export async function listLines(companyId: string, accountId: string, state?: string) {
  const acct = await register(sql, companyId, accountId);
  const lines = await sql`select b.id, b.date::text as date, b.description, b."amountCents"::bigint as cents, b.state, b."entryId"
    from books_bank_lines b where b."accountId" = ${acct.id} and (${state ?? null}::text is null or b.state = ${state ?? null})
    order by (b.state = 'review') desc, b.date desc, b.id limit 500`;
  const review = lines.filter((l: any) => l.state === 'review');
  let open: RegLine[] = [], rules: Rule[] = [], bills: { id: string; vendor: string; number: string; dueDate: string; openCents: number }[] = [];
  if (review.some((l: any) => Number(l.cents) < 0)) {
    // Open bills, for "Pay bill N" on money-out lines of the same amount (phase 2b).
    bills = (await sql`select b.id, v.name as vendor, b.number, b."dueDate"::text as "dueDate",
        (b."totalCents" - coalesce((select sum(a."amountCents") from books_bill_applications a join books_bill_payments p on p.id = a."paymentId"
          where a."billId" = b.id and p."voidedAt" is null), 0))::bigint as open
      from books_bills b join books_vendors v on v.id = b."vendorId" where b."companyId" = ${companyId} and b."voidedAt" is null`)
      .map((b: any) => ({ id: b.id, vendor: b.vendor, number: b.number, dueDate: b.dueDate, openCents: Number(b.open) })).filter((b: any) => b.openCents > 0);
  }
  // Active loans, for "Loan payment" on money-out lines of the loan's monthly payment (phase 3).
  let loans: { id: string; lender: string; paymentCents: number }[] = [];
  if (review.some((l: any) => Number(l.cents) < 0)) {
    loans = (await sql`select l.id, l.lender, l."paymentCents"::bigint as payment from books_loans l where l."companyId" = ${companyId} and l."voidedAt" is null
        and l."principalCents" > coalesce((select sum(p."principalCents") from books_loan_payments p where p."loanId" = l.id and p."voidedAt" is null), 0)`)
      .map((l: any) => ({ id: l.id, lender: l.lender, paymentCents: Number(l.payment) }));
  }
  if (review.length) {
    const dates = review.map((l: any) => l.date as string).sort();
    const from = new Date(Date.parse(`${dates[0]}T00:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
    const to = new Date(Date.parse(`${dates[dates.length - 1]}T00:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10);
    open = await openRegisterLines(sql, acct.id, from, to);
    rules = await rulesOf(sql, companyId);
  }
  const names = new Map<string, string>((await sql`select id, code || ' · ' || name as label from books_accounts where "companyId" = ${companyId}`).map((a: any) => [a.id, a.label]));
  const linked = new Map<string, number>((await sql`select m."bankLineId", count(*)::int as n from books_bank_matches m join books_bank_lines b on b.id = m."bankLineId"
    where b."accountId" = ${acct.id} group by 1`).map((r: any) => [r.bankLineId, r.n]));
  return lines.map((l: any) => {
    const base = { id: l.id, date: l.date, description: l.description, amountCents: Number(l.cents), state: l.state, entryId: l.entryId ?? undefined, linkedLines: linked.get(l.id) ?? 0 };
    if (l.state !== 'review') return base;
    const rule = ruleFor({ accountId: acct.id, description: l.description, amountCents: Number(l.cents) }, rules);
    const billMatches = Number(l.cents) < 0 ? bills.filter((b) => b.openCents === -Number(l.cents)).slice(0, 3)
      .map((b) => ({ billId: b.id, vendor: b.vendor, number: b.number || undefined, dueDate: b.dueDate, openCents: b.openCents })) : [];
    const loanMatches = Number(l.cents) < 0 ? loans.filter((x) => x.paymentCents === -Number(l.cents)).map((x) => ({ loanId: x.id, lender: x.lender, paymentCents: x.paymentCents })) : [];
    return { ...base, candidates: candidatesFor({ date: l.date, amountCents: Number(l.cents) }, open), bills: billMatches.length ? billMatches : undefined,
      loans: loanMatches.length ? loanMatches : undefined,
      rule: rule ? { id: rule.id, categoryAccountId: rule.categoryAccountId, categoryName: names.get(rule.categoryAccountId), truckId: rule.truckId } : undefined };
  });
}

async function bankLine(tx: Tx, companyId: string, bankLineId: string) {
  const [b] = await tx`select id, "accountId", date::text as date, description, "amountCents"::bigint as cents, state, "entryId"
    from books_bank_lines where id = ${bankLineId} and "companyId" = ${companyId} for update`;
  if (!b) throw new BooksError(404, 'Bank line not found.');
  return { ...b, amountCents: Number(b.cents) } as { id: string; accountId: string; date: string; description: string; amountCents: number; state: string; entryId: string | null };
}

/** Match a bank line to the register line(s) it stands for. Their total must equal the bank line exactly. */
export async function match(companyId: string, bankLineId: string, lineIds: unknown) {
  if (!Array.isArray(lineIds) || !lineIds.length || lineIds.length > 50) throw new BooksError(400, 'Pick what this bank line matches.');
  return sql.begin(async (tx: Tx) => {
    await lockBooks(tx, companyId);
    const b = await bankLine(tx, companyId, bankLineId);
    if (b.state !== 'review') throw new BooksError(409, 'This bank line is already handled. Undo it first.');
    const ids = [...new Set(lineIds.map(String))];
    const ls = await tx`select l.id, l."accountId", l."amountCents"::bigint as cents,
        exists (select 1 from books_bank_matches m where m."lineId" = l.id) as linked,
        exists (select 1 from books_reconciled c where c."lineId" = l.id) as reconciled
      from books_lines l where l."companyId" = ${companyId} and l.id in ${tx(ids)}`;
    if (ls.length !== ids.length || ls.some((l: any) => l.accountId !== b.accountId)) throw new BooksError(400, 'Those lines are not on this account.');
    if (ls.some((l: any) => l.linked)) throw new BooksError(409, 'One of those lines is already matched to another bank line.');
    if (ls.some((l: any) => l.reconciled)) throw new BooksError(409, 'One of those lines is already on a reconciled statement.');
    const total = ls.reduce((s: number, l: any) => s + Number(l.cents), 0);
    if (total !== b.amountCents) throw new BooksError(409, `Those add up to $${(total / 100).toFixed(2)}, not $${(b.amountCents / 100).toFixed(2)}.`);
    for (const l of ids) await tx`insert into books_bank_matches ("lineId", "bankLineId", "companyId") values (${l}, ${b.id}, ${companyId})`;
    await tx`update books_bank_lines set state = 'matched' where id = ${b.id}`;
    return { id: b.id, state: 'matched' };
  });
}

export interface AddIn { categoryAccountId?: string; memo?: string; truckId?: string; loadId?: string; driverId?: string; date?: string }

/** Add a bank line to the books: the register account against a category (Dr/Cr by direction), dated the bank date. */
async function addIn(tx: Tx, companyId: string, closedThrough: string | null, b: { id: string; accountId: string; date: string; description: string; amountCents: number; state: string }, a: AddIn, actorId: string) {
  if (b.state !== 'review') throw new BooksError(409, 'This bank line is already handled. Undo it first.');
  const [cat] = await tx`select id, purpose, active from books_accounts where id = ${a.categoryAccountId ?? ''} and "companyId" = ${companyId}`;
  if (!cat || !cat.active) throw new BooksError(400, 'Pick the account this goes to.');
  if (cat.id === b.accountId) throw new BooksError(400, 'Pick another account than the bank account itself.');
  if (cat.purpose && CONTROL.has(cat.purpose)) {
    throw new BooksError(422, 'HaulBook keeps this account. Match the line to the entry HaulBook made, pay a bill with it, or add it as a driver advance.');
  }
  const date = a.date && isDay(a.date) ? a.date : b.date;
  const entryId = await postIn(tx, companyId, {
    date, description: b.description || 'Bank line', source: 'bank', sourceKey: `bank:${b.id}`, actorId,
    lines: [
      { accountId: b.accountId, amountCents: b.amountCents, memo: a.memo },
      { accountId: cat.id, amountCents: -b.amountCents, memo: a.memo, truckId: a.truckId || null, loadId: a.loadId || null, driverId: a.driverId || null },
    ],
  }, { closedThrough });
  const [reg] = await tx`select id from books_lines where "entryId" = ${entryId} and "accountId" = ${b.accountId}`;
  await tx`insert into books_bank_matches ("lineId", "bankLineId", "companyId") values (${reg.id}, ${b.id}, ${companyId})`;
  await tx`update books_bank_lines set state = 'added', "entryId" = ${entryId} where id = ${b.id}`;
  return entryId;
}

export async function add(companyId: string, bankLineId: string, a: AddIn, actorId: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const b = await bankLine(tx, companyId, bankLineId);
    return { id: b.id, state: 'added', entryId: await addIn(tx, companyId, closedThrough, b, a, actorId) };
  });
}

/** Pay an open bill with a money-out bank line: the payment is recorded from this register and the line matched to it. */
export async function payBill(companyId: string, bankLineId: string, billId: string, actorId: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const b = await bankLine(tx, companyId, bankLineId);
    if (b.state !== 'review') throw new BooksError(409, 'This bank line is already handled. Undo it first.');
    if (b.amountCents >= 0) throw new BooksError(400, 'Only money going out can pay a bill.');
    const p = await payBillsIn(tx, companyId, closedThrough, { date: b.date, fundingAccountId: b.accountId, reference: b.description.slice(0, 60), bills: [{ billId, amount: -b.amountCents / 100 }] }, actorId);
    await tx`insert into books_bank_matches ("lineId", "bankLineId", "companyId") values (${p.registerLineId}, ${b.id}, ${companyId})`;
    await tx`update books_bank_lines set state = 'matched' where id = ${b.id}`;
    return { id: b.id, state: 'matched', paymentId: p.id };
  });
}

/** A loan payment made from this register: recorded on the bank date (split into interest and principal) and matched. */
export async function payLoanFromBank(companyId: string, bankLineId: string, loanId: string, actorId: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const b = await bankLine(tx, companyId, bankLineId);
    if (b.state !== 'review') throw new BooksError(409, 'This bank line is already handled. Undo it first.');
    if (b.amountCents >= 0) throw new BooksError(400, 'Only money going out can pay a loan.');
    const p = await payLoanIn(tx, companyId, closedThrough, loanId, { date: b.date, amount: -b.amountCents / 100, fundingAccountId: b.accountId }, actorId);
    await tx`insert into books_bank_matches ("lineId", "bankLineId", "companyId") values (${p.registerLineId}, ${b.id}, ${companyId})`;
    await tx`update books_bank_lines set state = 'matched' where id = ${b.id}`;
    return { id: b.id, state: 'matched', paymentId: p.id };
  });
}

/**
 * A money-out bank line that was a cash advance to a driver: the advance is recorded (taken back on their next
 * statement), paid from this register on the bank date, and the line is matched to its payout.
 */
export async function addAdvance(companyId: string, bankLineId: string, a: { driverId?: string; note?: string }) {
  const b = await bankLine(sql, companyId, bankLineId);
  if (b.state !== 'review') throw new BooksError(409, 'This bank line is already handled. Undo it first.');
  if (b.amountCents >= 0) throw new BooksError(400, 'Only money going out can be an advance.');
  const adv = await giveAdvance(companyId, { driverId: a.driverId, amount: -b.amountCents / 100, note: a.note?.trim() || b.description, accountId: b.accountId, date: b.date });
  const [reg] = await sql`select l.id from books_lines l join books_entries e on e.id = l."entryId"
    where e."companyId" = ${companyId} and e.source = 'sync' and e."sourceKey" = ${`advance:${adv.id}`} and l."accountId" = ${b.accountId} and l."amountCents" = ${b.amountCents}
    order by e."createdAt" desc limit 1`;
  if (!reg) throw new BooksError(409, 'The advance was recorded, but its payout was not found to match. Match it from the review list.');
  await match(companyId, b.id, [reg.id]);
  return { id: b.id, state: 'matched', advanceId: adv.id };
}

/** Add every line in review on an account that a rule covers, all in one transaction. */
export async function applyRules(companyId: string, accountId: string, actorId: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const acct = await register(tx, companyId, accountId);
    const rules = await rulesOf(tx, companyId);
    const lines = await tx`select id, "accountId", date::text as date, description, "amountCents"::bigint as cents, state
      from books_bank_lines where "accountId" = ${acct.id} and state = 'review' order by date for update`;
    let added = 0;
    for (const l of lines) {
      const b = { ...l, amountCents: Number(l.cents) };
      const rule = ruleFor(b, rules);
      if (!rule) continue;
      await addIn(tx, companyId, closedThrough, b, { categoryAccountId: rule.categoryAccountId, truckId: rule.truckId ?? undefined }, actorId);
      added++;
    }
    return { added, left: lines.length - added };
  });
}

export async function exclude(companyId: string, bankLineId: string, on: boolean) {
  return sql.begin(async (tx: Tx) => {
    const b = await bankLine(tx, companyId, bankLineId);
    if (on && b.state !== 'review') throw new BooksError(409, 'Only a line waiting for review can be excluded.');
    if (!on && b.state !== 'excluded') throw new BooksError(409, 'This line is not excluded.');
    await tx`update books_bank_lines set state = ${on ? 'excluded' : 'review'} where id = ${b.id}`;
    return { id: b.id, state: on ? 'excluded' : 'review' };
  });
}

/** Undo: a match is removed; an add is reversed (history kept). Refused once its lines are on a reconciled statement. */
export async function undo(companyId: string, bankLineId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const b = await bankLine(tx, companyId, bankLineId);
    if (b.state !== 'matched' && b.state !== 'added') throw new BooksError(409, 'Nothing to undo on this line.');
    const [rec] = await tx`select 1 from books_bank_matches m join books_reconciled c on c."lineId" = m."lineId" where m."bankLineId" = ${b.id} limit 1`;
    if (rec) throw new BooksError(409, 'This line is on a reconciled statement. Reopen that reconciliation first.');
    await tx`delete from books_bank_matches where "bankLineId" = ${b.id}`;
    if (b.state === 'added' && b.entryId) await reverseIn(tx, companyId, b.entryId, { actorId, today, closedThrough, via: 'bank' });
    await tx`update books_bank_lines set state = 'review', "entryId" = null where id = ${b.id}`;
    return { id: b.id, state: 'review' };
  });
}

// ---------------------------------------------------------------- reconciliation

async function lastReconciliation(tx: Tx, accountId: string) {
  const [r] = await tx`select id, "statementDate"::text as date, "endingCents"::bigint as ending from books_reconciliations
    where "accountId" = ${accountId} order by "statementDate" desc limit 1`;
  return r ? { id: r.id as string, date: r.date as string, endingCents: Number(r.ending) } : null;
}

/**
 * What a statement to `statementDate` would reconcile: the opening balance (the last statement's ending) and every
 * register line on or before the date not yet reconciled. "cleared" suggests the lines the bank has shown by then
 * (matched or added from bank lines dated on or before it) and reversed pairs that cancel out.
 */
export async function reconcileView(companyId: string, accountId: string, statementDate: string) {
  if (!isDay(statementDate)) throw new BooksError(400, 'Pick the statement date.');
  const acct = await register(sql, companyId, accountId);
  const last = await lastReconciliation(sql, acct.id);
  if (last && statementDate <= last.date) throw new BooksError(409, `Pick a date after the last reconciled statement (${last.date}).`);
  const lines = await sql`select l.id, e.date::text as date, e.description, l."amountCents"::bigint as cents, e.id as "entryId", e."reversesId",
      (select max(b.date)::text from books_bank_matches m join books_bank_lines b on b.id = m."bankLineId" where m."lineId" = l.id) as "bankDate"
    from books_lines l join books_entries e on e.id = l."entryId"
    where l."accountId" = ${acct.id} and e.date <= ${statementDate}::date and not exists (select 1 from books_reconciled c where c."lineId" = l.id)
    order by e.date, e."createdAt"`;
  const entryIds = new Set(lines.map((l: any) => l.entryId));
  const pairs = new Set<string>();
  for (const l of lines) if (l.reversesId && entryIds.has(l.reversesId)) { pairs.add(l.entryId); pairs.add(l.reversesId); }
  const out = lines.map((l: any) => ({
    lineId: l.id, date: l.date, description: l.description, amountCents: Number(l.cents),
    cleared: (!!l.bankDate && l.bankDate <= statementDate) || pairs.has(l.entryId),
  }));
  const openingCents = last?.endingCents ?? 0;
  return { accountId: acct.id, statementDate, lastStatementDate: last?.date ?? null, openingCents, lines: out, clearedCents: out.filter((l: any) => l.cleared).reduce((s: number, l: any) => s + l.amountCents, 0) };
}

/** Reconcile: opening + the cleared lines must equal the statement's ending balance exactly (MCPBooks rule). */
export async function reconcile(companyId: string, b: { accountId?: string; statementDate?: string; endingCents?: number; lineIds?: unknown }, actorId: string) {
  if (!isDay(b.statementDate)) throw new BooksError(400, 'Pick the statement date.');
  if (!Number.isSafeInteger(b.endingCents)) throw new BooksError(400, 'Enter the ending balance on the statement.');
  const ids = Array.isArray(b.lineIds) ? [...new Set(b.lineIds.map(String))] : [];
  return sql.begin(async (tx: Tx) => {
    await lockBooks(tx, companyId);
    const acct = await register(tx, companyId, b.accountId);
    const last = await lastReconciliation(tx, acct.id);
    if (last && b.statementDate! <= last.date) throw new BooksError(409, `Pick a date after the last reconciled statement (${last.date}).`);
    const ls = ids.length ? await tx`select l.id, l."amountCents"::bigint as cents, e.date::text as date,
        exists (select 1 from books_reconciled c where c."lineId" = l.id) as done
      from books_lines l join books_entries e on e.id = l."entryId" where l."accountId" = ${acct.id} and l.id in ${tx(ids)}` : [];
    if (ls.length !== ids.length) throw new BooksError(400, 'Some of those lines are not on this account.');
    if (ls.some((l: any) => l.done || l.date > b.statementDate!)) throw new BooksError(409, 'Some of those lines are already reconciled or dated after the statement.');
    const opening = last?.endingCents ?? 0;
    const cleared = ls.reduce((s: number, l: any) => s + Number(l.cents), 0);
    if (opening + cleared !== b.endingCents) {
      throw new BooksError(409, `Off by $${(Math.abs(b.endingCents! - opening - cleared) / 100).toFixed(2)}: opening $${(opening / 100).toFixed(2)} plus cleared $${(cleared / 100).toFixed(2)} is $${((opening + cleared) / 100).toFixed(2)}, the statement says $${(b.endingCents! / 100).toFixed(2)}.`);
    }
    const recId = id('rc');
    await tx`insert into books_reconciliations (id, "companyId", "accountId", "statementDate", "openingCents", "endingCents", "createdBy")
      values (${recId}, ${companyId}, ${acct.id}, ${b.statementDate}, ${opening}, ${b.endingCents}, ${actorId})`;
    for (const l of ids) await tx`insert into books_reconciled ("lineId", "companyId", "reconciliationId") values (${l}, ${companyId}, ${recId})`;
    return { id: recId, statementDate: b.statementDate, openingCents: opening, endingCents: b.endingCents, lines: ids.length };
  });
}

export async function listReconciliations(companyId: string, accountId: string) {
  const acct = await register(sql, companyId, accountId);
  return (await sql`select r.id, r."statementDate"::text as "statementDate", r."openingCents"::bigint as o, r."endingCents"::bigint as e,
      (select count(*) from books_reconciled c where c."reconciliationId" = r.id)::int as lines, r."createdAt"
    from books_reconciliations r where r."accountId" = ${acct.id} order by r."statementDate" desc`)
    .map((r: any) => ({ id: r.id, statementDate: r.statementDate, openingCents: Number(r.o), endingCents: Number(r.e), lines: r.lines }));
}

/** Reopen the latest statement of an account (owner only, checked by the route). Not when its date is closed. */
export async function reopen(companyId: string, reconciliationId: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [r] = await tx`select id, "accountId", "statementDate"::text as date from books_reconciliations where id = ${reconciliationId} and "companyId" = ${companyId}`;
    if (!r) throw new BooksError(404, 'Reconciliation not found.');
    const last = await lastReconciliation(tx, r.accountId);
    if (last?.id !== r.id) throw new BooksError(409, 'Only the latest reconciled statement can be reopened.');
    if (closedThrough && r.date <= closedThrough) throw new BooksError(409, `Books are closed through ${closedThrough}. This statement is in a closed period.`);
    await tx`delete from books_reconciled where "reconciliationId" = ${r.id}`;
    await tx`delete from books_reconciliations where id = ${r.id}`;
    return { ok: true };
  });
}

