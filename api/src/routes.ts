import { Hono } from 'hono';
import { AiUnavailable, checkPod, localToIso, readRateCon } from './ai';
import { checkSecret, hashSecret, issueToken, normPhone, officeOnly, requireAuth, type Env } from './auth';
import { blockers, buildInvoiceLines, defaultSettings, priceFromRule, sumLines, type AccessorialType } from './billing';
import { company, docOut, accOut, settingsOut, snapshot } from './data';
import { id, json, row, rows, sql } from './db';
import { env, has } from './env';
import { escapeHtml, pushToDevices, sendEmail, uploadBatch, type Attachment, type FtpConfig } from './outbound';
import { buildPacket } from './packet';
import * as qbo from './qbo';
import { seedSample } from './seed';
import { DEMO_CO, DEMO_USERS, demoEnabled, resetDemo } from './demo';
import { extFor, fileUrl, getFile, putFile, verifyFileSig } from './storage';
import { extractFields, matchLoad, mentionsLoad } from './ocr';

export const api = new Hono<Env>();

const MAX_FILE = 15 * 1024 * 1024;
const DOC_TYPES = new Set(['rate_con', 'pod', 'bol', 'lumper', 'scale', 'other']);
const ACC_TYPES = new Set(['detention', 'layover', 'extra_stop', 'fuel', 'early_late']);
const bad = (msg: string) => ({ error: msg });

class HttpError extends Error {
  constructor(public status: 400 | 401 | 403 | 404 | 409 | 422 | 501 | 502, msg: string) {
    super(msg);
  }
}
api.onError((err, c) => {
  if (err instanceof HttpError) return c.json(bad(err.message), err.status);
  if (err instanceof AiUnavailable) return c.json(bad(err.message), 501);
  console.error(err);
  return c.json(bad('Something went wrong on the server.'), 500);
});

/** Pull uploaded files out of a multipart body and store them. */
async function storeUploads(companyId: string, prefix: string, files: unknown[], samples: unknown[] = []) {
  const pages: { key: string; contentType: string; width?: number; height?: number; sample?: string }[] = [];
  // "Sample page" from the demo (no camera): stored as a marker, drawn by the app and the PDF builder.
  for (const sm of samples) if (typeof sm === 'string' && ['pod', 'ratecon', 'receipt'].includes(sm)) pages.push({ key: '', contentType: 'image/jpeg', sample: sm });
  for (const f of files) {
    if (!(f instanceof File)) continue;
    if (f.size > MAX_FILE) throw new HttpError(422, `${f.name || 'A file'} is over 15 MB.`);
    const type = f.type || 'image/jpeg';
    if (!/^image\/|application\/pdf/.test(type)) throw new HttpError(422, 'Only photos and PDFs can be uploaded.');
    const key = `${companyId}/${prefix}/${id('f')}.${extFor(type)}`;
    await putFile(key, new Uint8Array(await f.arrayBuffer()), type);
    pages.push({ key, contentType: type });
  }
  return pages;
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
  };
};

api.get('/health', (c) => c.json({ ok: true, ai: has.ai(), email: has.email(), quickbooks: has.qbo(), demo: demoEnabled() }));


/** First-run: create the company and the first office user. Needs SETUP_KEY. */
api.post('/auth/setup', async (c) => {
  const b = await c.req.json<{ setupKey: string; companyName: string; mcNumber?: string; name: string; email: string; password: string; sampleData?: boolean }>();
  if (!env.setupKey || b.setupKey !== env.setupKey) return c.json(bad('Setup key is wrong.'), 403);
  if (!b.companyName?.trim() || !b.email?.includes('@') || (b.password ?? '').length < 8) return c.json(bad('Company name, email and a password of 8+ characters are required.'), 422);
  const email = b.email.trim().toLowerCase();
  const [exists] = await sql`select 1 from users where email = ${email}`;
  if (exists) return c.json(bad('That email already has an account.'), 409);
  const companyId = id('co');
  const userId = id('u');
  await sql`insert into companies (id, name, "mcNumber", settings) values (${companyId}, ${b.companyName.trim()}, ${b.mcNumber ?? ''}, ${json(defaultSettings())}::jsonb)`;
  await sql`insert into users (id, "companyId", role, name, email, "passwordHash") values (${userId}, ${companyId}, 'office', ${b.name?.trim() || 'Office'}, ${email}, ${await hashSecret(b.password)})`;
  const sample = b.sampleData ? await seedSample(companyId) : undefined;
  return c.json({ token: await issueToken({ userId, companyId, role: 'office' }), user: { id: userId, name: b.name, role: 'office' }, sample });
});

api.post('/auth/office/login', async (c) => {
  const { email, password } = await c.req.json<{ email: string; password: string }>();
  const [u] = await sql`select * from users where email = ${(email ?? '').trim().toLowerCase()} and role = 'office' and active`;
  if (!u || !(await checkSecret(password ?? '', u.passwordHash))) return c.json(bad('Email or password is wrong.'), 401);
  return c.json({ token: await issueToken({ userId: u.id, companyId: u.companyId, role: 'office' }), user: { id: u.id, name: u.name, role: 'office' } });
});

