import { plainCell } from './csv';
import { Hono } from 'hono';
import { timingSafeEqual } from 'node:crypto';
import { AiUnavailable, checkPod, classifyDocument, readRateCon } from './ai';
import { checkSecret, clearTries, endSessions, hashSecret, issueToken, lockedFor, normPhone, noteFail, officeOnly, PIN_HELP, PIN_RULE, requireAuth, takeTry, wrongTry, type Env } from './auth';
import { bodyLimits, perAddress } from './limits';
import { fileHeaders, sniffType, UPLOAD_KINDS } from './filetype';
import * as usage from './usage';
import { plainSettings } from './settings-check';
import { LINKS_PER_HOUR, makeToken, markConfirmed, recentLinks, takeToken } from './confirm';
import { sendConfirmation, sendInvitation } from './confirm-mail';
import { blockers, buildInvoiceLines, defaultSettings, priceFromRule, sumLines, type AccessorialRule, type AccessorialType } from './billing';
import { company, docOut, accOut, settingsOut, snapshot } from './data';
import { id, json, row, rows, sql, setFields, NothingToChange } from './db';
import { env, has } from './env';
import { escapeHtml, ftpConfigProblem, ftpHostProblem, uploadBatch, type Attachment, type FtpConfig } from './outbound';
import { loadIntegration, saveIntegration } from './secrets';
import * as mail from './mail';
import * as emailIn from './intake';
import { brokerOut, brokerProblems, brokerRoutes, brokersJob, checkCompanyBroker, cleanBrokerChecks, matchBroker, problemLine, rateConBrokerCheck, rateConForm } from './brokers';
import { checkReceipts, notify, pushRoutes, registerDevice } from './push';
import { accountRoutes, publicAccountRoutes, versionInfo } from './account';
import { buildPacket } from './packet';
import { PDFDocument } from 'pdf-lib';
import * as qboSync from './qbo-sync';
import { seedSample } from './seed';
import { DEMO_CO, DEMO_USERS, demoEnabled, resetDemo, samplesAllowed } from './demo';
import * as plans from './plans';
import * as stripe from './stripe';
import { extFor, fileUrl, getFile, putFile, verifyFileSig } from './storage';
import { extractFields, matchLoad, mentionsLoad } from './ocr';
import { ROUTE_KEYS, afterLoadSaved, mileageErrorStatus, mileageSettings, mileageStatus, milesOnCreate, milesOnPatch, registerMileage, truckForLoad } from './mileage-routes';
import { assignByText } from './trucks';
import * as settle from './settlements';
import { registerSettlements } from './settlementRoutes';
import { BooksError } from './books';
import { registerBooks, registerBooksAdmin, registerBooksAssets, registerBooksBank, registerBooksClose, registerBooksPayables } from './books-routes';
import { sweepAll as booksSweepAll } from './books-sync';
import { fmcsaConfigured } from './fmcsa';
import { BoardError, LOAD_SOURCES, SOURCE_ERROR, checkPosting, cleanBoards, linkPosting, registerBoardRoutes } from './boards';
import * as collections from './collections';
import { brokerAuthority } from './brokerAuthority';
import { registerTelematics, registerTelematicsPublic, telematicsErrorStatus } from './telematics-routes';
import { eldSettings, sync as telematicsSync, telematicsStatus } from './telematics';
import * as esign from './esign';
import * as gps from './gps';
import { linkLoadFacilities } from './facilities';
import * as tracking from './tracking';
import { iftaError, iftaSettings, registerIfta } from './ifta-routes';
import { iftaReminder, iftaStatus } from './ifta';
import { registerFuelCards, registerFuelCardsPublic } from './fuel-cards-routes';
import { cardErrorOf } from './fuel-cards';
import { factorErrorOf } from './factor-import';
import { registerFactorImport } from './factor-routes';
import { registerBillingLag } from './billing-lag';
import { feedStatus, feedsJob } from './fuel-feeds';
import { packetPages, invoiceTime } from './template-render';
import { registerEditors, editorsStatus } from './editors';
import * as tickets from './tickets';
import { assignGuard, registerDispatch } from './dispatch';
import { loadNeeds, registerMatch } from './match';
import * as driverEmail from './driver-email';
import { registerReports } from './reports';
import * as detentionNotices from './detention-notices';
import { priceDetention, ruleForLoad } from './detention-terms';
import * as pagecheck from './pagecheck';
import * as truckMap from './truck-map';
import { registerRouting, registerRoutingPublic, routingErrorOf, routingStatus } from './routing';
import { feedbackErrorOf, feedbackStatus, registerFeedback, registerFeedbackAdmin, registerFeedbackPublic } from './feedback';

export const api = new Hono<Env>();
// Request bodies are small unless the route takes a file (limits.ts). Runs before any route reads the body.
api.use('*', bodyLimits);
// Per network address: sign-in tries, new companies, password reset emails, demo resets.
const signInLimit = perAddress('sign-in', 30, 15);
const setupLimit = perAddress('setup', 10, 60);
const resetLimit = perAddress('password-reset', 5, 60);
const demoResetLimit = perAddress('demo-reset', 6, 60);

const MAX_FILE = 15 * 1024 * 1024;
const DOC_TYPES = new Set(['rate_con', 'pod', 'bol', 'lumper', 'scale', 'other']);
const ACC_TYPES = new Set(['detention', 'layover', 'extra_stop', 'fuel', 'early_late', 'lumper', 'tonu']);
const bad = (msg: string) => ({ error: msg });

class HttpError extends Error {
  constructor(public status: 400 | 401 | 403 | 404 | 409 | 422 | 501 | 502, msg: string) {
    super(msg);
  }
}
api.onError((err, c) => {
  if (err instanceof HttpError) return c.json(bad(err.message), err.status);
  if (err instanceof qboSync.QboHttpError) return c.json(bad(err.message), err.status);
  if (err instanceof settle.SettleError) return c.json(bad(err.message), err.status);
  if (err instanceof BooksError) return c.json(bad(err.message), err.status);
  if (err instanceof esign.EsignError) return c.json(bad(err.message), err.status);
  if (err instanceof plans.PlanError) return c.json({ error: err.message, ...err.detail }, err.status as 402);
  if (err instanceof NothingToChange) return c.json(bad(err.message), 422);
  if (err instanceof AiUnavailable) return c.json(bad(err.message), 501);
  if (err instanceof usage.UsageStop) return c.json({ ...bad(err.message), ...(err instanceof usage.UsageLimit ? { limit: err.kind } : { confirmEmail: true }) }, err.status);
  const trk = tracking.trackingErrorStatus(err);
  if (trk) return c.json(bad((err as Error).message), trk);
  const gs = gps.gpsErrorStatus(err);
  if (gs) return c.json(gps.gpsErrorBody(err), gs);
  const ms = mileageErrorStatus(err);
  if (ms) return c.json(bad((err as Error).message), ms);
  const ts = telematicsErrorStatus(err);
  if (ts) return c.json(bad((err as Error).message), ts);
  const fc = cardErrorOf(err);
  if (fc) return c.json(fc.body, fc.status);
  const ie = iftaError(err);
  if (ie) return c.json(ie.body, ie.status);
  const fe = factorErrorOf(err);
  if (fe) return c.json(fe.body, fe.status);
  const tm = truckMap.trackErrorOf(err);
  if (tm) return c.json(tm.body, tm.status);
  const ro = routingErrorOf(err);
  if (ro) return c.json(ro.body, ro.status);
  const fb = feedbackErrorOf(err);
  if (fb) return c.json(fb.body, fb.status);
  console.error(err);
  return c.json(bad('Something went wrong on the server.'), 500);
});

/** Pull uploaded files out of a multipart body and store them. */
async function storeUploads(companyId: string, prefix: string, files: unknown[], samples: unknown[] = []) {
  const pages: { key: string; contentType: string; width?: number; height?: number; sample?: string }[] = [];
  // A sample page on a real company's load would go out in the invoice packet as if it were real paperwork.
  if (samples.length && !samplesAllowed(companyId)) throw new HttpError(422, 'Sample pages are only for the demo. Take a photo or choose a file.');
  // "Sample page" from the demo (no camera): stored as a marker, drawn by the app and the PDF builder.
  for (const sm of samples) if (typeof sm === 'string' && ['pod', 'ratecon', 'receipt'].includes(sm)) pages.push({ key: '', contentType: 'image/jpeg', sample: sm });
  for (const f of files) {
    if (!(f instanceof File)) continue;
    if (f.size > MAX_FILE) throw new HttpError(422, `${f.name || 'A file'} is over 15 MB.`);
    const bytes = new Uint8Array(await f.arrayBuffer());
    // iPhone HEIC photos can't be placed in the invoice PDF, so the factor would get a blank page.
    if (/heic|heif/i.test(f.type) || isHeic(bytes))
      throw new HttpError(422, 'This photo is in iPhone HEIC format. Take it with the scanner in HaulBook, or set iPhone Settings > Camera > Formats to Most Compatible.');
    // The type comes from the file's bytes, never from what the sender called it (filetype.ts).
    const type = sniffType(bytes);
    if (!type) throw new HttpError(422, UPLOAD_KINDS);
    const key = `${companyId}/${prefix}/${id('f')}.${extFor(type)}`;
    await putFile(key, bytes, type);
    pages.push({ key, contentType: type });
  }
  return pages;
}

function isHeic(b: Uint8Array) {
  if (b.length < 12) return false;
  const tag = String.fromCharCode(...b.slice(4, 8));
  const brand = String.fromCharCode(...b.slice(8, 12));
  return tag === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand);
}

/** Replay-safe POSTs: the app sends an Idempotency-Key, and a retried upload returns the first result instead of a duplicate. */
async function once(c: any, companyId: string, run: () => Promise<{ status: number; body: unknown }>) {
  const key = String(c.req.header('idempotency-key') ?? '').slice(0, 120);
  if (!key) { const r = await run(); return c.json(r.body, r.status); }
  const [claimed] = await sql`insert into idempotency ("companyId", key) values (${companyId}, ${key}) on conflict do nothing returning key`;
  if (!claimed) {
    // Same request already done (or still running): wait for its result.
    for (let i = 0; i < 100; i++) {
      const [hit] = await sql`select status, body from idempotency where "companyId" = ${companyId} and key = ${key}`;
      if (hit && hit.status > 0) return c.json(typeof hit.body === 'string' ? JSON.parse(hit.body) : hit.body, hit.status);
      if (!hit) break;
      await Bun.sleep(100);
    }
    const r = await run();
    return c.json(r.body, r.status);
  }
  try {
    const r = await run();
    if (r.status < 300) await sql`update idempotency set status = ${r.status}, body = ${json(r.body)}::jsonb where "companyId" = ${companyId} and key = ${key}`;
    else await sql`delete from idempotency where "companyId" = ${companyId} and key = ${key}`;
    return c.json(r.body, r.status);
  } catch (e) {
    await sql`delete from idempotency where "companyId" = ${companyId} and key = ${key}`;
    throw e;
  }
}

/** A driver on the load: the assigned driver or the co-driver (team). */
const onLoad = (load: any, userId: string) => load.driverId === userId || load.coDriverId === userId;
const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v));
const TZ_OK = (tz: string) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };

function cleanStops(v: unknown) {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 10) throw new HttpError(422, 'Stops must be a list of up to 10 stops.');
  return v.map((x: any) => {
    if (!x?.city || typeof x.city !== 'string') throw new HttpError(422, 'Each stop needs a city.');
    if (x.at !== undefined && x.at !== null && x.at !== '' && !isDate(x.at)) throw new HttpError(422, `Stop in ${x.city}: the date is not a date.`);
    // facilityId: plan 07. Addresses in the body (stops[i].address) are matched to facilities after saving.
    return { city: x.city.trim(), type: x.type === 'delivery' ? 'delivery' : 'pickup', at: x.at || undefined, ref: typeof x.ref === 'string' ? x.ref.trim() : undefined, facilityId: typeof x.facilityId === 'string' && x.facilityId ? x.facilityId : undefined };
  });
}

async function sameCompanyUser(companyId: string, userId: unknown) {
  const [u] = await sql`select 1 from users where id = ${String(userId)} and "companyId" = ${companyId} and active`;
  return !!u;
}

const asFiles = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []);

async function loadFor(companyId: string, loadId: string) {
  const [l] = await sql`select * from loads where id = ${loadId} and "companyId" = ${companyId}`;
  if (!l) throw new HttpError(404, 'Load not found');
  return row<any>(l);
}

// ---------------------------------------------------------------- public

const demoRateCon = () => {
  const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  return {
    loadNumber: 'BW-11088', pickupNumber: 'PU 55377', brokerName: 'Bluewater Logistics', brokerEmail: 'billing@bluewater.example', brokerMc: 'MC 712455',
    pickupCity: 'Little Rock, AR', pickupAt: `${day(2)}T08:00`, deliveryCity: 'Louisville, KY', deliveryAt: `${day(3)}T10:00`,
    rate: 3500, miles: 512, commodity: 'Canned goods', weightLbs: 41000, lowConfidence: ['pickupNumber', 'deliveryAt'] as any[],
    pickupAddress: '8200 Scott Hamilton Dr, Little Rock, AR 72209', pickupName: 'Delta Canning Co', deliveryAddress: '4400 Produce Rd, Louisville, KY 40218', deliveryName: 'Ohio Valley Grocers DC',
  };
};

api.get('/health', async (c) => c.json({ ok: true, ai: has.ai(), email: has.email(), quickbooks: has.qbo(), quickbooksEnvironment: env.qbo.environment, demo: demoEnabled(), signup: env.openSignup, billing: has.stripe(), billingEnforced: env.billingEnforce, inboundEmail: has.inbound(), emailWebhooks: !!env.resendWebhookSecret, mileage: mileageStatus(), gps: { geocoder: has.mileage() }, push: has.push(), fmcsa: fmcsaConfigured(), collections: { reminders: has.email(), brokerAuthority: brokerAuthority().configured(), networkDaysToPay: env.networkDaysToPay }, eld: telematicsStatus(), esignPod: 'per_company', esignBol: 'per_company', tracking: { map: has.mapbox() }, truckMap: { webMap: !!env.mapbox.publicToken, picture: has.mapbox() }, routing: routingStatus(), ifta: iftaStatus(), fuelCards: { feeds: feedStatus() }, editors: await editorsStatus(), tickets: tickets.ticketsStatus(), ...driverEmail.status(), feedback: feedbackStatus(), ...versionInfo() }));
publicAccountRoutes(api);


/** First-run: create the company and the first office user. Needs SETUP_KEY. */
api.post('/auth/setup', setupLimit, async (c) => {
  // use: "track" = Track plan trial (tracking only), anything else = the full office on the catalog's trial plan.
  const b = ((await c.req.json().catch(() => null)) ?? {}) as { setupKey: string; companyName: string; mcNumber?: string; name: string; email: string; password: string; sampleData?: boolean; use?: 'track' | 'full'; factorName?: string };
  // The setup key is HaulBook's own invitation: a company made with it is trusted as it is. A company that signs
  // itself up (open sign-up, no key) confirms its email before HaulBook sends email or reads documents for it.
  const invited = !!env.setupKey && b.setupKey === env.setupKey;
  if (!env.openSignup && !invited) return c.json(bad('Setup key is wrong.'), 403);
  if (![b.companyName, b.email, b.password].every((v) => typeof v === 'string') || !['string', 'undefined'].includes(typeof b.name) || !b.companyName.trim() || !b.email.includes('@') || b.password.length < 8)
    return c.json(bad('Company name, email and a password of 8+ characters are required.'), 422);
  if (b.companyName.trim().length > 120 || b.email.trim().length > 200 || b.password.length > 200 || (b.name ?? '').trim().length > 80)
    return c.json(bad('The company name can be up to 120 characters, the email and password up to 200, and your name up to 80.'), 422);
  const email = b.email.trim().toLowerCase();
  // An invitation nobody accepted does not hold the address: the person can still set up their own company.
  await sql`update users set email = null, active = false where email = ${email} and role = 'office' and "passwordHash" is null and "emailVerifiedAt" is null`;
  const [exists] = await sql`select 1 from users where email = ${email}`;
  if (exists) return c.json(bad('That email already has an account. Use "Forgot password?" on the sign-in screen to get in.'), 409);
  const confirmed = invited || !has.email();
  const companyId = id('co');
  const userId = id('u');
  const factorName = typeof b.factorName === 'string' ? b.factorName.trim().slice(0, 80) : '';
  await sql`insert into companies (id, name, "mcNumber", settings) values (${companyId}, ${b.companyName.trim()}, ${b.mcNumber ?? ''}, ${json({ ...defaultSettings(), factorName })}::jsonb)`;
  await sql`insert into users (id, "companyId", role, name, email, "passwordHash", "emailVerifiedAt") values (${userId}, ${companyId}, 'office', ${b.name?.trim() || 'Office'}, ${email}, ${await hashSecret(b.password)}, ${confirmed ? new Date() : null})`;
  await plans.startTrial(companyId, b.use === 'track' ? 'track' : undefined);
  await truckMap.afterSignup(companyId, b.use);
  const sample = b.sampleData ? await seedSample(companyId) : undefined;
  // The account works either way; a failed email can be sent again from the app.
  if (!confirmed) await sendConfirmation({ id: userId, name: b.name?.trim() || 'Office', email }).catch((e) => console.error('confirmation email failed', e));
  return c.json({ token: await issueToken({ userId, companyId, role: 'office' }), user: { id: userId, name: b.name, role: 'office' }, sample, emailConfirmed: confirmed });
});

