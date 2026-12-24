// Fuel purchases (plan 12, module FuelCapture). One record per purchase, apart from the billable "fuel" extra charge
// (that one is reefer fuel the broker pays back; tractor fuel never goes on an invoice).
//   addFuel(companyId, input, ctx)          a driver's receipt scan or an office entry
//   importFuel(companyId, lines, opts)      card lines in the generic FuelInput shape: the CSV import here, and plan 16's
//                                           card feeds later. Re-importing a line is a no-op; a receipt for the same fill
//                                           (same truck, within 2 hours and 0.5 gallons) is merged with the card line.
//   parseFuelCsv(text, mapping?)            a fuel card statement CSV -> FuelInput lines (columns guessed from the header)
//   patchFuel / deleteFuel                  office review; refused inside a locked or filed IFTA quarter
import { createHash } from 'node:crypto';
import { parseCsv } from './csv';
import { id, row, rows, sql, setFields } from './db';
import { IFTA_FUELS, isJurisdiction, parseQuarter, quarterOf } from './ifta-worksheet';
import { extractFuel } from './ocr';
import { fileUrl } from './storage';
import { currentTruckId } from './trucks';

export class IftaError extends Error {
  constructor(public status: 403 | 404 | 409 | 422, message: string, public detail: Record<string, unknown> = {}) {
    super(message);
  }
}

export const FUEL_TYPES = [...IFTA_FUELS, 'reefer', 'def', 'other'] as const;
const isFuelType = (f: unknown) => typeof f === 'string' && (FUEL_TYPES as readonly string[]).includes(f);

/** The generic purchase shape. Plan 16 (fuel cards) feeds importFuel with these. */
export interface FuelInput {
  purchasedAt: string; // ISO time, or a YYYY-MM-DD date (noon local)
  jurisdiction?: string | null; // 2-letter state or province
  city?: string | null;
  gallons?: number | null;
  fuelType?: string | null; // diesel, gasoline… or reefer, def, other
  totalAmount?: number | null;
  pricePerGallon?: number | null;
  seller?: string | null;
  sellerAddress?: string | null;
  truckId?: string | null;
  /** Unit number as printed on the card statement; matched to a truck when truckId is not given. */
  truckUnit?: string | null;
  driverId?: string | null;
  loadId?: string | null;
  cardRef?: string | null; // card last 4
  externalId?: string | null; // the card company's transaction id
  taxPaid?: boolean;
  paidBy?: 'company' | 'driver';
  note?: string | null;
}

// ---------------------------------------------------------------- time zone and quarter locks

export async function companyTz(companyId: string) {
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  const s = typeof c?.settings === 'string' ? JSON.parse(c.settings) : c?.settings;
  return (s?.timeZone as string) || 'America/Chicago';
}
export const localDay = (ts: string | Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));

/** Refuse a change that would alter a locked or filed quarter. */
export async function assertOpen(companyId: string, day: string) {
  const q = quarterOf(day);
  const [r] = await sql`select status from ifta_quarters where "companyId" = ${companyId} and quarter = ${q.key}`;
  if (r && r.status !== 'open')
    throw new IftaError(409, r.status === 'filed'
      ? `${q.label} is filed. Its records can't be changed.`
      : `${q.label} is locked. Unlock it on the IFTA page to change it.`, { quarter: q.key, status: r.status });
}

// ---------------------------------------------------------------- shape and checks

const NUM = ['gallons', 'totalAmount', 'pricePerGallon'] as const;
export function fuelOut(r: any) {
  const f = row<any>(r);
  for (const k of NUM) if (f[k] !== undefined) f[k] = Number(f[k]);
  if (typeof f.receipt === 'string') f.receipt = JSON.parse(f.receipt);
  f.receipt = (f.receipt ?? []).map((p: any) => (p.sample ? { uri: `sample:${p.sample}`, key: `sample:${p.sample}` } : { key: p.key, uri: fileUrl(p.key) }));
  delete f.ocrText;
  f.missing = missingFields(f);
  return f;
}

/** What blocks confirming a purchase, by field name. */
export function missingFields(f: { gallons?: unknown; jurisdiction?: unknown; truckId?: unknown; fuelType?: unknown; purchasedAt?: unknown }) {
  const m: string[] = [];
  if (!(Number(f.gallons) > 0)) m.push('gallons');
  if (!f.jurisdiction) m.push('state');
  if (!f.truckId) m.push('truck');
  if (!f.fuelType) m.push('fuel type');
  if (!f.purchasedAt) m.push('date');
  return m;
}

