// "Optimize stop order" on a multi-stop load: preview (current vs optimized: miles, drive time, cost, window problems)
// and the body for applying it through the normal load edit (so miles, facilities, tracking and the driver's push
// all happen as for any other stop change).
import { sql } from '../db';
import { profileFor } from '../trucks';
import { routingSettings, RoutingError, type RoutingSettings } from './config';
import { fuelPriceFor, routeOptions, type CostRates } from './cost';
import { travelMatrix, type LatLng } from './matrix';
import { driveMinutes, lastSeen, loadStops, visitedKeys, type LoadStop } from './places';
import { evaluateSequence, optimizeSequence, type SeqStop, type SequenceEval, type SequenceInput, type Violation } from './solver';

const DONE = new Set(['delivered', 'invoiced', 'paid']);
const MI = 1609.344;

export interface OrderSummary {
  stops: { key: string; type: string; label: string; city: string; name: string | null; at: string | null; eta: string | null; lateMin: number | null; locked: boolean }[];
  miles: number;
  driveMin: number;
  fuel: number;
  tolls: number | null;
  driver: number;
  cost: number;
  problems: string[];
}

async function companySettings(companyId: string) {
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  return (typeof c?.settings === 'string' ? JSON.parse(c.settings) : c?.settings) ?? {};
}

/** Truck MPG (its own, else the company's), and the fuel price and driver cost. */
export async function costRates(companyId: string, settings: any, truckId?: string | null): Promise<CostRates & { fuelPriceSource: 'purchases' | 'default' }> {
  const rs = routingSettings(settings);
  let mpg = rs.mpg;
  if (truckId) {
    const [t] = await sql`select mpg from trucks where id = ${truckId} and "companyId" = ${companyId}`;
    if (Number(t?.mpg) > 0) mpg = Number(t.mpg);
  }
  const f = await fuelPriceFor(companyId, settings);
  return { mpg, fuelPrice: f.price, driverCostPerHour: rs.driverCostPerHour, fuelPriceSource: f.source };
}

function problemText(v: Violation, byKey: Map<string, LoadStop>) {
  const name = (k: string) => { const s = byKey.get(k); return s ? `${s.label} (${s.city})` : k; };
  if (v.kind === 'late') return `${name(v.key)}: ${v.minutes >= 90 ? `${Math.floor(v.minutes / 60)} h ${v.minutes % 60} min` : `${v.minutes} min`} late for the appointment`;
  if (v.kind === 'hours') return `${Math.round(v.minutes / 6) / 10} h more driving than the driver has left`;
  if (v.kind === 'precedence') return `${name(v.key)} comes before ${name(v.before)}`;
  return `No truck route to ${name(v.key)}`;
}