api.post('/auth/office/login', signInLimit, async (c) => {
  const { email, password: sentPassword } = ((await c.req.json().catch(() => null)) ?? {}) as { email?: unknown; password?: unknown };
  const addr = String(email ?? '').trim().toLowerCase(), password = String(sentPassword ?? '');
  const tooMany = (min: number) => c.json(bad(`Too many wrong tries. Try again in ${min} min.`), 429);
  const [u] = await sql`select * from users where email = ${addr} and role = 'office' and active`;
  if (!u) {
    // No such login: counted by email in memory, so the answers are the same as for a real one.
    const k = `office:${addr.slice(0, 200)}`;
    const wait = lockedFor(k);
    if (wait) return tooMany(wait);
    noteFail(k);
    return c.json(bad('Email or password is wrong.'), 401);
  }
  const t = await takeTry(u.id);
  if (!t.ok) return tooMany(t.minutes);
  if (!(await checkSecret(password, u.passwordHash))) { await wrongTry(u.id, t.n); return c.json(bad('Email or password is wrong.'), 401); }
  await clearTries(u.id);
  return c.json({ token: await issueToken({ userId: u.id, companyId: u.companyId, role: 'office' }, u.sessionEpoch), user: { id: u.id, name: u.name, role: 'office' } });
});

api.post('/auth/driver/login', signInLimit, async (c) => {
  const sent = ((await c.req.json().catch(() => null)) ?? {}) as { phone?: unknown; pin?: unknown; companyId?: unknown };
  const phone = sent.phone, pin = String(sent.pin ?? ''), companyId = typeof sent.companyId === 'string' && sent.companyId ? sent.companyId : undefined;
  // A phone number is at most 15 digits. Whatever else was sent is cut there: it is a lookup key, here and in memory.
  const ph = normPhone(String(phone ?? '')).slice(0, 20);
  const tooMany = (min: number) => c.json(bad(`Too many wrong PINs. Try again in ${min} min, or ask your office to reset your PIN.`), 429);
  const cands = await sql`select u.*, co.name as "companyName" from users u join companies co on co.id = u."companyId"
    where u.phone = ${ph} and u.role = 'driver' and u.active ${companyId ? sql`and u."companyId" = ${companyId}` : sql``}`;
  if (!cands.length) {
    // No driver with that phone: counted by phone in memory, so the answers are the same as for a real one.
    const k = `driver:${ph}:${(companyId ?? '').slice(0, 40)}`;
    const wait = lockedFor(k);
    if (wait) return tooMany(wait);
    noteFail(k);
    return c.json(bad('Phone number or PIN is wrong.'), 401);
  }
  // Every record with this phone spends one of its own tries, and a wrong PIN counts against each record it does
  // not fit, even when it fits another. A locked record is not tried at all.
  const ok: any[] = [];
  let wait = 0;
  for (const x of cands) {
    const t = await takeTry(x.id);
    if (!t.ok) { wait = Math.max(wait, t.minutes); continue; }
    if (await checkSecret(pin, x.passwordHash)) { ok.push(x); await clearTries(x.id); }
    else await wrongTry(x.id, t.n);
  }
  // Nothing fitted. When a record with this phone is locked, say so: the PIN may well be that record's own, and
  // "wrong PIN" would send its driver looking for a mistake that is not there.
  if (!ok.length) return wait ? tooMany(wait) : c.json(bad('Phone number or PIN is wrong.'), 401);
  // Lease drivers who haul for more than one carrier pick which one to sign in to.
  if (ok.length > 1) return c.json({ error: 'You drive for more than one carrier. Pick one.', choices: ok.map((x) => ({ companyId: x.companyId, companyName: x.companyName })) }, 409);
  const u = ok[0];
  // A PIN from before the 6-digit rule still signs in; the app asks the driver to choose a longer one.
  const pinTooShort = PIN_RULE.test(pin) ? undefined : true;
  return c.json({ token: await issueToken({ userId: u.id, companyId: u.companyId, role: 'driver' }, u.sessionEpoch), user: { id: u.id, name: u.name, role: 'driver', driverId: u.id }, pinTooShort });
});

/** A driver chooses a new PIN (asked for at sign-in when the PIN is shorter than 6 digits). Other devices are signed out. */
api.post('/auth/driver/pin', requireAuth, async (c) => {
  const s = c.get('session');
  if (s.role !== 'driver') return c.json(bad('Only drivers have a PIN.'), 403);
  const sent = ((await c.req.json().catch(() => null)) ?? {}) as { current?: unknown; pin?: unknown };
  const b = { current: typeof sent.current === 'string' ? sent.current : '', pin: typeof sent.pin === 'string' ? sent.pin : '' };
  if (!PIN_RULE.test(b.pin)) return c.json(bad(`Choose ${PIN_HELP}.`), 422);
  const t = await takeTry(s.userId);
  if (!t.ok) return c.json(bad(`Too many wrong PINs. Try again in ${t.minutes} min, or ask your office to reset your PIN.`), 429);
  const [u] = await sql`select "passwordHash" from users where id = ${s.userId}`;
  if (!(await checkSecret(b.current, u?.passwordHash))) { await wrongTry(s.userId, t.n); return c.json(bad('Your current PIN is wrong.'), 403); }
  if (b.current === b.pin) return c.json(bad('Choose a PIN that is different from the current one.'), 422);
  await sql`update users set "passwordHash" = ${await hashSecret(b.pin)} where id = ${s.userId}`;
  await clearTries(s.userId);
  return c.json({ ok: true, token: await issueToken(s, await endSessions(s.userId)) });
});

/** Sign out everywhere: every session of this user ends, this one included. */
api.post('/auth/sign-out-everywhere', requireAuth, async (c) => {
  await endSessions(c.get('session').userId);
  return c.json({ ok: true });
});

/** Forgot password: email a one-hour reset link. Same answer whether or not the email exists. */
api.post('/auth/password/forgot', resetLimit, async (c) => {
  const sent = ((await c.req.json().catch(() => null)) ?? {}) as { email?: unknown };
  const email = typeof sent.email === 'string' ? sent.email.slice(0, 200) : '';
  if (!has.email()) return c.json(bad('Password reset by email isn\'t turned on yet. Contact HaulBook support.'), 501);
  const [u] = await sql`select id, name from users where email = ${email.trim().toLowerCase()} and role = 'office' and active`;
  // At most three reset emails an hour for one login, whoever asks and from wherever. The answer is the same either way.
  if (u && (await recentLinks(u.id, 'reset')) < LINKS_PER_HOUR) {
    const link = `${env.publicUrl}/v1/auth/password/reset?token=${await makeToken(u.id, 'reset', 1)}`;
    await mail.send({ kind: 'reset', to: [email.trim().toLowerCase()], subject: 'Reset your HaulBook password', html: `<p>Hi ${escapeHtml(u.name)},</p><p><a href="${link}">Choose a new password</a>. The link works for one hour.</p><p>If you didn't ask for this, ignore this email.</p>` });
  }
  return c.json({ ok: true });
});

const resetPage = (token: string, msg = '') => `<!doctype html><meta name=viewport content="width=device-width"><title>Reset password</title>
<body style="font:17px system-ui;max-width:420px;margin:60px auto;padding:0 20px"><h2>Choose a new password</h2>${msg ? `<p style="color:#C2362B">${escapeHtml(msg)}</p>` : ''}
<form method=post><input type=hidden name=token value="${escapeHtml(token)}"><input name=password type=password minlength=8 required placeholder="New password (8+ characters)" style="width:100%;padding:12px;font-size:17px;margin:8px 0">
<button style="width:100%;padding:12px;font-size:17px;background:#E8590C;color:#fff;border:0;border-radius:10px">Save password</button></form></body>`;

api.get('/auth/password/reset', (c) => c.html(resetPage(c.req.query('token') ?? '')));
api.post('/auth/password/reset', perAddress('password-reset-use', 20, 60), async (c) => {
  const isForm = (c.req.header('content-type') ?? '').includes('form');
  const b: any = (isForm ? await c.req.parseBody().catch(() => null) : await c.req.json().catch(() => null)) ?? {};
  const token = typeof b.token === 'string' ? b.token.slice(0, 200) : '', password = typeof b.password === 'string' ? b.password : '';
  const fail = (m: string, st: 400 | 422 = 400) => (isForm ? c.html(resetPage(token, m), st) : c.json(bad(m), st));
  if (password.length < 8) return fail('Use at least 8 characters.', 422);
  if (password.length > 200) return fail('Use a password of up to 200 characters.', 422);
  // A reset link, or the invitation for an office login a colleague added.
  const r = await takeToken(token, ['reset', 'invite']);
  if (!r) return fail('This link has expired or was already used. Ask for a new one.');
  await sql`update users set "passwordHash" = ${await hashSecret(password)} where id = ${r.userId}`;
  // The link came by email: the address is proven.
  await markConfirmed(r.userId);
  // A new password signs every device out, and a login locked by wrong tries works again.
  await endSessions(r.userId);
  await clearTries(r.userId);
  return isForm ? c.html('<body style="font:17px system-ui;text-align:center;padding:60px"><h2>Password saved</h2><p>Go back to HaulBook and sign in.</p>') : c.json({ ok: true });
});

const confirmPage = (title: string, body: string) => `<!doctype html><meta name=viewport content="width=device-width"><title>${escapeHtml(title)}</title>
<body style="font:17px system-ui;max-width:420px;margin:60px auto;padding:0 20px;text-align:center"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p></body>`;

/** The link in the confirmation email. */
api.get('/auth/email/confirm', perAddress('email-confirm', 30, 60), async (c) => {
  const r = await takeToken(c.req.query('token') ?? '', ['confirm']);
  if (!r) return c.html(confirmPage('This link has expired or was already used', 'If your email is not confirmed yet, send a new link from the banner on Home in HaulBook.'), 400);
  await markConfirmed(r.userId);
  return c.html(confirmPage('Email confirmed', 'Email sending and document reading are on. Go back to HaulBook.'));
});

/** Send the confirmation email again (the banner on Home). */
api.post('/auth/email/resend', resetLimit, requireAuth, async (c) => {
  const s = c.get('session');
  if (!has.email()) return c.json(bad("Email isn't turned on yet on this server."), 501);
  const [u] = await sql`select id, name, email, "emailVerifiedAt" from users where id = ${s.userId} and role = 'office'`;
  if (!u?.email) return c.json(bad('This login has no email address.'), 422);
  if (u.emailVerifiedAt) return c.json({ ok: true, confirmed: true });
  if ((await recentLinks(u.id, 'confirm')) >= LINKS_PER_HOUR) return c.json(bad('We already sent the link a few times. Look in your spam folder, or try again in an hour.'), 429);
  await sendConfirmation(u);
  return c.json({ ok: true, confirmed: false, sentTo: u.email });
});

/** Demo logins: one tap, no password, demo company only. */
api.post('/auth/demo', async (c) => {
  if (!demoEnabled()) return c.json(bad('Demo mode is off.'), 404);
  const { as } = await c.req.json<{ as: keyof typeof DEMO_USERS }>();
  const userId = DEMO_USERS[as];
  if (!userId) return c.json(bad('Unknown demo user'), 422);
  const [u] = await sql`select id, name, role, "sessionEpoch" from users where id = ${userId}`;
  if (!u) return c.json(bad('Demo data is missing. Reset the demo.'), 404);
  return c.json({ token: await issueToken({ userId, companyId: DEMO_CO, role: u.role }, u.sessionEpoch), user: { id: u.id, name: u.name, role: u.role, driverId: u.role === 'driver' ? u.id : undefined } });
});

api.post('/auth/demo/reset', demoResetLimit, async (c) => {
  if (!demoEnabled()) return c.json(bad('Demo mode is off.'), 404);
  await resetDemo();
  return c.json({ ok: true });
});

/** Signed, expiring file links (scanned pages, receipts, packets). */
api.get('/files/:key{.+}', async (c) => {
  const key = decodeURIComponent(c.req.param('key'));
  if (!verifyFileSig(key, c.req.query('exp'), c.req.query('sig'))) return c.json(bad('Link expired'), 403);
  const f = await getFile(key);
  if (!f) return c.json(bad('Not found'), 404);
  return new Response(f.data, { headers: fileHeaders(key, f.contentType, f.data) });
});

// QuickBooks: OAuth callback, reconnect and disconnect pages, webhooks (api/src/qbo-sync.ts).
qboSync.registerPublic(api);
registerTelematicsPublic(api);
// Plan 08: the office's signed map picture URL.
tracking.registerTrackingPublic(api);
// Track plan: the office truck map picture (signed URL).
truckMap.registerTruckMapPublic(api);
// Plan 16: live fuel card feed webhooks (AtoB, Standard Webhooks signature).
registerFuelCardsPublic(api);
registerRoutingPublic(api);
// In-app feedback from the sign-in screen (no account: email required, rate-limited).
registerFeedbackPublic(api);

/** Scheduled jobs. Call with header x-cron-secret (a Railway cron function does this). */
api.post('/cron/:job', async (c) => {
  if (!env.cronSecret || c.req.header('x-cron-secret') !== env.cronSecret) return c.json(bad('Forbidden'), 403);
  // Rate cons by email: retry failed and stuck inbound emails (all companies at once).
  if (c.req.param('job') === 'inbound') return c.json(await emailIn.retryInbound());
  // Push receipts are checked across all companies at once.
  if (c.req.param('job') === 'push-receipts') return c.json(await checkReceipts());
  // Books (plan 17): bring every company's ledger in line with its invoices, settlements and fuel.
  if (c.req.param('job') === 'books') return c.json(await booksSweepAll());
  // Plan 07: "free time ends in 30 minutes" (every 5 minutes) and deleting old raw GPS points (daily).
  // Per-broker detention terms: the same run raises the "Notify broker" office alert (GPS and ELD arrivals).
  if (c.req.param('job') === 'free-time-alerts') return c.json({ ...(await gps.freeTimeAlerts()), notices: await detentionNotices.job() });
  // Track plan: on-duty phone points follow the same retention days.
  if (c.req.param('job') === 'location-purge') return c.json({ ...(await gps.purgeLocation()), duty: await truckMap.purgeDuty() });
  const companies = await sql`select id from companies`;
  const out: Record<string, unknown> = {};
  for (const { id: cid } of companies) {
    try {
      if (c.req.param('job') === 'eod') out[cid] = env.billingEnforce && !(await plans.allows(cid, 'eod_reports')) ? 'not on plan' : await sendEod(cid);
      else if (c.req.param('job') === 'plans') out[cid] = await plansJob(cid);
      else if (c.req.param('job').startsWith('quickbooks-')) out[cid] = await qboSync.cronJob(c.req.param('job'), cid);
      else if (c.req.param('job') === 'settlements') out[cid] = env.billingEnforce && !(await plans.allows(cid, 'settlements')) ? 'not on plan' : await settle.cronDraft(cid);
      else if (c.req.param('job') === 'brokers') out[cid] = await brokersJob(cid);
      else if (c.req.param('job') === 'reminders') out[cid] = await collections.remindersJob(cid);
      // One FMCSA job: with plan 15's FMCSA set up, "fmcsa" runs the same recheck as "brokers" (shared cache, both views updated).
      else if (c.req.param('job') === 'fmcsa') out[cid] = fmcsaConfigured() ? await brokersJob(cid) : await collections.authorityJob(cid);
      else if (c.req.param('job') === 'fuel-cards') out[cid] = env.billingEnforce && !(await plans.allows(cid, 'fuel_cards')) ? 'not on plan' : await feedsJob(cid);
      else if (c.req.param('job') === 'telematics') out[cid] = env.billingEnforce && !(await plans.allows(cid, 'eld')) && !(await plans.allows(cid, 'truck_tracking')) ? 'not on plan' : await telematicsSync(cid);
    } catch (e) {
      out[cid] = String(e);
    }
  }
  return c.json(out);
});

// Resend: inbound mail (rate cons by email) and delivery events for sent mail. Svix-signed.
api.post('/integrations/resend/webhook', async (c) => {
  const r = await emailIn.acceptWebhook(await c.req.text(), (n) => c.req.header(n));
  return c.json(r.body, r.status);
});

// ---- HaulBook's own billing (Stripe). Prices live in the pricing catalog (pricing/catalog.json).

api.post('/integrations/stripe/webhook', async (c) => {
  const raw = await c.req.text();
  if (!stripe.verifyWebhook(raw, c.req.header('stripe-signature'))) return c.json(bad('Bad signature'), 400);
  const event = JSON.parse(raw);
  const [seen] = await sql`insert into stripe_events (id, type) values (${event.id}, ${event.type}) on conflict (id) do nothing returning id`;
  if (!seen) return c.json({ ok: true, duplicate: true });
  try {
    await stripe.handleEvent(event);
  } catch (e) {
    // Let Stripe retry: forget the event id so the retry is processed.
    await sql`delete from stripe_events where id = ${event.id}`;
    throw e;
  }
  return c.json({ ok: true });
});