api.post('/auth/driver/login', async (c) => {
  const { phone, pin } = await c.req.json<{ phone: string; pin: string }>();
  const [u] = await sql`select * from users where phone = ${normPhone(phone ?? '')} and role = 'driver' and active`;
  if (!u || !(await checkSecret(pin ?? '', u.passwordHash))) return c.json(bad('Phone number or PIN is wrong.'), 401);
  return c.json({ token: await issueToken({ userId: u.id, companyId: u.companyId, role: 'driver' }), user: { id: u.id, name: u.name, role: 'driver', driverId: u.id } });
});

/** Demo logins: one tap, no password, demo company only. */
api.post('/auth/demo', async (c) => {
  if (!demoEnabled()) return c.json(bad('Demo mode is off.'), 404);
  const { as } = await c.req.json<{ as: keyof typeof DEMO_USERS }>();
  const userId = DEMO_USERS[as];
  if (!userId) return c.json(bad('Unknown demo user'), 422);
  const [u] = await sql`select id, name, role from users where id = ${userId}`;
  if (!u) return c.json(bad('Demo data is missing. Reset the demo.'), 404);
  return c.json({ token: await issueToken({ userId, companyId: DEMO_CO, role: u.role }), user: { id: u.id, name: u.name, role: u.role, driverId: u.role === 'driver' ? u.id : undefined } });
});

api.post('/auth/demo/reset', async (c) => {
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
  return new Response(f.data, { headers: { 'content-type': f.contentType, 'cache-control': 'private, max-age=3600' } });
});

/** QuickBooks sends the user back here after they approve the connection. */
api.get('/integrations/quickbooks/callback', async (c) => {
  const companyId = qbo.verifyState(c.req.query('state') ?? '');
  const code = c.req.query('code');
  const realmId = c.req.query('realmId');
  const done = (msg: string) =>
    c.html(`<!doctype html><meta name=viewport content="width=device-width"><body style="font:17px system-ui;padding:40px;text-align:center"><h2>${escapeHtml(msg)}</h2><p>You can close this window and go back to HaulBook.</p></body>`);
  if (!companyId || !code || !realmId) return done('QuickBooks connection failed');
  try {
    await qbo.exchangeCode(companyId, code, realmId);
    return done('QuickBooks is connected');
  } catch (e) {
    console.error(e);
    return done('QuickBooks connection failed');
  }
});

/** Scheduled jobs. Call with header x-cron-secret (a Railway cron function does this). */
api.post('/cron/:job', async (c) => {
  if (!env.cronSecret || c.req.header('x-cron-secret') !== env.cronSecret) return c.json(bad('Forbidden'), 403);
  const companies = await sql`select id from companies`;
  const out: Record<string, unknown> = {};
  for (const { id: cid } of companies) {
    try {
      if (c.req.param('job') === 'eod') out[cid] = await sendEod(cid);
      else if (c.req.param('job') === 'quickbooks-payments') out[cid] = await syncPayments(cid);
    } catch (e) {
      out[cid] = String(e);
    }
  }
  return c.json(out);
});

// ---------------------------------------------------------------- signed in

const app = new Hono<Env>();
app.use('*', requireAuth);

app.get('/me', async (c) => {
  const s = c.get('session');
  const [u] = await sql`select id, name, role, email, phone, truck from users where id = ${s.userId}`;
  return c.json(row(u));
});

app.post('/me/push-token', async (c) => {
  const { token } = await c.req.json<{ token: string }>();
  await sql`update users set "pushToken" = ${token || null} where id = ${c.get('session').userId}`;
  return c.json({ ok: true });
});

app.get('/snapshot', async (c) => {
  const s = c.get('session');
  return c.json(await snapshot(s.companyId, s.role, s.userId));
});

// ---- loads

const LOAD_FIELDS = ['loadNumber', 'pickupNumber', 'brokerId', 'driverId', 'pickupCity', 'pickupAt', 'deliveryCity', 'deliveryAt', 'rate', 'driverPay', 'miles', 'commodity', 'weightLbs', 'notes', 'status', 'pickedUpAt', 'deliveredAt'] as const;
const STATUSES = new Set(['booked', 'in_transit', 'delivered', 'invoiced', 'paid']);

async function notifyAssigned(companyId: string, driverId: string | undefined, load: any) {
  if (!driverId) return;
  const [d] = await sql`select "pushToken" from users where id = ${driverId} and "companyId" = ${companyId}`;
  if (d?.pushToken) await pushToDevices([{ to: d.pushToken, title: 'New load assigned', body: `${load.pickupCity} → ${load.deliveryCity}`, data: { loadId: load.id } }]);
}

