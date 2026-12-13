// Books equipment loans (plan 17, phase 3). A loan comes in with the truck it finances (books-assets.ts), as cash
// deposited in a register, or as an opening balance from before Books. Monthly payments split themselves:
// interest = the balance x the annual rate / 12, rounded to the cent; the rest is principal, never more than the
// balance. Posting: Dr Equipment loans (principal), Dr Interest expense / Cr the register, tagged with the truck.
// Only the latest payment can be voided, since each payment's interest depends on the balance before it.
import { BooksError, isDay, lockBooks, postIn, reverseIn, toCents } from './books';
import { id, sql } from './db';

type Tx = any;
const money = (c: number) => `$${(c / 100).toFixed(2)}`;
const addMonths = (d: string, n: number) => {
  const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)), day = Number(d.slice(8, 10));
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(day, last))).toISOString().slice(0, 10);
};

/** The level monthly payment that pays off `principal` over `months` at an annual rate in basis points. */
export function levelPayment(principalCents: number, rateBp: number, months: number): number {
  if (!rateBp) return Math.ceil(principalCents / months);
  const r = rateBp / 10000 / 12;
  return Math.round((principalCents * r) / (1 - Math.pow(1 + r, -months)));
}

/** Interest for one monthly payment on a balance. */
export const monthInterest = (balanceCents: number, rateBp: number) => Math.round((balanceCents * rateBp) / 120000);

/** The payments left from a balance, at the loan's payment (the last one pays it off exactly). */
export function amortize(balanceCents: number, rateBp: number, paymentCents: number, from: string, max = 600) {
  const out: { date: string; paymentCents: number; interestCents: number; principalCents: number; balanceCents: number }[] = [];
  let bal = balanceCents;
  for (let i = 0; bal > 0 && i < max; i++) {
    const interest = monthInterest(bal, rateBp);
    const principal = Math.min(bal, Math.max(0, paymentCents - interest));
    if (principal === 0 && interest >= paymentCents) break; // the payment never covers the interest
    bal -= principal;
    out.push({ date: addMonths(from, i), paymentCents: principal + interest, interestCents: interest, principalCents: principal, balanceCents: bal });
  }
  return out;
}

export interface LoanTerms { lender?: string; name?: string; principal?: number; ratePct?: number; termMonths?: number; startDate?: string; firstPaymentDate?: string; payment?: number; truckId?: string }

/** Validate loan terms; returns them in cents and basis points. */
export function loanTerms(b: LoanTerms, startDate: string) {
  const lender = (b.lender ?? '').trim().slice(0, 120);
  if (!lender) throw new BooksError(400, 'Who is the loan from?');
  const principalCents = toCents(b.principal ?? 0);
  if (principalCents <= 0) throw new BooksError(400, 'Enter the amount borrowed.');
  const rate = Number(b.ratePct ?? 0);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new BooksError(400, 'The interest rate is a yearly percent, 0 to 100.');
  const rateBp = Math.round(rate * 100);
  const termMonths = Number(b.termMonths);
  if (!Number.isInteger(termMonths) || termMonths < 1 || termMonths > 600) throw new BooksError(400, 'The term is 1 to 600 months.');
  const firstPaymentDate = b.firstPaymentDate && isDay(b.firstPaymentDate) ? b.firstPaymentDate : addMonths(startDate, 1);
  if (firstPaymentDate < startDate) throw new BooksError(400, 'The first payment is before the loan starts.');
  const paymentCents = b.payment !== undefined && b.payment !== null && String(b.payment) !== '' ? toCents(b.payment) : levelPayment(principalCents, rateBp, termMonths);
  if (paymentCents <= monthInterest(principalCents, rateBp)) throw new BooksError(400, 'That payment does not cover the first month’s interest.');
  return { lender, name: (b.name ?? '').trim().slice(0, 120), principalCents, rateBp, termMonths, paymentCents, firstPaymentDate };
}

async function accountByPurpose(tx: Tx, companyId: string, purpose: string) {
  const [a] = await tx`select id from books_accounts where "companyId" = ${companyId} and purpose = ${purpose}`;
  if (!a) throw new BooksError(409, 'Books are not set up for this company yet.');
  return a.id as string;
}

