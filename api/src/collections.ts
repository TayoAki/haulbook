// Collections (plan 09): aging, the reminder queue, broker statements and days-to-pay.
// One module. Inside: due-date rules, the reminder schedule, the days-to-pay maths and the network threshold.
// It sends through the mail module (plan 01) and reads packets from storage. Nothing goes to a broker unless the
// office sends it from the queue, or has turned on "send automatically" after using the queue.
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { brokerAuthority, type BrokerAuthority } from './brokerAuthority';
import { company } from './data';
import { id, json, row, rows, sql, setFields } from './db';
import { DEMO_CO } from './demo';
import { env, has } from './env';
import * as mail from './mail';
import { escapeHtml } from './outbound';
import { buildStatement } from './statement';
import { fileUrl, getFile, putFile } from './storage';

// ---------------------------------------------------------------- dates

export const DEFAULT_TERMS = 30;
export const DEFAULT_SCHEDULE = [0, 7, 14, 30];
/** Network days-to-pay is shown only with at least this many companies and paid invoices behind it. */
export const NETWORK_MIN_COMPANIES = 5;
export const NETWORK_MIN_INVOICES = 20;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
export const localDay = (d: Date | string, tz: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
const dayNum = (ymd: string) => Math.round(Date.parse(`${ymd}T00:00:00Z`) / 864e5);
const addDays = (ymd: string, n: number) => new Date((dayNum(ymd) + n) * 864e5).toISOString().slice(0, 10);
const round2 = (n: number) => Math.round(n * 100) / 100;
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const prettyDay = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** A date the office typed ("2026-11-03") as a timestamp: noon UTC, so it is the same day in every US zone. */
export function typedDate(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null;
  if (YMD.test(v)) return `${v}T12:00:00.000Z`;
  return Number.isNaN(Date.parse(v)) ? null : new Date(v).toISOString();
}

export type Bucket = 'current' | '1-30' | '31-60' | '61-90' | '90+';
export const BUCKETS: Bucket[] = ['current', '1-30', '31-60', '61-90', '90+'];
export const bucketOf = (daysLate: number): Bucket => (daysLate <= 0 ? 'current' : daysLate <= 30 ? '1-30' : daysLate <= 60 ? '31-60' : daysLate <= 90 ? '61-90' : '90+');
const emptyBuckets = () => Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Record<Bucket, number>;

async function companyCtx(companyId: string) {
  const co = await company(companyId);
  if (!co) throw new Error('Company not found');
  const tz: string = co.settings?.timeZone || 'America/Chicago';
  return { co, tz };
}
const asOfDay = (asOf: string | undefined, tz: string) => (asOf && YMD.test(asOf) ? asOf : localDay(asOf && !Number.isNaN(Date.parse(asOf)) ? asOf : new Date(), tz));

// ---------------------------------------------------------------- due dates

/**
 * An invoice went out (emailed, or submitted after export): record who it was billed to and set its due date
 * from the broker's payment terms. Later changes to the terms don't move existing due dates.
 */
export async function markSent(companyId: string, invoiceIds: string[], billedTo: 'broker' | 'factor') {
  if (!invoiceIds.length) return;
  await sql`update invoices i set "billedTo" = ${billedTo}, "dueAt" = i."sentAt" + make_interval(days => coalesce(b."termsDays", ${DEFAULT_TERMS}))
    from loads l left join brokers b on b.id = l."brokerId"
    where l.id = i."loadId" and i."companyId" = ${companyId} and i.id in ${sql(invoiceIds)} and i."sentAt" is not null`;
}

export function cleanTerms(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 180) throw new CollectionsError(422, 'Payment terms must be 0 to 180 days.');
  return n;
}

export class CollectionsError extends Error {
  constructor(public status: 400 | 404 | 409 | 422 | 501 | 502, msg: string) {
    super(msg);
  }
}

// ---------------------------------------------------------------- aging

export interface OpenInvoice {
  id: string; number: string; loadId: string; loadNumber: string; brokerId?: string;
  sentAt: string; dueAt?: string; dueOn?: string; total: number; paid: number; balance: number;
  daysLate: number; bucket: Bucket; shortPaid: boolean; status: string; billedTo: 'broker' | 'factor';
  /** Credit memos and write-offs from Books, already taken off balance. */
  credited?: number;
  fundedAt?: string; fundedAmount?: number; packetKey?: string;
}
export interface Stat { median: number; p75: number; invoices: number; companies?: number }
export interface BrokerAging {
  brokerId: string | null; name: string; email: string; mc: string; termsDays: number; emailBounced: boolean;
  authority?: BrokerAuthority | null; buckets: Record<Bucket, number>; total: number; invoices: OpenInvoice[]; daysToPay: Stat | null;
}

