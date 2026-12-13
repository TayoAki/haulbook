// Books payables (plan 17, phase 2b): vendors, bills and bill payments, A/P aging. Ported from MCPBooks' bills and
// bill payments (documents.js / payments.js), trimmed to what a carrier needs.
//   A bill: Dr each line (any account but a control or register account) / Cr Accounts payable, source 'bill'.
//   A payment: Dr Accounts payable per bill paid / Cr the bank or card it came from, source 'bill-payment'.
// Payable lines carry docKey bill:<id>, so each bill's open balance and the cash-basis reports can follow it.
// Voiding is a reversal: a bill only while nothing is paid on it, a payment unless it is matched to a bank line or
// reconciled (reverseIn refuses those).
import { BooksError, CONTROL, isDay, lockBooks, postIn, reverseIn, toCents } from './books';
import { id, json, sql } from './db';

type Tx = any;

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const money = (c: number) => `$${(c / 100).toFixed(2)}`;

async function apAccount(tx: Tx, companyId: string): Promise<string> {
  const [a] = await tx`select id from books_accounts where "companyId" = ${companyId} and purpose = 'ap'`;
  if (!a) throw new BooksError(409, 'Books are not set up for this company yet.');
  return a.id;
}

// ---------------------------------------------------------------- vendors

/** Find a vendor by name (any case), or add it. */
async function vendorIn(tx: Tx, companyId: string, b: { vendorId?: string; vendor?: string; termsDays?: number }) {
  if (b.vendorId) {
    const [v] = await tx`select id, name, "termsDays" from books_vendors where id = ${b.vendorId} and "companyId" = ${companyId}`;
    if (!v) throw new BooksError(404, 'Vendor not found.');
    return v as { id: string; name: string; termsDays: number | null };
  }
  const name = (b.vendor ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (!name) throw new BooksError(400, 'Who is the bill from?');
  const [v] = await tx`select id, name, "termsDays" from books_vendors where "companyId" = ${companyId} and lower(name) = lower(${name})`;
  if (v) return v as { id: string; name: string; termsDays: number | null };
  const terms = termsOf(b.termsDays);
  const vid = id('bv');
  await tx`insert into books_vendors (id, "companyId", name, "termsDays") values (${vid}, ${companyId}, ${name}, ${terms})`;
  return { id: vid, name, termsDays: terms };
}

function termsOf(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 365) throw new BooksError(400, 'Terms are a number of days, 0 to 365.');
  return n;
}

/** Vendors with what is still owed to each. */
export async function listVendors(companyId: string) {
  const rs = await sql`select v.id, v.name, v."termsDays", v.active, v."is1099", v."w9OnFile",
      coalesce((select sum(b."totalCents" - coalesce((select sum(a."amountCents") from books_bill_applications a join books_bill_payments p on p.id = a."paymentId"
        where a."billId" = b.id and p."voidedAt" is null), 0)) from books_bills b where b."vendorId" = v.id and b."voidedAt" is null), 0)::bigint as owed
    from books_vendors v where v."companyId" = ${companyId} order by lower(v.name)`;
  return rs.map((r: any) => ({ id: r.id, name: r.name, termsDays: r.termsDays ?? null, active: r.active, is1099: !!r.is1099, w9OnFile: !!r.w9OnFile, owedCents: Number(r.owed) }));
}

export async function updateVendor(companyId: string, vendorId: string, b: { name?: string; termsDays?: number | null; active?: boolean; is1099?: boolean; w9OnFile?: boolean }) {
  const [v] = await sql`select id from books_vendors where id = ${vendorId} and "companyId" = ${companyId}`;
  if (!v) throw new BooksError(404, 'Vendor not found.');
  if (b.name !== undefined) {
    const name = b.name.trim().replace(/\s+/g, ' ');
    if (!name || name.length > 120) throw new BooksError(400, 'Give the vendor a name (up to 120 characters).');
    const [dup] = await sql`select 1 from books_vendors where "companyId" = ${companyId} and lower(name) = lower(${name}) and id <> ${vendorId}`;
    if (dup) throw new BooksError(409, `There is already a vendor called ${name}.`);
    await sql`update books_vendors set name = ${name} where id = ${vendorId}`;
  }
  if (b.termsDays !== undefined) await sql`update books_vendors set "termsDays" = ${termsOf(b.termsDays)} where id = ${vendorId}`;
  if (b.active !== undefined) await sql`update books_vendors set active = ${b.active === true} where id = ${vendorId}`;
  // 1099 (phase 3): whether the vendor gets a 1099-NEC, and whether their W-9 is on file. TINs are not stored.
  if (b.is1099 !== undefined) await sql`update books_vendors set "is1099" = ${b.is1099 === true} where id = ${vendorId}`;
  if (b.w9OnFile !== undefined) await sql`update books_vendors set "w9OnFile" = ${b.w9OnFile === true} where id = ${vendorId}`;
  return { ok: true };
}

