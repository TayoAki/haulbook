// Travel time and distance between N points for a truck: HERE Matrix Routing v8 (truck mode, the company/truck
// routing profile: height, weight, axles, hazmat), cached per pair, each call costed.
// Without HERE (MILEAGE_PROVIDER off or fake, or HERE down): straight line × 1.2 at 50 mph, labelled "estimate".
//
//   travelMatrix(companyId, points, profile)  -> { sec, m, source, estimated }
//   estimateMatrix(points)                    -> the fallback alone (pure)
import { createHash } from 'node:crypto';
import { sql } from '../db';
import { env } from '../env';
import { recordCost } from '../plans';
import type { TruckProfile } from '../trucks';
import { hereRouting, routingEnv } from './config';
import type { Matrix } from './solver';

export interface LatLng { lat: number; lng: number }
export interface MatrixResult extends Matrix {
  /** here = every pair from HERE (now or cached); estimate = at least one pair is a straight-line estimate. */
  source: 'here' | 'estimate';
  /** How many pairs are estimates. */
  estimated: number;
  /** Why estimates were used, in plain words (null when all pairs came from HERE). */
  note: string | null;
}

export const ROAD_FACTOR = 1.2;
export const ESTIMATE_MPS = (50 * 1609.344) / 3600; // 50 mph in metres per second
/** HERE list price per matrix element (one origin-destination pair), recorded per call for the margin report. Check it against the contract. */
export const HERE_MATRIX_COST_PER_ELEMENT = 2.75 / 1000 / 10;
const MATRIX_VERSION = 'here-matrix-v8-truck-fast';

export function haversineM(a: LatLng, b: LatLng) {
  const R = 6371000, rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
/** One pair, estimated: road metres and seconds. */
export const estimatePair = (a: LatLng, b: LatLng) => {
  const m = Math.round(haversineM(a, b) * ROAD_FACTOR);
  return { m, sec: Math.round(m / ESTIMATE_MPS) };
};

/** Straight line × 1.2 at 50 mph for every pair. */
export function estimateMatrix(points: LatLng[], note = 'Map service not set up: straight-line estimates.'): MatrixResult {
  const n = points.length;
  const sec = points.map(() => new Array<number>(n).fill(0)), m = points.map(() => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const e = estimatePair(points[i], points[j]);
      sec[i][j] = e.sec; m[i][j] = e.m;
    }
  return { sec, m, source: 'estimate', estimated: n * (n - 1), note };
}

const r5 = (x: number) => x.toFixed(5);
const profileKey = (p: TruckProfile) => [p.heightCm, p.grossWeightKg, p.axleCount ?? null, p.hazmat || ''];
export const pairHash = (a: LatLng, b: LatLng, p: TruckProfile) =>
  createHash('sha256').update(JSON.stringify({ v: MATRIX_VERSION, a: [r5(a.lat), r5(a.lng)], b: [r5(b.lat), r5(b.lng)], pr: profileKey(p) })).digest('hex').slice(0, 32);

class MatrixDown extends Error {}

/** The vehicle part of a HERE request, in HERE's units (cm, kg). */
const vehicleOf = (p: TruckProfile) => ({
  height: p.heightCm,
  grossWeight: p.grossWeightKg,
  ...(p.axleCount ? { axleCount: p.axleCount } : {}),
  ...(p.hazmat ? { shippedHazardousGoods: [p.hazmat] } : {}),
});

/**
 * Region mode (a circle of at most 400 km across) allows 500 × 500 in one synchronous call; flexible mode (anywhere)
 * allows 15 × 100. Region mode when all the points fit, flexible otherwise.
 */
function regionFor(points: LatLng[]) {
  const c = { lat: points.reduce((a, p) => a + p.lat, 0) / points.length, lng: points.reduce((a, p) => a + p.lng, 0) / points.length };
  const r = Math.max(...points.map((p) => haversineM(c, p)));
  return r <= 190000 ? { region: { type: 'autoCircle', margin: 10000 }, maxO: 500, maxD: 500 } : { region: { type: 'world' }, maxO: 15, maxD: 100 };
}

async function hereMatrix(companyId: string, origins: LatLng[], destinations: LatLng[], profile: TruckProfile, region: object, signal: AbortSignal) {
  const body = {
    origins: origins.map((p) => ({ lat: p.lat, lng: p.lng })),
    destinations: destinations.map((p) => ({ lat: p.lat, lng: p.lng })),
    regionDefinition: region,
    transportMode: 'truck',
    routingMode: 'fast',
    matrixAttributes: ['travelTimes', 'distances'],
    vehicle: vehicleOf(profile),
  };
  const url = `${routingEnv.matrixUrl}/matrix?async=false&apiKey=${encodeURIComponent(env.mileage.hereKey)}`;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    } catch (e) {
      throw new MatrixDown(signal.aborted ? 'timeout' : (e as Error).message);
    }
    await recordCost(companyId, 'here_matrix', origins.length * destinations.length * HERE_MATRIX_COST_PER_ELEMENT);
    if (res.ok) {
      const j = (await res.json()) as any;
      const mx = j?.matrix;
      if (!mx || !Array.isArray(mx.travelTimes) || !Array.isArray(mx.distances)) throw new MatrixDown('HERE matrix: no matrix in the answer');
      return { times: mx.travelTimes as number[], dists: mx.distances as number[], errors: (mx.errorCodes ?? []) as number[], nd: destinations.length };
    }
    if ((res.status === 429 || res.status >= 500) && attempt === 0) { await Bun.sleep(150 + Math.random() * 350); continue; }
    throw new MatrixDown(`HERE matrix ${res.status}`);
  }
}