app.post('/loads', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<any>();
  if (!b.loadNumber || !b.pickupCity || !b.deliveryCity || !(Number(b.rate) > 0) || !b.pickupAt || !b.deliveryAt)
    return c.json(bad('Load number, both cities, both dates and the rate are required.'), 422);
  if (b.brokerId) {
    const [br] = await sql`select 1 from brokers where id = ${b.brokerId} and "companyId" = ${s.companyId}`;
    if (!br) return c.json(bad('Broker not found'), 422);
  }
  if (b.driverId) {
    const [d] = await sql`select 1 from users where id = ${b.driverId} and "companyId" = ${s.companyId} and role = 'driver'`;
    if (!d) return c.json(bad('Driver not found'), 422);
  }
  const loadId = id('l');
  await sql`insert into loads (id, "companyId", "loadNumber", "pickupNumber", "brokerId", "driverId", "pickupCity", "pickupAt", "deliveryCity", "deliveryAt", rate, "driverPay", miles, commodity, "weightLbs", notes)
    values (${loadId}, ${s.companyId}, ${b.loadNumber}, ${b.pickupNumber ?? ''}, ${b.brokerId ?? null}, ${b.driverId ?? null}, ${b.pickupCity}, ${b.pickupAt}, ${b.deliveryCity}, ${b.deliveryAt}, ${Number(b.rate)}, ${b.driverPay ?? null}, ${b.miles ?? null}, ${b.commodity ?? null}, ${b.weightLbs ?? null}, ${b.notes ?? null})`;
  // Pages already uploaded for AI reading can be attached as the rate confirmation.
  const keys: string[] = (b.rateConKeys ?? []).filter((k: string) => typeof k === 'string' && (k.startsWith(`${s.companyId}/`) || k.startsWith('sample:')));
  if (keys.length) {
    const pg = keys.map((key) => (key.startsWith('sample:') ? { key: '', sample: key.slice(7) } : { key }));
    await sql`insert into documents (id, "companyId", "loadId", type, pages, "uploadedBy", "reviewStatus") values (${id('doc')}, ${s.companyId}, ${loadId}, 'rate_con', ${json(pg)}::jsonb, 'office', 'accepted')`;
  }
  const load = await loadFor(s.companyId, loadId);
  await notifyAssigned(s.companyId, b.driverId, load);
  return c.json(load, 201);
});

