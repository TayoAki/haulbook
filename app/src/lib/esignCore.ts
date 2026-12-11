// E-signed POD on the driver's phone (plan 06): the pure part. Builds the signature record the API checks
// (page and stroke hashes, GPS, consent) and decides when the option is offered. No React Native imports,
// so it is tested with bun from api/test/app-esign.test.ts; the phone wires in expo-crypto and expo-location.
// The same flow signs the bill of lading at pickup: the shipper signs, with pieces / pallets / weight / seal # and
// "shipper load and count" (type 'bol').
import type { DocPage } from '../types';

export type StrokePoint = { x: number; y: number; t: number };
export type Gps = { lat: number; lng: number; accuracyM: number; at: string };

/** The delivery receipt made from the load when there's no paper. No rate on it. */
export interface Receipt {
  carrier: string;
  loadNumber: string;
  pickupNumber: string;
  from: string;
  to: string;
  commodity?: string;
  weightLbs?: number;
}

/** What the shipper confirms on the BOL at pickup. Same shape as the API's BolFields (api/src/podstamp.ts). */
export interface BolFields {
  pieces?: number;
  pallets?: number;
  weightLbs?: number;
  sealNumber?: string;
  shipperLoadCount?: boolean;
}

export type EsignDocType = 'pod' | 'bol';

/** Same strings as the API (api/src/podstamp.ts): the hashes must match byte for byte. */
export const strokesCanon = (strokes: StrokePoint[][]) => JSON.stringify(strokes.map((s) => s.map((p) => [p.x, p.y, p.t])));
export const receiptCanon = (r: Receipt) => JSON.stringify([r.carrier, r.loadNumber, r.pickupNumber, r.from, r.to, r.commodity ?? '', r.weightLbs ?? null]);

/** Consent shown to the receiver. Wording to be approved by counsel before go-live (plan 06, human step 3). */
export const CONSENT = {
  en: 'I agree to sign this delivery receipt electronically. My signature, printed name, the time and this phone\'s location are kept as the record of delivery.',
  es: 'Acepto firmar este recibo de entrega de forma electrónica. Mi firma, mi nombre, la hora y la ubicación de este teléfono se guardan como registro de la entrega.',
} as const;

/** Consent shown to the shipper on a BOL at pickup. Wording to be approved by counsel too. */
export const CONSENT_BOL = {
  en: 'I agree to sign this bill of lading electronically. My signature, printed name, the time and this phone\'s location are kept as the record of the pickup.',
  es: 'Acepto firmar este conocimiento de embarque de forma electrónica. Mi firma, mi nombre, la hora y la ubicación de este teléfono se guardan como registro de la recogida.',
} as const;

export const consentFor = (type: EsignDocType, lang: 'en' | 'es') => (type === 'bol' ? CONSENT_BOL : CONSENT)[lang];

/** E-signed BOL follows the POD setting until the owner sets it on its own (settings.esignBol). */
export const esignBolOn = (s: { esignPod?: boolean; esignBol?: boolean } | undefined) => (typeof s?.esignBol === 'boolean' ? s.esignBol : !!s?.esignPod);

/** Clean the BOL fields the shipper typed: whole numbers only, empty fields dropped. */
export function cleanBol(b: { pieces?: string | number; pallets?: string | number; weightLbs?: string | number; sealNumber?: string; shipperLoadCount?: boolean }): BolFields {
  const n = (v: string | number | undefined) => {
    const x = typeof v === 'number' ? v : Number(String(v ?? '').replace(/[,\s]/g, ''));
    return String(v ?? '').toString().trim() !== '' && Number.isFinite(x) && x >= 0 ? Math.round(x) : undefined;
  };
  const out: BolFields = { pieces: n(b.pieces), pallets: n(b.pallets), weightLbs: n(b.weightLbs), sealNumber: b.sealNumber?.trim().slice(0, 40) || undefined, shipperLoadCount: b.shipperLoadCount || undefined };
  for (const k of Object.keys(out) as (keyof BolFields)[]) if (out[k] === undefined) delete out[k];
  return out;
}

export function receiptFromLoad(load: { loadNumber: string; pickupNumber?: string; pickupCity: string; deliveryCity: string; commodity?: string; weightLbs?: number }, carrier: string): Receipt {
  return {
    carrier,
    loadNumber: load.loadNumber ?? '',
    pickupNumber: load.pickupNumber ?? '',
    from: load.pickupCity ?? '',
    to: load.deliveryCity ?? '',
    commodity: load.commodity || undefined,
    weightLbs: load.weightLbs || undefined,
  };
}