/** Cron "plans": heal missed Stripe webhooks, and bill last month's extra loads once. */
async function plansJob(companyId: string) {
  const status = await stripe.reconcile(companyId).catch((e) => `reconcile failed: ${(e as Error).message}`);
  const view = await plans.planFor(companyId);
  const a = view.limits.loadsPerMonth;
  if (!view.subscribed || a.included === null || !a.overageCents || view.status === 'comped') return { status, overage: 0 };
  const co = await company(companyId);
  const tz = co.settings?.timeZone || 'America/Chicago';
  const [m] = await sql`select to_char(date_trunc('month', now() at time zone ${tz}) - interval '1 month', 'YYYY-MM') as month,
      (select count(*) from loads where "companyId" = ${companyId}
         and "createdAt" >= ((date_trunc('month', now() at time zone ${tz}) - interval '1 month') at time zone ${tz})
         and "createdAt" < (date_trunc('month', now() at time zone ${tz}) at time zone ${tz})) as loads`;
  const extra = Number(m.loads) - a.included;
  if (extra <= 0) return { status, overage: 0 };
  const [claimed] = await sql`insert into overage_billed ("companyId", month, loads) values (${companyId}, ${m.month}, ${extra}) on conflict do nothing returning month`;
  if (!claimed) return { status, overage: 'already billed' };
  try {
    const item: any = await stripe.billOverage(companyId, m.month, extra, a.overageCents);
    await sql`update overage_billed set "stripeItemId" = ${item?.id ?? null} where "companyId" = ${companyId} and month = ${m.month}`;
  } catch (e) {
    await sql`delete from overage_billed where "companyId" = ${companyId} and month = ${m.month}`;
    throw e;
  }
  return { status, overage: extra };
}

// ---- admin: HaulBook's own team changes pricing and company plans here (PLATFORM_ADMIN_TOKEN).
const admin = new Hono<Env>();
admin.use('*', async (c, next) => {
  const t = c.req.header('x-admin-token') ?? '';
  if (!env.platformAdminToken || t.length !== env.platformAdminToken.length || !timingSafeEqual(Buffer.from(t), Buffer.from(env.platformAdminToken)))
    return c.json(bad('Forbidden'), 403);
  await next();
});
admin.get('/pricing', async (c) => {
  const all = rows<any>(await sql`select id, label, note, "createdAt" from pricing_catalogs order by id desc`);
  const latest = await plans.latestCatalog();
  const counts = rows<any>(await sql`select "catalogId", "planKey", status, count(*) as n from company_plans group by 1, 2, 3`);
  return c.json({ latest, versions: all, companies: counts.map((x) => ({ ...x, n: Number(x.n) })) });
});
/** New pricing: post a whole catalog. Existing customers stay on theirs until moved. */
admin.post('/pricing', async (c) => {
  const b = await c.req.json<{ catalog: unknown; note?: string; syncStripe?: boolean }>();
  const newId = await plans.addCatalog(b.catalog, b.note);
  const synced = b.syncStripe && has.stripe() ? await stripe.syncCatalog(newId) : null;
  return c.json({ id: newId, synced }, 201);
});
admin.post('/pricing/:id/sync-stripe', async (c) => c.json(await stripe.syncCatalog(Number(c.req.param('id')))));
admin.get('/companies', async (c) => c.json(await plans.marginReport()));
/** Set a company's plan: move to the latest catalog, comp it, give a deal or Enterprise limits (overrides). */
admin.patch('/companies/:id/plan', async (c) => {
  const b = await c.req.json<any>();
  const view = await plans.setCompanyPlan(c.req.param('id')!, b);
  await stripe.syncQuantities(c.req.param('id')!).catch(() => {});
  return c.json(view);
});
qboSync.registerAdmin(admin);
registerBooksAdmin(admin);
registerFeedbackAdmin(admin);
api.route('/admin', admin);

// ---------------------------------------------------------------- signed in

const app = new Hono<Env>();
app.use('*', requireAuth);
// An ended trial or canceled plan makes the office read-only (with BILLING_ENFORCE on). Drivers are never
// blocked, and the office can still pick a plan, download packets and export its data.
const READ_ONLY_OK = /^\/(v1\/)?(plan|me|exports|loads\/[^/]+\/packet|packets\/export|feedback)(\/|$)/;
app.use('*', async (c, next) => {
  const s = c.get('session');
  if (s.role === 'office' && c.req.method !== 'GET' && !READ_ONLY_OK.test(new URL(c.req.url).pathname.replace(/^\/v1/, '')) && !(await plans.canWrite(s.companyId)))
    return c.json({ error: 'Your HaulBook trial or plan has ended. Choose a plan in Settings → Plan to keep working. Your data is safe.', upgrade: true }, 402);
  await next();
});
// Track plan: tracking-only office (402 upgrade elsewhere) and trucks as billed quantity.
truckMap.registerTrackGuards(app);
// In-app feedback: every role and plan (allowed by READ_ONLY_OK and the Track allowlist).
registerFeedback(app);

// ---- your HaulBook plan
app.get('/plan', officeOnly, async (c) => {
  const cid = c.get('session').companyId;
  const view = await plans.planFor(cid);
  const { catalog } = await plans.latestCatalog();
  return c.json({
    plan: view,
    billing: { enabled: has.stripe(), enforce: env.billingEnforce },
    choices: catalog.plans.filter((p) => p.public).map((p) => ({ ...p, annualCents: p.annualCents ?? p.monthlyCents * catalog.annualMonthsCharged, ...(p.trucks?.extraCents ? { annualTruckCents: p.trucks.extraCents * catalog.annualMonthsCharged } : {}) })),
    features: catalog.features,
    trialDays: catalog.trial.days,
  });
});
const officeContact = async (cid: string, uid: string) => {
  const co = await company(cid);
  const [u] = await sql`select email from users where id = ${uid}`;
  return { name: co.name, email: u?.email ?? undefined };
};
app.post('/plan/checkout', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ planKey: string; interval?: 'month' | 'year' }>();
  return c.json(await stripe.checkout(s.companyId, await officeContact(s.companyId, s.userId), b.planKey, b.interval === 'year' ? 'year' : 'month'));
});
app.post('/plan/change', officeOnly, async (c) => {
  const b = await c.req.json<{ planKey: string; interval?: 'month' | 'year' }>();
  return c.json(await stripe.changePlan(c.get('session').companyId, b.planKey, b.interval === 'year' ? 'year' : 'month'));
});
app.post('/plan/portal', officeOnly, async (c) => {
  const s = c.get('session');
  return c.json(await stripe.portal(s.companyId, await officeContact(s.companyId, s.userId)));
});
/** Seats and drivers changed: bring the Stripe quantities along (never blocks the change itself). */
const resyncSeats = (cid: string) => void stripe.syncQuantities(cid).catch((e) => console.error('Stripe quantity sync failed', e));

app.get('/me', async (c) => {
  const s = c.get('session');
  const [u] = await sql`select id, name, role, email, phone, truck from users where id = ${s.userId}`;
  return c.json(row(u));
});

/** Old app builds: one token per user. Kept for them; it now writes to push_devices like /me/push-devices. */
app.post('/me/push-token', async (c) => {
  const { token } = await c.req.json<{ token: string }>();
  if (token) await registerDevice(c.get('session'), { token });
  return c.json({ ok: true });
});
pushRoutes(app);
accountRoutes(app);

app.get('/snapshot', async (c) => {
  const s = c.get('session');
  return c.json(await snapshot(s.companyId, s.role, s.userId));
});

// ---- loads

const LOAD_FIELDS = ['source', 'sourceRef', 'loadNumber', 'pickupNumber', 'brokerId', 'driverId', 'coDriverId', 'pickupCity', 'pickupAt', 'deliveryCity', 'deliveryAt', 'rate', 'driverPay', 'coDriverPay', 'miles', 'commodity', 'weightLbs', 'notes', 'status', 'pickedUpAt', 'deliveredAt'] as const;

/** Fuel surcharge (part of the rate), delivery number and reefer setting. Returns an error message, or the columns to set. */
function loadExtras(b: any, rate: number): string | Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if ('fuelSurcharge' in b) {
    const v = b.fuelSurcharge === null || b.fuelSurcharge === '' ? null : Number(b.fuelSurcharge);
    if (v !== null && !(v >= 0 && v < rate)) return 'Fuel surcharge must be less than the rate (it is part of the rate).';
    out.fuelSurcharge = v || null;
  }
  for (const k of ['deliveryNumber', 'temperature'] as const) {
    if (!(k in b)) continue;
    if (b[k] !== null && typeof b[k] !== 'string') return `${k === 'deliveryNumber' ? 'Delivery number' : 'Temperature'} must be text.`;
    out[k] = (b[k] ?? '').trim().slice(0, 40) || null;
  }
  return out;
}
const UNDO_MS = 30 * 60 * 1000;
const STATUSES = new Set(['booked', 'in_transit', 'delivered', 'invoiced', 'paid']);
// Where a load was booked (LOAD_SOURCES, in boards.ts): a load board, the broker directly, or other.

/** Office edits the driver should hear about (other fields change silently). */
const DRIVER_FACING = ['pickupAt', 'pickupNumber', 'stops', 'deliveryAt'] as const;
const sameValue = (k: string, a: unknown, b: unknown) =>
  k.endsWith('At') ? (a ? Date.parse(String(a)) : null) === (b ? Date.parse(String(b)) : null) : JSON.stringify(a ?? (k === 'stops' ? [] : '')) === JSON.stringify(b ?? (k === 'stops' ? [] : ''));

app.post('/loads', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<any>();
  if (!b.loadNumber || !b.pickupCity || !b.deliveryCity || !(Number(b.rate) > 0) || !b.pickupAt || !b.deliveryAt)
    return c.json(bad('Load number, both cities, both dates and the rate are required.'), 422);
  if (!isDate(b.pickupAt) || !isDate(b.deliveryAt)) return c.json(bad('Pickup and delivery need real dates and times.'), 422);
  if (Date.parse(b.deliveryAt) < Date.parse(b.pickupAt)) return c.json(bad('Delivery is before pickup. Check the dates.'), 422);
  const stops = cleanStops(b.stops) ?? [];
  if (b.source !== undefined && b.source !== null && b.source !== '' && !LOAD_SOURCES.has(b.source)) return c.json(bad(SOURCE_ERROR), 422);
  // Booked from a saved posting: it must be this company's; it is linked once the load is written.
  let postingId: string | null = null;
  try { postingId = await checkPosting(s.companyId, b.postingId); } catch (e) { if (e instanceof BoardError) return c.json(bad(e.message), 422); throw e; }
  if (!b.allowDuplicate) {
    const [dup] = await sql`select "pickupAt" from loads where "companyId" = ${s.companyId} and lower("loadNumber") = lower(${String(b.loadNumber).trim()}) limit 1`;
    if (dup) return c.json({ error: `Load #${b.loadNumber} is already booked. Book it again only if the broker reused the number.`, duplicate: true }, 409);
  }
  if (b.coDriverId && !(await sameCompanyUser(s.companyId, b.coDriverId))) return c.json(bad('Co-driver not found'), 422);
  if (b.brokerId) {
    const [br] = await sql`select 1 from brokers where id = ${b.brokerId} and "companyId" = ${s.companyId}`;
    if (!br) return c.json(bad('Broker not found'), 422);
  }
  // The driver can be a driver login or an office user who also drives (owner-operator).
  if (b.driverId && !(await sameCompanyUser(s.companyId, b.driverId))) return c.json(bad('Driver not found'), 422);
  // Truck match: what the load needs (equipment, hazmat, max height), optional.
  const needs = loadNeeds(b);
  if (needs.error) return c.json(bad(needs.error), 422);
  const extras = loadExtras(b, Number(b.rate));
  if (typeof extras === 'string') return c.json(bad(extras), 422);
  await settle.prefillPay(s.companyId, b);
  const loadId = id('l');
  const source = b.source || null;
  // One transaction: booking a rate con that came by email closes its draft, and its pages become the load's rate con.
  const booked = await sql.begin(async (tx) => {
    const draftPages = b.draftId ? await emailIn.bookDraft(tx, s.companyId, String(b.draftId), loadId) : [];
    if (!draftPages) return false;
    await tx`insert into loads (id, "companyId", source, "sourceRef", "loadNumber", "pickupNumber", "brokerId", "driverId", "coDriverId", "pickupCity", "pickupAt", "deliveryCity", "deliveryAt", rate, "driverPay", "coDriverPay", miles, commodity, "weightLbs", notes, stops)
      values (${loadId}, ${s.companyId}, ${source}, ${String(b.sourceRef ?? '').trim().slice(0, 60) || null}, ${String(b.loadNumber).trim()}, ${b.pickupNumber ?? ''}, ${b.brokerId ?? null}, ${b.driverId ?? null}, ${b.coDriverId ?? null}, ${b.pickupCity}, ${b.pickupAt}, ${b.deliveryCity}, ${b.deliveryAt}, ${Number(b.rate)}, ${b.driverPay ?? null}, ${b.coDriverPay ?? null}, ${b.miles ?? null}, ${b.commodity ?? null}, ${b.weightLbs ?? null}, ${b.notes ?? null}, ${json(stops)}::jsonb)`;
    // Pages already uploaded for AI reading can be attached as the rate confirmation.
    const keys: string[] = [...new Set<string>([...(b.rateConKeys ?? []), ...draftPages.map((p) => p.key)])].filter((k: string) => typeof k === 'string' && (k.startsWith(`${s.companyId}/`) || k.startsWith('sample:')));
    if (keys.length) {
      const pg = keys.map((key) => (key.startsWith('sample:') ? { key: '', sample: key.slice(7) } : { key }));
      await tx`insert into documents (id, "companyId", "loadId", type, pages, "uploadedBy", "reviewStatus") values (${id('doc')}, ${s.companyId}, ${loadId}, 'rate_con', ${json(pg)}::jsonb, 'office', 'accepted')`;
    }
    // Booked from a saved posting (plan 14): it leaves the list and remembers its load.
    if (postingId) await linkPosting(s.companyId, postingId, loadId, tx);
    return true;
  });
  if (!booked) return c.json(bad('This emailed rate con was already booked or dismissed.'), 409);
  // Plan 11: truck, miles source, then routed miles (with a time budget; never blocks the save).
  await sql`update loads set ${setFields({ ...milesOnCreate(b), truckId: await truckForLoad(s.companyId, b, b.driverId), ...needs.needs, ...extras })} where id = ${loadId}`;
  await afterLoadSaved(s.companyId, loadId);
  // Route miles can arrive just now: a per-mile pay rule can then be worked out.
  await settle.fillMissingPay(s.companyId, { loadId });
  // Plan 07: pickup, stop and delivery addresses become facilities (geocoded when GPS arrival times are on).
  await linkLoadFacilities(s.companyId, loadId, b, { geocode: (await gps.gpsState(s.companyId)).on });
  const load = await loadFor(s.companyId, loadId);
  notify(s.companyId, { kind: 'load_assigned', loadId, driverIds: [load.driverId, load.coDriverId], actorUserId: s.userId });
  // The same news by email, with the pickup details, for drivers who gave an address.
  void driverEmail.emailNewLoad(s.companyId, loadId, [load.driverId, load.coDriverId], s.userId);
  return c.json(load, 201);
});

