// E-signed POD (plan 06): intake of a POD signed on the driver's phone, the append-only signature event log,
// the stamped POD document and the office's views of it. The paper-scan POD path is unchanged when no e-sign part is sent.
// Off unless the company turns on settings.esignPod (after checking with its factor and brokers).
// The same flow signs the bill of lading at pickup (signerRole 'shipper'): gated by settings.esignBol, which
// follows esignPod until the owner sets it on its own (see esignAllowed).
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { id, json, row, rows, sql } from './db';
import { fileUrl, getFile, putFile } from './storage';
import { drawReceipt, receiptCanon, roleWords, sha256, stampPod, strokesCanon, type BolFields, type ESignFlag, type ESignRecord, type Receipt, type StrokePoint } from './podstamp';

/** Document types that can be e-signed on the driver's phone, and who signs each. */
export const ESIGN_TYPES = { pod: 'receiver', bol: 'shipper' } as const;
export type EsignType = keyof typeof ESIGN_TYPES;
export const isEsignType = (t: string): t is EsignType => t in ESIGN_TYPES;

/**
 * Is e-signing on for this document type? POD: settings.esignPod. BOL: settings.esignBol when the owner set it,
 * otherwise the same as esignPod (one switch covers both until the owner separates them).
 */
export function esignAllowed(settings: any, type: string) {
  if (type === 'pod') return settings?.esignPod === true;
  if (type === 'bol') return typeof settings?.esignBol === 'boolean' ? settings.esignBol : settings?.esignPod === true;
  return false;
}

export class EsignError extends Error {
  constructor(public status: 403 | 404 | 409 | 422, msg: string) {
    super(msg);
  }
}

/** Phone clock vs server clock beyond this = clock_skew. */
export const SKEW_MS = 5 * 60_000;
export const EVENT_KINDS = ['shown', 'consented', 'signed', 'refused', 'uploaded', 'stamped', 'viewed', 'sent_in_packet', 'rejected'] as const;
type EventKind = (typeof EVENT_KINDS)[number];

const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
const iso = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v));
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);

/** What the phone sends in the multipart `esign` part (JSON). */
interface ESignIn {
  signerName: string;
  consentText: string;
  consentLang: 'en' | 'es';
  consentedAt?: string;
  shownAt?: string;
  signedAt: string;
  uploadClock?: string;
  tz: string;
  gps?: ESignRecord['gps'];
  exceptions?: string;
  refused?: { reason: string };
  strokes: StrokePoint[][];
  padAspect?: number;
  receipt?: Receipt;
  bol?: BolFields;
  pagesSha256: string[];
  strokesSha256: string;
  appVersion: string;
  deviceId: string;
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e7 ? Math.round(v) : undefined);
function parseBol(v: unknown): BolFields | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const b = v as any;
  const out: BolFields = { pieces: count(b.pieces), pallets: count(b.pallets), weightLbs: count(b.weightLbs), sealNumber: str(b.sealNumber, 40) || undefined, shipperLoadCount: b.shipperLoadCount === true || undefined };
  for (const k of Object.keys(out) as (keyof BolFields)[]) if (out[k] === undefined) delete out[k];
  return out;
}