/** Insert a loan row (its entry is posted by the caller: the asset purchase, or createLoan below). */
export async function insertLoan(tx: Tx, companyId: string, t: ReturnType<typeof loanTerms>, o: { startDate: string; funding: 'asset' | 'cash' | 'opening'; assetId?: string; truckId?: string | null; entryId: string | null; actorId: string }) {
  const loanId = id('bln');
  await tx`insert into books_loans (id, "companyId", lender, name, "assetId", "truckId", "principalCents", "rateBp", "termMonths", "paymentCents", "startDate", "firstPaymentDate", funding, "entryId", "createdBy")
    values (${loanId}, ${companyId}, ${t.lender}, ${t.name}, ${o.assetId ?? null}, ${o.truckId ?? null}, ${t.principalCents}, ${t.rateBp}, ${t.termMonths}, ${t.paymentCents},
      ${o.startDate}, ${t.firstPaymentDate}, ${o.funding}, ${o.entryId}, ${o.actorId})`;
  return loanId;
}

/**
 * A loan on its own: cash deposited in a register (Dr the register / Cr Equipment loans), or a loan from before Books
 * (Dr Opening balance equity / Cr Equipment loans, dated the opening day, for the balance then).
 */
export async function createLoan(companyId: string, b: LoanTerms & { funding?: string; fundingAccountId?: string }, actorId: string, today: string) {
  const funding = b.funding === 'opening' ? 'opening' : b.funding === 'cash' ? 'cash' : null;
  if (!funding) throw new BooksError(400, 'Say how the loan came in: cash into a bank account, or a balance from before Books.');
  if (!isDay(b.startDate)) throw new BooksError(400, funding === 'opening' ? 'Pick the day of the balance.' : 'Pick the day the money came in.');
  if (b.startDate > today) throw new BooksError(400, 'That day is in the future.');
  const t = loanTerms(b, b.startDate);
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const loanAcct = await accountByPurpose(tx, companyId, 'equipment-loans');
    let against: string;
    if (funding === 'cash') {
      const [f] = await tx`select id, register, active from books_accounts where id = ${b.fundingAccountId ?? ''} and "companyId" = ${companyId}`;
      if (!f || !f.register || !f.active) throw new BooksError(400, 'Pick the bank account the money went into.');
      against = f.id;
    } else against = await accountByPurpose(tx, companyId, 'opening');
    const truckId = await truckOf(tx, companyId, b.truckId);
    const loanId = id('bln');
    const entryId = await postIn(tx, companyId, {
      date: b.startDate!, description: `${funding === 'opening' ? 'Opening loan' : 'Loan'} · ${t.lender}${t.name ? ` · ${t.name}` : ''}`, source: 'loan', sourceKey: `loan:${loanId}`, actorId,
      lines: [{ accountId: against, amountCents: t.principalCents, truckId }, { accountId: loanAcct, amountCents: -t.principalCents, truckId }],
    }, { closedThrough, allowControl: true });
    await tx`insert into books_loans (id, "companyId", lender, name, "truckId", "principalCents", "rateBp", "termMonths", "paymentCents", "startDate", "firstPaymentDate", funding, "entryId", "createdBy")
      values (${loanId}, ${companyId}, ${t.lender}, ${t.name}, ${truckId}, ${t.principalCents}, ${t.rateBp}, ${t.termMonths}, ${t.paymentCents},
        ${b.startDate}, ${t.firstPaymentDate}, ${funding}, ${entryId}, ${actorId})`;
    return { id: loanId, entryId, paymentCents: t.paymentCents };
  });
}

export async function truckOf(tx: Tx, companyId: string, truckId?: string | null) {
  if (!truckId) return null;
  const [t] = await tx`select id from trucks where id = ${truckId} and "companyId" = ${companyId}`;
  if (!t) throw new BooksError(400, 'That truck is not in this company.');
  return t.id as string;
}

async function loanRow(tx: Tx, companyId: string, loanId: string, lock = false) {
  const [l] = lock
    ? await tx`select *, "startDate"::text as start from books_loans where id = ${loanId} and "companyId" = ${companyId} for update`
    : await tx`select *, "startDate"::text as start from books_loans where id = ${loanId} and "companyId" = ${companyId}`;
  if (!l) throw new BooksError(404, 'Loan not found.');
  return l;
}

async function paidOf(tx: Tx, loanId: string) {
  const [p] = await tx`select coalesce(sum("principalCents"), 0)::bigint as principal, coalesce(sum("interestCents"), 0)::bigint as interest,
      max(date)::text as last, count(*)::int as n
    from books_loan_payments where "loanId" = ${loanId} and "voidedAt" is null`;
  return { principal: Number(p.principal), interest: Number(p.interest), last: p.last as string | null, count: p.n as number };
}