/**
 * Seconds and metres between every pair of points for this truck. Cached pairs cost nothing; missing pairs are asked
 * of HERE in as few calls as the limits allow. Pairs HERE can't route stay Infinity (no truck route). Never throws for
 * a provider problem: missing pairs fall back to the estimate and the result says so.
 */
export async function travelMatrix(companyId: string, points: LatLng[], profile: TruckProfile, opts: { timeoutMs?: number } = {}): Promise<MatrixResult> {
  const n = points.length;
  if (!hereRouting()) return estimateMatrix(points);
  const sec = points.map(() => new Array<number>(n).fill(0)), m = points.map(() => new Array<number>(n).fill(0));
  const hashes = new Map<string, [number, number][]>();
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      if (Math.abs(points[i].lat - points[j].lat) < 1e-6 && Math.abs(points[i].lng - points[j].lng) < 1e-6) continue; // same place
      const h = pairHash(points[i], points[j], profile);
      hashes.set(h, [...(hashes.get(h) ?? []), [i, j]]);
    }
  const missing = new Set<string>(hashes.keys());
  const keys = [...hashes.keys()];
  for (let k = 0; k < keys.length; k += 5000) {
    const part = keys.slice(k, k + 5000);
    const hits = await sql`select hash, seconds, meters from route_matrix_cache where hash in ${sql(part)} and "fetchedAt" > now() - make_interval(days => ${env.mileage.cacheDays})`;
    for (const h of hits) {
      for (const [i, j] of hashes.get(h.hash)!) { sec[i][j] = Number(h.seconds); m[i][j] = Number(h.meters); }
      missing.delete(h.hash);
    }
  }
  if (!missing.size) return { sec, m, source: 'here', estimated: 0, note: null };

  // Ask HERE for the rows that have a missing pair (all columns: the cache fills up for next time).
  const rowsNeeded = [...new Set([...missing].flatMap((h) => hashes.get(h)!.map(([i]) => i)))].sort((a, b) => a - b);
  const { region, maxO, maxD } = regionFor(points);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? routingEnv.matrixTimeoutMs);
  let note: string | null = null;
  const fresh: { hash: string; seconds: number; meters: number }[] = [];
  try {
    for (let a = 0; a < rowsNeeded.length; a += maxO) {
      const rowIdx = rowsNeeded.slice(a, a + maxO);
      for (let b = 0; b < n; b += maxD) {
        const colIdx = Array.from({ length: Math.min(maxD, n - b) }, (_, k) => b + k);
        const r = await hereMatrix(companyId, rowIdx.map((i) => points[i]), colIdx.map((j) => points[j]), profile, region, ac.signal);
        rowIdx.forEach((i, oi) => colIdx.forEach((j, di) => {
          if (i === j) return;
          const k = oi * r.nd + di;
          const err = r.errors[k] ?? 0;
          const t = r.times[k], d = r.dists[k];
          const h = pairHash(points[i], points[j], profile);
          if (!missing.has(h)) return;
          if (err !== 0 || !(t >= 0) || !(d >= 0)) { for (const [x, y] of hashes.get(h)!) { sec[x][y] = Infinity; m[x][y] = Infinity; } missing.delete(h); return; }
          for (const [x, y] of hashes.get(h)!) { sec[x][y] = Math.round(t); m[x][y] = Math.round(d); }
          missing.delete(h);
          fresh.push({ hash: h, seconds: Math.round(t), meters: Math.round(d) });
        }));
      }
    }
  } catch (e) {
    if (!(e instanceof MatrixDown)) throw e;
    note = e.message === 'timeout' ? 'The map service was slow: some times are straight-line estimates.' : 'The map service is unavailable: some times are straight-line estimates.';
  } finally {
    clearTimeout(timer);
  }
  for (let k = 0; k < fresh.length; k += 1000) {
    const part = fresh.slice(k, k + 1000).map((f) => ({ ...f, provider: 'here' }));
    await sql`insert into route_matrix_cache ${sql(part, 'hash', 'seconds', 'meters', 'provider')}
      on conflict (hash) do update set seconds = excluded.seconds, meters = excluded.meters, "fetchedAt" = now()`;
  }
  let estimated = 0;
  for (const h of missing) for (const [i, j] of hashes.get(h)!) { const e = estimatePair(points[i], points[j]); sec[i][j] = e.sec; m[i][j] = e.m; estimated++; }
  return { sec, m, source: estimated ? 'estimate' : 'here', estimated, note: estimated ? note ?? 'Some times are straight-line estimates.' : null };
}
