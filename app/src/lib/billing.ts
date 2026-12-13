import type {
  Accessorial,
  AccessorialRule,
  AccessorialType,
  InvoiceLine,
  Load,
  LoadDocument,
  DocType,
} from '../types';
import { formatMoney, formatDuration, shortCity } from './format';
import { pageBlockers } from './detention';

export const ACCESSORIAL_LABELS: Record<AccessorialType, string> = {
  detention: 'Detention',
  layover: 'Layover',
  extra_stop: 'Extra stop',
  fuel: 'Fuel',
  early_late: 'Early / late pickup',
  lumper: 'Lumper',
  tonu: 'TONU (truck ordered, not used)',
};

export const DOC_LABELS: Record<DocType, string> = {
  rate_con: 'Rate confirmation',
  pod: 'Proof of delivery',
  bol: 'Bill of lading',
  lumper: 'Lumper receipt',
  scale: 'Scale ticket',
  other: 'Other',
};

/** Documents that must exist before a load can be invoiced. */
export const REQUIRED_DOCS: DocType[] = ['rate_con', 'pod'];

/** Hours between arrival and departure, minus free time, rounded up to the quarter hour. */
export function billableDetentionHours(arrivedAt?: string, departedAt?: string, freeHours = 2) {
  if (!arrivedAt || !departedAt) return 0;
  const hrs = (new Date(departedAt).getTime() - new Date(arrivedAt).getTime()) / 36e5;
  const billable = Math.max(0, hrs - freeHours);
  return Math.ceil(billable * 4) / 4;
}

/** Build a new accessorial from the driver's report, priced with the office's default rules. */
export function priceFromRule(
  draft: Omit<Accessorial, 'unit' | 'quantity' | 'customerRate' | 'driverRate' | 'billCustomer' | 'payDriver' | 'status'>,
  rule: AccessorialRule,
): Accessorial {
  let quantity = 1;
  let customerRate = rule.customerRate;
  let driverRate = rule.driverRate;
  if (draft.type === 'detention') {
    quantity = billableDetentionHours(draft.arrivedAt, draft.departedAt, rule.freeHours ?? 2);
  } else if (draft.type === 'layover') {
    quantity = draft.days ?? 1;
  } else if (draft.type === 'tonu') {
    if (draft.amountPaid) customerRate = draft.amountPaid;
  } else if (draft.type === 'fuel' || draft.type === 'lumper') {
    // Fuel is passed through at cost: the receipt amount is both the charge and the reimbursement.
    customerRate = draft.amountPaid ?? 0;
    driverRate = draft.amountPaid ?? 0;
  }
  return {
    ...draft,
    status: 'pending',
    unit: rule.unit,
    quantity,
    customerRate,
    driverRate,
    billCustomer: rule.billCustomer,
    payDriver: rule.payDriver,
  };
}

export const customerAmount = (a: Accessorial) => (a.billCustomer ? a.quantity * a.customerRate : 0);
export const driverAmount = (a: Accessorial) => (a.payDriver ? a.quantity * a.driverRate : 0);

export function unitLabel(a: Pick<Accessorial, 'unit' | 'quantity'>) {
  if (a.unit === 'hour') return `${a.quantity} hr`;
  if (a.unit === 'day') return `${a.quantity} ${a.quantity === 1 ? 'day' : 'days'}`;
  return 'flat';
}

export function describeAccessorial(a: Accessorial): string {
  switch (a.type) {
    case 'detention':
      if (a.arrivedAt && a.departedAt) {
        const mins = (new Date(a.departedAt).getTime() - new Date(a.arrivedAt).getTime()) / 6e4;
        return `On site ${formatDuration(mins)}`;
      }
      return 'Times missing';
    case 'layover':
      return `${a.days ?? 1} ${a.days === 1 ? 'day' : 'days'} waiting`;
    case 'extra_stop':
      return a.stopCity ? `Stop in ${a.stopCity}` : 'Additional stop';
    case 'fuel':
      return `Driver paid ${formatMoney(a.amountPaid ?? 0)}`;
    case 'lumper':
      return `Driver paid the lumper ${formatMoney(a.amountPaid ?? 0)}`;
    case 'tonu':
      return 'Load cancelled after dispatch';
    case 'early_late':
      if (a.minutesOff == null) return 'Pickup time changed';
      return a.minutesOff < 0
        ? `${formatDuration(-a.minutesOff)} early`
        : `${formatDuration(a.minutesOff)} late`;
  }
}

