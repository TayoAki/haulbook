// Collections wording shared by Billing, Brokers and Book a load.
import type { DaysToPay, Invoice, PayStat } from '../types';
import { fmtDay } from './format';

/** "Pays in ~34 days (median of 12 invoices)". */
export const payText = (s: PayStat) => `Pays in ~${s.median} days (median of ${s.invoices} invoice${s.invoices === 1 ? '' : 's'})`;

/** Own figure first; the network figure (other fleets, shared) when there is one. */
export function daysToPayLines(d?: DaysToPay | null) {
  const out: string[] = [];
  if (d?.own) out.push(payText(d.own));
  if (d?.network) out.push(`Other fleets: ~${d.network.median} days (${d.network.companies ?? 5}+ fleets, ${d.network.invoices} invoices)`);
  return out;
}

/** Whole days between two calendar days. */
const days = (a: Date, b: Date) => Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / 864e5);

/** "Due Dec 3" or "12 days late" for an invoice still waiting on the broker. */
export function dueText(inv: Pick<Invoice, 'dueAt' | 'status'>, now = new Date()) {
  if (!inv.dueAt || inv.status !== 'sent') return '';
  const late = days(new Date(inv.dueAt), now);
  if (late > 0) return `${late} day${late === 1 ? '' : 's'} late`;
  if (late === 0) return 'Due today';
  return `Due ${fmtDay(inv.dueAt)}`;
}

export const BUCKET_LABELS: Record<string, string> = { current: 'Not due', '1-30': '1–30 late', '31-60': '31–60', '61-90': '61–90', '90+': '90+' };
