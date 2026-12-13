// Books depreciation schedules (plan 17, phase 3). Pure: an asset in, its monthly depreciation out, in whole cents.
//   straight-line     (cost - salvage) spread evenly over the life in months; cumulative amounts are floored, so the
//                     last month takes the remainder (MCPBooks).
//   double-declining  2 x straight-line rate on what is left, switching to straight-line when that is larger, never
//                     below salvage (MCPBooks).
//   macrs-3/5/7       IRS Table A-1 (200% declining balance, half-year convention), salvage ignored. Each tax year's
//                     amount is spread over its months: the first from the purchase month to December, then 12 a year.
// Period 1 is the month the asset was bought; each period is dated at its month end.
// An asset owned before Books (openingDate) brought its depreciation through that day with it (prior): what is left
// is spread over the rest of the schedule in proportion to it.

import { allocate } from './books-cash';

export type Method = 'straight-line' | 'double-declining' | 'macrs-3' | 'macrs-5' | 'macrs-7';
export const METHODS: Method[] = ['straight-line', 'double-declining', 'macrs-3', 'macrs-5', 'macrs-7'];

/** IRS Publication 946 Table A-1, in hundredths of a percent. */
export const MACRS: Record<3 | 5 | 7, number[]> = {
  3: [3333, 4445, 1481, 741],
  5: [2000, 3200, 1920, 1152, 1152, 576],
  7: [1429, 2449, 1749, 1249, 893, 892, 893, 446],
};

export interface AssetTerms { acquiredOn: string; costCents: number; salvageCents: number; method: Method; lifeMonths: number; openingDate?: string | null; priorCents?: number }
export interface Period { period: number; month: string; date: string; cents: number }

/** The last day of the month `period - 1` months after the month of `day` (period 1 = that month). */
export function monthEnd(day: string, period: number): string {
  const y = Number(day.slice(0, 4)), m = Number(day.slice(5, 7));
  return new Date(Date.UTC(y, m - 1 + period, 0)).toISOString().slice(0, 10);
}

const macrsYears = (m: Method) => (m === 'macrs-3' ? 3 : m === 'macrs-5' ? 5 : m === 'macrs-7' ? 7 : 0) as 0 | 3 | 5 | 7;

/** How many months the method runs: the life for straight-line and declining, the MACRS years for MACRS. */
export function lifeOf(t: { acquiredOn: string; method: Method; lifeMonths: number }) {
  const years = macrsYears(t.method);
  if (!years) return t.lifeMonths;
  return 13 - Number(t.acquiredOn.slice(5, 7)) + 12 * years;
}

/** Monthly amounts over the whole life, ignoring any opening. */
function full(t: AssetTerms): number[] {
  const years = macrsYears(t.method);
  if (years) {
    const pct = MACRS[years];
    const annual = pct.map((p) => Math.floor((t.costCents * p) / 10000));
    annual[annual.length - 1] += t.costCents - annual.reduce((s, a) => s + a, 0);
    const first = 13 - Number(t.acquiredOn.slice(5, 7));
    const out: number[] = [];
    annual.forEach((a, y) => {
      const months = y === 0 ? first : 12;
      for (let j = 1; j <= months; j++) out.push(Math.floor((a * j) / months) - Math.floor((a * (j - 1)) / months));
    });
    return out;
  }
  const base = t.costCents - t.salvageCents, life = t.lifeMonths;
  if (base <= 0) return new Array(life).fill(0);
  if (t.method === 'double-declining') {
    const out: number[] = [];
    let recorded = 0;
    for (let p = 1; p <= life; p++) {
      const remaining = base - recorded;
      const declining = Math.floor((2 * (t.costCents - recorded)) / life);
      const straight = Math.floor(remaining / (life - p + 1));
      const amount = declining > remaining ? remaining : Math.max(declining, straight);
      out.push(amount);
      recorded += amount;
    }
    return out;
  }
  const out: number[] = [];
  for (let k = 1; k <= life; k++) out.push(Math.floor((base * k) / life) - Math.floor((base * (k - 1)) / life));
  return out;
}

/** What the schedule depreciates on or before a day (for an opening asset's default prior depreciation). */
export function scheduledThrough(t: AssetTerms, day: string): number {
  return full(t).reduce((s, c, i) => (monthEnd(t.acquiredOn, i + 1) <= day ? s + c : s), 0);
}

/** Total the asset can depreciate: cost less salvage (MACRS: the cost). */
export const depreciable = (t: AssetTerms) => (macrsYears(t.method) ? t.costCents : t.costCents - t.salvageCents);

/**
 * The months Books depreciates (after any opening date), with their amounts. For an opening asset, what is left
 * after its prior depreciation is spread over the remaining months in proportion to the schedule (evenly, if the
 * schedule had already ended).
 */
export function schedule(t: AssetTerms): Period[] {
  const amounts = full(t);
  const all = amounts.map((cents, i) => ({ period: i + 1, date: monthEnd(t.acquiredOn, i + 1), cents }));
  const rows = all.map((p) => ({ ...p, month: p.date.slice(0, 7) }));
  if (!t.openingDate) return rows;
  const after = rows.filter((p) => p.date > t.openingDate!);
  const left = depreciable(t) - (t.priorCents ?? 0);
  if (!after.length || left <= 0) return after.map((p) => ({ ...p, cents: 0 }));
  const raw = after.map((p) => p.cents);
  const weights = raw.some((w) => w > 0) ? raw : raw.map(() => 1);
  const shares = allocate(weights, left, weights.reduce((s, w) => s + w, 0));
  return after.map((p, i) => ({ ...p, cents: shares[i] }));
}

// ---------------------------------------------------------------- an asset row and the months the sync posts

export interface AssetRow {
  id: string; name: string; kind: string; truckId: string | null; acquiredOn: string; costCents: number; salvageCents: number; method: Method; lifeMonths: number;
  openingDate: string | null; priorCents: number; disposedOn: string | null; proceedsCents: number | null; voided: boolean; loanId: string | null;
  entryId: string; disposalEntryId: string | null;
}

/** A books_assets row selected with "acquiredDay", "openingDay" and "disposedDay" (its dates as text). */
export const assetRowOf = (r: any): AssetRow => ({
  id: r.id, name: r.name, kind: r.kind, truckId: r.truckId ?? null, acquiredOn: r.acquiredDay, costCents: Number(r.costCents), salvageCents: Number(r.salvageCents),
  method: r.method, lifeMonths: r.lifeMonths, openingDate: r.openingDay ?? null, priorCents: Number(r.priorCents), disposedOn: r.disposedDay ?? null,
  proceedsCents: r.proceedsCents == null ? null : Number(r.proceedsCents), voided: !!r.voidedAt, loanId: r.loanId ?? null, entryId: r.entryId, disposalEntryId: r.disposalEntryId ?? null,
});

export const termsOf = (a: AssetRow): AssetTerms => ({ acquiredOn: a.acquiredOn, costCents: a.costCents, salvageCents: a.salvageCents, method: a.method, lifeMonths: a.lifeMonths, openingDate: a.openingDate, priorCents: a.priorCents });

/**
 * The months the sync depreciates for an asset: its schedule, through months that have ended by `today`, stopping
 * before the month it was sold. The sync, the disposal and Books Check all use this, so they always agree.
 */
export function postedMonths(a: AssetRow, today: string) {
  if (a.voided) return [];
  const stop = a.disposedOn ? a.disposedOn.slice(0, 7) : null;
  return schedule(termsOf(a)).filter((p) => p.date <= today && (!stop || p.month < stop) && p.cents !== 0);
}