app.patch('/loads/:id', async (c) => {
  const s = c.get('session');
  const load = await loadFor(s.companyId, c.req.param('id')!);
  const b = await c.req.json<any>();
  let patch: Record<string, unknown> = {};
  if (s.role === 'driver') {
    if (load.driverId !== s.userId) return c.json(bad('Not your load'), 403);
    // Drivers can only move their load forward: picked up, then delivered.
    if (b.status === 'in_transit' && load.status === 'booked') patch = { status: 'in_transit', pickedUpAt: new Date().toISOString() };
    else if (b.status === 'delivered' && load.status === 'in_transit') patch = { status: 'delivered', deliveredAt: new Date().toISOString() };
    else return c.json(bad('That status change is not allowed.'), 422);
  } else {
    for (const k of LOAD_FIELDS) if (k in b) patch[k] = b[k] === '' && (k === 'driverId' || k === 'brokerId') ? null : b[k];
    if (patch.status && !STATUSES.has(patch.status as string)) return c.json(bad('Unknown status'), 422);
    if (patch.driverId) {
      const [d] = await sql`select 1 from users where id = ${patch.driverId} and "companyId" = ${s.companyId} and role = 'driver'`;
      if (!d) return c.json(bad('Driver not found'), 422);
    }
  }
  if (Object.keys(patch).length) await sql`update loads set ${sql(patch)} where id = ${load.id}`;
  if (s.role === 'office' && patch.driverId && patch.driverId !== load.driverId) await notifyAssigned(s.companyId, patch.driverId as string, load);
  return c.json(await loadFor(s.companyId, load.id));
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
async function saveDocument(s: { companyId: string; userId: string; role: 'office' | 'driver' }, opts: { loadId: string | null; type: string; files: unknown[]; samples?: unknown[]; ocrText?: string; matchedBy?: string | null }) {
  if (!DOC_TYPES.has(opts.type)) throw new HttpError(422, 'Unknown document type');
  const pages = await storeUploads(s.companyId, opts.loadId ? `loads/${opts.loadId}` : 'inbox', opts.files, opts.samples);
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

  // AI check on proof of delivery, before saving, so the office sees the result straight away.
  let check: unknown = null;
  if (opts.type === 'pod' && has.ai() && pages.every((p) => !p.sample)) {
    try {
      const files = await Promise.all(pages.map(async (p) => ({ data: (await getFile(p.key))!.data, contentType: p.contentType })));
      const r = await checkPod(files);
      check = { legible: r.legible && r.isDeliveryDocument, signed: r.signed, note: r.isDeliveryDocument ? r.note : 'This does not look like a delivery receipt' };
    } catch (e) {
      console.error('POD check failed', e);
    }
  }
  // A new scan of the POD or rate con replaces the old one on that load.
  if (loadId && (opts.type === 'pod' || opts.type === 'rate_con')) await sql`delete from documents where "loadId" = ${loadId} and type = ${opts.type}`;
  const docId = id('doc');
  await sql`insert into documents (id, "companyId", "loadId", type, pages, "uploadedBy", "uploadedById", "check", "ocrText", fields, "matchedBy")
    values (${docId}, ${s.companyId}, ${loadId}, ${opts.type}, ${json(pages)}::jsonb, ${s.role}, ${s.userId}, ${check ? json(check) : null}::jsonb, ${ocrText || null}, ${json(fields)}::jsonb, ${matchedBy})`;
  const [d] = await sql`select * from documents where id = ${docId}`;
  return docOut(row(d));
}

app.post('/loads/:id/documents', async (c) => {
  const s = c.get('session');
  const load = await loadFor(s.companyId, c.req.param('id')!);
  if (s.role === 'driver' && load.driverId !== s.userId) return c.json(bad('Not your load'), 403);
  const body = await c.req.parseBody({ all: true });
  const doc = await saveDocument(s, { loadId: load.id, type: String(body.type ?? 'other'), files: asFiles(body.files), samples: asFiles(body.samples), ocrText: typeof body.ocrText === 'string' ? body.ocrText : '' });
  return c.json(doc, 201);
});

/** Scan anything: the server matches it to a load from the text, or it waits in the office inbox. */
app.post('/documents', async (c) => {
  const s = c.get('session');
  const body = await c.req.parseBody({ all: true });
  const doc = await saveDocument(s, { loadId: null, type: String(body.type ?? 'other'), files: asFiles(body.files), samples: asFiles(body.samples), ocrText: typeof body.ocrText === 'string' ? body.ocrText : '' });
  return c.json(doc, 201);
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
  // Only one POD / rate con per load: accepting or attaching a new one replaces the old.
  if (loadId && (type === 'pod' || type === 'rate_con') && (patch.loadId || patch.type || patch.reviewStatus === 'accepted'))
    await sql`delete from documents where "loadId" = ${loadId} and type = ${type} and id <> ${doc.id}`;
  if (patch.fields) {
    const f = patch.fields;
    delete patch.fields;
    await sql`update documents set fields = ${f}::jsonb where id = ${doc.id}`;
  }
  if (Object.keys(patch).length) await sql`update documents set ${sql(patch)} where id = ${doc.id}`;

  // Tell the driver when the office needs a new scan.
  if (patch.reviewStatus === 'rescan' && doc.uploadedById) {
    const [u] = await sql`select "pushToken" from users where id = ${doc.uploadedById}`;
    const [l] = loadId ? await sql`select "loadNumber" from loads where id = ${loadId}` : [];
    if (u?.pushToken)
      await pushToDevices([{ to: u.pushToken, title: 'Please rescan your paperwork', body: `${l ? `Load #${l.loadNumber}: ` : ''}${b.reviewNote || 'The office needs a clearer copy.'}`, data: { loadId } }]);
  }
  const [d] = await sql`select * from documents where id = ${doc.id}`;
  return c.json(docOut(row(d)));
});

app.delete('/documents/:id', officeOnly, async (c) => {
  await sql`delete from documents where id = ${c.req.param('id')} and "companyId" = ${c.get('session').companyId}`;
  return c.json({ ok: true });
});

// ---- AI: rate confirmation

app.post('/ai/rate-con', officeOnly, async (c) => {
  const s = c.get('session');
  const body = await c.req.parseBody({ all: true });
  const pages = await storeUploads(s.companyId, 'ratecons', asFiles(body.files), asFiles(body.samples));
  if (!pages.length) return c.json(bad('Upload the rate confirmation first.'), 422);
  // The demo company (or a sample page) gets a sample reading when the server has no AI key, so the flow can be tried.
  const useSample = (!has.ai() && s.companyId === DEMO_CO) || pages.every((p) => p.sample);
  const r = useSample
    ? demoRateCon()
    : await readRateCon(await Promise.all(pages.map(async (p) => ({ data: (await getFile(p.key))!.data, contentType: p.contentType }))));
  // Match the broker by name or MC number, so the office doesn't create duplicates.
  const brokers = rows<any>(await sql`select id, name, mc from brokers where "companyId" = ${s.companyId}`);
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  const mc = norm(r.brokerMc);
  const broker = brokers.find((b) => (mc && norm(b.mc) === mc) || (r.brokerName && norm(b.name) === norm(r.brokerName)));
  return c.json({
    fields: {
      loadNumber: r.loadNumber, pickupNumber: r.pickupNumber, brokerId: broker?.id, brokerName: r.brokerName, brokerEmail: r.brokerEmail, brokerMc: r.brokerMc,
      pickupCity: r.pickupCity, pickupAt: localToIso(r.pickupAt) || undefined, deliveryCity: r.deliveryCity, deliveryAt: localToIso(r.deliveryAt) || undefined,
      rate: r.rate || undefined, miles: r.miles || undefined, commodity: r.commodity || undefined, weightLbs: r.weightLbs || undefined,
    },
    lowConfidence: r.lowConfidence,
    pages: pages.map((p) => (p.sample ? { uri: `sample:${p.sample}`, key: `sample:${p.sample}` } : { key: p.key, uri: fileUrl(p.key) })),
  });
});

// ---- extra charges

app.post('/loads/:id/accessorials', async (c) => {
  const s = c.get('session');
  const load = await loadFor(s.companyId, c.req.param('id')!);
  if (s.role === 'driver' && load.driverId !== s.userId) return c.json(bad('Not your load'), 403);
  const body = await c.req.parseBody({ all: true });
  const r = JSON.parse(String(body.data ?? '{}'));
  if (!ACC_TYPES.has(r.type)) return c.json(bad('Unknown extra charge type'), 422);
  const receipt = await storeUploads(s.companyId, `loads/${load.id}/receipts`, asFiles(body.files), asFiles(body.samples));
  const co = await company(s.companyId);
  const priced = priceFromRule(r, co.settings.rules[r.type as AccessorialType]);
  const accId = id('a');
  await sql`insert into accessorials (id, "companyId", "loadId", type, "arrivedAt", "departedAt", days, "amountPaid", "minutesOff", "stopCity", note, receipt, unit, quantity, "customerRate", "driverRate", "billCustomer", "payDriver")
    values (${accId}, ${s.companyId}, ${load.id}, ${r.type}, ${r.arrivedAt ?? null}, ${r.departedAt ?? null}, ${r.days ?? null}, ${r.amountPaid ?? null}, ${r.minutesOff ?? null}, ${r.stopCity ?? null}, ${r.note ?? null},
            ${receipt.length ? json(receipt) : null}::jsonb, ${priced.unit}, ${priced.quantity}, ${priced.customerRate}, ${priced.driverRate}, ${priced.billCustomer}, ${priced.payDriver})`;
  const [a] = await sql`select * from accessorials where id = ${accId}`;
  return c.json(accOut(row(a)), 201);
});

app.patch('/accessorials/:id', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<any>();
  const patch: Record<string, unknown> = {};
  for (const k of ['status', 'quantity', 'customerRate', 'driverRate', 'billCustomer', 'payDriver']) if (k in b) patch[k] = b[k];
  if (patch.status && !['pending', 'approved', 'rejected'].includes(patch.status as string)) return c.json(bad('Unknown status'), 422);
  const [a] = await sql`update accessorials set ${sql(patch)} where id = ${c.req.param('id')} and "companyId" = ${s.companyId} returning *`;
  if (!a) return c.json(bad('Not found'), 404);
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

async function packetFor(companyId: string, loadId: string, inv: any) {
  const co = await company(companyId);
  const { load, docs, broker } = await loadContext(companyId, loadId);
  const ordered = ['rate_con', 'pod', 'bol', 'lumper', 'scale'].flatMap((t) => docs.filter((d) => d.type === t));
  const pdf = await buildPacket({
    company: { name: co.name, mcNumber: co.mcNumber, factorName: co.settings.factorName },
    broker,
    load,
    invoice: { number: inv.number, lines: inv.lines, total: inv.total, date: inv.sentAt ?? new Date().toISOString() },
    docs: ordered,
  });
  const key = `${companyId}/packets/${inv.number}-${load.loadNumber.replace(/[^\w-]/g, '')}.pdf`;
  await putFile(key, pdf, 'application/pdf');
  return { key, pdf, filename: `${inv.number}_${load.loadNumber.replace(/[^\w-]/g, '')}.pdf`, load, broker };
}

app.post('/loads/:id/invoice/draft', officeOnly, async (c) => c.json(await draftInvoice(c.get('session').companyId, c.req.param('id')!)));

/** Build the packet PDF (draft or sent) and return a link to it. */
app.post('/loads/:id/packet', officeOnly, async (c) => {
  const s = c.get('session');
  const loadId = c.req.param('id')!;
  const [sent] = await sql`select * from invoices where "loadId" = ${loadId} and status <> 'draft' order by "createdAt" desc limit 1`;
  const inv = sent ? row<any>(sent) : await draftInvoice(s.companyId, loadId);
  const { key } = await packetFor(s.companyId, loadId, inv);
  return c.json({ url: fileUrl(key, 1800), number: inv.number });
});

app.post('/packets/send', officeOnly, async (c) => {
  const s = c.get('session');
  const { loadIds } = await c.req.json<{ loadIds: string[] }>();
  if (!loadIds?.length) return c.json(bad('Pick at least one load.'), 422);
  const co = await company(s.companyId);
  const method: 'email' | 'ftp' = co.settings.factorMethod;
  let ftp: FtpConfig | null = null;
  if (method === 'ftp') {
    const [r] = await sql`select data from integrations where "companyId" = ${s.companyId} and provider = 'factor_ftp'`;
    ftp = r ? (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) : null;
    if (!ftp) return c.json(bad('Add your factor FTP details in Settings first.'), 422);
  } else if (!co.settings.factorEmail) return c.json(bad("Add your factor's email address in Settings first."), 422);
  else if (!has.email() && s.companyId !== DEMO_CO) return c.json(bad('Email sending is not set up on the server (RESEND_API_KEY).'), 501);

  // Check every load is ready before sending anything.
  const problems: string[] = [];
  for (const lid of loadIds) {
    const { load, docs, accs } = await loadContext(s.companyId, lid);
    const b = blockers(load, docs, accs);
    if (b.length) problems.push(`#${load.loadNumber}: ${b.join(', ')}`);
  }
  if (problems.length) return c.json(bad(`Not ready: ${problems.join('; ')}`), 422);

  const attachments: Attachment[] = [];
  const sent: any[] = [];
  const csv = ['invoice_number,load_number,broker,broker_mc,amount,pickup_city,delivery_city,delivered'];
  for (const lid of loadIds) {
    const inv = await draftInvoice(s.companyId, lid);
    const p = await packetFor(s.companyId, lid, inv);
    attachments.push({ filename: p.filename, content: p.pdf });
    csv.push([inv.number, p.load.loadNumber, p.broker?.name ?? '', p.broker?.mc ?? '', inv.total.toFixed(2), p.load.pickupCity, p.load.deliveryCity, (p.load.deliveredAt ?? '').slice(0, 10)]
      .map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','));
    sent.push({ inv, load: p.load, broker: p.broker, key: p.key });
  }
  const schedule = { filename: `schedule_${new Date().toISOString().slice(0, 10)}_${Date.now().toString(36)}.csv`, content: new TextEncoder().encode(csv.join('\n')) };
  const total = sent.reduce((t, x) => t + x.inv.total, 0);

  try {
    if (s.companyId === DEMO_CO) {
      // Demo company: packets are built and stored, but nothing leaves the server.
    } else if (method === 'ftp') await uploadBatch(ftp!, [...attachments, schedule]);
    else {
      const rowsHtml = sent.map((x) => `<tr><td>${escapeHtml(x.inv.number)}</td><td>#${escapeHtml(x.load.loadNumber)}</td><td>${escapeHtml(x.broker?.name ?? '')}</td><td style="text-align:right">$${x.inv.total.toFixed(2)}</td></tr>`).join('');
      await sendEmail(
        [co.settings.factorEmail],
        `${co.name} (${co.mcNumber}) - ${sent.length} invoice${sent.length === 1 ? '' : 's'} for purchase - $${total.toFixed(2)}`,
        `<p>Please find attached ${sent.length} invoice packet${sent.length === 1 ? '' : 's'} for purchase. Each PDF has the invoice, rate confirmation and signed proof of delivery.</p><table cellpadding="6" style="border-collapse:collapse">${rowsHtml}</table><p><b>Total $${total.toFixed(2)}</b></p><p>${escapeHtml(co.name)}<br>${escapeHtml(co.mcNumber)}</p>`,
        [...attachments, schedule],
      );
    }
  } catch (e) {
    await sql`insert into submissions (id, "companyId", method, "invoiceIds", ok, detail) values (${id('sub')}, ${s.companyId}, ${method}, ${json(sent.map((x) => x.inv.id))}::jsonb, false, ${String(e)})`;
    return c.json(bad(`Could not send to ${co.settings.factorName}: ${(e as Error).message}`), 502);
  }

  const now = new Date().toISOString();
  const qboOn = !!(await qbo.load(s.companyId));
  for (const x of sent) {
    let quickbooks = 'not_connected';
    let qboId: string | null = null;
    if (qboOn && x.broker) {
      try {
        const customerId = await qbo.ensureCustomer(s.companyId, x.broker);
        if (!x.broker.qboCustomerId) await sql`update brokers set "qboCustomerId" = ${customerId} where id = ${x.broker.id}`;
        qboId = await qbo.pushInvoice(s.companyId, { number: x.inv.number, lines: x.inv.lines, date: now }, customerId, x.broker.email || undefined);
        quickbooks = 'synced';
      } catch (e) {
        console.error('QuickBooks push failed', e);
        quickbooks = 'error';
      }
    }
    await sql`update invoices set status = 'sent', "sentAt" = ${now}, "sentVia" = ${method}, quickbooks = ${quickbooks}, "qboId" = ${qboId}, "packetKey" = ${x.key} where id = ${x.inv.id}`;
    await sql`update loads set status = 'invoiced' where id = ${x.load.id}`;
  }
  await sql`insert into submissions (id, "companyId", method, "invoiceIds", ok) values (${id('sub')}, ${s.companyId}, ${method}, ${json(sent.map((x) => x.inv.id))}::jsonb, true)`;
  const out = await sql`select id, number, "loadId", lines, total, status, "sentAt", "sentVia", quickbooks from invoices where id in ${sql(sent.map((x) => x.inv.id))}`;
  return c.json(rows(out));
});

app.post('/invoices/:id/paid', officeOnly, async (c) => {
  const s = c.get('session');
  const [inv] = await sql`update invoices set status = 'paid', "paidAt" = now() where id = ${c.req.param('id')} and "companyId" = ${s.companyId} returning *`;
  if (!inv) return c.json(bad('Not found'), 404);
  await sql`update loads set status = 'paid' where id = ${inv.loadId}`;
  return c.json(row(inv));
});

// ---- settings, people, brokers

app.patch('/settings', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<any>();
  const co = await company(s.companyId);
  const next = { ...co.settings };
  for (const k of ['factorName', 'factorMethod', 'factorEmail', 'requireApproval', 'rules', 'officeEmails']) if (k in b) next[k] = b[k];
  if (!['email', 'ftp'].includes(next.factorMethod)) return c.json(bad('Factor method must be email or ftp'), 422);
  await sql`update companies set settings = ${json(next)}::jsonb, name = ${b.companyName ?? co.name}, "mcNumber" = ${b.mcNumber ?? co.mcNumber} where id = ${s.companyId}`;
  return c.json(await settingsOut(s.companyId));
});

app.put('/settings/factor-ftp', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<FtpConfig>();
  if (!b.host || !b.user || !b.password) return c.json(bad('Host, user and password are required.'), 422);
  const cfg: FtpConfig = { host: b.host.trim(), user: b.user.trim(), password: b.password, folder: b.folder?.trim() || '', secure: !!b.secure };
  await sql`insert into integrations ("companyId", provider, data) values (${s.companyId}, 'factor_ftp', ${json(cfg)}::jsonb)
            on conflict ("companyId", provider) do update set data = excluded.data`;
  return c.json(await settingsOut(s.companyId));
});

app.post('/drivers', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ name: string; phone: string; pin: string; truck?: string }>();
  const phone = normPhone(b.phone ?? '');
  if (!b.name?.trim() || phone.length < 10 || !/^\d{4,8}$/.test(b.pin ?? '')) return c.json(bad('Name, a 10-digit phone number and a 4–8 digit PIN are required.'), 422);
  const [dup] = await sql`select 1 from users where phone = ${phone} and role = 'driver'`;
  if (dup) return c.json(bad('A driver with that phone number already exists.'), 409);
  const uid = id('u');
  await sql`insert into users (id, "companyId", role, name, phone, "passwordHash", truck) values (${uid}, ${s.companyId}, 'driver', ${b.name.trim()}, ${phone}, ${await hashSecret(b.pin)}, ${b.truck ?? ''})`;
  return c.json({ id: uid, name: b.name.trim(), phone, truck: b.truck ?? '' }, 201);
});

app.patch('/drivers/:id', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ name?: string; phone?: string; pin?: string; truck?: string; active?: boolean }>();
  const patch: Record<string, unknown> = {};
  if (b.name) patch.name = b.name.trim();
  if (b.phone) patch.phone = normPhone(b.phone);
  if (b.truck !== undefined) patch.truck = b.truck;
  if (b.active !== undefined) patch.active = b.active;
  if (b.pin) {
    if (!/^\d{4,8}$/.test(b.pin)) return c.json(bad('PIN must be 4–8 digits'), 422);
    patch.passwordHash = await hashSecret(b.pin);
  }
  const [d] = await sql`update users set ${sql(patch)} where id = ${c.req.param('id')} and "companyId" = ${s.companyId} and role = 'driver' returning id, name, phone, truck, active`;
  if (!d) return c.json(bad('Not found'), 404);
  return c.json(row(d));
});