async function openInvoices(companyId: string, tz: string, day: string) {
  const r = rows<any>(await sql`select i.id, i.number, i."loadId", i.total, i.status, i."sentAt", i."dueAt", i."sentVia", i."billedTo", i."amountPaid", i."paidAt",
      i."fundedAt", i."fundedAmount", i."packetKey", l."loadNumber", l."brokerId", b.name as "brokerName", b.email as "brokerEmail", b.mc as "brokerMc",
      b."termsDays", b."emailBouncedAt", b.fmcsa,
      -- Credit memos and short-pay write-offs made in Books (plan 17): no longer owed, so not chased.
      coalesce((select sum(x."amountCents") from books_invoice_adjustments x where x."invoiceId" = i.id and x."voidedAt" is null), 0)::bigint as "adjustedCents"
    from invoices i join loads l on l.id = i."loadId" left join brokers b on b.id = l."brokerId"
    where i."companyId" = ${companyId} and i."sentAt" is not null
      and (i.status = 'sent' or (i.status = 'paid' and i."amountPaid" is not null and i."amountPaid" < i.total))`);
  const out: (OpenInvoice & { brokerName?: string; brokerEmail?: string; brokerMc?: string; termsDays?: number; emailBouncedAt?: string; fmcsa?: any })[] = [];
  for (const x of r) {
    if (localDay(x.sentAt, tz) > day) continue;
    const billedTo: 'broker' | 'factor' = x.billedTo ?? (x.sentVia === 'broker_email' ? 'broker' : 'factor');
    const shortPaid = x.status === 'paid';
    // A factor's short pay is between the carrier and the factor; only broker short pays are chased.
    if (shortPaid && billedTo !== 'broker') continue;
    const dueAt = x.dueAt ?? new Date(Date.parse(x.sentAt) + (x.termsDays ?? DEFAULT_TERMS) * 864e5).toISOString();
    const dueOn = localDay(dueAt, tz);
    const daysLate = dayNum(day) - dayNum(dueOn);
    const paid = round2(x.amountPaid ?? 0);
    const credited = Number(x.adjustedCents ?? 0) / 100;
    if (round2(x.total - paid - credited) <= 0) continue;
    out.push({
      id: x.id, number: x.number, loadId: x.loadId, loadNumber: x.loadNumber, brokerId: x.brokerId, sentAt: x.sentAt, dueAt, dueOn,
      total: x.total, paid, balance: round2(x.total - paid - credited), ...(credited ? { credited: round2(credited) } : {}), daysLate, bucket: bucketOf(daysLate), shortPaid, status: x.status, billedTo,
      fundedAt: x.fundedAt, fundedAmount: x.fundedAmount, packetKey: x.packetKey,
      brokerName: x.brokerName, brokerEmail: x.brokerEmail, brokerMc: x.brokerMc, termsDays: x.termsDays, emailBouncedAt: x.emailBouncedAt, fmcsa: x.fmcsa,
    });
  }
  return out;
}

const strip = ({ brokerName, brokerEmail, brokerMc, termsDays, emailBouncedAt, fmcsa, packetKey, ...inv }: any): OpenInvoice => inv;

/** Everything owed to the company, grouped by broker, with aging buckets, as of a calendar day. */
export async function aging(companyId: string, asOf?: string) {
  const { tz } = await companyCtx(companyId);
  const day = asOfDay(asOf, tz);
  const all = await openInvoices(companyId, tz, day);
  const dtp = await ownDaysToPayAll(companyId);
  const groups = new Map<string, BrokerAging>();
  const totals = emptyBuckets();
  for (const x of all.filter((i) => i.billedTo === 'broker')) {
    const key = x.brokerId ?? '';
    let g = groups.get(key);
    if (!g) {
      g = {
        brokerId: x.brokerId ?? null, name: x.brokerName ?? 'No broker on the load', email: x.brokerEmail ?? '', mc: x.brokerMc ?? '',
        termsDays: x.termsDays ?? DEFAULT_TERMS, emailBounced: !!x.emailBouncedAt, authority: x.fmcsa ?? null,
        buckets: emptyBuckets(), total: 0, invoices: [], daysToPay: (x.brokerId && dtp.get(x.brokerId)) || null,
      };
      groups.set(key, g);
    }
    g.invoices.push(strip(x));
    g.buckets[x.bucket] = round2(g.buckets[x.bucket] + x.balance);
    g.total = round2(g.total + x.balance);
    totals[x.bucket] = round2(totals[x.bucket] + x.balance);
  }
  const brokers = [...groups.values()].map((g) => ({ ...g, invoices: g.invoices.sort((a, b) => b.daysLate - a.daysLate) }))
    .sort((a, b) => (b.total - b.buckets.current) - (a.total - a.buckets.current) || b.total - a.total);
  const factored = all.filter((i) => i.billedTo === 'factor');
  const overdue = all.filter((i) => i.billedTo === 'broker' && i.daysLate > 0);
  // Brokers with money still open whose broker authority is no longer active (needs the FMCSA lookup, plan 15).
  const seen = new Set<string>();
  const warnings: { brokerId: string; name: string; message: string }[] = [];
  for (const x of all) {
    if (!x.brokerId || seen.has(x.brokerId) || x.fmcsa?.brokerAuthority !== 'inactive') continue;
    seen.add(x.brokerId);
    const open = round2(all.filter((i) => i.brokerId === x.brokerId).reduce((t, i) => t + i.balance, 0));
    warnings.push({ brokerId: x.brokerId, name: x.brokerName ?? '', message: `${x.brokerName}'s broker authority is not active at FMCSA, with ${money(open)} still open. Consider a claim on their bond or calling your factor.` });
  }
  return {
    asOf: day,
    totals: { ...totals, total: round2(BUCKETS.reduce((t, b) => t + totals[b], 0)) },
    overdue: { amount: round2(overdue.reduce((t, i) => t + i.balance, 0)), count: overdue.length },
    brokers,
    /** Factored: the factor advanced the money and the broker hasn't paid it yet. Watched, never reminded. */
    fundedUnpaid: factored.filter((i) => i.fundedAt).map((i) => ({ ...strip(i), brokerName: i.brokerName ?? '' })),
    /** Factored, submitted, not funded yet. */
    awaitingFunding: factored.filter((i) => !i.fundedAt).map((i) => ({ ...strip(i), brokerName: i.brokerName ?? '' })),
    warnings,
  };
}