/** Invoice lines: line haul + every approved accessorial billed to the customer. */
export function buildInvoiceLines(load: Load, accessorials: Accessorial[]): InvoiceLine[] {
  // A fuel surcharge (part of the rate) is its own line; the line haul is the rest. Same as the server's invoice.
  const fsc = Number(load.fuelSurcharge) > 0 && Number(load.fuelSurcharge) < load.rate ? Math.round(Number(load.fuelSurcharge) * 100) / 100 : 0;
  const lines: InvoiceLine[] = [
    {
      kind: 'linehaul',
      label: 'Line haul',
      detail: `${shortCity(load.pickupCity)} → ${shortCity(load.deliveryCity)}`,
      amount: fsc ? Math.round((load.rate - fsc) * 100) / 100 : load.rate,
    },
  ];
  if (fsc) lines.push({ kind: 'linehaul', label: 'Fuel surcharge', amount: fsc });
  for (const a of accessorials) {
    if (a.loadId !== load.id || a.status !== 'approved' || !a.billCustomer) continue;
    const amt = customerAmount(a);
    if (amt <= 0) continue;
    lines.push({
      kind: 'accessorial',
      label: ACCESSORIAL_LABELS[a.type],
      detail:
        a.unit === 'flat'
          ? describeAccessorial(a)
          : `${unitLabel(a)} × ${formatMoney(a.customerRate)}`,
      amount: amt,
    });
  }
  return lines;
}

export const sumLines = (lines: InvoiceLine[]) => lines.reduce((s, l) => s + l.amount, 0);

export interface Readiness {
  missingDocs: DocType[];
  pendingExtras: number;
  delivered: boolean;
  ready: boolean;
  /** Human-readable blockers, in order. */
  blockers: string[];
}

export function readiness(load: Load, docs: LoadDocument[], accessorials: Accessorial[]): Readiness {
  const mine = docs.filter((d) => d.loadId === load.id);
  const have = new Set(mine.map((d) => d.type));
  const pod = mine.find((d) => d.type === 'pod');
  const missingDocs = REQUIRED_DOCS.filter((t) => !have.has(t));
  const pendingExtras = accessorials.filter((a) => a.loadId === load.id && a.status === 'pending').length;
  const delivered = load.status === 'delivered';
  const blockers: string[] = [];
  if (load.status === 'booked' || load.status === 'in_transit') blockers.push('Not delivered yet');
  for (const m of missingDocs) blockers.push(`No ${DOC_LABELS[m].toLowerCase()}`);
  // Missing pages (same as the server): "POD page 2 of 2 is missing"; a signature on that page replaces "POD not signed".
  blockers.push(...pageBlockers(pod?.pageCheck));
  if (pod?.check && !pod.check.signed && !pod.pageCheck?.signatureMissing) blockers.push('POD not signed');
  if (pod?.check && !pod.check.legible) blockers.push('POD hard to read');
  // Same as the server's billing blockers (api/src/billing.ts): a POD sent back to the driver isn't ready to bill.
  if (pod?.reviewStatus === 'rescan') blockers.push('POD rescan requested');
  if (pod?.reviewStatus === 'rejected') blockers.push('POD rejected');
  if (!load.pickupNumber) blockers.push('No pickup number');
  if (pendingExtras) blockers.push(`${pendingExtras} extra ${pendingExtras === 1 ? 'charge' : 'charges'} to review`);
  return {
    missingDocs,
    pendingExtras,
    delivered,
    ready: delivered && blockers.length === 0,
    blockers,
  };
}
