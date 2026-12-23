// Mileage: one module for truck miles, empty (deadhead) miles and rate per mile.
//   routeLoad(companyId, loadId)  works out miles for a saved load and writes them (unless locked)
//   quote(companyId, input)       the same for a load that isn't saved yet (Book a load)
//   rpm(load, extras)             pure, in rpm.ts
// Geocoding, routing, caching and the provider (HERE today, PC*MILER later) stay inside.
import { createHash } from 'node:crypto';
import { row, sql, setFields } from './db';
import { env, has } from './env';
import { allows, recordCost, requireFeature } from './plans';
import { milesMismatch, rpm } from './rpm';
import { currentTruckId, profileFor, type TruckProfile } from './trucks';

export class MileageError extends Error {
  constructor(public status: 402 | 404 | 422 | 501, message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------- providers

export interface LatLng { lat: number; lng: number }
/** The provider is down, slow or refused us. Booking carries on without miles. */
export class ProviderDown extends Error {}

export interface RoutingProvider {
  name: 'here' | 'fake' | 'pcmiler';
  version: string;
  /** null = no such place. */
  geocode(query: string, ctx: CallCtx): Promise<(LatLng & { label?: string }) | null>;
  /** Metres along a truck route through the points in order. null = no truck route. */
  route(points: LatLng[], profile: TruckProfile, ctx: CallCtx): Promise<number | null>;
}
interface CallCtx { companyId: string; signal: AbortSignal }

// HERE prices (Base Plan, per transaction, after the free tier). Recorded per call so the margin report sees them.
const HERE_COST = { geocode: 0.83 / 1000, route: 2.75 / 1000 };

async function hereGet(url: string, kind: 'geocode' | 'route', ctx: CallCtx) {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { signal: ctx.signal });
    } catch (e) {
      throw new ProviderDown(ctx.signal.aborted ? 'timeout' : `HERE unreachable: ${(e as Error).message}`);
    }
    await recordCost(ctx.companyId, `here_${kind}`, HERE_COST[kind]);
    if (res.ok) return res.json() as Promise<any>;
    if (res.status === 400 && kind === 'route') return null; // e.g. no truck route between the points
    if ((res.status === 429 || res.status >= 500) && attempt === 0) {
      await Bun.sleep(150 + Math.random() * 350);
      continue;
    }
    throw new ProviderDown(`HERE ${kind} ${res.status}`);
  }
}

const here: RoutingProvider = {
  name: 'here',
  version: 'here-v8-truck-fast',
  async geocode(q, ctx) {
    const u = `${env.mileage.hereGeocodeUrl}/geocode?q=${encodeURIComponent(q)}&in=countryCode:USA,CAN,MEX&limit=1&apiKey=${encodeURIComponent(env.mileage.hereKey)}`;
    const j = await hereGet(u, 'geocode', ctx);
    const it = j?.items?.[0];
    if (!it?.position) return null;
    return { lat: it.position.lat, lng: it.position.lng, label: it.address?.label ?? it.title };
  },
  async route(points, p, ctx) {
    const ll = (x: LatLng) => `${x.lat},${x.lng}`;
    const q = new URLSearchParams({ transportMode: 'truck', routingMode: 'fast', origin: ll(points[0]), destination: ll(points[points.length - 1]), return: 'summary', apiKey: env.mileage.hereKey });
    for (const v of points.slice(1, -1)) q.append('via', `${ll(v)}!passThrough=false`);
    q.set('vehicle[height]', String(p.heightCm));
    q.set('vehicle[grossWeight]', String(p.grossWeightKg));
    if (p.axleCount) q.set('vehicle[axleCount]', String(p.axleCount));
    if (p.hazmat) q.set('vehicle[shippedHazardousGoods]', p.hazmat);
    const j = await hereGet(`${env.mileage.hereRouterUrl}/routes?${q}`, 'route', ctx);
    const r = j?.routes?.[0];
    if (!r?.sections?.length) return null;
    return r.sections.reduce((t: number, s: any) => t + Number(s.summary?.length ?? 0), 0);
  },
};