app.patch('/loads/:id', async (c) => {
  const s = c.get('session');
  const load = await loadFor(s.companyId, c.req.param('id')!);
  const b = await c.req.json<any>();
  let patch: Record<string, unknown> = {};
  if (s.role === 'driver') {
    if (!onLoad(load, s.userId)) return c.json(bad('Not your load'), 403);
    const recent = (iso?: string) => !!iso && Date.now() - Date.parse(iso) < UNDO_MS;
    // Drivers move their load forward (picked up, then delivered) and can undo a tap within 30 minutes.
    if (b.status === 'in_transit' && load.status === 'booked') patch = { status: 'in_transit', pickedUpAt: new Date().toISOString() };
    else if (b.status === 'delivered' && load.status === 'in_transit') patch = { status: 'delivered', deliveredAt: new Date().toISOString() };
    else if (b.status === 'in_transit' && load.status === 'delivered' && recent(load.deliveredAt)) patch = { status: 'in_transit', deliveredAt: null };
    else if (b.status === 'booked' && load.status === 'in_transit' && recent(load.pickedUpAt)) patch = { status: 'booked', pickedUpAt: null };
    else if (b.status === load.status) patch = {};
    else return c.json(bad(load.status === 'delivered' ? 'Delivered more than 30 minutes ago. Ask the office to change it.' : 'That status change is not allowed.'), 422);
  } else {
    for (const k of LOAD_FIELDS) if (k in b) patch[k] = b[k] === '' && (k === 'driverId' || k === 'brokerId' || k === 'coDriverId') ? null : b[k];
    if ('stops' in b) patch.stops = json(cleanStops(b.stops) ?? []);
    const needs = loadNeeds(b);
    if (needs.error) return c.json(bad(needs.error), 422);
    Object.assign(patch, needs.needs);
    const extras = loadExtras(b, Number(b.rate ?? load.rate));
    if (typeof extras === 'string') return c.json(bad(extras), 422);
    // A lower rate can't leave a fuel surcharge bigger than the rate it is part of.
    const fscNow = 'fuelSurcharge' in extras ? extras.fuelSurcharge : load.fuelSurcharge;
    if (fscNow && Number(b.rate ?? load.rate) <= Number(fscNow)) return c.json(bad('Fuel surcharge must be less than the rate (it is part of the rate).'), 422);
    Object.assign(patch, extras);
    if (patch.status && !STATUSES.has(patch.status as string)) return c.json(bad('Unknown status'), 422);
    if (patch.source && !LOAD_SOURCES.has(patch.source as string)) return c.json(bad(SOURCE_ERROR), 422);
    if (patch.driverId && !(await sameCompanyUser(s.companyId, patch.driverId))) return c.json(bad('Driver not found'), 422);
    if (patch.coDriverId && !(await sameCompanyUser(s.companyId, patch.coDriverId))) return c.json(bad('Co-driver not found'), 422);
    if (patch.brokerId) {
      const [br] = await sql`select 1 from brokers where id = ${patch.brokerId} and "companyId" = ${s.companyId}`;
      if (!br) return c.json(bad('Broker not found'), 422);
    }
    if ('rate' in patch && !(Number(patch.rate) > 0)) return c.json(bad('Rate must be more than 0.'), 422);
    for (const k of ['pickupAt', 'deliveryAt', 'pickedUpAt', 'deliveredAt'] as const)
      if (k in patch && patch[k] !== null && !isDate(patch[k])) return c.json(bad(`${k} is not a date.`), 422);
    for (const k of ['driverPay', 'coDriverPay'] as const) if (patch[k] === '') patch[k] = null;
    // Dispatch (callers that send confirmOverlap): no driver change on a delivered load; overlaps get a 409 with details.
    const guard = await assignGuard(s.companyId, load, patch, b);
    if (guard) return c.json(guard.body, guard.status);
    await settle.prefillPay(s.companyId, patch, load);
    const pu = (patch.pickupAt as string) ?? load.pickupAt, de = (patch.deliveryAt as string) ?? load.deliveryAt;
    if (Date.parse(de) < Date.parse(pu)) return c.json(bad('Delivery is before pickup. Check the dates.'), 422);
    // Plan 11: miles source and the truck (a new driver brings their truck unless one is picked).
    delete patch.miles;
    Object.assign(patch, await milesOnPatch(load, b));
    if ('truckId' in b || ('driverId' in patch && patch.driverId !== load.driverId)) patch.truckId = await truckForLoad(s.companyId, 'truckId' in b ? b : {}, patch.driverId as string);
  }
  if (patch.stops) { await sql`update loads set stops = ${patch.stops as string}::jsonb where id = ${load.id}`; delete patch.stops; }
  if (Object.keys(patch).length) await sql`update loads set ${setFields(patch)} where id = ${load.id}`;
  if (s.role === 'office' && ROUTE_KEYS.some((k) => k in b)) await afterLoadSaved(s.companyId, load.id);
  // Miles or a rate typed later, or pay cleared: a load with a driver and no pay takes the driver's pay rule.
  if (s.role === 'office') await settle.fillMissingPay(s.companyId, { loadId: load.id });
  if (s.role === 'office' && ('pickupAddress' in b || 'deliveryAddress' in b || 'stops' in b))
    await linkLoadFacilities(s.companyId, load.id, b, { geocode: (await gps.gpsState(s.companyId)).on });
  const after = await loadFor(s.companyId, load.id);
  // Plan 08: tracking links follow delivery (expiry); pickup may send a broker its link.
  await tracking.afterLoadChange(s.companyId, load, after, s.userId);
  if (s.role === 'office') {
    // Newly assigned drivers hear "new load"; drivers already on it hear what changed.
    const added = [after.driverId, after.coDriverId].filter((d) => d && d !== load.driverId && d !== load.coDriverId);
    if (added.length) notify(s.companyId, { kind: 'load_assigned', loadId: load.id, driverIds: added, actorUserId: s.userId });
    if (added.length) void driverEmail.emailNewLoad(s.companyId, load.id, added, s.userId);
    const changed = DRIVER_FACING.filter((k) => k in b && !sameValue(k, load[k], after[k]));
    const stayed = [after.driverId, after.coDriverId].filter((d) => d && !added.includes(d));
    if (changed.length && stayed.length) notify(s.companyId, { kind: 'load_changed', loadId: load.id, driverIds: stayed, changed, actorUserId: s.userId });
  } else if (patch.status === 'delivered') notify(s.companyId, { kind: 'load_delivered', loadId: load.id, actorUserId: s.userId });
  return c.json(after);
});

app.delete('/loads/:id', officeOnly, async (c) => {
  const s = c.get('session');
  const load = await loadFor(s.companyId, c.req.param('id')!);
  if (load.status === 'invoiced' || load.status === 'paid') return c.json(bad('Invoiced loads cannot be deleted.'), 409);
  await sql`delete from invoices where "loadId" = ${load.id} and status = 'draft'`;
  await sql`delete from loads where id = ${load.id}`;
  return c.json({ ok: true });
});

// ---- documents

/** Store a scan: pages + the text the phone read. Shared by "scan for this load" and "scan anything". */
async function saveDocument(s: { companyId: string; userId: string; role: 'office' | 'driver' }, opts: { loadId: string | null; type: string; files: unknown[]; samples?: unknown[]; ocrText?: string; matchedBy?: string | null; esign?: unknown }) {
  if (!DOC_TYPES.has(opts.type)) throw new HttpError(422, 'Unknown document type');
  // E-signed POD (plan 06): signed on the driver's phone. Without an esign part this is the paper scan, unchanged.
  const co = opts.esign ? await company(s.companyId) : null;
  const signed = opts.esign
    ? await esign.accept(s, { load: opts.loadId ? await loadFor(s.companyId, opts.loadId) : null, type: opts.type, raw: opts.esign, files: opts.files, settings: co.settings, companyName: co.name }, storeUploads)
    : null;
  const pages: { key: string; contentType: string; sample?: string }[] = signed ? signed.pages : await storeUploads(s.companyId, opts.loadId ? `loads/${opts.loadId}` : 'inbox', opts.files, opts.samples);
  if (!pages.length) throw new HttpError(422, 'No pages uploaded');
  const ocrText = (opts.ocrText ?? '').slice(0, 20000);
  const fields: Record<string, unknown> = { ...extractFields(ocrText) };

  let loadId = opts.loadId;
  let matchedBy = opts.matchedBy ?? (loadId ? s.role : null);
  if (!loadId && ocrText) {
    const m = await matchLoad(s.companyId, ocrText, s.role === 'driver' ? s.userId : undefined);
    if (m) {
      loadId = m.id;
      matchedBy = 'ocr';
    }
  }
  if (loadId && ocrText) {
    const l = await loadFor(s.companyId, loadId);
    fields.mentionsLoad = mentionsLoad(ocrText, l);
  }

  // Missing pages (pagecheck.ts): the POD page the office is waiting for joins the POD it belongs to, in page order,
  // instead of replacing it. Then the page check (and the AI check) run again on the whole POD.
  if (loadId && !signed && opts.type === 'pod') {
    const target = await pagecheck.mergeTarget(loadId, 'pod', pages, ocrText);
    if (target) {
      const mergedId = await pagecheck.mergeInto(target, pages, ocrText);
      await closeRequests(loadId, 'pod');
      await recheckPages(mergedId);
      const [m] = await sql`select * from documents where id = ${mergedId}`;
      return docOut(row(m));
    }
  }
  // A new scan of the POD or rate con replaces the old one on that load, except: a refusal to sign never replaces a POD,
  // and nothing silently replaces an accepted e-signed POD (the new one lands as "new" and the office picks).
  const docId = id('doc');
  if (loadId && (opts.type === 'pod' || opts.type === 'rate_con') && !signed?.refused && !(opts.type === 'pod' && (await esign.keepsExistingPod(loadId)))) {
    await esign.beforeRemove({ loadId, type: opts.type, keepId: docId }, s.userId, 'Replaced by a newer POD');
    await sql`delete from documents where "loadId" = ${loadId} and type = ${opts.type}`;
  }
  await sql`insert into documents (id, "companyId", "loadId", type, pages, "uploadedBy", "uploadedById", "check", "ocrText", fields, "matchedBy")
    values (${docId}, ${s.companyId}, ${loadId}, ${opts.type}, ${json(pages)}::jsonb, ${s.role}, ${s.userId}, ${signed ? json(signed.check) : null}::jsonb, ${ocrText || null}, ${json(fields)}::jsonb, ${matchedBy})`;
  if (signed) await esign.record(s, docId, await loadFor(s.companyId, loadId!), signed, co);
  // "Page 1 of 2" with one page in: say which page is missing (from the text; the AI check adds its own reading).
  if (opts.type === 'pod' && !signed) await pagecheck.runCheck(docId);
  // A refusal keeps the paperwork request open: the office still needs a signed POD.
  if (loadId && !signed?.refused) await closeRequests(loadId, opts.type);
  if (!loadId) notify(s.companyId, { kind: 'scan_unmatched', documentId: docId, actorUserId: s.userId });
  else if (opts.type === 'pod' && ['delivered', 'invoiced', 'paid'].includes((await loadFor(s.companyId, loadId)).status))
    notify(s.companyId, { kind: 'pod_arrived', loadId, documentId: docId, actorUserId: s.userId });
  // AI checks run after the upload is saved, so the driver isn't kept waiting. The office sees the result on its next refresh.
  // An e-signed POD skips the AI "is it signed" check.
  if (!signed && has.ai() && pages.every((p) => !p.sample)) {
    const work = documentChecks(docId, opts.type, pages, ocrText).catch((e) => console.error('document checks failed', e));
    pendingChecks.add(work);
    work.finally(() => pendingChecks.delete(work));
  }
  const [d] = await sql`select * from documents where id = ${docId}`;
  return docOut(row(d));
}

// Driver paperwork by email files through the same saving and checks as an app scan.
driverEmail.useDocumentSaver({ save: saveDocument, closeRequests, keepsExistingPod: esign.keepsExistingPod, beforeRemove: esign.beforeRemove });

/** In-flight background checks (tests can wait on them). */
export const pendingChecks = new Set<Promise<unknown>>();

/** Pages were merged into a document: run the page check now and the AI check in the background. */
async function recheckPages(docId: string) {
  await pagecheck.runCheck(docId);
  const [d] = await sql`select type, pages, "ocrText" from documents where id = ${docId}`;
  const pages = (typeof d.pages === 'string' ? JSON.parse(d.pages) : d.pages) as { key: string; contentType: string; sample?: string }[];
  if (!has.ai() || pages.some((p) => p.sample)) return;
  const work = documentChecks(docId, d.type, pages, d.ocrText ?? '').catch((e) => console.error('document checks failed', e));
  pendingChecks.add(work);
  work.finally(() => pendingChecks.delete(work));
}

/** Sort an "other" scan by type (Jev, from the phone's text), then check a POD (Jev on the image, vision model if unsure). */
async function documentChecks(docId: string, type: string, pages: { key: string; contentType: string }[], ocrText: string) {
  let docType = type;
  const [owner] = await sql`select "companyId" from documents where id = ${docId}`;
  if (!owner) return;
  // Each check is one of the company's document reads for today (usage.ts). With none left the scan stays as filed:
  // the office reads it by eye, as it would with AI off.
  const allowed = () => usage.trySpend(owner.companyId, 'ai');
  if (type === 'other') {
    if (!(await allowed())) return;
    const c = await classifyDocument(ocrText);
    if (c && c.type !== 'other') {
      docType = c.type;
      await sql`update documents set type = ${docType}, fields = coalesce(case when jsonb_typeof(fields) = 'string' then (fields #>> '{}')::jsonb else fields end, '{}'::jsonb) || ${json({ typeFrom: 'jev', typeConfidence: c.confidence })}::jsonb where id = ${docId}`;
    }
  }
  // Lumper receipts and scale tickets: read the amount / weights (tickets.ts).
  if (docType === 'lumper' || docType === 'scale') {
    const [d] = await sql`select "companyId" from documents where id = ${docId}`;
    if (d) await tickets.readDocument(d.companyId, docId, docType, pages, ocrText);
    return;
  }
  if (docType !== 'pod') return;
  if (!(await allowed())) return;
  const files = await Promise.all(pages.map(async (p) => ({ data: (await getFile(p.key))!.data, contentType: p.contentType })));
  const r = await checkPod(files, ocrText);
  // Jev costs about $0.0002 a page; a vision-model fallback about $0.0004 (rate con benchmark).
  await plans.recordCost((await sql`select "companyId" from documents where id = ${docId}`)[0]?.companyId, 'ai_pod_check', files.length * (r.by === 'jev' ? 0.0002 : 0.0004));
  const check = { legible: r.legible && r.isDeliveryDocument, signed: r.signed, note: r.note, by: r.by };
  await sql`update documents set "check" = ${json(check)}::jsonb where id = ${docId}`;
  // The AI's page markers and signature blocks: "POD page 2 of 2 is missing".
  await pagecheck.runCheck(docId, r.pages ?? null);
}

app.post('/loads/:id/documents', async (c) => {
  const s = c.get('session');
  const load = await loadFor(s.companyId, c.req.param('id')!);
  if (s.role === 'driver' && !onLoad(load, s.userId)) return c.json(bad('Not your load'), 403);
  const body = await c.req.parseBody({ all: true });
  return once(c, s.companyId, async () => ({ status: 201, body: await saveDocument(s, { loadId: load.id, type: String(body.type ?? 'other'), files: asFiles(body.files), samples: asFiles(body.samples), ocrText: typeof body.ocrText === 'string' ? body.ocrText : '', esign: typeof body.esign === 'string' ? body.esign : undefined }) }));
});

/** Scan anything: the server matches it to a load from the text, or it waits in the office inbox. */
app.post('/documents', async (c) => {
  const s = c.get('session');
  const body = await c.req.parseBody({ all: true });
  return once(c, s.companyId, async () => ({ status: 201, body: await saveDocument(s, { loadId: null, type: String(body.type ?? 'other'), files: asFiles(body.files), samples: asFiles(body.samples), ocrText: typeof body.ocrText === 'string' ? body.ocrText : '', esign: typeof body.esign === 'string' ? body.esign : undefined }) }));
});

