// Track plan: the pure rules behind the truck map (no database, no clock of its own), so they can be tested alone.
//   pickPosition(...)  best available source per truck: the ELD when the company's ELD is connected and the truck is
//                      matched, otherwise the phone of the driver on the truck
//   motion(...)        speed and heading from the last two points of the same source
//   truckStatus(...)   moving / stopped / stale / offline
//   freshness(...)     "ELD · 2 min ago", "Phone · 14 min ago"

export interface Point { at: string; lat: number; lng: number; speedMph?: number | null; heading?: number | null }
export type Source = 'eld' | 'phone';
export type TruckState = 'moving' | 'stopped' | 'stale' | 'offline';

/** No new point for 30 minutes: stale. Nothing for 24 hours (or never): offline. */
export const STALE_MIN = 30;
export const OFFLINE_HOURS = 24;
/** At or above this speed the truck is moving. */
export const MOVING_MPH = 5;

const R = 6371000;
const rad = (d: number) => (d * Math.PI) / 180;
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
export function bearing(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360);
}

const ageMin = (p: Point, now: number) => Math.max(0, (now - Date.parse(p.at)) / 60e3);

/**
 * The position to show for a truck.
 *  - ELD connected and the truck matched to a vendor vehicle, with a position: the ELD.
 *    Exception: the ELD point is stale (30+ min) and the driver's phone has a newer one, then the phone.
 *  - Otherwise the phone of the driver on the truck.
 *  - A truck whose ELD match was removed still shows its last ELD point when there's nothing from a phone.
 */
export function pickPosition(o: { eldLinked: boolean; eld: Point | null; phone: Point | null; now: number }): { source: Source; point: Point } | null {
  const { eld, phone, now } = o;
  if (o.eldLinked && eld) {
    if (phone && ageMin(eld, now) > STALE_MIN && Date.parse(phone.at) > Date.parse(eld.at)) return { source: 'phone', point: phone };
    return { source: 'eld', point: eld };
  }
  if (phone) return { source: 'phone', point: phone };
  if (eld) return { source: 'eld', point: eld };
  return null;
}

/** Speed (mph) and heading from the newest two points of one source, if they are close enough in time to mean anything. */
export function motion(latest: Point, previous: Point | null): { speedMph: number | null; heading: number | null } {
  const reported = latest.speedMph != null && Number.isFinite(latest.speedMph) ? Math.max(0, latest.speedMph) : null;
  const head = latest.heading != null && Number.isFinite(latest.heading) ? Math.round(latest.heading) : null;
  if (!previous) return { speedMph: reported != null ? Math.round(reported) : null, heading: head };
  const dt = (Date.parse(latest.at) - Date.parse(previous.at)) / 1000;
  if (!(dt > 0) || dt > 20 * 60) return { speedMph: reported != null ? Math.round(reported) : null, heading: head };
  const d = distanceM(previous, latest);
  const mph = (d / dt) * 2.236936;
  return { speedMph: Math.round(reported ?? mph), heading: head ?? (d > 50 ? bearing(previous, latest) : null) };
}

export function truckStatus(p: (Point & { speedMph?: number | null }) | null, now: number): TruckState {
  if (!p) return 'offline';
  const age = ageMin(p, now);
  if (age > OFFLINE_HOURS * 60) return 'offline';
  if (age > STALE_MIN) return 'stale';
  return (p.speedMph ?? 0) >= MOVING_MPH ? 'moving' : 'stopped';
}

export function ago(ms: number) {
  const m = Math.max(0, Math.round(ms / 60e3));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

/** "ELD · 2 min ago" / "Phone · 14 min ago" */
export const freshness = (source: Source, at: string, now: number) => `${source === 'eld' ? 'ELD' : 'Phone'} · ${ago(now - Date.parse(at))}`;

/** Google polyline encoding (precision 5), for the Mapbox Static Images path overlay. */
export function encodePolyline(pts: { lat: number; lng: number }[]) {
  let out = '', pLat = 0, pLng = 0;
  const enc = (v: number) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (x >= 0x20) { s += String.fromCharCode((0x20 | (x & 0x1f)) + 63); x >>= 5; }
    return s + String.fromCharCode(x + 63);
  };
  for (const p of pts) {
    const lat = Math.round(p.lat * 1e5), lng = Math.round(p.lng * 1e5);
    out += enc(lat - pLat) + enc(lng - pLng);
    pLat = lat; pLng = lng;
  }
  return out;
}

/** At most n points, evenly picked, keeping the first and the last. */
export function thin<T>(pts: T[], n: number): T[] {
  if (pts.length <= n) return pts;
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(pts[Math.round((i * (pts.length - 1)) / (n - 1))]);
  return out;
}