/** Demo / offline provider: a small table of cities and straight-line distance × 1.18 for roads. No network, no cost. */
const FAKE_CITIES: Record<string, LatLng> = {
  'DALLAS, TX': { lat: 32.7767, lng: -96.797 }, 'ATLANTA, GA': { lat: 33.749, lng: -84.388 }, 'MEMPHIS, TN': { lat: 35.1495, lng: -90.049 },
  'CHICAGO, IL': { lat: 41.8781, lng: -87.6298 }, 'LAREDO, TX': { lat: 27.5306, lng: -99.4803 }, 'COLUMBUS, OH': { lat: 39.9612, lng: -82.9988 },
  'HOUSTON, TX': { lat: 29.7604, lng: -95.3698 }, 'NASHVILLE, TN': { lat: 36.1627, lng: -86.7816 }, 'KANSAS CITY, MO': { lat: 39.0997, lng: -94.5786 },
  'DENVER, CO': { lat: 39.7392, lng: -104.9903 }, 'BIRMINGHAM, AL': { lat: 33.5186, lng: -86.8104 }, 'CHARLOTTE, NC': { lat: 35.2271, lng: -80.8431 },
  'PHOENIX, AZ': { lat: 33.4484, lng: -112.074 }, 'JACKSONVILLE, FL': { lat: 30.3322, lng: -81.6557 }, 'OKLAHOMA CITY, OK': { lat: 35.4676, lng: -97.5164 },
  'ST. LOUIS, MO': { lat: 38.627, lng: -90.1994 }, 'LITTLE ROCK, AR': { lat: 34.7465, lng: -92.2896 }, 'LOUISVILLE, KY': { lat: 38.2527, lng: -85.7585 },
  'JACKSON, TN': { lat: 35.6145, lng: -88.8139 }, 'SPRINGFIELD, MO': { lat: 37.209, lng: -93.2923 }, 'JOPLIN, MO': { lat: 37.0842, lng: -94.5133 },
  'INDIANAPOLIS, IN': { lat: 39.7684, lng: -86.1581 }, 'TORONTO, ON': { lat: 43.6532, lng: -79.3832 }, 'LOS ANGELES, CA': { lat: 34.0522, lng: -118.2437 },
};
const haversineM = (a: LatLng, b: LatLng) => {
  const R = 6371000, rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const fake: RoutingProvider = {
  name: 'fake',
  version: 'fake-1',
  async geocode(q) {
    const p = FAKE_CITIES[placeKey(q)];
    return p ? { ...p, label: q } : null;
  },
  async route(points) {
    let m = 0;
    for (let i = 1; i < points.length; i++) m += haversineM(points[i - 1], points[i]) * 1.18;
    return Math.round(m);
  },
};

function provider(): RoutingProvider | null {
  if (!has.mileage()) return null;
  return env.mileage.provider === 'fake' ? fake : here;
}

/**
 * Plan 07: a street address to a point, through the same provider (HERE) as truck miles. Costed per call.
 * null = not configured or no such place; throws ProviderDown when the provider is down or slow.
 * Callers keep the answer on their own record (facilities), so there is no place cache here.
 */
export async function geocodeAddress(companyId: string, address: string, timeoutMs = env.mileage.timeoutMs) {
  const p = provider();
  if (!p || !address.trim()) return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await p.geocode(address.trim(), { companyId, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}
export const geocoderConfigured = () => !!provider();

export const mileageStatus = () => ({ provider: has.mileage() ? env.mileage.provider : 'off', configured: has.mileage() });

// ---------------------------------------------------------------- caches

/** "springfield,  mo" -> "SPRINGFIELD, MO" */
export const placeKey = (city: string) => city.trim().toUpperCase().replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ');
const metresToMiles = (m: number) => Math.round(m / 1609.344);

async function geocodeCached(p: RoutingProvider, city: string, ctx: CallCtx) {
  const key = placeKey(city);
  const [hit] = await sql`select lat, lng from places where key = ${key} and provider = ${p.name} and "fetchedAt" > now() - make_interval(days => ${env.mileage.cacheDays})`;
  if (hit) return { lat: Number(hit.lat), lng: Number(hit.lng) };
  const g = await p.geocode(city.trim(), ctx);
  if (!g) return null;
  if (!ctx.signal.aborted)
    await sql`insert into places (key, lat, lng, label, provider) values (${key}, ${g.lat}, ${g.lng}, ${g.label ?? null}, ${p.name})
      on conflict (key) do update set lat = excluded.lat, lng = excluded.lng, label = excluded.label, provider = excluded.provider, "fetchedAt" = now()`;
  return { lat: g.lat, lng: g.lng };
}

/** Routing is a pure function of the points and the truck profile: same hash, no new call. */
export const routeHash = (p: RoutingProvider, points: LatLng[], profile: TruckProfile) =>
  createHash('sha256').update(JSON.stringify({ v: p.version, pts: points.map((x) => [x.lat.toFixed(5), x.lng.toFixed(5)]), pr: [profile.heightCm, profile.grossWeightKg, profile.axleCount ?? null, profile.hazmat || ''] })).digest('hex').slice(0, 32);

async function routeCached(p: RoutingProvider, points: LatLng[], profile: TruckProfile, ctx: CallCtx) {
  const hash = routeHash(p, points, profile);
  const [hit] = await sql`select meters from route_cache where hash = ${hash} and "fetchedAt" > now() - make_interval(days => ${env.mileage.cacheDays})`;
  if (hit) return { meters: Number(hit.meters), hash };
  const meters = await p.route(points, profile, ctx);
  if (meters === null) return { meters: null, hash };
  if (!ctx.signal.aborted)
    await sql`insert into route_cache (hash, meters, provider, version) values (${hash}, ${Math.round(meters)}, ${p.name}, ${p.version})
      on conflict (hash) do update set meters = excluded.meters, "fetchedAt" = now()`;
  return { meters, hash };
}

// ---------------------------------------------------------------- the module

export interface RouteInput {
  pickupCity: string;
  deliveryCity: string;
  stops?: { city: string }[];
  pickupAt?: string;
  driverId?: string | null;
  truckId?: string | null;
  /** Skip this load when looking for the previous delivery. */
  selfId?: string;
}
export interface RouteResult {
  routedMiles: number | null;
  deadheadMiles: number | null;
  /** City the empty miles start from (previous delivery). */
  deadheadFrom: string | null;
  /** Why there are no empty miles, in plain words. */
  deadheadNote: string | null;
  hash: string | null;
  version: string;
  source: 'here' | 'fake' | 'pcmiler';
  /** A problem that stopped routing (city not found, provider down, timeout). */
  error: string | null;
  retry: boolean;
}

async function companySettings(companyId: string) {
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  return (typeof c?.settings === 'string' ? JSON.parse(c.settings) : c?.settings) ?? {};
}

/** Miles are worked out for this company: provider set up, plan includes it, and the company hasn't turned it off (demo: off). */
export async function autoMilesOn(companyId: string, settings?: any) {
  if (!provider()) return false;
  const s = settings ?? (await companySettings(companyId));
  if (!(s.autoMiles ?? companyId !== 'co_demo')) return false;
  return !env.billingEnforce || (await allows(companyId, 'mileage'));
}

async function compute(companyId: string, input: RouteInput, settings: any, signal: AbortSignal): Promise<RouteResult> {
  const p = provider()!;
  const ctx = { companyId, signal };
  const base = { version: p.version, source: p.name, retry: false } as const;
  const cities = [input.pickupCity, ...(input.stops ?? []).map((s) => s.city), input.deliveryCity].map((c) => String(c ?? '').trim()).filter(Boolean);
  if (cities.length < 2) return { ...base, routedMiles: null, deadheadMiles: null, deadheadFrom: null, deadheadNote: null, hash: null, error: 'Add pickup and delivery cities to see miles.' };
  const profile = await profileFor(companyId, settings, input.truckId);
  try {
    const points: LatLng[] = [];
    for (const c of cities) {
      const g = await geocodeCached(p, c, ctx);
      if (!g) return { ...base, routedMiles: null, deadheadMiles: null, deadheadFrom: null, deadheadNote: null, hash: null, error: `We couldn't find ${c}. Check the spelling.` };
      points.push(g);
    }
    const loaded = await routeCached(p, points, profile, ctx);
    if (loaded.meters === null)
      return { ...base, routedMiles: null, deadheadMiles: null, deadheadFrom: null, deadheadNote: null, hash: loaded.hash, error: `No truck route found from ${cities[0]} to ${cities[cities.length - 1]}.` };
    // Empty miles: from the same truck's (or, without a truck, the same driver's) last delivery before this pickup.
    let deadheadMiles: number | null = null, deadheadFrom: string | null = null, deadheadNote: string | null = null;
    const hours = Number(settings.deadheadHours) > 0 ? Number(settings.deadheadHours) : 72;
    if (!input.driverId && !input.truckId) deadheadNote = 'Assign a driver to see empty miles.';
    else if (!input.pickupAt) deadheadNote = 'Add the pickup time to see empty miles.';
    else {
      const who = input.truckId ? sql`"truckId" = ${input.truckId}` : sql`("driverId" = ${input.driverId!} or "coDriverId" = ${input.driverId!})`;
      const [prev] = await sql`select "deliveryCity" from loads where "companyId" = ${companyId} and ${who} and id <> ${input.selfId ?? ''}
          and coalesce("deliveredAt", "deliveryAt") <= ${input.pickupAt} and coalesce("deliveredAt", "deliveryAt") >= ${new Date(Date.parse(input.pickupAt) - hours * 3600e3).toISOString()}
          and not exists (select 1 from accessorials a where a."loadId" = loads.id and a.type = 'tonu' and a.status <> 'rejected')
        order by coalesce("deliveredAt", "deliveryAt") desc limit 1`;
      if (!prev) deadheadNote = `No delivery in the ${hours} hours before this pickup.`;
      else if (placeKey(prev.deliveryCity) === placeKey(cities[0])) { deadheadMiles = 0; deadheadFrom = prev.deliveryCity; }
      else {
        const from = await geocodeCached(p, prev.deliveryCity, ctx);
        const leg = from ? await routeCached(p, [from, points[0]], profile, ctx) : null;
        if (leg?.meters != null) { deadheadMiles = metresToMiles(leg.meters); deadheadFrom = prev.deliveryCity; }
        else deadheadNote = `Couldn't route empty miles from ${prev.deliveryCity}.`;
      }
    }
    return { ...base, routedMiles: metresToMiles(loaded.meters), deadheadMiles, deadheadFrom, deadheadNote, hash: loaded.hash, error: null };
  } catch (e) {
    if (!(e instanceof ProviderDown)) throw e;
    const slow = e.message === 'timeout';
    return { ...base, routedMiles: null, deadheadMiles: null, deadheadFrom: null, deadheadNote: null, hash: null, retry: true,
      error: slow ? 'Miles not calculated: the map service was slow. Retry miles.' : 'Miles not calculated: the map service is unavailable. Retry miles.' };
  }
}

/** Run with the save's time budget. A slow provider never blocks booking. */
async function withTimeout(companyId: string, input: RouteInput, settings: any): Promise<RouteResult> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), env.mileage.timeoutMs);
  try {
    return await compute(companyId, input, settings, ac.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Is the load's invoice out of draft (exported, sent or paid)? Then its miles are fixed. */
async function invoiceLocked(loadId: string) {
  const [i] = await sql`select 1 from invoices where "loadId" = ${loadId} and status not in ('draft', 'void') limit 1`;
  return !!i;
}

/**
 * Work out miles for a saved load and store them. Writes `miles` only when they came from routing before
 * (or were blank) and aren't locked. Typed and rate con miles stay; the routed miles are stored next to them.
 * Loads whose invoice left draft are never re-routed.
 */
export async function routeLoad(companyId: string, loadId: string, opts: { force?: boolean } = {}) {
  const settings = await companySettings(companyId);
  if (!(await autoMilesOn(companyId, settings))) return { skipped: 'off' as const };
  const [l] = await sql`select * from loads where id = ${loadId} and "companyId" = ${companyId}`;
  if (!l) throw new MileageError(404, 'Load not found');
  const load = row<any>(l);
  if (await invoiceLocked(loadId)) {
    if (!load.milesLocked) await sql`update loads set "milesLocked" = true where id = ${loadId}`;
    return { skipped: 'invoiced' as const };
  }
  const truckId = load.truckId ?? (await currentTruckId(companyId, load.driverId));
  const r = await withTimeout(companyId, { pickupCity: load.pickupCity, deliveryCity: load.deliveryCity, stops: load.stops, pickupAt: load.pickupAt, driverId: load.driverId, truckId, selfId: load.id }, settings);
  const auto = !load.milesLocked && (!load.milesSource || load.milesSource === r.source || load.milesSource === 'here');
  const same = r.hash && r.hash === load.routeHash && !r.error && !load.milesNote && r.deadheadMiles === (load.deadheadMiles ?? null) && (!auto || load.miles === r.routedMiles);
  if (!opts.force && same) return { skipped: 'unchanged' as const, result: r };
  const patch: Record<string, unknown> = {
    routedMiles: r.routedMiles, deadheadMiles: r.deadheadMiles, deadheadFrom: r.deadheadFrom, routeHash: r.hash,
    routeVersion: r.routedMiles !== null ? r.version : load.routeVersion ?? null,
    routedAt: r.routedMiles !== null ? new Date().toISOString() : load.routedAt ?? null,
    milesNote: r.error,
  };
  if (auto) {
    patch.miles = r.routedMiles;
    patch.milesSource = r.routedMiles !== null ? r.source : null;
  }
  await sql`update loads set ${setFields(patch)} where id = ${loadId}`;
  return { result: r };
}

export const requireMileage = (companyId: string) => requireFeature(companyId, 'mileage');

/** Book a load, before saving: miles, empty miles, RPM and warnings. */
export async function quote(companyId: string, b: RouteInput & { rate?: number; miles?: number | null; milesSource?: string }) {
  const settings = await companySettings(companyId);
  const agreed = Number(b.miles) > 0 ? Math.round(Number(b.miles)) : null;
  const truckId = b.truckId ?? (await currentTruckId(companyId, b.driverId));
  let r: RouteResult | null = null;
  if (await autoMilesOn(companyId, settings)) r = await withTimeout(companyId, { ...b, truckId }, settings);
  const miles = agreed ?? r?.routedMiles ?? null;
  const warnings: string[] = [];
  if (r?.error) warnings.push(r.error);
  const mm = milesMismatch(agreed, r?.routedMiles, b.milesSource === 'typed' ? 'Typed miles' : 'Rate con');
  if (mm) warnings.push(mm);
  return {
    configured: !!provider(),
    autoMiles: await autoMilesOn(companyId, settings),
    routedMiles: r?.routedMiles ?? null,
    deadheadMiles: r?.deadheadMiles ?? null,
    deadheadFrom: r?.deadheadFrom ?? null,
    deadheadNote: r?.deadheadNote ?? null,
    miles,
    milesSource: agreed ? (b.milesSource === 'typed' ? 'typed' : 'rate_con') : r?.routedMiles != null ? r.source : null,
    source: r?.source ?? null,
    version: r?.version ?? null,
    truckId,
    rpm: rpm({ rate: Number(b.rate) || 0, miles, deadheadMiles: r?.deadheadMiles ?? null }),
    warnings,
    retry: !!r?.retry,
  };
}

/**
 * Lat/lng for a city, for ELD stop detection (plan 13): the places cache first, then the geocoder when truck
 * miles are on. Null when the city can't be placed (detention then falls back to the driver's times).
 */
export async function placeFor(companyId: string, city: string): Promise<LatLng | null> {
  const key = placeKey(city ?? '');
  if (!key) return null;
  const [hit] = await sql`select lat, lng from places where key = ${key}`;
  if (hit) return { lat: Number(hit.lat), lng: Number(hit.lng) };
  const p = provider();
  if (!p) return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), env.mileage.timeoutMs);
  try {
    return await geocodeCached(p, city, { companyId, signal: ac.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- truck match (point-to-point legs)

/** Straight-line distance in miles. */
export const straightMiles = (a: LatLng, b: LatLng) => haversineM(a, b) / 1609.344;

/**
 * A city as a point without any network call: the places cache (any provider), then the demo city table.
 * Used for the "estimate" fallback when routing is off or down. Null = can't place it.
 */
export async function cachedPoint(city: string): Promise<LatLng | null> {
  const key = placeKey(city ?? '');
  if (!key) return null;
  const [hit] = await sql`select lat, lng from places where key = ${key}`;
  if (hit) return { lat: Number(hit.lat), lng: Number(hit.lng) };
  return FAKE_CITIES[key] ?? null;
}

/**
 * Truck miles for one leg (city or point to city or point) through the routing provider, with the same geocode and
 * route caches as load miles. Null when routing is off, a place isn't found or there is no truck route; throws
 * ProviderDown when the provider is down or slow. Either way the caller falls back to an estimate. Kept small so a matrix module can replace it later.
 */
export async function legMiles(companyId: string, from: LatLng | string, to: LatLng | string, profile: TruckProfile, signal: AbortSignal): Promise<{ miles: number; source: RoutingProvider['name'] } | null> {
  const p = provider();
  if (!p || signal.aborted) return null;
  const ctx = { companyId, signal };
  const a = typeof from === 'string' ? await geocodeCached(p, from, ctx) : from;
  const b = typeof to === 'string' ? await geocodeCached(p, to, ctx) : to;
  if (!a || !b) return null;
  if (straightMiles(a, b) < 0.5) return { miles: 0, source: p.name };
  const r = await routeCached(p, [a, b], profile, ctx);
  return r.meters === null ? null : { miles: metresToMiles(r.meters), source: p.name };
}
export const routingOn = () => !!provider();
