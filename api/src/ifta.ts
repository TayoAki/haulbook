// IFTA quarterly report (plan 12). A preparation aid: HaulBook works out the worksheet; the carrier files it with
// their base jurisdiction. Nothing here files or pays anything.
//   milesFor(companyId, truck, quarter)   miles per jurisdiction for a truck, from one source: the connected ELD
//                                         (plan 13's eld_ifta rows through jurisdictionMiles), else trip sheets;
//                                         plus office adjustments (stored apart, with a note). Plan 11's routed load
//                                         miles are only an estimate: used to show gaps, never as a record.
//   quarterView(companyId, quarter)       the worksheet, the trucks, the fuel and every gap; the snapshot once locked
//   lock / unlock / filed                 lock stores the snapshot; filed keeps records 4 years (P510)
//   worksheetCsv / worksheetPdf / pack    downloads (the pack is a ZIP of the worksheet, trip records and receipts)
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { toCsv } from './csv';
import { id, rows, sql } from './db';
import { IftaError, assertOpen, companyTz, fuelOut, localDay } from './fuel';
import { bundledQuarters, ratesFor } from './ifta-rates';
import { ROUNDING, isIftaFuel, isJurisdiction, isMember, jurisdictionName, parseQuarter, reminderFor, tripSheetLegs, worksheet, type Quarter, type WsFuel, type WsMiles } from './ifta-worksheet';
import { getFile } from './storage';
import { jurisdictionMiles, markIftaFiled } from './telematics';
import { zip } from './zip';

export const DISCLAIMER = 'Worksheet, not a filing. HaulBook prepares these numbers from your records; you file the return and pay any tax with your base jurisdiction. Check the rates and rounding against your base jurisdiction\'s instructions.';
const PROVIDER_LABEL: Record<string, string> = { samsara: 'Samsara', motive: 'Motive', geotab: 'Geotab' };

export function quarterOrThrow(key: string): Quarter {
  const q = parseQuarter(key);
  if (!q) throw new IftaError(422, 'Quarter must look like 2026Q3.');
  return q;
}

export async function quarterRow(companyId: string, key: string) {
  const [r] = await sql`select * from ifta_quarters where "companyId" = ${companyId} and quarter = ${key}`;
  return r as any | undefined;
}

// ---------------------------------------------------------------- miles

export interface MilesRow { jurisdiction: string; totalMiles: number; taxableMiles: number | null; source: string; mayChange?: boolean; refs: string[]; note?: string }

async function tripSheets(companyId: string, q: Quarter, truckId?: string) {
  return rows<any>(await sql`select * from ifta_trip_sheets where "companyId" = ${companyId} and "startedOn" >= ${q.from} and "startedOn" < ${q.to}
    ${truckId ? sql`and "truckId" = ${truckId}` : sql``} order by "startedOn", "createdAt"`).map((t) => ({
    ...t,
    startedOn: String(t.startedOn).slice(0, 10), endedOn: String(t.endedOn).slice(0, 10),
    crossings: typeof t.crossings === 'string' ? JSON.parse(t.crossings) : t.crossings ?? [],
    startOdometer: Number(t.startOdometer), endOdometer: Number(t.endOdometer),
  }));
}
const dayOf = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10);

/** A truck's miles by jurisdiction for the quarter, with where they came from. */
export async function milesFor(companyId: string, truckId: string, q: Quarter) {
  const eld = await jurisdictionMiles(companyId, truckId, q.from, q.to);
  const sheets = await tripSheets(companyId, q, truckId);
  const adj = rows<any>(await sql`select id, jurisdiction, miles, note from ifta_adjustments where "companyId" = ${companyId} and quarter = ${q.key} and "truckId" = ${truckId} order by "createdAt"`);
  const out: MilesRow[] = [];
  let source: 'eld' | 'trip_sheet' | 'none' = 'none';
  if (eld.length) {
    source = 'eld';
    for (const r of eld) out.push({ jurisdiction: r.jurisdiction, totalMiles: r.miles, taxableMiles: r.taxableMiles, source: PROVIDER_LABEL[r.source] ?? r.source, mayChange: r.mayChange, refs: r.refs });
  } else if (sheets.length) {
    source = 'trip_sheet';
    const by = new Map<string, MilesRow>();
    for (const s of sheets)
      for (const l of tripSheetLegs(s)) {
        const g = by.get(l.jurisdiction) ?? { jurisdiction: l.jurisdiction, totalMiles: 0, taxableMiles: null, source: 'Trip sheets', refs: [] };
        g.totalMiles = Math.round((g.totalMiles + l.miles) * 10) / 10;
        if (!g.refs.includes(s.id)) g.refs.push(s.id);
        by.set(l.jurisdiction, g);
      }
    out.push(...[...by.values()].sort((a, b) => a.jurisdiction.localeCompare(b.jurisdiction)));
  }
  for (const a of adj) out.push({ jurisdiction: a.jurisdiction, totalMiles: Number(a.miles), taxableMiles: null, source: 'Adjustment', refs: [a.id], note: a.note });
  const tripTotal = sheets.reduce((t, s) => t + (s.endOdometer - s.startOdometer), 0);
  return { source, rows: out, eldTotal: eld.reduce((t, r) => t + r.miles, 0), tripSheetTotal: Math.round(tripTotal * 10) / 10, sheets, adjustments: adj };
}

