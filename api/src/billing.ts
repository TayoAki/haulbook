// Same rules as the app's src/lib/billing.ts. Keep the two in step.
import { pageBlockers } from './pagecheck';
export type AccessorialType = 'detention' | 'layover' | 'extra_stop' | 'fuel' | 'early_late' | 'lumper' | 'tonu';
export type RateUnit = 'hour' | 'day' | 'flat';

export interface AccessorialRule {
  type: AccessorialType;
  label: string;
  unit: RateUnit;
  customerRate: number;
  driverRate: number;
  freeHours?: number;
  billCustomer: boolean;
  payDriver: boolean;
}

export const ACCESSORIAL_LABELS: Record<AccessorialType, string> = {
  detention: 'Detention',
  layover: 'Layover',
  extra_stop: 'Extra stop',
  fuel: 'Fuel',
  early_late: 'Early / late pickup',
  lumper: 'Lumper',
  tonu: 'Truck ordered, not used (TONU)',
};

export const DOC_LABELS: Record<string, string> = {
  rate_con: 'Rate confirmation',
  pod: 'Proof of delivery',
  bol: 'Bill of lading',
  lumper: 'Lumper receipt',
  scale: 'Scale ticket',
  other: 'Other',
};

export const REQUIRED_DOCS = ['rate_con', 'pod'];

export const defaultSettings = () => ({
  /** The factoring company, printed as "Remit to" on invoices. Empty until the carrier types it: packets can't go to a factor without it. */
  factorName: '',
  /** email / ftp: we send the packets. export: the biller downloads them and uploads them to the factor's portal. */
  factorMethod: 'export' as 'email' | 'ftp' | 'export',
  factorEmail: '',
  officeEmails: [] as string[],
  requireApproval: true,
  /** QuickBooks is optional: when connected, approved invoices sync automatically unless this is off. */
  quickbooksAutoSync: true,
  /** Attach the invoice packet PDF to the QuickBooks invoice. */
  quickbooksAttachPacket: true,
  /** factor: packets go to the factoring company. direct: each invoice is emailed to the broker. */
  billingMode: 'factor' as 'factor' | 'direct',
  /** Used for the end-of-day report's "today". */
  timeZone: 'America/Chicago',
  /** Load boards the fleet uses ("Open board" buttons). Existing fleets get DAT only, as before. */
  loadBoards: ['dat'] as ('dat' | 'truckstop' | '123loadboard')[],
  /** E-signed POD (plan 06): the receiver can sign on the driver's phone. Off until the owner checks with the factor and brokers. */
  esignPod: false,
  rules: {
    detention: { type: 'detention', label: 'Detention', unit: 'hour', customerRate: 50, driverRate: 25, freeHours: 2, billCustomer: true, payDriver: true },
    layover: { type: 'layover', label: 'Layover', unit: 'day', customerRate: 250, driverRate: 150, billCustomer: true, payDriver: true },
    extra_stop: { type: 'extra_stop', label: 'Extra stop', unit: 'flat', customerRate: 75, driverRate: 50, billCustomer: true, payDriver: true },
    fuel: { type: 'fuel', label: 'Fuel', unit: 'flat', customerRate: 0, driverRate: 0, billCustomer: true, payDriver: true },
    early_late: { type: 'early_late', label: 'Early / late pickup', unit: 'flat', customerRate: 100, driverRate: 0, billCustomer: true, payDriver: false },
    lumper: { type: 'lumper', label: 'Lumper', unit: 'flat', customerRate: 0, driverRate: 0, billCustomer: true, payDriver: true },
    tonu: { type: 'tonu', label: 'TONU', unit: 'flat', customerRate: 250, driverRate: 100, billCustomer: true, payDriver: true },
  } as Record<AccessorialType, AccessorialRule>,
});

export function billableDetentionHours(arrivedAt?: string, departedAt?: string, freeHours = 2) {
  if (!arrivedAt || !departedAt) return 0;
  const hrs = (new Date(departedAt).getTime() - new Date(arrivedAt).getTime()) / 36e5;
  return Math.ceil(Math.max(0, hrs - freeHours) * 4) / 4;
}