app.post('/brokers', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ name: string; email?: string; mc?: string }>();
  if (!b.name?.trim()) return c.json(bad('Broker name is required.'), 422);
  const bid = id('b');
  await sql`insert into brokers (id, "companyId", name, email, mc) values (${bid}, ${s.companyId}, ${b.name.trim()}, ${b.email?.trim() ?? ''}, ${b.mc?.trim() ?? ''})`;
  return c.json({ id: bid, name: b.name.trim(), email: b.email ?? '', mc: b.mc ?? '' }, 201);
});

app.patch('/brokers/:id', officeOnly, async (c) => {
  const s = c.get('session');
  const b = await c.req.json<{ name?: string; email?: string; mc?: string }>();
  const patch: Record<string, unknown> = {};
  for (const k of ['name', 'email', 'mc'] as const) if (b[k] !== undefined) patch[k] = b[k];
  const [r] = await sql`update brokers set ${sql(patch)} where id = ${c.req.param('id')} and "companyId" = ${s.companyId} returning id, name, email, mc`;
  if (!r) return c.json(bad('Not found'), 404);
  return c.json(row(r));
});

// ---- QuickBooks

app.get('/integrations/quickbooks/connect', officeOnly, (c) => {
  try {
    return c.json({ url: qbo.authorizeUrl(c.get('session').companyId) });
  } catch (e) {
    return c.json(bad((e as Error).message), 501);
  }
});
app.post('/integrations/quickbooks/disconnect', officeOnly, async (c) => {
  await qbo.disconnect(c.get('session').companyId);
  return c.json({ ok: true });
});
app.post('/integrations/quickbooks/sync', officeOnly, async (c) => c.json(await syncPayments(c.get('session').companyId)));