export function parseEsign(raw: unknown, role: 'receiver' | 'shipper' = 'receiver'): ESignIn {
  let b: any;
  try {
    b = parse(raw);
  } catch {
    throw new EsignError(422, 'The signature record could not be read.');
  }
  if (!b || typeof b !== 'object') throw new EsignError(422, 'The signature record could not be read.');
  const signerName = str(b.signerName, 80);
  if (!signerName) throw new EsignError(422, `The ${role}'s printed name is required.`);
  if (!iso(b.signedAt)) throw new EsignError(422, 'The signature has no time.');
  const refused = b.refused && typeof b.refused === 'object' ? { reason: str(b.refused.reason, 300) || 'No reason given' } : undefined;
  const strokes: StrokePoint[][] = Array.isArray(b.strokes)
    ? b.strokes.slice(0, 200).map((s: unknown) => (Array.isArray(s) ? s.slice(0, 2000).filter((p: any) => num(p?.x) && num(p?.y) && num(p?.t)).map((p: any) => ({ x: p.x, y: p.y, t: p.t })) : [])).filter((s: StrokePoint[]) => s.length)
    : [];
  if (!refused) {
    if (!strokes.length) throw new EsignError(422, 'The signature is empty.');
    if (!iso(b.consentedAt)) throw new EsignError(422, `The ${role} must agree to sign electronically.`);
  }
  const g = b.gps;
  const gps = g && num(g.lat) && num(g.lng) && Math.abs(g.lat) <= 90 && Math.abs(g.lng) <= 180
    ? { lat: g.lat, lng: g.lng, accuracyM: num(g.accuracyM) ? Math.max(0, g.accuracyM) : 0, at: iso(g.at) ? g.at : b.signedAt }
    : undefined;
  const r = b.receipt;
  const receipt: Receipt | undefined = r && typeof r === 'object'
    ? { carrier: str(r.carrier, 120), loadNumber: str(r.loadNumber, 60), pickupNumber: str(r.pickupNumber, 60), from: str(r.from, 120), to: str(r.to, 120), commodity: str(r.commodity, 120) || undefined, weightLbs: num(r.weightLbs) ? r.weightLbs : undefined }
    : undefined;
  return {
    signerName,
    consentText: str(b.consentText, 1000),
    consentLang: b.consentLang === 'es' ? 'es' : 'en',
    consentedAt: iso(b.consentedAt) ? b.consentedAt : undefined,
    shownAt: iso(b.shownAt) ? b.shownAt : undefined,
    signedAt: b.signedAt,
    uploadClock: iso(b.uploadClock) ? b.uploadClock : undefined,
    tz: str(b.tz, 60) || 'UTC',
    gps,
    exceptions: str(b.exceptions, 500) || undefined,
    refused,
    strokes: refused ? [] : strokes,
    padAspect: num(b.padAspect) ? b.padAspect : undefined,
    receipt,
    bol: role === 'shipper' ? parseBol(b.bol) : undefined,
    pagesSha256: Array.isArray(b.pagesSha256) ? b.pagesSha256.slice(0, 50).map((h: unknown) => str(h, 64).toLowerCase()) : [],
    strokesSha256: str(b.strokesSha256, 64).toLowerCase(),
    appVersion: str(b.appVersion, 30) || 'unknown',
    deviceId: str(b.deviceId, 80) || 'unknown',
  };
}

/**
 * Wrong phone clock? The phone sends its clock at upload (uploadClock): the gap to the server's clock is the skew,
 * and an old signedAt with a right clock is just offline time. Without uploadClock, signedAt itself is judged.
 * A signature "after" the upload is always skew.
 */
export function clockSkewed(signedAt: string, uploadClock: string | undefined, now = Date.now()) {
  const signed = Date.parse(signedAt);
  if (!uploadClock) return Math.abs(now - signed) > SKEW_MS;
  const phone = Date.parse(uploadClock);
  return Math.abs(now - phone) > SKEW_MS || signed - phone > 60_000;
}

export const receiptFor = (load: any, carrier: string): Receipt => ({
  carrier,
  loadNumber: load.loadNumber ?? '',
  pickupNumber: load.pickupNumber ?? '',
  from: load.pickupCity ?? '',
  to: load.deliveryCity ?? '',
  commodity: load.commodity || undefined,
  weightLbs: load.weightLbs ? Number(load.weightLbs) : undefined,
});

type Session = { companyId: string; userId: string; role: 'office' | 'driver' };
type StoreUploads = (companyId: string, prefix: string, files: unknown[]) => Promise<{ key: string; contentType: string }[]>;
export type Accepted = { input: ESignIn; record: Omit<ESignRecord, 'stampedKey' | 'stampedSha256'>; pages: { key: string; contentType: string }[]; check: Record<string, unknown>; refused: boolean };

