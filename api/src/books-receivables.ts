// Books receivables (plan 17, phase 2b): what brokers still owe, per invoice, from the ledger, and the two ways an
// office corrects it without touching the invoice HaulBook sent:
//   credit memo: the broker owes less (a rate dispute, detention refused, a load rebilled on a new invoice).
//     Dr a revenue account (linehaul by default) / Cr A/R, source 'credit-memo'.
//   short-pay write-off: what a broker won't pay. Dr Bad debt and short pays / Cr A/R, source 'write-off'.
// Both are limited to the invoice's open A/R in the ledger, carry the load's truck, load and driver, and are voided
// by reversal. Receivable lines carry docKey invoice:<id>. Once a factor funds an invoice its A/R is cleared, so
// factored invoices have nothing to correct here (a factor's short pay is a chargeback, not yet modelled).
import { BooksError, isDay, lockBooks, postIn, reverseIn, toCents } from './books';
import { sweep } from './books-sync';
import { id, sql } from './db';

type Tx = any;
const money = (c: number) => `$${(c / 100).toFixed(2)}`;

/** Open A/R in the ledger per invoice (cents, + = owed to the company). */
async function arByInvoice(tx: Tx, companyId: string, invoiceId?: string) {
  const rs = await tx`select books_doc_v1(e."sourceKey", l."docKey") as doc, sum(l."amountCents")::bigint as cents
    from books_lines l join books_entries e on e.id = l."entryId" join books_accounts a on a.id = l."accountId"
    where l."companyId" = ${companyId} and a.purpose = 'ar'
      and (${invoiceId ?? null}::text is null or books_doc_v1(e."sourceKey", l."docKey") = ${invoiceId ? `invoice:${invoiceId}` : null})
    group by 1`;
  const out = new Map<string, number>();
  for (const r of rs) if (r.doc?.startsWith('invoice:')) out.set(r.doc.slice(8), Number(r.cents));
  return out;
}

/** Credits and write-offs not voided, per invoice (cents). Collections subtracts these from what it chases. */
export async function adjustedByInvoice(companyId: string, invoiceIds?: string[]) {
  if (invoiceIds && !invoiceIds.length) return new Map<string, number>();
  const rs = await sql`select "invoiceId", sum("amountCents")::bigint as cents from books_invoice_adjustments
    where "companyId" = ${companyId} and "voidedAt" is null ${invoiceIds ? sql`and "invoiceId" in ${sql(invoiceIds)}` : sql``} group by 1`;
  return new Map<string, number>(rs.map((r: any) => [r.invoiceId, Number(r.cents)]));
}

/**
 * Invoices with A/R open in the ledger (or over-credited, which Books Check also shows), with their credits and
 * write-offs, and whether the load was billed again on a later invoice.
 */
export async function listReceivables(companyId: string, q: { all?: boolean }) {
  await sweep(companyId);
  const ar = await arByInvoice(sql, companyId);
  const adjRows = await sql`select x.id, x."invoiceId", x.kind, x.date::text as date, x."amountCents"::bigint as cents, x.reason, x."voidedAt", a.code || ' · ' || a.name as account
    from books_invoice_adjustments x join books_accounts a on a.id = x."accountId" where x."companyId" = ${companyId} order by x.date, x."createdAt"`;
  const ids = [...new Set([...[...ar].filter(([, c]) => q.all || c !== 0).map(([k]) => k), ...adjRows.map((r: any) => r.invoiceId as string)])];
  if (!ids.length) return [];
  const invs = await sql`select i.id, i.number, i.total, i."amountPaid", i.status, i."sentAt", i."dueAt", i."billedTo", i."fundedAt", i."createdAt",
      l."loadNumber", l.id as "loadId", b.name as broker,
      (select j.number from invoices j where j."loadId" = i."loadId" and j.id <> i.id and j.status <> 'draft' and j."createdAt" > i."createdAt" order by j."createdAt" desc limit 1) as "rebilledAs"
    from invoices i join loads l on l.id = i."loadId" left join brokers b on b.id = l."brokerId"
    where i."companyId" = ${companyId} and i.id in ${sql(ids)} order by i."sentAt" nulls last, i."createdAt"`;
  return invs.map((i: any) => {
    const adjustments = adjRows.filter((a: any) => a.invoiceId === i.id).map((a: any) => ({
      id: a.id, kind: a.kind as 'credit' | 'write-off', date: a.date, amountCents: Number(a.cents), reason: a.reason || undefined, account: a.account, voided: !!a.voidedAt,
    }));
    return {
      id: i.id, number: i.number, loadId: i.loadId, loadNumber: i.loadNumber, broker: i.broker ?? undefined,
      sentAt: i.sentAt ? new Date(i.sentAt).toISOString() : undefined, dueAt: i.dueAt ? new Date(i.dueAt).toISOString() : undefined,
      totalCents: toCents(i.total), paidCents: i.amountPaid != null ? toCents(i.amountPaid) : 0, status: i.status,
      factored: !!i.fundedAt, openCents: ar.get(i.id) ?? 0, rebilledAs: i.rebilledAs ?? undefined, adjustments,
    };
  }).filter((i: any) => q.all || i.openCents !== 0);
}

