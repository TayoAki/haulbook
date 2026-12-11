// Per-broker detention terms. Brokers publish their own detention rules (free time, rate, billing increment, cap,
// "notify us within X minutes", what paperwork they want). A broker's terms override the company's default detention
// rule (Settings > Extra charge rates) wherever detention is priced or alerted: GPS visits (plan 07), ELD drafts
// (plan 13), driver-reported detention, the invoice line, and the driver's share of it.
// Pure pricing here plus one lookup (ruleForLoad); notices to the broker live in detention-notices.ts.
import { defaultSettings, type AccessorialRule } from './billing';
import { row, sql } from './db';

export const DOC_REQS = ['in_out_times', 'signed_in_out', 'gps_record', 'notice_in_time'] as const;
export type DocReq = (typeof DOC_REQS)[number];
export const DOC_REQ_LABELS: Record<DocReq, string> = {
  in_out_times: 'In and out times on the BOL / POD',
  signed_in_out: 'Signed in/out sheet from the facility',
  gps_record: 'GPS or ELD record of arrival and departure',
  notice_in_time: 'Notice sent before detention starts',
};

export interface DetentionTerms {
  /** Free time at each stop, hours. */
  freeHours: number;
  /** What the broker pays per hour after free time. */
  rate: number;
  /** Billed in steps of this many minutes (15 = quarter hours, 60 = whole hours). */
  incrementMinutes: number;
  /** Most the broker pays per stop, dollars. null = no cap. */
  maxAmount: number | null;
  /** Notice the broker wants, minutes. null = no notice rule. */
  noticeMinutes: number | null;
  /** "within X minutes of arrival" or "X minutes before free time ends". */
  noticeFrom: 'arrival' | 'free_end';
  /** Where the notice goes (their track-and-trace desk); empty = the broker's billing email. */
  noticeEmail: string;
  /** Who it's addressed to ("Track and trace", a rep's name). */
  noticeTo: string;
  /** Paperwork the broker requires to pay detention. */
  docs: DocReq[];
  note: string;
}

