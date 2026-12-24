// Rate cons by email (plan 01). Each company has an address <slug>-<token>@INBOUND_EMAIL_DOMAIN. Resend receives the
// mail and posts email.received (metadata only); we answer 200 at once, then fetch the email and its attachments,
// read each PDF or photo with the same reader as Book a load, and make a draft load the office confirms.
// Nothing becomes a load without the office booking it.
import * as usage from './usage';
import { sniffType } from './filetype';
import type { Hono } from 'hono';
import { AiUnavailable, readRateCon } from './ai';
import { officeOnly, type Env } from './auth';
import { matchBroker, rateConForm } from './brokers';
import { id, json, row, rows, sql } from './db';
import { env, has } from './env';
import * as driverEmail from './driver-email';
import * as mail from './mail';
import * as factorImport from './factor-import';
import { recordCost } from './plans';
import { extFor, fileUrl, putFile } from './storage';

const MAX_FILE = 15 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
/** Images smaller than this are logos and signatures in the email, not rate cons (estimate). */
const MIN_IMAGE = 20 * 1024;
const MAX_TRIES = 3;
const DEMO_CO = 'co_demo';
const GMAIL_VERIFY_FROM = 'forwarding-noreply@google.com';

/**
 * The confirm link in Gmail's "confirm forwarding" email, or null. Only an https link whose host is google.com or
 * ends in .google.com counts: the sender's address can be forged, so the link the office is shown must be Google's.
 */
export function gmailVerifyLink(body: string): string | null {
  const found: URL[] = [];
  for (const m of body.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    try {
      const u = new URL(m[0].replace(/&amp;/g, '&'));
      if (u.protocol === 'https:' && !u.username && !u.password && !u.port && (u.hostname === 'google.com' || u.hostname.endsWith('.google.com'))) found.push(u);
    } catch { /* not a link */ }
  }
  const best = found.find((u) => /^mail(-settings)?\.google\.com$/.test(u.hostname) && u.pathname.startsWith('/mail/')) ?? found[0];
  return best ? best.href : null;
}

/** Background work in flight (the webhook answers before it finishes). */
export const pending = new Set<Promise<unknown>>();
const inBackground = (p: Promise<unknown>) => {
  const w = p.catch((e) => console.error('inbound email failed', e));
  pending.add(w);
  w.finally(() => pending.delete(w));
};

// ---------------------------------------------------------------- the address

