// Ticket and receipt readings (server tickets.ts), the part screens share. No React Native imports: tested in
// api/test/app-receipt.test.ts.
import type { DocPage, ReceiptRead, TicketFields, TicketReading } from '../types';

export const MAX_GROSS_LBS = 80_000;

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const lb = (n: number) => `${Math.round(n).toLocaleString('en-US')} lb`;

/** A reading with something worth showing. */
export const wasRead = (r?: TicketReading | null): r is TicketReading => !!r && r.status === 'read' && Object.keys(r.fields ?? {}).length > 0;

export const isLow = (r: TicketReading | null | undefined, k: keyof TicketFields) => !!r && r.status === 'read' && (r.lowConfidence ?? []).includes(k);

/**
 * What the driver's amount field should show after a reading. Never overwrites what the driver already typed.
 * flagged: the reader wasn't sure, so the field is highlighted for the driver to check.
 */
export function prefillAmount(r: TicketReading | null | undefined, typed: string): { amount: string; filled: boolean; flagged: boolean } {
  const amt = wasRead(r) ? r.fields.amount : undefined;
  if (typed.trim() || amt === undefined || !(amt > 0)) return { amount: typed, filled: false, flagged: false };
  return { amount: amt.toFixed(2), filled: true, flagged: isLow(r, 'amount') };
}

/** After a reading: the local photos keep their picture but carry the server key, so they aren't uploaded twice. */
export function markUploaded(local: DocPage[], res: ReceiptRead): DocPage[] {
  return local.map((p, i) => (res.pages[i]?.key && !res.pages[i].key!.startsWith('sample:') ? { ...p, key: res.pages[i].key } : p));
}

/** "Read from receipt: $185.00" and whether it disagrees with the driver's amount ($1 or more). */
export function readAmountLine(r: (TicketReading & { mismatch?: boolean }) | null | undefined, amountPaid?: number) {
  if (!wasRead(r) || r.fields.amount === undefined) return null;
  const mismatch = r.mismatch ?? (amountPaid !== undefined && Math.abs(r.fields.amount - amountPaid) >= 1);
  return { text: `Read from receipt: ${money(r.fields.amount)}`, mismatch, unsure: isLow(r, 'amount') };
}

/** Scale ticket summary for the load and document pages. */
export function scaleSummary(r?: TicketReading | null) {
  if (!wasRead(r) || r.fields.grossLbs === undefined) return null;
  const f = r.fields;
  const parts = [`${lb(f.grossLbs!)} gross`];
  if (f.netLbs) parts.push(`${lb(f.netLbs)} net`);
  const axles = f.axleLbs?.length === 3 ? `Steer ${lb(f.axleLbs[0])} · Drive ${lb(f.axleLbs[1])} · Trailer ${lb(f.axleLbs[2])}` : '';
  const over = r.overweight ?? f.grossLbs! > MAX_GROSS_LBS;
  return { line: parts.join(' · '), axles, overweight: over, warning: over ? `Over ${lb(MAX_GROSS_LBS)} gross by ${lb(f.grossLbs! - MAX_GROSS_LBS)}` : '' };
}

const LABELS: Partial<Record<keyof TicketFields, string>> = {
  amount: 'Amount', date: 'Date', time: 'Time', vendor: 'Vendor', ticketNumber: 'Ticket #', grossLbs: 'Gross', tareLbs: 'Tare', netLbs: 'Net',
  gallons: 'Gallons', pricePerGallon: 'Price / gal', fuelTotal: 'Fuel', state: 'State', defGallons: 'DEF gallons', defAmount: 'DEF',
};

/** The extracted fields as label / value rows (document inbox). */
export function readingRows(r?: TicketReading | null): { label: string; value: string; low: boolean }[] {
  if (!wasRead(r)) return [];
  const out: { label: string; value: string; low: boolean }[] = [];
  for (const [k, label] of Object.entries(LABELS) as [keyof TicketFields, string][]) {
    const v = r.fields[k];
    if (v === undefined || v === null || v === '') continue;
    const value = typeof v === 'number'
      ? k === 'amount' || k === 'fuelTotal' || k === 'defAmount' ? money(v) : k.endsWith('Lbs') ? lb(v) : k === 'pricePerGallon' ? `$${v.toFixed(3)}` : String(v)
      : String(v);
    out.push({ label, value, low: isLow(r, k) });
  }
  if (r.fields.axleLbs?.length) out.push({ label: 'Axles', value: r.fields.axleLbs.map(lb).join(' / '), low: isLow(r, 'axleLbs') });
  return out;
}

/** Short source line: "Read from the text" or "Read by AI". */
export const sourceLabel = (r: TicketReading) => (r.source === 'rules' ? 'Read from the scan text' : 'Read by AI');

/** Fuel scan: did the phone's text leave a field the driver must confirm empty? Then the photo goes to the AI. */
export const fuelNeedsPhoto = (f: { gallons?: number; jurisdiction?: string; totalAmount?: number }) => f.gallons === undefined || !f.jurisdiction || f.totalAmount === undefined;
