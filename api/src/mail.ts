// Mail module (plan 01): every email HaulBook sends goes through send(), and every Resend webhook through
// verifyWebhook(). Resend is the only vendor: Emails API out, Receiving in. RESEND_API_BASE points tests at a fake.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { id, json, row, sql } from './db';
import { env, has } from './env';
import { recordCost } from './plans';
import * as usage from './usage';

export interface Attachment { filename: string; content: Uint8Array }

export type MailKind = 'packet' | 'factor_batch' | 'eod' | 'reset' | 'paperwork' | 'notice' | 'reminder' | 'statement' | 'driver_reply' | 'feedback' | 'confirm' | 'invite' | 'new_load';

export interface MailMessage {
  to: string[];
  subject: string;
  html: string;
  attachments?: Attachment[];
  kind: MailKind;
  /** Shown as "<fromName> via HaulBook". Omit for HaulBook's own mail (password reset). */
  fromName?: string;
  /** Where broker replies go: the office's mailbox, never a no-reply address. */
  replyTo?: string[];
  /** Same key = same email. Resend keeps keys 24 hours, so a retried Send never emails the broker twice. */
  idempotencyKey?: string;
  companyId?: string;
  invoiceIds?: string[];
  /** Extra headers, e.g. Auto-Submitted on automatic replies so other auto-responders stay quiet. */
  headers?: Record<string, string>;
}

/** Resend charges about $20 per 50,000 emails on Pro; received mail counts too. */
export const EMAIL_COST_USD = 0.0004;

const authHeaders = () => ({ Authorization: `Bearer ${env.resendKey}` });

/** The bare address in EMAIL_FROM ("HaulBook <billing@mail.haulbook.app>" or just the address). */
export const fromAddress = () => (env.emailFrom.match(/<([^>]+)>/)?.[1] ?? env.emailFrom).trim();