const slug = (name: string) => name.toLowerCase().replace(/\b(llc|inc|co|corp|ltd)\b\.?/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'fleet';
const newToken = () => {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  return [...crypto.getRandomValues(new Uint8Array(12))].map((b) => abc[b % abc.length]).join('');
};
const addressFor = (name: string, token: string) => `${slug(name)}-${token}@${env.inboundDomain}`;

/** What Settings shows. Off (null) when INBOUND_EMAIL_DOMAIN isn't set. The demo company gets a sample that sends nothing. */
export async function inboundInfo(companyId: string) {
  if (!env.inboundDomain) return null;
  const [c] = await sql`select name, "inboundToken", "inboundRetired" from companies where id = ${companyId}`;
  if (!c) return null;
  const co = row<any>(c);
  if (companyId === DEMO_CO) return { address: `demo-sample@${env.inboundDomain}`, sample: true, retired: [], enabled: has.inbound() };
  return { address: addressFor(co.name, co.inboundToken), retired: (co.inboundRetired ?? []) as { address: string; retiredAt: string }[], enabled: has.inbound(), sample: false };
}

/** New address; the old one stops working at once (mail to it is dropped). */
export async function rotateAddress(companyId: string) {
  const [c] = await sql`select name, "inboundToken", "inboundRetired" from companies where id = ${companyId}`;
  const co = row<any>(c);
  const retired = [{ address: addressFor(co.name, co.inboundToken), retiredAt: new Date().toISOString() }, ...(co.inboundRetired ?? [])].slice(0, 5);
  await sql`update companies set "inboundToken" = ${newToken()}, "inboundRetired" = ${json(retired)}::text::jsonb where id = ${companyId}`;
  return inboundInfo(companyId);
}

const bareAddress = (s: string) => (s.match(/<([^>]+)>/)?.[1] ?? s).trim().toLowerCase();

/** The company an email was sent to: any To / Cc / forwarded-for address at our domain whose token is live. */
async function companyForRecipients(addrs: string[]) {
  for (const a of addrs.map(bareAddress)) {
    const [local, domain] = a.split('@');
    if (domain !== env.inboundDomain || !local) continue;
    // "+tag" (driver paperwork replies, driver-email.ts) still reaches the company.
    const token = local.split('+')[0].split('-').pop()!;
    if (token.length < 8) continue;
    const [c] = await sql`select id from companies where "inboundToken" = ${token}`;
    if (c && c.id !== DEMO_CO) return c.id as string;
  }
  return null;
}

// ---------------------------------------------------------------- the webhook

/** POST /integrations/resend/webhook: email.received plus the delivery events. Verifies the Svix signature on the raw body. */
export async function acceptWebhook(raw: string, h: (name: string) => string | undefined) {
  const headers = { id: h('svix-id'), timestamp: h('svix-timestamp'), signature: h('svix-signature') };
  if (!mail.verifyWebhook(raw, headers)) return { status: 401 as const, body: { error: 'Bad signature' } };
  let event: any;
  try {
    event = JSON.parse(raw);
  } catch {
    return { status: 400 as const, body: { error: 'Bad payload' } };
  }
  const type = String(event?.type ?? '');
  if (!(await mail.firstDelivery(headers.id!, type))) return { status: 200 as const, body: { ok: true, duplicate: true } };
  try {
    if (type === 'email.received') return { status: 200 as const, body: await received(event.data ?? {}) };
    await mail.deliveryEvent(type, event.data);
    return { status: 200 as const, body: { ok: true } };
  } catch (e) {
    // Let Resend retry: forget the delivery so the retry is handled.
    await mail.forgetDelivery(headers.id!);
    throw e;
  }
}

async function received(d: any) {
  if (!has.inbound()) return { ok: true, ignored: 'inbound email is off' };
  const emailId = String(d.email_id ?? '');
  const to = [...(d.to ?? []), ...(d.cc ?? []), ...(d.bcc ?? []), ...(d.received_for ?? [])].map(String);
  const companyId = emailId ? await companyForRecipients(to) : null;
  // Unknown or retired address: logged and dropped. No bounce, so spammers get no backscatter.
  if (!companyId) {
    console.log(`inbound email ${emailId || '?'} to an unknown address dropped`);
    return { ok: true, ignored: 'unknown address' };
  }
  const [r] = await sql`insert into inbound_emails (id, "companyId", "resendEmailId", "fromAddr", subject)
    values (${id('in')}, ${companyId}, ${emailId}, ${bareAddress(String(d.from ?? ''))}, ${String(d.subject ?? '').slice(0, 300)})
    on conflict ("resendEmailId") do nothing returning id`;
  // Same email again (Resend retry): one set of drafts.
  if (!r) return { ok: true, duplicate: true };
  await recordCost(companyId, 'email_received', mail.EMAIL_COST_USD);
  inBackground(processInbound(r.id));
  return { ok: true };
}

// ---------------------------------------------------------------- reading the email

class Refused extends Error {}

function isHeic(b: Uint8Array) {
  if (b.length < 12) return false;
  const tag = String.fromCharCode(...b.slice(4, 8));
  const brand = String.fromCharCode(...b.slice(8, 12));
  return tag === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand);
}
const isEncryptedPdf = (b: Uint8Array) => new TextDecoder('latin1').decode(b.subarray(Math.max(0, b.length - 4096))).includes('/Encrypt') || new TextDecoder('latin1').decode(b.subarray(0, 4096)).includes('/Encrypt');

const FREE_MAIL = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'aol.com', 'icloud.com', 'live.com', 'msn.com']);