// ---------------------------------------------------------------- bills

export interface BillLineIn { accountId?: string; amount?: number; memo?: string; truckId?: string; loadId?: string; driverId?: string }
export interface BillIn { vendorId?: string; vendor?: string; termsDays?: number; number?: string; date?: string; dueDate?: string; memo?: string; lines?: BillLineIn[] }

export async function createBill(companyId: string, b: BillIn, actorId: string) {
  if (!isDay(b.date)) throw new BooksError(400, 'Pick the bill date.');
  if (b.dueDate !== undefined && b.dueDate !== null && b.dueDate !== '' && !isDay(b.dueDate)) throw new BooksError(400, 'Pick a valid due date.');
  if (!Array.isArray(b.lines) || !b.lines.length) throw new BooksError(400, 'Add what the bill is for.');
  if (b.lines.length > 50) throw new BooksError(400, 'Up to 50 lines per bill.');
  const lines = b.lines.map((l) => {
    const cents = toCents(l.amount ?? 0);
    if (!l.accountId) throw new BooksError(400, 'Pick an account for every line.');
    if (cents <= 0) throw new BooksError(400, 'Every line needs an amount above zero.');
    return { accountId: l.accountId, amountCents: cents, memo: (l.memo ?? '').trim().slice(0, 200), truckId: l.truckId || null, loadId: l.loadId || null, driverId: l.driverId || null };
  });
  const totalCents = lines.reduce((s, l) => s + l.amountCents, 0);
  const number = (b.number ?? '').trim().slice(0, 60);
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const vendor = await vendorIn(tx, companyId, b);
    const dueDate = isDay(b.dueDate) ? b.dueDate : addDays(b.date!, vendor.termsDays ?? 0);
    if (dueDate < b.date!) throw new BooksError(400, 'The due date is before the bill date.');
    if (number) {
      const [dup] = await tx`select 1 from books_bills where "companyId" = ${companyId} and "vendorId" = ${vendor.id} and lower(number) = lower(${number}) and "voidedAt" is null`;
      if (dup) throw new BooksError(409, `Bill ${number} from ${vendor.name} is already entered.`);
    }
    const accts = await tx`select id, purpose, register, active from books_accounts where "companyId" = ${companyId} and id in ${tx([...new Set(lines.map((l) => l.accountId))])}`;
    if (accts.length !== new Set(lines.map((l) => l.accountId)).size) throw new BooksError(400, 'An account on this bill does not exist.');
    if (accts.some((a: any) => a.purpose && CONTROL.has(a.purpose))) throw new BooksError(422, 'HaulBook keeps receivables, payables, driver pay, advances and escrow. Pick an expense or asset account.');
    if (accts.some((a: any) => a.register)) throw new BooksError(422, 'A bill line can’t go to a bank account or card. Pay the bill from it instead.');
    if (accts.some((a: any) => !a.active)) throw new BooksError(422, 'An account on this bill is turned off.');
    const billId = id('bb');
    const ap = await apAccount(tx, companyId);
    const label = `${vendor.name}${number ? ` bill ${number}` : ' bill'}`;
    const entryId = await postIn(tx, companyId, {
      date: b.date!, description: `${label}${b.memo?.trim() ? ` · ${b.memo.trim()}` : ''}`, source: 'bill', sourceKey: `bill:${billId}`, actorId,
      lines: [...lines, { accountId: ap, amountCents: -totalCents, memo: vendor.name, docKey: `bill:${billId}` }],
    }, { closedThrough, allowControl: true });
    await tx`insert into books_bills (id, "companyId", "vendorId", number, date, "dueDate", "totalCents", lines, memo, "entryId", "createdBy")
      values (${billId}, ${companyId}, ${vendor.id}, ${number}, ${b.date}, ${dueDate}, ${totalCents}, ${json(lines)}::jsonb, ${(b.memo ?? '').trim().slice(0, 300)}, ${entryId}, ${actorId})`;
    return { id: billId, entryId, vendorId: vendor.id, totalCents, dueDate };
  });
}

