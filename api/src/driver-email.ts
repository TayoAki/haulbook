// Driver paperwork by email. Drivers who already email photos of their paperwork keep doing it: mail to the company's
// inbound address (intake.ts) FROM an address on a driver's record is filed like an app scan on the right load, and
// the driver gets a short reply. Office paperwork and rescan requests can go out by email too; the driver's reply
// (tagged [HB-REQ-xxxx] in the subject and a plus-address) files straight onto that load and closes the request.
// Everything else that reaches the inbound address (brokers, the office) still goes to the rate con flow.
import * as usage from './usage';
import { classifyDocument } from './ai';
import { id, json, row, rows, sql } from './db';
import { env, has } from './env';
import * as mail from './mail';
import { extractFields, matchLoad } from './ocr';
import { pdfText } from './ratecon';

export type Lang = 'en' | 'es';
type DocSession = { companyId: string; userId: string; role: 'driver' };
type SaveOpts = { loadId: string | null; type: string; files: unknown[]; ocrText?: string; matchedBy?: string | null };
interface Hooks {
  save: (s: DocSession, o: SaveOpts) => Promise<any>;
  closeRequests: (loadId: string, type: string) => Promise<void>;
  keepsExistingPod: (loadId: string) => Promise<boolean>;
  beforeRemove: (where: { loadId?: string | null; type?: string; keepId?: string }, actorUserId: string, why: string) => Promise<void>;
}
let hooks: Hooks | null = null;
/** routes.ts hands over the app's own document saving, so emailed paperwork gets exactly the same checks. */
export const useDocumentSaver = (h: Hooks) => { hooks = h; };

const MAX_FILE = 15 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
/** Logos and signature images in an email are smaller than this; phone photos of paper are far bigger (estimate). */
const MIN_IMAGE = 10 * 1024;
const REPLIES_PER_HOUR = 5;
const REPLIES_PER_DAY = 20;
const CHECK_WAIT_MS = 30_000;
const MAX_EMAILS = 3;

// ---------------------------------------------------------------- settings and driver records

export function driverEmailSettings(settings: any) {
  const d = settings?.driverEmail ?? {};
  // newLoads: a driver with an email address is emailed each load they are put on (on unless turned off).
  return { enabled: d.enabled !== false, alsoEmailRequests: d.alsoEmailRequests === true, newLoads: d.newLoads !== false };
}

/** PATCH /settings: { driverEmail: { enabled?, alsoEmailRequests? } }. */
export function settingsPatch(b: any, current: any) {
  if (!b || typeof b.driverEmail !== 'object' || !b.driverEmail) return {};
  const cur = driverEmailSettings(current);
  const x = b.driverEmail;
  return { driverEmail: { enabled: typeof x.enabled === 'boolean' ? x.enabled : cur.enabled, alsoEmailRequests: typeof x.alsoEmailRequests === 'boolean' ? x.alsoEmailRequests : cur.alsoEmailRequests, newLoads: typeof x.newLoads === 'boolean' ? x.newLoads : cur.newLoads } };
}

/** What Settings shows: the address drivers send to (the company's inbound address) and the switches. canSend: outgoing email works, which is all the new-load email needs. */
export function settingsOut(settings: any, inbound: { address: string; sample?: boolean } | null) {
  return { ...driverEmailSettings(settings), address: inbound?.address ?? null, available: has.inbound() && has.email(), canSend: has.email() };
}

export const status = () => ({ driverEmail: has.inbound() && has.email() });

const EMAIL_RE = /^[^\s@<>(),;:"'\[\]]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;
const bare = (s: string) => (s.match(/<([^>]+)>/)?.[1] ?? s).trim().toLowerCase();

/**
 * The driver form's email field: "emails" (list or comma separated text) and "emailLang". undefined = not in the
 * body; a string = the error to show.
 */
export async function cleanDriverEmails(companyId: string, driverId: string | null, b: any): Promise<{ emails?: string[]; emailLang?: Lang | null } | string | undefined> {
  const out: { emails?: string[]; emailLang?: Lang | null } = {};
  if ('emailLang' in (b ?? {})) out.emailLang = b.emailLang === 'es' ? 'es' : b.emailLang === 'en' ? 'en' : null;
  if (b && ('emails' in b || 'email' in b)) {
    const raw = b.emails ?? b.email;
    const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,;]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
    const emails = [...new Set(list)];
    if (emails.length > MAX_EMAILS) return `Up to ${MAX_EMAILS} email addresses per driver.`;
    for (const e of emails) {
      if (!EMAIL_RE.test(e)) return `${e} is not an email address.`;
      if (env.inboundDomain && e.endsWith(`@${env.inboundDomain}`)) return 'Use the driver\'s own email, not the HaulBook address.';
      const [other] = await sql`select name from users where "companyId" = ${companyId} and role = 'driver' and id <> ${driverId ?? ''} and emails @> ${json([e])}::text::jsonb`;
      if (other) return `${e} is already on ${other.name}'s record.`;
      const [office] = await sql`select 1 from users where "companyId" = ${companyId} and role = 'office' and lower(email) = ${e}`;
      if (office) return `${e} is an office login. Mail from it is read as rate cons, not driver paperwork.`;
    }
    out.emails = emails;
  }
  return Object.keys(out).length ? out : undefined;
}

export async function saveDriverEmails(driverId: string, v: { emails?: string[]; emailLang?: Lang | null }) {
  if (v.emails) await sql`update users set emails = ${json(v.emails)}::text::jsonb where id = ${driverId}`;
  if ('emailLang' in v) await sql`update users set "emailLang" = ${v.emailLang ?? null} where id = ${driverId}`;
  const [d] = await sql`select emails, "emailLang" from users where id = ${driverId}`;
  return { emails: (typeof d?.emails === 'string' ? JSON.parse(d.emails) : d?.emails) ?? [], emailLang: d?.emailLang ?? undefined };
}