/** Office review: accept, ask for a rescan, reject, move to another load or change the type. */
app.patch('/documents/:id', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ reviewStatus?: string; reviewNote?: string; loadId?: string | null; type?: string }>();
  const [doc] = await sql`select * from documents where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
  if (!doc) return c.json(bad('Not found'), 404);
  const patch: Record<string, unknown> = {};
  if (b.reviewStatus !== undefined) {
    if (!['new', 'accepted', 'rescan', 'rejected'].includes(b.reviewStatus)) return c.json(bad('Unknown review status'), 422);
    patch.reviewStatus = b.reviewStatus;
    patch.reviewedAt = new Date().toISOString();
  }
  if (b.reviewNote !== undefined) patch.reviewNote = b.reviewNote;
  if (b.type !== undefined) {
    if (!DOC_TYPES.has(b.type)) return c.json(bad('Unknown document type'), 422);
    patch.type = b.type;
  }
  if (b.loadId !== undefined) {
    if (b.loadId) {
      const l = await loadFor(s.companyId, b.loadId);
      patch.loadId = l.id;
      patch.matchedBy = 'office';
      const f = typeof doc.fields === 'string' ? JSON.parse(doc.fields) : doc.fields ?? {};
      if (doc.ocrText) patch.fields = json({ ...f, mentionsLoad: mentionsLoad(doc.ocrText, l) });
    } else patch.loadId = null;
  }
  const type = (patch.type as string) ?? doc.type;
  const loadId = (patch.loadId as string | null | undefined) ?? doc.loadId;
  // Filing the missing POD page from the inbox: it joins the load's POD instead of replacing it.
  if (loadId && type === 'pod' && (patch.loadId || patch.type) && !doc.esign) {
    const pg = (typeof doc.pages === 'string' ? JSON.parse(doc.pages) : doc.pages) ?? [];
    const target = await pagecheck.mergeTarget(loadId, 'pod', pg, doc.ocrText ?? '', doc.id);
    if (target) {
      const mergedId = await pagecheck.mergeInto(target, pg, doc.ocrText ?? '');
      await sql`delete from documents where id = ${doc.id}`;
      await closeRequests(loadId, 'pod');
      await recheckPages(mergedId);
      const [m] = await sql`select * from documents where id = ${mergedId}`;
      return c.json(docOut(row(m)));
    }
  }
  // Only one POD / rate con per load: accepting or attaching a new one replaces the old.
  if (loadId && (type === 'pod' || type === 'rate_con') && (patch.loadId || patch.type || patch.reviewStatus === 'accepted')) {
    await esign.beforeRemove({ loadId, type, keepId: doc.id }, s.userId, 'The office accepted another POD');
    await sql`delete from documents where "loadId" = ${loadId} and type = ${type} and id <> ${doc.id}`;
  }
  await esign.onReview(row(doc), b.reviewStatus, b.reviewNote, s.userId);
  if (patch.fields) {
    const f = patch.fields;
    delete patch.fields;
    await sql`update documents set fields = ${f}::jsonb where id = ${doc.id}`;
  }
  if (Object.keys(patch).length) await sql`update documents set ${setFields(patch)} where id = ${doc.id}`;

  // Tell the driver when the office needs a new scan. The office's note shows in the app, not on the lock screen.
  if (patch.reviewStatus === 'rescan' && doc.reviewStatus !== 'rescan' && doc.uploadedById)
    notify(s.companyId, { kind: 'rescan_requested', loadId, driverId: doc.uploadedById, docType: type, actorUserId: s.userId });
  // Drivers without a working push (or every driver, if the company says so) also get it by email.
  if (patch.reviewStatus === 'rescan' && doc.reviewStatus !== 'rescan' && doc.uploadedById) await driverEmail.emailRequest(s.companyId, { kind: 'rescan', documentId: doc.id });
  const [d] = await sql`select * from documents where id = ${doc.id}`;
  return c.json(docOut(row(d)));
});

app.delete('/documents/:id', officeOnly, async (c) => {
  const [mine] = await sql`select id from documents where id = ${c.req.param('id')} and "companyId" = ${c.get('session').companyId}`;
  if (mine) await esign.beforeRemove({ docId: mine.id }, c.get('session').userId, 'Deleted by the office');
  await sql`delete from documents where id = ${c.req.param('id')} and "companyId" = ${c.get('session').companyId}`;
  return c.json({ ok: true });
});

// ---- AI: rate confirmation

app.post('/ai/rate-con', officeOnly, async (c) => {
  const s = c.get('session');
  const body = await c.req.parseBody({ all: true });
  const pages = await storeUploads(s.companyId, 'ratecons', asFiles(body.files), asFiles(body.samples));
  if (!pages.length) return c.json(bad('Upload the rate confirmation first.'), 422);
  await plans.requireFeature(s.companyId, 'ai_reading');
  const co = await company(s.companyId);
  // Sample pages (the demo's "Try with a sample rate con") get a sample reading.
  let r: Awaited<ReturnType<typeof readRateCon>>;
  const sample = () => ({ ...demoRateCon(), stops: [] as { city: string; type: 'pickup' | 'delivery' }[], source: 'sample', cost: 0 });
  if (pages.every((p) => p.sample)) r = sample();
  else {
    const files = await Promise.all(pages.filter((p) => !p.sample).map(async (p) => ({ data: (await getFile(p.key))!.data, contentType: p.contentType })));
    try {
      // PDF text + rules first, then a cheap vision model, then a strong one (see ai.ts).
      // One of today's document reads (usage.ts), given back when the PDF's own text was enough.
      await usage.spend(s.companyId, 'ai');
      r = await readRateCon(files, { carrierMc: co.mcNumber, carrierName: co.name }).catch(async (e) => { await usage.refund(s.companyId, 'ai'); throw e; });
      if (!(r.cost > 0)) await usage.refund(s.companyId, 'ai');
      await plans.recordCost(s.companyId, 'ai_rate_con', r.cost);
    } catch (e) {
      // The demo company still gets a reading when the server has no AI key, so the flow can be tried.
      if (e instanceof AiUnavailable && s.companyId === DEMO_CO) r = sample();
      else throw e;
    }
  }
  // Match the broker by name or MC number, so the office doesn't create duplicates.
  const broker = await matchBroker(s.companyId, r);
  // FMCSA status for the MC on the rate con, and an email-domain hint (plan 15). Warnings only, never a block.
  const brokerCheck = await rateConBrokerCheck(s.companyId, r, broker?.id);
  return c.json({
    ...rateConForm(r, broker?.id, co.settings?.timeZone),
    brokerCheck,
    pages: pages.map((p) => (p.sample ? { uri: `sample:${p.sample}`, key: `sample:${p.sample}` } : { key: p.key, uri: fileUrl(p.key) })),
  });
});

// ---- AI: tickets and receipts (lumper, scale, fuel, toll / parking / repair)

/**
 * Read a receipt photo right after it's taken: { kind?, ocrText?, files|samples } -> { readingId, reading, pages }.
 * The driver confirms the amount, then sends the extra with readingId (the pages are already stored).
 * Without an AI key (or off the plan) reading.status is "not_read" and the driver types the amount as before.
 */
app.post('/ai/receipt', async (c) => {
  const s = c.get('session');
  const body = await c.req.parseBody({ all: true });
  const kind = tickets.TICKET_KINDS.includes(String(body.kind) as tickets.TicketKind) ? (String(body.kind) as tickets.TicketKind) : undefined;
  const pages = await storeUploads(s.companyId, 'receipts', asFiles(body.files), asFiles(body.samples));
  if (!pages.length) return c.json(bad('Take a photo of the receipt first.'), 422);
  const ocrText = typeof body.ocrText === 'string' ? body.ocrText.slice(0, 20000) : '';
  const reading = await tickets.readForCompany(s.companyId, pages, { kind, ocrText });
  const readingId = await tickets.saveReading(s.companyId, s.userId, reading.kind, pages, reading);
  return c.json({ readingId, reading, pages: pages.map((p) => (p.sample ? { uri: `sample:${p.sample}`, key: `sample:${p.sample}` } : { key: p.key, uri: fileUrl(p.key) })) });
});

// ---- extra charges

app.post('/loads/:id/accessorials', async (c) => {
  const s = c.get('session');
  const load = await loadFor(s.companyId, c.req.param('id')!);
  if (s.role === 'driver' && !onLoad(load, s.userId)) return c.json(bad('Not your load'), 403);
  const body = await c.req.parseBody({ all: true });
  let r: any;
  try { r = JSON.parse(String(body.data ?? '{}')); } catch { return c.json(bad('The request was cut off. Send it again.'), 422); }
  if (!r || !ACC_TYPES.has(r.type)) return c.json(bad('Unknown extra charge type'), 422);
  for (const k of ['arrivedAt', 'departedAt'] as const) if (r[k] && !isDate(r[k])) return c.json(bad('Check-in and check-out need real times.'), 422);
  if ((r.type === 'fuel' || r.type === 'lumper') && !(Number(r.amountPaid) > 0)) return c.json(bad('Enter the amount you paid.'), 422);
  // Plan 07: detention from a GPS visit keeps a snapshot of the visit as evidence.
  let evidence: unknown = null;
  if (r.visitId && r.type === 'detention') {
    const ev = await gps.detentionEvidence(s.companyId, load, String(r.visitId), { arrivedAt: r.arrivedAt, departedAt: r.departedAt });
    Object.assign(r, { arrivedAt: ev.arrivedAt, departedAt: ev.departedAt });
    // Its stop's city, so plan 13's ELD drafting sees this stop is already claimed.
    if (!r.stopCity) r.stopCity = ev.evidence.stop.city;
    evidence = ev.evidence;
  }
  // A receipt already read with POST /ai/receipt: its pages and reading come along.
  const pre = r.readingId ? await tickets.getReading(s.companyId, String(r.readingId)) : null;
  if (r.readingId && !pre) return c.json(bad('That receipt reading was not found. Take the photo again.'), 422);
  return once(c, s.companyId, async () => {
  const receipt = [...(pre?.pages ?? []), ...(await storeUploads(s.companyId, `loads/${load.id}/receipts`, asFiles(body.files), asFiles(body.samples)))];
  const co = await company(s.companyId);
  const rule: AccessorialRule = co.settings.rules?.[r.type as AccessorialType] ?? defaultSettings().rules[r.type as AccessorialType];
  // Detention follows the load's broker terms (free time, rate, increment, cap) when it has them.
  const priced = r.type === 'detention' ? priceDetention(r, await ruleForLoad(load, co.settings)) : priceFromRule(r, rule);
  // Integration (plans 07 + 13): the ELD may already have drafted detention for this stop. The GPS report then attaches
  // its visit evidence (and the reported times) to that pending extra instead of making a second one.
  if (evidence && r.stopCity) {
    const [eld] = await sql`select id from accessorials where "loadId" = ${load.id} and type = 'detention' and source = 'eld' and status = 'pending'
      and "visitId" is null and lower("stopCity") = lower(${String(r.stopCity)}) limit 1`;
    if (eld) {
      await sql`update accessorials set "visitId" = ${String(r.visitId)}, evidence = ${json(evidence)}::jsonb, "arrivedAt" = ${r.arrivedAt ?? null}, "departedAt" = ${r.departedAt ?? null},
          unit = ${priced.unit}, quantity = ${priced.quantity}, "customerRate" = ${priced.customerRate}, "driverRate" = ${priced.driverRate},
          "billCustomer" = ${priced.billCustomer}, "payDriver" = ${priced.payDriver},
          note = trim(both ' ' from coalesce(note, '') || ' Driver reported it with GPS times from the phone.'),
          receipt = coalesce(${receipt.length ? json(receipt) : null}::jsonb, receipt)
        where id = ${eld.id}`;
      const [a] = await sql`select * from accessorials where id = ${eld.id}`;
      notify(s.companyId, { kind: 'extra_reported', accessorialId: eld.id, actorUserId: s.userId });
      return { status: 200, body: accOut(row(a)) };
    }
  }
  const accId = id('a');
  await sql`insert into accessorials (id, "companyId", "loadId", type, "arrivedAt", "departedAt", days, "amountPaid", "minutesOff", "stopCity", note, receipt, unit, quantity, "customerRate", "driverRate", "billCustomer", "payDriver", "visitId", evidence)
    values (${accId}, ${s.companyId}, ${load.id}, ${r.type}, ${r.arrivedAt ?? null}, ${r.departedAt ?? null}, ${r.days ?? null}, ${r.amountPaid ?? null}, ${r.minutesOff ?? null}, ${r.stopCity ?? null}, ${r.note ?? null},
            ${receipt.length ? json(receipt) : null}::jsonb, ${priced.unit}, ${priced.quantity}, ${priced.customerRate}, ${priced.driverRate}, ${priced.billCustomer}, ${priced.payDriver},
            ${evidence ? String(r.visitId) : null}, ${evidence ? json(evidence) : null}::jsonb)`;
  if (pre) await sql`update accessorials set reading = ${json(pre.reading)}::jsonb where id = ${accId}`;
  tickets.afterExtraSaved(s.companyId, accId, r.type, receipt, !!pre && pre.reading.status === 'read');
  const [a] = await sql`select * from accessorials where id = ${accId}`;
  notify(s.companyId, { kind: 'extra_reported', accessorialId: accId, actorUserId: s.userId });
  return { status: 201, body: accOut(row(a)) };
  });
});

app.patch('/accessorials/:id', officeOnly, async (c) => {
  const s = c.get('session');
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const k of ['status', 'quantity', 'customerRate', 'driverRate', 'billCustomer', 'payDriver']) if (k in b) patch[k] = b[k];
  if (patch.status && !['pending', 'approved', 'rejected'].includes(patch.status as string)) return c.json(bad('Unknown status'), 422);
  for (const k of ['quantity', 'customerRate', 'driverRate']) if (k in patch && !(typeof patch[k] === 'number' && Number.isFinite(patch[k]) && (patch[k] as number) >= 0 && (patch[k] as number) < 1e7)) return c.json(bad('Quantity and rates must be numbers, zero or more.'), 422);
  for (const k of ['billCustomer', 'payDriver']) if (k in patch && typeof patch[k] !== 'boolean') return c.json(bad('Bill customer and pay driver must be on or off.'), 422);
  if (!Object.keys(patch).length) return c.json(bad('Nothing to change.'), 422);
  if (patch.status === 'approved') await plans.requireFeature(s.companyId, 'extra_charges');
  const [before] = await sql`select status from accessorials where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
  const [a] = await sql`update accessorials set ${setFields(patch)} where id = ${c.req.param('id')} and "companyId" = ${s.companyId} returning *`;
  if (!a) return c.json(bad('Not found'), 404);
  if ((a.status === 'approved' || a.status === 'rejected') && before?.status !== a.status)
    notify(s.companyId, { kind: 'extra_decided', accessorialId: a.id, status: a.status, actorUserId: s.userId });
  return c.json(accOut(row(a)));
});

// ---- invoices and packets

async function loadContext(companyId: string, loadId: string) {
  const load = await loadFor(companyId, loadId);
  const [docs, accs, brokerRows] = await Promise.all([
    sql`select * from documents where "loadId" = ${loadId}`,
    sql`select * from accessorials where "loadId" = ${loadId}`,
    load.brokerId ? sql`select * from brokers where id = ${load.brokerId}` : [],
  ]);
  return { load, docs: rows<any>(docs), accs: rows<any>(accs), broker: brokerRows[0] ? row<any>(brokerRows[0]) : undefined };
}

/** The POD's AI check runs after upload. Hold the packet for up to 2 minutes while it runs; after that, don't block on it. */
function podChecking(docs: any[]) {
  const pod = docs.find((d) => d.type === 'pod');
  if (!pod || pod.check || !has.ai() || (pod.pages ?? []).some((p: any) => p.sample)) return [];
  return Date.now() - Date.parse(pod.uploadedAt) < 120_000 ? ['POD check still running, try again in a minute'] : [];
}

async function nextNumber(companyId: string) {
  const [r] = await sql`update companies set "nextInvoice" = "nextInvoice" + 1 where id = ${companyId} returning "nextInvoice" - 1 as n`;
  return `INV-${r.n}`;
}

async function draftInvoice(companyId: string, loadId: string) {
  const { load, accs } = await loadContext(companyId, loadId);
  const lines = buildInvoiceLines(load, accs);
  const total = sumLines(lines);
  const [existing] = await sql`select * from invoices where "loadId" = ${loadId} and status = 'draft'`;
  if (existing) {
    await sql`update invoices set lines = ${json(lines)}::jsonb, total = ${total} where id = ${existing.id}`;
    return row<any>({ ...existing, lines: json(lines), total });
  }
  const invId = id('i');
  const number = await nextNumber(companyId);
  await sql`insert into invoices (id, "companyId", number, "loadId", lines, total) values (${invId}, ${companyId}, ${number}, ${loadId}, ${json(lines)}::jsonb, ${total})`;
  await sql`update loads set "invoiceId" = ${invId} where id = ${loadId}`;
  const [r] = await sql`select * from invoices where id = ${invId}`;
  return row<any>(r);
}

/** sent: the packet leaves HaulBook (send, export, resend), so e-signed PODs log "sent in packet". */
async function packetFor(companyId: string, loadId: string, inv: any, sent?: { userId: string }) {
  const co = await company(companyId);
  const { load, docs: all, broker, accs } = await loadContext(companyId, loadId);
  const docs = esign.packetDocs(all);
  const ordered = ['rate_con', 'pod', 'bol', 'lumper', 'scale'].flatMap((t) => docs.filter((d) => d.type === t));
  const direct = co.settings.billingMode === 'direct' || !!broker?.billDirect;
  const coInfo = { name: co.name, mcNumber: co.mcNumber, factorName: direct ? co.name : co.settings.factorName, address: co.settings.companyAddress || undefined, phone: co.settings.companyPhone || undefined, remitInstructions: co.settings.remitInstructions || undefined, direct };
  const invoice = { number: inv.number, lines: inv.lines, total: inv.total, date: inv.sentAt ?? new Date().toISOString() };
  // Company templates (HaulBook Docs): the version in use when the invoice went out, so sent packets never change.
  const custom = await packetPages(companyId, { company: coInfo, broker, load, invoice, docs: ordered }, invoiceTime(inv));
  const pdf = await buildPacket({
    company: coInfo,
    broker,
    load,
    invoice,
    docs: ordered,
    ...custom,
    // Plan 07: a "Detention record" page after the POD for approved detention with GPS evidence.
    detention: await Promise.all(accs.filter((a) => a.type === 'detention' && a.status === 'approved' && a.evidence).map(async (a) => ({
      arrivedAt: a.arrivedAt, departedAt: a.departedAt, quantity: a.unit === 'flat' ? undefined : a.quantity, amount: Math.round(a.quantity * a.customerRate * 100) / 100, evidence: a.evidence,
      // "Broker notified at ..." when the office sent the detention notice for this stop.
      notice: await detentionNotices.noticeForStop(load.id, a.evidence?.stop?.stopKey),
    }))),
    timeZone: co.settings?.timeZone || 'America/Chicago',
  });
  const key = `${companyId}/packets/${inv.number}-${load.loadNumber.replace(/[^\w-]/g, '')}.pdf`;
  await putFile(key, pdf, 'application/pdf');
  if (sent) await esign.noteSent(companyId, docs, inv.number, sent.userId);
  return { key, pdf, filename: `${inv.number}_${load.loadNumber.replace(/[^\w-]/g, '')}.pdf`, load, broker };
}

app.post('/loads/:id/invoice/draft', officeOnly, async (c) => c.json(await draftInvoice(c.get('session').companyId, c.req.param('id')!)));

/** Build the packet PDF (draft or sent) and return a link to it. */
app.post('/loads/:id/packet', officeOnly, async (c) => {
  const s = c.get('session');
  const loadId = c.req.param('id')!;
  const [sent] = await sql`select * from invoices where "loadId" = ${loadId} and status not in ('draft', 'void') order by "createdAt" desc limit 1`;
  const inv = sent ? row<any>(sent) : await draftInvoice(s.companyId, loadId);
  const { key } = await packetFor(s.companyId, loadId, inv);
  return c.json({ url: fileUrl(key, 1800), number: inv.number });
});

/** "Remit to" in the email to a broker billed directly: name, mailing address, MC and how to pay. */
function remitHtml(co: { name: string; mcNumber: string; settings: any }) {
  const lines = [co.name, ...String(co.settings?.companyAddress ?? '').split('\n'), co.settings?.companyPhone ?? '', /^\s*mc\b/i.test(co.mcNumber ?? '') ? co.mcNumber : co.mcNumber ? `MC ${co.mcNumber}` : '']
    .map((l: string) => l.trim()).filter(Boolean).map(escapeHtml).join('<br>');
  const how = String(co.settings?.remitInstructions ?? '').trim();
  return `<p>Remit to ${lines}</p>${how ? `<p><b>How to pay</b><br>${escapeHtml(how).replace(/\n/g, '<br>')}</p>` : ''}`;
}

/** The delivered day on a factor's schedule: the company's own date, not UTC (a US evening is already tomorrow in UTC). */
const scheduleDay = (at: unknown, tz: string) => (at ? new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(String(at))) : '');

/** For each load: billed directly (company billing mode, or the broker's "bill directly" setting) or through the factor. */
async function directLoads(companyId: string, co: { settings: any }, loadIds: string[]) {
  const rs = await sql`select l.id, coalesce(b."billDirect", false) as "billDirect" from loads l left join brokers b on b.id = l."brokerId" where l."companyId" = ${companyId} and l.id in ${sql(loadIds)}`;
  return new Map<string, boolean>(rs.map((r: any) => [r.id as string, co.settings.billingMode === 'direct' || !!r.billDirect]));
}

/** Invoices print "Remit to <factor>": without the factor's name the broker would be told to pay the wrong company. */
const NO_FACTOR = "Add your factoring company's name in Settings first. It's printed as Remit to on every invoice.";