// ---------------------------------------------------------------- reminders

export interface ReminderSettings { auto: boolean; schedule: number[] }
export const reminderSettings = (co: any): ReminderSettings => ({
  auto: co.settings?.reminders?.auto === true,
  schedule: Array.isArray(co.settings?.reminders?.schedule) && co.settings.reminders.schedule.length ? co.settings.reminders.schedule : DEFAULT_SCHEDULE,
});

/**
 * Build the reminder queue for a day: for each direct-billed, unpaid invoice with a broker billing email, the latest
 * step of the schedule it has reached (on the due date, then 7, 14 and 30 days late). Each (invoice, step) exists
 * once, so running this twice changes nothing. An older step still waiting is replaced by the newer one, and
 * waiting reminders for invoices that got paid are cancelled.
 */
export async function buildQueue(companyId: string, asOf?: string) {
  const { co, tz } = await companyCtx(companyId);
  const today = localDay(new Date(), tz);
  // The queue is never built for a future day: that would put reminders in front of the office early.
  const day = asOf && YMD.test(asOf) && asOf < today ? asOf : today;
  const { schedule } = reminderSettings(co);
  await sql`update reminders r set status = 'cancelled' from invoices i
    where r."invoiceId" = i.id and r."companyId" = ${companyId} and r.status in ('queued', 'failed') and i.status <> 'sent'`;
  const open = (await openInvoices(companyId, tz, day)).filter((i) => i.billedTo === 'broker' && i.status === 'sent' && i.brokerEmail);
  let added = 0;
  for (const inv of open) {
    const step = [...schedule].sort((a, b) => b - a).find((s) => inv.daysLate >= s);
    if (step === undefined) continue;
    const kind = `due+${step}`;
    const dueOn = addDays(inv.dueOn!, step);
    const [r] = await sql`insert into reminders (id, "companyId", "invoiceId", "brokerId", kind, "dueOn") values (${id('rm')}, ${companyId}, ${inv.id}, ${inv.brokerId ?? null}, ${kind}, ${dueOn})
      on conflict ("invoiceId", kind) do nothing returning id`;
    if (r) {
      added++;
      await sql`update reminders set status = 'superseded' where "invoiceId" = ${inv.id} and kind <> ${kind} and status in ('queued', 'failed') and "dueOn" < ${dueOn}`;
    }
  }
  return { day, added };
}

const RCOLS = sql`r.id, r."invoiceId", r."brokerId", r.kind, r."dueOn"::text as "dueOn", r.status, r.subject, r.message, r."sentAt", r."sentBy", r."emailId", r.error, r."claimedAt"`;

async function reminderRows(companyId: string, where: any) {
  return rows<any>(await sql`select ${RCOLS}, i.number, i.total, i."amountPaid", i."dueAt", i.status as "invoiceStatus", i."packetKey", l."loadNumber",
      b.name as "brokerName", b.email as "brokerEmail", b."emailBouncedAt", em.status as "emailStatus"
    from reminders r join invoices i on i.id = r."invoiceId" join loads l on l.id = i."loadId" left join brokers b on b.id = r."brokerId"
    left join email_messages em on em."resendId" = r."emailId"
    where r."companyId" = ${companyId} and ${where}`);
}

/** The words of a reminder: the office's edits if any, else the default. Days late counted on `day`. */
function render(co: any, r: any, tz: string, day: string) {
  const dueOn = localDay(r.dueAt, tz);
  const late = dayNum(day) - dayNum(dueOn);
  const balance = round2(r.total - (r.amountPaid ?? 0));
  const part = r.amountPaid ? ` (${money(balance)} still open of ${money(r.total)})` : '';
  const when = late > 0 ? `was due on ${prettyDay(dueOn)}, ${late} day${late === 1 ? '' : 's'} ago` : late === 0 ? `is due today, ${prettyDay(dueOn)}` : `is due on ${prettyDay(dueOn)}`;
  const subject = r.subject || `${co.name} - invoice ${r.number} for load #${r.loadNumber} - ${late > 0 ? `${late} day${late === 1 ? '' : 's'} past due` : 'payment reminder'}`;
  const message = r.message ||
    `Hello,\n\nA friendly reminder that invoice ${r.number} for load #${r.loadNumber}, ${money(r.total)}${part}, ${when}. The invoice with the rate confirmation and signed proof of delivery is attached.\n\nIf it's already paid, thank you. Please reply with the payment date and check or ACH number so we can match it.\n\nThanks,\n${co.name}`;
  return { subject, message, daysLate: late, balance, dueOn };
}

