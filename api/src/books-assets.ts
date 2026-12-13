// Books fixed assets (plan 17, phase 3): trucks, trailers and other equipment, ported from MCPBooks assets.js.
//   Buying posts Dr Trucks and trailers / Cr how it was paid: a register, a new loan (any down payment from a
//   register), owner equity, or, for an asset owned before Books, Accumulated depreciation (its prior depreciation)
//   and Opening balance equity.
//   Depreciation posts itself through the sync, one entry per asset per month (books-sync.ts), from the schedule in
//   books-depreciation.ts, tagged with the asset's truck so profit by truck includes it.
//   Selling posts Dr Accumulated depreciation (what the schedule posted before the sale month), Dr the register
//   (proceeds) / Cr the cost, with the difference to Gain or loss on equipment sold. Depreciation stops at the sale
//   month. A sale can be undone; a purchase can be voided only while it is not sold.
import { BooksError, isDay, lockBooks, postIn, reverseIn, toCents } from './books';
import { assetRowOf, lifeOf, METHODS, postedMonths, schedule, scheduledThrough, depreciable, termsOf as terms, type AssetRow, type AssetTerms, type Method } from './books-depreciation';
import { insertLoan, loanTerms, truckOf, type LoanTerms } from './books-loans';
import { sweep } from './books-sync';
import { id, sql } from './db';

type Tx = any;
const money = (c: number) => `$${(c / 100).toFixed(2)}`;

export async function assetRows(companyId: string): Promise<AssetRow[]> {
  return (await sql`select *, "acquiredOn"::text as "acquiredDay", "openingDate"::text as "openingDay", "disposedOn"::text as "disposedDay"
    from books_assets where "companyId" = ${companyId} order by "acquiredOn", "createdAt"`).map(assetRowOf);
}

async function account(tx: Tx, companyId: string, purpose: string) {
  const [a] = await tx`select id from books_accounts where "companyId" = ${companyId} and purpose = ${purpose}`;
  if (!a) throw new BooksError(409, 'Books are not set up for this company yet.');
  return a.id as string;
}

async function registerAcct(tx: Tx, companyId: string, accountId: string | undefined, what: string) {
  const [f] = await tx`select id, register, active from books_accounts where id = ${accountId ?? ''} and "companyId" = ${companyId}`;
  if (!f || !f.register || !f.active) throw new BooksError(400, what);
  return f.id as string;
}

function methodTerms(b: { method?: string; lifeMonths?: number; salvage?: number; cost: number; acquiredOn: string }) {
  const method = (b.method ?? 'straight-line') as Method;
  if (!METHODS.includes(method)) throw new BooksError(400, 'Pick a depreciation method: straight-line, double-declining, or MACRS 3, 5 or 7 years.');
  const macrs = method.startsWith('macrs');
  const salvageCents = macrs ? 0 : toCents(b.salvage ?? 0);
  if (salvageCents < 0 || salvageCents >= b.cost) throw new BooksError(400, 'Salvage value is less than the cost.');
  const lifeMonths = macrs ? lifeOf({ acquiredOn: b.acquiredOn, method, lifeMonths: 0 }) : Number(b.lifeMonths);
  if (!Number.isInteger(lifeMonths) || lifeMonths < 1 || lifeMonths > 600) throw new BooksError(400, 'Useful life is 1 to 600 months.');
  return { method, salvageCents, lifeMonths };
}

export interface AssetIn {
  name?: string; kind?: string; truckId?: string; acquiredOn?: string; cost?: number; salvage?: number; method?: string; lifeMonths?: number;
  funding?: string; fundingAccountId?: string; loan?: LoanTerms; openingDate?: string; prior?: number;
}