/**
 * A bill still open in QuickBooks at the cutover (phase 4): Dr Opening balance equity / Cr Accounts payable, dated
 * the cutover day, keeping the bill's number and due date, so it is paid in Books like any bill.
 */
export async function openingBillIn(tx: Tx, companyId: string, closedThrough: string | null, b: { vendor: string; number?: string; date?: string; dueDate?: string; cents: number }, day: string, actorId: string) {
  if (!Number.isSafeInteger(b.cents) || b.cents <= 0) throw new BooksError(400, 'An open bill needs an amount above zero.');
  const vendor = await vendorIn(tx, companyId, { vendor: b.vendor });
  const number = (b.number ?? '').trim().slice(0, 60);
  if (number) {
    const [dup] = await tx`select 1 from books_bills where "companyId" = ${companyId} and "vendorId" = ${vendor.id} and lower(number) = lower(${number}) and "voidedAt" is null`;
    if (dup) throw new BooksError(409, `Bill ${number} from ${vendor.name} is already in Books.`);
  }
  const billId = id('bb');
  const [opening] = await tx`select id from books_accounts where "companyId" = ${companyId} and purpose = 'opening'`;
  const ap = await apAccount(tx, companyId);
  const memo = `From QuickBooks${b.date ? `, dated ${b.date}` : ''}`;
  const entryId = await postIn(tx, companyId, {
    date: day, description: `${vendor.name}${number ? ` bill ${number}` : ' bill'} (from QuickBooks)`, source: 'bill', sourceKey: `bill:${billId}`, actorId,
    lines: [{ accountId: opening.id, amountCents: b.cents, memo }, { accountId: ap, amountCents: -b.cents, memo: vendor.name, docKey: `bill:${billId}` }],
  }, { closedThrough, allowControl: true });
  const lines = [{ accountId: opening.id, amountCents: b.cents, memo }];
  await tx`insert into books_bills (id, "companyId", "vendorId", number, date, "dueDate", "totalCents", lines, memo, "entryId", "createdBy")
    values (${billId}, ${companyId}, ${vendor.id}, ${number}, ${day}, ${isDay(b.dueDate) ? b.dueDate : day}, ${b.cents}, ${json(lines)}::jsonb, ${memo}, ${entryId}, ${actorId})`;
  return billId;
}

const paidOf = (tx: Tx, billIds: string[]) => (billIds.length ? tx`select a."billId", sum(a."amountCents")::bigint as paid from books_bill_applications a
  join books_bill_payments p on p.id = a."paymentId" where a."billId" in ${tx(billIds)} and p."voidedAt" is null group by 1` : Promise.resolve([]));