// ---------------------------------------------------------------- the quarter

export interface Gap { level: 'block' | 'warn' | 'info'; text: string; truckId?: string; fuelIds?: string[] }

/** Everything the IFTA page shows for a quarter. Locked and filed quarters return their snapshot. */
export async function quarterView(companyId: string, key: string, opts: { live?: boolean } = {}) {
  const q = quarterOrThrow(key);
  const qr = await quarterRow(companyId, q.key);
  const status = (qr?.status ?? 'open') as 'open' | 'locked' | 'filed';
  const meta = { status, lockedAt: qr?.lockedAt ? new Date(qr.lockedAt).toISOString() : null, filedAt: qr?.filedAt ? new Date(qr.filedAt).toISOString() : null, amountPaid: qr?.amountPaid !== undefined && qr?.amountPaid !== null ? Number(qr.amountPaid) : null, confirmation: qr?.confirmation ?? null, keepUntil: qr?.keepUntil ? dayOf(qr.keepUntil) : null };
  if (status !== 'open' && qr?.snapshot && !opts.live) {
    const snap = typeof qr.snapshot === 'string' ? JSON.parse(qr.snapshot) : qr.snapshot;
    return { ...snap, ...meta, fromSnapshot: true };
  }
  const tz = await companyTz(companyId);
  const trucks = rows<any>(await sql`select id, unit, vin, plate, "plateState", "fuelType", "iftaQualified", active, "eldProvider" from trucks where "companyId" = ${companyId} order by unit`);
  const rates = await ratesFor(companyId, q.key);
  const fuel = rows<any>(await sql`select * from fuel_purchases where "companyId" = ${companyId} and status <> 'rejected'
    and "purchasedAt" >= (${q.from}::timestamp at time zone ${tz}) and "purchasedAt" < (${q.to}::timestamp at time zone ${tz}) order by "purchasedAt"`).map(fuelOut);
  const loads = rows<any>(await sql`select id, "loadNumber", "truckId", "pickupAt", "deliveryAt", miles, "routedMiles", "deadheadMiles" from loads
    where "companyId" = ${companyId} and "truckId" is not null and status <> 'booked'
      and "pickupAt" >= (${q.from}::timestamp at time zone ${tz}) and "pickupAt" < (${q.to}::timestamp at time zone ${tz})`);
  const gaps: Gap[] = [];
  const truckOut: any[] = [];
  const wsMiles: WsMiles[] = [];
  const counted = new Set<string>();
  for (const t of trucks) {
    const m = await milesFor(companyId, t.id, q);
    const tl = loads.filter((l) => l.truckId === t.id);
    const tf = fuel.filter((f: any) => f.truckId === t.id);
    if (!m.rows.length && !tl.length && !tf.length) continue;
    const estimate = Math.round(tl.reduce((s, l) => s + Number(l.routedMiles ?? l.miles ?? 0) + Number(l.deadheadMiles ?? 0), 0));
    const total = Math.round(m.rows.reduce((s, r) => s + r.totalMiles, 0) * 10) / 10;
    const qualified = !!t.iftaQualified && isIftaFuel(t.fuelType);
    truckOut.push({ truckId: t.id, unit: t.unit, vin: t.vin ?? null, plate: t.plate ? `${t.plate}${t.plateState ? ` (${t.plateState})` : ''}` : null, fuelType: t.fuelType, iftaQualified: !!t.iftaQualified, counted: qualified, source: m.source, rows: m.rows, totalMiles: total, routeEstimate: tl.length ? { loads: tl.length, miles: estimate } : null, fuelGallons: Math.round(tf.reduce((s: number, f: any) => s + (f.gallons ?? 0), 0) * 1000) / 1000 });
    if (!qualified) {
      if (tl.length || tf.length) gaps.push({ level: 'info', truckId: t.id, text: `${t.unit} is not IFTA-qualified${!isIftaFuel(t.fuelType) ? ` (${t.fuelType})` : ''}: left out of the return.` });
      continue;
    }
    counted.add(t.id);
    for (const r of m.rows) wsMiles.push({ fuelType: t.fuelType, jurisdiction: r.jurisdiction, totalMiles: r.totalMiles, taxableMiles: r.taxableMiles });
    if (m.source === 'none' && tl.length)
      gaps.push({ level: 'block', truckId: t.id, text: `${t.unit}: about ${estimate.toLocaleString('en-US')} miles on ${tl.length} load${tl.length === 1 ? '' : 's'} (route estimate) and no IFTA miles record. Enter trip sheets or connect its ELD.` });
    else if (m.source === 'none' && tf.length)
      gaps.push({ level: 'warn', truckId: t.id, text: `${t.unit}: fuel bought but no miles recorded this quarter.` });
    if (m.rows.some((r) => r.mayChange)) gaps.push({ level: 'warn', truckId: t.id, text: `${t.unit}: ELD miles from the last few days may still change. Check again before you lock the quarter.` });
    if (m.source === 'eld' && m.tripSheetTotal > 0 && Math.abs(m.eldTotal - m.tripSheetTotal) > Math.max(5, m.tripSheetTotal * 0.02))
      gaps.push({ level: 'warn', truckId: t.id, text: `${t.unit}: ELD has ${Math.round(m.eldTotal).toLocaleString('en-US')} miles, the odometer on the trip sheets ${Math.round(m.tripSheetTotal).toLocaleString('en-US')}. Assign the difference with an adjustment and a note.` });
    if (m.source === 'trip_sheet') {
      const outside = tl.filter((l) => !m.sheets.some((s: any) => dayOf(l.pickupAt) >= s.startedOn && dayOf(l.pickupAt) <= s.endedOn));
      if (outside.length) gaps.push({ level: 'warn', truckId: t.id, text: `${t.unit}: ${outside.length} load${outside.length === 1 ? '' : 's'} (about ${Math.round(outside.reduce((s, l) => s + Number(l.routedMiles ?? l.miles ?? 0), 0)).toLocaleString('en-US')} route miles) outside its trip sheets: ${outside.slice(0, 3).map((l) => `#${l.loadNumber}`).join(', ')}.` });
    }
    const unknown = m.rows.filter((r) => !isJurisdiction(r.jurisdiction));
    if (unknown.length) gaps.push({ level: 'warn', truckId: t.id, text: `${t.unit}: unknown jurisdiction ${unknown.map((r) => r.jurisdiction).join(', ')}: counted as non-IFTA miles.` });
  }

  // Fuel.
  const noTruck = fuel.filter((f: any) => !f.truckId);
  const toConfirm = fuel.filter((f: any) => f.status === 'new' && f.truckId);
  if (noTruck.length) gaps.push({ level: 'block', fuelIds: noTruck.map((f: any) => f.id), text: `${noTruck.length} fuel purchase${noTruck.length === 1 ? ' has' : 's have'} no truck. Assign ${noTruck.length === 1 ? 'it' : 'them'} in the fuel inbox.` });
  if (toConfirm.length) gaps.push({ level: 'block', fuelIds: toConfirm.map((f: any) => f.id), text: `${toConfirm.length} fuel purchase${toConfirm.length === 1 ? '' : 's'} to confirm${toConfirm.some((f: any) => f.missing.length) ? ` (${toConfirm.filter((f: any) => f.missing.includes('gallons')).length} without gallons)` : ''}.` });
  const wsFuel: WsFuel[] = [];
  const confirmed = fuel.filter((f: any) => f.status === 'confirmed' && counted.has(f.truckId));
  for (const f of confirmed) if (isIftaFuel(f.fuelType)) wsFuel.push({ fuelType: f.fuelType, jurisdiction: f.jurisdiction, gallons: f.gallons, taxPaid: f.taxPaid !== false });
  const notPaid = confirmed.filter((f: any) => f.taxPaid === false);
  if (notPaid.length) gaps.push({ level: 'info', fuelIds: notPaid.map((f: any) => f.id), text: `${notPaid.length} receipt${notPaid.length === 1 ? '' : 's'} without tax-paid evidence: no credit taken.` });
  const offType = confirmed.filter((f: any) => !isIftaFuel(f.fuelType));
  if (offType.length) gaps.push({ level: 'info', text: `${offType.length} purchase${offType.length === 1 ? '' : 's'} of reefer fuel, DEF or other left out.` });
  // A truck's fuel of another type than the truck burns is suspicious.
  const mixed = confirmed.filter((f: any) => isIftaFuel(f.fuelType) && trucks.find((t) => t.id === f.truckId)?.fuelType !== f.fuelType);
  if (mixed.length) gaps.push({ level: 'warn', fuelIds: mixed.map((f: any) => f.id), text: `${mixed.length} purchase${mixed.length === 1 ? ' is' : 's are'} a different fuel type than the truck's.` });

  const ws = worksheet({ miles: wsMiles, fuel: wsFuel, rates: rates.rates });
  const zero = ws.totalMiles === 0 && ws.totalGallons === 0;
  if (rates.source === 'none') gaps.push({ level: zero ? 'info' : 'block', text: `Upload ${q.label} rates: IFTA, Inc. publishes the tax rate table each quarter (iftach.org, Tax Matrix). Download it and upload it under Rates.` });
  for (const p of ws.problems) gaps.push({ level: 'block', text: p });
  const missingRate = ws.fuelTypes.flatMap((f) => f.lines.filter((l) => l.kind === 'base' && l.rate === null && l.taxableMiles > 0).map((l) => `${l.jurisdiction} ${f.fuelType}`));
  if (missingRate.length && rates.source !== 'none') gaps.push({ level: 'warn', text: `No rate in the table for ${missingRate.join(', ')}: worked at 0. Check the matrix.` });

  const byJ = new Map<string, { jurisdiction: string; gallons: number; taxPaidGallons: number; amount: number; count: number }>();
  for (const f of confirmed) {
    const g = byJ.get(f.jurisdiction) ?? { jurisdiction: f.jurisdiction, gallons: 0, taxPaidGallons: 0, amount: 0, count: 0 };
    g.gallons += f.gallons; g.taxPaidGallons += f.taxPaid === false ? 0 : f.gallons; g.amount += f.totalAmount ?? 0; g.count++;
    byJ.set(f.jurisdiction, g);
  }
  if (zero) gaps.push({ level: 'info', text: `No miles or fuel recorded: ${q.label} is a zero return. A return is still due.` });
  return {
    quarter: q.key, label: q.label, from: q.from, to: q.to, due: q.due,
    ...meta,
    preparedAt: new Date().toISOString(),
    disclaimer: DISCLAIMER,
    rounding: ROUNDING,
    rates: { source: rates.source, note: rates.note, uploadedAt: rates.uploadedAt ?? null, count: rates.rates.length },
    trucks: truckOut,
    fuel: {
      count: fuel.length, confirmed: confirmed.length, toConfirm: toConfirm.length, noTruck: noTruck.length,
      byJurisdiction: [...byJ.values()].map((g) => ({ ...g, gallons: Math.round(g.gallons * 1000) / 1000, taxPaidGallons: Math.round(g.taxPaidGallons * 1000) / 1000, amount: Math.round(g.amount * 100) / 100 })).sort((a, b) => a.jurisdiction.localeCompare(b.jurisdiction)),
    },
    worksheet: ws,
    zero,
    gaps,
    blocked: gaps.some((g) => g.level === 'block'),
    fromSnapshot: false,
  };
}
export type QuarterView = Awaited<ReturnType<typeof quarterView>>;

export async function lockQuarter(companyId: string, key: string, userId: string) {
  const q = quarterOrThrow(key);
  const cur = await quarterRow(companyId, q.key);
  if (cur?.status === 'filed') throw new IftaError(409, `${q.label} is already filed.`);
  if (cur?.status === 'locked') return quarterView(companyId, q.key);
  const v = await quarterView(companyId, q.key, { live: true });
  if (v.blocked) throw new IftaError(409, `Fix these before locking ${q.label}: ${(v.gaps as Gap[]).filter((g) => g.level === "block").map((g) => g.text).join(" ")}`, { gaps: v.gaps });
  const { status: _s, lockedAt: _l, filedAt: _f, amountPaid: _a, confirmation: _c, keepUntil: _k, fromSnapshot: _fs, ...snap } = v;
  await sql`insert into ifta_quarters ("companyId", quarter, status, "lockedAt", "lockedBy", snapshot) values (${companyId}, ${q.key}, 'locked', now(), ${userId}, ${JSON.stringify(snap)}::jsonb)
    on conflict ("companyId", quarter) do update set status = 'locked', "lockedAt" = now(), "lockedBy" = excluded."lockedBy", snapshot = excluded.snapshot`;
  return quarterView(companyId, q.key);
}

export async function unlockQuarter(companyId: string, key: string) {
  const q = quarterOrThrow(key);
  const cur = await quarterRow(companyId, q.key);
  if (cur?.status === 'filed') throw new IftaError(409, `${q.label} is filed and can't be unlocked.`);
  await sql`update ifta_quarters set status = 'open', snapshot = null, "lockedAt" = null where "companyId" = ${companyId} and quarter = ${q.key}`;
  return quarterView(companyId, q.key);
}

/** Record that the owner filed (date, amount paid, confirmation number). Locks first if needed. Keeps records 4 years. */
export async function markFiled(companyId: string, key: string, b: any, userId: string) {
  const q = quarterOrThrow(key);
  const cur = await quarterRow(companyId, q.key);
  if (cur?.status === 'filed') throw new IftaError(409, `${q.label} is already marked filed.`);
  if (cur?.status !== 'locked') await lockQuarter(companyId, q.key, userId);
  const filedAt = b.filedAt ? new Date(b.filedAt) : new Date();
  if (Number.isNaN(filedAt.getTime()) || filedAt.getTime() > Date.now() + 864e5) throw new IftaError(422, 'Filed date is not a date.');
  const amount = b.amountPaid === undefined || b.amountPaid === null || b.amountPaid === '' ? null : Number(b.amountPaid);
  if (amount !== null && !(Number.isFinite(amount) && amount >= 0)) throw new IftaError(422, 'Amount paid must be 0 or more.');
  const confirmation = String(b.confirmation ?? '').trim().slice(0, 100) || null;
  const keep = new Date(Date.UTC(filedAt.getUTCFullYear() + 4, filedAt.getUTCMonth(), filedAt.getUTCDate() + 1)).toISOString().slice(0, 10);
  const tz = await companyTz(companyId);
  await sql`update ifta_quarters set status = 'filed', "filedAt" = ${filedAt.toISOString()}, "amountPaid" = ${amount}, confirmation = ${confirmation}, "keepUntil" = ${keep}
    where "companyId" = ${companyId} and quarter = ${q.key}`;
  await sql`update fuel_purchases set "keepUntil" = greatest(coalesce("keepUntil", ${keep}::date), ${keep}::date) where "companyId" = ${companyId}
    and "purchasedAt" >= (${q.from}::timestamp at time zone ${tz}) and "purchasedAt" < (${q.to}::timestamp at time zone ${tz})`;
  await markIftaFiled(companyId, q.from, q.to, filedAt);
  return quarterView(companyId, q.key);
}

// ---------------------------------------------------------------- trip sheets and adjustments

export async function addTripSheet(companyId: string, b: any, userId: string) {
  const [t] = await sql`select id from trucks where id = ${String(b.truckId ?? '')} and "companyId" = ${companyId}`;
  if (!t) throw new IftaError(422, 'Pick the truck.');
  const day = (v: unknown, what: string) => {
    const s = String(v ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new IftaError(422, `${what} is not a date.`);
    return s;
  };
  const startedOn = day(b.startedOn, 'Start date'), endedOn = day(b.endedOn ?? b.startedOn, 'End date');
  if (endedOn < startedOn) throw new IftaError(422, 'The trip ends before it starts.');
  const q = parseQuarter(`${startedOn.slice(0, 4)}Q${Math.floor((Number(startedOn.slice(5, 7)) - 1) / 3) + 1}`)!;
  if (endedOn >= q.to) throw new IftaError(422, `Split the trip at the end of ${q.label}: one trip sheet per quarter.`);
  await assertOpen(companyId, startedOn);
  const n = (v: unknown, what: string) => {
    const x = Number(v);
    if (!Number.isFinite(x) || x < 0 || x > 9_999_999) throw new IftaError(422, `${what} must be an odometer reading.`);
    return x;
  };
  const start = n(b.startOdometer, 'Start odometer'), end = n(b.endOdometer, 'End odometer');
  const sj = String(b.startJurisdiction ?? '').trim().toUpperCase();
  if (!isJurisdiction(sj)) throw new IftaError(422, 'Pick the state the trip starts in.');
  const crossings = (Array.isArray(b.crossings) ? b.crossings : []).map((c: any, i: number) => {
    const into = String(c?.into ?? '').trim().toUpperCase();
    if (!isJurisdiction(into)) throw new IftaError(422, `State line ${i + 1}: pick the state entered.`);
    return { odometer: n(c?.odometer, `State line ${i + 1}`), into };
  });
  let prev = start;
  for (const [i, c] of crossings.entries()) {
    if (c.odometer < prev) throw new IftaError(422, `State line ${i + 1}: the odometer goes backwards.`);
    prev = c.odometer;
  }
  if (end < prev) throw new IftaError(422, 'The end odometer is below the last state line.');
  if (end - start > 20000) throw new IftaError(422, 'That trip is over 20,000 miles. Check the odometer readings.');
  const driverId = b.driverId ? String(b.driverId) : null;
  const tid = id('its');
  await sql`insert into ifta_trip_sheets (id, "companyId", "truckId", "driverId", "startedOn", "endedOn", "startOdometer", "startJurisdiction", crossings, "endOdometer", note, "createdBy")
    values (${tid}, ${companyId}, ${t.id}, ${driverId}, ${startedOn}, ${endedOn}, ${start}, ${sj}, ${JSON.stringify(crossings)}::jsonb, ${end}, ${String(b.note ?? '').slice(0, 300) || null}, ${userId})`;
  return { id: tid, quarter: q.key, legs: tripSheetLegs({ startOdometer: start, startJurisdiction: sj, crossings, endOdometer: end }) };
}

export async function listTripSheets(companyId: string, key: string) {
  const q = quarterOrThrow(key);
  return (await tripSheets(companyId, q)).map((s) => ({ ...s, legs: tripSheetLegs(s) }));
}

export async function deleteTripSheet(companyId: string, sheetId: string) {
  const [s] = await sql`select "startedOn" from ifta_trip_sheets where id = ${sheetId} and "companyId" = ${companyId}`;
  if (!s) throw new IftaError(404, 'Trip sheet not found.');
  await assertOpen(companyId, dayOf(s.startedOn));
  await sql`delete from ifta_trip_sheets where id = ${sheetId}`;
}

export async function addAdjustment(companyId: string, key: string, b: any, userId: string) {
  const q = quarterOrThrow(key);
  await assertOpen(companyId, q.from);
  const [t] = await sql`select id from trucks where id = ${String(b.truckId ?? '')} and "companyId" = ${companyId}`;
  if (!t) throw new IftaError(422, 'Pick the truck.');
  const j = String(b.jurisdiction ?? '').trim().toUpperCase();
  if (!isJurisdiction(j)) throw new IftaError(422, 'Pick the state.');
  const miles = Number(b.miles);
  if (!Number.isFinite(miles) || miles === 0 || Math.abs(miles) > 20000) throw new IftaError(422, 'Miles must be a number (negative to take miles away).');
  const note = String(b.note ?? '').trim();
  if (note.length < 3) throw new IftaError(422, 'Say why in the note: auditors ask.');
  const aid = id('iadj');
  await sql`insert into ifta_adjustments (id, "companyId", quarter, "truckId", jurisdiction, miles, note, "createdBy") values (${aid}, ${companyId}, ${q.key}, ${t.id}, ${j}, ${miles}, ${note.slice(0, 500)}, ${userId})`;
  return { id: aid };
}

export async function deleteAdjustment(companyId: string, adjId: string) {
  const [a] = await sql`select quarter from ifta_adjustments where id = ${adjId} and "companyId" = ${companyId}`;
  if (!a) throw new IftaError(404, 'Adjustment not found.');
  await assertOpen(companyId, parseQuarter(a.quarter)!.from);
  await sql`delete from ifta_adjustments where id = ${adjId}`;
}

// ---------------------------------------------------------------- reminder

/** Today screen and end-of-day email: the last quarter's due date, from the 1st of the month after it until filed. */
export async function iftaReminder(companyId: string, now = new Date()) {
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  const s = typeof c?.settings === 'string' ? JSON.parse(c.settings) : c?.settings;
  if (!s?.ifta) return null;
  const filed = new Set((await sql`select quarter from ifta_quarters where "companyId" = ${companyId} and status = 'filed'`).map((r: any) => r.quarter as string));
  const r = reminderFor(localDay(now, s.timeZone || 'America/Chicago'), (k) => filed.has(k));
  if (!r) return null;
  // A quarter that ended before the company joined HaulBook was filed elsewhere: no warning, unless it has loads or
  // fuel recorded in that quarter (an owner bringing in their history).
  const q = parseQuarter(r.quarter)!;
  const [co] = await sql`select "createdAt" from companies where id = ${companyId}`;
  if (co && new Date(co.createdAt).toISOString().slice(0, 10) >= q.to) {
    const [used] = await sql`select (exists (select 1 from loads where "companyId" = ${companyId} and "pickupAt" >= ${q.from}::date and "pickupAt" < ${q.to}::date)
      or exists (select 1 from fuel_purchases where "companyId" = ${companyId} and "purchasedAt" >= ${q.from}::date and "purchasedAt" < ${q.to}::date)) as used`;
    if (!used?.used) return null;
  }
  return r;
}

/** Quarters with anything in them, plus this one and the last, for the quarter picker. */
export async function quarterList(companyId: string) {
  const now = new Date();
  const cur = parseQuarter(`${now.getUTCFullYear()}Q${Math.floor(now.getUTCMonth() / 3) + 1}`)!;
  const keys = new Set<string>([cur.key]);
  let p = cur;
  for (let i = 0; i < 4; i++) { p = parseQuarter(p.q === 1 ? `${p.year - 1}Q4` : `${p.year}Q${p.q - 1}`)!; keys.add(p.key); }
  const st = await sql`select quarter, status, "filedAt" from ifta_quarters where "companyId" = ${companyId}`;
  for (const r of st) keys.add(r.quarter);
  return [...keys].sort().reverse().map((k) => {
    const q = parseQuarter(k)!;
    const r = st.find((x: any) => x.quarter === k);
    return { quarter: k, label: q.label, due: q.due, status: (r?.status ?? 'open') as string };
  });
}

// ---------------------------------------------------------------- downloads

export function worksheetCsv(v: QuarterView, companyName: string) {
  const out: unknown[][] = [
    [`IFTA worksheet ${v.label} (${v.from} to ${v.to}, due ${v.due})`],
    [companyName],
    [v.disclaimer],
    [`Rates: ${v.rates.source === 'upload' ? 'your upload' : v.rates.source === 'bundled' ? 'HaulBook rate file' : 'none'}${v.rates.note ? ` · ${v.rates.note.split('\n')[0]}` : ''}`],
    [],
    ['Fuel type', 'Jurisdiction', 'Name', 'Line', 'Total miles', 'Taxable miles', 'Taxable gallons', 'Tax-paid gallons', 'Net taxable gallons', 'Rate', 'Tax (credit)'],
  ];
  for (const f of v.worksheet.fuelTypes) {
    for (const l of f.lines) out.push([f.fuelType, l.jurisdiction, l.name, l.kind === 'non_ifta' ? 'non-IFTA' : l.kind, l.totalMiles, l.taxableMiles, l.taxableGallons, l.taxPaidGallons, l.netTaxableGallons, l.rate ?? '', l.tax.toFixed(2)]);
    out.push([f.fuelType, 'TOTAL', `MPG ${f.mpg ?? '-'}`, '', f.totalMiles, f.taxableMiles, '', f.taxPaidGallons, `total gallons ${f.totalGallons}`, '', f.tax.toFixed(2)]);
  }
  out.push([], ['', 'NET', v.worksheet.tax >= 0 ? 'Tax due' : 'Credit', '', v.worksheet.totalMiles, '', '', '', '', '', v.worksheet.tax.toFixed(2)]);
  if (v.gaps.length) { out.push([], ['Open items']); for (const g of v.gaps) out.push([g.level, g.text]); }
  out.push([], ['Miles by truck'], ['Truck', 'VIN', 'Fuel', 'Qualified', 'Source', 'Jurisdiction', 'Miles', 'Taxable miles', 'Note']);
  for (const t of v.trucks) for (const r of t.rows as MilesRow[]) out.push([t.unit, t.vin ?? '', t.fuelType, t.iftaQualified ? 'yes' : 'no', r.source, r.jurisdiction, r.totalMiles, r.taxableMiles ?? '', r.note ?? (r.mayChange ? 'may change' : '')]);
  return toCsv(out);
}

export async function worksheetPdf(v: QuarterView, companyName: string) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage([792, 612]); // landscape letter
  let y = 570;
  const text = (s: string, x: number, size = 9, f = font, color = rgb(0, 0, 0)) => page.drawText(s.replace(/[^\x20-\x7e]/g, '-'), { x, y, size, font: f, color });
  const line = () => { y -= 14; if (y < 40) { page = pdf.addPage([792, 612]); y = 570; } };
  text(`IFTA worksheet ${v.label}`, 36, 16, bold); line(); line();
  text(`${companyName} · ${v.from} to ${v.to} · due ${v.due} · status ${v.status}`, 36, 10); line();
  text(v.disclaimer.slice(0, 160), 36, 8, font, rgb(0.6, 0.1, 0.1)); line();
  text(v.disclaimer.slice(160), 36, 8, font, rgb(0.6, 0.1, 0.1)); line(); line();
  const cols = [36, 90, 200, 270, 340, 410, 490, 570, 650, 700];
  const head = ['Juris.', 'Name', 'Total mi', 'Taxable mi', 'Taxable gal', 'Tax-paid gal', 'Net gal', 'Rate', 'Tax'];
  for (const f of v.worksheet.fuelTypes) {
    text(`${f.fuelType}: ${f.totalMiles} miles, ${f.totalGallons} gallons, MPG ${f.mpg ?? '-'}`, 36, 11, bold); line();
    head.forEach((h, i) => text(h, cols[i], 8, bold)); line();
    for (const l of f.lines) {
      const cells = [l.jurisdiction, l.name.slice(0, 20), String(l.totalMiles), String(l.taxableMiles), String(l.taxableGallons), String(l.taxPaidGallons), String(l.netTaxableGallons), l.rate === null ? '-' : String(l.rate), l.tax.toFixed(2)];
      cells.forEach((c, i) => text(c, cols[i], 8)); line();
    }
    text(`Total ${f.fuelType}: ${f.tax.toFixed(2)}`, 570, 9, bold); line(); line();
  }
  text(`${v.worksheet.tax >= 0 ? 'Net tax due' : 'Net credit'}: $${Math.abs(v.worksheet.tax).toFixed(2)}`, 36, 12, bold); line(); line();
  if (v.gaps.length) {
    text('Open items', 36, 11, bold); line();
    for (const g of v.gaps) { text(`[${g.level}] ${g.text}`.slice(0, 150), 36, 8); line(); }
  }
  text(`Rates: ${v.rates.note.split('\n')[0] || v.rates.source}`.slice(0, 150), 36, 7); line();
  text(`Rounding: MPG ${ROUNDING.mpgDecimals} decimals, whole gallons, cents. Not confirmed with a base jurisdiction.`, 36, 7);
  return pdf.save();
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);

/** Audit pack: the worksheet (CSV and PDF), every trip record (ELD rows as received, trip sheets, adjustments) and every receipt. */
export async function auditPack(companyId: string, key: string, companyName: string) {
  const q = quarterOrThrow(key);
  const v = await quarterView(companyId, q.key);
  const tz = await companyTz(companyId);
  const files: { name: string; data: Uint8Array | string }[] = [];
  files.push({ name: 'worksheet.csv', data: worksheetCsv(v, companyName) });
  files.push({ name: 'worksheet.pdf', data: await worksheetPdf(v, companyName) });
  const units = new Map((await sql`select id, unit, vin from trucks where "companyId" = ${companyId}`).map((t: any) => [t.id, t]));
  const eld = rows<any>(await sql`select * from eld_ifta where "companyId" = ${companyId} and "periodStart" >= ${q.from} and "periodEnd" < ${q.to} order by "truckId", "periodStart", jurisdiction`);
  files.push({ name: 'trip-records/eld-miles.csv', data: toCsv([['Row id', 'ELD', 'ELD vehicle', 'Truck', 'VIN', 'Jurisdiction', 'From', 'To', 'Miles', 'Taxable miles', 'Vendor ref', 'May change', 'Fetched', 'As received'],
    ...eld.map((r) => [r.id, r.provider, r.externalVehicleId, (units.get(r.truckId) as any)?.unit ?? '', (units.get(r.truckId) as any)?.vin ?? '', r.jurisdiction, dayOf(r.periodStart), dayOf(r.periodEnd), r.miles, r.taxableMiles ?? '', r.ref, r.mayChange ? 'yes' : '', r.fetchedAt, typeof r.raw === 'string' ? r.raw : JSON.stringify(r.raw ?? null)])]) });
  const sheets = await tripSheets(companyId, q);
  files.push({ name: 'trip-records/trip-sheets.csv', data: toCsv([['Trip sheet', 'Truck', 'VIN', 'Start', 'End', 'Start odometer', 'Start state', 'State lines (odometer > state)', 'End odometer', 'Miles', 'Note', 'Entered'],
    ...sheets.map((s) => [s.id, (units.get(s.truckId) as any)?.unit ?? '', (units.get(s.truckId) as any)?.vin ?? '', s.startedOn, s.endedOn, s.startOdometer, s.startJurisdiction, s.crossings.map((c: any) => `${c.odometer} > ${c.into}`).join('; '), s.endOdometer, Math.round((s.endOdometer - s.startOdometer) * 10) / 10, s.note ?? '', s.createdAt])]) });
  const adj = rows<any>(await sql`select * from ifta_adjustments where "companyId" = ${companyId} and quarter = ${q.key} order by "createdAt"`);
  files.push({ name: 'trip-records/adjustments.csv', data: toCsv([['Adjustment', 'Truck', 'Jurisdiction', 'Miles', 'Note', 'By', 'When'], ...adj.map((a) => [a.id, (units.get(a.truckId) as any)?.unit ?? '', a.jurisdiction, a.miles, a.note, a.createdBy ?? '', a.createdAt])]) });
  const fuel = rows<any>(await sql`select * from fuel_purchases where "companyId" = ${companyId}
    and "purchasedAt" >= (${q.from}::timestamp at time zone ${tz}) and "purchasedAt" < (${q.to}::timestamp at time zone ${tz}) order by "purchasedAt"`);
  const fuelRows: unknown[][] = [['Purchase', 'Date', 'Truck', 'Jurisdiction', 'City', 'Gallons', 'Fuel', 'Price/gal', 'Total', 'Seller', 'Seller address', 'Tax paid', 'Source', 'Card', 'Card transaction', 'Status', 'Paid by', 'Receipt files', 'Note']];
  let missingFiles = 0;
  for (const f of fuel) {
    const pages = (typeof f.receipt === 'string' ? JSON.parse(f.receipt) : f.receipt) ?? [];
    const names: string[] = [];
    for (const [i, p] of pages.entries()) {
      if (!p.key) continue;
      const file = await getFile(p.key);
      if (!file) { missingFiles++; continue; }
      const ext = p.key.split('.').pop() ?? 'jpg';
      const name = `receipts/${localDay(f.purchasedAt, tz)}-${safe((units.get(f.truckId) as any)?.unit ?? 'no-truck')}-${f.id}${pages.length > 1 ? `-${i + 1}` : ''}.${ext}`;
      files.push({ name, data: file.data });
      names.push(name);
    }
    fuelRows.push([f.id, new Date(f.purchasedAt).toISOString(), (units.get(f.truckId) as any)?.unit ?? '', f.jurisdiction ?? '', f.city ?? '', f.gallons ?? '', f.fuelType ?? '', f.pricePerGallon ?? '', f.totalAmount ?? '', f.seller ?? '', f.sellerAddress ?? '', f.taxPaid ? 'yes' : 'no', f.source, f.cardRef ?? '', f.provider && f.provider !== 'app' ? f.externalId ?? '' : '', f.status, f.paidBy, names.join(' '), f.note ?? '']);
  }
  files.push({ name: 'fuel-purchases.csv', data: toCsv(fuelRows) });
  files.push({ name: 'README.txt', data: [
    `IFTA audit pack, ${v.label} (${q.from} to ${q.to}), ${companyName}.`, '', v.disclaimer, '',
    `Status: ${v.status}${v.filedAt ? `, filed ${v.filedAt.slice(0, 10)}` : ''}${v.confirmation ? `, confirmation ${v.confirmation}` : ''}. Keep these records at least 4 years from filing (IFTA P510).`,
    'worksheet.csv / worksheet.pdf: the worksheet as prepared' + (v.fromSnapshot ? ' (the locked snapshot).' : '.'),
    'trip-records/eld-miles.csv: ELD miles by jurisdiction exactly as the vendor sent them (unedited).',
    'trip-records/trip-sheets.csv: odometer trip sheets. trip-records/adjustments.csv: office changes, each with its reason.',
    'fuel-purchases.csv and receipts/: every fuel purchase in the quarter and its receipt image.',
    missingFiles ? `${missingFiles} receipt file(s) could not be read from storage.` : '',
    '', `Rates: ${v.rates.note || v.rates.source}`,
  ].join('\n') });
  return { zip: zip(files), files: files.map((f) => f.name) };
}

/** For /health: IFTA needs no keys; it lists the quarters HaulBook ships rate files for. */
export const iftaStatus = () => ({ configured: true, rateFiles: bundledQuarters() });
export { isMember, jurisdictionName };