export async function createAsset(companyId: string, b: AssetIn, actorId: string, today: string) {
  const name = (b.name ?? '').trim().slice(0, 120);
  if (!name) throw new BooksError(400, 'Name the truck or trailer.');
  const kind = b.kind === 'trailer' ? 'trailer' : b.kind === 'other' ? 'other' : 'truck';
  if (!isDay(b.acquiredOn)) throw new BooksError(400, 'Pick the day it was bought.');
  if (b.acquiredOn > today) throw new BooksError(400, 'The purchase date is in the future.');
  const costCents = toCents(b.cost ?? 0);
  if (costCents <= 0) throw new BooksError(400, 'Enter what it cost.');
  const m = methodTerms({ ...b, cost: costCents, acquiredOn: b.acquiredOn });
  const funding = ['paid', 'loan', 'owner', 'opening'].includes(b.funding ?? '') ? b.funding! : null;
  if (!funding) throw new BooksError(400, 'Say how it was paid for: from a bank account or card, with a loan, by the owner, or owned before Books.');
  let openingDate: string | null = null, priorCents = 0;
  const base: AssetTerms = { acquiredOn: b.acquiredOn, costCents, ...m };
  if (funding === 'opening') {
    if (!isDay(b.openingDate)) throw new BooksError(400, 'Pick the day Books starts for this asset (its opening date).');
    if (b.openingDate < b.acquiredOn || b.openingDate > today) throw new BooksError(400, 'The opening date is between the purchase date and today.');
    openingDate = b.openingDate;
    priorCents = b.prior === undefined || b.prior === null || String(b.prior) === '' ? scheduledThrough(base, openingDate) : toCents(b.prior);
    if (priorCents < 0 || priorCents > depreciable(base)) throw new BooksError(400, `Depreciation before the opening date is 0 to ${money(depreciable(base))}.`);
  }
  const assetId = id('bfa');
  const posted = await sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const truckId = kind === 'truck' ? await truckOf(tx, companyId, b.truckId) : null;
    const equipment = await account(tx, companyId, 'equipment');
    const dims = { truckId };
    const lines: { accountId: string; amountCents: number; memo?: string; truckId?: string | null }[] = [{ accountId: equipment, amountCents: costCents, memo: name, ...dims }];
    let loan: ReturnType<typeof loanTerms> | null = null;
    if (funding === 'paid') {
      lines.push({ accountId: await registerAcct(tx, companyId, b.fundingAccountId, 'Pick the bank account or card it was paid from.'), amountCents: -costCents, memo: name });
    } else if (funding === 'loan') {
      loan = loanTerms(b.loan ?? {}, b.acquiredOn!);
      if (loan.principalCents > costCents) throw new BooksError(400, 'The loan is more than the cost.');
      lines.push({ accountId: await account(tx, companyId, 'equipment-loans'), amountCents: -loan.principalCents, memo: loan.lender, ...dims });
      const down = costCents - loan.principalCents;
      if (down) lines.push({ accountId: await registerAcct(tx, companyId, b.fundingAccountId, 'Pick the bank account the down payment came from.'), amountCents: -down, memo: 'Down payment' });
    } else if (funding === 'owner') {
      lines.push({ accountId: await account(tx, companyId, 'equity'), amountCents: -costCents, memo: 'Put in by the owner' });
    } else {
      if (priorCents) lines.push({ accountId: await account(tx, companyId, 'accumulated-depreciation'), amountCents: -priorCents, memo: 'Depreciation before Books', ...dims });
      lines.push({ accountId: await account(tx, companyId, 'opening'), amountCents: -(costCents - priorCents), memo: name });
    }
    const entryId = await postIn(tx, companyId, {
      date: openingDate ?? b.acquiredOn!, description: `${funding === 'opening' ? 'Opening asset' : 'Bought'} · ${name}`, source: 'asset', sourceKey: `asset:${assetId}`, actorId, lines,
    }, { closedThrough, allowControl: true });
    const loanId = loan ? await insertLoan(tx, companyId, loan, { startDate: b.acquiredOn!, funding: 'asset', assetId, truckId, entryId, actorId }) : null;
    await tx`insert into books_assets (id, "companyId", name, kind, "truckId", "acquiredOn", "costCents", "salvageCents", method, "lifeMonths", "openingDate", "priorCents", "entryId", "loanId", "createdBy")
      values (${assetId}, ${companyId}, ${name}, ${kind}, ${truckId}, ${b.acquiredOn}, ${costCents}, ${m.salvageCents}, ${m.method}, ${m.lifeMonths}, ${openingDate}, ${priorCents}, ${entryId}, ${loanId}, ${actorId})`;
    return { id: assetId, entryId, loanId };
  });
  await sweep(companyId);
  return posted;
}

async function assetRow(tx: Tx, companyId: string, assetId: string) {
  const [r] = await tx`select *, "acquiredOn"::text as "acquiredDay", "openingDate"::text as "openingDay", "disposedOn"::text as "disposedDay"
    from books_assets where id = ${assetId} and "companyId" = ${companyId} for update`;
  if (!r) throw new BooksError(404, 'Asset not found.');
  return assetRowOf(r);
}