const reminderOut = (co: any, tz: string, day: string) => (r: any) => {
  const w = render(co, r, tz, day);
  return {
    id: r.id, invoiceId: r.invoiceId, brokerId: r.brokerId, brokerName: r.brokerName ?? '', to: r.brokerEmail ?? '', number: r.number, loadNumber: r.loadNumber,
    kind: r.kind, step: Number(String(r.kind).split('+')[1] ?? 0), dueOn: r.dueOn, status: r.status, error: r.error, sentAt: r.sentAt, sentBy: r.sentBy,
    emailStatus: r.emailStatus, bounced: !!r.emailBouncedAt, edited: !!(r.subject || r.message),
    daysLate: w.daysLate, balance: w.balance, subject: w.subject, message: w.message,
  };
};

/** The queue the office sees: waiting and failed reminders, after building today's. */
export async function remindersDue(companyId: string, asOf?: string) {
  const built = await buildQueue(companyId, asOf);
  const { co, tz } = await companyCtx(companyId);
  const list = await reminderRows(companyId, sql`r.status in ('queued', 'failed', 'sending') and i.status = 'sent'`);
  const settings = reminderSettings(co);
  const [used] = await sql`select count(*)::int as n from reminders where "companyId" = ${companyId} and status = 'sent' and "sentBy" <> 'auto'`;
  return {
    day: built.day,
    reminders: list.map(reminderOut(co, tz, built.day)).sort((a, b) => b.daysLate - a.daysLate),
    settings,
    /** "Send automatically" is offered only after the office has sent from the queue. */
    canAuto: used.n > 0 && has.email(),
    email: has.email(),
  };
}

export async function editReminder(companyId: string, reminderId: string, b: { subject?: string | null; message?: string | null }) {
  const patch: Record<string, unknown> = {};
  if (b.subject !== undefined) patch.subject = b.subject ? String(b.subject).replace(/[\r\n]+/g, ' ').trim().slice(0, 200) || null : null;
  if (b.message !== undefined) patch.message = b.message ? String(b.message).trim().slice(0, 4000) || null : null;
  if (!Object.keys(patch).length) throw new CollectionsError(422, 'Nothing to change.');
  const [r] = await sql`update reminders set ${setFields(patch)} where id = ${reminderId} and "companyId" = ${companyId} and status in ('queued', 'failed') returning id`;
  if (!r) throw new CollectionsError(409, 'This reminder was already sent or skipped.');
  const { co, tz } = await companyCtx(companyId);
  const [x] = await reminderRows(companyId, sql`r.id = ${reminderId}`);
  return reminderOut(co, tz, localDay(new Date(), tz))(x);
}

export async function skipReminders(companyId: string, ids: string[], userId: string) {
  if (!ids?.length) throw new CollectionsError(422, 'Pick the reminders to skip.');
  const r = await sql`update reminders set status = 'skipped', "sentBy" = ${userId}, "sentAt" = now() where "companyId" = ${companyId} and id in ${sql(ids)} and status in ('queued', 'failed') returning id`;
  return { skipped: r.length };
}

async function replyTo(co: any, userId?: string) {
  if (co.settings?.officeEmails?.length) return co.settings.officeEmails as string[];
  if (!userId || userId === 'auto') return [];
  const [u] = await sql`select email from users where id = ${userId} and role = 'office'`;
  return u?.email ? [u.email as string] : [];
}

const textHtml = (s: string) => escapeHtml(s).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');

/**
 * Send reminders the office picked (or, with auto on, the cron job). Retry-safe: a reminder is claimed before it
 * is sent, so two clicks or a crashed run never email twice (the Resend idempotency key covers a crash after
 * Resend took the email). A failed send stays in the queue with the error.
 */
