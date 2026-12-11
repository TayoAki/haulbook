// Route map pictures: Mapbox Static Images (the same server-side token and base URL as plan 08's maps.ts) with a
// numbered pin per stop and a line per truck. Without Mapbox (or when it fails): a simple SVG sketch of the same.
// The app gets a short-lived signed URL, so an <Image> can load it without the session token.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env, has } from '../env';
import { MAP_COST } from '../maps';
import { recordCost } from '../plans';
import type { LatLng } from './matrix';

export const ROUTE_COLORS = ['2563EB', 'E8590C', '1C7C54', '9333EA', 'B91C1C', '0E7490', 'A16207', 'DB2777'];
export interface MapRoute { color?: string; start?: LatLng | null; stops: LatLng[]; end?: LatLng | null }

/** Google polyline encoding (precision 5), which Mapbox's path overlay takes. */
export function encodePolyline(points: LatLng[]) {
  let out = '', pLat = 0, pLng = 0;
  const enc = (v: number) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (x >= 0x20) { s += String.fromCharCode((0x20 | (x & 0x1f)) + 63); x >>= 5; }
    return s + String.fromCharCode(x + 63);
  };
  for (const p of points) {
    const lat = Math.round(p.lat * 1e5), lng = Math.round(p.lng * 1e5);
    out += enc(lat - pLat) + enc(lng - pLng);
    pLat = lat; pLng = lng;
  }
  return out;
}

const ll = (p: LatLng) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`;

/** The Mapbox Static Images URL for these routes (pins numbered per route, up to 99). */
export function mapboxUrl(routes: MapRoute[], size = '600x400') {
  const overlays: string[] = [];
  routes.forEach((r, i) => {
    const color = r.color ?? ROUTE_COLORS[i % ROUTE_COLORS.length];
    const line = [...(r.start ? [r.start] : []), ...r.stops, ...(r.end ? [r.end] : [])];
    if (line.length > 1) overlays.push(`path-3+${color}-0.8(${encodeURIComponent(encodePolyline(line))})`);
  });
  routes.forEach((r, i) => {
    const color = r.color ?? ROUTE_COLORS[i % ROUTE_COLORS.length];
    if (r.start) overlays.push(`pin-s-t+${color}(${ll(r.start)})`);
    r.stops.forEach((p, k) => overlays.push(`pin-s-${k < 99 ? k + 1 : 'circle'}+${color}(${ll(p)})`));
  });
  const build = (ov: string[]) => `${env.mapbox.apiBase}/styles/v1/${env.mapbox.style}/static/${ov.join(',')}/auto/${size}@2x?padding=40&access_token=${encodeURIComponent(env.mapbox.token)}`;
  let url = build(overlays);
  if (url.length > 8000) url = build(overlays.filter((x) => !x.startsWith('path-'))); // Mapbox URL limit: pins only
  return url;
}

/** PNG bytes from Mapbox, or null (not set up, or failed). */
export async function routeMapPng(companyId: string, routes: MapRoute[]): Promise<Uint8Array | null> {
  if (!has.mapbox() || !routes.some((r) => r.stops.length)) return null;
  try {
    const res = await fetch(mapboxUrl(routes), { signal: AbortSignal.timeout(8000) });
    await recordCost(companyId, 'mapbox_image', MAP_COST.image);
    if (!res.ok) throw new Error(`Static Images ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    console.error('Route map: Mapbox static image failed:', (e as Error).message);
    return null;
  }
}

/** A sketch of the routes (no streets): used when there's no map picture. */
export function routeMapSvg(routes: MapRoute[], w = 600, h = 400) {
  const all = routes.flatMap((r) => [...(r.start ? [r.start] : []), ...r.stops, ...(r.end ? [r.end] : [])]);
  const bg = `<rect width="${w}" height="${h}" fill="#EEF0F3"/>`;
  if (!all.length) return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${bg}</svg>`;
  const kx = Math.cos(((all.reduce((a, p) => a + p.lat, 0) / all.length) * Math.PI) / 180);
  const xs = all.map((p) => p.lng * kx), ys = all.map((p) => p.lat);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const pad = 36, span = Math.max(maxX - minX, maxY - minY, 1e-4);
  const sc = Math.min((w - 2 * pad) / Math.max(maxX - minX, span * 0.2), (h - 2 * pad) / Math.max(maxY - minY, span * 0.2));
  const ox = (w - (maxX - minX) * sc) / 2, oy = (h - (maxY - minY) * sc) / 2;
  const X = (p: LatLng) => (ox + (p.lng * kx - minX) * sc).toFixed(1), Y = (p: LatLng) => (h - oy - (p.lat - minY) * sc).toFixed(1);
  let body = '';
  routes.forEach((r, i) => {
    const c = `#${r.color ?? ROUTE_COLORS[i % ROUTE_COLORS.length]}`;
    const line = [...(r.start ? [r.start] : []), ...r.stops, ...(r.end ? [r.end] : [])];
    if (line.length > 1) body += `<polyline fill="none" stroke="${c}" stroke-width="3" stroke-opacity="0.75" stroke-linejoin="round" points="${line.map((p) => `${X(p)},${Y(p)}`).join(' ')}"/>`;
    if (r.start) body += `<rect x="${Number(X(r.start)) - 8}" y="${Number(Y(r.start)) - 8}" width="16" height="16" rx="3" fill="${c}"/><text x="${X(r.start)}" y="${Number(Y(r.start)) + 4}" font-family="system-ui,sans-serif" font-size="10" font-weight="700" fill="#fff" text-anchor="middle">T</text>`;
    r.stops.forEach((p, k) => {
      body += `<circle cx="${X(p)}" cy="${Y(p)}" r="10" fill="${c}" stroke="#fff" stroke-width="2"/><text x="${X(p)}" y="${Number(Y(p)) + 4}" font-family="system-ui,sans-serif" font-size="10" font-weight="700" fill="#fff" text-anchor="middle">${k + 1}</text>`;
    });
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${bg}${body}<text x="${w - 8}" y="${h - 8}" font-family="system-ui,sans-serif" font-size="11" fill="#6B7280" text-anchor="end">Sketch: map picture not available</text></svg>`;
}

const sig = (companyId: string, planId: string, which: string, exp: number) => createHmac('sha256', env.jwtSecret).update(`routemap:${companyId}:${planId}:${which}:${exp}`).digest('base64url');

/** A 30-minute link to a plan's map: which = "all" or a route index. */
export function routeMapUrl(companyId: string, planId: string, which: string) {
  const exp = Math.floor(Date.now() / 1000) + 1800;
  return `${env.publicUrl}/v1/route-map/${companyId}/${planId}/${which}?exp=${exp}&sig=${sig(companyId, planId, which, exp)}`;
}
export function okMapSig(companyId: string, planId: string, which: string, exp?: string, s?: string) {
  const e = Number(exp);
  if (!s || !Number.isFinite(e) || e < Date.now() / 1000) return false;
  const a = Buffer.from(sig(companyId, planId, which, e)), b = Buffer.from(s);
  return a.length === b.length && timingSafeEqual(a, b);
}
