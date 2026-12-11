// Map adapter (plan 08): the only code that talks to Mapbox. Server side only, so the token never reaches a browser.
//   etaFor(...)  Directions API, driving-traffic profile with truck limits; straight-line ÷ 50 mph when it fails
//   mapFor(...)  Static Images API: truck pin, destination pin, optional route line
// MAPBOX_API_BASE points tests at a fake. Without MAPBOX_SERVER_TOKEN there is no map picture and the ETA is an estimate.
import { env, has } from './env';
import { recordCost } from './plans';
import { distanceM } from './visits';

export interface Point { lat: number; lng: number }
export interface Eta { minutes: number; distanceM: number; source: 'route' | 'estimate'; geometry?: string | null }
export interface TruckLimits { heightCm?: number; widthCm?: number; grossWeightKg?: number }

/** List prices after the free tiers (Static Images $1 per 1,000; Directions $2 per 1,000). */
export const MAP_COST = { image: 0.001, route: 0.002 };
const MPH50 = 50 * 1609.344; // metres an hour

const ll = (p: Point) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`;

/** Straight-line distance at 50 mph. Always labelled "estimate". */
export function estimate(from: Point, to: Point): Eta {
  const d = distanceM(from, to);
  return { minutes: Math.max(1, Math.round((d / MPH50) * 60)), distanceM: d, source: 'estimate', geometry: null };
}

/** Driving time with live traffic from the truck to the stop. Falls back to the estimate on any failure. */
export async function etaFor(companyId: string, from: Point, to: Point, limits: TruckLimits = {}): Promise<Eta> {
  if (!has.mapbox()) return estimate(from, to);
  const q = new URLSearchParams({ access_token: env.mapbox.token, geometries: 'polyline', overview: 'simplified', alternatives: 'false' });
  // Mapbox truck limits: metres and metric tonnes (weight capped at 100 t). Coverage varies by region.
  if (limits.heightCm) q.set('max_height', (limits.heightCm / 100).toFixed(2));
  if (limits.widthCm) q.set('max_width', (limits.widthCm / 100).toFixed(2));
  if (limits.grossWeightKg) q.set('max_weight', Math.min(100, limits.grossWeightKg / 1000).toFixed(1));
  try {
    const res = await fetch(`${env.mapbox.apiBase}/directions/v5/mapbox/driving-traffic/${ll(from)};${ll(to)}?${q}`, { signal: AbortSignal.timeout(6000) });
    await recordCost(companyId, 'mapbox_route', MAP_COST.route);
    if (!res.ok) throw new Error(`Directions ${res.status}`);
    const j = (await res.json()) as { code?: string; routes?: { duration: number; distance: number; geometry?: string }[] };
    const r = j.routes?.[0];
    if (j.code && j.code !== 'Ok') throw new Error(`Directions ${j.code}`);
    if (!r || !(r.duration >= 0)) throw new Error('Directions: no route');
    return { minutes: Math.max(1, Math.round(r.duration / 60)), distanceM: Math.round(r.distance), source: 'route', geometry: typeof r.geometry === 'string' ? r.geometry : null };
  } catch (e) {
    console.error('Mapbox directions failed, using the straight-line estimate:', (e as Error).message);
    return estimate(from, to);
  }
}

/** The map picture as PNG bytes, or null when the map isn't set up or Mapbox fails. */
export async function mapFor(companyId: string, o: { truck?: Point | null; stale?: boolean; destination?: Point | null; route?: string | null }): Promise<Uint8Array | null> {
  if (!has.mapbox()) return null;
  const overlays: string[] = [];
  if (o.route) overlays.push(`path-4+2563EB-0.7(${encodeURIComponent(o.route)})`);
  if (o.destination) overlays.push(`pin-l-d+1C7C54(${ll(o.destination)})`);
  if (o.truck) overlays.push(`pin-l-t+${o.stale ? '9AA0A6' : 'E8590C'}(${ll(o.truck)})`);
  if (!overlays.length) return null;
  const build = (ov: string[]) => `${env.mapbox.apiBase}/styles/v1/${env.mapbox.style}/static/${ov.join(',')}/auto/600x340@2x?padding=48&access_token=${encodeURIComponent(env.mapbox.token)}`;
  let url = build(overlays);
  if (url.length > 8000) url = build(overlays.filter((x) => !x.startsWith('path-'))); // Mapbox's URL limit: drop the route line
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    await recordCost(companyId, 'mapbox_image', MAP_COST.image);
    if (!res.ok) throw new Error(`Static Images ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    console.error('Mapbox static image failed:', (e as Error).message);
    return null;
  }
}

/** Shown instead of the picture when there is none (no token, Mapbox down). */
export const NO_MAP_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="340" viewBox="0 0 600 340"><rect width="600" height="340" fill="#EEF0F3"/><text x="300" y="175" font-family="system-ui,sans-serif" font-size="20" fill="#6B7280" text-anchor="middle">Map picture not available</text></svg>`;