/** Mark invoices paid once QuickBooks shows a zero balance. */
async function syncPayments(companyId: string) {
  if (!(await qbo.load(companyId))) return { checked: 0, paid: 0 };
  const open = await sql`select id, "loadId", "qboId" from invoices where "companyId" = ${companyId} and status = 'sent' and "qboId" is not null`;
  const paid = new Set(await qbo.paidInvoiceIds(companyId, open.map((r: any) => r.qboId)));
  let n = 0;
  for (const r of open) {
    if (!paid.has(r.qboId)) continue;
    await sql`update invoices set status = 'paid', "paidAt" = now() where id = ${r.id}`;
    await sql`update loads set status = 'paid' where id = ${r.loadId}`;
    n++;
  }
  return { checked: open.length, paid: n };
}

// ---- DAT (needs a DAT One subscription with API access and credentials from DAT)

app.get('/integrations/dat/loads', officeOnly, (c) =>
  c.json(bad('DAT is not connected. It needs a DAT One plan with API access and integration credentials from DAT support.'), 501));

// ---- end of day

async function eodData(companyId: string) {
  const tz = 'America/Chicago';
  const [delivered, missing, sentToday, tomorrow] = await Promise.all([
    sql`select l.*, u.name as "driverName" from loads l left join users u on u.id = l."driverId" where l."companyId" = ${companyId} and (l."deliveredAt" at time zone ${tz})::date = (now() at time zone ${tz})::date`,
    sql`select l.id, l."loadNumber", array(select type from documents d where d."loadId" = l.id) as types from loads l where l."companyId" = ${companyId} and l.status = 'delivered'`,
    sql`select number, total from invoices where "companyId" = ${companyId} and ("sentAt" at time zone ${tz})::date = (now() at time zone ${tz})::date`,
    sql`select l."loadNumber", l."pickupCity", l."pickupAt", u.name as "driverName" from loads l left join users u on u.id = l."driverId" where l."companyId" = ${companyId} and (l."pickupAt" at time zone ${tz})::date = (now() at time zone ${tz})::date + 1 order by l."pickupAt"`,
  ]);
  return {
    delivered: rows<any>(delivered),
    missingPaperwork: rows<any>(missing).filter((m) => !m.types?.includes('pod') || !m.types?.includes('rate_con')).map((m) => ({ id: m.id, loadNumber: m.loadNumber, missing: ['rate_con', 'pod'].filter((t) => !m.types?.includes(t)) })),
    invoicesSent: rows<any>(sentToday),
    tomorrowPickups: rows<any>(tomorrow),
  };
}