export async function sendReminders(companyId: string, ids: string[], userId: string) {
  if (!ids?.length) throw new CollectionsError(422, 'Pick the reminders to send.');
  if (companyId === DEMO_CO) throw new CollectionsError(409, "The demo company doesn't send email.");
  if (!has.email()) throw new CollectionsError(501, 'Email sending is not set up on the server (RESEND_API_KEY).');
  const claimed = await sql`update reminders set status = 'sending', "claimedAt" = now()
    where "companyId" = ${companyId} and id in ${sql(ids)}
      and (status in ('queued', 'failed') or (status = 'sending' and "claimedAt" < now() - interval '10 minutes')) returning id`;
  const { co, tz } = await companyCtx(companyId);
  const day = localDay(new Date(), tz);
  const results: { id: string; status: string; error?: string }[] = [];
  const reply = await replyTo(co, userId);
  for (const { id: rid } of claimed) {
    const [r] = await reminderRows(companyId, sql`r.id = ${rid}`);
    if (r.invoiceStatus !== 'sent') {
      await sql`update reminders set status = 'cancelled' where id = ${rid}`;
      results.push({ id: rid, status: 'cancelled' });
      continue;
    }
    if (!r.brokerEmail) {
      const error = "Add the broker's billing email first.";
      await sql`update reminders set status = 'failed', error = ${error} where id = ${rid}`;
      results.push({ id: rid, status: 'failed', error });
      continue;
    }
    const w = render(co, r, tz, day);
    const f = r.packetKey ? await getFile(r.packetKey) : null;
    try {
      const sent = await mail.send({
        kind: 'reminder', companyId, fromName: co.name, replyTo: reply, to: [r.brokerEmail], invoiceIds: [r.invoiceId],
        subject: w.subject,
        html: `${textHtml(w.message)}<table cellpadding="6" style="border-collapse:collapse"><tr><td>Invoice</td><td>${escapeHtml(r.number)}</td></tr><tr><td>Load</td><td>#${escapeHtml(r.loadNumber)}</td></tr><tr><td>Due</td><td>${prettyDay(w.dueOn)}</td></tr><tr><td>Open</td><td><b>${money(w.balance)}</b></td></tr></table>`,
        attachments: f ? [{ filename: `${r.number}_${String(r.loadNumber).replace(/[^\w-]/g, '')}.pdf`, content: f.data }] : [],
        idempotencyKey: mail.mailKey('reminder', companyId, rid),
      });
      await sql`update reminders set status = 'sent', "sentAt" = now(), "sentBy" = ${userId}, "emailId" = ${sent.id}, error = null where id = ${rid}`;
      results.push({ id: rid, status: 'sent' });
    } catch (e) {
      const error = (e as Error).message.slice(0, 300);
      await sql`update reminders set status = 'failed', error = ${error} where id = ${rid}`;
      results.push({ id: rid, status: 'failed', error });
    }
  }
  for (const x of ids) if (!results.some((r) => r.id === x)) results.push({ id: x, status: 'not_waiting' });
  return { results };
}

export async function setReminderSettings(companyId: string, b: { auto?: boolean; schedule?: unknown }) {
  const { co } = await companyCtx(companyId);
  const cur = reminderSettings(co);
  const next = { ...cur };
  if (b.schedule !== undefined) {
    const s = b.schedule;
    if (!Array.isArray(s) || !s.length || s.length > 6 || s.some((n) => !Number.isInteger(n) || n < 0 || n > 120))
      throw new CollectionsError(422, 'The schedule is up to 6 days, each 0 to 120 days after the due date.');
    next.schedule = [...new Set(s as number[])].sort((a, b) => a - b);
  }
  if (b.auto !== undefined) {
    if (b.auto === true && !cur.auto) {
      if (!has.email()) throw new CollectionsError(501, 'Email sending is not set up on the server (RESEND_API_KEY).');
      const [used] = await sql`select count(*)::int as n from reminders where "companyId" = ${companyId} and status = 'sent' and "sentBy" <> 'auto'`;
      if (!used.n) throw new CollectionsError(409, 'Send reminders from the queue at least once before turning on automatic sending.');
    }
    next.auto = b.auto === true;
  }
  await saveSetting(companyId, 'reminders', next);
  return next;
}

/** Cron "reminders": build each company's queue; send it only where the office turned on automatic sending. */
export async function remindersJob(companyId: string) {
  const built = await buildQueue(companyId);
  const { co } = await companyCtx(companyId);
  if (!reminderSettings(co).auto || !has.email() || companyId === DEMO_CO) return { ...built, sent: 0 };
  // Bounced billing emails wait for the office to fix them.
  const due = await sql`select r.id from reminders r join invoices i on i.id = r."invoiceId" left join brokers b on b.id = r."brokerId"
    where r."companyId" = ${companyId} and r.status = 'queued' and i.status = 'sent' and b."emailBouncedAt" is null`;
  if (!due.length) return { ...built, sent: 0 };
  const { results } = await sendReminders(companyId, due.map((r: any) => r.id), 'auto');
  return { ...built, sent: results.filter((r) => r.status === 'sent').length, failed: results.filter((r) => r.status === 'failed').length };
}

// ---------------------------------------------------------------- statements

/** Build the statement PDF for one broker: their open invoices and aging, as of today. */
export async function statement(companyId: string, brokerId: string, userId?: string) {
  const { co, tz } = await companyCtx(companyId);
  const [b] = await sql`select id, name, email, mc, address from brokers where id = ${brokerId} and "companyId" = ${companyId}`;
  if (!b) throw new CollectionsError(404, 'Broker not found');
  const a = await aging(companyId);
  const g = a.brokers.find((x) => x.brokerId === brokerId);
  if (!g?.invoices.length) throw new CollectionsError(409, `Nothing is open with ${b.name}.`);
  const reply = await replyTo(co, userId);
  const pdf = await buildStatement({
    company: { name: co.name, mcNumber: co.mcNumber, remitTo: co.name, replyTo: reply[0], address: co.settings?.companyAddress || undefined, phone: co.settings?.companyPhone || undefined, remitInstructions: co.settings?.remitInstructions || undefined, timeZone: tz },
    broker: { name: b.name, mc: b.mc, email: b.email, address: b.address },
    asOf: a.asOf,
    invoices: g.invoices.map((i) => ({ number: i.number, loadNumber: i.loadNumber, sentAt: i.sentAt, dueAt: i.dueAt, daysLate: i.daysLate, total: i.total, paid: i.paid, balance: i.balance })),
    buckets: g.buckets,
    total: g.total,
  });
  const sid = id('st');
  const pdfKey = `${companyId}/statements/${a.asOf}_${sid}.pdf`;
  await putFile(pdfKey, pdf, 'application/pdf');
  await sql`insert into statements (id, "companyId", "brokerId", "pdfKey", total, "invoiceCount", "sentBy") values (${sid}, ${companyId}, ${brokerId}, ${pdfKey}, ${g.total}, ${g.invoices.length}, ${userId ?? null})`;
  return { id: sid, pdfKey, url: fileUrl(pdfKey, 3600), total: g.total, invoiceCount: g.invoices.length, asOf: a.asOf, to: b.email as string };
}