export interface AdjustmentIn { kind?: string; amount?: number; date?: string; accountId?: string; reason?: string }

export async function createAdjustment(companyId: string, invoiceId: string, b: AdjustmentIn, actorId: string, today: string) {
  const kind = b.kind === 'write-off' ? 'write-off' : b.kind === 'credit' ? 'credit' : null;
  if (!kind) throw new BooksError(400, 'Pick a credit memo or a write-off.');
  const date = b.date ?? today;
  if (!isDay(date)) throw new BooksError(400, 'Pick a valid date.');
  const reason = (b.reason ?? '').trim().slice(0, 200);
  if (kind === 'credit' && !reason) throw new BooksError(400, 'Say why the broker owes less (rate dispute, rebilled as invoice…).');
  // The ledger has to be current before measuring what is open.
  await sweep(companyId);
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [inv] = await tx`select i.id, i.number, i.status, i."sentAt", i."fundedAt", l.id as "loadId", l."loadNumber", l."truckId", l."driverId"
      from invoices i join loads l on l.id = i."loadId" where i.id = ${invoiceId} and i."companyId" = ${companyId} for update of i`;
    if (!inv) throw new BooksError(404, 'Invoice not found.');
    if (inv.status === 'draft') throw new BooksError(409, 'This invoice was never sent, so nothing is owed on it. Change the draft instead.');
    const open = (await arByInvoice(tx, companyId, inv.id)).get(inv.id) ?? 0;
    if (open <= 0) {
      throw new BooksError(409, inv.fundedAt ? 'The factor funded this invoice, so nothing is owed on it in Accounts receivable. Settle short pays with the factor.'
        : 'Nothing is owed on this invoice.');
    }
    const cents = b.amount === undefined || b.amount === null ? open : toCents(b.amount);
    if (cents <= 0) throw new BooksError(400, 'Enter an amount above zero.');
    if (cents > open) throw new BooksError(409, `Only ${money(open)} is still owed on invoice ${inv.number}.`);
    const purpose = kind === 'credit' ? 'linehaul' : 'bad-debt';
    const [acct] = b.accountId
      ? await tx`select id, type, purpose, active from books_accounts where id = ${b.accountId} and "companyId" = ${companyId}`
      : await tx`select id, type, purpose, active from books_accounts where purpose = ${purpose} and "companyId" = ${companyId}`;
    if (!acct || !acct.active) throw new BooksError(400, 'Pick the account this goes to.');
    if (kind === 'credit' && acct.type !== 'income') throw new BooksError(400, 'A credit memo lowers revenue: pick an income account.');
    if (kind === 'write-off' && acct.type !== 'expense') throw new BooksError(400, 'A write-off is an expense: pick an expense account such as Bad debt and short pays.');
    const [ar] = await tx`select id from books_accounts where "companyId" = ${companyId} and purpose = 'ar'`;
    const adjId = id('bia');
    const dims = { truckId: inv.truckId ?? null, loadId: inv.loadId, driverId: inv.driverId ?? null };
    const label = kind === 'credit' ? `Credit memo for invoice ${inv.number}` : `Short pay written off: invoice ${inv.number}`;
    const entryId = await postIn(tx, companyId, {
      date, description: `${label}${reason ? ` · ${reason}` : ''}`, source: kind === 'credit' ? 'credit-memo' : 'write-off',
      sourceKey: `${kind === 'credit' ? 'credit' : 'writeoff'}:${adjId}`, actorId,
      lines: [
        { accountId: acct.id, amountCents: cents, memo: reason, ...dims },
        { accountId: ar.id, amountCents: -cents, memo: `Invoice ${inv.number}`, ...dims, docKey: `invoice:${inv.id}` },
      ],
    }, { closedThrough, allowControl: true });
    await tx`insert into books_invoice_adjustments (id, "companyId", "invoiceId", kind, date, "amountCents", "accountId", reason, "entryId", "createdBy")
      values (${adjId}, ${companyId}, ${inv.id}, ${kind}, ${date}, ${cents}, ${acct.id}, ${reason}, ${entryId}, ${actorId})`;
    return { id: adjId, entryId, kind, amountCents: cents, openCents: open - cents };
  });
}

export async function voidAdjustment(companyId: string, adjustmentId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [x] = await tx`select id, kind, "entryId", "voidedAt" from books_invoice_adjustments where id = ${adjustmentId} and "companyId" = ${companyId} for update`;
    if (!x) throw new BooksError(404, 'Credit memo or write-off not found.');
    if (x.voidedAt) throw new BooksError(409, 'This is already void.');
    const voidEntryId = await reverseIn(tx, companyId, x.entryId, { actorId, today, closedThrough, via: x.kind === 'credit' ? 'credit-memo' : 'write-off' });
    await tx`update books_invoice_adjustments set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${x.id}`;
    return { id: x.id, voidEntryId };
  });
}