/**
 * "Receiver signs on this phone" (POD) / "Shipper signs on this phone" (BOL) shows only for a driver on the installed app,
 * with the company setting on and a broker that takes e-signed paperwork (the broker's "needs paper" flag covers both).
 */
export function canOfferEsign(o: { role?: string; platform: string; type: string; esignPod?: boolean; esignBol?: boolean; brokerNeedsPaper?: boolean; hasLoad: boolean }) {
  const on = o.type === 'pod' ? !!o.esignPod : o.type === 'bol' ? esignBolOn(o) : false;
  return o.role === 'driver' && o.platform !== 'web' && on && !o.brokerNeedsPaper && o.hasLoad;
}

/** What the receiver did on the phone. */
export interface Capture {
  signerName: string;
  lang: 'en' | 'es';
  shownAt: string;
  consentedAt?: string;
  signedAt: string;
  exceptions?: string;
  refused?: { reason: string };
  strokes: StrokePoint[][];
  padAspect: number;
  receipt?: Receipt;
  /** BOL only. */
  bol?: BolFields;
}

export interface EsignPayload {
  signerName: string;
  consentText: string;
  consentLang: 'en' | 'es';
  consentedAt?: string;
  shownAt: string;
  signedAt: string;
  tz: string;
  gps?: Gps;
  exceptions?: string;
  refused?: { reason: string };
  strokes: StrokePoint[][];
  padAspect: number;
  receipt?: Receipt;
  bol?: BolFields;
  pagesSha256: string[];
  strokesSha256: string;
  appVersion: string;
  deviceId: string;
}

export interface EsignDeps {
  sha256Hex(data: string | Uint8Array): Promise<string>;
  /** Bytes of a scanned page, exactly as they will be uploaded. */
  readPage(uri: string): Promise<Uint8Array>;
  /** One foreground GPS fix; null when location is off or denied (the server flags no_gps). */
  gps(): Promise<Gps | null>;
  appVersion: string;
  deviceId: string;
  tz: string;
}

/** Round strokes so the JSON the phone hashes is the JSON the server gets. */
export const roundStrokes = (strokes: StrokePoint[][]) =>
  strokes.filter((s) => s.length).map((s) => s.map((p) => ({ x: Math.round(Math.min(1, Math.max(0, p.x)) * 10000) / 10000, y: Math.round(Math.min(1, Math.max(0, p.y)) * 10000) / 10000, t: Math.max(0, Math.round(p.t)) })));

/** The signature record: hashes of every page (or of the receipt) and of the strokes, the GPS fix, consent. */
export async function buildEsign(deps: EsignDeps, c: Capture, pages: DocPage[], type: EsignDocType = 'pod'): Promise<EsignPayload> {
  const strokes = c.refused ? [] : roundStrokes(c.strokes);
  const pagesSha256 = c.receipt
    ? [await deps.sha256Hex(receiptCanon(c.receipt))]
    : await Promise.all(pages.map(async (p) => deps.sha256Hex(await deps.readPage(p.uri))));
  const gps = await deps.gps().catch(() => null);
  return {
    signerName: c.signerName.trim(),
    consentText: consentFor(type, c.lang),
    consentLang: c.lang,
    consentedAt: c.refused ? undefined : c.consentedAt,
    shownAt: c.shownAt,
    signedAt: c.signedAt,
    tz: deps.tz,
    ...(gps ? { gps } : {}),
    exceptions: c.exceptions?.trim() || undefined,
    refused: c.refused,
    strokes,
    padAspect: Math.round(c.padAspect * 1000) / 1000,
    receipt: c.receipt,
    ...(type === 'bol' && c.bol && Object.keys(c.bol).length ? { bol: c.bol } : {}),
    pagesSha256,
    strokesSha256: await deps.sha256Hex(strokesCanon(strokes)),
    appVersion: deps.appVersion,
    deviceId: deps.deviceId,
  };
}

/** The multipart `esign` part. The phone's clock at send time goes with every try, so the server can tell offline time from a wrong clock. */
export const esignPart = (p: EsignPayload, now = new Date()) => JSON.stringify({ ...p, uploadClock: now.toISOString() });

/** Try now; with no signal, save one outbox job under the same key so a late success can't duplicate. */
export async function sendOrQueue<R, J>(
  send: (key: string) => Promise<R>,
  job: (key: string) => J,
  deps: { newKey(): string; enqueue(job: J): Promise<void>; isOffline(e: unknown): boolean },
): Promise<R | { queued: true }> {
  const key = deps.newKey();
  try {
    return await send(key);
  } catch (e) {
    if (!deps.isOffline(e)) throw e;
    await deps.enqueue(job(key));
    return { queued: true };
  }
}