/** Check and store an e-signed POD (receiver) or BOL (shipper) upload. Throws EsignError when e-signing isn't allowed here. */
export async function accept(s: Session, o: { load: any | null; type: string; raw: unknown; files: unknown[]; settings: any; companyName: string }, storeUploads: StoreUploads): Promise<Accepted> {
  if (s.role !== 'driver') throw new EsignError(403, "Only the driver's phone collects e-signatures.");
  if (!isEsignType(o.type)) throw new EsignError(422, 'Only a POD or a bill of lading can be e-signed.');
  if (!o.load) throw new EsignError(422, 'E-signing needs a load.');
  const role = ESIGN_TYPES[o.type];
  const words = roleWords(role);
  if (!esignAllowed(o.settings, o.type)) throw new EsignError(403, `E-signed ${words.docShort} is off for this company. Scan the paper ${words.docShort}.`);
  const input = parseEsign(o.raw, role);
  const flags = new Set<ESignFlag>();
  const now = Date.now();
  const prefix = `${s.companyId}/loads/${o.load.id}`;

  let pages: { key: string; contentType: string }[];
  let actual: string[];
  if (input.receipt) {
    // No paper: the receipt the receiver saw, drawn as a page. Its hash is of the receipt's content.
    const mine = receiptFor(o.load, o.companyName);
    const { carrier: _c, ...a } = input.receipt;
    const { carrier: _m, ...b } = mine;
    if (receiptCanon({ carrier: '', ...a }) !== receiptCanon({ carrier: '', ...b })) flags.add('receipt_differs');
    const pdf = await drawReceipt(input.receipt, input.signedAt, o.settings?.timeZone || 'America/Chicago', o.type);
    const key = `${prefix}/${id('f')}.pdf`;
    await putFile(key, pdf, 'application/pdf');
    pages = [{ key, contentType: 'application/pdf' }];
    actual = [sha256(receiptCanon(input.receipt))];
  } else {
    pages = await storeUploads(s.companyId, `loads/${o.load.id}`, o.files);
    if (!pages.length) throw new EsignError(422, 'No pages uploaded');
    actual = await Promise.all(pages.map(async (p) => sha256((await getFile(p.key))!.data)));
  }
  const strokesSha256 = sha256(strokesCanon(input.strokes));
  if (actual.length !== input.pagesSha256.length || actual.some((h, i) => h !== input.pagesSha256[i])) flags.add('hash_mismatch');
  if (!input.refused && strokesSha256 !== input.strokesSha256) flags.add('hash_mismatch');
  if (clockSkewed(input.signedAt, input.uploadClock, now)) flags.add('clock_skew');
  if (!input.gps) flags.add('no_gps');

  const record: Accepted['record'] = {
    signerName: input.signerName,
    signerRole: role,
    ...(input.bol ? { bol: input.bol } : {}),
    consentText: input.consentText,
    consentLang: input.consentLang,
    consentedAt: input.consentedAt,
    shownAt: input.shownAt,
    signedAt: input.signedAt,
    receivedAt: new Date(now).toISOString(),
    uploadClock: input.uploadClock,
    tz: input.tz,
    gps: input.gps,
    exceptions: input.exceptions,
    refused: input.refused,
    strokes: input.strokes,
    padAspect: input.padAspect,
    receipt: input.receipt,
    // The server's own hashes are what the record keeps; a mismatch with the phone's is flagged.
    pagesSha256: actual,
    strokesSha256,
    handedBy: s.userId,
    appVersion: input.appVersion,
    deviceId: input.deviceId,
    flags: [...flags],
  };
  const note = input.refused
    ? `${words.Who} refused to sign: ${input.refused.reason}`
    : flags.has('hash_mismatch') ? 'E-signed, but the pages changed after signing. Check before accepting.' : undefined;
  const check = { signed: !input.refused, legible: true, by: 'esign', ...(note ? { note } : {}) };
  return { input, record, pages, check, refused: !!input.refused };
}

export async function logEvent(companyId: string, documentId: string, kind: EventKind, o: { at?: string; actorUserId?: string | null; detail?: Record<string, unknown>; loadId?: string | null } = {}) {
  await sql`insert into signature_events (id, "companyId", "documentId", "loadId", kind, at, "actorUserId", detail)
    values (${id('se')}, ${companyId}, ${documentId}, ${o.loadId ?? null}, ${kind}, ${o.at ?? new Date().toISOString()}, ${o.actorUserId ?? null}, ${json(o.detail ?? {})}::jsonb)`;
}

export async function eventsFor(companyId: string, documentId: string) {
  const r = await sql`select e.kind, e.at, e."actorUserId", e.detail, e."createdAt", u.name as "actorName", u.role as "actorRole"
    from signature_events e left join users u on u.id = e."actorUserId"
    where e."companyId" = ${companyId} and e."documentId" = ${documentId} order by e.at, e."createdAt"`;
  return rows<any>(r).map((e) => ({ ...e, detail: parse(e.detail) ?? {} }));
}