app.get('/reports/eod', officeOnly, async (c) => c.json(await eodData(c.get('session').companyId)));

async function sendEod(companyId: string) {
  const co = await company(companyId);
  const to: string[] = co.settings.officeEmails?.length ? co.settings.officeEmails : (await sql`select email from users where "companyId" = ${companyId} and role = 'office' and active and email is not null`).map((r: any) => r.email);
  if (!to.length || !has.email()) return { skipped: true };
  const d = await eodData(companyId);
  const li = (items: string[], empty: string) => (items.length ? `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>` : `<p style="color:#888">${empty}</p>`);
  const html = `<h2>${escapeHtml(co.name)}: end of day</h2>
  <h3>Delivered today (${d.delivered.length})</h3>${li(d.delivered.map((l) => `#${l.loadNumber} ${l.deliveryCity} · ${l.driverName ?? ''}`), 'None')}
  <h3>Missing paperwork (${d.missingPaperwork.length})</h3>${li(d.missingPaperwork.map((m) => `#${m.loadNumber}: missing ${m.missing.join(', ').replace('rate_con', 'rate confirmation').replace('pod', 'POD')}`), 'All paperwork in')}
  <h3>Invoices sent today (${d.invoicesSent.length})</h3>${li(d.invoicesSent.map((i) => `${i.number} $${Number(i.total).toFixed(2)}`), 'None')}
  <h3>Tomorrow's pickups (${d.tomorrowPickups.length})</h3>${li(d.tomorrowPickups.map((l) => `#${l.loadNumber} ${l.pickupCity} · ${l.driverName ?? 'No driver'}`), 'None')}`;
  await sendEmail(to, `End of day: ${d.delivered.length} delivered, ${d.missingPaperwork.length} missing paperwork`, html);
  return { sent: to.length };
}

api.route('/', app);
