// Books driver money (plan 17, phase 2b): cash advances and escrow, per driver, from the ledger.
//   Every advance HaulBook records (a deduction of kind 'advance') posts its payout through the sync
//   (advance:<deduction>): Dr Driver advances / Cr the register it was paid from. The statement's advance deduction
//   credits it back. So Driver advances, per driver, is what is still to be taken back.
//   Escrow held per driver comes from settlements (deposits), escrow returns and escrow applied to charges.
// Giving an advance here adds the deduction (it lands on the driver's next statement) and records how it was paid.
import { BooksError, isDay, localDay, lockBooks } from './books';
import { sweep } from './books-sync';
import { sql } from './db';
import { addDeduction, SettleError } from './settlements';

type Tx = any;

/** The advance's payout lines (all deltas) are matched to a bank line or reconciled: its account and date are fixed. */
async function payoutLocked(tx: Tx, companyId: string, deductionId: string) {
  const [x] = await tx`select 1 from books_lines l join books_entries e on e.id = l."entryId"
    where e."companyId" = ${companyId} and e.source = 'sync' and e."sourceKey" = ${`advance:${deductionId}`}
      and (exists (select 1 from books_bank_matches m where m."lineId" = l.id) or exists (select 1 from books_reconciled r where r."lineId" = l.id)) limit 1`;
  return !!x;
}

/** Per driver: advances still to take back and escrow held (ledger), HaulBook's escrow balance, and each advance. */
export async function driverMoney(companyId: string) {
  await sweep(companyId);
  const bal = await sql`select l."driverId", a.purpose, sum(l."amountCents")::bigint as cents
    from books_lines l join books_accounts a on a.id = l."accountId"
    where l."companyId" = ${companyId} and a.purpose in ('driver-advances', 'escrow') and l."driverId" is not null group by 1, 2`;
  const escrowRecords = await sql`select "driverId", sum(amount) as total from escrow_ledger where "companyId" = ${companyId} group by 1`;
  const adv = await sql`select d.id, d."driverId", d.amount, d.note, d."createdAt", d."settlementId", s.number as "statementNumber", s.status as "statementStatus",
      f."accountId", f.date::text as "paidOn", coalesce(fa.code || ' · ' || fa.name, bank.code || ' · ' || bank.name) as "paidFrom"
    from deductions d left join settlements s on s.id = d."settlementId" left join books_advance_funding f on f."deductionId" = d.id
      left join books_accounts fa on fa.id = f."accountId"
      left join books_accounts bank on bank."companyId" = d."companyId" and bank.purpose = 'bank'
    where d."companyId" = ${companyId} and d.kind = 'advance' and d.active and d.amount > 0 order by coalesce(f.date, d."createdAt"::date) desc, d."createdAt" desc limit 500`;
  const locked = new Set<string>((await sql`select distinct substr(e."sourceKey", 9) as id from books_lines l join books_entries e on e.id = l."entryId"
    where e."companyId" = ${companyId} and e.source = 'sync' and e."sourceKey" like 'advance:%'
      and (exists (select 1 from books_bank_matches m where m."lineId" = l.id) or exists (select 1 from books_reconciled r where r."lineId" = l.id))`).map((r: any) => r.id));
  const ids = [...new Set([...bal.map((r: any) => r.driverId), ...escrowRecords.map((r: any) => r.driverId), ...adv.map((r: any) => r.driverId)])] as string[];
  if (!ids.length) return [];
  const names = new Map<string, string>((await sql`select id, name from users where id in ${sql(ids)}`).map((u: any) => [u.id, u.name]));
  return ids.map((driverId) => {
    const ledger = (p: string) => bal.filter((r: any) => r.driverId === driverId && r.purpose === p).reduce((s: number, r: any) => s + Number(r.cents), 0);
    const rec = escrowRecords.find((r: any) => r.driverId === driverId);
    return {
      driverId, name: names.get(driverId) ?? driverId,
      advancesCents: ledger('driver-advances'),
      escrowHeldCents: -ledger('escrow'),
      escrowRecordsCents: rec ? Math.round(Number(rec.total) * 100) : 0,
      advances: adv.filter((a: any) => a.driverId === driverId).map((a: any) => ({
        id: a.id, date: a.paidOn ?? localDay(a.createdAt), amountCents: Math.round(Number(a.amount) * 100), note: a.note ?? undefined,
        paidFrom: a.paidFrom, accountId: a.accountId ?? undefined, locked: locked.has(a.id),
        takenBack: a.statementStatus === 'approved' || a.statementStatus === 'paid' ? `Statement #${a.statementNumber}` : undefined,
      })),
    };
  }).sort((a, b) => b.advancesCents + b.escrowHeldCents - (a.advancesCents + a.escrowHeldCents) || a.name.localeCompare(b.name));
}