export function priceFromRule(r: { type: AccessorialType; arrivedAt?: string; departedAt?: string; days?: number; amountPaid?: number }, rule: AccessorialRule) {
  let quantity = 1;
  let customerRate = rule.customerRate;
  let driverRate = rule.driverRate;
  if (r.type === 'detention') quantity = billableDetentionHours(r.arrivedAt, r.departedAt, rule.freeHours ?? 2);
  else if (r.type === 'layover') quantity = r.days ?? 1;
  // Fuel and lumper are reimbursements: bill what was paid, pay the driver back the same.
  else if (r.type === 'fuel' || r.type === 'lumper') customerRate = driverRate = r.amountPaid ?? 0;
  // TONU: the amount on the cancellation (rate con), else the company default.
  else if (r.type === 'tonu' && r.amountPaid) customerRate = r.amountPaid;
  return { unit: rule.unit, quantity, customerRate, driverRate, billCustomer: rule.billCustomer, payDriver: rule.payDriver };
}

const money = (n: number) => `$${n.toFixed(2)}`;
const shortCity = (c: string) => c.split(',').slice(0, 2).join(',').trim();

export interface Line { label: string; detail?: string; amount: number; kind: 'linehaul' | 'accessorial' }

export function buildInvoiceLines(load: any, accessorials: any[]): Line[] {
  // A fuel surcharge on the rate con is part of the rate: shown as its own line, the line haul is the rest.
  const rate = Number(load.rate);
  const fsc = Number(load.fuelSurcharge) > 0 && Number(load.fuelSurcharge) < rate ? Math.round(Number(load.fuelSurcharge) * 100) / 100 : 0;
  const lines: Line[] = [{ kind: 'linehaul', label: 'Line haul', detail: `${shortCity(load.pickupCity)} → ${shortCity(load.deliveryCity)}`, amount: fsc ? Math.round((rate - fsc) * 100) / 100 : load.rate }];
  if (fsc) lines.push({ kind: 'linehaul', label: 'Fuel surcharge', amount: fsc });
  for (const a of accessorials) {
    if (a.loadId !== load.id || a.status !== 'approved' || !a.billCustomer) continue;
    const amt = Math.round(a.quantity * a.customerRate * 100) / 100;
    if (amt <= 0) continue;
    const label = ACCESSORIAL_LABELS[a.type as AccessorialType];
    // Detention over the broker's cap is one flat line at the cap (detention-terms.ts).
    const detail = a.type === 'lumper' ? 'Receipt attached' : a.type === 'detention' && a.unit === 'flat' ? 'Broker maximum per terms' : a.unit === 'flat' ? a.stopCity ? `Stop in ${a.stopCity}` : undefined : `${a.quantity} ${a.unit === 'hour' ? 'hr' : a.quantity === 1 ? 'day' : 'days'} × ${money(a.customerRate)}`;
    lines.push({ kind: 'accessorial', label, detail, amount: amt });
  }
  return lines;
}

export const sumLines = (lines: Line[]) => Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;

export function blockers(load: any, docs: any[], accessorials: any[]) {
  const mine = docs.filter((d) => d.loadId === load.id);
  const have = new Set(mine.map((d) => d.type));
  const pod = mine.find((d) => d.type === 'pod');
  const out: string[] = [];
  if (load.status !== 'delivered') out.push('Not delivered');
  for (const t of REQUIRED_DOCS) if (!have.has(t)) out.push(`No ${DOC_LABELS[t].toLowerCase()}`);
  // Missing pages (pagecheck.ts): "POD page 2 of 2 is missing"; a signature on that page replaces "POD not signed".
  const pages = pageBlockers(pod?.pageCheck);
  out.push(...pages);
  if (pod?.check && !pod.check.signed && !pod.pageCheck?.signatureMissing) out.push('POD not signed');
  if (pod?.check && !pod.check.legible) out.push('POD hard to read');
  if (pod?.reviewStatus === 'rescan') out.push('POD rescan requested');
  if (pod?.reviewStatus === 'rejected') out.push('POD rejected');
  if (!load.pickupNumber) out.push('No pickup number');
  const pending = accessorials.filter((a) => a.loadId === load.id && a.status === 'pending').length;
  if (pending) out.push(`${pending} extra charges to review`);
  return out;
}