/**
 * Record a payment inside a transaction holding the lock. amount defaults to the loan's payment, or the payoff if
 * that is less. Returns the payment and its register line (for matching a bank line).
 */
export async function payLoanIn(tx: Tx, companyId: string, closedThrough: string | null, loanId: string, b: { date?: string; amount?: number; fundingAccountId?: string }, actorId: string) {
  if (!isDay(b.date)) throw new BooksError(400, 'Pick the date it was paid.');
  const loan = await loanRow(tx, companyId, loanId, true);
  if (loan.voidedAt) throw new BooksError(409, 'This loan is void.');
  const paid = await paidOf(tx, loan.id);
  const balance = Number(loan.principalCents) - paid.principal;
  if (balance <= 0) throw new BooksError(409, 'This loan is paid off.');
  if (b.date! < loan.start) throw new BooksError(400, 'That is before the loan started.');
  if (paid.last && b.date! < paid.last) throw new BooksError(400, `The last payment was on ${paid.last}. Record payments in order.`);
  const interest = monthInterest(balance, loan.rateBp);
  const payoff = balance + interest;
  const amount = b.amount === undefined || b.amount === null ? Math.min(Number(loan.paymentCents), payoff) : toCents(b.amount);
  if (amount <= 0) throw new BooksError(400, 'Enter the amount paid.');
  if (amount > payoff) throw new BooksError(409, `${money(payoff)} pays this loan off (${money(balance)} left plus ${money(interest)} interest).`);
  const interestCents = Math.min(interest, amount), principalCents = amount - interestCents;
  const [f] = await tx`select id, register, active from books_accounts where id = ${b.fundingAccountId ?? ''} and "companyId" = ${companyId}`;
  if (!f || !f.register || !f.active) throw new BooksError(400, 'Pick the bank account or card it was paid from.');
  const loanAcct = await accountByPurpose(tx, companyId, 'equipment-loans');
  const interestAcct = await accountByPurpose(tx, companyId, 'interest');
  const paymentId = id('blp');
  const truckId = loan.truckId ?? null;
  const entryId = await postIn(tx, companyId, {
    date: b.date!, description: `Loan payment · ${loan.lender}${loan.name ? ` · ${loan.name}` : ''}`, source: 'loan-payment', sourceKey: `loanpay:${paymentId}`, actorId,
    lines: [
      { accountId: loanAcct, amountCents: principalCents, memo: 'Principal', truckId },
      { accountId: interestAcct, amountCents: interestCents, memo: 'Interest', truckId },
      { accountId: f.id, amountCents: -amount, memo: loan.lender },
    ],
  }, { closedThrough, allowControl: true });
  await tx`insert into books_loan_payments (id, "companyId", "loanId", date, "amountCents", "interestCents", "principalCents", "fundingAccountId", "entryId", "createdBy")
    values (${paymentId}, ${companyId}, ${loan.id}, ${b.date}, ${amount}, ${interestCents}, ${principalCents}, ${f.id}, ${entryId}, ${actorId})`;
  const [reg] = await tx`select id from books_lines where "entryId" = ${entryId} and "accountId" = ${f.id}`;
  return { id: paymentId, entryId, amountCents: amount, interestCents, principalCents, balanceCents: balance - principalCents, registerLineId: reg.id as string };
}

export async function payLoan(companyId: string, loanId: string, b: { date?: string; amount?: number; fundingAccountId?: string }, actorId: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const { registerLineId: _, ...out } = await payLoanIn(tx, companyId, closedThrough, loanId, b, actorId);
    return out;
  });
}

/** Void a loan's latest payment (reversal). Refused while it is matched to a bank line or reconciled. */
export async function voidLoanPayment(companyId: string, paymentId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [p] = await tx`select id, "loanId", "entryId", "voidedAt" from books_loan_payments where id = ${paymentId} and "companyId" = ${companyId} for update`;
    if (!p) throw new BooksError(404, 'Payment not found.');
    if (p.voidedAt) throw new BooksError(409, 'This payment is already void.');
    const [latest] = await tx`select id from books_loan_payments where "loanId" = ${p.loanId} and "voidedAt" is null order by date desc, "createdAt" desc limit 1`;
    if (latest.id !== p.id) throw new BooksError(409, 'Void the later payments first: each payment’s interest depends on the one before.');
    const voidEntryId = await reverseIn(tx, companyId, p.entryId, { actorId, today, closedThrough, via: 'loan-payment' });
    await tx`update books_loan_payments set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${p.id}`;
    return { id: p.id, voidEntryId };
  });
}