app.post('/packets/send', officeOnly, async (c) => {
  const s = c.get('session');
  const { loadIds } = await c.req.json<{ loadIds: string[] }>();
  if (!loadIds?.length) return c.json(bad('Pick at least one load.'), 422);
  const co = await company(s.companyId);
  // Billed directly: the whole company, or this broker (a factoring carrier that bills one broker itself).
  const directOf = await directLoads(s.companyId, co, loadIds);
  if (new Set(directOf.values()).size > 1) return c.json(bad('Send the loads you bill directly and the factored loads separately.'), 422);
  const direct = [...directOf.values()][0] ?? co.settings.billingMode === 'direct';
  const method: 'email' | 'ftp' | 'broker_email' | 'export' = direct ? 'broker_email' : co.settings.factorMethod ?? 'export';
  if (!direct && !co.settings.factorName?.trim()) return c.json(bad(NO_FACTOR), 422);
  if (method === 'export') return c.json(bad(`${co.settings.factorName || 'Your factor'} is set up for upload: export the packets and upload them in their portal.`), 409);
  // Billing brokers directly is plain invoicing (every plan); sending to a factor is factor-ready packets.
  if (!direct) await plans.requireFeature(s.companyId, 'factor_packets');
  let ftp: FtpConfig | null = null;
  if (direct) {
    if (!has.email() && s.companyId !== DEMO_CO) return c.json(bad('Email sending isn\'t turned on yet. Export the packets instead, or contact HaulBook support.'), 501);
    const noEmail: string[] = [];
    for (const lid of loadIds) {
      const { load, broker } = await loadContext(s.companyId, lid);
      if (!broker?.email) noEmail.push(`#${load.loadNumber}`);
    }
    if (noEmail.length) return c.json(bad(`Add the broker's billing email for ${noEmail.join(', ')} first.`), 422);
  } else if (method === 'ftp') {
    // The password is sealed in the database (secrets.ts); this opens it, and seals a row saved before sealing.
    ftp = (await loadIntegration(s.companyId, 'factor_ftp')) as FtpConfig | null;
    if (!ftp) return c.json(bad('Add your factor FTP details in Settings first.'), 422);
    // Details saved before these checks existed: stop here, before anything is built or sent.
    const ftpProblem = ftpConfigProblem(ftp) ?? ftpHostProblem(ftp.host);
    if (ftpProblem) return c.json(bad(`Fix your factor FTP details in Settings first. ${ftpProblem}`), 422);
  } else if (!co.settings.factorEmail) return c.json(bad("Add your factor's email address in Settings first."), 422);
  else if (!has.email() && s.companyId !== DEMO_CO) return c.json(bad('Email sending isn\'t turned on yet. Export the packets instead, or contact HaulBook support.'), 501);

  // Check every load is ready before sending anything.
  const problems: string[] = [];
  for (const lid of loadIds) {
    const { load, docs, accs } = await loadContext(s.companyId, lid);
    const b = [...blockers(load, esign.packetDocs(docs), accs), ...podChecking(esign.packetDocs(docs))];
    if (b.length) problems.push(`#${load.loadNumber}: ${b.join(', ')}`);
  }
  if (problems.length) return c.json(bad(`Not ready: ${problems.join('; ')}`), 422);

  const attachments: Attachment[] = [];
  const sent: any[] = [];
  const csv = ['invoice_number,load_number,broker,broker_mc,amount,pickup_city,delivery_city,delivered'];
  const CO_TZ = co.settings?.timeZone || 'America/Chicago';
  for (const lid of loadIds) {
    const inv = await draftInvoice(s.companyId, lid);
    const p = await packetFor(s.companyId, lid, inv, s);
    attachments.push({ filename: p.filename, content: p.pdf });
    csv.push([inv.number, p.load.loadNumber, p.broker?.name ?? '', p.broker?.mc ?? '', inv.total.toFixed(2), p.load.pickupCity, p.load.deliveryCity, scheduleDay(p.load.deliveredAt, CO_TZ)]
      .map((v) => `"${plainCell(v).replace(/"/g, '""')}"`).join(','));
    sent.push({ inv, load: p.load, broker: p.broker, key: p.key });
  }
  const schedule = { filename: `schedule_${new Date().toISOString().slice(0, 10)}_${Date.now().toString(36)}.csv`, content: new TextEncoder().encode(csv.join('\n')) };
  const total = sent.reduce((t, x) => t + x.inv.total, 0);
  const replyTo = await replyToFor(co, s.userId);

  try {
    if (s.companyId === DEMO_CO) {
      // Demo company: packets are built and stored, but nothing leaves the server.
    } else if (direct) {
      // Direct billing: one email per broker, with that broker's invoices attached.
      const byBroker = new Map<string, typeof sent>();
      sent.forEach((x) => { const k = x.broker!.email; byBroker.set(k, [...(byBroker.get(k) ?? []), x]); });
      for (const [to, list] of byBroker) {
        const sum = list.reduce((t, x) => t + x.inv.total, 0);
        const parts = mail.splitBySize(list.map((x) => attachments[sent.indexOf(x)]));
        for (const [i, files] of parts.entries()) {
          const inPart = list.filter((x) => files.includes(attachments[sent.indexOf(x)]));
          await mail.send({
            kind: 'packet', companyId: s.companyId, fromName: co.name, replyTo, to: [to], attachments: files,
            invoiceIds: inPart.map((x) => x.inv.id),
            // Same invoices and amounts = same key: a retried Send never emails the broker twice.
            idempotencyKey: mail.mailKey('packet', s.companyId, to, inPart.map((x) => [x.inv.id, x.inv.total])),
            subject: `${co.name} (${co.mcNumber}) - invoice${list.length === 1 ? '' : 's'} ${list.map((x) => x.inv.number).join(', ')} - $${sum.toFixed(2)}${parts.length > 1 ? ` (part ${i + 1} of ${parts.length})` : ''}`,
            html: `<p>Please find attached ${list.length === 1 ? 'our invoice' : `${list.length} invoices`} with the rate confirmation and signed proof of delivery.</p><table cellpadding="6" style="border-collapse:collapse">${list.map((x) => `<tr><td>${escapeHtml(x.inv.number)}</td><td>#${escapeHtml(x.load.loadNumber)}</td><td style="text-align:right">$${x.inv.total.toFixed(2)}</td></tr>`).join('')}</table><p><b>Total $${sum.toFixed(2)}</b></p>${remitHtml(co)}<p>Questions? Reply to this email to reach ${escapeHtml(co.name)}.</p>`,
          });
        }
      }
    } else if (method === 'ftp') await uploadBatch(ftp!, [...attachments, schedule]);
    else {
      const rowsHtml = sent.map((x) => `<tr><td>${escapeHtml(x.inv.number)}</td><td>#${escapeHtml(x.load.loadNumber)}</td><td>${escapeHtml(x.broker?.name ?? '')}</td><td style="text-align:right">$${x.inv.total.toFixed(2)}</td></tr>`).join('');
      // Big batches are split so each email stays under Resend's 40 MB limit; the schedule goes with the first.
      const parts = mail.splitBySize([schedule, ...attachments]);
      for (const [i, files] of parts.entries()) {
        const inPart = sent.filter((x) => files.includes(attachments[sent.indexOf(x)]));
        await mail.send({
          kind: 'factor_batch', companyId: s.companyId, fromName: co.name, replyTo, to: [co.settings.factorEmail], attachments: files,
          invoiceIds: inPart.map((x) => x.inv.id),
          idempotencyKey: mail.mailKey('factor_batch', s.companyId, co.settings.factorEmail, i, inPart.map((x) => [x.inv.id, x.inv.total])),
          subject: `${co.name} (${co.mcNumber}) - ${sent.length} invoice${sent.length === 1 ? '' : 's'} for purchase - $${total.toFixed(2)}${parts.length > 1 ? ` (part ${i + 1} of ${parts.length})` : ''}`,
          html: `<p>Please find attached ${sent.length} invoice packet${sent.length === 1 ? '' : 's'} for purchase. Each PDF has the invoice, rate confirmation and signed proof of delivery.</p><table cellpadding="6" style="border-collapse:collapse">${rowsHtml}</table><p><b>Total $${total.toFixed(2)}</b></p><p>${escapeHtml(co.name)}<br>${escapeHtml(co.mcNumber)}</p>`,
        });
      }
    }
  } catch (e) {
    // The saved detail may hold the partner's own words (kept for support); the answer below is the plain version.
    await sql`insert into submissions (id, "companyId", method, "invoiceIds", ok, detail) values (${id('sub')}, ${s.companyId}, ${method}, ${json(sent.map((x) => x.inv.id))}::jsonb, false, ${String((e as Error).cause ?? e).slice(0, 500)})`;
    return c.json(bad(`Could not send to ${direct ? 'the broker' : co.settings.factorName}: ${(e as Error).message}`), 502);
  }

  const now = new Date().toISOString();
  for (const x of sent) {
    await sql`update invoices set status = 'sent', "sentAt" = ${now}, "sentVia" = ${method}, "packetKey" = ${x.key} where id = ${x.inv.id}`;
    await sql`update loads set status = 'invoiced' where id = ${x.load.id}`;
  }
  await collections.markSent(s.companyId, sent.map((x) => x.inv.id), direct ? 'broker' : 'factor');
  await sql`insert into submissions (id, "companyId", method, "invoiceIds", ok) values (${id('sub')}, ${s.companyId}, ${method}, ${json(sent.map((x) => x.inv.id))}::jsonb, true)`;
  await autoSync(s.companyId, sent.map((x) => x.inv.id));
  return c.json(await invoicesOut(sent.map((x) => x.inv.id)));
});

/** "Fix email and resend": email a sent invoice's packet again, to the broker's billing email as it is now. */
app.post('/invoices/:id/resend', officeOnly, async (c) => {
  const s = c.get('session');
  const [r] = await sql`select * from invoices where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
  if (!r) return c.json(bad('Not found'), 404);
  const inv = row<any>(r);
  if (inv.sentVia !== 'broker_email' || inv.status === 'draft') return c.json(bad('Only invoices emailed to the broker can be resent here.'), 409);
  if (!has.email()) return c.json(bad('Email sending isn\'t turned on yet. Export the packets instead, or contact HaulBook support.'), 501);
  const co = await company(s.companyId);
  // "We never got it": send again, to the billing email on file or to another address the broker gave.
  const b = await c.req.json<{ to?: string }>().catch(() => ({}) as { to?: string });
  const other = typeof b.to === 'string' ? b.to.trim().toLowerCase() : '';
  if (other && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(other)) return c.json(bad('That email address does not look right.'), 422);
  const p = await packetFor(s.companyId, inv.loadId, inv, s);
  const to = other || p.broker?.email;
  if (!to) return c.json(bad("Add the broker's billing email first."), 422);
  try {
    await mail.send({
      kind: 'packet', companyId: s.companyId, fromName: co.name, replyTo: await replyToFor(co, s.userId), to: [to], invoiceIds: [inv.id],
      attachments: [{ filename: p.filename, content: p.pdf }],
      // One send per address per minute: a double tap doesn't send twice, a deliberate resend later does.
      idempotencyKey: mail.mailKey('packet-resend', s.companyId, to, inv.id, inv.total, Math.floor(Date.now() / 60000)),
      subject: `${co.name} (${co.mcNumber}) - invoice ${inv.number} - $${Number(inv.total).toFixed(2)}`,
      html: `<p>Please find attached our invoice ${escapeHtml(inv.number)} for load #${escapeHtml(p.load.loadNumber)} with the rate confirmation and signed proof of delivery.</p><p><b>Total $${Number(inv.total).toFixed(2)}</b></p>${remitHtml(co)}<p>Questions? Reply to this email to reach ${escapeHtml(co.name)}.</p>`,
    });
  } catch (e) {
    return c.json(bad(`Could not send to the broker: ${(e as Error).message}`), 502);
  }
  return c.json((await invoicesOut([inv.id]))[0]);
});

/**
 * Void and reissue: a sent invoice with a mistake (wrong amount, wrong broker). It stays on file as void with its
 * number; the load goes back to Ready to bill and the next send makes a new invoice. Not once money has moved.
 */
app.post('/invoices/:id/void', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ reason?: string }>().catch(() => ({}) as { reason?: string });
  const reason = (b.reason ?? '').trim().slice(0, 200);
  if (!reason) return c.json(bad('Say why it is void (for example "wrong detention amount").'), 422);
  const [cur] = await sql`select * from invoices where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
  if (!cur) return c.json(bad('Not found'), 404);
  if (cur.status === 'void') return c.json(bad('This invoice is already void.'), 409);
  if (cur.status === 'draft') return c.json(bad('A draft was never sent: fix the load and send it.'), 409);
  if (cur.status === 'paid' || cur.fundedAt) return c.json(bad('Money has already moved on this invoice. Record a short pay instead, or ask your factor.'), 409);
  if (cur.quickbooks === 'synced') return c.json(bad('This invoice is in QuickBooks. Void it there too, then contact HaulBook support.'), 409);
  await sql.begin(async (tx) => {
    await tx`update invoices set status = 'void', "voidedAt" = now(), "voidReason" = ${reason} where id = ${cur.id}`;
    await tx`update loads set "invoiceId" = null, status = 'delivered' where id = ${cur.loadId} and "invoiceId" = ${cur.id}`;
    await tx`update reminders set status = 'skipped' where "invoiceId" = ${cur.id} and status in ('queued', 'failed')`;
  });
  return c.json((await invoicesOut([cur.id]))[0]);
});

const INVOICE_COLS = sql`id, number, "loadId", lines, total, status, "voidedAt", "voidReason", "exportedAt", "sentAt", "sentVia", "submissionRef", "fundedAt", "fundedAmount", quickbooks, "qboError", "qboErrorCode", "qboDocNumber", "paidAt", "amountPaid", "dueAt", "billedTo", "fundedFee", "reserveAmount", "factorProblem", "factorProblemAt"`;
async function invoicesOut(ids: string[]) {
  if (!ids.length) return [];
  return rows(await sql`select ${INVOICE_COLS} from invoices where id in ${sql(ids)} order by number`);
}

/**
 * Export packets for a factor you upload to by hand (RTS Pro and most factors): one merged PDF for the batch,
 * each invoice's packet in order, plus a CSV schedule. The invoices are then "exported" until the biller
 * records that they were submitted.
 */
app.post('/packets/export', officeOnly, async (c) => {
  const s = c.get('session');
  const { loadIds } = await c.req.json<{ loadIds: string[] }>();
  if (!loadIds?.length) return c.json(bad('Pick at least one load.'), 422);
  await plans.requireFeature(s.companyId, 'factor_packets');
  const exportCo = await company(s.companyId);
  if (exportCo.settings.billingMode !== 'direct' && !exportCo.settings.factorName?.trim()) return c.json(bad(NO_FACTOR), 422);
  const billedDirect = [...(await directLoads(s.companyId, exportCo, loadIds)).entries()].filter(([, d]) => d);
  if (exportCo.settings.billingMode !== 'direct' && billedDirect.length) return c.json(bad('Some of these loads are for a broker you bill directly. Email those to the broker instead.'), 422);
  const problems: string[] = [];
  for (const lid of loadIds) {
    const { load, docs, accs } = await loadContext(s.companyId, lid);
    // Already exported (a re-download) is fine; anything not delivered with its paperwork is not.
    const [prev] = await sql`select status from invoices where "loadId" = ${lid} and status = 'exported' limit 1`;
    const b = prev ? [] : [...blockers(load, esign.packetDocs(docs), accs), ...podChecking(esign.packetDocs(docs))];
    if (b.length) problems.push(`#${load.loadNumber}: ${b.join(', ')}`);
  }
  if (problems.length) return c.json(bad(`Not ready: ${problems.join('; ')}`), 422);

  const merged = await PDFDocument.create();
  const csv = ['invoice_number,load_number,broker,broker_mc,amount,pickup_city,delivery_city,delivered'];
  const CO_TZ = exportCo.settings?.timeZone || 'America/Chicago';
  const invIds: string[] = [];
  let total = 0;
  const now = new Date().toISOString();
  for (const lid of loadIds) {
    const [prev] = await sql`select * from invoices where "loadId" = ${lid} and status = 'exported' order by "createdAt" desc limit 1`;
    const inv = prev ? row<any>(prev) : await draftInvoice(s.companyId, lid);
    const p = await packetFor(s.companyId, lid, inv, s);
    const src = await PDFDocument.load(p.pdf);
    for (const pg of await merged.copyPages(src, src.getPageIndices())) merged.addPage(pg);
    csv.push([inv.number, p.load.loadNumber, p.broker?.name ?? '', p.broker?.mc ?? '', Number(inv.total).toFixed(2), p.load.pickupCity, p.load.deliveryCity, scheduleDay(p.load.deliveredAt, CO_TZ)]
      .map((v) => `"${plainCell(v).replace(/"/g, '""')}"`).join(','));
    await sql`update invoices set status = 'exported', "exportedAt" = coalesce("exportedAt", ${now}), "packetKey" = ${p.key} where id = ${inv.id}`;
    await sql`update loads set status = 'invoiced' where id = ${lid}`;
    invIds.push(inv.id);
    total += Number(inv.total);
  }
  const exportId = id('exp');
  const stamp = now.slice(0, 10);
  const pdfKey = `${s.companyId}/exports/${stamp}_${exportId}.pdf`;
  const csvKey = `${s.companyId}/exports/${stamp}_${exportId}.csv`;
  await putFile(pdfKey, await merged.save(), 'application/pdf');
  await putFile(csvKey, new TextEncoder().encode(csv.join('\n')), 'text/csv');
  await sql`insert into exports (id, "companyId", "invoiceIds", "pdfKey", "csvKey", total) values (${exportId}, ${s.companyId}, ${json(invIds)}::jsonb, ${pdfKey}, ${csvKey}, ${total})`;
  await autoSync(s.companyId, invIds);
  return c.json({ id: exportId, count: invIds.length, total: Math.round(total * 100) / 100, pdfUrl: fileUrl(pdfKey, 3600), csvUrl: fileUrl(csvKey, 3600), invoices: await invoicesOut(invIds) }, 201);
});