/** Email a statement the office built (and could look at) to the broker's billing address. */
export async function emailStatement(companyId: string, statementId: string, userId: string) {
  if (companyId === DEMO_CO) throw new CollectionsError(409, "The demo company doesn't send email.");
  if (!has.email()) throw new CollectionsError(501, 'Email sending is not set up on the server (RESEND_API_KEY).');
  const [s] = await sql`select s.*, b.name as "brokerName", b.email as "brokerEmail" from statements s join brokers b on b.id = s."brokerId" where s.id = ${statementId} and s."companyId" = ${companyId}`;
  if (!s) throw new CollectionsError(404, 'Statement not found');
  const st = row<any>(s);
  if (!st.brokerEmail) throw new CollectionsError(422, "Add the broker's billing email first.");
  const f = await getFile(st.pdfKey);
  if (!f) throw new CollectionsError(404, 'Statement file is missing. Build it again.');
  const { co } = await companyCtx(companyId);
  const sent = await mail.send({
    kind: 'statement', companyId, fromName: co.name, replyTo: await replyTo(co, userId), to: [st.brokerEmail],
    subject: `${co.name} (${co.mcNumber}) - statement of open invoices - ${money(st.total)}`,
    html: `<p>Hello,</p><p>Attached is our statement of ${st.invoiceCount} open invoice${st.invoiceCount === 1 ? '' : 's'} with ${escapeHtml(st.brokerName)}, ${money(st.total)} in total, so your team can pay them in one run.</p><p>If anything on it is already paid, please reply with the payment date and reference so we can match it.</p><p>Thanks,<br>${escapeHtml(co.name)}</p>`,
    attachments: [{ filename: `Statement_${String(co.name).replace(/[^\w-]+/g, '_')}_${new Date(st.createdAt).toISOString().slice(0, 10)}.pdf`, content: f.data }],
    idempotencyKey: mail.mailKey('statement', companyId, statementId, st.brokerEmail),
  }).catch((e) => { throw new CollectionsError(502, `Could not email the statement: ${(e as Error).message}`); });
  await sql`update statements set "emailedTo" = ${json([st.brokerEmail])}::jsonb, "emailId" = ${sent.id}, "sentBy" = ${userId} where id = ${statementId}`;
  return { id: statementId, emailedTo: [st.brokerEmail as string] };
}