/** Known = an office user, an office email, a broker's email, or (for company domains) a broker's domain. */
async function isKnownSender(companyId: string, from: string) {
  if (!from.includes('@')) return false;
  const domain = from.split('@')[1];
  const [u] = await sql`select 1 from users where "companyId" = ${companyId} and role = 'office' and lower(email) = ${from}`;
  if (u) return true;
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  const office: string[] = (row<any>(c)?.settings?.officeEmails ?? []).map((x: string) => x.toLowerCase());
  if (office.includes(from)) return true;
  const brokers = rows<any>(await sql`select lower(email) as email from brokers where "companyId" = ${companyId} and email <> ''`);
  return brokers.some((b) => b.email === from || (!FREE_MAIL.has(domain) && b.email.endsWith(`@${domain}`)));
}

async function addDraft(d: { companyId: string; inbound: any; attachmentId: string; fileName?: string; pages?: { key: string; contentType: string }[]; reading?: ReturnType<typeof rateConForm>; brokerId?: string; reason?: string; knownSender: boolean }) {
  await sql`insert into rate_con_drafts (id, "companyId", "inboundEmailId", "attachmentId", "fileName", "pageKeys", fields, "lowConfidence", stops, source, reason, "fromAddr", subject, "knownSender", "brokerId")
    values (${id('rcd')}, ${d.companyId}, ${d.inbound.id}, ${d.attachmentId}, ${d.fileName ?? null}, ${json(d.pages ?? [])}::text::jsonb, ${json(d.reading?.fields ?? {})}::text::jsonb,
            ${json(d.reading?.lowConfidence ?? [])}::text::jsonb, ${json(d.reading?.stops ?? [])}::text::jsonb, ${d.reading?.source ?? null}, ${d.reason ?? null},
            ${d.inbound.fromAddr}, ${d.inbound.subject}, ${d.knownSender}, ${d.brokerId ?? null})
    on conflict ("inboundEmailId", "attachmentId") do nothing`;
}

