// Rate per mile: a pure function, shared in spirit with app/src/lib/rpm.ts (keep the two the same).

export interface RpmExtra {
  type: string;
  status: string;
  billCustomer: boolean;
  quantity: number;
  customerRate: number;
}

/** Charges billed at cost (pass-through money) don't count as revenue per mile. */
const AT_COST = new Set(['fuel', 'lumper']);

const r2 = (n: number) => Math.round(n * 100) / 100;

/** A load that was cancelled with a TONU (truck ordered, not used) never moved: it has no miles to earn on. */
export const isTonu = (extras: RpmExtra[]) => extras.some((a) => a.type === 'tonu' && a.status !== 'rejected');

/**
 * loaded = rate ÷ loaded miles.
 * allIn  = (rate + approved billable extras, not at-cost fuel or lumper) ÷ (loaded + empty miles).
 * null when there are no miles or the load is a TONU.
 */
export function rpm(load: { rate: number; miles?: number | null; deadheadMiles?: number | null }, extras: RpmExtra[] = []) {
  const billableExtras = r2(
    extras
      .filter((a) => a.status === 'approved' && a.billCustomer && !AT_COST.has(a.type) && a.type !== 'tonu')
      .reduce((t, a) => t + Number(a.quantity) * Number(a.customerRate), 0),
  );
  const miles = Number(load.miles) || 0;
  const empty = Math.max(0, Number(load.deadheadMiles) || 0);
  if (isTonu(extras) || miles <= 0 || !(Number(load.rate) >= 0)) return { loaded: null, allIn: null, billableExtras, tonu: isTonu(extras) };
  return {
    loaded: r2(Number(load.rate) / miles),
    allIn: r2((Number(load.rate) + billableExtras) / (miles + empty)),
    billableExtras,
    tonu: false,
  };
}

/** Rate con (or typed) miles vs. routed miles: warn when they differ by more than 5%. */
export function milesMismatch(agreed: number | null | undefined, routed: number | null | undefined, label = 'Rate con') {
  if (!agreed || !routed) return null;
  const diff = (routed - agreed) / agreed;
  if (Math.abs(diff) <= 0.05) return null;
  const pct = Math.round(Math.abs(diff) * 100);
  return `${label}: ${agreed} mi. Truck route: ${routed} mi (${pct}% ${diff > 0 ? 'more' : 'less'}).`;
}