/** Rename, relink, or change how it depreciates (not once sold). The sync posts the difference. */
export async function updateAsset(companyId: string, assetId: string, b: { name?: string; truckId?: string | null; method?: string; lifeMonths?: number; salvage?: number }) {
  await sql.begin(async (tx: Tx) => {
    await lockBooks(tx, companyId);
    const a = await assetRow(tx, companyId, assetId);
    if (a.voided) throw new BooksError(409, 'This asset is void.');
    if (b.name !== undefined) {
      const name = b.name.trim().slice(0, 120);
      if (!name) throw new BooksError(400, 'Name the truck or trailer.');
      await tx`update books_assets set name = ${name} where id = ${a.id}`;
    }
    if (b.truckId !== undefined) {
      if (a.kind !== 'truck') throw new BooksError(400, 'Only a truck links to a HaulBook truck.');
      if ((await tx`select 1 from books_entries e join books_lines l on l."entryId" = e.id where e."sourceKey" like ${`depreciation:${a.id}:%`} limit 1`).length || a.disposedOn) {
        throw new BooksError(409, 'Depreciation is already posted for this asset, tagged with its truck. The link can’t change now.');
      }
      await tx`update books_assets set "truckId" = ${await truckOf(tx, companyId, b.truckId)} where id = ${a.id}`;
    }
    if (b.method !== undefined || b.lifeMonths !== undefined || b.salvage !== undefined) {
      if (a.disposedOn) throw new BooksError(409, 'This asset is sold. Undo the sale to change its depreciation.');
      const m = methodTerms({ method: b.method ?? a.method, lifeMonths: b.lifeMonths ?? a.lifeMonths, salvage: b.salvage ?? a.salvageCents / 100, cost: a.costCents, acquiredOn: a.acquiredOn });
      if (a.openingDate && a.priorCents > depreciable({ ...terms(a), ...m })) throw new BooksError(400, 'That leaves less to depreciate than was depreciated before Books.');
      await tx`update books_assets set method = ${m.method}, "lifeMonths" = ${m.lifeMonths}, "salvageCents" = ${m.salvageCents} where id = ${a.id}`;
    }
  });
  await sweep(companyId);
  return { id: assetId };
}

/** Sell or scrap: depreciation through the month before, then the disposal entry. */
export async function disposeAsset(companyId: string, assetId: string, b: { date?: string; proceeds?: number; fundingAccountId?: string }, actorId: string, today: string) {
  if (!isDay(b.date)) throw new BooksError(400, 'Pick the day it was sold or scrapped.');
  if (b.date > today) throw new BooksError(400, 'That day is in the future.');
  const proceedsCents = toCents(b.proceeds ?? 0);
  if (proceedsCents < 0) throw new BooksError(400, 'Proceeds can’t be negative.');
  await sweep(companyId);
  const out = await sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const a = await assetRow(tx, companyId, assetId);
    if (a.voided) throw new BooksError(409, 'This asset is void.');
    if (a.disposedOn) throw new BooksError(409, `Already sold on ${a.disposedOn}.`);
    if (b.date! < (a.openingDate ?? a.acquiredOn)) throw new BooksError(400, 'That is before it was on the books.');
    const sold = { ...a, disposedOn: b.date! };
    const accumulated = a.priorCents + postedMonths(sold, today).reduce((s, p) => s + p.cents, 0);
    const gain = proceedsCents - (a.costCents - accumulated);
    const lines: { accountId: string; amountCents: number; memo?: string; truckId?: string | null }[] = [
      { accountId: await account(tx, companyId, 'equipment'), amountCents: -a.costCents, memo: a.name, truckId: a.truckId },
    ];
    if (accumulated) lines.push({ accountId: await account(tx, companyId, 'accumulated-depreciation'), amountCents: accumulated, memo: a.name, truckId: a.truckId });
    if (proceedsCents) lines.push({ accountId: await registerAcct(tx, companyId, b.fundingAccountId, 'Pick the bank account the money went into.'), amountCents: proceedsCents, memo: a.name });
    if (gain) lines.push({ accountId: await account(tx, companyId, 'asset-sale'), amountCents: -gain, memo: gain > 0 ? 'Gain' : 'Loss', truckId: a.truckId });
    const entryId = await postIn(tx, companyId, {
      date: b.date!, description: `${proceedsCents ? 'Sold' : 'Scrapped'} · ${a.name}`, source: 'asset-disposal', sourceKey: `asset-disposal:${a.id}`, actorId, lines,
    }, { closedThrough, allowControl: true });
    await tx`update books_assets set "disposedOn" = ${b.date}, "proceedsCents" = ${proceedsCents}, "disposalEntryId" = ${entryId} where id = ${a.id}`;
    return { id: a.id, entryId, gainCents: gain, accumulatedCents: accumulated };
  });
  await sweep(companyId); // depreciation already posted for the sale month or later comes back off
  return out;
}