/** Fetch the email, read each attachment, make drafts. Safe to run again: drafts are keyed by attachment. */
export async function processInbound(inboundId: string) {
  const [m0] = await sql`update inbound_emails set tries = tries + 1 where id = ${inboundId} and status in ('new', 'failed') returning *`;
  if (!m0) return;
  const m = row<any>(m0);
  const cid = m.companyId as string;
  try {
    const [{ n }] = await sql`select count(*)::int as n from rate_con_drafts where "companyId" = ${cid} and "createdAt" > now() - interval '1 day'`;
    if (n >= env.inboundDailyCap) {
      await sql`update inbound_emails set status = 'ignored', error = 'Daily limit reached' where id = ${m.id}`;
      return;
    }
    const email = await mail.getReceived(m.resendEmailId);
    m.fromAddr = bareAddress(email.from ?? m.fromAddr);
    m.subject = String(email.subject ?? m.subject).slice(0, 300);
    await sql`update inbound_emails set "fromAddr" = ${m.fromAddr}, subject = ${m.subject} where id = ${m.id}`;

    // Gmail's "confirm forwarding" email: show its link to the office, never click it ourselves.
    if (m.fromAddr === GMAIL_VERIFY_FROM) {
      const body = `${email.text ?? ''} ${email.html ?? ''}`;
      const link = gmailVerifyLink(body);
      await sql`update inbound_emails set kind = 'gmail_verify', "verifyLink" = ${link}, status = 'processed', error = null where id = ${m.id}`;
      return;
    }

    // Mail from an address on a driver's record is driver paperwork, not a rate con (driver-email.ts).
    if (await driverEmail.handleInbound(m, email)) return;

    const knownSender = await isKnownSender(cid, m.fromAddr);
    const co = row<any>((await sql`select name, "mcNumber", settings from companies where id = ${cid}`)[0]);
    const atts = (await mail.listAttachments(m.resendEmailId)).slice(0, MAX_ATTACHMENTS);
    const done = new Set(rows<any>(await sql`select "attachmentId" from rate_con_drafts where "inboundEmailId" = ${m.id}`).map((x) => x.attachmentId));
    let made = done.size;
    const notDocs: { id: string; name: string }[] = [];
    for (const a of atts) {
      if (done.has(a.id)) continue;
      const name = a.filename || 'attachment';
      const type = (a.content_type || '').toLowerCase();
      const isPdf = type.includes('pdf') || /\.pdf$/i.test(name);
      const isHeicName = /heic|heif/.test(type) || /\.hei[cf]$/i.test(name);
      const isImage = type.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(name) || isHeicName;
      // A CSV / Excel statement from the factor's address: a pending factor import for the office to review (factor-import.ts).
      if (await factorImport.isFactorStatement(cid, m.fromAddr, name, type)) {
        const data = a.size > MAX_FILE ? null : await mail.download(a.download_url, MAX_FILE);
        if (data) {
          const ok = await factorImport.queueFromEmail(cid, { filename: name, data, fromAddr: m.fromAddr }).then(() => true, (e) => { console.error('factor statement from email not read', (e as Error).message); return false; });
          if (ok) { made++; continue; }
        }
      }
      if (!isPdf && !isImage) { notDocs.push({ id: a.id, name }); continue; }
      if (isImage && a.size > 0 && a.size < MIN_IMAGE) continue; // logo or signature image
      const refuse = (reason: string) => addDraft({ companyId: cid, inbound: m, attachmentId: a.id, fileName: name, reason, knownSender }).then(() => made++);
      if (isHeicName) { await refuse(`${name} is an iPhone HEIC photo, which HaulBook can't read. Ask the broker for a PDF.`); continue; }
      if (a.size > MAX_FILE) { await refuse(`${name} is over 15 MB. Ask the broker for a smaller PDF.`); continue; }
      const data = await mail.download(a.download_url, MAX_FILE);
      if (!data) { await refuse(`${name} is over 15 MB. Ask the broker for a smaller PDF.`); continue; }
      if (isImage && data.length < MIN_IMAGE) continue;
      if (isHeic(data)) { await refuse(`${name} is an iPhone HEIC photo, which HaulBook can't read. Ask the broker for a PDF.`); continue; }
      if (isPdf && isEncryptedPdf(data)) { await refuse(`${name} is password-protected. Ask the broker to send it without a password.`); continue; }
      // The type comes from the file's bytes, never from the email's label (filetype.ts).
      const contentType = sniffType(data);
      if (!contentType) { await refuse(`${name} is not a PDF or photo HaulBook can read. Ask the broker for a PDF.`); continue; }
      const key = `${cid}/ratecons/email/${id('f')}.${extFor(contentType)}`;
      await putFile(key, data, contentType);
      const pages = [{ key, contentType }];
      try {
        // One of today's document reads (usage.ts), given back when the PDF's own text was enough.
        await usage.spend(cid, 'ai');
        const r = await readRateCon([{ data, contentType }], { carrierMc: co.mcNumber, carrierName: co.name }).catch(async (e) => { await usage.refund(cid, 'ai'); throw e; });
        if (!(r.cost > 0)) await usage.refund(cid, 'ai');
        await recordCost(cid, 'ai_rate_con', r.cost);
        const broker = await matchBroker(cid, r);
        await addDraft({ companyId: cid, inbound: m, attachmentId: a.id, fileName: name, pages, reading: rateConForm(r, broker?.id, co.settings?.timeZone), brokerId: broker?.id, knownSender });
      } catch (e) {
        const reason = e instanceof usage.EmailNotConfirmed
          ? `${name} was not read: confirm your email first (see the banner on Home). Open it and fill in the details by hand.`
          : e instanceof usage.UsageLimit
          ? `${name} was not read: today's limit of document reads is used up. Open it and fill in the details by hand.`
          : e instanceof AiUnavailable
          ? `${name} is a scan or photo, and AI reading is off on this server. Open it and fill in the details by hand.`
          : `${name} could not be read. Open it and fill in the details by hand.`;
        await addDraft({ companyId: cid, inbound: m, attachmentId: a.id, fileName: name, pages, reason, knownSender });
      }
      made++;
    }
    if (!made) {
      // Nothing readable: still show the email, with the reason.
      if (notDocs.length) for (const x of notDocs) await addDraft({ companyId: cid, inbound: m, attachmentId: x.id, fileName: x.name, reason: `${x.name} is not a PDF or photo. Ask the broker for a PDF.`, knownSender });
      else await addDraft({ companyId: cid, inbound: m, attachmentId: 'none', reason: 'No attachment. Open the email to see the rate con.', knownSender });
    }
    await sql`update inbound_emails set status = 'processed', error = null where id = ${m.id}`;
  } catch (e) {
    const msg = (e as Error).message.slice(0, 300);
    await sql`update inbound_emails set status = 'failed', error = ${msg} where id = ${m.id}`;
    const [k] = await sql`select kind from inbound_emails where id = ${m.id}`;
    if (m.tries >= MAX_TRIES && k?.kind !== 'driver_docs') {
      // Out of retries: the office still sees the email.
      await addDraft({ companyId: cid, inbound: m, attachmentId: 'failed', reason: `HaulBook could not fetch this email (${msg}). Ask the broker to send it again.`, knownSender: false });
    }
  }
}