/** Earlier exports, to download a batch again. */
app.get('/exports', officeOnly, async (c) => {
  const r = rows<any>(await sql`select * from exports where "companyId" = ${c.get('session').companyId} order by "createdAt" desc limit 30`);
  return c.json(r.map((x) => ({ id: x.id, createdAt: x.createdAt, count: (x.invoiceIds ?? []).length, total: x.total, pdfUrl: fileUrl(x.pdfKey, 3600), csvUrl: fileUrl(x.csvKey, 3600) })));
});

/** The biller uploaded the exported packets in the factor's portal: record it, with the factor's batch or schedule number. */
app.post('/invoices/submitted', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ invoiceIds: string[]; reference?: string; submittedOn?: string }>();
  if (!b.invoiceIds?.length) return c.json(bad('Pick the invoices you submitted.'), 422);
  // The day it was uploaded, when the biller records it later (defaults to now).
  const sentAt = b.submittedOn ? collections.typedDate(b.submittedOn) : new Date().toISOString();
  if (!sentAt || Date.parse(sentAt) > Date.now() + 864e5 || Date.parse(sentAt) < Date.now() - 400 * 864e5) return c.json(bad('Submitted date must be a real date in the last year, not in the future.'), 422);
  const r = await sql`update invoices set status = 'sent', "sentAt" = ${sentAt}, "sentVia" = 'upload', "submissionRef" = ${(b.reference ?? '').trim().slice(0, 80) || null}
    where "companyId" = ${s.companyId} and id in ${sql(b.invoiceIds)} and status = 'exported' returning id`;
  if (!r.length) return c.json(bad('None of those invoices are waiting to be submitted.'), 409);
  await sql`insert into submissions (id, "companyId", method, "invoiceIds", ok, detail) values (${id('sub')}, ${s.companyId}, 'upload', ${json(r.map((x: any) => x.id))}::jsonb, true, ${b.reference ?? null})`;
  await collections.markSent(s.companyId, r.map((x: any) => x.id), (await company(s.companyId)).settings.billingMode === 'direct' ? 'broker' : 'factor');
  return c.json(await invoicesOut(r.map((x: any) => x.id)));
});

/** The factor advanced the money. Separate from paid (the broker paying the factor, or you when billing direct). */
app.post('/invoices/:id/funded', officeOnly, async (c) => {
  const s = c.get('session');
  // What the factor advanced, its fee and the reserve it holds until the broker pays (from the funding notice).
  const b = await c.req.json<{ amount?: number; fee?: number; reserve?: number }>().catch(() => ({}) as { amount?: number; fee?: number; reserve?: number });
  const [cur] = await sql`select * from invoices where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
  if (!cur) return c.json(bad('Not found'), 404);
  if (cur.status !== 'sent' && cur.status !== 'paid') return c.json(bad('Record the submission first. Only submitted invoices can be funded.'), 409);
  const amount = b.amount === undefined ? Number(cur.total) : Number(b.amount);
  if (!(amount > 0)) return c.json(bad('Enter the amount funded.'), 422);
  const fee = b.fee === undefined || b.fee === null ? null : Number(b.fee);
  const reserve = b.reserve === undefined || b.reserve === null ? null : Number(b.reserve);
  if ((fee !== null && !(fee >= 0)) || (reserve !== null && !(reserve >= 0))) return c.json(bad('Fee and reserve must be zero or more.'), 422);
  if (amount + (fee ?? 0) + (reserve ?? 0) > Number(cur.total) + 0.01) return c.json(bad('Advance, fee and reserve add up to more than the invoice.'), 422);
  await sql`update invoices set "fundedAt" = now(), "fundedAmount" = ${amount}, "fundedFee" = ${fee}, "reserveAmount" = ${reserve} where id = ${cur.id}`;
  return c.json((await invoicesOut([cur.id]))[0]);
});

// ---- QuickBooks sync (optional). Approved invoices = exported or sent. See api/src/qbo-sync.ts.
const autoSync = qboSync.autoSync;
qboSync.registerApp(app, invoicesOut);

// ---- missing paperwork: the office asks the driver for it

const REQUESTABLE = new Set(['rate_con', 'pod', 'bol', 'lumper', 'scale', 'other']);

async function closeRequests(loadId: string, type: string) {
  const open = rows<any>(await sql`select id, types from paperwork_requests where "loadId" = ${loadId} and "closedAt" is null`);
  for (const r of open) {
    const left = (r.types as string[]).filter((t) => t !== type);
    if (left.length === r.types.length) continue;
    if (left.length) await sql`update paperwork_requests set types = ${json(left)}::jsonb where id = ${r.id}`;
    else await sql`update paperwork_requests set types = '[]'::jsonb, "closedAt" = now() where id = ${r.id}`;
  }
}

app.post('/loads/:id/paperwork-request', officeOnly, async (c) => {
  const s = c.get('session');
  await plans.requireFeature(s.companyId, 'paperwork_requests');
  const load = await loadFor(s.companyId, c.req.param('id')!);
  const b = await c.req.json<{ types: string[]; note?: string }>();
  const types = [...new Set((b.types ?? []).filter((t) => REQUESTABLE.has(t)))];
  if (!types.length) return c.json(bad('Pick what the driver should send.'), 422);
  if (!load.driverId) return c.json(bad('Assign a driver to this load first.'), 422);
  // One open request per load: asking again replaces it (and notifies again).
  await sql`update paperwork_requests set "closedAt" = now() where "loadId" = ${load.id} and "closedAt" is null`;
  const reqId = id('pr');
  // A POD missing a page: the note says which one ("Please send POD page 2 with the receiver's signature").
  const [podCheck] = types.includes('pod') ? await sql`select "pageCheck" from documents where "loadId" = ${load.id} and type = 'pod' and "pageCheck" is not null limit 1` : [];
  const pc = podCheck ? (typeof podCheck.pageCheck === 'string' ? JSON.parse(podCheck.pageCheck) : podCheck.pageCheck) : null;
  const note = (b.note ?? '').trim().slice(0, 300) || (pc?.missing?.length ? String(pc.ask) : null);
  await sql`insert into paperwork_requests (id, "companyId", "loadId", "driverId", types, note, "requestedBy") values (${reqId}, ${s.companyId}, ${load.id}, ${load.driverId}, ${json(types)}::jsonb, ${note}, ${s.userId})`;
  notify(s.companyId, { kind: 'paperwork_requested', loadId: load.id, driverId: load.driverId, types, actorUserId: s.userId });
  await driverEmail.emailRequest(s.companyId, { kind: 'paperwork', requestId: reqId });
  const [r] = await sql`select * from paperwork_requests where id = ${reqId}`;
  return c.json(row(r), 201);
});

app.post('/paperwork-requests/:id/close', officeOnly, async (c) => {
  const r = await sql`update paperwork_requests set "closedAt" = now() where id = ${c.req.param('id')} and "companyId" = ${c.get('session').companyId} returning id`;
  return r.length ? c.json({ ok: true }) : c.json(bad('Not found'), 404);
});

app.post('/invoices/:id/paid', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ amount?: number; note?: string; paidOn?: string }>().catch(() => ({}) as { amount?: number; note?: string; paidOn?: string });
  const [cur] = await sql`select * from invoices where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
  if (!cur) return c.json(bad('Not found'), 404);
  if (cur.status === 'draft') return c.json(bad('This invoice was never sent. Send it before marking it paid.'), 409);
  const amount = b.amount === undefined ? Number(cur.total) : Number(b.amount);
  if (!(amount > 0)) return c.json(bad('Enter the amount received.'), 422);
  // The day the money arrived, when recorded later (days-to-pay counts from sent to this day).
  const paidAt = b.paidOn ? collections.typedDate(b.paidOn) : new Date().toISOString();
  if (!paidAt || Date.parse(paidAt) > Date.now() + 864e5) return c.json(bad('Paid date must be a real date, not in the future.'), 422);
  if (cur.sentAt && Date.parse(paidAt) < Date.parse(new Date(cur.sentAt).toISOString().slice(0, 10))) return c.json(bad('Paid date is before the invoice was sent.'), 422);
  // Short pays (broker or factor paid less) keep the difference visible.
  const [inv] = await sql`update invoices set status = 'paid', "paidAt" = ${paidAt}, "amountPaid" = ${amount}, "paymentNote" = ${b.note ?? null} where id = ${cur.id} returning *`;
  await sql`update loads set status = 'paid' where id = ${inv.loadId}`;
  return c.json(row(inv));
});

/**
 * Undo "Mark paid": the invoice goes back to sent, as if the payment had not been recorded. Books follows on its next
 * sweep (the payment entry is reversed). Not once the payment's month is closed in Books: reopen the month first.
 */
app.post('/invoices/:id/unpaid', officeOnly, async (c) => {
  const s = c.get('session');
  const [cur] = await sql`select * from invoices where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
  if (!cur) return c.json(bad('Not found'), 404);
  if (cur.status !== 'paid') return c.json(bad('This invoice is not marked paid.'), 409);
  const [books] = await sql`select "closedThrough"::text as "closedThrough" from books_settings where "companyId" = ${s.companyId}`;
  const co = await company(s.companyId);
  const paidDay = cur.paidAt ? new Intl.DateTimeFormat('en-CA', { timeZone: co.settings?.timeZone || 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(cur.paidAt)) : null;
  if (books?.closedThrough && paidDay && paidDay <= books.closedThrough)
    return c.json(bad(`This payment is dated ${paidDay}, and Books are closed through ${books.closedThrough}. Reopen that month in Books first.`), 409);
  const [inv] = await sql`update invoices set status = 'sent', "paidAt" = null, "amountPaid" = null, "paymentNote" = null where id = ${cur.id} and status = 'paid' returning *`;
  if (!inv) return c.json(bad('This invoice is not marked paid.'), 409);
  await sql`update loads set status = 'invoiced' where id = ${inv.loadId} and status = 'paid'`;
  return c.json(row(inv));
});

// ---- settings, people, brokers

app.patch('/settings', officeOnly, async (c) => {
  const s = c.get('session');
  const b = (await c.req.json().catch(() => null)) as any;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json(bad('Nothing to change.'), 422);
  const co = await company(s.companyId);
  const next = { ...co.settings };
  for (const k of ['factorName', 'factorMethod', 'billingMode', 'timeZone', 'quickbooksNumberPrefix', 'esignPod']) if (k in b) next[k] = b[k];
  // Switches, email addresses, extra-charge rules, the company name and MC number: checked before they are saved.
  const plain = plainSettings(b, co.settings);
  if (typeof plain === 'string') return c.json(bad(plain), 422);
  Object.assign(next, plain.settings);
  // On invoices: the company's mailing address and phone, and how brokers pay it when billed directly.
  for (const [k, max] of [['companyAddress', 240], ['companyPhone', 30], ['remitInstructions', 400]] as const) {
    if (!(k in b)) continue;
    if (b[k] !== null && typeof b[k] !== 'string') return c.json(bad('Company details must be text.'), 422);
    const v = String(b[k] ?? '').trim();
    if (v.length > max) return c.json(bad(`${k === 'companyAddress' ? 'Address' : k === 'companyPhone' ? 'Phone' : 'Payment instructions'} can be up to ${max} characters.`), 422);
    next[k] = v;
  }
  if ('brokerChecks' in b) {
    const bc = cleanBrokerChecks(b.brokerChecks);
    if (typeof bc === 'string') return c.json(bad(bc), 422);
    next.brokerChecks = { ...(co.settings.brokerChecks ?? {}), ...bc };
  }
  if ('esignPod' in b) next.esignPod = b.esignPod === true;
  // E-signed BOL at pickup: true/false sets it on its own; null goes back to following esignPod.
  if ('esignBol' in b) {
    if (b.esignBol === null) delete next.esignBol;
    else next.esignBol = b.esignBol === true;
  }
  if ('factorName' in b) {
    if (typeof b.factorName !== 'string' || b.factorName.trim().length > 80) return c.json(bad('Factoring company name must be text, up to 80 characters.'), 422);
    next.factorName = b.factorName.trim();
  }
  if (!['email', 'ftp', 'export', undefined].includes(next.factorMethod)) return c.json(bad('Factor method must be export, email or ftp'), 422);
  if (next.billingMode && !['factor', 'direct'].includes(next.billingMode)) return c.json(bad('Billing must be factor or direct'), 422);
  if (next.timeZone && !TZ_OK(next.timeZone)) return c.json(bad('Unknown time zone'), 422);
  if (next.quickbooksNumberPrefix !== undefined && (typeof next.quickbooksNumberPrefix !== 'string' || !/^[A-Za-z0-9-]{0,6}$/.test(next.quickbooksNumberPrefix))) return c.json(bad('The QuickBooks number prefix can be up to 6 letters, digits or dashes.'), 422);
  Object.assign(next, mileageSettings(b), eldSettings(b), iftaSettings(b), driverEmail.settingsPatch(b, co.settings));
  Object.assign(next, await gps.gpsSettings(s.companyId, b));
  if ('loadBoards' in b) {
    try { next.loadBoards = cleanBoards(b.loadBoards); } catch (e) { if (e instanceof BoardError) return c.json(bad(e.message), 422); throw e; }
  }
  Object.assign(next, await tracking.trackingSettings(s.companyId, b));
  Object.assign(next, await truckMap.trackSettings(s.companyId, b));
  await sql`update companies set settings = ${json(next)}::jsonb, name = ${plain.companyName ?? co.name}, "mcNumber" = ${plain.mcNumber ?? co.mcNumber} where id = ${s.companyId}`;
  return c.json(await settingsOut(s.companyId));
});

app.put('/settings/factor-ftp', officeOnly, async (c) => {
  const s = c.get('session');
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  // Host, user and folder are trimmed (a pasted value often ends with a line break). The password is kept as typed.
  const trimmed = (v: unknown) => (typeof v === 'string' ? v.trim() : v);
  const cfg = { host: trimmed(b.host), user: trimmed(b.user), password: b.password, folder: trimmed(b.folder) || '', secure: !!b.secure };
  // Text only, with no line breaks or other control characters: one in the password ended the server process (outbound.ts).
  const problem = ftpConfigProblem(cfg) ?? ftpHostProblem(cfg.host as string);
  if (problem) return c.json(bad(problem), 422);
  // Saved with the password sealed when INTEGRATIONS_KEY is set (secrets.ts).
  await saveIntegration(s.companyId, 'factor_ftp', cfg);
  return c.json(await settingsOut(s.companyId));
});

app.post('/drivers', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ name: string; phone: string; pin: string; truck?: string }>();
  const phone = normPhone(b.phone ?? '');
  if (!b.name?.trim() || phone.length < 10 || !PIN_RULE.test(b.pin ?? '')) return c.json(bad(`Name, a 10-digit phone number and ${PIN_HELP} are required.`), 422);
  const [dup] = await sql`select 1 from users where phone = ${phone} and role = 'driver' and "companyId" = ${s.companyId}`;
  if (dup) return c.json(bad('One of your drivers already has that phone number.'), 409);
  const mails = await driverEmail.cleanDriverEmails(s.companyId, null, b);
  if (typeof mails === 'string') return c.json(bad(mails), 422);
  await plans.checkLimit(s.companyId, 'drivers', (b as any).confirmExtraSeat === true);
  const uid = id('u');
  await sql`insert into users (id, "companyId", role, name, phone, "passwordHash", truck) values (${uid}, ${s.companyId}, 'driver', ${b.name.trim()}, ${phone}, ${await hashSecret(b.pin)}, ${b.truck ?? ''})`;
  if (b.truck?.trim()) await assignByText(s.companyId, uid, b.truck);
  resyncSeats(s.companyId);
  const saved = await driverEmail.saveDriverEmails(uid, mails ?? {});
  return c.json({ id: uid, name: b.name.trim(), phone, truck: b.truck ?? '', ...saved }, 201);
});

app.patch('/drivers/:id', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ name?: string; phone?: string; pin?: string; truck?: string; active?: boolean; confirmExtraSeat?: boolean }>();
  if (b.active === true) {
    const [cur] = await sql`select active from users where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
    if (cur && !cur.active) await plans.checkLimit(s.companyId, 'drivers', b.confirmExtraSeat === true);
  }
  const mails = await driverEmail.cleanDriverEmails(s.companyId, c.req.param('id')!, b);
  if (typeof mails === 'string') return c.json(bad(mails), 422);
  const patch: Record<string, unknown> = {};
  if (b.name) patch.name = b.name.trim();
  if (b.phone) patch.phone = normPhone(b.phone);
  if (b.truck !== undefined) patch.truck = b.truck;
  if (b.active !== undefined) patch.active = b.active;
  if (b.pin) {
    if (!PIN_RULE.test(b.pin)) return c.json(bad(`Choose ${PIN_HELP}.`), 422);
    patch.passwordHash = await hashSecret(b.pin);
    // A new PIN starts the wrong-try count over.
    Object.assign(patch, { failedLogins: 0, failedSince: null, lockedUntil: null });
  }
  const [d] = Object.keys(patch).length
    ? await sql`update users set ${setFields(patch)} where id = ${c.req.param('id')} and "companyId" = ${s.companyId} and role = 'driver' returning id, name, phone, truck, active`
    : await sql`select id, name, phone, truck, active from users where id = ${c.req.param('id')} and "companyId" = ${s.companyId} and role = 'driver'`;
  if (!d) return c.json(bad('Not found'), 404);
  // A new PIN signs the driver out on every phone: whoever had the old one is out too. So does turning the
  // driver off: turning them back on later does not bring the old sessions back.
  if (b.pin || b.active === false) await endSessions(d.id);
  const saved = await driverEmail.saveDriverEmails(d.id, mails ?? {});
  // The driver form's truck text stays the simple way to set a driver's truck.
  if (b.truck !== undefined) await assignByText(s.companyId, d.id, b.truck);
  if (b.active !== undefined) resyncSeats(s.companyId);
  return c.json({ ...row(d), ...saved });
});

