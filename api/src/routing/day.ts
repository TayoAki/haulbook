// Daily multi-drop routes (the office's Routes screen): pick a day, the stops (that day's local loads and/or a CSV of
// addresses with windows) and the trucks → solve → per-truck routes and the stops that didn't fit, with reasons.
// "Create loads" turns a plan into loads (CSV stops) and assignments (existing loads) through the normal load API.
import { id, json, rows, sql } from '../db';
import { parseCsv } from '../csv';
import { matchOrCreate } from '../facilities';
import { currentTruckId, profileFor } from '../trucks';
import { routingSettings, RoutingError, routingEnv } from './config';
import { costRates } from './stop-order';
import { travelMatrix, type LatLng } from './matrix';
import { driveMinutes, lastSeen, loadStops, yardPoint } from './places';
import { solveRoutes, type Job, type Vehicle } from './solver';
import { tripCost } from './cost';

const MI = 1609.344;
export const MAX_STOPS = 150;
export const MAX_TRUCKS = 30;
/** A load counts as local when pickup and delivery are within this many straight-line miles. */
export const LOCAL_MILES = 150;

export const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

/** Epoch seconds of a wall-clock time on a day in a time zone. */
export function zoned(day: string, hhmm: string, tz: string) {
  const [y, mo, d] = day.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
  const asIfUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return Math.floor((guess - (asIfUtc - guess)) / 1000);
}
/** "07:30" or "7:30" or "730" or an ISO time → "07:30". Null if not a time. */
export function hhmm(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const iso = /T(\d{2}):(\d{2})/.exec(s);
  const m = iso ?? /^(\d{1,2}):?(\d{2})\s*(am|pm)?$/i.exec(s);
  if (!m) return null;
  let h = Number(m[1]);
  const mi = Number(m[2]);
  const ap = (m as RegExpExecArray)[3]?.toLowerCase();
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (h > 23 || mi > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

async function companyOf(companyId: string) {
  const [c] = await sql`select name, settings from companies where id = ${companyId}`;
  const settings = (typeof c?.settings === 'string' ? JSON.parse(c.settings) : c?.settings) ?? {};
  return { settings, tz: (settings.timeZone as string) || 'America/Chicago' };
}

/** Trucks with a driver today, where each starts, hours left and capacity. */
export async function availableTrucks(companyId: string, settings: any) {
  const rs = routingSettings(settings);
  const list = rows<any>(await sql`select t.id, t.unit, t.mpg, t."capacityPallets", t."capacityLbs", a."driverId", u.name as "driverName"
    from trucks t left join truck_assignments a on a."truckId" = t.id and a."endsAt" is null left join users u on u.id = a."driverId" and u.active
    where t."companyId" = ${companyId} and t.active order by t.unit`);
  const yard = await yardPoint(companyId, rs);
  const hours = await driveMinutes(companyId, list.map((t) => t.driverId).filter(Boolean));
  const out = [];
  const seen = new Set<string>();
  for (const t of list) {
    if (seen.has(t.id)) continue; // a team: one row per truck (first driver)
    seen.add(t.id);
    const pos = t.driverId ? await lastSeen(companyId, t.id, t.driverId) : null;
    const start = pos ? { lat: pos.lat, lng: pos.lng, label: pos.source === 'eld' ? 'ELD position' : "Driver's phone", source: pos.source } : yard ? { ...yard, label: 'Yard', source: 'yard' as const } : null;
    out.push({
      id: t.id, unit: t.unit, driverId: t.driverId ?? null, driverName: t.driverName ?? null,
      mpg: Number(t.mpg) > 0 ? Number(t.mpg) : null, capacityPallets: t.capacityPallets ?? null, capacityLbs: t.capacityLbs ?? null,
      start, driveMinLeft: t.driverId ? hours.get(t.driverId) ?? null : null,
      ready: !!t.driverId && !!start,
      why: !t.driverId ? 'No driver on this truck.' : !start ? 'Unknown start: set the yard address in routing settings.' : null,
    });
  }
  return out;
}

/** The day's stops to choose from: booked loads picking up that day, local ones first. */
export async function dayView(companyId: string, day: string) {
  if (!isDay(day)) throw new RoutingError(422, 'Pick a day.');
  const { settings, tz } = await companyOf(companyId);
  const from = new Date(zoned(day, '00:00', tz) * 1000), to = new Date(from.getTime() + 864e5);
  const loads = rows<any>(await sql`select l.*, u.name as "driverName" from loads l left join users u on u.id = l."driverId"
    where l."companyId" = ${companyId} and l.status = 'booked' and l."pickupAt" >= ${from} and l."pickupAt" < ${to} order by l."pickupAt"`);
  const candidates = [];
  for (const l of loads) {
    const st = await loadStops(companyId, { ...l, stops: typeof l.stops === 'string' ? JSON.parse(l.stops) : l.stops ?? [] });
    const a = st[0].point, b = st[st.length - 1].point;
    const straight = a && b ? Math.round(Math.hypot((a.lat - b.lat) * 69, (a.lng - b.lng) * 69 * Math.cos((a.lat * Math.PI) / 180))) : null;
    candidates.push({
      loadId: l.id, loadNumber: l.loadNumber, pickupCity: l.pickupCity, deliveryCity: l.deliveryCity, pickupAt: new Date(l.pickupAt).toISOString(), deliveryAt: new Date(l.deliveryAt).toISOString(),
      stops: st.length, driverName: l.driverName ?? null, weightLbs: l.weightLbs ?? null, local: straight !== null && straight <= LOCAL_MILES, miles: l.miles ?? straight, placed: st.every((s) => !!s.point),
    });
  }
  candidates.sort((x, y) => Number(y.local) - Number(x.local));
  return { day, timeZone: tz, settings: routingSettings(settings), candidates, trucks: await availableTrucks(companyId, settings) };
}

export interface CsvStop { address: string; name?: string; city?: string; windowStart?: string | null; windowEnd?: string | null; serviceMin?: number | null; pallets?: number | null; weightLbs?: number | null; rate?: number | null; ref?: string }

const HEADERS: Record<string, keyof CsvStop> = {
  address: 'address', street: 'address', location: 'address', name: 'name', customer: 'name', company: 'name', city: 'city',
  from: 'windowStart', open: 'windowStart', window_start: 'windowStart', windowstart: 'windowStart', earliest: 'windowStart', start: 'windowStart',
  to: 'windowEnd', close: 'windowEnd', window_end: 'windowEnd', windowend: 'windowEnd', latest: 'windowEnd', end: 'windowEnd', by: 'windowEnd',
  service: 'serviceMin', service_min: 'serviceMin', minutes: 'serviceMin', pallets: 'pallets', weight: 'weightLbs', weight_lbs: 'weightLbs', lbs: 'weightLbs',
  rate: 'rate', amount: 'rate', ref: 'ref', reference: 'ref', po: 'ref', order: 'ref',
};

/** A CSV of addresses with windows (header row required). Returns the stops and plain problems per line. */
export function parseStopsCsv(text: string): { stops: CsvStop[]; problems: string[] } {
  const table = parseCsv(text).filter((r) => r.some((c) => c.trim()));
  if (!table.length) return { stops: [], problems: ['The file is empty.'] };
  const head = table[0].map((h) => HEADERS[h.trim().toLowerCase().replace(/[\s-]+/g, '_')] ?? null);
  if (!head.includes('address')) return { stops: [], problems: ['The first row needs an "address" column.'] };
  const stops: CsvStop[] = [], problems: string[] = [];
  table.slice(1).forEach((r, i) => {
    const o: any = {};
    head.forEach((k, c) => { if (k && r[c] !== undefined && r[c].trim() !== '') o[k] = r[c].trim(); });
    const line = i + 2;
    if (!o.address) { problems.push(`Line ${line}: no address.`); return; }
    for (const k of ['windowStart', 'windowEnd'] as const) if (o[k] !== undefined) { const t = hhmm(o[k]); if (!t) { problems.push(`Line ${line}: "${o[k]}" is not a time.`); return; } o[k] = t; }
    for (const k of ['serviceMin', 'pallets', 'weightLbs', 'rate'] as const) if (o[k] !== undefined) { const n = Number(String(o[k]).replace(/[$,]/g, '')); if (!Number.isFinite(n) || n < 0) { problems.push(`Line ${line}: ${k} is not a number.`); return; } o[k] = n; }
    stops.push(o);
  });
  return { stops, problems };
}

const cleanStop = (s: any): CsvStop => ({
  address: String(s?.address ?? '').trim().slice(0, 200), name: s?.name ? String(s.name).slice(0, 80) : undefined, city: s?.city ? String(s.city).slice(0, 80) : undefined,
  windowStart: hhmm(s?.windowStart), windowEnd: hhmm(s?.windowEnd), serviceMin: Number(s?.serviceMin) >= 0 && s?.serviceMin !== null && s?.serviceMin !== '' && s?.serviceMin !== undefined ? Number(s.serviceMin) : null,
  pallets: Number(s?.pallets) > 0 ? Number(s.pallets) : null, weightLbs: Number(s?.weightLbs) > 0 ? Number(s.weightLbs) : null, rate: Number(s?.rate) > 0 ? Number(s.rate) : null, ref: s?.ref ? String(s.ref).slice(0, 60) : undefined,
});

/** "1200 Main St, Dallas, TX 75201" → "Dallas, TX" (for the load's city fields). */
export function cityOf(address: string) {
  const parts = address.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 3) return `${parts[parts.length - 2]}, ${parts[parts.length - 1].replace(/\s+\d{5}(-\d{4})?$/, '')}`;
  return address;
}

interface PlanStop { ref: string; kind: 'pickup' | 'drop'; source: 'load' | 'csv'; loadId?: string; loadNumber?: string; csv?: CsvStop; label: string; address: string | null; city: string; point: LatLng | null; facilityId?: string | null }

/** Optimize the day. Stores the plan and returns it. */
export async function planDay(companyId: string, userId: string, b: any) {
  const day = b?.day ?? b?.date;
  if (!isDay(day)) throw new RoutingError(422, 'Pick a day.');
  const { settings, tz } = await companyOf(companyId);
  const rs = routingSettings(settings);
  const loadIds: string[] = Array.isArray(b.loadIds) ? [...new Set<string>(b.loadIds.map(String))] : [];
  let csvStops: CsvStop[] = Array.isArray(b.stops) ? b.stops.map(cleanStop) : [];
  const problems: string[] = [];
  if (typeof b.csv === 'string' && b.csv.trim()) {
    const p = parseStopsCsv(b.csv);
    csvStops = [...csvStops, ...p.stops];
    problems.push(...p.problems);
  }
  csvStops = csvStops.filter((s) => s.address.length >= 5);
  if (!loadIds.length && !csvStops.length) throw new RoutingError(422, 'Add stops: pick loads or import addresses.');
  if (loadIds.length + csvStops.length > MAX_STOPS) throw new RoutingError(422, `Up to ${MAX_STOPS} stops at a time.`);
  const all = await availableTrucks(companyId, settings);
  const wanted: string[] = Array.isArray(b.truckIds) && b.truckIds.length ? b.truckIds.map(String) : all.filter((t) => t.ready).map((t) => t.id);
  const trucks = all.filter((t) => wanted.includes(t.id));
  if (!trucks.length) throw new RoutingError(422, 'Pick at least one truck with a driver.');
  if (trucks.length > MAX_TRUCKS) throw new RoutingError(422, `Up to ${MAX_TRUCKS} trucks at a time.`);
  const notReady = trucks.filter((t) => !t.ready);
  if (notReady.length) throw new RoutingError(422, `${notReady.map((t) => t.unit).join(', ')}: ${notReady[0].why}`);

  // ---- places
  const yard = await yardPoint(companyId, rs);
  const jobsIn: { pickup?: PlanStop; drop: PlanStop; window?: [number, number] | null; pickupWindow?: [number, number] | null; serviceSec: number; demand: { pallets?: number; weight?: number }; id: string }[] = [];
  const unplaced: { ref: string; label: string; reason: string; text: string }[] = [];
  if (loadIds.length) {
    const ls = rows<any>(await sql`select * from loads where "companyId" = ${companyId} and id in ${sql(loadIds)}`);
    if (ls.length !== loadIds.length) throw new RoutingError(422, 'Some loads were not found.');
    for (const l of ls) {
      if (l.status !== 'booked') throw new RoutingError(409, `Load #${l.loadNumber} is ${l.status.replace('_', ' ')}: only booked loads can be planned.`);
      const st = await loadStops(companyId, { ...l, stops: typeof l.stops === 'string' ? JSON.parse(l.stops) : l.stops ?? [] });
      const p = st[0], d = st[st.length - 1];
      const ref = `load:${l.id}`;
      const label = `#${l.loadNumber} ${p.city} → ${d.city}`;
      if (!p.point || !d.point) { unplaced.push({ ref, label, reason: 'not_found', text: "Pickup or delivery isn't on the map. Check the address." }); continue; }
      // Local loads: picked up from the pickup time, delivered by the delivery time.
      const pu = Math.floor(Date.parse(l.pickupAt) / 1000), de = Math.floor(Date.parse(l.deliveryAt) / 1000);
      jobsIn.push({
        id: ref, serviceSec: rs.serviceMin * 60, demand: { weight: l.weightLbs ?? undefined },
        pickup: { ref, kind: 'pickup', source: 'load', loadId: l.id, loadNumber: l.loadNumber, label: `#${l.loadNumber} pickup`, address: p.address, city: p.city, point: p.point },
        drop: { ref, kind: 'drop', source: 'load', loadId: l.id, loadNumber: l.loadNumber, label: `#${l.loadNumber} delivery`, address: d.address, city: d.city, point: d.point },
        pickupWindow: [pu, de], window: [pu, de],
      });
    }
  }
  for (let i = 0; i < csvStops.length; i++) {
    const s = csvStops[i];
    const ref = `csv:${i}`;
    const label = s.name ? `${s.name}, ${s.address}` : s.address;
    const f = await matchOrCreate(companyId, { address: s.address, name: s.name }, { geocode: true });
    if (!f || f.lat == null || f.lng == null) { unplaced.push({ ref, label, reason: 'not_found', text: f?.geocodeError ?? 'Address not found on the map.' }); continue; }
    const ws = s.windowStart ? zoned(day, s.windowStart, tz) : null, we = s.windowEnd ? zoned(day, s.windowEnd, tz) : null;
    if (ws !== null && we !== null && we < ws) { unplaced.push({ ref, label, reason: 'window', text: 'The window closes before it opens.' }); continue; }
    jobsIn.push({
      id: ref, serviceSec: (s.serviceMin ?? rs.serviceMin) * 60, demand: { pallets: s.pallets ?? undefined, weight: s.weightLbs ?? undefined },
      drop: { ref, kind: 'drop', source: 'csv', csv: s, label, address: f.address, city: s.city || cityOf(f.address), point: { lat: Number(f.lat), lng: Number(f.lng) }, facilityId: f.id },
      window: ws !== null || we !== null ? [ws ?? 0, we ?? 4102444800] : null,
    });
  }

  // ---- nodes: truck starts, the yard (end of day), then the stops
  const points: LatLng[] = [];
  const nodeOf = (p: LatLng) => { points.push(p); return points.length - 1; };
  const startNodes = trucks.map((t) => nodeOf(t.start!));
  const yardNode = rs.returnToYard && yard ? nodeOf(yard) : null;
  const jobs: Job[] = jobsIn.map((j) => ({
    id: j.id, node: nodeOf(j.drop.point!), serviceSec: j.serviceSec, demand: j.demand,
    window: j.window ? { start: j.window[0], end: j.window[1] } : null,
    pickup: j.pickup ? { node: nodeOf(j.pickup.point!), serviceSec: j.serviceSec, window: j.pickupWindow ? { start: j.pickupWindow[0], end: j.pickupWindow[1] } : null } : null,
  }));
  // One profile for the matrix: the company default (trucks on a day route are usually alike). Per-truck MPG still counts for cost.
  const profile = await profileFor(companyId, settings, null);
  const mx = await travelMatrix(companyId, points, profile);
  const shiftStart = zoned(day, rs.shiftStart, tz), shiftEnd = zoned(day, rs.shiftEnd, tz);
  const now = Math.floor(Date.now() / 1000);
  const vehicles: Vehicle[] = trucks.map((t, i) => ({
    id: t.id, startNode: startNodes[i], endNode: yardNode, shiftStart: now > shiftStart && now < shiftEnd ? now : shiftStart, shiftEnd,
    capacity: { pallets: t.capacityPallets, weight: t.capacityLbs },
    driveSec: t.driveMinLeft != null ? t.driveMinLeft * 60 : 11 * 3600, hosHard: (b.hosMode ?? rs.hosMode) === 'hard',
  }));
  const res = solveRoutes({ matrix: mx, vehicles, jobs, timeLimitMs: routingEnv.timeLimitMs });

  // ---- result
  const byId = new Map(jobsIn.map((j) => [j.id, j]));
  const truckRates = new Map<string, Awaited<ReturnType<typeof costRates>>>();
  for (const t of trucks) truckRates.set(t.id, await costRates(companyId, settings, t.id));
  const routesOut = res.routes.map((r, i) => {
    const t = trucks[i];
    const rates = truckRates.get(t.id)!;
    const c = tripCost({ mode: 'estimate', meters: r.meters, seconds: r.driveSec, tolls: null, tollList: [] }, rates);
    return {
      truckId: t.id, unit: t.unit, driverId: t.driverId, driverName: t.driverName, start: t.start,
      stops: r.stops.map((s) => {
        const j = byId.get(s.jobId)!;
        const ps = s.kind === 'pickup' ? j.pickup! : j.drop;
        return { ref: s.jobId, kind: s.kind, source: ps.source, loadId: ps.loadId ?? null, loadNumber: ps.loadNumber ?? null, label: ps.label, address: ps.address, city: ps.city, lat: ps.point!.lat, lng: ps.point!.lng,
          facilityId: ps.facilityId ?? null, csv: ps.csv ?? null,
          eta: new Date(s.arrive * 1000).toISOString(), startAt: new Date(s.start * 1000).toISOString(), departAt: new Date(s.depart * 1000).toISOString(),
          windowStart: s.kind === 'pickup' ? isoOrNull(j.pickupWindow?.[0]) : isoOrNull(j.window?.[0]), windowEnd: s.kind === 'pickup' ? isoOrNull(j.pickupWindow?.[1]) : isoOrNull(j.window?.[1]) };
      }),
      miles: Math.round(r.meters / MI), driveMin: Math.round(r.driveSec / 60), waitMin: Math.round(r.waitSec / 60),
      startAt: new Date(vehicles[i].shiftStart * 1000).toISOString(), endAt: new Date(r.endTime * 1000).toISOString(),
      hoursOverMin: Math.round(r.hosOverSec / 60), driveMinLeft: t.driveMinLeft, load: r.load,
      capacity: { pallets: t.capacityPallets, lbs: t.capacityLbs },
      fuel: c.fuel, gallons: c.gallons, driverCost: c.driver, cost: c.total, returnsToYard: yardNode !== null,
    };
  });
  const unassigned = [
    ...unplaced,
    ...res.unassigned.map((u) => ({ ref: u.jobId, label: byId.get(u.jobId)!.drop.label, reason: u.reason, text: u.text })),
  ];
  const result = {
    day, timeZone: tz, source: mx.source, note: mx.note, searchMs: Math.round(res.ms), timedOut: res.timedOut,
    routes: routesOut, unassigned, problems, yard: yardNode !== null ? yard : null,
    totals: { stops: routesOut.reduce((n, r) => n + r.stops.length, 0), miles: routesOut.reduce((n, r) => n + r.miles, 0), driveMin: routesOut.reduce((n, r) => n + r.driveMin, 0), cost: Math.round(routesOut.reduce((n, r) => n + r.cost, 0) * 100) / 100 },
  };
  const planId = id('rp');
  await sql`insert into route_plans (id, "companyId", day, input, result, "createdBy") values (${planId}, ${companyId}, ${day}, ${json({ loadIds, stops: csvStops, truckIds: trucks.map((t) => t.id), hosMode: b.hosMode ?? rs.hosMode })}::jsonb, ${json(result)}::jsonb, ${userId})`;
  return { id: planId, ...result, committedAt: null };
}

const isoOrNull = (s: number | null | undefined) => (s != null && s > 0 && s < 4102444800 ? new Date(s * 1000).toISOString() : null);

export async function getPlan(companyId: string, planId: string) {
  const [p] = await sql`select * from route_plans where id = ${planId} and "companyId" = ${companyId}`;
  if (!p) throw new RoutingError(404, 'Route plan not found');
  const result = typeof p.result === 'string' ? JSON.parse(p.result) : p.result;
  const committed = typeof p.committed === 'string' ? JSON.parse(p.committed) : p.committed;
  return { id: p.id, ...result, committedAt: p.committedAt ? new Date(p.committedAt).toISOString() : null, committed: committed ?? null };
}

export type Caller = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;

/**
 * "Create loads": per truck route, existing loads are assigned to the truck's driver and truck (load edit), and CSV
 * stops become one multi-stop load (or more, past 11 drops) through the normal booking (POST /loads). Drivers get the
 * usual push. Runs once per plan.
 */
export async function commitPlan(companyId: string, planId: string, b: any, call: Caller) {
  const plan = await getPlan(companyId, planId);
  if (plan.committedAt) throw new RoutingError(409, 'Loads were already created from this plan.');
  const { settings } = await companyOf(companyId);
  const rs = routingSettings(settings);
  const rates: Record<string, number> = {};
  for (const r of Array.isArray(b?.routes) ? b.routes : []) if (r?.truckId && Number(r.rate) > 0) rates[String(r.truckId)] = Number(r.rate);
  const only: string[] | null = Array.isArray(b?.truckIds) ? b.truckIds.map(String) : null;
  const routes = (plan.routes as any[]).filter((r) => r.stops.length && (!only || only.includes(r.truckId)));
  // Check first, change after: every CSV route needs a rate.
  for (const r of routes) {
    const csv = r.stops.filter((s: any) => s.source === 'csv');
    if (csv.length && !(rates[r.truckId] > 0) && !(csv.reduce((a: number, s: any) => a + (s.csv?.rate ?? 0), 0) > 0))
      throw new RoutingError(422, `Enter a rate for ${r.unit}'s route.`, { truckId: r.truckId });
  }
  const created: string[] = [], assigned: string[] = [], failed: { truckId: string; error: string }[] = [];
  for (const r of routes) {
    const driverId = r.driverId ?? (await sql`select "driverId" from truck_assignments where "truckId" = ${r.truckId} and "endsAt" is null limit 1`)[0]?.driverId ?? null;
    if (!driverId) { failed.push({ truckId: r.truckId, error: `${r.unit} has no driver now.` }); continue; }
    for (const loadId of [...new Set<string>(r.stops.filter((s: any) => s.source === 'load').map((s: any) => s.loadId))]) {
      const res = await call('PATCH', `/loads/${loadId}`, { driverId, truckId: r.truckId });
      if (res.status === 200) assigned.push(loadId); else failed.push({ truckId: r.truckId, error: res.json?.error ?? `Load not assigned (${res.status}).` });
    }
    const drops = r.stops.filter((s: any) => s.source === 'csv');
    if (!drops.length) continue;
    const totalRate = rates[r.truckId] ?? drops.reduce((a: number, s: any) => a + (s.csv?.rate ?? 0), 0);
    const parts: any[][] = [];
    for (let i = 0; i < drops.length; i += 11) parts.push(drops.slice(i, i + 11));
    const startLabel = rs.yardAddress || r.start?.label || 'Yard';
    const mmdd = String(plan.day).slice(5).replace('-', '');
    for (let k = 0; k < parts.length; k++) {
      const part = parts[k];
      const last = part[part.length - 1];
      const share = Math.round((totalRate * part.length / drops.length) * 100) / 100;
      const body = {
        loadNumber: `R${mmdd}-${String(r.unit).replace(/\s+/g, '')}${parts.length > 1 ? `-${k + 1}` : ''}-${planId.slice(-4)}`,
        source: 'other', rate: share, driverId, truckId: r.truckId,
        pickupCity: k === 0 ? cityOf(startLabel) : part[0].city, pickupAt: k === 0 ? r.startAt : part[0].eta,
        ...(k === 0 && rs.yardAddress ? { pickupAddress: rs.yardAddress } : {}),
        deliveryCity: last.city, deliveryAt: last.eta, deliveryAddress: last.address ?? '',
        stops: part.slice(0, -1).map((s: any) => ({ city: s.city, type: 'delivery', at: s.eta, ref: s.csv?.ref ?? s.csv?.name ?? undefined, address: s.address ?? undefined })),
        notes: `Route ${plan.day}: ${part.length} drops. ${part.map((s: any, i: number) => `${i + 1}. ${s.label}${s.csv?.windowEnd ? ` (by ${s.csv.windowEnd})` : ''}`).join('; ')}`.slice(0, 2000),
        allowDuplicate: true,
      };
      const res = await call('POST', '/loads', body);
      if (res.status === 201) created.push(res.json.id); else failed.push({ truckId: r.truckId, error: res.json?.error ?? `Load not created (${res.status}).` });
    }
  }
  const committed = { created, assigned, failed };
  if (created.length || assigned.length) await sql`update route_plans set "committedAt" = now(), committed = ${json(committed)}::jsonb where id = ${planId}`;
  return committed;
}