/** Bills, newest first. status: open (something still owed), paid, void, or all. */
export async function listBills(companyId: string, q: { status?: string; vendorId?: string; today: string }) {
  const rs = await sql`select b.id, b."vendorId", v.name as vendor, b.number, b.date::text as date, b."dueDate"::text as "dueDate", b."totalCents"::bigint as total,
      b.lines, b.memo, b."entryId", b."voidedAt"
    from books_bills b join books_vendors v on v.id = b."vendorId"
    where b."companyId" = ${companyId} and (${q.vendorId ?? null}::text is null or b."vendorId" = ${q.vendorId ?? null})
    order by b.date desc, b."createdAt" desc limit 500`;
  const paid = new Map<string, number>((await paidOf(sql, rs.map((r: any) => r.id))).map((r: any) => [r.billId, Number(r.paid)]));
  const names = new Map<string, { code: string; name: string }>(
    (await sql`select id, code, name from books_accounts where "companyId" = ${companyId}`).map((a: any) => [a.id, { code: a.code, name: a.name }]));
  const out = rs.map((r: any) => {
    const total = Number(r.total), paidCents = paid.get(r.id) ?? 0, open = r.voidedAt ? 0 : total - paidCents;
    const status = r.voidedAt ? 'void' : open <= 0 ? 'paid' : paidCents > 0 ? 'partial' : 'open';
    const lines = (typeof r.lines === 'string' ? JSON.parse(r.lines) : r.lines) as any[];
    return {
      id: r.id, vendorId: r.vendorId, vendor: r.vendor, number: r.number || undefined, date: r.date, dueDate: r.dueDate, totalCents: total,
      paidCents, openCents: open, status, daysPastDue: open > 0 ? Math.max(0, daysBetween(r.dueDate, q.today)) : 0,
      memo: r.memo || undefined, entryId: r.entryId,
      lines: lines.map((l) => ({ ...l, code: names.get(l.accountId)?.code, name: names.get(l.accountId)?.name })),
    };
  });
  if (q.status === 'open') return out.filter((b: any) => b.openCents > 0);
  if (q.status && q.status !== 'all') return out.filter((b: any) => b.status === q.status);
  return out;
}

/** Void a bill nothing has been paid on: a reversal, dated today or the first open day. */
export async function voidBill(companyId: string, billId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [b] = await tx`select id, "entryId", "voidedAt" from books_bills where id = ${billId} and "companyId" = ${companyId} for update`;
    if (!b) throw new BooksError(404, 'Bill not found.');
    if (b.voidedAt) throw new BooksError(409, 'This bill is already void.');
    const [p] = await paidOf(tx, [b.id]);
    if (p && Number(p.paid) > 0) throw new BooksError(409, 'A payment is applied to this bill. Void the payment first.');
    const voidEntryId = await reverseIn(tx, companyId, b.entryId, { actorId, today, closedThrough, via: 'bill' });
    await tx`update books_bills set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${b.id}`;
    return { id: b.id, voidEntryId };
  });
}

// ---------------------------------------------------------------- bill payments

export interface PaymentIn { vendorId?: string; date?: string; fundingAccountId?: string; reference?: string; memo?: string; bills?: { billId?: string; amount?: number }[] }

/**
 * Pay one vendor's bills from a bank or card register, inside a transaction that holds the lock. Each bill gets its
 * own payable line; the register is credited the total. Returns the payment and its register line.
 */