export async function undoDisposal(companyId: string, assetId: string, actorId: string, today: string) {
  await sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const a = await assetRow(tx, companyId, assetId);
    if (!a.disposedOn || !a.disposalEntryId) throw new BooksError(409, 'This asset is not sold.');
    await reverseIn(tx, companyId, a.disposalEntryId, { actorId, today, closedThrough, via: 'asset-disposal' });
    await tx`update books_assets set "disposedOn" = null, "proceedsCents" = null, "disposalEntryId" = null where id = ${a.id}`;
  });
  await sweep(companyId);
  return { id: assetId };
}

/** Void a purchase entered by mistake (and the loan that came with it, if nothing was paid on it). */
export async function voidAsset(companyId: string, assetId: string, actorId: string, today: string) {
  await sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const a = await assetRow(tx, companyId, assetId);
    if (a.voided) throw new BooksError(409, 'This asset is already void.');
    if (a.disposedOn) throw new BooksError(409, 'Undo the sale first.');
    if (a.loanId) {
      const [p] = await tx`select 1 from books_loan_payments where "loanId" = ${a.loanId} and "voidedAt" is null limit 1`;
      if (p) throw new BooksError(409, 'Payments were made on its loan. Void them first.');
    }
    const voidEntryId = await reverseIn(tx, companyId, a.entryId, { actorId, today, closedThrough, via: 'asset' });
    await tx`update books_assets set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${a.id}`;
    if (a.loanId) await tx`update books_loans set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${a.loanId}`;
  });
  await sweep(companyId); // its depreciation is reversed
  return { id: assetId };
}

/** Assets with their depreciation so far, book value and this month's depreciation; with the schedule when asked. */
export async function listAssets(companyId: string, today: string, opts: { withSchedule?: string } = {}) {
  const rows = await assetRows(companyId);
  const trucks = new Map<string, string>((await sql`select id, unit from trucks where "companyId" = ${companyId}`).map((t: any) => [t.id, t.unit]));
  const loans = new Map<string, string>((await sql`select id, lender from books_loans where "companyId" = ${companyId}`).map((l: any) => [l.id, l.lender]));
  return rows.map((a) => {
    const posted = postedMonths(a, today);
    const accumulated = a.priorCents + posted.reduce((s, p) => s + p.cents, 0);
    const all = a.voided ? [] : schedule(terms(a));
    const month = today.slice(0, 7);
    return {
      id: a.id, name: a.name, kind: a.kind, truckId: a.truckId ?? undefined, truckUnit: a.truckId ? trucks.get(a.truckId) : undefined,
      acquiredOn: a.acquiredOn, costCents: a.costCents, salvageCents: a.salvageCents, method: a.method, lifeMonths: a.lifeMonths,
      openingDate: a.openingDate ?? undefined, priorCents: a.priorCents, accumulatedCents: a.disposedOn || a.voided ? 0 : accumulated,
      depreciatedCents: accumulated, bookValueCents: a.disposedOn || a.voided ? 0 : a.costCents - accumulated,
      thisMonthCents: a.disposedOn || a.voided ? 0 : all.find((p) => p.month === month)?.cents ?? 0,
      endsOn: all.length ? all[all.length - 1].date : undefined,
      disposedOn: a.disposedOn ?? undefined, proceedsCents: a.proceedsCents ?? undefined, voided: a.voided,
      loanId: a.loanId ?? undefined, lender: a.loanId ? loans.get(a.loanId) : undefined,
      schedule: opts.withSchedule === a.id ? all.map((p) => ({ month: p.month, cents: p.cents, posted: posted.some((q) => q.month === p.month) })) : undefined,
    };
  });
}

/** What the ledger should hold for assets on the books (Books Check): their cost, and their depreciation so far. */
export async function assetBooks(companyId: string, today: string) {
  let cost = 0, accumulated = 0;
  for (const a of await assetRows(companyId)) {
    if (a.voided || a.disposedOn) continue;
    cost += a.costCents;
    accumulated += a.priorCents + postedMonths(a, today).reduce((s, p) => s + p.cents, 0);
  }
  return { costCents: cost, accumulatedCents: accumulated };
}