/** Cron job "inbound": retry failed emails and ones stuck as new, with fresh download links. */
export async function retryInbound() {
  const todo = rows<any>(await sql`select id from inbound_emails where tries < ${MAX_TRIES}
    and (status = 'failed' or (status = 'new' and "receivedAt" < now() - interval '5 minutes')) order by "receivedAt" limit 100`);
  for (const t of todo) await processInbound(t.id);
  return { retried: todo.length };
}

// ---------------------------------------------------------------- what the office sees

const pagesOut = (p: { key: string; contentType?: string }[]) => (p ?? []).map((x) => (x.key.startsWith('sample:') ? { uri: x.key, key: x.key } : { key: x.key, uri: fileUrl(x.key) }));

/** Open drafts, with the load they duplicate (same load number already booked). */
export async function draftsFor(companyId: string) {
  const r = rows<any>(await sql`select d.*, l.id as "dupId", l."loadNumber" as "dupNumber" from rate_con_drafts d
    left join lateral (select id, "loadNumber" from loads where "companyId" = d."companyId" and d.fields->>'loadNumber' <> '' and lower("loadNumber") = lower(d.fields->>'loadNumber') order by "createdAt" desc limit 1) l on true
    where d."companyId" = ${companyId} and d.status = 'open' order by d."createdAt" desc limit 100`);
  return r.map(({ dupId, dupNumber, pageKeys, inboundEmailId, attachmentId, companyId: _c, ...d }) => ({
    ...d,
    pages: pagesOut(pageKeys),
    duplicateOf: dupId ? { loadId: dupId, loadNumber: dupNumber } : undefined,
  }));
}

/** Gmail "confirm forwarding" emails waiting for the office (last 7 days). */
export async function verificationsFor(companyId: string) {
  return rows<any>(await sql`select id, "fromAddr", subject, "verifyLink", "receivedAt" from inbound_emails
    where "companyId" = ${companyId} and kind = 'gmail_verify' and status = 'processed' and "receivedAt" > now() - interval '7 days' order by "receivedAt" desc`);
}

/** Booking from a draft (inside the booking transaction): close it so two clicks can't make two loads. Its pages, or null. */
export async function bookDraft(tx: typeof sql, companyId: string, draftId: string, loadId: string) {
  const [d] = await tx`update rate_con_drafts set status = 'booked', "loadId" = ${loadId} where id = ${draftId} and "companyId" = ${companyId} and status = 'open' returning "pageKeys"`;
  if (!d) return null;
  return (row<any>(d).pageKeys ?? []) as { key: string; contentType?: string }[];
}