/** After the document row exists: the event log from the phone, then the stamped POD document. */
export async function record(s: Session, docId: string, load: any, a: Accepted, co: { name: string; settings: any }) {
  const phone = { actorUserId: s.userId, loadId: load.id, detail: { clock: 'phone' } };
  if (a.input.shownAt) await logEvent(s.companyId, docId, 'shown', { ...phone, at: a.input.shownAt });
  if (a.input.consentedAt) await logEvent(s.companyId, docId, 'consented', { ...phone, at: a.input.consentedAt, detail: { clock: 'phone', lang: a.input.consentLang } });
  await logEvent(s.companyId, docId, a.refused ? 'refused' : 'signed', { ...phone, at: a.input.signedAt, detail: { clock: 'phone', gps: a.input.gps ?? null, ...(a.refused ? { reason: a.input.refused!.reason } : {}) } });
  await logEvent(s.companyId, docId, 'uploaded', { actorUserId: s.userId, loadId: load.id, at: a.record.receivedAt, detail: { clock: 'server', flags: a.record.flags } });
  await stampAndStore(s.companyId, docId, load, a.record, a.pages, co);
}

async function stampAndStore(companyId: string, docId: string, load: any, rec: Accepted['record'], pages: { key: string; contentType: string }[], co: { name: string; settings: any }) {
  const [driver] = await sql`select name from users where id = ${rec.handedBy}`;
  const files = await Promise.all(pages.map(async (p) => {
    const f = await getFile(p.key);
    return { data: f?.data ?? new Uint8Array(), contentType: f?.contentType || p.contentType };
  }));
  const events = (await eventsFor(companyId, docId)).map((e) => ({ kind: e.kind, at: e.at, actor: e.actorName }));
  const ctx = { docId, load, company: { name: co.name, timeZone: co.settings?.timeZone || 'America/Chicago' }, driverName: driver?.name ?? 'Driver', events };
  const full = { ...rec, stampedKey: '', stampedSha256: '' } as ESignRecord;
  const out = await stampPod({ ...ctx, pages: files, esign: full });
  const key = `${companyId}/loads/${load.id}/esign/${docId}.pdf`;
  await putFile(key, out.pdf, 'application/pdf');
  full.stampedKey = key;
  full.stampedSha256 = out.sha256;
  await sql`update documents set esign = ${json(full)}::jsonb where id = ${docId}`;
  await logEvent(companyId, docId, 'stamped', { loadId: load.id, detail: { clock: 'server', sha256: out.sha256, pages: out.pageCount } });
}

/** A new POD on a load that has an accepted e-signed POD doesn't replace it: it lands as "new" and the office picks. */
export async function keepsExistingPod(loadId: string) {
  const [r] = await sql`select 1 from documents where "loadId" = ${loadId} and type = 'pod' and esign is not null and "reviewStatus" = 'accepted' and coalesce((("check" #>> '{}')::jsonb ->> 'signed')::boolean, true)`;
  return !!r;
}

/** Before e-signed PODs are deleted (replaced or removed), the whole record goes into the event log so it is never lost. */
export async function beforeRemove(where: { loadId?: string | null; type?: string; keepId?: string; docId?: string }, actorUserId: string, why: string) {
  const docs = where.docId
    ? await sql`select * from documents where id = ${where.docId} and esign is not null`
    : where.loadId && where.type === 'pod'
      ? await sql`select * from documents where "loadId" = ${where.loadId} and type = 'pod' and esign is not null and id <> ${where.keepId ?? ''}`
      : [];
  for (const d of rows<any>(docs)) {
    await logEvent(d.companyId, d.id, 'rejected', { actorUserId, loadId: d.loadId, detail: { clock: 'server', reason: why, replacedBy: where.keepId ?? null, record: parse(d.esign), pages: parse(d.pages) } });
  }
}

/** Office review of an e-signed POD: asking for a rescan or rejecting it goes in the log. */
export async function onReview(doc: any, status: string | undefined, note: string | undefined, actorUserId: string) {
  if (!doc.esign || !status || status === doc.reviewStatus || !['rescan', 'rejected'].includes(status)) return;
  await logEvent(doc.companyId, doc.id, 'rejected', { actorUserId, loadId: doc.loadId, detail: { clock: 'server', status, note: note ?? null } });
}