export async function payBillsIn(tx: Tx, companyId: string, closedThrough: string | null, b: PaymentIn, actorId: string) {
  if (!isDay(b.date)) throw new BooksError(400, 'Pick the date it was paid.');
  if (!Array.isArray(b.bills) || !b.bills.length) throw new BooksError(400, 'Pick the bills this pays.');
  if (b.bills.length > 50) throw new BooksError(400, 'Up to 50 bills per payment.');
  const asks = b.bills.map((x) => ({ billId: String(x.billId ?? ''), cents: toCents(x.amount ?? 0) }));
  if (asks.some((x) => !x.billId || x.cents <= 0)) throw new BooksError(400, 'Every bill paid needs an amount above zero.');
  if (new Set(asks.map((x) => x.billId)).size !== asks.length) throw new BooksError(400, 'A bill is listed twice.');
  const [fund] = await tx`select id, register, active, name from books_accounts where id = ${b.fundingAccountId ?? ''} and "companyId" = ${companyId}`;
  if (!fund || !fund.register) throw new BooksError(400, 'Pick the bank account or card it was paid from.');
  if (!fund.active) throw new BooksError(422, 'That bank account or card is turned off.');
  const bills = await tx`select b.id, b."vendorId", b.number, b."totalCents"::bigint as total, b."voidedAt", b.date::text as date, v.name as vendor
    from books_bills b join books_vendors v on v.id = b."vendorId" where b."companyId" = ${companyId} and b.id in ${tx(asks.map((x) => x.billId))} for update of b`;
  if (bills.length !== asks.length) throw new BooksError(404, 'A bill on this payment was not found.');
  const vendorIds = new Set(bills.map((x: any) => x.vendorId));
  if (vendorIds.size > 1) throw new BooksError(400, 'A payment pays one vendor. Pay each vendor separately.');
  const vendorId = bills[0].vendorId as string;
  if (b.vendorId && b.vendorId !== vendorId) throw new BooksError(400, 'Those bills are from another vendor.');
  const paid = new Map<string, number>((await paidOf(tx, asks.map((x) => x.billId))).map((r: any) => [r.billId, Number(r.paid)]));
  const byId = new Map<string, any>(bills.map((x: any) => [x.id, x]));
  for (const a of asks) {
    const bill = byId.get(a.billId);
    if (bill.voidedAt) throw new BooksError(409, `Bill ${bill.number || ''} is void.`.replace('  ', ' '));
    const open = Number(bill.total) - (paid.get(a.billId) ?? 0);
    if (a.cents > open) throw new BooksError(409, `Only ${money(open)} is still owed on ${bill.number ? `bill ${bill.number}` : 'that bill'}.`);
  }
  const totalCents = asks.reduce((s, a) => s + a.cents, 0);
  const vendor = bills[0].vendor as string;
  const ap = await apAccount(tx, companyId);
  const paymentId = id('bp');
  const reference = (b.reference ?? '').trim().slice(0, 60);
  const entryId = await postIn(tx, companyId, {
    date: b.date!, description: `Paid ${vendor}${reference ? ` · ${reference}` : ''}`, source: 'bill-payment', sourceKey: `billpay:${paymentId}`, actorId,
    lines: [
      ...asks.map((a) => ({ accountId: ap, amountCents: a.cents, memo: byId.get(a.billId).number ? `Bill ${byId.get(a.billId).number}` : 'Bill', docKey: `bill:${a.billId}` })),
      { accountId: fund.id, amountCents: -totalCents, memo: vendor },
    ],
  }, { closedThrough, allowControl: true });
  await tx`insert into books_bill_payments (id, "companyId", "vendorId", date, "fundingAccountId", "totalCents", reference, memo, "entryId", "createdBy")
    values (${paymentId}, ${companyId}, ${vendorId}, ${b.date}, ${fund.id}, ${totalCents}, ${reference}, ${(b.memo ?? '').trim().slice(0, 300)}, ${entryId}, ${actorId})`;
  for (const a of asks) {
    await tx`insert into books_bill_applications ("paymentId", "billId", "companyId", "amountCents") values (${paymentId}, ${a.billId}, ${companyId}, ${a.cents})`;
  }
  const [reg] = await tx`select id from books_lines where "entryId" = ${entryId} and "accountId" = ${fund.id}`;
  return { id: paymentId, entryId, totalCents, registerLineId: reg.id as string };
}

export async function payBills(companyId: string, b: PaymentIn, actorId: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const { registerLineId: _, ...out } = await payBillsIn(tx, companyId, closedThrough, b, actorId);
    return out;
  });
}

export async function listPayments(companyId: string, q: { vendorId?: string }) {
  const rs = await sql`select p.id, p."vendorId", v.name as vendor, p.date::text as date, p."fundingAccountId", f.name as "fundingName", p."totalCents"::bigint as total,
      p.reference, p.memo, p."entryId", p."voidedAt"
    from books_bill_payments p join books_vendors v on v.id = p."vendorId" join books_accounts f on f.id = p."fundingAccountId"
    where p."companyId" = ${companyId} and (${q.vendorId ?? null}::text is null or p."vendorId" = ${q.vendorId ?? null})
    order by p.date desc, p."createdAt" desc limit 500`;
  const apps = rs.length ? await sql`select a."paymentId", a."billId", a."amountCents"::bigint as cents, b.number from books_bill_applications a
    join books_bills b on b.id = a."billId" where a."paymentId" in ${sql(rs.map((r: any) => r.id))}` : [];
  return rs.map((r: any) => ({
    id: r.id, vendorId: r.vendorId, vendor: r.vendor, date: r.date, fundingAccountId: r.fundingAccountId, fundingName: r.fundingName,
    totalCents: Number(r.total), reference: r.reference || undefined, memo: r.memo || undefined, entryId: r.entryId, voided: !!r.voidedAt,
    bills: apps.filter((a: any) => a.paymentId === r.id).map((a: any) => ({ billId: a.billId, number: a.number || undefined, amountCents: Number(a.cents) })),
  }));
}