export interface DetentionRule extends AccessorialRule {
  freeHours: number;
  incrementMinutes: number;
  maxAmount: number | null;
  source: 'broker' | 'company';
  terms: DetentionTerms | null;
  brokerName?: string;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
export class TermsError extends Error {}

/** Validate what the office typed. null/undefined clears the terms (the company default applies again). */
export function cleanTerms(v: unknown): DetentionTerms | null {
  if (v === null || v === undefined || v === false) return null;
  if (typeof v !== 'object') throw new TermsError('Detention terms must be an object.');
  const b = v as Record<string, unknown>;
  const num = (k: string, lo: number, hi: number, label: string, opt = false) => {
    const x = b[k];
    if ((x === null || x === undefined || x === '') && opt) return null;
    const n = Number(x);
    if (!Number.isFinite(n) || n < lo || n > hi) throw new TermsError(`${label} must be between ${lo} and ${hi}.`);
    return n;
  };
  const email = typeof b.noticeEmail === 'string' ? b.noticeEmail.trim() : '';
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new TermsError('The notice email is not an email address.');
  const inc = num('incrementMinutes', 1, 60, 'Billing increment (minutes)', true) ?? 15;
  const docs = Array.isArray(b.docs) ? [...new Set(b.docs.filter((d): d is DocReq => (DOC_REQS as readonly string[]).includes(String(d))))] : [];
  return {
    freeHours: num('freeHours', 0, 24, 'Free time (hours)')!,
    rate: r2(num('rate', 0, 1000, 'Detention rate ($ per hour)')!),
    incrementMinutes: Math.round(inc),
    maxAmount: num('maxAmount', 1, 100000, 'Most they pay per stop ($)', true),
    noticeMinutes: num('noticeMinutes', 0, 24 * 60, 'Notice (minutes)', true),
    noticeFrom: b.noticeFrom === 'arrival' ? 'arrival' : 'free_end',
    noticeEmail: email,
    noticeTo: typeof b.noticeTo === 'string' ? b.noticeTo.trim().slice(0, 80) : '',
    docs,
    note: typeof b.note === 'string' ? b.note.trim().slice(0, 300) : '',
  };
}

export const termsOf = (raw: unknown): DetentionTerms | null => {
  const t = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return t && typeof t === 'object' && Number.isFinite(Number((t as any).freeHours)) ? (t as DetentionTerms) : null;
};

/** The company's detention rule, with the broker's terms on top when the load's broker has them. */
export function detentionRule(settings: any, terms?: DetentionTerms | null, brokerName?: string): DetentionRule {
  const base: AccessorialRule & { driverSharePct?: number } = settings?.rules?.detention ?? defaultSettings().rules.detention;
  const share = Number(base.driverSharePct);
  const hasShare = Number.isFinite(share) && share >= 0 && share <= 100 && base.driverSharePct !== undefined && base.driverSharePct !== null;
  const customerRate = terms ? terms.rate : Number(base.customerRate);
  return {
    ...base,
    type: 'detention',
    unit: 'hour',
    freeHours: terms ? terms.freeHours : Number(base.freeHours ?? 2),
    customerRate,
    // "Driver gets X% of detention" (company setting): follows the broker's rate. Otherwise the company's $/hour.
    driverRate: hasShare ? r2((customerRate * share) / 100) : Number(base.driverRate),
    incrementMinutes: terms?.incrementMinutes ?? 15,
    maxAmount: terms?.maxAmount ?? null,
    source: terms ? 'broker' : 'company',
    terms: terms ?? null,
    brokerName,
  };
}

/** Hours past free time, rounded up to the billing increment. */
export function billableHours(arrivedAt?: string | null, departedAt?: string | null, freeHours = 2, incrementMinutes = 15) {
  if (!arrivedAt || !departedAt) return 0;
  // Half a second of slack: times recorded a millisecond apart don't tip a whole extra step.
  const mins = (Date.parse(departedAt) - Date.parse(arrivedAt)) / 6e4 - freeHours * 60 - 0.5 / 60;
  if (!(mins > 0)) return 0;
  const inc = Math.max(1, incrementMinutes);
  return r2((Math.ceil(mins / inc - 1e-9) * inc) / 60);
}

/**
 * Price one detention claim under a rule. Over the broker's cap, the extra becomes one flat line at the cap, and the
 * driver's pay is cut by the same proportion (they share what is actually billed).
 */
export function priceDetention(r: { arrivedAt?: string | null; departedAt?: string | null }, rule: DetentionRule) {
  const quantity = billableHours(r.arrivedAt, r.departedAt, rule.freeHours, rule.incrementMinutes);
  const amount = r2(quantity * rule.customerRate);
  const base = { billCustomer: rule.billCustomer, payDriver: rule.payDriver };
  if (rule.maxAmount && amount > rule.maxAmount) {
    const driver = r2(quantity * rule.driverRate * (rule.maxAmount / amount));
    return { ...base, unit: 'flat' as const, quantity: 1, customerRate: rule.maxAmount, driverRate: driver, capped: true, hours: quantity };
  }
  return { ...base, unit: 'hour' as const, quantity, customerRate: rule.customerRate, driverRate: rule.driverRate, capped: false, hours: quantity };
}

/** The detention rule for a load: its broker's terms when set, else the company default. */
export async function ruleForLoad(load: { brokerId?: string | null; companyId?: string }, settings: any): Promise<DetentionRule> {
  if (!load.brokerId) return detentionRule(settings);
  const [b] = await sql`select name, "detentionTerms" from brokers where id = ${load.brokerId}`;
  return detentionRule(settings, b ? termsOf(b.detentionTerms) : null, b?.name);
}

/** "2 h free, then $75/h in 15-min steps, up to $300. Notice: within 30 min of arrival to tt@broker.com." */
export function termsLine(t: DetentionTerms) {
  const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
  const parts = [`${t.freeHours} h free, then ${money(t.rate)}/h`];
  if (t.incrementMinutes !== 15) parts[0] += t.incrementMinutes === 60 ? ' by the whole hour' : ` in ${t.incrementMinutes}-min steps`;
  if (t.maxAmount) parts[0] += `, up to ${money(t.maxAmount)}`;
  if (t.noticeMinutes !== null) parts.push(`Notice ${t.noticeFrom === 'arrival' ? `within ${t.noticeMinutes} min of arrival` : `${t.noticeMinutes} min before free time ends`}${t.noticeEmail ? ` to ${t.noticeEmail}` : ''}`);
  return parts.join('. ') + '.';
}

export async function brokerTerms(brokerId: string) {
  const [b] = await sql`select * from brokers where id = ${brokerId}`;
  return b ? { broker: row<any>(b), terms: termsOf(b.detentionTerms) } : null;
}
