// Books cash basis (plan 17, phase 2b), MCPBooks' method (cash.js): the accrual ledger turned into what it would be
// if income and expenses counted only when money moved.
//   - Document entries leave the cash ledger: invoices, settlements, bills, and credit memos (which change the
//     invoice they credit). Each document's own lines (revenue, expenses, deductions) are its "parts"; the
//     receivable or payable lines are its total.
//   - Settling entries (broker payments, factor funding and reserve releases, bill payments, settlement payouts)
//     keep their bank and fee lines. Their receivable and payable lines are replaced by the document's parts, in
//     proportion to how much of the document is settled.
//   - Shares are cumulative (each event emits after - before), rounded by largest remainder, so a document paid in
//     parts recognizes exactly its amounts once fully paid.
//   - Write-offs are left out: on a cash basis there was never revenue to write off, only the cash that came in.
//   - A document whose total is zero (a voided bill, a settlement netting to nothing) passes through unchanged, as do
//     entries that touch no receivable or payable (expenses, bank lines, journals, fuel, advances).
// Every emitted entry still balances, so cash-basis balance sheets balance too.

/** Accounts that carry documents: their lines say which document they belong to. */
export const DOC_PURPOSES = new Set(['ar', 'factor-reserve', 'ap', 'driver-pay-payable']);

export interface CEntry { id: string; date: string; source: string; sourceKey: string | null; reversesId: string | null; seq: number }
export interface CLine { entryId: string; accountId: string; purpose: string | null; amountCents: number; truckId: string | null; loadId: string | null; driverId: string | null; docKey: string | null }
export interface Emitted { date: string; accountId: string; amountCents: number; truckId: string | null; loadId: string | null; driverId: string | null }

/** The document a line belongs to: its docKey, else derived from a sync entry's key (as books_doc_v1 does in SQL). */
export function docOf(sourceKey: string | null, docKey: string | null): string | null {
  if (docKey) return docKey;
  if (!sourceKey) return null;
  const i = sourceKey.indexOf(':');
  if (i < 0) return null;
  const kind = sourceKey.slice(0, i), rest = sourceKey.slice(i + 1);
  if (kind === 'invoice' || kind === 'funded' || kind === 'paid' || kind === 'reserve') return `invoice:${rest}`;
  if (kind === 'settlement' || kind === 'settlement-paid') return `settlement:${rest}`;
  return null;
}

type Kind = 'doc' | 'settle' | 'drop' | 'plain';
function kindOf(e: { source: string; sourceKey: string | null }): Kind {
  if (e.source === 'sync') {
    const k = (e.sourceKey ?? '').split(':')[0];
    if (k === 'invoice' || k === 'settlement') return 'doc';
    if (k === 'funded' || k === 'paid' || k === 'reserve' || k === 'settlement-paid') return 'settle';
    return 'plain';
  }
  if (e.source === 'bill' || e.source === 'credit-memo') return 'doc';
  if (e.source === 'bill-payment') return 'settle';
  if (e.source === 'write-off') return 'drop';
  return 'plain';
}

const floorDiv = (n: bigint, d: bigint) => {
  const q = n / d;
  return n % d !== 0n && (n < 0n) !== (d < 0n) ? q - 1n : q;
};

/**
 * Split `target` cents over parts in proportion to them (parts sum to `sum`), exactly: floors first, then one cent
 * each to the largest remainders. The result sums to target whenever target * part / sum adds up to target.
 */
export function allocate(parts: number[], target: number, sum: number): number[] {
  if (!target || !sum) return parts.map(() => 0);
  // Round magnitudes, so a credit splits the same way as a debit of the same size.
  if (target < 0) return allocate(parts, -target, sum).map((x) => (x ? -x : 0));
  let den = BigInt(sum);
  let nums = parts.map((p) => BigInt(p) * BigInt(target));
  if (den < 0n) { den = -den; nums = nums.map((n) => -n); }
  const q = nums.map((n) => floorDiv(n, den));
  const r = nums.map((n, i) => n - q[i] * den);
  let rem = BigInt(target) - q.reduce((s, x) => s + x, 0n);
  const order = parts.map((_, i) => i).sort((a, b) => (r[b] > r[a] ? 1 : r[b] < r[a] ? -1 : a - b));
  const out = q.map(Number);
  for (const i of order) {
    if (rem <= 0n) break;
    out[i] += 1;
    rem -= 1n;
  }
  return out;
}