/** Every reminder and statement sent (or skipped), newest first: "we reminded you on the 3rd". */
export async function collectionsLog(companyId: string, brokerId?: string) {
  const rem = rows<any>(await sql`select r.id, r."invoiceId", r."brokerId", r.kind, r.status, r."sentAt", r."sentBy", r.error, i.number, l."loadNumber", b.name as "brokerName",
      coalesce(em.status, case when r.status = 'sent' then 'sent' end) as "emailStatus", u.name as "byName"
    from reminders r join invoices i on i.id = r."invoiceId" join loads l on l.id = i."loadId" left join brokers b on b.id = r."brokerId"
    left join email_messages em on em."resendId" = r."emailId" left join users u on u.id = r."sentBy"
    where r."companyId" = ${companyId} and r.status in ('sent', 'skipped') ${brokerId ? sql`and r."brokerId" = ${brokerId}` : sql``}
    order by r."sentAt" desc limit 200`);
  const st = rows<any>(await sql`select s.id, s."brokerId", s.total, s."invoiceCount", s."emailedTo", s."createdAt", s."pdfKey", b.name as "brokerName", em.status as "emailStatus", u.name as "byName"
    from statements s join brokers b on b.id = s."brokerId" left join email_messages em on em."resendId" = s."emailId" left join users u on u.id = s."sentBy"
    where s."companyId" = ${companyId} and s."emailId" is not null ${brokerId ? sql`and s."brokerId" = ${brokerId}` : sql``}
    order by s."createdAt" desc limit 100`);
  const items = [
    ...rem.map((r) => ({ type: 'reminder' as const, id: r.id, at: r.sentAt, brokerId: r.brokerId, brokerName: r.brokerName ?? '', status: r.status, emailStatus: r.emailStatus,
      text: `${r.status === 'skipped' ? 'Skipped reminder' : 'Reminder'} for ${r.number} (load #${r.loadNumber}), ${r.kind === 'due+0' ? 'on the due date' : `${r.kind.split('+')[1]} days late`}`, by: r.sentBy === 'auto' ? 'Automatic' : r.byName })),
    ...st.map((s) => ({ type: 'statement' as const, id: s.id, at: s.createdAt, brokerId: s.brokerId, brokerName: s.brokerName, status: 'sent', emailStatus: s.emailStatus ?? 'sent',
      text: `Statement of ${s.invoiceCount} invoice${s.invoiceCount === 1 ? '' : 's'}, ${money(s.total)}, to ${(s.emailedTo ?? []).join(', ')}`, by: s.byName, url: fileUrl(s.pdfKey, 3600) })),
  ];
  return items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

// ---------------------------------------------------------------- days-to-pay

const stat = (x: any): Stat => ({ median: Math.round(Number(x.median)), p75: Math.round(Number(x.p75)), invoices: Number(x.n), ...(x.companies !== undefined ? { companies: Number(x.companies) } : {}) });

/**
 * This company's own days-to-pay per broker: paid invoices, sent to paid, last 12 months; median and 75th
 * percentile; at least 3 paid invoices. Short pays count as paid; factored invoices count once the biller recorded
 * the broker's payment (paid date).
 */
export async function ownDaysToPayAll(companyId: string) {
  const r = await sql`select l."brokerId", count(*)::int as n,
      percentile_cont(0.5) within group (order by extract(epoch from i."paidAt" - i."sentAt") / 86400) as median,
      percentile_cont(0.75) within group (order by extract(epoch from i."paidAt" - i."sentAt") / 86400) as p75
    from invoices i join loads l on l.id = i."loadId"
    where i."companyId" = ${companyId} and i.status = 'paid' and i."paidAt" is not null and i."sentAt" is not null and i."paidAt" >= i."sentAt"
      and i."paidAt" > now() - interval '12 months' and l."brokerId" is not null
    group by l."brokerId" having count(*) >= 3`;
  return new Map<string, Stat>(r.map((x: any) => [x.brokerId, stat(x)]));
}

const sharing = (co: any) => co.settings?.shareDaysToPay?.on === true;

/** Write one settings key the way PATCH /settings does (read, change, write the whole object). */
async function saveSetting(companyId: string, key: string, value: unknown) {
  await sql.begin(async (tx) => {
    const [r] = await tx`select settings from companies where id = ${companyId} for update`;
    const cur = typeof r.settings === 'string' ? JSON.parse(r.settings) : r.settings;
    await tx`update companies set settings = ${json({ ...cur, [key]: value })}::jsonb where id = ${companyId}`;
  });
}

/**
 * Network days-to-pay per broker MC: only companies that chose to share, only when 5+ companies and 20+ paid
 * invoices are behind it, and only the aggregate leaves the query (no names, amounts or per-company counts).
 * Shown only to companies that share (give to get) and only with NETWORK_DTP on.
 */
export async function networkDaysToPay(companyId: string, mcs: string[]) {
  const out = new Map<string, Stat>();
  if (!env.networkDaysToPay) return out;
  const { co } = await companyCtx(companyId);
  if (!sharing(co)) return out;
  const keys = [...new Set(mcs.map(normMc).filter(Boolean))];
  if (!keys.length) return out;
  const r = await sql`with paid as (
      select ltrim(regexp_replace(b.mc, '[^0-9]', '', 'g'), '0') as mc, i."companyId", extract(epoch from i."paidAt" - i."sentAt") / 86400 as d
      from invoices i join loads l on l.id = i."loadId" join brokers b on b.id = l."brokerId" join companies c on c.id = i."companyId"
      where (case when jsonb_typeof(c.settings) = 'string' then (c.settings #>> '{}')::jsonb else c.settings end) -> 'shareDaysToPay' ->> 'on' = 'true' and i.status = 'paid' and i."sentAt" is not null and i."paidAt" >= i."sentAt"
        and i."paidAt" > now() - interval '12 months')
    select mc, count(*)::int as n, count(distinct "companyId")::int as companies,
      percentile_cont(0.5) within group (order by d) as median, percentile_cont(0.75) within group (order by d) as p75
    from paid where mc in ${sql(keys)}
    group by mc having count(distinct "companyId") >= ${NETWORK_MIN_COMPANIES} and count(*) >= ${NETWORK_MIN_INVOICES}`;
  for (const x of r) out.set(x.mc, stat(x));
  return out;
}

export const normMc = (mc?: string | null) => String(mc ?? '').replace(/\D/g, '').replace(/^0+/, '');

/** Own and network days-to-pay for every broker of the company: { [brokerId]: { own, network } }. */
export async function daysToPayAll(companyId: string) {
  const brokers = rows<any>(await sql`select id, mc from brokers where "companyId" = ${companyId}`);
  const [own, net] = await Promise.all([ownDaysToPayAll(companyId), networkDaysToPay(companyId, brokers.map((b) => b.mc))]);
  return Object.fromEntries(brokers.map((b) => [b.id, { own: own.get(b.id) ?? null, network: net.get(normMc(b.mc)) ?? null }]));
}

export async function daysToPay(companyId: string, brokerId: string) {
  const [b] = await sql`select id, mc from brokers where id = ${brokerId} and "companyId" = ${companyId}`;
  if (!b) throw new CollectionsError(404, 'Broker not found');
  const [own, net] = await Promise.all([ownDaysToPayAll(companyId), networkDaysToPay(companyId, [b.mc])]);
  return { own: own.get(brokerId) ?? null, network: net.get(normMc(b.mc)) ?? null };
}

export async function setSharing(companyId: string, on: boolean, userId: string) {
  const v = { on: !!on, by: userId, at: new Date().toISOString() };
  await saveSetting(companyId, 'shareDaysToPay', v);
  return v;
}

// ---------------------------------------------------------------- broker authority (lookup from plan 15)

/** Look up one broker and cache the answer on the broker row. null when the lookup isn't available. */
export async function checkAuthority(companyId: string, brokerId: string) {
  const look = brokerAuthority();
  if (!look.configured()) return null;
  const [b] = await sql`select id, mc, dot from brokers where id = ${brokerId} and "companyId" = ${companyId}`;
  if (!b) throw new CollectionsError(404, 'Broker not found');
  const key = b.mc || (b.dot ? `DOT ${b.dot}` : '');
  if (!key) return null;
  const a = await look.lookup(key);
  if (!a) return null;
  await sql`update brokers set fmcsa = ${json(a)}::jsonb, "fmcsaCheckedAt" = now(), dot = coalesce(dot, ${a.dotNumber ?? null}) where id = ${brokerId}`;
  return a;
}

/** Cron "fmcsa": refresh brokers that still owe money, at most once a day each. */
export async function authorityJob(companyId: string) {
  if (!brokerAuthority().configured()) return { checked: 0, inactive: 0, configured: false };
  const due = await sql`select distinct b.id from brokers b join loads l on l."brokerId" = b.id join invoices i on i."loadId" = l.id
    where b."companyId" = ${companyId} and i.status = 'sent' and (b."fmcsaCheckedAt" is null or b."fmcsaCheckedAt" < now() - interval '20 hours')`;
  let inactive = 0;
  for (const { id: bid } of due) {
    const a = await checkAuthority(companyId, bid).catch(() => null);
    if (a?.brokerAuthority === 'inactive') inactive++;
  }
  return { checked: due.length, inactive };
}

// ---------------------------------------------------------------- end of day

/** "Overdue: $X across N invoices", plus authority warnings, for the end-of-day email. */
export async function eodSummary(companyId: string) {
  const a = await aging(companyId);
  return { overdue: a.overdue, warnings: a.warnings.map((w) => w.message) };
}

// ---------------------------------------------------------------- routes (office only)

export function routes(app: Hono<Env>) {
  const fail = (c: any, e: unknown) => {
    if (e instanceof CollectionsError) return c.json({ error: e.message }, e.status);
    throw e;
  };
  const wrap = (fn: (c: any) => Promise<unknown>) => async (c: any) => {
    try {
      const out = await fn(c);
      return out instanceof Response ? out : c.json(out);
    } catch (e) {
      return fail(c, e);
    }
  };
  const cid = (c: any) => c.get('session').companyId as string;
  const uid = (c: any) => c.get('session').userId as string;

  app.get('/collections', officeOnly, wrap((c) => aging(cid(c), c.req.query('asOf'))));
  app.get('/collections/reminders', officeOnly, wrap((c) => remindersDue(cid(c), c.req.query('asOf'))));
  app.post('/collections/reminders/send', officeOnly, wrap(async (c) => sendReminders(cid(c), (await c.req.json()).ids, uid(c))));
  app.post('/collections/reminders/skip', officeOnly, wrap(async (c) => skipReminders(cid(c), (await c.req.json()).ids, uid(c))));
  app.patch('/collections/reminders/:id', officeOnly, wrap(async (c) => editReminder(cid(c), c.req.param('id'), await c.req.json())));
  app.put('/collections/settings', officeOnly, wrap(async (c) => setReminderSettings(cid(c), await c.req.json())));
  app.get('/collections/log', officeOnly, wrap((c) => collectionsLog(cid(c), c.req.query('brokerId') || undefined)));
  app.post('/collections/statements', officeOnly, wrap(async (c) => {
    const s = await statement(cid(c), String((await c.req.json()).brokerId ?? ''), uid(c));
    const { pdfKey, ...out } = s;
    return c.json(out, 201);
  }));
  app.post('/collections/statements/:id/email', officeOnly, wrap((c) => emailStatement(cid(c), c.req.param('id'), uid(c))));
  app.get('/collections/days-to-pay', officeOnly, wrap((c) => daysToPayAll(cid(c))));
  app.get('/brokers/:id/days-to-pay', officeOnly, wrap((c) => daysToPay(cid(c), c.req.param('id'))));
  app.put('/settings/share-days-to-pay', officeOnly, wrap(async (c) => setSharing(cid(c), (await c.req.json()).on === true, uid(c))));
  app.post('/brokers/:id/authority', officeOnly, wrap(async (c) => {
    if (!brokerAuthority().configured()) return c.json({ error: 'Broker authority lookup (FMCSA) isn\'t turned on yet.' }, 501);
    const a = await checkAuthority(cid(c), c.req.param('id'));
    return a ?? c.json({ error: 'No FMCSA record found for that MC or DOT number.' }, 404);
  }));
}
