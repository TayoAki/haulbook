// Fuel- and toll-aware routes: HERE Routing v8 (truck) with return=summary,tolls, asked three ways (fastest with
// alternatives, shortest, no toll roads). Each option is costed:
//   fuel   = miles ÷ truck MPG × the company's average $/gal over the last 30 days of fuel purchases (else a default)
//   tolls  = HERE's toll fares (the cheapest way to pay each toll)
//   driver = drive hours × driver cost per hour (optional)
// and the cheapest option within the office's time tolerance of the fastest is picked.
//
//   tripCost(route, rates)          pure
//   pickRoute(options, tolerance)   pure
//   routeOptions(companyId, points, profile, rates)
//   fuelPriceFor(companyId, settings)
import { createHash } from 'node:crypto';
import { sql } from '../db';
import { env } from '../env';
import { recordCost } from '../plans';
import type { TruckProfile } from '../trucks';
import { hereRouting, routingSettings } from './config';
import { estimatePair, type LatLng } from './matrix';

export interface RawRoute {
  mode: 'fast' | 'short' | 'no_tolls' | 'alternative' | 'estimate';
  meters: number;
  seconds: number;
  /** USD. Null = unknown (estimate). */
  tolls: number | null;
  tollList: { name: string; amount: number }[];
}
export interface CostRates {
  mpg: number;
  fuelPrice: number;
  driverCostPerHour: number;
}
export interface Costed extends RawRoute {
  miles: number;
  driveMin: number;
  gallons: number;
  fuel: number;
  driver: number;
  total: number;
}
export interface RouteOption extends Costed {
  label: string;
  tags: ('fastest' | 'shortest' | 'cheapest' | 'picked')[];
}

const cents = (x: number) => Math.round(x * 100) / 100;
const MI = 1609.344;
/** HERE list price for a truck route with toll costs, per call. Recorded for the margin report; check it against the contract. */
export const HERE_TOLL_ROUTE_COST = 5.5 / 1000;
const VERSION = 'here-v8-truck-tolls-1';

/** Cost of one route. Pure. */
export function tripCost(r: RawRoute, rates: CostRates): Costed {
  const miles = r.meters / MI;
  const gallons = rates.mpg > 0 ? miles / rates.mpg : 0;
  const fuel = cents(gallons * rates.fuelPrice);
  const driver = cents((r.seconds / 3600) * rates.driverCostPerHour);
  const tolls = r.tolls === null ? null : cents(r.tolls);
  return { ...r, tolls, miles: Math.round(miles), driveMin: Math.round(r.seconds / 60), gallons: Math.round(gallons * 10) / 10, fuel, driver, total: cents(fuel + (tolls ?? 0) + driver) };
}

/** The cheapest route that is at most tolerancePct slower than the fastest. Ties: faster wins. Pure. */
export function pickRoute(options: Costed[], tolerancePct: number) {
  if (!options.length) return -1;
  const fastest = Math.min(...options.map((o) => o.seconds));
  const limit = fastest * (1 + Math.max(0, tolerancePct) / 100) + 1e-9;
  let best = -1;
  options.forEach((o, i) => {
    if (o.seconds > limit) return;
    if (best < 0 || o.total < options[best].total - 1e-9 || (Math.abs(o.total - options[best].total) <= 1e-9 && o.seconds < options[best].seconds)) best = i;
  });
  return best;
}

const LABEL: Record<RawRoute['mode'], string> = { fast: 'Fastest', short: 'Shortest', no_tolls: 'No toll roads', alternative: 'Other route', estimate: 'Estimate' };

