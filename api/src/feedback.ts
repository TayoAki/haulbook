// In-app feedback: every user (office, drivers, every plan, read-only trials) can send feedback from any screen.
// The app sends what was written plus a whitelisted screen context; the server adds who/where from the session,
// stores it (screenshot in file storage), emails FEEDBACK_EMAIL, and HaulBook's team triages it in /v1/admin/feedback.
// Customers see their own company's items and status in Settings › Feedback you've sent.
import type { Context, Hono } from 'hono';
import type { Env, Session } from './auth';
import { requireAuth } from './auth';
import { toCsv } from './csv';
import { company } from './data';
import { id, json, row, rows, sql } from './db';
import { env, has } from './env';
import * as mail from './mail';
import { escapeHtml } from './outbound';
import * as plans from './plans';
import { fileUrl, putFile } from './storage';
import { clientIp } from './tracking';

export const TYPES = ['bug', 'idea', 'change', 'question', 'praise'] as const;
export const IMPACTS = ['nice', 'slows', 'blocks'] as const;
export const STATUSES = ['new', 'triaged', 'planned', 'done', 'wont_do'] as const;
const TYPE_LABEL: Record<string, string> = { bug: 'Bug', idea: 'Idea', change: 'Change request', question: 'Question', praise: 'Praise' };
const IMPACT_LABEL: Record<string, string> = { nice: 'Nice to have', slows: 'Slows me down', blocks: 'Blocks my work' };
const STATUS_LABEL: Record<string, string> = { new: 'New', triaged: 'Triaged', planned: 'Planned', done: 'Done', wont_do: "Won't do" };

/** Per signed-in user per hour. */
export const PER_USER_HOUR = 20;
/** Sign-in screen (no account): per email and per network address per hour. */
export const PUBLIC_PER_EMAIL_HOUR = 3;
export const PUBLIC_PER_IP_HOUR = 10;
export const MAX_SCREENSHOT = 3 * 1024 * 1024;
const MAX_MESSAGE = 4000;
const MAX_TRYING = 2000;

const feedbackEmail = () => (Bun.env.FEEDBACK_EMAIL ?? '').trim();
export const feedbackStatus = () => ({ email: !!feedbackEmail() && has.email() });

export class FeedbackError extends Error {
  constructor(public status: 400 | 404 | 413 | 415 | 422 | 429, msg: string) { super(msg); }
}
export const feedbackErrorOf = (e: unknown) => (e instanceof FeedbackError ? { status: e.status, body: { error: e.message } } : null);