async function driverLang(u: { id: string; emailLang?: string | null }): Promise<Lang> {
  if (u.emailLang === 'es' || u.emailLang === 'en') return u.emailLang;
  const [p] = await sql`select lang from push_devices where "userId" = ${u.id} order by "lastSeenAt" desc limit 1`;
  return p?.lang === 'es' ? 'es' : 'en';
}

async function driverBySender(companyId: string, from: string) {
  if (!from.includes('@')) return null;
  const [u] = await sql`select id, name, emails, "emailLang" from users where "companyId" = ${companyId} and role = 'driver' and active and emails @> ${json([from])}::text::jsonb limit 1`;
  return u ? { id: u.id as string, name: u.name as string, lang: await driverLang(u as any) } : null;
}

// ---------------------------------------------------------------- words (plain, short; no rates or broker names)

const DOC: Record<Lang, Record<string, string>> = {
  en: { pod: 'POD', bol: 'BOL', lumper: 'lumper receipt', scale: 'scale ticket', fuel: 'fuel receipt', rate_con: 'rate confirmation', other: 'paperwork' },
  es: { pod: 'POD', bol: 'BOL', lumper: 'recibo de lumper', scale: 'boleta de báscula', fuel: 'recibo de combustible', rate_con: 'confirmación de tarifa', other: 'documentos' },
};
const pagesWord = (lang: Lang, n: number) => (lang === 'es' ? `${n} ${n === 1 ? 'página' : 'páginas'}` : `${n} ${n === 1 ? 'page' : 'pages'}`);

