// Books expenses (plan 17, phase 2a): money already paid from a bank or card account (repairs, tolls, insurance,
// permits, truck payments). Lines split across any account but a control account, each tagged with a truck, load or
// driver, so profit by truck counts them. Posting: Dr each line / Cr the bank or card. Voiding posts a reversal; the
// expense stays listed as void. Ported from MCPBooks expenses.js (direct expenses).
import { BooksError, CONTROL, isDay, lockBooks, postIn, reverseIn, toCents } from './books';
import { id, json, sql } from './db';

type Tx = any;

export interface ExpenseLineIn { accountId?: string; amount?: number; memo?: string; truckId?: string; loadId?: string; driverId?: string }
export interface ExpenseIn { date?: string; payee?: string; fundingAccountId?: string; memo?: string; reference?: string; lines?: ExpenseLineIn[] }

export async function createExpense(companyId: string, b: ExpenseIn, actorId: string) {
  if (!isDay(b.date)) throw new BooksError(400, 'Pick the date it was paid.');
  const payee = (b.payee ?? '').trim().slice(0, 120);
  if (!payee) throw new BooksError(400, 'Who was it paid to?');
  if (!Array.isArray(b.lines) || !b.lines.length) throw new BooksError(400, 'Add what it was for.');
  if (b.lines.length > 50) throw new BooksError(400, 'Up to 50 lines per expense.');
  const lines = b.lines.map((l) => {
    const cents = toCents(l.amount ?? 0);
    if (!l.accountId) throw new BooksError(400, 'Pick an account for every line.');
    if (cents <= 0) throw new BooksError(400, 'Every line needs an amount above zero.');
    return { accountId: l.accountId, amountCents: cents, memo: (l.memo ?? '').trim().slice(0, 200), truckId: l.truckId || null, loadId: l.loadId || null, driverId: l.driverId || null };
  });
  const totalCents = lines.reduce((s, l) => s + l.amountCents, 0);
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [fund] = await tx`select id, register, active from books_accounts where id = ${b.fundingAccountId ?? ''} and "companyId" = ${companyId}`;
    if (!fund || !fund.register) throw new BooksError(400, 'Pick the bank account or card it was paid from.');
    if (!fund.active) throw new BooksError(422, 'That bank account or card is turned off.');
    if (lines.some((l) => l.accountId === fund.id)) throw new BooksError(400, 'A line can’t go to the account it was paid from.');
    const accts = await tx`select id, purpose from books_accounts where "companyId" = ${companyId} and id in ${tx([...new Set(lines.map((l) => l.accountId))])}`;
    if (accts.some((a: any) => a.purpose && CONTROL.has(a.purpose))) {
      throw new BooksError(422, 'HaulBook keeps receivables, payables, driver pay, advances and escrow. Pick an expense account, or give an advance from Drivers.');
    }
    const expenseId = id('bx');
    const entryId = await postIn(tx, companyId, {
      date: b.date!, description: `${payee}${b.memo?.trim() ? ` · ${b.memo.trim()}` : ''}`, source: 'expense', sourceKey: `expense:${expenseId}`, actorId,
      lines: [...lines, { accountId: fund.id, amountCents: -totalCents, memo: payee }],
    }, { closedThrough });
    await tx`insert into books_expenses (id, "companyId", date, payee, "fundingAccountId", "totalCents", lines, memo, reference, "entryId", "createdBy")
      values (${expenseId}, ${companyId}, ${b.date}, ${payee}, ${fund.id}, ${totalCents}, ${json(lines)}::jsonb, ${(b.memo ?? '').trim().slice(0, 300)},
        ${(b.reference ?? '').trim().slice(0, 60)}, ${entryId}, ${actorId})`;
    return { id: expenseId, entryId, totalCents };
  });
}

export async function listExpenses(companyId: string, q: { from?: string; to?: string; truckId?: string }) {
  const from = isDay(q.from) ? q.from : '1900-01-01', to = isDay(q.to) ? q.to : '9999-12-31';
  const rs = await sql`select x.id, x.date::text as date, x.payee, x."fundingAccountId", f.name as "fundingName", x."totalCents"::bigint as cents, x.lines,
      x.memo, x.reference, x."entryId", x."voidedAt", x."createdAt"
    from books_expenses x join books_accounts f on f.id = x."fundingAccountId"
    where x."companyId" = ${companyId} and x.date between ${from}::date and ${to}::date
    order by x.date desc, x."createdAt" desc limit 500`;
  const names = new Map<string, { code: string; name: string }>(
    (await sql`select id, code, name from books_accounts where "companyId" = ${companyId}`).map((a: any) => [a.id, { code: a.code, name: a.name }]));
  const out = rs.map((r: any) => {
    const lines = (typeof r.lines === 'string' ? JSON.parse(r.lines) : r.lines) as any[];
    return {
      id: r.id, date: r.date, payee: r.payee, fundingAccountId: r.fundingAccountId, fundingName: r.fundingName, totalCents: Number(r.cents),
      memo: r.memo || undefined, reference: r.reference || undefined, entryId: r.entryId, voided: !!r.voidedAt,
      lines: lines.map((l) => ({ ...l, code: names.get(l.accountId)?.code, name: names.get(l.accountId)?.name })),
    };
  });
  return q.truckId ? out.filter((x: any) => x.lines.some((l: any) => l.truckId === q.truckId)) : out;
}

/** Void: a reversal dated today (or the first open day). Refused while it is matched to a bank line or reconciled. */
export async function voidExpense(companyId: string, expenseId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [x] = await tx`select id, "entryId", "voidedAt" from books_expenses where id = ${expenseId} and "companyId" = ${companyId} for update`;
    if (!x) throw new BooksError(404, 'Expense not found.');
    if (x.voidedAt) throw new BooksError(409, 'This expense is already void.');
    const voidEntryId = await reverseIn(tx, companyId, x.entryId, { actorId, today, closedThrough, via: 'expense' });
    await tx`update books_expenses set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${x.id}`;
    return { id: x.id, voidEntryId };
  });
}