/** Void a loan entered on its own (cash or opening) that has no payments. A truck's loan is voided with the truck. */
export async function voidLoan(companyId: string, loanId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const loan = await loanRow(tx, companyId, loanId, true);
    if (loan.voidedAt) throw new BooksError(409, 'This loan is already void.');
    if (loan.funding === 'asset') throw new BooksError(409, 'This loan came with an equipment purchase. Void the purchase instead.');
    if ((await paidOf(tx, loan.id)).count) throw new BooksError(409, 'Void its payments first.');
    const voidEntryId = await reverseIn(tx, companyId, loan.entryId, { actorId, today, closedThrough, via: 'loan' });
    await tx`update books_loans set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${loan.id}`;
    return { id: loan.id, voidEntryId };
  });
}

/** Loans with their balance, the next payment's split, what is left to pay, and their payments. */
export async function listLoans(companyId: string, today: string) {
  const loans = await sql`select l.*, l."startDate"::text as start, l."firstPaymentDate"::text as first, a.name as "assetName", t.unit as "truckUnit"
    from books_loans l left join books_assets a on a.id = l."assetId" left join trucks t on t.id = l."truckId"
    where l."companyId" = ${companyId} order by l."voidedAt" nulls first, l."createdAt" desc`;
  const pays = loans.length ? await sql`select p.id, p."loanId", p.date::text as date, p."amountCents"::bigint as amount, p."interestCents"::bigint as interest,
      p."principalCents"::bigint as principal, p."voidedAt", f.name as "fundingName"
    from books_loan_payments p join books_accounts f on f.id = p."fundingAccountId" where p."loanId" in ${sql(loans.map((l: any) => l.id))} order by p.date desc, p."createdAt" desc` : [];
  return loans.map((l: any) => {
    const mine = pays.filter((p: any) => p.loanId === l.id);
    const live = mine.filter((p: any) => !p.voidedAt);
    const principalPaid = live.reduce((s: number, p: any) => s + Number(p.principal), 0);
    const balance = l.voidedAt ? 0 : Number(l.principalCents) - principalPaid;
    const next = live.length ? live[0].date : null;
    const nextDue = next ? addMonths(next, 1) : l.first;
    const left = balance > 0 ? amortize(balance, l.rateBp, Number(l.paymentCents), nextDue < today ? today : nextDue) : [];
    return {
      id: l.id, lender: l.lender, name: l.name || undefined, assetId: l.assetId ?? undefined, assetName: l.assetName ?? undefined, truckId: l.truckId ?? undefined, truckUnit: l.truckUnit ?? undefined,
      funding: l.funding, principalCents: Number(l.principalCents), ratePct: l.rateBp / 100, termMonths: l.termMonths, paymentCents: Number(l.paymentCents),
      startDate: l.start, firstPaymentDate: l.first, balanceCents: balance, voided: !!l.voidedAt,
      interestPaidCents: live.reduce((s: number, p: any) => s + Number(p.interest), 0),
      next: left[0] ?? null,
      paymentsLeft: left.length, interestLeftCents: left.reduce((s, p) => s + p.interestCents, 0),
      payments: mine.map((p: any) => ({ id: p.id, date: p.date, amountCents: Number(p.amount), interestCents: Number(p.interest), principalCents: Number(p.principal), fundingName: p.fundingName, voided: !!p.voidedAt })),
    };
  });
}

/** All loan balances (Books Check: Equipment loans should equal this, as a credit). */
export async function loanBalancesCents(companyId: string) {
  const [r] = await sql`select coalesce(sum(l."principalCents"), 0)::bigint as principal,
      coalesce((select sum(p."principalCents") from books_loan_payments p join books_loans x on x.id = p."loanId"
        where p."companyId" = ${companyId} and p."voidedAt" is null and x."voidedAt" is null), 0)::bigint as paid
    from books_loans l where l."companyId" = ${companyId} and l."voidedAt" is null`;
  return Number(r.principal) - Number(r.paid);
}