/** The preview: current order vs the best order, with what locks what. */
export async function previewStopOrder(companyId: string, loadId: string, opts: { fixFirst?: boolean; lockedKeys?: string[]; hosMode?: 'soft' | 'hard' } = {}) {
  const [l] = await sql`select * from loads where id = ${loadId} and "companyId" = ${companyId}`;
  if (!l) throw new RoutingError(404, 'Load not found');
  const load = { ...l, stops: typeof l.stops === 'string' ? JSON.parse(l.stops) : l.stops ?? [] };
  if (DONE.has(load.status)) throw new RoutingError(409, `This load is ${load.status}. Its stops can't be reordered.`);
  const settings = await companySettings(companyId);
  const rs = routingSettings(settings);
  const stops = await loadStops(companyId, load);
  if (stops.length < 3) throw new RoutingError(422, 'Only loads with three or more stops can be reordered.');
  const missing = stops.filter((s) => !s.point);
  if (missing.length) throw new RoutingError(422, `We couldn't place ${missing.map((s) => s.city).join(', ')} on the map. Check the address or set the pin.`);
  const visited = await visitedKeys(load, stops);
  const locked = new Set<string>([...(opts.lockedKeys ?? []).filter((k) => stops.some((s) => s.key === k))]);
  if (opts.fixFirst ?? true) locked.add(stops[0].key);
  // Stops already reached are history: they stay where they are and the search starts after them.
  const done = stops.filter((s) => visited.has(s.key));
  const firstOpen = stops.findIndex((s) => !visited.has(s.key));
  const doneIsPrefix = done.every((s) => stops.indexOf(s) < firstOpen) || firstOpen < 0;
  if (!doneIsPrefix) throw new RoutingError(409, 'The truck has reached stops out of order. Fix the stop times before reordering.');
  const open = stops.slice(firstOpen < 0 ? stops.length : firstOpen);
  const truckId = load.truckId ?? null;
  const seen = load.status === 'in_transit' ? await lastSeen(companyId, truckId, load.driverId) : null;
  const from: LatLng | null = seen ?? (done.length ? done[done.length - 1].point : null);
  const profile = await profileFor(companyId, settings, truckId);
  const points = [...(from ? [from] : []), ...open.map((s) => s.point!)];
  const mx = await travelMatrix(companyId, points, profile);
  const off = from ? 1 : 0;
  const grace = rs.apptGraceMin * 60;
  const t = (x: string | null) => (x ? Math.floor(Date.parse(x) / 1000) : null);
  const seq: SeqStop[] = open.map((s, i) => {
    const at = t(s.at);
    return { key: s.key, node: i + off, serviceSec: rs.serviceMin * 60, window: at != null ? { start: at, end: at + grace } : null, locked: locked.has(s.key) };
  });
  // Every open pickup before every open delivery (the freight is on board from the pickups to the drops).
  const precedence: [string, string][] = [];
  for (const p of open.filter((s) => s.type === 'pickup')) for (const d of open.filter((s) => s.type === 'delivery')) precedence.push([p.key, d.key]);
  const hours = load.driverId ? (await driveMinutes(companyId, [load.driverId])).get(load.driverId) : undefined;
  // From the truck: now. Otherwise the day starts at the first appointment (the first stop's when it stays first).
  const starts = (locked.has(open[0]?.key) && seq[0]?.window?.start != null ? [seq[0].window!.start!] : seq.map((s) => s.window?.start ?? Infinity)).filter(Number.isFinite) as number[];
  const startTime = from || !starts.length ? Math.floor(Date.now() / 1000) : Math.min(...starts);
  const input: SequenceInput = {
    matrix: mx, start: from ? { node: 0 } : null, startTime, stops: seq, precedence,
    hos: hours != null ? { driveSec: hours * 60, hard: (opts.hosMode ?? rs.hosMode) === 'hard' } : null,
  };
  const res = optimizeSequence(input);
  const current = open.map((_, i) => i);
  const rates = await costRates(companyId, settings, truckId);
  const byKey = new Map(stops.map((s) => [s.key, s]));
  const summary = async (order: number[], ev: SequenceEval): Promise<OrderSummary> => {
    const seqStops = order.map((i) => open[i]);
    const routePts = [...(from ? [from] : []), ...seqStops.map((s) => s.point!)];
    const r = await routeOptions(companyId, routePts, profile, rates, rs.timeTolerancePct);
    const pick = r.options[r.picked] ?? null;
    const lateBy = new Map(ev.violations.filter((v) => v.kind === 'late').map((v) => [(v as any).key, (v as any).minutes as number]));
    return {
      stops: [
        ...done.map((s) => ({ key: s.key, type: s.type, label: s.label, city: s.city, name: s.name, at: s.at, eta: null, lateMin: null, locked: true })),
        ...seqStops.map((s, k) => ({ key: s.key, type: s.type, label: s.label, city: s.city, name: s.name, at: s.at, eta: new Date(ev.arrivals[k] * 1000).toISOString(), lateMin: lateBy.get(s.key) ?? null, locked: locked.has(s.key) })),
      ],
      // Miles and time from the matrix (the same numbers the search used); money from the picked toll-aware route.
      miles: Math.round(ev.meters / MI),
      driveMin: Math.round(ev.driveSec / 60),
      fuel: pick?.fuel ?? 0,
      tolls: pick ? pick.tolls : null,
      driver: pick?.driver ?? 0,
      cost: pick?.total ?? 0,
      problems: ev.violations.map((v) => problemText(v, byKey)),
    };
  };
  const cur = await summary(current, evaluateSequence(input, current));
  const best = await summary(res.order, res.eval);
  const changed = res.order.some((v, i) => v !== i);
  return {
    loadId: load.id,
    status: load.status,
    source: mx.source,
    note: mx.note,
    exact: res.exact,
    searchMs: Math.round(res.ms),
    startsFrom: seen ? `Truck position (${seen.source === 'eld' ? 'ELD' : 'driver phone'})` : done.length ? `Last stop reached (${done[done.length - 1].city})` : null,
    hoursLeftMin: hours ?? null,
    hosMode: opts.hosMode ?? rs.hosMode,
    fuelPrice: rates.fuelPrice,
    fuelPriceSource: rates.fuelPriceSource,
    mpg: rates.mpg,
    needsConfirm: load.status === 'in_transit',
    current: cur,
    optimized: changed ? best : cur,
    changed,
    order: changed ? best.stops.map((s) => s.key) : cur.stops.map((s) => s.key),
    savings: { miles: cur.miles - best.miles, driveMin: cur.driveMin - best.driveMin, cost: Math.round((cur.cost - best.cost) * 100) / 100 },
  };
}