/** Tag and pick. Options that are the same road (same miles and minutes) are shown once. */
export function rankOptions(raw: RawRoute[], rates: CostRates, tolerancePct: number): { options: RouteOption[]; picked: number } {
  const seen = new Set<string>();
  const costed = raw.map((r) => tripCost(r, rates)).filter((c) => {
    const k = `${Math.round(c.meters / 100)}|${Math.round(c.seconds / 30)}|${c.tolls ?? 'x'}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const options: RouteOption[] = costed.map((c) => ({ ...c, label: LABEL[c.mode], tags: [] }));
  if (!options.length) return { options, picked: -1 };
  const by = (f: (o: RouteOption) => number) => options.reduce((b, o, i) => (f(o) < f(options[b]) ? i : b), 0);
  options[by((o) => o.seconds)].tags.push('fastest');
  options[by((o) => o.meters)].tags.push('shortest');
  options[by((o) => o.total)].tags.push('cheapest');
  const picked = pickRoute(options, tolerancePct);
  if (picked >= 0) options[picked].tags.push('picked');
  return { options, picked };
}

// ---------------------------------------------------------------- HERE

class TollsDown extends Error {}

/** One HERE truck route call with tolls. Returns every route in the answer (alternatives included). */
async function hereRoutes(companyId: string, points: LatLng[], p: TruckProfile, mode: 'fast' | 'short' | 'no_tolls', signal: AbortSignal): Promise<RawRoute[]> {
  const ll = (x: LatLng) => `${x.lat},${x.lng}`;
  const q = new URLSearchParams({
    transportMode: 'truck', routingMode: mode === 'short' ? 'short' : 'fast', origin: ll(points[0]), destination: ll(points[points.length - 1]),
    return: 'summary,tolls', currency: 'USD', apiKey: env.mileage.hereKey,
  });
  for (const v of points.slice(1, -1)) q.append('via', `${ll(v)}!passThrough=false`);
  if (mode === 'fast') q.set('alternatives', '2');
  if (mode === 'no_tolls') q.set('avoid[features]', 'tollRoad');
  q.set('vehicle[height]', String(p.heightCm));
  q.set('vehicle[grossWeight]', String(p.grossWeightKg));
  if (p.axleCount) q.set('vehicle[axleCount]', String(p.axleCount));
  if (p.hazmat) q.set('vehicle[shippedHazardousGoods]', p.hazmat);
  let res: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(`${env.mileage.hereRouterUrl}/routes?${q}`, { signal });
    } catch (e) {
      throw new TollsDown(signal.aborted ? 'timeout' : (e as Error).message);
    }
    await recordCost(companyId, 'here_route_tolls', HERE_TOLL_ROUTE_COST);
    if (res.ok || !(res.status === 429 || res.status >= 500)) break;
    if (attempt === 0) await Bun.sleep(150 + Math.random() * 350);
  }
  if (!res!.ok) {
    if (res!.status === 400) return []; // no truck route this way (e.g. no toll-free road)
    throw new TollsDown(`HERE route ${res!.status}`);
  }
  const j = (await res!.json()) as any;
  return (j?.routes ?? []).map((r: any, i: number): RawRoute => {
    let meters = 0, seconds = 0, tolls = 0;
    const tollList: RawRoute['tollList'] = [];
    for (const s of r.sections ?? []) {
      meters += Number(s.summary?.length ?? 0);
      seconds += Number(s.summary?.duration ?? 0);
      const items: any[] = s.tolls ?? [];
      if (items.length) {
        for (const t of items) {
          // Several fares = several ways to pay the same toll (cash, transponder): the cheapest counts.
          const fares = (t.fares ?? []).map((f: any) => Number((f.convertedPrice ?? f.price)?.value)).filter((x: number) => Number.isFinite(x));
          if (!fares.length) continue;
          const amount = Math.min(...fares);
          tolls += amount;
          tollList.push({ name: String(t.tollSystem ?? t.fares?.[0]?.name ?? 'Toll'), amount: cents(amount) });
        }
      } else if (s.summary?.tolls?.total) tolls += Number((s.summary.tolls.total.convertedPrice ?? s.summary.tolls.total).value ?? 0);
    }
    return { mode: i === 0 ? mode : 'alternative', meters, seconds, tolls: cents(tolls), tollList };
  });
}

const optionsHash = (points: LatLng[], p: TruckProfile) =>
  createHash('sha256').update(JSON.stringify({ v: VERSION, pts: points.map((x) => [x.lat.toFixed(5), x.lng.toFixed(5)]), pr: [p.heightCm, p.grossWeightKg, p.axleCount ?? null, p.hazmat || ''] })).digest('hex').slice(0, 32);

/**
 * The route choices through these points (in order) for this truck, costed with these rates. HERE results are cached
 * (the costing is redone each time, so a new fuel price shows at once). Without HERE: one straight-line estimate, tolls unknown.
 */
export async function routeOptions(companyId: string, points: LatLng[], profile: TruckProfile, rates: CostRates, tolerancePct: number, opts: { timeoutMs?: number } = {}) {
  let raw: RawRoute[] = [];
  let source: 'here' | 'estimate' = 'here';
  let note: string | null = null;
  if (points.length < 2) return { options: [], picked: -1, source: 'estimate' as const, note: 'Needs two places.' };
  if (hereRouting()) {
    const hash = optionsHash(points, profile);
    const [hit] = await sql`select data from route_cost_cache where hash = ${hash} and "fetchedAt" > now() - make_interval(days => ${Math.min(env.mileage.cacheDays, 7)})`;
    if (hit) raw = typeof hit.data === 'string' ? JSON.parse(hit.data) : hit.data;
    else {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 8000);
      try {
        for (const mode of ['fast', 'short', 'no_tolls'] as const) raw.push(...(await hereRoutes(companyId, points, profile, mode, ac.signal)));
        if (raw.length) await sql`insert into route_cost_cache (hash, data) values (${hash}, ${JSON.stringify(raw)}::jsonb) on conflict (hash) do update set data = excluded.data, "fetchedAt" = now()`;
        else note = 'No truck route found through these stops.';
      } catch (e) {
        if (!(e instanceof TollsDown)) throw e;
        raw = [];
        note = e.message === 'timeout' ? 'The map service was slow: miles and fuel are estimates, tolls unknown.' : 'The map service is unavailable: miles and fuel are estimates, tolls unknown.';
      } finally {
        clearTimeout(timer);
      }
    }
  } else note = 'Map service not set up: miles and fuel are estimates, tolls unknown.';
  if (!raw.length) {
    source = 'estimate';
    let meters = 0, seconds = 0;
    for (let i = 1; i < points.length; i++) { const e = estimatePair(points[i - 1], points[i]); meters += e.m; seconds += e.sec; }
    raw = [{ mode: 'estimate', meters, seconds, tolls: null, tollList: [] }];
  }
  return { ...rankOptions(raw, rates, tolerancePct), source, note };
}

/** The company's average diesel price over the last 30 days of fuel purchases, else the configured default. */
export async function fuelPriceFor(companyId: string, settings: any): Promise<{ price: number; source: 'purchases' | 'default'; gallons: number }> {
  const [r] = await sql`select sum(coalesce("pricePerGallon", "totalAmount" / nullif(gallons, 0)) * gallons) / nullif(sum(gallons), 0) as p, coalesce(sum(gallons), 0) as g
    from fuel_purchases where "companyId" = ${companyId} and "purchasedAt" > now() - interval '30 days' and status <> 'rejected'
      and gallons > 0 and coalesce("pricePerGallon", "totalAmount") > 0 and coalesce("fuelType", 'diesel') = 'diesel'`;
  const p = Number(r?.p);
  if (Number.isFinite(p) && p > 0) return { price: Math.round(p * 1000) / 1000, source: 'purchases', gallons: Math.round(Number(r.g)) };
  return { price: routingSettings(settings).fuelPrice, source: 'default', gallons: 0 };
}