/** Office routes. demoReading: the sample rate con the demo uses for "Try a sample". */
export function officeRoutes(app: Hono<Env>, demoReading: () => any) {
  app.get('/rate-con-drafts', officeOnly, async (c) => c.json(await draftsFor(c.get('session').companyId)));

  app.post('/rate-con-drafts/:id/dismiss', officeOnly, async (c) => {
    const r = await sql`update rate_con_drafts set status = 'dismissed' where id = ${c.req.param('id')} and "companyId" = ${c.get('session').companyId} and status = 'open' returning id`;
    return r.length ? c.json({ ok: true }) : c.json({ error: 'Not found' }, 404);
  });

  /** A revised rate con for a load already booked: attach it as that load's rate con (replaces the old one). */
  app.post('/rate-con-drafts/:id/attach', officeOnly, async (c) => {
    const s = c.get('session');
    const b = await c.req.json<{ loadId?: string }>().catch(() => ({}) as { loadId?: string });
    const [d] = (await draftsFor(s.companyId)).filter((x) => x.id === c.req.param('id'));
    if (!d) return c.json({ error: 'This draft was already booked or dismissed.' }, 404);
    const loadId = b.loadId || d.duplicateOf?.loadId;
    if (!loadId) return c.json({ error: 'Pick the load to attach it to.' }, 422);
    const [l] = await sql`select id from loads where id = ${loadId} and "companyId" = ${s.companyId}`;
    if (!l) return c.json({ error: 'Load not found' }, 404);
    const [raw] = await sql`update rate_con_drafts set status = 'attached', "loadId" = ${loadId} where id = ${d.id} and status = 'open' returning "pageKeys"`;
    if (!raw) return c.json({ error: 'This draft was already booked or dismissed.' }, 409);
    const pages = row<any>(raw).pageKeys ?? [];
    if (!pages.length) {
      await sql`update rate_con_drafts set status = 'open', "loadId" = null where id = ${d.id}`;
      return c.json({ error: 'This email has no rate con file to attach.' }, 422);
    }
    await sql`delete from documents where "loadId" = ${loadId} and type = 'rate_con'`;
    const docId = id('doc');
    await sql`insert into documents (id, "companyId", "loadId", type, pages, "uploadedBy", "uploadedById", "reviewStatus", "matchedBy")
      values (${docId}, ${s.companyId}, ${loadId}, 'rate_con', ${json(pages)}::text::jsonb, 'office', ${s.userId}, 'accepted', 'office')`;
    return c.json({ ok: true, loadId, documentId: docId });
  });

  /** Demo: a sample "emailed rate con", so the flow can be tried without real email. */
  app.post('/rate-con-drafts/sample', officeOnly, async (c) => {
    const s = c.get('session');
    if (s.companyId !== DEMO_CO) return c.json({ error: 'Samples are for the demo company.' }, 404);
    const r = demoReading();
    const broker = await matchBroker(s.companyId, r);
    const inboundId = id('in');
    await sql`insert into inbound_emails (id, "companyId", "resendEmailId", "fromAddr", subject, status) values (${inboundId}, ${s.companyId}, ${`sample-${inboundId}`}, 'dispatch@bluewater.example', ${`Rate confirmation ${r.loadNumber}`}, 'processed')`;
    await addDraft({ companyId: s.companyId, inbound: { id: inboundId, fromAddr: 'dispatch@bluewater.example', subject: `Rate confirmation ${r.loadNumber}` }, attachmentId: 'sample', fileName: 'RateCon.pdf',
      pages: [{ key: 'sample:ratecon', contentType: 'image/jpeg' }], reading: rateConForm({ ...r, stops: [], source: 'sample' }, broker?.id), brokerId: broker?.id, knownSender: true });
    return c.json(await draftsFor(s.companyId), 201);
  });

  app.post('/settings/inbound-address/rotate', officeOnly, async (c) => {
    const s = c.get('session');
    if (!env.inboundDomain) return c.json({ error: 'Rate cons by email isn\'t turned on yet.' }, 501);
    if (s.companyId === DEMO_CO) return c.json(await inboundInfo(s.companyId));
    return c.json(await rotateAddress(s.companyId));
  });

  /** Recent emails received, including ones refused (daily limit) or still failing. */
  app.get('/inbound-emails', officeOnly, async (c) =>
    c.json(rows(await sql`select id, "fromAddr", subject, "receivedAt", status, kind, error, tries from inbound_emails where "companyId" = ${c.get('session').companyId} order by "receivedAt" desc limit 50`)));

  app.post('/inbound-emails/:id/dismiss', officeOnly, async (c) => {
    const r = await sql`update inbound_emails set status = 'ignored' where id = ${c.req.param('id')} and "companyId" = ${c.get('session').companyId} returning id`;
    return r.length ? c.json({ ok: true }) : c.json({ error: 'Not found' }, 404);
  });

  /** Settings → Email: is sending working (domain, last delivery, last bounce)? */
  app.get('/email/status', officeOnly, async (c) => c.json(await mail.emailStatusFor(c.get('session').companyId)));
}