const T = {
  gotIt: (l: Lang, kind: string, n: string, pages: number) => (l === 'es' ? `Recibido: ${DOC.es[kind]} de la carga #${n} (${pagesWord(l, pages)}).` : `Got it: ${DOC.en[kind]} for load #${n} (${pagesWord(l, pages)}).`),
  whichLoad: (l: Lang, what: string) => (l === 'es' ? `Recibimos sus papeles (${what}). ¿De qué carga son? Responda a este correo con el número de carga.` : `Got your paperwork (${what}). Which load is this for? Reply to this email with the load number.`),
  noFiles: (l: Lang) => (l === 'es' ? 'No encontramos fotos ni PDF en su correo. Adjunte los papeles y envíelo de nuevo.' : "We didn't find any photos or PDFs in your email. Attach the paperwork and send it again."),
  heic: (l: Lang, p: number) => (l === 'es' ? `No pudimos usar la página ${p}: es una foto HEIC de iPhone. En el iPhone: Ajustes > Cámara > Formatos > Más compatible, y envíela de nuevo.` : `We couldn't use page ${p}: it's an iPhone HEIC photo. On the iPhone: Settings > Camera > Formats > Most Compatible, then resend it.`),
  tooBig: (l: Lang, p: number) => (l === 'es' ? `La página ${p} pesa más de 15 MB. Envíela más pequeña.` : `Page ${p} is over 15 MB. Please resend it smaller.`),
  locked: (l: Lang, p: number) => (l === 'es' ? `La página ${p} es un PDF con contraseña. Envíela sin contraseña.` : `Page ${p} is a locked PDF. Please send it without a password.`),
  unreadable: (l: Lang, p: number) => (l === 'es' ? `No pudimos leer la página ${p}. Vuelva a enviarla plana y con buena luz.` : `We couldn't read page ${p} — please resend it flat in good light.`),
  podUnreadable: (l: Lang, n: string) => (l === 'es' ? `No pudimos leer la POD de la carga #${n}. Vuelva a enviarla plana y con buena luz.` : `We couldn't read the POD for load #${n} — please resend it flat in good light.`),
  podUnsigned: (l: Lang, n: string) => (l === 'es' ? `La POD de la carga #${n} no muestra la firma del receptor. Si está firmada, envíe una foto más clara.` : `The POD for load #${n} doesn't show a receiver signature. If it's signed, resend a clearer photo.`),
  moved: (l: Lang, n: string) => (l === 'es' ? `Gracias. Sus papeles quedaron en la carga #${n}.` : `Thanks. Your paperwork is filed on load #${n}.`),
  stillWhich: (l: Lang) => (l === 'es' ? 'No encontramos ese número de carga. Responda con el número de carga tal como aparece en la hoja de la carga.' : "We couldn't find that load number. Reply with the load number as it shows on the load sheet."),
  signOff: (l: Lang, co: string) => (l === 'es' ? `— ${co} (enviado por HaulBook)` : `— ${co} (sent by HaulBook)`),
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const htmlOf = (lines: string[]) => lines.map((x) => `<p>${esc(x)}</p>`).join('');

// ---------------------------------------------------------------- reply tags

const TAG_RE = /\[HB-REQ-([a-z0-9]{6,16})\]/i;
const newTag = () => {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  return [...crypto.getRandomValues(new Uint8Array(10))].map((b) => abc[b % abc.length]).join('');
};
/** The company address with "+tag": <slug>-<token>+<tag>@INBOUND_EMAIL_DOMAIN. Replies come back to the same company. */
const plusAddress = (address: string, tag: string) => address.replace('@', `+${tag}@`);

async function companyAddress(companyId: string) {
  const [c] = await sql`select name, "inboundToken" from companies where id = ${companyId}`;
  if (!c || !env.inboundDomain) return null;
  const slug = String(c.name).toLowerCase().replace(/\b(llc|inc|co|corp|ltd)\b\.?/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'fleet';
  return { name: c.name as string, address: `${slug}-${c.inboundToken}@${env.inboundDomain}` };
}

async function makeTag(t: { companyId: string; kind: 'paperwork' | 'rescan' | 'which_load'; driverId: string; loadId?: string | null; requestId?: string; documentId?: string; inboundEmailId?: string }) {
  const tag = newTag();
  await sql`insert into driver_mail_tags (tag, "companyId", kind, "driverId", "loadId", "requestId", "documentId", "inboundEmailId")
    values (${tag}, ${t.companyId}, ${t.kind}, ${t.driverId}, ${t.loadId ?? null}, ${t.requestId ?? null}, ${t.documentId ?? null}, ${t.inboundEmailId ?? null})`;
  return tag;
}

/** The tag in a reply: the plus-address it was sent to, else [HB-REQ-xxxx] in the subject. Only the same driver's tags count. */
async function tagOf(companyId: string, driverId: string, to: string[], subject: string) {
  const fromTo = to.map(bare).map((a) => a.split('@')).filter(([, d]) => d === env.inboundDomain).map(([l]) => l.split('+')[1]).find(Boolean);
  const want = (fromTo ?? subject.match(TAG_RE)?.[1] ?? '').toLowerCase();
  if (!want) return null;
  const [t] = await sql`select * from driver_mail_tags where tag = ${want} and "companyId" = ${companyId} and "driverId" = ${driverId} and "createdAt" > now() - interval '60 days'`;
  return t ? row<any>(t) : null;
}

// ---------------------------------------------------------------- sending, with loop protection

type Headers = Record<string, string>;
function headersOf(email: any): Headers {
  const h = email?.headers;
  const out: Headers = {};
  if (Array.isArray(h)) for (const x of h) { if (x?.name) out[String(x.name).toLowerCase()] = String(x.value ?? ''); }
  else if (h && typeof h === 'object') for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
  return out;
}

/** Bounces, out-of-office and other machine mail: never filed, never answered (RFC 3834 and the common vendor headers). */
export function isAutomated(from: string, subject: string, h: Headers) {
  const auto = (h['auto-submitted'] ?? '').trim().toLowerCase();
  if (auto && auto !== 'no') return 'auto-submitted';
  if (/^(bulk|junk|list|auto_reply|auto-reply)$/i.test((h['precedence'] ?? '').trim())) return 'precedence';
  if (h['x-autoreply'] || h['x-autorespond'] || h['x-autoresponder'] || h['x-auto-reply']) return 'autoreply header';
  if (h['x-failed-recipients'] || /multipart\/report/i.test(h['content-type'] ?? '')) return 'bounce';
  const local = from.split('@')[0];
  if (/^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?)([+.-]|$)/i.test(local)) return 'system sender';
  if (from === mail.fromAddress().toLowerCase() || (env.inboundDomain && from.endsWith(`@${env.inboundDomain}`))) return 'our own mail';
  if (/^(auto(matic)?[ -]?reply|out of (the )?office|respuesta autom[aá]tica|fuera de la oficina|undeliver(able|ed)|delivery status notification|returned mail|mail delivery (failed|subsystem)|failure notice)/i.test(subject.trim())) return 'auto subject';
  return null;
}
/** Mail that may be filed but must not get an answer (mailing lists, Exchange "don't auto-reply"). */
const noReplyWanted = (h: Headers) => !!(h['list-id'] || h['list-unsubscribe'] || /\b(all|autoreply|oof)\b/i.test(h['x-auto-response-suppress'] ?? ''));

async function underReplyLimit(to: string) {
  const [r] = await sql`select count(*) filter (where "createdAt" > now() - interval '1 hour')::int as hour, count(*)::int as day
    from email_messages where kind = 'driver_reply' and "to" @> ${json([to])}::text::jsonb and "createdAt" > now() - interval '1 day'`;
  return r.hour < REPLIES_PER_HOUR && r.day < REPLIES_PER_DAY;
}

async function reply(m: { companyId: string; id: string }, to: string, subject: string, lines: string[], co: { name: string; address: string }, lang: Lang, tag?: string) {
  if (!has.email()) return false;
  if (!(await underReplyLimit(to))) {
    console.log(`driver email reply to ${to} skipped: reply limit`);
    await sql`update inbound_emails set "replyStatus" = 'limited' where id = ${m.id}`;
    return false;
  }
  const subj = tag ? `${subject.replace(TAG_RE, '').trim()} [HB-REQ-${tag}]` : subject;
  try {
    await mail.send({
      kind: 'driver_reply', companyId: m.companyId, fromName: co.name, to: [to], subject: subj.slice(0, 200),
      html: htmlOf([...lines, T.signOff(lang, co.name)]), replyTo: [tag ? plusAddress(co.address, tag) : co.address],
      headers: { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' },
      idempotencyKey: mail.mailKey('driver_reply', m.id),
    });
    await sql`update inbound_emails set "replyStatus" = 'sent', "replyText" = ${lines.join('\n')} where id = ${m.id}`;
    return true;
  } catch (e) {
    console.error('driver email reply failed', e);
    await sql`update inbound_emails set "replyStatus" = 'failed' where id = ${m.id}`;
    return false;
  }
}

// ---------------------------------------------------------------- reading the attachments

const sniff = (b: Uint8Array) => {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return 'image/webp';
  if (String.fromCharCode(...b.slice(0, 5)) === '%PDF-') return 'application/pdf';
  return null;
};
function isHeic(b: Uint8Array) {
  if (b.length < 12) return false;
  return String.fromCharCode(...b.slice(4, 8)) === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(String.fromCharCode(...b.slice(8, 12)));
}
const isEncryptedPdf = (b: Uint8Array) => {
  const d = new TextDecoder('latin1');
  return d.decode(b.subarray(Math.max(0, b.length - 4096))).includes('/Encrypt') || d.decode(b.subarray(0, 4096)).includes('/Encrypt');
};

/** Words drivers and receipts use, English and Spanish. Order matters: a signed BOL / delivery receipt is the POD. */
const KEYWORDS: [string, RegExp][] = [
  ['pod', /\bp\.?o\.?d\b|proof of delivery|delivery receipt|signed bol|comprobante de entrega|prueba de entrega/i],
  ['rate_con', /rate ?con(firmation)?\b|confirmaci[oó]n de tarifa/i],
  ['lumper', /lumper|unloading receipt|descarga/i],
  ['scale', /\bscale\b|weigh|\bcat ticket|b[aá]scula|pesaje/i],
  ['fuel', /\bfuel\b|diesel|di[eé]sel|gallons?\b|combustible|gasolina/i],
  ['bol', /\bb\/?o?l\b|bill of lading|conocimiento de embarque/i],
];
const kindFromWords = (text: string) => {
  const hits = KEYWORDS.filter(([, re]) => re.test(text)).map(([k]) => k);
  return hits.length === 1 || (hits.length > 1 && hits[0] === 'pod' && hits.every((k) => k === 'pod' || k === 'bol')) ? hits[0] : null;
};

/** The body without the quoted email it answers ("> ..." lines, "On ... wrote:", Outlook's original message). */
export function ownText(text: string) {
  const lines = (text ?? '').split(/\r?\n/);
  const out: string[] = [];
  for (const l of lines) {
    if (/^\s*(On .{4,200} wrote:|El .{4,200} escribi[oó]:|-{2,}\s*Original Message\s*-{2,}|-{2,}\s*Mensaje original\s*-{2,}|From:\s.+@)/i.test(l)) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').trim();
}

const textOf = (email: any) => String(email?.text || String(email?.html ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, ' ') || '');

type Page = { idx: number; name: string; data: Uint8Array; contentType: string; text: string; kind?: string };

async function readAttachments(emailId: string, lang: Lang) {
  const atts = (await mail.listAttachments(emailId)).slice(0, MAX_ATTACHMENTS);
  const pages: Page[] = [];
  const problems: string[] = [];
  let n = 0;
  for (const a of atts) {
    const name = a.filename || 'attachment';
    const type = (a.content_type || '').toLowerCase();
    const heicName = /heic|heif/.test(type) || /\.hei[cf]$/i.test(name);
    const isPdf = type.includes('pdf') || /\.pdf$/i.test(name);
    const isImage = type.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(name) || heicName;
    if (!isPdf && !isImage) continue; // signatures, calendar invites, .txt: not paperwork
    if (isImage && a.size > 0 && a.size < MIN_IMAGE) continue; // a logo in the signature
    n++;
    if (heicName) { problems.push(T.heic(lang, n)); continue; }
    if (a.size > MAX_FILE) { problems.push(T.tooBig(lang, n)); continue; }
    const data = await mail.download(a.download_url, MAX_FILE);
    if (!data) { problems.push(T.tooBig(lang, n)); continue; }
    if (isImage && data.length < MIN_IMAGE) { n--; continue; }
    if (isHeic(data)) { problems.push(T.heic(lang, n)); continue; }
    const real = sniff(data);
    if (!real) { problems.push(T.unreadable(lang, n)); continue; }
    if (real === 'application/pdf' && isEncryptedPdf(data)) { problems.push(T.locked(lang, n)); continue; }
    const text = real === 'application/pdf' ? await pdfText(data).catch(() => '') : '';
    pages.push({ idx: n, name, data, contentType: real, text });
  }
  return { pages, problems, count: n };
}

// ---------------------------------------------------------------- which load

/** Load / PRO / BOL / pickup numbers in the text. The driver's own loads win ties. */
async function loadFromText(companyId: string, text: string, driverId: string) {
  if (!text.trim()) return null;
  const m = await matchLoad(companyId, text, driverId);
  if (m) return m.id as string;
  // A BOL or PRO number the office or an earlier scan already put on a load.
  const f = extractFields(text);
  for (const v of [f.bol, f.pro].filter(Boolean) as string[]) {
    const [d] = await sql`select d."loadId" from documents d join loads l on l.id = d."loadId" where d."companyId" = ${companyId} and l.status <> 'paid'
      and (upper(d.fields->>'bol') = ${v} or upper(d.fields->>'pro') = ${v}) order by (l."driverId" = ${driverId}) desc, d."uploadedAt" desc limit 1`;
    if (d) return d.loadId as string;
  }
  return null;
}

/** No number: the driver's load in transit, else the most recent one delivered and not billed yet. */
async function currentLoad(companyId: string, driverId: string) {
  const [l] = await sql`select id from loads where "companyId" = ${companyId} and ("driverId" = ${driverId} or "coDriverId" = ${driverId})
    and status in ('in_transit', 'delivered')
    order by (status = 'in_transit') desc, coalesce("deliveredAt", "deliveryAt") desc limit 1`;
  return (l?.id as string | undefined) ?? null;
}

const loadNumber = async (loadId: string) => ((await sql`select "loadNumber" from loads where id = ${loadId}`)[0]?.loadNumber as string | undefined) ?? '';

// ---------------------------------------------------------------- the inbound hook

/** In-flight driver mail (tests wait on intake.pending, which covers this). */
export async function handleInbound(m: any, email: any): Promise<boolean> {
  if (!hooks) return false;
  const cid = m.companyId as string;
  const [coRow] = await sql`select settings from companies where id = ${cid}`;
  if (!driverEmailSettings(row<any>(coRow)?.settings).enabled) return false;
  const driver = await driverBySender(cid, m.fromAddr);
  if (!driver) return false;

  const h = headersOf(email);
  const body = textOf(email);
  await sql`update inbound_emails set kind = 'driver_docs', "driverId" = ${driver.id}, "bodyText" = ${body.slice(0, 5000)} where id = ${m.id}`;
  const auto = isAutomated(m.fromAddr, m.subject, h);
  if (auto) {
    await sql`update inbound_emails set status = 'ignored', error = ${`Automatic mail (${auto}): not filed, not answered`} where id = ${m.id}`;
    return true;
  }
  // A retry after a crash part way: whatever was filed stays, nothing is filed or answered twice.
  const [already] = await sql`select 1 from documents where "inboundEmailId" = ${m.id} limit 1`;
  if (already) {
    await sql`update inbound_emails set status = 'processed', error = null where id = ${m.id}`;
    return true;
  }
  const [{ n: today }] = await sql`select count(*)::int as n from documents where "companyId" = ${cid} and source = 'email' and "uploadedAt" > now() - interval '1 day'`;
  if (today >= env.inboundDailyCap) {
    await sql`update inbound_emails set status = 'ignored', error = 'Daily limit reached' where id = ${m.id}`;
    return true;
  }

  const co = (await companyAddress(cid))!;
  const lang = driver.lang;
  const answer = !noReplyWanted(h);
  const say = (lines: string[], tag?: string) => (answer ? reply(m, m.fromAddr, `Re: ${m.subject || (lang === 'es' ? 'Sus papeles' : 'Your paperwork')}`.replace(/^(Re:\s*)+/i, 'Re: '), lines, co, lang, tag) : Promise.resolve(false));
  const tag = await tagOf(cid, driver.id, (email.to ?? []).map(String), m.subject);
  const mine = ownText(body);
  const { pages, problems } = await readAttachments(m.resendEmailId, lang);

  // An answer to "Which load is this for?" with just the number: file the paperwork that was waiting.
  if (!pages.length && tag?.kind === 'which_load') {
    const loadId = await loadFromText(cid, `${m.subject.replace(TAG_RE, '')}\n${mine}`, driver.id);
    if (!loadId) await say([T.stillWhich(lang)], tag.tag);
    else {
      await moveWaiting(cid, tag.inboundEmailId, loadId, driver.id);
      await sql`update driver_mail_tags set "usedAt" = now() where tag = ${tag.tag}`;
      await sql`update inbound_emails set "loadId" = ${loadId} where id = ${m.id}`;
      await say([T.moved(lang, await loadNumber(loadId))]);
    }
    await sql`update inbound_emails set status = 'processed', error = null where id = ${m.id}`;
    return true;
  }
  if (!pages.length) {
    await say(problems.length ? problems : [T.noFiles(lang)]);
    await sql`update inbound_emails set status = 'processed', error = ${problems.length ? 'No usable pages' : 'No attachments'} where id = ${m.id}`;
    return true;
  }

  // Which load: the request it answers, a number in the subject or the driver's words, a number on the pages, the current load.
  let loadId: string | null = null;
  let matchedBy = 'email';
  let tagType: string | null = null;
  if (tag && (tag.kind === 'paperwork' || tag.kind === 'rescan') && tag.loadId) {
    const [l] = await sql`select id from loads where id = ${tag.loadId} and "companyId" = ${cid}`;
    if (l) loadId = l.id;
    if (tag.kind === 'paperwork') {
      const [r] = await sql`select types from paperwork_requests where id = ${tag.requestId}`;
      const types = (typeof r?.types === 'string' ? JSON.parse(r.types) : r?.types) ?? [];
      tagType = types[0] ?? null;
    } else {
      const [d] = await sql`select type from documents where id = ${tag.documentId}`;
      tagType = d?.type ?? null;
    }
  }
  if (!loadId) loadId = await loadFromText(cid, `${m.subject.replace(TAG_RE, '')}\n${mine}`, driver.id);
  if (!loadId) {
    const pdfWords = pages.map((p) => p.text).join('\n');
    if (pdfWords.trim()) { loadId = await loadFromText(cid, pdfWords, driver.id); if (loadId) matchedBy = 'ocr'; }
  }
  if (!loadId) loadId = await currentLoad(cid, driver.id);

  // What each page is: its file name, the PDF's own text (Jev), the subject and the driver's words, the request.
  const emailKind = kindFromWords(`${m.subject.replace(TAG_RE, '')}\n${mine}`);
  for (const p of pages) {
    p.kind = kindFromWords(p.name.replace(/[_.-]+/g, ' ')) ?? undefined;
    if (!p.kind && p.text.replace(/\s/g, '').length >= 40) p.kind = ((await usage.trySpend(cid, 'ai')) ? (await classifyDocument(p.text))?.type : undefined) ?? kindFromWords(p.text) ?? undefined;
    p.kind = p.kind ?? emailKind ?? tagType ?? 'other';
    if (p.kind !== 'other' && p.kind !== 'fuel' && !['rate_con', 'pod', 'bol', 'lumper', 'scale'].includes(p.kind)) p.kind = 'other';
  }
  // Pages of one kind are one document, in file-name order (photo 1, photo 2, ...), else the order attached.
  const groups = new Map<string, Page[]>();
  for (const p of pages) groups.set(p.kind!, [...(groups.get(p.kind!) ?? []), p]);
  const s: DocSession = { companyId: cid, userId: driver.id, role: 'driver' };
  const filed: { docId: string; kind: string; loadId: string | null; pages: number }[] = [];
  for (const [kind, list] of groups) {
    const names = list.map((p) => p.name);
    if (new Set(names).size === names.length) list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    const files = list.map((p) => new File([p.data], p.name, { type: p.contentType }));
    const ocrText = list.map((p) => p.text).join('\n').trim();
    const doc = await hooks.save(s, { loadId, type: kind === 'fuel' ? 'other' : kind, files, ocrText, matchedBy: loadId ? matchedBy : null });
    // The email it came in, shown with the document (inbox "No load" included). kind: fuel receipts are filed as "other".
    const shown = { from: m.fromAddr, subject: m.subject, text: mine.slice(0, 1000), receivedAt: new Date().toISOString(), ...(kind === 'fuel' ? { kind: 'fuel' } : {}) };
    await sql`update documents set source = 'email', "inboundEmailId" = ${m.id}, mail = ${json(shown)}::text::jsonb where id = ${doc.id}`;
    filed.push({ docId: doc.id, kind, loadId: doc.loadId ?? null, pages: list.length });
  }
  // A rescan answered: the copy the office asked to redo is replaced (PODs and rate cons are replaced when saved).
  if (tag?.kind === 'rescan' && tag.documentId) {
    await sql`update documents set "reviewStatus" = 'rejected', "reviewNote" = 'Replaced by the copy the driver emailed', "reviewedAt" = now()
      where id = ${tag.documentId} and "reviewStatus" = 'rescan' and esign is null and id not in ${sql(filed.map((f) => f.docId))}`;
  }
  if (tag && tag.kind !== 'which_load') await sql`update driver_mail_tags set "usedAt" = now() where tag = ${tag.tag}`;

  const where = filed.find((f) => f.loadId)?.loadId ?? null;
  await sql`update inbound_emails set "loadId" = ${where} where id = ${m.id}`;
  if (!where) {
    const what = filed.map((f) => `${DOC[lang][f.kind]}, ${pagesWord(lang, f.pages)}`).join('; ');
    const t = await makeTag({ companyId: cid, kind: 'which_load', driverId: driver.id, inboundEmailId: m.id });
    await say([T.whichLoad(lang, what), ...problems], t);
  } else {
    const n = await loadNumber(where);
    const lines = filed.map((f) => T.gotIt(lang, f.kind, n, f.pages));
    lines.push(...problems, ...(await podProblems(filed, lang, n)));
    await say(lines);
  }
  await sql`update inbound_emails set status = 'processed', error = null where id = ${m.id}`;
  return true;
}

/** With AI on, the POD check runs after saving; wait for it so the reply can say "we couldn't read it". */
async function podProblems(filed: { docId: string; kind: string }[], lang: Lang, n: string) {
  const pods = filed.filter((f) => f.kind === 'pod').map((f) => f.docId);
  if (!pods.length || !has.ai()) return [];
  const end = Date.now() + CHECK_WAIT_MS;
  for (;;) {
    const r = rows<any>(await sql`select "check" from documents where id in ${sql(pods)}`);
    if (r.every((d) => d.check) || Date.now() > end) {
      const out: string[] = [];
      for (const d of r) {
        const c = typeof d.check === 'string' ? JSON.parse(d.check) : d.check;
        if (!c) continue;
        if (!c.legible) out.push(T.podUnreadable(lang, n));
        else if (!c.signed) out.push(T.podUnsigned(lang, n));
      }
      return out;
    }
    await Bun.sleep(250);
  }
}

/** Paperwork from an unmatched email moves to the load the driver named. One POD / rate con per load, as in the inbox. */
async function moveWaiting(companyId: string, inboundEmailId: string, loadId: string, driverId: string) {
  const docs = rows<any>(await sql`select id, type from documents where "companyId" = ${companyId} and "inboundEmailId" = ${inboundEmailId} and "loadId" is null`);
  for (const d of docs) {
    if ((d.type === 'pod' || d.type === 'rate_con') && !(d.type === 'pod' && (await hooks!.keepsExistingPod(loadId)))) {
      await hooks!.beforeRemove({ loadId, type: d.type, keepId: d.id }, driverId, 'Replaced by a newer POD');
      await sql`delete from documents where "loadId" = ${loadId} and type = ${d.type} and id <> ${d.id}`;
    }
    await sql`update documents set "loadId" = ${loadId}, "matchedBy" = 'email' where id = ${d.id}`;
    await hooks!.closeRequests(loadId, d.type);
  }
}

// ---------------------------------------------------------------- office requests by email

async function pushWorks(userId: string) {
  if (!has.push()) return false;
  const [d] = await sql`select 1 from push_devices where "userId" = ${userId} and "disabledAt" is null limit 1`;
  return !!d;
}

const REQ = {
  paperwork: {
    en: (n: string, what: string) => ({ subject: `Paperwork needed for load #${n}`, lines: [`Please send: ${what}.`, 'Reply to this email with photos or a PDF of each page. Lay the paper flat in good light.'] }),
    es: (n: string, what: string) => ({ subject: `Faltan papeles de la carga #${n}`, lines: [`Envíe: ${what}.`, 'Responda a este correo con fotos o un PDF de cada página. Ponga el papel plano y con buena luz.'] }),
  },
  rescan: {
    en: (n: string, what: string) => ({ subject: `Please resend the ${what}${n ? ` for load #${n}` : ''}`, lines: [`The office needs a clearer copy of the ${what}${n ? ` for load #${n}` : ''}.`, 'Reply to this email with new photos. Lay the paper flat in good light.'] }),
    es: (n: string, what: string) => ({ subject: `Reenvíe ${what}${n ? ` de la carga #${n}` : ''}`, lines: [`La oficina necesita una copia más clara (${what}${n ? `, carga #${n}` : ''}).`, 'Responda a este correo con fotos nuevas. Ponga el papel plano y con buena luz.'] }),
  },
};

/**
 * Also email an office request to the driver: when the driver has an email and no phone that gets pushes, or when the
 * company turned on "Also email requests to drivers". Never fails the request. Returns who it went to, or null.
 */
export async function emailRequest(companyId: string, r: { kind: 'paperwork'; requestId: string } | { kind: 'rescan'; documentId: string }) {
  try {
    if (!has.email() || !has.inbound()) return null;
    const [c] = await sql`select settings from companies where id = ${companyId}`;
    const st = driverEmailSettings(row<any>(c)?.settings);
    if (!st.enabled) return null;
    let driverId: string | null = null, loadId: string | null = null, types: string[] = [], note = '';
    if (r.kind === 'paperwork') {
      const [p] = await sql`select * from paperwork_requests where id = ${r.requestId} and "companyId" = ${companyId}`;
      if (!p) return null;
      const pr = row<any>(p);
      driverId = pr.driverId; loadId = pr.loadId; types = pr.types ?? []; note = pr.note ?? '';
    } else {
      const [d] = await sql`select d.*, u.role from documents d left join users u on u.id = d."uploadedById" where d.id = ${r.documentId} and d."companyId" = ${companyId}`;
      if (!d || d.role !== 'driver') return null;
      driverId = d.uploadedById; loadId = d.loadId ?? null; types = [d.type]; note = d.reviewNote ?? '';
    }
    if (!driverId) return null;
    const [u] = await sql`select id, emails, "emailLang", active from users where id = ${driverId}`;
    const to: string[] = (typeof u?.emails === 'string' ? JSON.parse(u.emails) : u?.emails) ?? [];
    if (!u?.active || !to.length) return null;
    if (!st.alsoEmailRequests && (await pushWorks(driverId))) return null;
    const lang = await driverLang(u as any);
    const co = await companyAddress(companyId);
    if (!co) return null;
    const n = loadId ? await loadNumber(loadId) : '';
    const what = types.map((t) => DOC[lang][t] ?? t).join(', ');
    const tag = await makeTag({ companyId, kind: r.kind, driverId, loadId, requestId: r.kind === 'paperwork' ? r.requestId : undefined, documentId: r.kind === 'rescan' ? r.documentId : undefined });
    const msg = REQ[r.kind][lang](n, what);
    const lines = [...msg.lines, ...(note ? [lang === 'es' ? `Nota de la oficina: ${note}` : `Note from the office: ${note}`] : [])];
    await mail.send({
      kind: 'paperwork', companyId, fromName: co.name, to, subject: `${msg.subject} [HB-REQ-${tag}]`,
      html: htmlOf([...lines, T.signOff(lang, co.name)]), replyTo: [plusAddress(co.address, tag)],
      idempotencyKey: mail.mailKey('driver_request', tag),
    });
    if (r.kind === 'paperwork') await sql`update paperwork_requests set "emailedAt" = now(), "emailedTo" = ${json(to)}::text::jsonb where id = ${r.requestId}`;
    else await sql`update documents set "rescanEmailedAt" = now() where id = ${r.documentId}`;
    return { emailedTo: to, tag };
  } catch (e) {
    console.error('emailing the driver failed', e);
    return null;
  }
}

// ---------------------------------------------------------------- new load, by email

const EQUIP: Record<Lang, Record<string, string>> = {
  en: { van: 'Dry van', reefer: 'Reefer', flatbed: 'Flatbed', step_deck: 'Step deck', tanker: 'Tanker', power_only: 'Power only' },
  es: { van: 'Caja seca', reefer: 'Refrigerado', flatbed: 'Plataforma', step_deck: 'Step deck', tanker: 'Tanque', power_only: 'Solo tractor' },
};
const NL = {
  en: {
    subject: (n: string, from: string, to: string) => `New load #${n}: ${from} to ${to}`,
    hi: (name: string) => `Hi ${name},`,
    intro: (co: string) => `You have a new load from ${co}.`,
    pickup: 'Pickup', delivery: 'Delivery', stop: (i: number, kind: string) => `Stop ${i} (${kind === 'pickup' ? 'pickup' : 'drop'})`,
    pickupNo: 'Pickup number', askDispatch: 'ask dispatch', deliveryNo: 'Delivery number',
    details: 'Load details', freight: 'Freight', equipment: 'Equipment', reefer: (t: string) => `set reefer to ${t}`, reeferAt: (t: string) => `Reefer set to ${t}`, notes: 'From dispatch',
    team: (other: string) => `Team load: you are running it with ${other}.`,
    open: 'Open the load in HaulBook', app: 'It is in HaulBook under My loads. Scan your paperwork there after each stop.',
  },
  es: {
    subject: (n: string, from: string, to: string) => `Nueva carga #${n}: ${from} a ${to}`,
    hi: (name: string) => `Hola ${name}:`,
    intro: (co: string) => `Tiene una carga nueva de ${co}.`,
    pickup: 'Recogida', delivery: 'Entrega', stop: (i: number, kind: string) => `Parada ${i} (${kind === 'pickup' ? 'recogida' : 'entrega'})`,
    pickupNo: 'Número de recogida', askDispatch: 'pregunte a la oficina', deliveryNo: 'Número de entrega',
    details: 'Detalles de la carga', freight: 'Carga', equipment: 'Equipo', reefer: (t: string) => `refrigerado a ${t}`, reeferAt: (t: string) => `Refrigerado a ${t}`, notes: 'Nota de la oficina',
    team: (other: string) => `Carga en equipo: la lleva con ${other}.`,
    open: 'Abra la carga en HaulBook', app: 'Está en HaulBook, en Mis cargas. Escanee sus papeles ahí después de cada parada.',
  },
};

/** "Mon, Dec 28, 9:00 AM CST" in the company's time zone. */
const whenAt = (iso: unknown, tz: string, lang: Lang) =>
  // Plain spaces: newer date formatting puts a narrow no-break space before AM / PM, which some mail apps show badly.
  new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: tz, timeZoneName: 'short' }).format(new Date(String(iso))).replace(/[\u202f\u00a0]/g, ' ');

/**
 * What the driver needs to run the load: where and when to pick up and deliver, the numbers to give at the gate,
 * the freight, and the office's notes. Never the rate or anyone's pay. Returns a subject and blocks of lines
 * (the first line of a block is its heading).
 */
export function newLoadEmail(x: {
  lang: Lang; tz: string; company: string; driverName: string; otherDriver?: string; link?: string;
  load: { loadNumber: string; pickupNumber?: string | null; pickupCity: string; pickupAt: unknown; deliveryCity: string; deliveryAt: unknown; deliveryNumber?: string | null;
    commodity?: string | null; weightLbs?: number | null; needsEquipment?: string | null; temperature?: string | null; notes?: string | null; stops?: { city: string; type?: string; address?: string; name?: string }[] };
  pickup?: { name?: string; address?: string } | null; delivery?: { name?: string; address?: string } | null;
}) {
  const t = NL[x.lang], l = x.load;
  const place = (f: { name?: string; address?: string } | null | undefined, city: string) => [f?.name?.trim(), f?.address?.trim() || city].filter(Boolean) as string[];
  const blocks: string[][] = [[t.hi(x.driverName.trim().split(/\s+/)[0] || x.driverName), t.intro(x.company)]];
  blocks.push([t.pickup, ...place(x.pickup, l.pickupCity), whenAt(l.pickupAt, x.tz, x.lang), `${t.pickupNo}: ${l.pickupNumber?.trim() || t.askDispatch}`]);
  (l.stops ?? []).forEach((s, i) => blocks.push([t.stop(i + 1, s.type ?? 'delivery'), ...place(s, s.city)]));
  blocks.push([t.delivery, ...place(x.delivery, l.deliveryCity), whenAt(l.deliveryAt, x.tz, x.lang), ...(l.deliveryNumber?.trim() ? [`${t.deliveryNo}: ${l.deliveryNumber.trim()}`] : [])]);
  const freight = [l.commodity?.trim(), l.weightLbs ? `${Number(l.weightLbs).toLocaleString('en-US')} lbs` : ''].filter(Boolean).join(', ');
  // "Reefer set to 34 F" for a reefer (or when only a temperature was given); "Dry van, set reefer to 34 F" in the odd case of both.
  const kind = EQUIP[x.lang][l.needsEquipment ?? ''] ?? '', temp = l.temperature?.trim() ?? '';
  const equip = temp && (l.needsEquipment === 'reefer' || !kind) ? t.reeferAt(temp) : [kind, temp ? t.reefer(temp) : ''].filter(Boolean).join(', ');
  const facts = [freight ? `${t.freight}: ${freight}` : '', equip ? `${t.equipment}: ${equip}` : '', l.notes?.trim() ? `${t.notes}: ${l.notes.trim()}` : '', x.otherDriver ? t.team(x.otherDriver) : ''].filter(Boolean);
  if (facts.length) blocks.push([t.details, ...facts]);
  blocks.push([x.link ? `${t.open}: ${x.link}` : t.app]);
  return { subject: t.subject(l.loadNumber, l.pickupCity, l.deliveryCity).slice(0, 200), blocks };
}

/**
 * Email each newly assigned driver their load (the push says "New load"; this is the same news with the details,
 * for drivers without the phone app or who want it in their inbox). Never fails the booking: errors are logged.
 * Returns the addresses it went to.
 */
export async function emailNewLoad(companyId: string, loadId: string, driverIds: (string | null | undefined)[], actorUserId?: string): Promise<string[]> {
  const sent: string[] = [];
  try {
    if (!has.email()) return sent;
    const [c] = await sql`select name, settings from companies where id = ${companyId}`;
    const settings = row<any>(c)?.settings;
    if (!c || !driverEmailSettings(settings).newLoads) return sent;
    const [l] = await sql`select l.*, pf.name as "pfName", pf.address as "pfAddress", df.name as "dfName", df.address as "dfAddress"
      from loads l left join facilities pf on pf.id = l."pickupFacilityId" left join facilities df on df.id = l."deliveryFacilityId"
      where l.id = ${loadId} and l."companyId" = ${companyId}`;
    if (!l) return sent;
    const load = row<any>(l);
    const tz = settings?.timeZone || 'America/Chicago';
    const co = await companyAddress(companyId);
    const onLoad = [load.driverId, load.coDriverId].filter(Boolean) as string[];
    for (const id of [...new Set(driverIds.filter(Boolean) as string[])]) {
      // Only people on the load, and not the person who just put themselves on it.
      if (!onLoad.includes(id) || id === actorUserId) continue;
      const [u] = await sql`select id, name, emails, "emailLang", active from users where id = ${id} and "companyId" = ${companyId}`;
      const to: string[] = (typeof u?.emails === 'string' ? JSON.parse(u.emails) : u?.emails) ?? [];
      if (!u?.active || !to.length) continue;
      const lang = await driverLang(u as any);
      const otherId = onLoad.find((d) => d !== id);
      const [other] = otherId ? await sql`select name from users where id = ${otherId}` : [];
      const mailOut = newLoadEmail({
        lang, tz, company: String(c.name), driverName: String(u.name), otherDriver: other?.name ? String(other.name) : undefined,
        link: env.webUrl ? `${env.webUrl}/trip/${load.id}` : undefined,
        load, pickup: { name: load.pfName, address: load.pfAddress }, delivery: { name: load.dfName, address: load.dfAddress },
      });
      const html = mailOut.blocks.map((b, i) => (i === 0 || b.length === 1 ? `<p>${b.map(esc).join('<br>')}</p>` : `<p><b>${esc(b[0])}</b><br>${b.slice(1).map(esc).join('<br>')}</p>`)).join('') + `<p>${esc(T.signOff(lang, String(c.name)))}</p>`;
      try {
        await mail.send({ kind: 'new_load', companyId, fromName: String(c.name), to, subject: mailOut.subject, html, ...(co ? { replyTo: [co.address] } : {}) });
        sent.push(...to);
      } catch (e) {
        console.error('new-load email to a driver failed', e);
      }
    }
  } catch (e) {
    console.error('new-load email failed', e);
  }
  return sent;
}