interface Part { accountId: string; truckId: string | null; loadId: string | null; driverId: string | null; cents: number }
interface Doc { parts: Map<string, Part>; settled: number }

const partKey = (l: { accountId: string; truckId: string | null; loadId: string | null; driverId: string | null }) =>
  [l.accountId, l.truckId ?? '', l.loadId ?? '', l.driverId ?? ''].join('|');

/** The cash-basis ledger lines of a company, from its accrual entries and lines. Pure. */
export function cashTransform(entries: CEntry[], lines: CLine[]): Emitted[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const linesOf = new Map<string, CLine[]>();
  for (const l of lines) (linesOf.get(l.entryId) ?? linesOf.set(l.entryId, []).get(l.entryId)!).push(l);
  // A reversal behaves like what it reverses (a voided bill is a document, a voided payment settles less).
  const origin = (e: CEntry) => (e.source === 'reverse' && e.reversesId && byId.get(e.reversesId)) || e;
  const kinds = new Map(entries.map((e) => [e.id, kindOf(origin(e))]));
  const docLine = (e: CEntry, l: CLine) => (l.purpose && DOC_PURPOSES.has(l.purpose) ? docOf(origin(e).sourceKey, l.docKey) : null);

  // Pass 1: each document's parts, from its document entries.
  const docs = new Map<string, Doc>();
  const docEntries = new Map<string, string>(); // entry id -> its document
  for (const e of entries) {
    if (kinds.get(e.id) !== 'doc') continue;
    const ls = linesOf.get(e.id) ?? [];
    const doc = ls.map((l) => docLine(e, l)).find(Boolean);
    if (!doc) { kinds.set(e.id, 'plain'); continue; }
    docEntries.set(e.id, doc);
    const d = docs.get(doc) ?? { parts: new Map<string, Part>(), settled: 0 };
    for (const l of ls) {
      if (docLine(e, l)) continue;
      const k = partKey(l);
      const p = d.parts.get(k) ?? { accountId: l.accountId, truckId: l.truckId, loadId: l.loadId, driverId: l.driverId, cents: 0 };
      p.cents += l.amountCents;
      d.parts.set(k, p);
    }
    docs.set(doc, d);
  }
  const live = (doc: string | null) => {
    const d = doc ? docs.get(doc) : undefined;
    if (!d) return null;
    const parts = [...d.parts.values()].filter((p) => p.cents !== 0);
    const sum = parts.reduce((s, p) => s + p.cents, 0);
    return sum ? { d, parts, sum } : null;
  };

  // Pass 2: walk the ledger in order and emit.
  const out: Emitted[] = [];
  const emit = (e: CEntry, l: { accountId: string; truckId: string | null; loadId: string | null; driverId: string | null }, cents: number) => {
    if (cents) out.push({ date: e.date, accountId: l.accountId, amountCents: cents, truckId: l.truckId, loadId: l.loadId, driverId: l.driverId });
  };
  const ordered = [...entries].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.seq - b.seq));
  for (const e of ordered) {
    const kind = kinds.get(e.id)!;
    const ls = linesOf.get(e.id) ?? [];
    if (kind === 'drop') continue;
    if (kind === 'doc') {
      if (live(docEntries.get(e.id) ?? null)) continue; // recognized when settled
      for (const l of ls) emit(e, l, l.amountCents);
      continue;
    }
    if (kind === 'plain') {
      for (const l of ls) emit(e, l, l.amountCents);
      continue;
    }
    // settle: keep non-document lines; replace each document's lines with its parts' share of the change.
    const settled = new Map<string, number>();
    for (const l of ls) {
      const doc = docLine(e, l);
      if (doc && live(doc)) settled.set(doc, (settled.get(doc) ?? 0) + l.amountCents);
      else emit(e, l, l.amountCents);
    }
    for (const [doc, n] of settled) {
      const { d, parts, sum } = live(doc)!;
      const before = allocate(parts.map((p) => p.cents), d.settled, sum);
      d.settled += n;
      const after = allocate(parts.map((p) => p.cents), d.settled, sum);
      parts.forEach((p, i) => emit(e, p, after[i] - before[i]));
    }
  }
  return out;
}