/** Void a payment: its bills are open again. Refused while it is matched to a bank line or reconciled. */
export async function voidPayment(companyId: string, paymentId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [p] = await tx`select id, "entryId", "voidedAt" from books_bill_payments where id = ${paymentId} and "companyId" = ${companyId} for update`;
    if (!p) throw new BooksError(404, 'Payment not found.');
    if (p.voidedAt) throw new BooksError(409, 'This payment is already void.');
    const voidEntryId = await reverseIn(tx, companyId, p.entryId, { actorId, today, closedThrough, via: 'bill-payment' });
    await tx`update books_bill_payments set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${p.id}`;
    return { id: p.id, voidEntryId };
  });
}

// ---------------------------------------------------------------- aging and the check

export const BUCKETS = ['current', '1-30', '31-60', '61-90', '90+'] as const;
const bucketOf = (late: number) => (late <= 0 ? 'current' : late <= 30 ? '1-30' : late <= 60 ? '31-60' : late <= 90 ? '61-90' : '90+');

/**
 * What is owed to vendors on a day: bills dated on or before it, less payments dated on or before it (void ones never
 * count), by vendor, in buckets of days past due.
 */
export async function apAging(companyId: string, asOf: string) {
  if (!isDay(asOf)) throw new BooksError(400, 'Dates are YYYY-MM-DD.');
  const rs = await sql`select b.id, b."vendorId", v.name as vendor, b.number, b.date::text as date, b."dueDate"::text as "dueDate", b."totalCents"::bigint as total,
      coalesce((select sum(a."amountCents") from books_bill_applications a join books_bill_payments p on p.id = a."paymentId"
        where a."billId" = b.id and p."voidedAt" is null and p.date <= ${asOf}::date), 0)::bigint as paid
    from books_bills b join books_vendors v on v.id = b."vendorId"
    where b."companyId" = ${companyId} and b."voidedAt" is null and b.date <= ${asOf}::date order by b."dueDate", b.date`;
  const vendors = new Map<string, { vendorId: string; vendor: string; buckets: Record<string, number>; totalCents: number; bills: any[] }>();
  const totals: Record<string, number> = Object.fromEntries(BUCKETS.map((k) => [k, 0]));
  for (const r of rs) {
    const open = Number(r.total) - Number(r.paid);
    if (open <= 0) continue;
    const late = daysBetween(r.dueDate, asOf), bucket = bucketOf(late);
    const v = vendors.get(r.vendorId) ?? { vendorId: r.vendorId, vendor: r.vendor, buckets: Object.fromEntries(BUCKETS.map((k) => [k, 0])), totalCents: 0, bills: [] as any[] };
    v.buckets[bucket] += open;
    v.totalCents += open;
    totals[bucket] += open;
    v.bills.push({ id: r.id, number: r.number || undefined, date: r.date, dueDate: r.dueDate, openCents: open, daysPastDue: Math.max(0, late), bucket });
    vendors.set(r.vendorId, v);
  }
  const list = [...vendors.values()].sort((a, b) => b.totalCents - a.totalCents);
  return { asOf, buckets: totals, totalCents: list.reduce((s, v) => s + v.totalCents, 0), vendors: list };
}

/** All open bill balances (for Books Check: Accounts payable should equal this, as a credit). */
export async function openBillsCents(companyId: string) {
  const [r] = await sql`select coalesce(sum(b."totalCents"), 0)::bigint as total,
      coalesce((select sum(a."amountCents") from books_bill_applications a join books_bill_payments p on p.id = a."paymentId" join books_bills x on x.id = a."billId"
        where a."companyId" = ${companyId} and p."voidedAt" is null and x."voidedAt" is null), 0)::bigint as paid
    from books_bills b where b."companyId" = ${companyId} and b."voidedAt" is null`;
  return Number(r.total) - Number(r.paid);
}