/** "2026-09-14T14:32" (no zone, as printed on a receipt or a card statement) in a time zone -> ISO UTC. */
export function zonedIso(local: string, tz: string) {
  const asUtc = Date.parse(`${local.length === 16 ? `${local}:00` : local}Z`);
  if (Number.isNaN(asUtc)) return null;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(asUtc));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const offset = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - asUtc;
  return new Date(asUtc - offset).toISOString();
}

function cleanTime(v: unknown, tz: string, what = 'Date') {
  const s = String(v ?? '').trim();
  const local = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T12:00:00` : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s) ? s : null;
  const t = local ? Date.parse(zonedIso(local, tz) ?? '') : Date.parse(s);
  if (!s || Number.isNaN(t)) throw new IftaError(422, `${what} is not a date.`);
  if (t > Date.now() + 2 * 864e5) throw new IftaError(422, `${what} is in the future.`);
  return new Date(t).toISOString();
}

/** Validate the editable fields (only those present). Throws with a message that names the field. */
export function cleanFuel(b: any, tz = 'America/Chicago'): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const numOr = (k: string, lo: number, hi: number, what: string) => {
    if (!(k in b)) return;
    if (b[k] === null || b[k] === '') { out[k] = null; return; }
    const n = Number(b[k]);
    if (!Number.isFinite(n) || n < lo || n > hi) throw new IftaError(422, `${what} must be a number between ${lo} and ${hi}.`);
    out[k] = n;
  };
  numOr('gallons', 0.001, 2000, 'Gallons');
  numOr('totalAmount', 0, 50000, 'Total');
  numOr('pricePerGallon', 0, 50, 'Price per gallon');
  if ('purchasedAt' in b) out.purchasedAt = cleanTime(b.purchasedAt, tz);
  if ('jurisdiction' in b) {
    const j = String(b.jurisdiction ?? '').trim().toUpperCase();
    if (j && !isJurisdiction(j)) throw new IftaError(422, `State "${b.jurisdiction}" is not a US state, Canadian province or MX.`);
    out.jurisdiction = j || null;
  }
  if ('fuelType' in b) {
    if (b.fuelType && !isFuelType(b.fuelType)) throw new IftaError(422, 'Unknown fuel type.');
    out.fuelType = b.fuelType || null;
  }
  for (const k of ['seller', 'sellerAddress', 'city', 'note', 'cardRef'] as const) if (k in b) out[k] = b[k] === null ? null : String(b[k]).trim().slice(0, 300) || null;
  if ('taxPaid' in b) out.taxPaid = !!b.taxPaid;
  if ('paidBy' in b) {
    if (!['company', 'driver'].includes(b.paidBy)) throw new IftaError(422, 'Paid by must be company or driver.');
    out.paidBy = b.paidBy;
  }
  return out;
}

async function truckOk(companyId: string, truckId: unknown) {
  if (truckId === null || truckId === undefined || truckId === '') return null;
  const [t] = await sql`select id from trucks where id = ${String(truckId)} and "companyId" = ${companyId}`;
  if (!t) throw new IftaError(422, 'Truck not found.');
  return t.id as string;
}
async function truckByUnit(companyId: string, unit: unknown) {
  const u = String(unit ?? '').trim();
  if (!u) return null;
  const [t] = await sql`select id from trucks where "companyId" = ${companyId} and active and (lower(unit) = lower(${u}) or lower(unit) = lower(${`Truck ${u}`}) or regexp_replace(lower(unit), '[^0-9a-z]', '', 'g') = regexp_replace(lower(${u}), '[^0-9a-z]', '', 'g'))`;
  return (t?.id as string) ?? null;
}

// ---------------------------------------------------------------- add (receipt scan, typed)

export interface AddCtx {
  source: 'scan' | 'typed';
  role: 'office' | 'driver';
  userId: string;
  /** Idempotency key from the app: a retried send returns the first purchase. */
  key?: string;
  receipt?: { key: string; contentType: string; sample?: string }[];
  /** Stores the uploaded receipt pages; called after the checks pass. */
  storeReceipt?: () => Promise<{ key: string; contentType: string; sample?: string }[]>;
  ocrText?: string;
}

/** A receipt scan or an office entry. Blank fields are filled from the OCR text. Drivers' entries wait for the office. */
export async function addFuel(companyId: string, b: any, ctx: AddCtx) {
  const extId = ctx.key ? `${ctx.userId}:${ctx.key}`.slice(0, 160) : null;
  if (extId) {
    const [hit] = await sql`select * from fuel_purchases where "companyId" = ${companyId} and provider = 'app' and "externalId" = ${extId}`;
    if (hit) return { purchase: fuelOut(hit), replay: true };
  }
  const ocr = ctx.ocrText ? extractFuel(ctx.ocrText) : {};
  const merged: any = { ...b };
  const fill = (k: string, v: unknown) => { if ((merged[k] === undefined || merged[k] === null || merged[k] === '') && v !== undefined) merged[k] = v; };
  fill('gallons', ocr.gallons); fill('totalAmount', ocr.totalAmount); fill('pricePerGallon', ocr.pricePerGallon);
  fill('jurisdiction', ocr.jurisdiction); fill('fuelType', ocr.fuelType); fill('seller', ocr.seller); fill('sellerAddress', ocr.sellerAddress);
  if (!merged.purchasedAt) merged.purchasedAt = ocr.date ? `${ocr.date}T${ocr.time ?? '12:00'}:00` : new Date().toISOString();
  const tz = await companyTz(companyId);
  const f = cleanFuel(merged, tz);
  if (ctx.role === 'driver') delete f.taxPaid;
  const driverId = ctx.role === 'driver' ? ctx.userId : (b.driverId ? String(b.driverId) : null);
  if (driverId && ctx.role === 'office') {
    const [u] = await sql`select 1 from users where id = ${driverId} and "companyId" = ${companyId} and role = 'driver'`;
    if (!u) throw new IftaError(422, 'Driver not found.');
  }
  let truckId = await truckOk(companyId, b.truckId);
  if (!truckId && ocr.unit) truckId = await truckByUnit(companyId, ocr.unit);
  if (!truckId && driverId) truckId = await currentTruck(companyId, driverId);
  let loadId: string | null = null;
  if (b.loadId) {
    const [l] = await sql`select id, "driverId", "coDriverId" from loads where id = ${String(b.loadId)} and "companyId" = ${companyId}`;
    if (!l) throw new IftaError(422, 'Load not found.');
    if (ctx.role === 'driver' && l.driverId !== ctx.userId && l.coDriverId !== ctx.userId) throw new IftaError(403, 'Not your load.');
    loadId = l.id;
  }
  await assertOpen(companyId, localDay(f.purchasedAt as string, tz));
  // Receipt files are stored only once the purchase is accepted (no orphan files from a refused send).
  const receipt = ctx.receipt ?? (ctx.storeReceipt ? await ctx.storeReceipt() : []);
  const complete = !missingFields({ ...f, truckId }).length;
  const rec = {
    id: id('fp'), companyId, truckId, driverId, loadId, source: ctx.source,
    ocrText: ctx.ocrText || null,
    provider: extId ? 'app' : null, externalId: extId,
    // A driver's scan always waits for the office. An office entry with every field is confirmed.
    status: ctx.role === 'office' && complete ? 'confirmed' : 'new',
    reviewedAt: ctx.role === 'office' && complete ? new Date().toISOString() : null,
    createdBy: ctx.userId,
    ...f,
  };
  try {
    await sql`insert into fuel_purchases ${sql(rec)}`;
    if (receipt.length) await sql`update fuel_purchases set receipt = ${JSON.stringify(receipt)}::jsonb where id = ${rec.id}`;
  } catch (e) {
    if (extId && /unique|duplicate/i.test(String((e as Error).message))) {
      const [hit] = await sql`select * from fuel_purchases where "companyId" = ${companyId} and provider = 'app' and "externalId" = ${extId}`;
      if (hit) return { purchase: fuelOut(hit), replay: true };
    }
    throw e;
  }
  const [r] = await sql`select * from fuel_purchases where id = ${rec.id}`;
  return { purchase: fuelOut(r), replay: false, read: ocr };
}

const currentTruck = (companyId: string, driverId: string) => currentTruckId(companyId, driverId);

// ---------------------------------------------------------------- card lines (CSV now, plan 16 feeds later)

const lineHash = (l: FuelInput) => createHash('sha1').update([l.cardRef ?? '', l.purchasedAt, l.gallons ?? '', l.totalAmount ?? '', l.truckUnit ?? l.truckId ?? '', l.jurisdiction ?? ''].join('|')).digest('hex').slice(0, 24);

/**
 * Import card lines. Each line: skipped if already imported (same provider + transaction id, or the same
 * card/time/gallons/amount when the file has no id); merged into a receipt for the same fill; else added.
 * Lines with everything IFTA needs are confirmed; the rest wait in the fuel inbox with what's missing.
 */
export async function importFuel(companyId: string, lines: FuelInput[], opts: { provider: string; source?: 'card_csv' | 'card_feed'; userId?: string; dryRun?: boolean }) {
  const provider = opts.provider.trim().toLowerCase().slice(0, 60) || 'card';
  const tz = await companyTz(companyId);
  const res = { added: 0, merged: 0, duplicates: 0, locked: 0, problems: [] as string[], ids: [] as string[] };
  for (const [i, raw] of lines.entries()) {
    const where = `Line ${i + 1}`;
    let f: Record<string, unknown>;
    try {
      f = cleanFuel(raw, tz);
    } catch (e) {
      res.problems.push(`${where}: ${(e as Error).message}`);
      continue;
    }
    const extId = String(raw.externalId ?? '').trim() || `h:${lineHash(raw)}`;
    const [dup] = await sql`select id from fuel_purchases where "companyId" = ${companyId} and provider = ${provider} and "externalId" = ${extId}`;
    if (dup) { res.duplicates++; continue; }
    try {
      await assertOpen(companyId, localDay(f.purchasedAt as string, tz));
    } catch {
      res.locked++;
      res.problems.push(`${where}: its quarter is locked; not imported.`);
      continue;
    }
    const truckId = (await truckOk(companyId, raw.truckId).catch(() => null)) ?? (await truckByUnit(companyId, raw.truckUnit));
    if (opts.dryRun) { res.added++; continue; }
    // A receipt for the same fill: same truck, within 2 hours, within half a gallon. The card line fills in.
    if (truckId && Number(f.gallons) > 0) {
      const [rc] = await sql`select id from fuel_purchases where "companyId" = ${companyId} and "truckId" = ${truckId} and status <> 'rejected'
          and source in ('scan', 'typed') and ("cardRef" is null or "cardRef" = '' ) and (provider is null or provider = 'app')
          and abs(extract(epoch from ("purchasedAt" - ${f.purchasedAt as string}::timestamptz))) <= 7200 and abs(gallons - ${Number(f.gallons)}) <= 0.5
          order by abs(extract(epoch from ("purchasedAt" - ${f.purchasedAt as string}::timestamptz))) limit 1`;
      if (rc) {
        await sql`update fuel_purchases set provider = ${provider}, "externalId" = ${extId}, "cardRef" = ${(f.cardRef as string) ?? 'card'},
            "totalAmount" = coalesce("totalAmount", ${(f.totalAmount as number) ?? null}), "pricePerGallon" = coalesce("pricePerGallon", ${(f.pricePerGallon as number) ?? null}),
            jurisdiction = coalesce(jurisdiction, ${(f.jurisdiction as string) ?? null}), "fuelType" = coalesce("fuelType", ${(f.fuelType as string) ?? null}),
            note = trim(coalesce(note, '') || ' Matched to card line ' || ${extId})
          where id = ${rc.id}`;
        res.merged++;
        res.ids.push(rc.id);
        continue;
      }
    }
    const complete = !missingFields({ ...f, truckId }).length;
    const rec = {
      id: id('fp'), companyId, truckId, driverId: raw.driverId ?? null, loadId: null, source: opts.source ?? 'card_csv',
      provider, externalId: extId, status: complete ? 'confirmed' : 'new', reviewedAt: complete ? new Date().toISOString() : null,
      createdBy: opts.userId ?? null, cardRef: (f.cardRef as string) ?? 'card', ...f,
    };
    const ins = await sql`insert into fuel_purchases ${sql(rec)} on conflict do nothing returning id`;
    if (ins.length) { res.added++; res.ids.push(rec.id); } else res.duplicates++;
  }
  return res;
}

export type FuelMapping = Partial<Record<'date' | 'time' | 'gallons' | 'state' | 'city' | 'amount' | 'price' | 'unit' | 'card' | 'id' | 'product' | 'seller', string>>;
const GUESS: Record<keyof FuelMapping, string[]> = {
  date: ['date', 'transdate', 'transactiondate', 'purchasedate', 'datetime', 'transactiondatetime', 'posteddate'],
  time: ['time', 'transtime', 'transactiontime'],
  gallons: ['gallons', 'gal', 'gals', 'qty', 'quantity', 'units', 'volume', 'fuelgallons'],
  state: ['state', 'st', 'jurisdiction', 'prov', 'province', 'stateprov', 'locationstate', 'merchantstate'],
  city: ['city', 'locationcity', 'merchantcity'],
  amount: ['amount', 'total', 'totalamount', 'netamount', 'fuelamount', 'grossamount', 'cost'],
  price: ['price', 'ppg', 'unitprice', 'pricepergallon', 'priceper'],
  unit: ['unit', 'truck', 'unitnumber', 'vehicle', 'truckunit', 'truckno', 'unitno', 'vehicleid'],
  card: ['card', 'cardnumber', 'cardlast4', 'cardno', 'last4'],
  id: ['id', 'transactionid', 'transid', 'reference', 'ref', 'invoice', 'invoicenumber', 'authcode'],
  product: ['product', 'item', 'fueltype', 'description', 'productdescription', 'producttype'],
  seller: ['merchant', 'location', 'site', 'station', 'seller', 'vendor', 'merchantname', 'locationname', 'truckstop'],
};
const keyOf = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '');

export function productOf(v: string): string {
  const s = (v ?? '').toUpperCase();
  if (/REEFER|RFR/.test(s)) return 'reefer';
  if (/\bDEF\b|EXHAUST FLUID/.test(s)) return 'def';
  if (/DIESEL|ULSD|DSL|#2|\bD2\b|BIO/.test(s)) return 'diesel';
  if (/UNL|GAS|REG|PREM|SUPER/.test(s)) return 'gasoline';
  if (/PROPANE|LPG/.test(s)) return 'propane';
  if (/CNG/.test(s)) return 'cng';
  if (/LNG/.test(s)) return 'lng';
  return s.trim() ? 'other' : '';
}

/** A card statement CSV -> lines. The mapping (column per field) is guessed from the header unless given. */
export function parseFuelCsv(text: string, mapping: FuelMapping = {}) {
  const all = parseCsv(text).filter((r) => r.some((c) => c.trim()));
  if (all.length < 2) return { headers: all[0] ?? [], mapping: {} as FuelMapping, lines: [] as FuelInput[], problems: ['The file has no rows.'] };
  const headers = all[0].map((h) => h.trim());
  const m: FuelMapping = {};
  for (const k of Object.keys(GUESS) as (keyof FuelMapping)[]) {
    const given = mapping[k];
    if (given) { if (headers.includes(given)) m[k] = given; continue; }
    const h = headers.find((x) => GUESS[k].includes(keyOf(x)));
    if (h) m[k] = h;
  }
  const problems: string[] = [];
  for (const need of ['date', 'gallons', 'state'] as const) if (!m[need]) problems.push(`Pick the column for ${need === 'state' ? 'the state' : need}.`);
  if (problems.length) return { headers, mapping: m, lines: [], problems };
  const at = (r: string[], k: keyof FuelMapping) => (m[k] ? (r[headers.indexOf(m[k]!)] ?? '').trim() : '');
  const num = (s: string) => (s ? Number(s.replace(/[$,\s]/g, '')) : null);
  const lines: FuelInput[] = [];
  for (const [i, r] of all.slice(1).entries()) {
    const d = at(r, 'date');
    let when = d;
    const us = d.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}:\d{2}))?/);
    if (us) when = `${us[3].length === 2 ? `20${us[3]}` : us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}${us[4] ? `T${us[4].padStart(5, '0')}:00` : ''}`;
    const t = at(r, 'time');
    if (t && /^\d{4}-\d{2}-\d{2}$/.test(when)) when = `${when}T${t.padStart(5, '0').slice(0, 5)}:00`;
    if (Number.isNaN(Date.parse(when.length === 10 ? `${when}T12:00:00` : when))) { problems.push(`Row ${i + 2}: "${d}" is not a date.`); continue; }
    const product = m.product ? productOf(at(r, 'product')) : 'diesel';
    lines.push({
      purchasedAt: when, gallons: num(at(r, 'gallons')), jurisdiction: at(r, 'state').toUpperCase() || null, city: at(r, 'city') || null,
      totalAmount: num(at(r, 'amount')), pricePerGallon: num(at(r, 'price')), truckUnit: at(r, 'unit') || null,
      cardRef: at(r, 'card').replace(/\D/g, '').slice(-4) || null, externalId: at(r, 'id') || null,
      fuelType: product || 'other', seller: at(r, 'seller') || null,
    });
  }
  return { headers, mapping: m, lines, problems };
}

// ---------------------------------------------------------------- list, review, delete

export async function listFuel(companyId: string, o: { quarter?: string; status?: string; driverId?: string; days?: number }) {
  if (o.quarter) {
    const q = parseQuarter(o.quarter);
    if (!q) throw new IftaError(422, 'Quarter must look like 2026Q3.');
    const tz = await companyTz(companyId);
    return rows<any>(await sql`select * from fuel_purchases where "companyId" = ${companyId}
      and "purchasedAt" >= (${q.from}::timestamp at time zone ${tz}) and "purchasedAt" < (${q.to}::timestamp at time zone ${tz})
      ${o.status ? sql`and status = ${o.status}` : sql``} ${o.driverId ? sql`and "driverId" = ${o.driverId}` : sql``}
      order by "purchasedAt" desc`).map(fuelOut);
  }
  const days = Math.min(Math.max(o.days ?? 120, 1), 800);
  return rows<any>(await sql`select * from fuel_purchases where "companyId" = ${companyId} and ("purchasedAt" > now() - make_interval(days => ${days}) or status = 'new')
    ${o.status ? sql`and status = ${o.status}` : sql``} ${o.driverId ? sql`and "driverId" = ${o.driverId}` : sql``}
    order by "purchasedAt" desc limit 1000`).map(fuelOut);
}

export async function getFuel(companyId: string, fuelId: string) {
  const [r] = await sql`select * from fuel_purchases where id = ${fuelId} and "companyId" = ${companyId}`;
  if (!r) throw new IftaError(404, 'Fuel purchase not found.');
  return r as any;
}

/** Office review: fix fields, assign the truck, confirm or reject, flag "no tax-paid evidence". */
export async function patchFuel(companyId: string, fuelId: string, b: any) {
  const cur = await getFuel(companyId, fuelId);
  const tz = await companyTz(companyId);
  await assertOpen(companyId, localDay(cur.purchasedAt, tz));
  const patch = cleanFuel(b, tz);
  if ('truckId' in b) patch.truckId = await truckOk(companyId, b.truckId);
  if ('driverId' in b) {
    if (b.driverId) {
      const [u] = await sql`select 1 from users where id = ${String(b.driverId)} and "companyId" = ${companyId} and role = 'driver'`;
      if (!u) throw new IftaError(422, 'Driver not found.');
    }
    patch.driverId = b.driverId || null;
  }
  if (patch.purchasedAt) await assertOpen(companyId, localDay(patch.purchasedAt as string, tz));
  if ('status' in b) {
    if (!['new', 'confirmed', 'rejected'].includes(b.status)) throw new IftaError(422, 'Status must be new, confirmed or rejected.');
    patch.status = b.status;
    patch.reviewedAt = new Date().toISOString();
  }
  const next = { ...cur, ...patch };
  if (next.status === 'confirmed') {
    const miss = missingFields(next);
    if (miss.length) throw new IftaError(422, `Add the ${miss.join(', ')} before confirming.`, { missing: miss });
  }
  if (Object.keys(patch).length) await sql`update fuel_purchases set ${setFields(patch)} where id = ${fuelId}`;
  return fuelOut(await getFuel(companyId, fuelId));
}

export async function deleteFuel(companyId: string, fuelId: string) {
  const cur = await getFuel(companyId, fuelId);
  if (cur.keepUntil && new Date(cur.keepUntil) > new Date())
    throw new IftaError(409, `This receipt is behind a filed IFTA return. It's kept until ${new Date(cur.keepUntil).toISOString().slice(0, 10)}.`);
  await assertOpen(companyId, localDay(cur.purchasedAt, await companyTz(companyId)));
  await sql`delete from fuel_purchases where id = ${fuelId}`;
}

/** Driver-paid, confirmed fuel in a date range: reimbursement lines for the settlements report. */
export async function fuelPaidBack(companyId: string, from: string, to: string) {
  return rows<any>(await sql`select f.id, f."driverId", f."purchasedAt", f."totalAmount", f.gallons, f.jurisdiction, u.name as "driverName"
    from fuel_purchases f join users u on u.id = f."driverId"
    where f."companyId" = ${companyId} and f."paidBy" = 'driver' and f.status = 'confirmed' and f."purchasedAt" >= ${from} and f."purchasedAt" < ${to}
    order by f."purchasedAt"`).map((r) => ({ ...r, totalAmount: Number(r.totalAmount ?? 0), gallons: Number(r.gallons ?? 0) }));
}