async function registerOf(tx: Tx, companyId: string, accountId: string | undefined) {
  if (!accountId) return null;
  const [a] = await tx`select id, register, active from books_accounts where id = ${accountId} and "companyId" = ${companyId}`;
  if (!a || !a.register) throw new BooksError(400, 'Pick the bank account or card the advance was paid from.');
  if (!a.active) throw new BooksError(422, 'That bank account or card is turned off.');
  return a.id as string;
}

/** Set (or record) how an advance was paid, then bring the ledger in line. */
async function setFunding(companyId: string, deductionId: string, accountId: string | null, date: string | null) {
  await sql.begin(async (tx: Tx) => {
    await lockBooks(tx, companyId);
    if (await payoutLocked(tx, companyId, deductionId)) throw new BooksError(409, 'This advance is matched to a bank line or reconciled. Undo that first.');
    await tx`insert into books_advance_funding ("deductionId", "companyId", "accountId", date) values (${deductionId}, ${companyId}, ${accountId}, ${date})
      on conflict ("deductionId") do update set "accountId" = excluded."accountId", date = excluded.date`;
  });
  await sweep(companyId);
}

export interface AdvanceIn { driverId?: string; amount?: number; note?: string; accountId?: string; date?: string }

/** Give a driver a cash advance: the deduction (taken back on the next statement) and the payout. */
export async function giveAdvance(companyId: string, b: AdvanceIn) {
  if (b.date !== undefined && b.date !== null && b.date !== '' && !isDay(b.date)) throw new BooksError(400, 'Pick a valid date.');
  const accountId = await registerOf(sql, companyId, b.accountId);
  let d: any;
  try {
    d = await addDeduction(companyId, String(b.driverId ?? ''), { kind: 'advance', amount: b.amount, note: b.note });
  } catch (e) {
    if (e instanceof SettleError) throw new BooksError(e.status as 404 | 409 | 422, e.message);
    throw e;
  }
  await setFunding(companyId, d.id, accountId, isDay(b.date) ? b.date : null);
  return { id: d.id, driverId: d.driverId, amountCents: Math.round(Number(d.amount) * 100) };
}

/** Change the register an advance was paid from, or the day it was paid. */
export async function updateAdvance(companyId: string, deductionId: string, b: { accountId?: string | null; date?: string | null }) {
  const [d] = await sql`select d.id, d.kind, d.active, f."accountId", f.date::text as date from deductions d left join books_advance_funding f on f."deductionId" = d.id
    where d.id = ${deductionId} and d."companyId" = ${companyId}`;
  if (!d || d.kind !== 'advance' || !d.active) throw new BooksError(404, 'Advance not found.');
  if (b.date !== undefined && b.date !== null && b.date !== '' && !isDay(b.date)) throw new BooksError(400, 'Pick a valid date.');
  const accountId = b.accountId === undefined ? d.accountId ?? null : await registerOf(sql, companyId, b.accountId ?? undefined);
  const date = b.date === undefined ? d.date ?? null : isDay(b.date) ? b.date : null;
  await setFunding(companyId, deductionId, accountId, date);
  return { id: deductionId, accountId, date };
}
