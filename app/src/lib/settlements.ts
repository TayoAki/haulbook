// Driver settlements: labels and small helpers shared by the office and driver screens.
import type { PaidMethod, PayBasis, PayType, Statement, StatementLine } from '../types';

export const PAY_TYPE_LABELS: Record<PayType, string> = { employee: 'Employee (W-2)', contractor: 'Contractor (1099)', owner_operator: 'Owner-operator (lease)' };
export const PAID_METHOD_LABELS: Record<PaidMethod, string> = { direct_deposit: 'direct deposit', check: 'check', payroll: 'payroll', other: 'other' };

export function basisLabel(b?: PayBasis) {
  if (!b) return 'Set on each load';
  // $0.60 per mile, $250 per load: cents are always two digits, and whole dollars stay whole.
  const dollars = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
  if (b.kind === 'per_load') return `${dollars(b.rate)} per load`;
  if (b.kind === 'per_mile') return `$${b.rate.toFixed(2)} per mile`;
  return `${b.rate}% of line haul${b.fsc === 'exclude' ? ', fuel surcharge kept' : b.fsc === 'all' ? ' + all of the fuel surcharge' : ''}`;
}

/** YYYY-MM-DD arithmetic in UTC (pay weeks are calendar days, not instants). */
export function addDay(day: string, n: number) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export const fmtPayDay = (day: string, locale = 'en-US') => new Date(`${day}T12:00:00Z`).toLocaleDateString(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
/** "Dec 1 – Dec 7" (periodEnd is the day after the last day). */
export const weekRange = (s: Pick<Statement, 'periodStart' | 'periodEnd'>, locale = 'en-US') => `${fmtPayDay(s.periodStart, locale)} – ${fmtPayDay(addDay(s.periodEnd, -1), locale)}`;

export const STATEMENT_SECTIONS: { title: string; kinds: StatementLine['kind'][] }[] = [
  { title: 'Pay', kinds: ['load', 'extra'] },
  { title: 'Reimbursements (not pay)', kinds: ['reimbursement'] },
  { title: 'Deductions', kinds: ['deduction'] },
  { title: 'Adjustments', kinds: ['adjustment'] },
];

export const statusTone = (s: Statement['status']) => (s === 'paid' ? 'green' : s === 'approved' ? 'blue' : s === 'void' ? 'neutral' : 'amber') as 'green' | 'blue' | 'neutral' | 'amber';