// ---------------------------------------------------------------- input (whitelist only: unknown keys are dropped)

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\u0000/g, '').trim().slice(0, max) : '');
const opt = (v: unknown, max: number) => str(v, max) || null;
const idLike = (v: unknown) => (typeof v === 'string' && /^[\w.:#-]{1,64}$/.test(v.trim()) ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
const num = (v: unknown, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v) : null);
/** Paths only: never a query string or fragment (they can carry tokens, e.g. signed links or reset tokens). */
const pathOnly = (v: unknown, max = 200) => str(v, 1000).split(/[?#]/)[0].slice(0, max) || null;
const PARAM_KEYS = ['loadId', 'loadNumber', 'invoiceId', 'invoiceNumber', 'driverId', 'brokerId', 'statementId', 'docId', 'truckId', 'extraId', 'app'] as const;
const PLATFORMS = new Set(['web', 'ios', 'android']);

export interface FeedbackContext {
  route: string | null; screen: string | null; tab: string | null; params: Record<string, string>;
  breadcrumb: { route: string; screen: string; tab?: string; at?: string }[];
  appVersion: string | null; build: string | null; platform: string | null; userAgent: string | null;
  screenSize: { width: number; height: number; scale?: number } | null; language: string | null; timeZone: string | null;
  online: boolean | null; lastError: { message: string; endpoint: string | null; status: number | null; at: string | null } | null; demo: boolean;
}

export function cleanContext(raw: unknown): FeedbackContext {
  const c: any = raw && typeof raw === 'object' ? raw : {};
  const params: Record<string, string> = {};
  if (c.params && typeof c.params === 'object') for (const k of PARAM_KEYS) { const v = idLike(c.params[k]); if (v) params[k] = v; }
  const crumbs = Array.isArray(c.breadcrumb) ? c.breadcrumb.slice(-5) : [];
  const breadcrumb = crumbs
    .map((b: any) => ({ route: pathOnly(b?.route) ?? '', screen: str(b?.screen, 120), ...(str(b?.tab, 60) ? { tab: str(b?.tab, 60) } : {}), ...(typeof b?.at === 'string' && !Number.isNaN(Date.parse(b.at)) ? { at: new Date(b.at).toISOString() } : {}) }))
    .filter((b: any) => b.route || b.screen);
  const sz = c.screenSize && typeof c.screenSize === 'object' ? c.screenSize : null;
  const width = num(sz?.width, 1, 20000), height = num(sz?.height, 1, 20000);
  const le = c.lastError && typeof c.lastError === 'object' ? c.lastError : null;
  const leAt = typeof le?.at === 'string' && !Number.isNaN(Date.parse(le.at)) ? Date.parse(le.at) : null;
  // Only errors the user saw in the last 5 minutes.
  const lastError = le && str(le.message, 300) && (leAt === null || Date.now() - leAt < 5 * 60_000 + 60_000)
    ? { message: str(le.message, 300), endpoint: pathOnly(le.endpoint), status: num(le.status, 0, 999), at: leAt ? new Date(leAt).toISOString() : null }
    : null;
  return {
    route: pathOnly(c.route),
    screen: opt(c.screen, 120),
    tab: opt(c.tab, 60),
    params,
    breadcrumb,
    appVersion: opt(c.appVersion, 40),
    build: opt(c.build, 40),
    platform: PLATFORMS.has(c.platform) ? c.platform : null,
    userAgent: opt(c.userAgent, 400),
    screenSize: width && height ? { width, height, ...(typeof sz.scale === 'number' && sz.scale > 0 && sz.scale < 10 ? { scale: sz.scale } : {}) } : null,
    language: opt(c.language, 20),
    timeZone: opt(c.timeZone, 60),
    online: typeof c.online === 'boolean' ? c.online : null,
    lastError,
    demo: c.demo === true,
  };
}

export interface FeedbackInput { type: string; message: string; trying: string | null; impact: string | null; contactOk: boolean; email: string | null; clientKey: string | null; context: FeedbackContext }

export function cleanInput(b: any, opts: { public?: boolean } = {}): FeedbackInput {
  if (!b || typeof b !== 'object') throw new FeedbackError(400, 'Send the feedback as JSON.');
  const type = TYPES.includes(b.type) ? b.type : null;
  if (!type) throw new FeedbackError(422, 'Pick a type: bug, idea, change request, question or praise.');
  const message = str(b.message, MAX_MESSAGE + 1);
  if (!message) throw new FeedbackError(422, 'Tell us what you would like to see or change.');
  if (message.length > MAX_MESSAGE) throw new FeedbackError(422, `Keep it under ${MAX_MESSAGE} characters.`);
  const email = str(b.email, 200).toLowerCase() || null;
  if (opts.public && (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new FeedbackError(422, 'Add your email so we can get back to you.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new FeedbackError(422, 'That email does not look right.');
  return {
    type,
    message,
    trying: opt(b.trying, MAX_TRYING),
    impact: IMPACTS.includes(b.impact) ? b.impact : null,
    contactOk: opts.public ? true : b.contactOk === true,
    email,
    clientKey: idLike(b.clientKey),
    context: cleanContext(b.context),
  };
}

/** Spam guard for the sign-in variant: a hidden field bots fill, and link-stuffed messages. */
export function looksLikeSpam(b: any, message: string) {
  if (typeof b?.website === 'string' && b.website.trim()) return true;
  return (message.match(/https?:\/\//gi) ?? []).length > 3;
}

// ---------------------------------------------------------------- screenshots

function sniff(bytes: Uint8Array): string | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

/** A data URL (web capture) or an uploaded file (native photo). Checked by its bytes, not its claimed type. */
async function readShot(v: unknown): Promise<{ bytes: Uint8Array; type: string } | null> {
  let bytes: Uint8Array | null = null;
  if (typeof v === 'string' && v) {
    const m = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(v);
    if (!m) throw new FeedbackError(415, 'The screenshot must be a PNG, JPEG or WebP image.');
    if (m[2].length > Math.ceil(MAX_SCREENSHOT / 3) * 4 + 8) throw new FeedbackError(413, 'The screenshot is over 3 MB. Try a smaller one.');
    bytes = new Uint8Array(Buffer.from(m[2], 'base64'));
  } else if (v instanceof File) {
    if (v.size > MAX_SCREENSHOT) throw new FeedbackError(413, 'The screenshot is over 3 MB. Try a smaller one.');
    bytes = new Uint8Array(await v.arrayBuffer());
  }
  if (!bytes || !bytes.length) return null;
  if (bytes.length > MAX_SCREENSHOT) throw new FeedbackError(413, 'The screenshot is over 3 MB. Try a smaller one.');
  const type = sniff(bytes);
  if (!type) throw new FeedbackError(415, 'The screenshot must be a PNG, JPEG or WebP image.');
  return { bytes, type };
}

/** JSON body, or multipart with a "payload" JSON field and a "screenshot" file (native apps). */
async function readBody(c: Context<any>): Promise<{ body: any; shot: unknown }> {
  const ct = c.req.header('content-type') ?? '';
  if (ct.includes('multipart/form-data')) {
    const f = await c.req.parseBody();
    let body: any = {};
    try { body = JSON.parse(String(f.payload ?? '{}')); } catch { throw new FeedbackError(400, 'The feedback form was not readable.'); }
    return { body, shot: f.screenshot ?? body?.screenshot };
  }
  const body = await c.req.json().catch(() => { throw new FeedbackError(400, 'Send the feedback as JSON.'); });
  return { body, shot: body?.screenshot };
}

// ---------------------------------------------------------------- store + notify

interface Who { companyId: string | null; companyName: string | null; planKey: string | null; planStatus: string | null; userId: string | null; userName: string | null; userEmail: string | null; role: string }

async function whoFor(s: Session): Promise<Who> {
  const [co, u, plan] = await Promise.all([
    company(s.companyId),
    sql`select name, email, phone from users where id = ${s.userId}`.then((r) => r[0]),
    plans.planFor(s.companyId).catch(() => null),
  ]);
  return { companyId: s.companyId, companyName: co?.name ?? null, planKey: plan?.key ?? null, planStatus: plan?.status ?? null, userId: s.userId, userName: u?.name ?? null, userEmail: u?.email ?? null, role: s.role };
}

/** The phone's outbox retried a send that already arrived: same item, no duplicate. */
async function already(s: Session, clientKey: string | null) {
  if (!clientKey) return null;
  const [dup] = await sql`select id from feedback where "companyId" = ${s.companyId} and "userId" = ${s.userId} and "clientKey" = ${clientKey}`;
  return (dup?.id as string) ?? null;
}

async function save(input: FeedbackInput, who: Who, shot: { bytes: Uint8Array; type: string } | null, ua: string | null, ipHash: string | null) {
  const fid = id('fb');
  let screenshotKey: string | null = null;
  if (shot) {
    screenshotKey = `${who.companyId ?? 'public'}/feedback/${fid}.${shot.type === 'image/png' ? 'png' : shot.type === 'image/webp' ? 'webp' : 'jpg'}`;
    await putFile(screenshotKey, shot.bytes, shot.type);
  }
  const cx = input.context;
  if (!cx.userAgent && ua) cx.userAgent = ua.slice(0, 400);
  const email = input.email ?? who.userEmail;
  await sql`insert into feedback (id, "companyId", "companyName", "planKey", "planStatus", "userId", "userName", "userEmail", role, email,
      type, message, trying, impact, "contactOk", route, screen, tab, context, "screenshotKey", "clientKey", "ipHash", demo)
    values (${fid}, ${who.companyId}, ${who.companyName}, ${who.planKey}, ${who.planStatus}, ${who.userId}, ${who.userName}, ${who.userEmail}, ${who.role}, ${email},
      ${input.type}, ${input.message}, ${input.trying}, ${input.impact}, ${input.contactOk}, ${cx.route}, ${cx.screen}, ${cx.tab}, ${json(cx)}::jsonb, ${screenshotKey}, ${input.clientKey}, ${ipHash}, ${cx.demo})`;
  await notifyTeam(fid).catch((e) => console.error('Feedback email failed', e));
  return fid;
}

const adminLink = (fid: string) => `${env.publicUrl}/v1/admin/feedback/${fid}`;
const shotLink = (key: string | null | undefined, ttl = 3600) => (key ? fileUrl(key, ttl) : null);

/** One email per new item to FEEDBACK_EMAIL (skipped when unset or email isn't configured). */
async function notifyTeam(fid: string) {
  const to = feedbackEmail();
  if (!to || !has.email()) return;
  const f = parsed(row<any>((await sql`select * from feedback where id = ${fid}`)[0]));
  const cx = f.context ?? {};
  const params = Object.entries(cx.params ?? {}).map(([k, v]) => `${k} ${v}`).join(', ');
  const line = (k: string, v: unknown) => (v ? `<tr><td style="color:#666;padding:2px 12px 2px 0;vertical-align:top">${k}</td><td>${escapeHtml(String(v))}</td></tr>` : '');
  const shot = shotLink(f.screenshotKey, 14 * 86400);
  const html = `<p><b>${escapeHtml(TYPE_LABEL[f.type])}</b>${f.impact ? ` · ${escapeHtml(IMPACT_LABEL[f.impact])}` : ''} on <b>${escapeHtml(f.screen ?? f.route ?? 'unknown screen')}</b></p>
<blockquote style="border-left:3px solid #E8590C;margin:0;padding:4px 12px;white-space:pre-wrap">${escapeHtml(f.message)}</blockquote>
${f.trying ? `<p><b>Trying to:</b> ${escapeHtml(f.trying)}</p>` : ''}
<table style="font-size:13px">${line('From', [f.userName, f.email, f.role].filter(Boolean).join(' · '))}${line('Company', [f.companyName, f.companyId].filter(Boolean).join(' · '))}${line('Plan', [f.planKey, f.planStatus].filter(Boolean).join(' · '))}${line('Route', f.route)}${line('Tab', f.tab)}${line('Ids', params)}${line('App', [cx.appVersion, cx.platform, cx.build].filter(Boolean).join(' · '))}${line('Device', cx.userAgent)}${line('Last error', cx.lastError ? `${cx.lastError.status ?? ''} ${cx.lastError.endpoint ?? ''}: ${cx.lastError.message}` : '')}${line('Contact OK', f.contactOk ? 'yes' : 'no')}${line('Demo', f.demo ? 'yes' : '')}</table>
<p>${shot ? `<a href="${shot}">Screenshot</a> (link works 14 days) · ` : ''}<a href="${adminLink(fid)}">Open in admin API</a> (needs the admin token) · id ${fid}</p>`;
  await mail.send({ kind: 'feedback', to: [to], subject: `[Feedback] ${TYPE_LABEL[f.type]}${f.impact === 'blocks' ? ' (blocks work)' : ''} · ${f.screen ?? f.route ?? 'sign-in'} · ${f.companyName ?? f.email ?? ''}`.slice(0, 180), html, idempotencyKey: mail.mailKey('feedback', fid), ...(f.email ? { replyTo: [f.email] } : {}) });
  await sql`update feedback set "emailedAt" = now() where id = ${fid}`;
}

/** Planned / done: the person who sent it hears back, if they said OK to contact and email is set up. */
async function notifySubmitter(f: any) {
  if (!f.contactOk || !f.email || !has.email() || !['planned', 'done'].includes(f.status)) return false;
  const what = f.status === 'done' ? "is done. It's in HaulBook now" : "is planned. We'll let you know when it's in HaulBook";
  const html = `<p>Hi${f.userName ? ` ${escapeHtml(String(f.userName).split(' ')[0])}` : ''},</p><p>Thanks for your feedback. Your ${escapeHtml(TYPE_LABEL[f.type].toLowerCase())} ${what}.</p>
<blockquote style="border-left:3px solid #E8590C;margin:0;padding:4px 12px;white-space:pre-wrap;color:#555">${escapeHtml(String(f.message).slice(0, 600))}</blockquote>
${f.reply ? `<p>${escapeHtml(f.reply)}</p>` : ''}<p>You can see everything you've sent in Settings › Feedback you've sent.</p><p>The HaulBook team</p>`;
  await mail.send({ kind: 'feedback', to: [f.email], subject: f.status === 'done' ? 'Your HaulBook feedback is done' : 'Your HaulBook feedback is planned', html, idempotencyKey: mail.mailKey('feedback-status', f.id, f.status) });
  await sql`update feedback set "notifiedAt" = now(), "notifiedStatus" = ${f.status} where id = ${f.id}`;
  return true;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hourCount = async (where: any) =>
  Number((await sql`select count(*)::int as n from feedback where "createdAt" > now() - interval '1 hour' and ${where}`)[0].n);
const hashIp = (ip: string) => new Bun.CryptoHasher('sha256').update(`fb:${env.jwtSecret}:${ip}`).digest('hex').slice(0, 32);

// ---------------------------------------------------------------- output

/** What the customer sees: their item and its status. Internal notes never leave the admin API. */
const mine = (f: any) => ({
  id: f.id, type: f.type, impact: f.impact ?? null, message: f.message, trying: f.trying ?? null, screen: f.screen ?? null, route: f.route ?? null,
  status: f.status, statusLabel: STATUS_LABEL[f.status], reply: f.reply ?? null, statusChangedAt: f.statusChangedAt ?? null,
  createdAt: f.createdAt, userName: f.userName ?? null, role: f.role, hasScreenshot: !!f.screenshotKey,
});
const parsed = (f: any) => ({ ...f, context: typeof f.context === 'string' ? JSON.parse(f.context) : f.context });
const adminOut = (f: any) => ({ ...parsed(f), screenshotUrl: shotLink(f.screenshotKey), ipHash: undefined });

// ---------------------------------------------------------------- routes

/** Signed in: office (every plan, read-only too) and drivers. Register on the signed-in router. */
export function registerFeedback(app: Hono<Env>) {
  app.post('/feedback', async (c) => {
    const s = c.get('session');
    const { body, shot } = await readBody(c);
    const input = cleanInput(body);
    const dup = await already(s, input.clientKey);
    if (dup) return c.json({ id: dup, status: 'new', duplicate: true }, 200);
    if ((await hourCount(sql`"userId" = ${s.userId}`)) >= PER_USER_HOUR)
      throw new FeedbackError(429, 'Thanks! You have sent a lot of feedback this hour. Try again a bit later.');
    const shotOk = await readShot(shot);
    const fid = await save(input, await whoFor(s), shotOk, c.req.header('user-agent') ?? null, null);
    return c.json({ id: fid, status: 'new' }, 201);
  });
  /** Office: the company's items. Drivers: their own. */
  app.get('/feedback', async (c) => {
    const s = c.get('session');
    const list = rows<any>(s.role === 'office'
      ? await sql`select * from feedback where "companyId" = ${s.companyId} order by "createdAt" desc limit 200`
      : await sql`select * from feedback where "companyId" = ${s.companyId} and "userId" = ${s.userId} order by "createdAt" desc limit 100`);
    return c.json({ items: list.map(mine) });
  });
}

/** Sign-in screen: "can't sign in" reports. No account, so: email required, rate-limited, spam-guarded. */
export function registerFeedbackPublic(api: Hono<Env>) {
  api.post('/feedback/public', async (c) => {
    const { body, shot } = await readBody(c);
    const input = cleanInput(body, { public: true });
    const ipHash = hashIp(clientIp(c));
    if ((await hourCount(sql`"ipHash" = ${ipHash}`)) >= PUBLIC_PER_IP_HOUR || (await hourCount(sql`"companyId" is null and email = ${input.email}`)) >= PUBLIC_PER_EMAIL_HOUR)
      throw new FeedbackError(429, 'Too many messages from here. Try again in an hour, or email support.');
    // Bots get a normal-looking answer and nothing is stored.
    if (looksLikeSpam(body, input.message)) return c.json({ id: id('fb'), status: 'new' }, 201);
    const shotOk = await readShot(shot);
    const fid = await save({ ...input, clientKey: null }, { companyId: null, companyName: null, planKey: null, planStatus: null, userId: null, userName: null, userEmail: null, role: 'public' }, shotOk, c.req.header('user-agent') ?? null, ipHash);
    return c.json({ id: fid, status: 'new' }, 201);
  });
}

/** HaulBook's team (PLATFORM_ADMIN_TOKEN): list, filter, triage, export. Register on the admin router. */
export function registerFeedbackAdmin(admin: Hono<Env>) {
  const filtered = async (q: Record<string, string | undefined>, limit: number) => {
    const conds = [sql`true`];
    if (q.type) conds.push(sql`type = ${q.type}`);
    if (q.status) conds.push(sql`status = ${q.status}`);
    if (q.plan) conds.push(sql`"planKey" = ${q.plan}`);
    if (q.company) conds.push(sql`("companyId" = ${q.company} or "companyName" ilike ${'%' + q.company + '%'})`);
    if (q.screen) conds.push(sql`(screen ilike ${'%' + q.screen + '%'} or route ilike ${'%' + q.screen + '%'})`);
    if (q.impact) conds.push(sql`impact = ${q.impact}`);
    if (q.role) conds.push(sql`role = ${q.role}`);
    if (q.q) conds.push(sql`(message ilike ${'%' + q.q + '%'} or trying ilike ${'%' + q.q + '%'})`);
    if (q.since && !Number.isNaN(Date.parse(q.since))) conds.push(sql`"createdAt" >= ${new Date(q.since)}`);
    const where = conds.reduce((a, b) => sql`${a} and ${b}`);
    return rows<any>(await sql`select * from feedback where ${where} order by "createdAt" desc limit ${limit}`);
  };
  admin.get('/feedback', async (c) => {
    const q = c.req.query();
    const items = await filtered(q, Math.min(Number(q.limit) || 200, 1000));
    const counts = rows<any>(await sql`select status, count(*)::int as n from feedback group by status`);
    return c.json({ items: items.map(adminOut), counts: Object.fromEntries(counts.map((x) => [x.status, x.n])) });
  });
  admin.get('/feedback/export.csv', async (c) => {
    const items = await filtered(c.req.query(), 10000);
    const csv = toCsv([
      ['id', 'createdAt', 'status', 'type', 'impact', 'screen', 'route', 'tab', 'company', 'companyId', 'plan', 'role', 'user', 'email', 'contactOk', 'message', 'trying', 'appVersion', 'platform', 'lastError', 'screenshot', 'notes', 'reply'],
      ...items.map(parsed).map((f) => [f.id, f.createdAt, f.status, f.type, f.impact ?? '', f.screen ?? '', f.route ?? '', f.tab ?? '', f.companyName ?? '', f.companyId ?? '', f.planKey ?? '', f.role, f.userName ?? '', f.email ?? '', f.contactOk ? 'yes' : 'no',
        f.message, f.trying ?? '', f.context?.appVersion ?? '', f.context?.platform ?? '', f.context?.lastError ? `${f.context.lastError.status ?? ''} ${f.context.lastError.endpoint ?? ''} ${f.context.lastError.message}` : '', shotLink(f.screenshotKey, 7 * 86400) ?? '', f.notes ?? '', f.reply ?? '']),
    ]);
    return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="haulbook-feedback-${new Date().toISOString().slice(0, 10)}.csv"` } });
  });
  admin.get('/feedback/:id', async (c) => {
    const [f] = await sql`select * from feedback where id = ${c.req.param('id')}`;
    if (!f) throw new FeedbackError(404, 'Not found');
    return c.json(adminOut(row(f)));
  });
  /** status, notes (internal), reply (shown to the customer in their list and the email). */
  admin.patch('/feedback/:id', async (c) => {
    const b: any = await c.req.json().catch(() => ({}));
    const [cur] = await sql`select * from feedback where id = ${c.req.param('id')}`;
    if (!cur) throw new FeedbackError(404, 'Not found');
    if (b.status !== undefined && !STATUSES.includes(b.status)) throw new FeedbackError(422, `Status is one of: ${STATUSES.join(', ')}.`);
    const status = b.status ?? cur.status;
    const notes = b.notes === undefined ? cur.notes : opt(b.notes, 8000);
    const reply = b.reply === undefined ? cur.reply : opt(b.reply, 2000);
    const changed = status !== cur.status;
    const [f] = await sql`update feedback set status = ${status}, notes = ${notes}, reply = ${reply}, "updatedAt" = now(),
      "statusChangedAt" = ${changed ? sql`now()` : sql`"statusChangedAt"`} where id = ${cur.id} returning *`;
    const out = row<any>(f);
    let emailed = false;
    if (changed && out.notifiedStatus !== status) emailed = await notifySubmitter(out).catch((e) => { console.error('Feedback status email failed', e); return false; });
    return c.json({ ...adminOut(out), emailed });
  });
}