function fromHeader(name?: string) {
  if (!name) return env.emailFrom;
  // Quotes, angle brackets and line breaks can't be in a display name.
  const clean = name.replace(/["<>\r\n\\]/g, '').trim().slice(0, 60);
  return `"${clean} via HaulBook" <${fromAddress()}>`;
}

/** A stable key for "the same email": same kind, recipients and content markers. */
export function mailKey(...parts: unknown[]) {
  return new Bun.CryptoHasher('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 48);
}

export async function send(m: MailMessage): Promise<{ id: string }> {
  if (!has.email()) throw new Error('Email is not configured (set RESEND_API_KEY and EMAIL_FROM).');
  // A company's daily email allowance (usage.ts). HaulBook's own mail (password reset, feedback) has no company.
  if (m.companyId) await usage.spend(m.companyId, 'email', m.to.length);
  const body = {
    from: fromHeader(m.fromName),
    to: m.to,
    subject: m.subject,
    html: m.html,
    ...(m.replyTo?.length ? { reply_to: m.replyTo } : {}),
    ...(m.headers ? { headers: m.headers } : {}),
    tags: [{ name: 'kind', value: m.kind }],
    attachments: (m.attachments ?? []).map((a) => ({ filename: a.filename, content: Buffer.from(a.content).toString('base64') })),
  };
  let res: Response;
  try {
    res = await fetch(`${env.resendApiBase}/emails`, {
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/json', ...(m.idempotencyKey ? { 'Idempotency-Key': m.idempotencyKey } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    if (m.companyId) await usage.refund(m.companyId, 'email', m.to.length);
    await logFailed(m, `Email failed: ${(e as Error).message}`);
    throw new Error(`Email failed: ${(e as Error).message}`);
  }
  if (!res.ok) {
    if (m.companyId) await usage.refund(m.companyId, 'email', m.to.length);
    const msg = `Email failed (${res.status}): ${(await res.text()).slice(0, 200)}`;
    await logFailed(m, msg);
    throw new Error(msg);
  }
  const out = (await res.json()) as { id: string };
  // A retried send with the same key returns the same id: one row per real email.
  const [fresh] = await sql`insert into email_messages (id, "companyId", "resendId", kind, "to", "invoiceIds", status)
    values (${id('em')}, ${m.companyId ?? null}, ${out.id}, ${m.kind}, ${json(m.to)}::text::jsonb, ${json(m.invoiceIds ?? [])}::text::jsonb, 'sent')
    on conflict ("resendId") do nothing returning id`;
  if (fresh && m.companyId) await recordCost(m.companyId, 'email_sent', EMAIL_COST_USD * m.to.length);
  return out;
}

async function logFailed(m: MailMessage, error: string) {
  await sql`insert into email_messages (id, "companyId", kind, "to", "invoiceIds", status, error)
    values (${id('em')}, ${m.companyId ?? null}, ${m.kind}, ${json(m.to)}::text::jsonb, ${json(m.invoiceIds ?? [])}::text::jsonb, 'failed', ${error.slice(0, 300)})`.catch(() => {});
}

/**
 * Group attachments into emails under Resend's 40 MB limit (base64 adds a third, so 28 MB of files per email).
 * Order is kept; a single file over the limit still goes alone (and Resend will refuse it with a clear error).
 */
export function splitBySize(files: Attachment[], maxBytes = 28 * 1024 * 1024) {
  const out: Attachment[][] = [];
  let cur: Attachment[] = [], size = 0;
  for (const f of files) {
    if (cur.length && size + f.content.length > maxBytes) { out.push(cur); cur = []; size = 0; }
    cur.push(f);
    size += f.content.length;
  }
  if (cur.length) out.push(cur);
  return out.length ? out : [[]];
}

// ---------------------------------------------------------------- webhooks (Svix signatures)

/**
 * Resend signs webhooks with Svix: HMAC-SHA256 over "<svix-id>.<svix-timestamp>.<raw body>" with the base64 secret
 * after "whsec_". The signature header holds one or more "v1,<base64>" entries. Timestamps older than 5 minutes
 * (or that far in the future) are refused, so a captured request can't be replayed later.
 */
export function verifyWebhook(raw: string, headers: { id?: string; timestamp?: string; signature?: string }, now = Date.now()) {
  const secret = env.resendWebhookSecret;
  if (!secret || !headers.id || !headers.timestamp || !headers.signature) return false;
  const ts = Number(headers.timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300) return false;
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
  const expected = createHmac('sha256', key).update(`${headers.id}.${headers.timestamp}.${raw}`).digest();
  return headers.signature.split(' ').some((part) => {
    const [ver, sig] = part.split(',');
    if (ver !== 'v1' || !sig) return false;
    const got = Buffer.from(sig, 'base64');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

/** Remember a webhook delivery. false = seen before (Resend retried or someone replayed it). */
export async function firstDelivery(eventId: string, type: string) {
  const [r] = await sql`insert into resend_events (id, type) values (${eventId}, ${type}) on conflict (id) do nothing returning id`;
  return !!r;
}
export const forgetDelivery = (eventId: string) => sql`delete from resend_events where id = ${eventId}`;

const RANK: Record<string, number> = { failed: 0, sent: 1, delivered: 2, complained: 3, bounced: 4 };

/** email.delivered / email.bounced / email.complained: update the message, and flag a broker's bounced billing email. */
export async function deliveryEvent(type: string, data: any) {
  const status = ({ 'email.delivered': 'delivered', 'email.bounced': 'bounced', 'email.complained': 'complained' } as Record<string, string>)[type];
  const resendId = String(data?.email_id ?? '');
  if (!status || !resendId) return;
  const [m] = await sql`select * from email_messages where "resendId" = ${resendId}`;
  if (!m) return;
  const msg = row<any>(m);
  // A late "delivered" never hides a bounce.
  if ((RANK[status] ?? 0) >= (RANK[msg.status] ?? 0)) await sql`update email_messages set status = ${status}, "lastEventAt" = now() where id = ${msg.id}`;
  else await sql`update email_messages set "lastEventAt" = now() where id = ${msg.id}`;
  if (status === 'bounced' && msg.companyId && ['packet', 'reminder', 'statement'].includes(msg.kind)) {
    const to = (msg.to as string[]).map((x) => x.toLowerCase());
    if (to.length) await sql`update brokers set "emailBouncedAt" = now() where "companyId" = ${msg.companyId} and lower(email) in ${sql(to)}`;
  }
}

/** Latest email state per invoice, for the Billing pills. */
export async function invoiceEmailStates(companyId: string) {
  const r = await sql`select "invoiceIds", status, "createdAt", "lastEventAt", "to" from email_messages
    where "companyId" = ${companyId} and kind in ('packet', 'factor_batch') and "createdAt" > now() - interval '180 days' order by "createdAt"`;
  const out = new Map<string, { status: string; at: string; to: string[] }>();
  for (const x of r.map((y: any) => row<any>(y))) for (const inv of x.invoiceIds ?? []) out.set(inv, { status: x.status, at: x.lastEventAt ?? x.createdAt, to: x.to });
  return out;
}

// ---------------------------------------------------------------- Resend Receiving API

export class ResendError extends Error {}

async function resendGet<T>(path: string): Promise<T> {
  const res = await fetch(`${env.resendApiBase}${path}`, { headers: authHeaders(), signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new ResendError(`Resend ${res.status} on ${path.split('/').slice(0, 3).join('/')}`);
  return (await res.json()) as T;
}

export interface ReceivedEmail { id: string; from: string; to: string[]; subject: string; text?: string; html?: string; headers?: Record<string, string> | { name: string; value: string }[] }
export interface ReceivedAttachment { id: string; filename: string; size: number; content_type: string; download_url: string; expires_at?: string }

export const getReceived = (emailId: string) => resendGet<ReceivedEmail>(`/emails/receiving/${encodeURIComponent(emailId)}`);
export async function listAttachments(emailId: string) {
  return (await resendGet<{ data: ReceivedAttachment[] }>(`/emails/receiving/${encodeURIComponent(emailId)}/attachments`)).data ?? [];
}
/** download_url is a signed link that works for an hour. */
export async function download(url: string, maxBytes: number) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new ResendError(`Attachment download failed (${res.status})`);
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > maxBytes) return null;
  const data = new Uint8Array(await res.arrayBuffer());
  return data.length > maxBytes ? null : data;
}

// ---------------------------------------------------------------- go-live status (Settings → Email)

let domainCache: { at: number; value: { name: string; status: string } | null } | null = null;

/** The sending domain as Resend sees it ("verified", "pending", ...). Cached 10 minutes; null if unknown. */
export async function sendingDomain() {
  if (!has.email()) return null;
  if (domainCache && Date.now() - domainCache.at < 600_000) return domainCache.value;
  const host = fromAddress().split('@')[1]?.toLowerCase() ?? '';
  let value: { name: string; status: string } | null = null;
  try {
    const r = await resendGet<{ data: { name: string; status: string }[] }>('/domains');
    const d = (r.data ?? []).find((x) => x.name.toLowerCase() === host);
    value = d ? { name: d.name, status: d.status } : { name: host, status: 'not added' };
  } catch {
    value = null;
  }
  domainCache = { at: Date.now(), value };
  return value;
}

export interface EmailStatusInput {
  configured: boolean;
  domain: { name: string; status: string } | null;
  lastDelivered?: { at: string; to: string[] } | null;
  lastBounce?: { at: string; to: string[] } | null;
  lastFailed?: { at: string; error: string } | null;
}

/** One plain answer for the owner: is email working? */
export function emailStatus(i: EmailStatusInput) {
  if (!i.configured) return { state: 'off' as const, title: 'Email is off', detail: 'Set RESEND_API_KEY and EMAIL_FROM on the server (a verified sending domain in Resend).' };
  if (i.domain && i.domain.status !== 'verified')
    return { state: 'setup' as const, title: 'Sending domain not verified', detail: `Resend shows ${i.domain.name} as "${i.domain.status}". Add its SPF and DKIM records in DNS.` };
  const recent = (x?: { at: string } | null) => !!x && Date.now() - Date.parse(x.at) < 14 * 864e5;
  if (i.lastBounce && (!i.lastDelivered || i.lastBounce.at > i.lastDelivered.at) && recent(i.lastBounce))
    return { state: 'warning' as const, title: 'Last email bounced', detail: `To ${i.lastBounce.to.join(', ')}. Check that address.` };
  if (recent(i.lastDelivered)) return { state: 'working' as const, title: 'Working', detail: `Last delivered ${i.lastDelivered!.at.slice(0, 10)} to ${i.lastDelivered!.to.join(', ')}.` };
  if (i.lastFailed && recent(i.lastFailed)) return { state: 'warning' as const, title: 'Last send failed', detail: i.lastFailed.error };
  return { state: 'ready' as const, title: 'Ready', detail: 'Email is set up. Nothing delivered yet.' };
}

export async function emailStatusFor(companyId: string) {
  const [delivered] = await sql`select "lastEventAt" as at, "to" from email_messages where "companyId" = ${companyId} and status = 'delivered' order by "lastEventAt" desc limit 1`;
  const [bounce] = await sql`select "lastEventAt" as at, "to" from email_messages where "companyId" = ${companyId} and status in ('bounced', 'complained') order by "lastEventAt" desc limit 1`;
  const [failed] = await sql`select "createdAt" as at, error from email_messages where "companyId" = ${companyId} and status = 'failed' order by "createdAt" desc limit 1`;
  const r = (x: any) => (x ? row<any>(x) : null);
  const input: EmailStatusInput = { configured: has.email(), domain: await sendingDomain(), lastDelivered: r(delivered), lastBounce: r(bounce), lastFailed: r(failed) };
  return { ...emailStatus(input), sending: input.configured, from: has.email() ? fromAddress() : null, domain: input.domain, lastDelivered: input.lastDelivered, lastBounce: input.lastBounce, inbound: has.inbound(), webhooks: !!env.resendWebhookSecret };
}