/** A mailing address: up to 4 lines of 80 characters, or null. */
const cleanAddress = (v: unknown) => (typeof v === 'string' ? v.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 4).map((l) => l.slice(0, 80)).join('\n') || null : null);

app.post('/brokers', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ name: string; email?: string; mc?: string; termsDays?: number; needsPaperPod?: boolean; autoTrackingLink?: boolean; address?: string; billDirect?: boolean }>();
  // With FMCSA on, an MC alone is enough: the legal name comes from FMCSA.
  if (!b.name?.trim() && !(b.mc?.trim() && fmcsaConfigured())) return c.json(bad('Broker name is required.'), 422);
  let terms: number | undefined;
  try { terms = collections.cleanTerms(b.termsDays); } catch (e) { return c.json(bad((e as Error).message), 422); }
  const bid = id('b');
  await sql`insert into brokers (id, "companyId", name, email, mc, "termsDays", "needsPaperPod", "autoTrackingLink", address, "billDirect") values (${bid}, ${s.companyId}, ${b.name?.trim() || b.mc!.trim()}, ${b.email?.trim() ?? ''}, ${b.mc?.trim() ?? ''}, ${terms ?? collections.DEFAULT_TERMS}, ${b.needsPaperPod === true}, ${b.autoTrackingLink === true}, ${cleanAddress(b.address)}, ${b.billDirect === true})`;
  // FMCSA check (plan 15); it also stores the authority Collections shows.
  const check = b.mc?.trim() ? await checkCompanyBroker(s.companyId, bid, { fillName: !b.name?.trim() }) : null;
  const [saved] = await sql`select * from brokers where id = ${bid}`;
  return c.json({ ...brokerOut(saved, (await company(s.companyId)).settings), fmcsa: check ?? undefined }, 201);
});

app.patch('/brokers/:id', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ name?: string; email?: string; mc?: string; termsDays?: number; needsPaperPod?: boolean; autoTrackingLink?: boolean; address?: string; billDirect?: boolean }>();
  const patch: Record<string, unknown> = {};
  for (const k of ['name', 'email', 'mc'] as const) if (b[k] !== undefined) patch[k] = b[k];
  if (b.address !== undefined) patch.address = cleanAddress(b.address);
  if (b.billDirect !== undefined) patch.billDirect = b.billDirect === true;
  try { if (collections.cleanTerms(b.termsDays) !== undefined) patch.termsDays = collections.cleanTerms(b.termsDays); } catch (e) { return c.json(bad((e as Error).message), 422); }
  // E-signed POD: this broker wants the receiver's own paper, so the phone doesn't offer e-signing on its loads.
  if (b.needsPaperPod !== undefined) patch.needsPaperPod = b.needsPaperPod === true;
  // Plan 08: "send tracking link at pickup" for this broker.
  if (b.autoTrackingLink !== undefined) patch.autoTrackingLink = b.autoTrackingLink === true;
  if (!Object.keys(patch).length) return c.json(bad('Nothing to change'), 422);
  // A new billing email clears the "bounced" flag.
  if (b.email !== undefined) patch.emailBouncedAt = null;
  const [before] = await sql`select mc from brokers where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
  // A new MC number: the authority Collections cached was for the old one.
  if (b.mc !== undefined && before && b.mc !== before.mc) patch.fmcsa = null;
  const [r] = await sql`update brokers set ${setFields(patch)} where id = ${c.req.param('id')} and "companyId" = ${s.companyId} returning *`;
  if (!r) return c.json(bad('Not found'), 404);
  // A new MC: check it with FMCSA and fill the legal name and DOT number.
  const check = b.mc !== undefined && b.mc.trim() && b.mc !== before?.mc ? await checkCompanyBroker(s.companyId, r.id) : null;
  const [saved] = await sql`select * from brokers where id = ${r.id}`;
  return c.json({ ...brokerOut(saved, (await company(s.companyId)).settings), fmcsa: check ?? undefined });
});


brokerRoutes(app);
// Reports (finished work in folders), search from any office screen, and one load's whole file.
registerReports(app);

// ---- load history (the snapshot only carries the latest 500)

app.get('/loads', officeOnly, async (c) => {
  const s = c.get('session');
  const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 100)));
  const offset = Math.max(0, Number(c.req.query('offset') ?? 0));
  const q = (c.req.query('q') ?? '').trim();
  const status = c.req.query('status');
  const where = sql`"companyId" = ${s.companyId} ${status ? sql`and status = ${status}` : sql``} ${q ? sql`and ("loadNumber" ilike ${'%' + q + '%'} or "pickupCity" ilike ${'%' + q + '%'} or "deliveryCity" ilike ${'%' + q + '%'})` : sql``}`;
  const [{ n }] = await sql`select count(*)::int as n from loads where ${where}`;
  const list = await sql`select * from loads where ${where} order by "pickupAt" desc limit ${limit} offset ${offset}`;
  return c.json({ total: n, offset, limit, loads: rows(list) });
});

// ---- office team: more than one office login per company

app.get('/users', officeOnly, async (c) => {
  // pending: invited, has not chosen a password yet.
  const r = await sql`select id, name, email, active, "createdAt", ("passwordHash" is null) as pending from users where "companyId" = ${c.get('session').companyId} and role = 'office' order by "createdAt"`;
  return c.json(rows(r));
});

/**
 * Add an office login. With email on, the person gets an invitation and chooses their own password from its link:
 * nobody else ever knows it, and the address is proven before it is bound to a login. Without email on the server,
 * the office sets a first password as before.
 */
app.post('/users', officeOnly, async (c) => {
  const s = c.get('session');
  const b = ((await c.req.json().catch(() => null)) ?? {}) as { name: string; email: string; password?: string; confirmExtraSeat?: boolean };
  if (typeof b.name !== 'string' || typeof b.email !== 'string' || !['string', 'undefined'].includes(typeof b.password)) return c.json(bad('A name and an email address are required.'), 422);
  const email = b.email.trim().toLowerCase();
  const byInvite = has.email();
  if (!b.name?.trim() || !email.includes('@') || email.length > 200 || b.name.trim().length > 80) return c.json(bad('A name and an email address are required.'), 422);
  if (!byInvite && (b.password ?? '').length < 8) return c.json(bad('Name, email and a password of 8+ characters are required.'), 422);
  const [exists] = await sql`select 1 from users where email = ${email}`;
  if (exists) return c.json(bad('That email already has an account.'), 409);
  await plans.checkLimit(s.companyId, 'officeSeats', b.confirmExtraSeat === true);
  const uid = id('u');
  await sql`insert into users (id, "companyId", role, name, email, "passwordHash", "emailVerifiedAt") values (${uid}, ${s.companyId}, 'office', ${b.name.trim()}, ${email}, ${byInvite ? null : await hashSecret(b.password!)}, ${byInvite ? null : new Date()})`;
  let warning: string | undefined;
  if (byInvite) {
    try {
      await invite(s, { id: uid, name: b.name.trim(), email });
    } catch (e) {
      // Not allowed right now (email not confirmed, or today's email allowance is used up): nothing is left behind.
      if (e instanceof usage.UsageStop) {
        await sql`delete from password_resets where "userId" = ${uid}`;
        await sql`delete from users where id = ${uid}`;
        throw e;
      }
      // The email service failed: the login stays, waiting, and the invitation can be sent again.
      console.error('invitation email failed', e);
      warning = 'The login was added, but the invitation email could not be sent. Send it again from the team list in a few minutes.';
    }
  }
  resyncSeats(s.companyId);
  return c.json({ id: uid, name: b.name.trim(), email, active: true, pending: byInvite, warning }, 201);
});

async function invite(s: { companyId: string; userId: string }, u: { id: string; name: string; email: string }) {
  const [co] = await sql`select name from companies where id = ${s.companyId}`;
  const [me] = await sql`select name from users where id = ${s.userId}`;
  await sendInvitation(u, { companyId: s.companyId, companyName: co?.name ?? 'your company', inviterName: me?.name ?? 'A colleague' });
}

/** Send the invitation again, while the person has not chosen a password yet. */
app.post('/users/:id/invite', officeOnly, async (c) => {
  const s = c.get('session');
  if (!has.email()) return c.json(bad("Email isn't turned on yet on this server."), 501);
  const [u] = await sql`select id, name, email, "passwordHash" from users where id = ${c.req.param('id')} and "companyId" = ${s.companyId} and role = 'office' and active`;
  if (!u) return c.json(bad('Not found'), 404);
  if (u.passwordHash) return c.json(bad(`${u.name} has already chosen a password. They can use "Forgot password?" on the sign-in screen.`), 409);
  if ((await recentLinks(u.id, 'invite')) >= LINKS_PER_HOUR) return c.json(bad(`${u.name} was already sent the invitation a few times. Ask them to look in their spam folder, or try again in an hour.`), 429);
  await invite(s, u);
  return c.json({ ok: true, sentTo: u.email });
});

app.patch('/users/:id', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ name?: string; active?: boolean; confirmExtraSeat?: boolean }>();
  if (c.req.param('id') === s.userId && b.active === false) return c.json(bad("You can't turn off your own login."), 422);
  if (b.active === true) {
    const [cur] = await sql`select active from users where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
    if (cur && !cur.active) await plans.checkLimit(s.companyId, 'officeSeats', b.confirmExtraSeat === true);
  }
  const patch: Record<string, unknown> = {};
  if (b.name) patch.name = b.name.trim();
  if (b.active !== undefined) patch.active = !!b.active;
  if (!Object.keys(patch).length) return c.json(bad('Nothing to change'), 422);
  const [u] = await sql`update users set ${setFields(patch)} where id = ${c.req.param('id')} and "companyId" = ${s.companyId} and role = 'office' returning id, name, email, active`;
  if (!u) return c.json(bad('Not found'), 404);
  // A login that is turned off is signed out for good: turning it back on later does not bring old sessions back.
  if (b.active === false) await endSessions(u.id);
  if (b.active !== undefined) resyncSeats(s.companyId);
  return c.json(row(u));
});

// ---- driver settlements: what each driver earned for loads delivered in a date range

app.get('/reports/settlements', officeOnly, async (c) => {
  const s = c.get('session');
  const to = isDate(c.req.query('to')) ? c.req.query('to')! : new Date().toISOString();
  const from = isDate(c.req.query('from')) ? c.req.query('from')! : new Date(Date.parse(to) - 7 * 864e5).toISOString();
  return c.json(await settle.weekReport(s.companyId, from, to));
});

// ---- driver statements, deductions, escrow, export (plan 10): src/settlementRoutes.ts
registerSettlements(app, { once, storeUploads });
esign.registerEsign(app);

// ---- DAT
// Today: "Open DAT" links to DAT One, the load is booked there, and entered here by hand or from the rate con
// (source 'dat' + the DAT reference). In-app search needs DAT's licensed API, display rights and DAT's
// certification, so this stays off until that is done.

app.get('/integrations/dat/loads', officeOnly, (c) =>
  c.json({ error: 'In-app DAT search is not available yet. Use Open DAT, then book the load here.', openUrl: env.datUrl }, 501));

// Saved postings ("Save a posting", "Book it") for DAT, Truckstop and 123Loadboard: see boards.ts.
registerBoardRoutes(app);

// ---- end of day

async function eodData(companyId: string) {
  const tz = (await company(companyId))?.settings?.timeZone || 'America/Chicago';
  const [delivered, missing, sentToday, tomorrow] = await Promise.all([
    sql`select l.*, u.name as "driverName" from loads l left join users u on u.id = l."driverId" where l."companyId" = ${companyId} and (l."deliveredAt" at time zone ${tz})::date = (now() at time zone ${tz})::date`,
    sql`select l.id, l."loadNumber", array(select type from documents d where d."loadId" = l.id) as types from loads l where l."companyId" = ${companyId} and l.status = 'delivered'`,
    sql`select number, total from invoices where "companyId" = ${companyId} and status <> 'void' and ("sentAt" at time zone ${tz})::date = (now() at time zone ${tz})::date`,
    sql`select l."loadNumber", l."pickupCity", l."pickupAt", u.name as "driverName" from loads l left join users u on u.id = l."driverId" where l."companyId" = ${companyId} and l.status = 'booked' and (l."pickupAt" at time zone ${tz})::date = (now() at time zone ${tz})::date + 1 order by l."pickupAt"`,
  ]);
  const collected = await collections.eodSummary(companyId);
  return {
    overdue: collected.overdue,
    authorityWarnings: collected.warnings,
    delivered: rows<any>(delivered),
    missingPaperwork: rows<any>(missing).filter((m) => !m.types?.includes('pod') || !m.types?.includes('rate_con')).map((m) => ({ id: m.id, loadNumber: m.loadNumber, missing: ['rate_con', 'pod'].filter((t) => !m.types?.includes(t)) })),
    invoicesSent: rows<any>(sentToday),
    tomorrowPickups: rows<any>(tomorrow),
    brokerProblems: (await brokerProblems(companyId)).map((p) => ({ ...p, line: problemLine(p, tz) })),
    ifta: await iftaReminder(companyId),
  };
}

app.get('/reports/eod', officeOnly, async (c) => {
  await plans.requireFeature(c.get('session').companyId, 'eod_reports');
  return c.json(await eodData(c.get('session').companyId));
});

/** Broker and factor replies go to the office: the office emails setting, else the office user who sent it. */
async function replyToFor(co: any, userId: string) {
  if (co.settings?.officeEmails?.length) return co.settings.officeEmails as string[];
  const [u] = await sql`select email from users where id = ${userId} and role = 'office'`;
  return u?.email ? [u.email as string] : [];
}

async function sendEod(companyId: string) {
  const co = await company(companyId);
  const to: string[] = co.settings.officeEmails?.length ? co.settings.officeEmails : (await sql`select email from users where "companyId" = ${companyId} and role = 'office' and active and email is not null`).map((r: any) => r.email);
  if (!to.length || !has.email()) return { skipped: true };
  const d = await eodData(companyId);
  const li = (items: string[], empty: string) => (items.length ? `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>` : `<p style="color:#888">${empty}</p>`);
  const html = `<h2>${escapeHtml(co.name)}: end of day</h2>
  ${d.ifta ? `<p style="color:#b45309"><b>${escapeHtml(d.ifta.text)}</b></p>` : ''}
  <h3>Delivered today (${d.delivered.length})</h3>${li(d.delivered.map((l) => `#${l.loadNumber} ${l.deliveryCity} · ${l.driverName ?? ''}`), 'None')}
  <h3>Missing paperwork (${d.missingPaperwork.length})</h3>${li(d.missingPaperwork.map((m) => `#${m.loadNumber}: missing ${m.missing.join(', ').replace('rate_con', 'rate confirmation').replace('pod', 'POD')}`), 'All paperwork in')}
  <h3>Invoices sent today (${d.invoicesSent.length})</h3>${li(d.invoicesSent.map((i) => `${i.number} $${Number(i.total).toFixed(2)}`), 'None')}
  <h3>Tomorrow's pickups (${d.tomorrowPickups.length})</h3>${li(d.tomorrowPickups.map((l) => `#${l.loadNumber} ${l.pickupCity} · ${l.driverName ?? 'No driver'}`), 'None')}
  <h3>Overdue: $${d.overdue.amount.toFixed(2)} across ${d.overdue.count} invoice${d.overdue.count === 1 ? '' : 's'}</h3>${d.authorityWarnings.length ? li(d.authorityWarnings, '') : ''}${
    d.brokerProblems.length ? `\n  <h3 style="color:#b42318">Broker problems (${d.brokerProblems.length})</h3>${li(d.brokerProblems.map((p) => p.line), '')}` : ''}`;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: co.settings?.timeZone || 'America/Chicago' }).format(new Date());
  // One end-of-day email per company per day, even if the cron job runs twice.
  await mail.send({ kind: 'eod', companyId, fromName: co.name, to, subject: `End of day: ${d.delivered.length} delivered, ${d.missingPaperwork.length} missing paperwork`, html, idempotencyKey: mail.mailKey('eod', companyId, day) });
  return { sent: to.length };
}

emailIn.officeRoutes(app, demoRateCon);
registerMileage(app);
collections.routes(app);
registerTelematics(app);
gps.registerGps(app, { once });
detentionNotices.registerDetention(app);
tracking.registerTracking(app);
registerIfta(app);
registerFuelCards(app);
registerEditors(app, { loadFor });
registerDispatch(app);
// Truck match: suggestions only; applying one goes back through PATCH /loads/:id (overlap check, pay prefill, push).
registerMatch(app, {
  patchLoad: async (loadId, body, auth) => {
    const res = await api.request(`/loads/${encodeURIComponent(loadId)}`, { method: 'PATCH', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  },
});
registerFactorImport(app);
// ---- Books (plan 17): src/books-routes.ts
registerBooks(app);
registerBooksBank(app);
registerBooksPayables(app);
registerBooksAssets(app);
registerBooksClose(app);
registerBillingLag(app);
truckMap.registerTruckMap(app);
registerRouting(app, { request: (path, init) => api.request(path, init) });

api.route('/', app);