/**
 * The docs that go into a load's packet: e-signed PODs use the stamped document (with its certificate page);
 * with more than one POD on the load, the accepted one wins, and a refusal never displaces a real POD.
 */
export function packetDocs<T extends { type: string; pages: any; esign?: any; reviewStatus?: string; uploadedAt?: string }>(docs: T[]): T[] {
  let pods = docs.filter((d) => d.type === 'pod');
  if (pods.length > 1) {
    const accepted = pods.filter((d) => d.reviewStatus === 'accepted');
    const signed = pods.filter((d) => !parse(d.esign)?.refused);
    pods = accepted.length ? accepted.slice(0, 1) : signed.length ? [signed.sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)))[0]] : pods.slice(0, 1);
  }
  return docs
    .filter((d) => d.type !== 'pod' || pods.includes(d))
    // A shipper's refusal to sign a BOL is for the office, not the broker's packet.
    .filter((d) => d.type !== 'bol' || !parse(d.esign)?.refused)
    .map((d) => {
      const e = parse(d.esign);
      return e?.stampedKey ? { ...d, pages: [{ key: e.stampedKey, contentType: 'application/pdf' }] } : d;
    });
}

export async function noteSent(companyId: string, docs: any[], invoiceNumber: string, actorUserId?: string) {
  for (const d of docs) if (isEsignType(d.type) && d.esign) await logEvent(companyId, d.id, 'sent_in_packet', { actorUserId, loadId: d.loadId, detail: { clock: 'server', invoice: invoiceNumber } });
}

/** The summary the app gets on every document (no strokes; the office asks for the full record). */
export function esignOut(raw: unknown) {
  const e = parse(raw) as ESignRecord | null;
  if (!e) return undefined;
  return {
    signerName: e.signerName,
    signerRole: e.signerRole ?? 'receiver',
    ...(e.bol ? { bol: e.bol } : {}),
    signedAt: e.signedAt,
    receivedAt: e.receivedAt,
    consentLang: e.consentLang,
    gps: e.gps,
    exceptions: e.exceptions,
    refused: e.refused,
    receipt: !!e.receipt,
    flags: e.flags ?? [],
    handedBy: e.handedBy,
    certificateUrl: e.stampedKey ? fileUrl(e.stampedKey) : undefined,
  };
}

export function registerEsign(app: Hono<Env>) {
  /** Office: the full e-sign record of a POD or BOL, with its event log. Opening it is logged ("viewed"). */
  app.get('/documents/:id/esign', officeOnly, async (c) => {
    const s = c.get('session');
    const [d] = await sql`select * from documents where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
    if (!d || !d.esign) return c.json({ error: 'This document was not e-signed.' }, 404);
    const doc = row<any>(d);
    const e = parse(doc.esign) as ESignRecord;
    await logEvent(s.companyId, doc.id, 'viewed', { actorUserId: s.userId, loadId: doc.loadId, detail: { clock: 'server' } });
    const [driver] = await sql`select name from users where id = ${e.handedBy}`;
    return c.json({
      ...esignOut(e),
      handedByName: driver?.name,
      consentText: e.consentText,
      consentedAt: e.consentedAt,
      tz: e.tz,
      deviceId: e.deviceId,
      appVersion: e.appVersion,
      pagesSha256: e.pagesSha256,
      strokesSha256: e.strokesSha256,
      stampedSha256: e.stampedSha256,
      strokes: e.strokes,
      padAspect: e.padAspect,
      events: await eventsFor(s.companyId, doc.id),
    });
  });

  /** Office: is this PDF a signed POD or BOL HaulBook made? (An edited copy has a different hash.) */
  app.post('/esign/verify', officeOnly, async (c) => {
    const s = c.get('session');
    const body = await c.req.parseBody();
    const f = body.file;
    if (!(f instanceof File)) return c.json({ error: 'Upload the PDF to check.' }, 422);
    const h = sha256(new Uint8Array(await f.arrayBuffer()));
    const [d] = await sql`select d.id, d."loadId", d.type, l."loadNumber" from documents d left join loads l on l.id = d."loadId"
      where d."companyId" = ${s.companyId} and (d.esign #>> '{}')::jsonb ->> 'stampedSha256' = ${h}`;
    return c.json(d ? { match: true, sha256: h, documentId: d.id, type: d.type, loadId: d.loadId, loadNumber: d.loadNumber } : { match: false, sha256: h });
  });
}