/**
 * Check an order and turn it into a load edit body (PATCH /loads/:id). Rules: a delivered load never changes; stops the
 * truck has reached keep their place; the first stop is a pickup and the last a delivery; a load on the road
 * (picked up) needs confirm = true. Throws RoutingError with a plain message (409 needsConfirm for the confirm).
 */
export async function stopOrderPatch(companyId: string, loadId: string, order: unknown, confirm: boolean) {
  const [l] = await sql`select * from loads where id = ${loadId} and "companyId" = ${companyId}`;
  if (!l) throw new RoutingError(404, 'Load not found');
  const load = { ...l, stops: typeof l.stops === 'string' ? JSON.parse(l.stops) : l.stops ?? [] };
  if (DONE.has(load.status)) throw new RoutingError(409, `This load is ${load.status}. Its stops can't be reordered.`);
  const stops = await loadStops(companyId, load);
  const keys = stops.map((s) => s.key);
  if (!Array.isArray(order) || order.length !== keys.length || new Set(order).size !== keys.length || !order.every((k) => keys.includes(String(k))))
    throw new RoutingError(422, 'The new order must list every stop of the load once.');
  const next = (order as string[]).map((k) => stops.find((s) => s.key === k)!);
  if (next.every((s, i) => s.key === keys[i])) return null; // nothing to change
  const visited = await visitedKeys(load, stops);
  const moved = [...visited].filter((k) => keys.indexOf(k) !== (order as string[]).indexOf(k));
  if (moved.length) throw new RoutingError(422, `The truck has already been to ${moved.map((k) => stops.find((s) => s.key === k)!.city).join(', ')}. Those stops stay where they are.`);
  if (next[0].type !== 'pickup') throw new RoutingError(422, 'The first stop must be a pickup.');
  if (next[next.length - 1].type !== 'delivery') throw new RoutingError(422, 'The last stop must be a delivery.');
  if (load.status === 'in_transit' && !confirm)
    throw new RoutingError(409, "This load is on the road. The driver's stop list will change and they'll get a message. Apply anyway?", { needsConfirm: true });
  const first = next[0], last = next[next.length - 1], mid = next.slice(1, -1);
  return {
    pickupCity: first.city,
    pickupAt: first.at ?? new Date(load.pickupAt).toISOString(),
    deliveryCity: last.city,
    deliveryAt: last.at ?? new Date(load.deliveryAt).toISOString(),
    // The pickup and delivery places follow their stop (facility by address; none = cleared).
    pickupAddress: first.address ?? '',
    deliveryAddress: last.address ?? '',
    stops: mid.map((s) => ({
      city: s.city, type: s.type,
      at: s.at ?? undefined,
      ref: s.key === 'pickup' ? load.pickupNumber || undefined : s.ref,
      facilityId: s.facilityId ?? undefined,
    })),
  };
}

export type { RoutingSettings };
