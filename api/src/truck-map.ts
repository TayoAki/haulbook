// Track plan: the truck map, on-duty phone location without a load, per-truck tracking links, and the
// tracking-only office. Positions come from the best source per truck (truck-status.ts): the ELD (plan 13
// truck_positions) when connected and matched, otherwise the phone of the driver on the truck (plan 07
// location_events on a load, or duty_locations below while on duty).
//
//   GET    /map/trucks                   every active truck: status, position, source and freshness, driver
//   GET    /map/trucks/:id?day=          truck card: last position, speed/heading, the day's trail, links
//   POST   /trucks/:id/links             tracking link for one truck, with an expiry (1 hour to 7 days)
//   GET    /trucks/:id/links             its links
//   DELETE /truck-links/:id              revoke
//   GET    /me/duty  POST /me/duty       driver: on-duty switch ("Share location while on duty" company setting)
//   POST   /me/duty/locations            driver phone: points while on duty (refused off duty)
//   POST   /plan/switch-trial            a trial moves to another plan (Track → Fleet), keeping everything
//   GET    /v1/truck-map/:co/:what.png   signed map picture (all trucks, or one truck's day)
//   GET    /tt/:token  /tt/:token/map.png  public truck tracking page (no login)
//
// Privacy: phone points are taken only while the driver is on duty (the phone shows "Sharing location with <company>"),
// only when the company turned the setting on, and are deleted after the same retention days as plan 07's GPS points.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { id, json, row, rows, sql } from './db';
import { env, has } from './env';
import { rulesFrom } from './gps';
import { MAP_COST } from './maps';
import { escapeHtml } from './outbound';
import * as plans from './plans';
import * as stripe from './stripe';
import { PROVIDERS } from './telematics-adapters';
import { HEADERS, clientIp, hashToken, overLimit } from './tracking';
import { currentTruckId } from './trucks';
import * as ts from './truck-status';
import { DEFAULT_RULES } from './visits';

export class TrackError extends Error {
  constructor(public status: 403 | 404 | 409 | 422, message: string, public detail: Record<string, unknown> = {}) {
    super(message);
  }
}
export const trackErrorOf = (e: unknown) => (e instanceof TrackError ? { status: e.status, body: { error: e.message, ...e.detail } } : null);

/** A driver who forgot to go off duty stops sharing after this long. */
export const DUTY_MAX_HOURS = 16;
const DUTY_SLOT_MS = 60e3;

async function companyOf(companyId: string) {
  const [c] = await sql`select name, settings from companies where id = ${companyId}`;
  const settings = ((typeof c?.settings === 'string' ? JSON.parse(c.settings) : c?.settings) ?? {}) as any;
  return { name: (c?.name as string) ?? '', settings, tz: (settings.timeZone as string) || 'America/Chicago' };
}

// ---------------------------------------------------------------- sign-up, settings, plan

/** POST /auth/setup with use: "track": Track trial, and on-duty sharing on (drivers still choose to go on duty). */
export async function afterSignup(companyId: string, use: unknown) {
  if (use !== 'track') return;
  const { settings } = await companyOf(companyId);
  await sql`update companies set settings = ${json({ ...settings, shareOnDuty: true })}::jsonb where id = ${companyId}`;
}

/** PATCH /settings: "Share location while on duty". Off ends every driver's on-duty sharing at once. */
export async function trackSettings(companyId: string, b: any): Promise<Record<string, unknown>> {
  if (!('shareOnDuty' in b)) return {};
  if (b.shareOnDuty === true) await plans.requireFeature(companyId, 'truck_tracking');
  else await sql`update users set "onDutyAt" = null where "companyId" = ${companyId} and "onDutyAt" is not null`;
  return { shareOnDuty: b.shareOnDuty === true };
}

/** Before routes register: the tracking-only office (402 outside Map, Trucks, Drivers, Settings, Plan, Routes), and trucks as billed quantity. */
const TRACK_OK = [
  /^\/(plan|me|snapshot|drivers|users|trucks|truck-links|map|feedback)(\/|$)/,
  /^\/settings$/,
  /^\/eld(\/(connect|disconnect)\/[a-z]+|\/(geotab|match|sync|positions))?$/,
  /^\/postings(\/[^/]+\/dismiss)?$/,
  // Route optimization (Track includes it): plan from addresses, settings, export. Not "Create loads" (commit),
  // not stop order or route cost on a load, not truck-match suggestions: those stay 402 upgrade.
  /^\/routing\/(settings|trucks(\/[^/]+)?|matrix|day|csv|plans(\/[^/]+(\/export)?)?)$/,
];
export const trackPathOk = (path: string) => TRACK_OK.some((r) => r.test(path));

export function registerTrackGuards(app: Hono<Env>) {
  app.use('*', async (c, next) => {
    const s = c.get('session');
    const path = new URL(c.req.url).pathname.replace(/^\/v1/, '');
    if (env.billingEnforce && s.role === 'office' && !trackPathOk(path) && (await plans.trackingOnly(s.companyId)))
      return c.json({ error: "That's part of the full HaulBook office. Upgrade to Fleet in Settings → Plan to book loads, bill and pay drivers. Your trucks and drivers stay as they are.", upgrade: true, feature: 'full_office' }, 402);
    const writes = c.req.method !== 'GET' && s.role === 'office' && /^\/(trucks|drivers)(\/|$)/.test(path);
    if (writes && /^\/trucks(\/[^/]+)?$/.test(path) && path !== '/trucks/assign') {
      // One more active truck: Track bills it, so a paying company confirms first (like extra drivers).
      const b: any = await c.req.json().catch(() => ({}));
      const adding = c.req.method === 'POST' && path === '/trucks';
      const reactivating = c.req.method === 'PATCH' && b?.active === true &&
        !!(await sql`select 1 from trucks where id = ${path.split('/')[2]} and "companyId" = ${s.companyId} and not active`).length;
      if (adding || reactivating) await plans.checkLimit(s.companyId, 'trucks', b?.confirmExtraTruck === true);
    }
    await next();
    if (writes && c.res.status < 300 && (await plans.currentPlan(s.companyId)).trucks)
      void stripe.syncQuantities(s.companyId).catch((e) => console.error('Stripe truck quantity sync failed', e));
  });
}

/** A trial that hasn't subscribed moves to another plan: same trial end, same data (Track → Fleet "Upgrade"). */
export async function switchTrial(companyId: string, planKey: string) {
  const view = await plans.planFor(companyId);
  if (view.subscribed || !['trialing', 'expired'].includes(view.status)) throw new TrackError(409, 'You have a subscription. Change plans with "Switch to" instead.');
  const { catalog } = await plans.latestCatalog();
  const p = catalog.plans.find((x) => x.key === planKey && x.public && !x.contactSales);
  if (!p) throw new TrackError(422, 'Pick Track, Solo, Fleet or Pro.');
  return plans.setCompanyPlan(companyId, { planKey, catalogId: 'latest' });
}

// ---------------------------------------------------------------- positions

type Pt = ts.Point;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const ptOut = (r: any): Pt => ({ at: new Date(r.at).toISOString(), lat: Number(r.lat), lng: Number(r.lng), speedMph: r.speedMps == null ? null : Number(r.speedMps) * 2.236936, heading: num(r.heading) });

async function eldLatest(truckId: string) {
  return rows<any>(await sql`select at, lat, lng from truck_positions where "truckId" = ${truckId} order by at desc limit 2`).map(ptOut);
}
/** The truck's phone points: on-duty points sent from it, and fixes from loads it ran (plan 07). */
async function phoneLatest(truckId: string) {
  return rows<any>(await sql`(select at, lat, lng, "speedMps", heading from duty_locations where "truckId" = ${truckId} order by at desc limit 2)
    union all (select e.at, e.lat, e.lng, null as "speedMps", null as heading from location_events e join loads l on l.id = e."loadId"
      where l."truckId" = ${truckId} and e.lat is not null order by e.at desc limit 2)
    order by at desc limit 2`).map(ptOut);
}

/** HERE reverse geocode: $0.83 per 1,000 after the free tier (same price as a geocode). */
const HERE_REV_COST = 0.83 / 1000;
const grid = (lat: number, lng: number) => `${lat.toFixed(1)},${lng.toFixed(1)}`;

/**
 * Nearest city. Free sources first: the company's own geocoded places (plan 11) and the near_cities cache. With
 * lookup (truck card, tracking page) and HERE set up, one reverse geocode per ~10 km square, cached 30 days.
 */
export async function nearestCity(lat: number, lng: number, o: { companyId?: string; lookup?: boolean } = {}) {
  const known = await knownPlace(lat, lng);
  if (known) return known;
  const g = grid(lat, lng);
  const [hit] = await sql`select name, lat, lng from near_cities where grid = ${g} and "fetchedAt" > now() - interval '30 days'`;
  if (hit) return hit.name ? { name: hit.name as string, miles: Math.round(ts.distanceM({ lat, lng }, { lat: Number(hit.lat), lng: Number(hit.lng) }) / 1609.344) } : null;
  if (!o.lookup || !o.companyId || env.mileage.provider !== 'here' || !env.mileage.hereKey) return null;
  try {
    const res = await fetch(`${env.mileage.hereRevgeocodeUrl}/revgeocode?at=${lat.toFixed(4)},${lng.toFixed(4)}&types=city&lang=en-US&apiKey=${encodeURIComponent(env.mileage.hereKey)}`, { signal: AbortSignal.timeout(3000) });
    await plans.recordCost(o.companyId, 'here_revgeocode', HERE_REV_COST);
    if (!res.ok) return null;
    const it = ((await res.json()) as any)?.items?.[0];
    const a = it?.address ?? {};
    const name = a.city ? `${a.city}${a.stateCode ? `, ${a.stateCode}` : ''}` : null;
    const pos = it?.position ?? { lat, lng };
    await sql`insert into near_cities (grid, name, lat, lng) values (${g}, ${name}, ${Number(pos.lat)}, ${Number(pos.lng)})
      on conflict (grid) do update set name = excluded.name, lat = excluded.lat, lng = excluded.lng, "fetchedAt" = now()`;
    return name ? { name, miles: Math.round(ts.distanceM({ lat, lng }, { lat: Number(pos.lat), lng: Number(pos.lng) }) / 1609.344) } : null;
  } catch {
    return null;
  }
}

/**
 * A cached place's name for people. Its label when the map service gave one; otherwise its key, which is stored
 * in lower case ("memphis, tn"), written the usual way: "Memphis, TN".
 */
export function placeName(label: unknown, key: unknown): string {
  const given = typeof label === 'string' ? label.trim() : '';
  if (given) return given.replace(/,\s*(United States|USA)$/i, '');
  return String(key ?? '').split(',').map((part, i) => {
    const t = part.trim();
    return i > 0 && /^[a-z]{2}$/i.test(t) ? t.toUpperCase() : t.replace(/(^|[\s-])[a-z]/g, (c) => c.toUpperCase());
  }).filter(Boolean).join(', ');
}

async function knownPlace(lat: number, lng: number) {
  const cand = await sql`select key, label, lat, lng from places where lat between ${lat - 1} and ${lat + 1} and lng between ${lng - 1.3} and ${lng + 1.3} limit 500`;
  let best: { name: string; d: number } | null = null;
  for (const c of cand) {
    const d = ts.distanceM({ lat, lng }, { lat: Number(c.lat), lng: Number(c.lng) }) / 1609.344;
    if (d <= 60 && (!best || d < best.d)) best = { name: placeName(c.label, c.key), d };
  }
  return best ? { name: best.name, miles: Math.round(best.d) } : null;
}

async function eldConnected(companyId: string) {
  return (await sql`select 1 from integrations where "companyId" = ${companyId} and provider in ${sql(PROVIDERS)} limit 1`).length > 0;
}

export interface TruckOnMap {
  id: string; unit: string; status: ts.TruckState;
  drivers: { id: string; name: string; onDuty: boolean }[];
  eld: { linked: boolean; provider: string | null };
  position: { at: string; lat: number; lng: number; source: ts.Source; label: string; ageMin: number; speedMph: number | null; heading: number | null; near: { name: string; miles: number } | null } | null;
}

async function truckView(t: any, linked: boolean, drivers: { id: string; name: string; onDuty: boolean }[], now: number, lookup?: { companyId: string }): Promise<TruckOnMap> {
  const [eld, phone] = await Promise.all([eldLatest(t.id), phoneLatest(t.id)]);
  const pick = ts.pickPosition({ eldLinked: linked, eld: eld[0] ?? null, phone: phone[0] ?? null, now });
  let position: TruckOnMap['position'] = null;
  let status: ts.TruckState = 'offline';
  if (pick) {
    const prev = (pick.source === 'eld' ? eld : phone)[1] ?? null;
    const m = ts.motion(pick.point, prev);
    status = ts.truckStatus({ ...pick.point, speedMph: m.speedMph }, now);
    position = {
      at: pick.point.at, lat: pick.point.lat, lng: pick.point.lng, source: pick.source, label: ts.freshness(pick.source, pick.point.at, now),
      ageMin: Math.round((now - Date.parse(pick.point.at)) / 60e3), speedMph: m.speedMph, heading: m.heading, near: await nearestCity(pick.point.lat, pick.point.lng, { companyId: lookup?.companyId, lookup: !!lookup }),
    };
  }
  return { id: t.id, unit: t.unit, status, drivers, eld: { linked, provider: t.eldProvider ?? null }, position };
}

async function driversByTruck(companyId: string, now: number) {
  const list = rows<any>(await sql`select a."truckId", u.id, u.name, u."onDutyAt" from truck_assignments a join users u on u.id = a."driverId"
    where a."companyId" = ${companyId} and a."endsAt" is null and u.active order by u.name`);
  const out = new Map<string, { id: string; name: string; onDuty: boolean }[]>();
  for (const d of list) out.set(d.truckId, [...(out.get(d.truckId) ?? []), { id: d.id, name: d.name, onDuty: onDutyNow(d.onDutyAt, now) }]);
  return out;
}
const onDutyNow = (at: unknown, now = Date.now()) => !!at && now - Date.parse(String(at)) < DUTY_MAX_HOURS * 3600e3;

export async function mapData(companyId: string, now = Date.now()) {
  const co = await companyOf(companyId);
  const connected = await eldConnected(companyId);
  const trucks = rows<any>(await sql`select id, unit, "eldProvider", "eldVehicleId" from trucks where "companyId" = ${companyId} and active order by unit`);
  const drivers = await driversByTruck(companyId, now);
  const list = await Promise.all(trucks.map((t) => truckView(t, connected && !!t.eldVehicleId, drivers.get(t.id) ?? [], now)));
  const counts = { moving: 0, stopped: 0, stale: 0, offline: 0 } as Record<ts.TruckState, number>;
  for (const t of list) counts[t.status]++;
  return {
    trucks: list,
    counts,
    sources: { eldConnected: connected, shareOnDuty: !!co.settings.shareOnDuty },
    map: { publicToken: env.mapbox.publicToken || null, style: env.mapbox.style, staticUrl: list.some((t) => t.position) ? signedMapUrl(companyId, 'all', '') : null, picture: has.mapbox() },
    staleMinutes: ts.STALE_MIN,
    timeZone: co.tz,
    updatedAt: new Date(now).toISOString(),
  };
}

/** Today in the company's time zone, as YYYY-MM-DD. */
const todayIn = (tz: string, now = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));

async function dayTrail(companyId: string, truckId: string, linked: boolean, day: string, tz: string) {
  const [{ start, end }] = await sql`select (${day}::date::timestamp at time zone ${tz}) as start, ((${day}::date + 1)::timestamp at time zone ${tz}) as end`;
  const eld = rows<any>(await sql`select at, lat, lng from truck_positions where "truckId" = ${truckId} and at >= ${start} and at < ${end} order by at`).map(ptOut);
  const phone = rows<any>(await sql`select at, lat, lng from (
      select at, lat, lng from duty_locations where "truckId" = ${truckId} and "companyId" = ${companyId} and at >= ${start} and at < ${end}
      union all select e.at, e.lat, e.lng from location_events e join loads l on l.id = e."loadId" where l."truckId" = ${truckId} and e.lat is not null and e.at >= ${start} and e.at < ${end}) x order by at`).map(ptOut);
  if (linked && eld.length) return { source: 'eld' as const, points: eld };
  if (phone.length) return { source: 'phone' as const, points: phone };
  return { source: eld.length ? ('eld' as const) : null, points: eld };
}

export async function truckCard(companyId: string, truckId: string, dayIn?: string, now = Date.now()) {
  const co = await companyOf(companyId);
  const [t] = await sql`select id, unit, vin, plate, "eldProvider", "eldVehicleId", active from trucks where id = ${truckId} and "companyId" = ${companyId}`;
  if (!t) throw new TrackError(404, 'Truck not found');
  const day = dayIn && /^\d{4}-\d{2}-\d{2}$/.test(dayIn) && !Number.isNaN(Date.parse(dayIn)) ? dayIn : todayIn(co.tz, now);
  const linked = (await eldConnected(companyId)) && !!t.eldVehicleId;
  const view = await truckView(row(t), linked, (await driversByTruck(companyId, now)).get(truckId) ?? [], now, { companyId });
  const trail = await dayTrail(companyId, truckId, linked, day, co.tz);
  let miles = 0;
  for (let i = 1; i < trail.points.length; i++) miles += ts.distanceM(trail.points[i - 1], trail.points[i]);
  return {
    ...view, vin: t.vin ?? null, plate: t.plate ?? null, day, today: todayIn(co.tz, now), timeZone: co.tz,
    trail: { source: trail.source, points: ts.thin(trail.points, 500).map((p) => ({ at: p.at, lat: p.lat, lng: p.lng })), miles: Math.round(miles / 1609.344) },
    staticUrl: view.position || trail.points.length ? signedMapUrl(companyId, truckId, day) : null,
    links: await linksOf(companyId, truckId),
  };
}

// ---------------------------------------------------------------- map pictures

const mapSig = (companyId: string, what: string, day: string, exp: number) => createHmac('sha256', env.jwtSecret).update(`truckmap:${companyId}:${what}:${day}:${exp}`).digest('base64url');
export function signedMapUrl(companyId: string, what: string, day: string) {
  // Rounded to 10 minutes so a refreshing screen reuses the same URL (and the browser cache) for a while.
  const exp = Math.ceil(Date.now() / 600e3) * 600 + 600;
  return `${env.publicUrl}/v1/truck-map/${companyId}/${what}?day=${day}&exp=${exp}&sig=${mapSig(companyId, what, day, exp)}`;
}
function okSig(companyId: string, what: string, day: string, exp?: string, sig?: string) {
  const e = Number(exp);
  if (!sig || !Number.isFinite(e) || e < Date.now() / 1000) return false;
  const a = Buffer.from(mapSig(companyId, what, day, e)), b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

const COLOR: Record<ts.TruckState, string> = { moving: '1C7C54', stopped: '2563EB', stale: '9AA0A6', offline: '9AA0A6' };
type Pin = { lat: number; lng: number; color: string; label?: string };

/** Pins and an optional trail line. PNG from Mapbox Static Images when set up; otherwise a plain SVG plot (no streets). */
const pictureCache = new Map<string, { at: number; body: Uint8Array; type: string }>();
async function picture(companyId: string, pins: Pin[], trail: { lat: number; lng: number }[]) {
  const key = `${companyId}|${JSON.stringify(pins.map((p) => [p.lat.toFixed(4), p.lng.toFixed(4), p.color]))}|${trail.length}|${trail[trail.length - 1]?.lat ?? ''}`;
  const hit = pictureCache.get(key);
  if (hit && Date.now() - hit.at < 120e3) return hit;
  let out: { at: number; body: Uint8Array; type: string } | null = null;
  if (has.mapbox() && (pins.length || trail.length > 1)) {
    const ov: string[] = [];
    if (trail.length > 1) ov.push(`path-4+E8590C-0.8(${encodeURIComponent(ts.encodePolyline(ts.thin(trail, 120)))})`);
    for (const p of pins.slice(0, 60)) ov.push(`pin-s+${p.color}(${p.lng.toFixed(5)},${p.lat.toFixed(5)})`);
    const url = `${env.mapbox.apiBase}/styles/v1/${env.mapbox.style}/static/${ov.join(',')}/auto/800x460@2x?padding=48&access_token=${encodeURIComponent(env.mapbox.token)}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      await plans.recordCost(companyId, 'mapbox_image', MAP_COST.image);
      if (!res.ok) throw new Error(`Static Images ${res.status}`);
      out = { at: Date.now(), body: new Uint8Array(await res.arrayBuffer()), type: 'image/png' };
    } catch (e) {
      console.error('Mapbox static image failed, drawing the plain map:', (e as Error).message);
    }
  }
  out ??= { at: Date.now(), body: new TextEncoder().encode(plainMap(pins, trail)), type: 'image/svg+xml' };
  if (pictureCache.size > 500) pictureCache.clear();
  pictureCache.set(key, out);
  return out;
}

/** No map service: trucks and the trail drawn to scale on a plain grid, so the office still sees where things are. */
export function plainMap(pins: Pin[], trail: { lat: number; lng: number }[], w = 800, h = 460) {
  const all = [...pins, ...trail];
  const head = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#EEF2F6"/>`;
  if (!all.length) return `${head}<text x="${w / 2}" y="${h / 2}" font-family="system-ui,sans-serif" font-size="18" fill="#6B7280" text-anchor="middle">No positions yet</text></svg>`;
  let minLat = Math.min(...all.map((p) => p.lat)), maxLat = Math.max(...all.map((p) => p.lat));
  let minLng = Math.min(...all.map((p) => p.lng)), maxLng = Math.max(...all.map((p) => p.lng));
  const k = Math.cos(((minLat + maxLat) / 2) * Math.PI / 180) || 1;
  // At least ~20 miles across, so one truck isn't drawn at infinite zoom.
  const spanLng = Math.max((maxLng - minLng) * k, 0.3), spanLat = Math.max(maxLat - minLat, 0.3);
  const pad = 48, sc = Math.min((w - 2 * pad) / spanLng, (h - 2 * pad) / spanLat);
  const cx = (minLng + maxLng) / 2, cy = (minLat + maxLat) / 2;
  const x = (lng: number) => (w / 2 + (lng - cx) * k * sc).toFixed(1), y = (lat: number) => (h / 2 - (lat - cy) * sc).toFixed(1);
  const grid: string[] = [];
  for (let i = 1; i < 8; i++) grid.push(`<line x1="${(w * i) / 8}" y1="0" x2="${(w * i) / 8}" y2="${h}" stroke="#DDE3EA"/>`);
  for (let i = 1; i < 5; i++) grid.push(`<line x1="0" y1="${(h * i) / 5}" x2="${w}" y2="${(h * i) / 5}" stroke="#DDE3EA"/>`);
  const line = trail.length > 1 ? `<polyline fill="none" stroke="#E8590C" stroke-width="4" stroke-linejoin="round" stroke-linecap="round" opacity="0.85" points="${ts.thin(trail, 400).map((p) => `${x(p.lng)},${y(p.lat)}`).join(' ')}"/>` : '';
  const dots = pins.map((p) => `<g><circle cx="${x(p.lng)}" cy="${y(p.lat)}" r="9" fill="#${p.color}" stroke="#fff" stroke-width="3"/>${p.label ? `<text x="${x(p.lng)}" y="${Number(y(p.lat)) - 14}" font-family="system-ui,sans-serif" font-size="13" font-weight="700" fill="#1F2430" text-anchor="middle">${escapeHtml(p.label)}</text>` : ''}</g>`).join('');
  return `${head}${grid.join('')}${line}${dots}<text x="12" y="${h - 12}" font-family="system-ui,sans-serif" font-size="12" fill="#6B7280">Plain map: street map not set up</text></svg>`;
}

async function mapPicture(companyId: string, what: string, day: string) {
  if (what === 'all') {
    const d = await mapData(companyId);
    return picture(companyId, d.trucks.filter((t) => t.position).map((t) => ({ lat: t.position!.lat, lng: t.position!.lng, color: COLOR[t.status], label: t.unit })), []);
  }
  const card = await truckCard(companyId, what, day);
  const pins: Pin[] = card.position && card.day === card.today ? [{ lat: card.position.lat, lng: card.position.lng, color: COLOR[card.status], label: card.unit }] : [];
  return picture(companyId, pins, card.trail.points);
}

// ---------------------------------------------------------------- driver: on duty

async function dutyState(companyId: string, userId: string) {
  const co = await companyOf(companyId);
  const allowed = !env.billingEnforce || (await plans.allows(companyId, 'truck_tracking'));
  const [u] = await sql`select "onDutyAt" from users where id = ${userId}`;
  let onDutyAt = u?.onDutyAt ? new Date(u.onDutyAt).toISOString() : null;
  if (onDutyAt && !onDutyNow(onDutyAt)) {
    // Forgot to go off duty: sharing ends by itself.
    await sql`update users set "onDutyAt" = null where id = ${userId}`;
    await sql`insert into duty_events (id, "companyId", "userId", kind, reason) values (${id('de')}, ${companyId}, ${userId}, 'off', 'timeout')`;
    onDutyAt = null;
  }
  const available = !!co.settings.shareOnDuty && allowed;
  return {
    available,
    reason: !co.settings.shareOnDuty ? 'Your company does not share location while on duty.' : !allowed ? "Truck tracking isn't on your company's plan." : null,
    onDuty: available && !!onDutyAt,
    since: available ? onDutyAt : null,
    company: co.name,
    maxHours: DUTY_MAX_HOURS,
  };
}

async function setDuty(companyId: string, userId: string, on: boolean) {
  const st = await dutyState(companyId, userId);
  if (on && !st.available) throw new TrackError(409, st.reason ?? 'Location sharing is off.', { stop: true });
  if (on === st.onDuty) return st;
  await sql`update users set "onDutyAt" = ${on ? new Date().toISOString() : null} where id = ${userId}`;
  await sql`insert into duty_events (id, "companyId", "userId", kind) values (${id('de')}, ${companyId}, ${userId}, ${on ? 'on' : 'off'})`;
  return dutyState(companyId, userId);
}

function cleanPoints(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length) throw new TrackError(422, 'No locations in the batch.');
  if (raw.length > 500) throw new TrackError(422, 'Send at most 500 locations at a time.');
  return raw.map((e: any, i) => {
    const lat = Number(e?.lat), lng = Number(e?.lng), at = Date.parse(e?.at);
    if (!Number.isFinite(at) || typeof e.at !== 'string') throw new TrackError(422, `Location ${i + 1}: the time is not a time.`);
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180) || e.lat === null || e.lng === null) throw new TrackError(422, `Location ${i + 1}: bad position.`);
    const n = (v: unknown, lo: number, hi: number) => (v === null || v === undefined || v === '' || !(Number(v) >= lo && Number(v) <= hi) ? null : Number(v));
    return { at, lat, lng, accuracyM: n(e.accuracyM, 0, 100000), speedMps: n(e.speedMps, 0, 80), heading: n(e.heading, 0, 360) };
  });
}

async function uploadDuty(companyId: string, userId: string, b: any) {
  await plans.requireFeature(companyId, 'truck_tracking');
  const st = await dutyState(companyId, userId);
  if (!st.available) throw new TrackError(409, st.reason ?? 'Location sharing is off.', { stop: true, sharingOff: true });
  if (!st.onDuty || !st.since) throw new TrackError(409, "You're off duty. Location is not shared.", { stop: true, offDuty: true });
  const pts = cleanPoints(b?.events);
  const from = Date.parse(st.since) - 2 * 60e3, to = Date.now() + 5 * 60e3;
  const truckId = await currentTruckId(companyId, userId);
  let accepted = 0, duplicates = 0, ignored = 0;
  const vals = [];
  for (const p of pts) {
    // Only points from while on duty.
    if (p.at < from || p.at > to) { ignored++; continue; }
    vals.push({ id: id('dl'), companyId, userId, truckId, at: new Date(p.at).toISOString(), slot: Math.floor(p.at / DUTY_SLOT_MS), lat: p.lat, lng: p.lng, accuracyM: p.accuracyM, speedMps: p.speedMps, heading: p.heading });
  }
  for (let i = 0; i < vals.length; i += 500) {
    const r = await sql`insert into duty_locations ${sql(vals.slice(i, i + 500))} on conflict do nothing returning 1`;
    accepted += r.length;
    duplicates += Math.min(500, vals.length - i) - r.length;
  }
  return { accepted, duplicates, ignored, truckId };
}

/** Cron "location-purge": on-duty points older than the company's GPS retention days (plan 07's rule, default 30). */
export async function purgeDuty() {
  const r = await sql`delete from duty_locations d using companies c
    where c.id = d."companyId"
      and d.at < now() - make_interval(days => coalesce(case when ((case when jsonb_typeof(c.settings) = 'string' then (c.settings #>> '{}')::jsonb else c.settings end)->'gps'->>'retentionDays') ~ '^[0-9]+$' then ((case when jsonb_typeof(c.settings) = 'string' then (c.settings #>> '{}')::jsonb else c.settings end)->'gps'->>'retentionDays')::int end, ${DEFAULT_RULES.retentionDays}))
    returning d.id`;
  return { deleted: r.length };
}
/** Same retention for one company (used by tests and the settings screen text). */
export const retentionDaysOf = async (companyId: string) => rulesFrom((await companyOf(companyId)).settings).retentionDays;

// ---------------------------------------------------------------- per-truck tracking links

const newToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const linkState = (l: any, now = Date.now()) => (l.revokedAt ? 'revoked' : Date.parse(l.expiresAt) <= now ? 'expired' : 'active');
const linkOut = (l: any) => ({ id: l.id, createdAt: new Date(l.createdAt).toISOString(), expiresAt: new Date(l.expiresAt).toISOString(), revokedAt: l.revokedAt ? new Date(l.revokedAt).toISOString() : null, state: linkState(l), views: Number(l.views ?? 0), lastViewedAt: l.lastViewedAt ? new Date(l.lastViewedAt).toISOString() : null, note: l.note ?? '' });

async function linksOf(companyId: string, truckId: string) {
  return rows<any>(await sql`select * from truck_links where "companyId" = ${companyId} and "truckId" = ${truckId} order by "createdAt" desc limit 20`).map(linkOut);
}

export async function createTruckLink(companyId: string, truckId: string, userId: string, b: any) {
  await plans.requireFeature(companyId, 'truck_tracking');
  const [t] = await sql`select id, active from trucks where id = ${truckId} and "companyId" = ${companyId}`;
  if (!t) throw new TrackError(404, 'Truck not found');
  if (!t.active) throw new TrackError(409, 'This truck is out of service.');
  const hours = b?.hours === undefined ? 24 : Number(b.hours);
  if (!(Number.isInteger(hours) && hours >= 1 && hours <= 168)) throw new TrackError(422, 'A truck link lasts 1 hour to 7 days (168 hours).');
  const token = newToken();
  const [l] = await sql`insert into truck_links (id, "companyId", "truckId", "tokenHash", "createdBy", "expiresAt", note)
    values (${id('ttl')}, ${companyId}, ${truckId}, ${hashToken(token)}, ${userId}, ${new Date(Date.now() + hours * 3600e3).toISOString()}, ${String(b?.note ?? '').trim().slice(0, 80)}) returning *`;
  return { url: `${env.publicUrl}/tt/${token}`, link: linkOut(l) };
}

const PAGE_CSS = `body{font:16px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1F2430;background:#F6F7F9;margin:0}
main{max-width:640px;margin:0 auto;padding:20px 16px 40px}h1{font-size:22px;margin:4px 0 2px}.muted{color:#6B7280;font-size:14px}
.card{background:#fff;border:1px solid #E5E7EB;border-radius:14px;padding:14px 16px;margin:14px 0}.status{font-size:19px;font-weight:700}
.row{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-top:1px solid #F0F1F3}.row:first-child{border-top:0}
.warn{color:#B45309;font-weight:600}img{width:100%;height:auto;border-radius:12px;display:block;background:#EEF0F3}a{color:#C2410C}`;
const page = (title: string, body: string, refresh = false) => `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content="noindex,nofollow"><meta name=referrer content=no-referrer>
${refresh ? '<meta http-equiv=refresh content=120>' : ''}<title>${escapeHtml(title)}</title><style>${PAGE_CSS}</style></head>
<body><main>${body}<p class=muted style="margin-top:28px">Shared by the carrier through HaulBook. The link stops working when it expires.</p></main></body></html>`;
const html = (status: number, body: string) => new Response(body, { status, headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8' } });
const GONE = page('Truck tracking', `<h1>This tracking link doesn't work</h1><p>It was turned off, has expired, or never existed. Ask the carrier for a new link.</p>`);
const STATE_TEXT: Record<ts.TruckState, string> = { moving: 'Moving', stopped: 'Stopped', stale: 'Location not updating', offline: 'No location' };

async function byToken(token: string) {
  if (!/^[A-Za-z0-9_-]{30,60}$/.test(token)) return null;
  const [l] = await sql`select * from truck_links where "tokenHash" = ${hashToken(token)}`;
  if (!l || linkState(l) !== 'active') return null;
  return row<any>(l);
}

/** Public routes on the root app: /tt/:token (no login, no JS) and its map picture. Never the driver's name or phone. */
export function registerTruckLinkPages(root: Hono) {
  root.get('/tt/:token', async (c) => {
    const token = c.req.param('token');
    if (overLimit([`tt:${hashToken(token)}`, `ip:${clientIp(c)}`])) return html(429, page('Truck tracking', '<h1>Too many requests</h1><p>Try again later.</p>'));
    const l = await byToken(token);
    if (!l) return html(404, GONE);
    await sql`update truck_links set views = views + 1, "lastViewedAt" = now() where id = ${l.id}`;
    const co = await companyOf(l.companyId);
    const card = await truckCard(l.companyId, l.truckId);
    const fmt = (iso: string) => new Intl.DateTimeFormat('en-US', { timeZone: co.tz, weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso));
    const e = escapeHtml, p = card.position;
    const parts = [`<div class=muted>${e(co.name)}</div><h1>Truck ${e(card.unit)}</h1>`, `<div class=card><div class=status>${STATE_TEXT[card.status]}</div>`];
    if (p) {
      parts.push(`<div class=row><span>Last update</span><span${card.status === 'stale' ? ' class=warn' : ''}>${e(ts.ago(Date.now() - Date.parse(p.at)))}</span></div>`);
      if (p.near) parts.push(`<div class=row><span>Near</span><span>${e(p.near.miles <= 2 ? p.near.name : `${p.near.miles} mi from ${p.near.name}`)}</span></div>`);
      if (p.speedMph != null && card.status === 'moving') parts.push(`<div class=row><span>Speed</span><span>${p.speedMph} mph</span></div>`);
    }
    parts.push(`<div class=row><span>Link works until</span><span>${e(fmt(new Date(l.expiresAt).toISOString()))}</span></div></div>`);
    if (p) parts.push(`<img src="/tt/${e(token)}/map.png" alt="Map: truck ${e(card.unit)}" width=800 height=460>`,
      `<p><a href="https://www.google.com/maps/search/?api=1&amp;query=${p.lat.toFixed(4)},${p.lng.toFixed(4)}" rel="noopener noreferrer" target=_blank>Open in Maps</a></p>`);
    return html(200, page(`Truck ${card.unit}`, parts.join('\n'), true));
  });

  root.get('/tt/:token/map.png', async (c) => {
    const token = c.req.param('token');
    if (overLimit([`tt:${hashToken(token)}`, `ip:${clientIp(c)}`])) return new Response('Too many requests', { status: 429, headers: HEADERS });
    const l = await byToken(token);
    if (!l) return new Response('Not found', { status: 404, headers: HEADERS });
    const card = await truckCard(l.companyId, l.truckId);
    if (!card.position) return new Response('Not found', { status: 404, headers: HEADERS });
    const pic = await picture(l.companyId, [{ lat: card.position.lat, lng: card.position.lng, color: COLOR[card.status], label: card.unit }], []);
    return new Response(pic.body, { headers: { ...HEADERS, 'content-type': pic.type } });
  });
}

// ---------------------------------------------------------------- HTTP

/** Unauthenticated /v1 route: the office's signed map picture (an <Image> can't send the sign-in header on the web). */
export function registerTruckMapPublic(api: Hono<Env>) {
  api.get('/truck-map/:companyId/:what', async (c) => {
    const { companyId, what } = c.req.param();
    const day = c.req.query('day') ?? '';
    if (!okSig(companyId, what, day, c.req.query('exp'), c.req.query('sig'))) return c.json({ error: 'Link expired' }, 403);
    try {
      const pic = await mapPicture(companyId, what, day);
      return new Response(pic.body, { headers: { 'content-type': pic.type, 'cache-control': 'private, max-age=120' } });
    } catch (e) {
      if (e instanceof TrackError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  });
}

export function registerTruckMap(app: Hono<Env>) {
  app.get('/map/trucks', officeOnly, async (c) => {
    const cid = c.get('session').companyId;
    await plans.requireFeature(cid, 'truck_tracking');
    return c.json(await mapData(cid));
  });

  app.get('/map/trucks/:id', officeOnly, async (c) => {
    const cid = c.get('session').companyId;
    await plans.requireFeature(cid, 'truck_tracking');
    return c.json(await truckCard(cid, c.req.param('id')!, c.req.query('day')));
  });

  app.post('/trucks/:id/links', officeOnly, async (c) => {
    const s = c.get('session');
    return c.json(await createTruckLink(s.companyId, c.req.param('id')!, s.userId, await c.req.json().catch(() => ({}))), 201);
  });

  app.get('/trucks/:id/links', officeOnly, async (c) => c.json({ links: await linksOf(c.get('session').companyId, c.req.param('id')!) }));

  app.delete('/truck-links/:id', officeOnly, async (c) => {
    const s = c.get('session');
    const [l] = await sql`update truck_links set "revokedAt" = coalesce("revokedAt", now()), "revokedBy" = coalesce("revokedBy", ${s.userId}) where id = ${c.req.param('id')} and "companyId" = ${s.companyId} returning *`;
    if (!l) throw new TrackError(404, 'Link not found');
    return c.json(linkOut(l));
  });

  app.post('/plan/switch-trial', officeOnly, async (c) => {
    const b = await c.req.json<any>().catch(() => ({}));
    return c.json(await switchTrial(c.get('session').companyId, String(b.planKey ?? '')));
  });

  app.get('/me/duty', async (c) => {
    const s = c.get('session');
    if (s.role !== 'driver') return c.json({ available: false, reason: 'Only drivers go on duty.', onDuty: false, since: null, company: '', maxHours: DUTY_MAX_HOURS });
    return c.json(await dutyState(s.companyId, s.userId));
  });

  app.post('/me/duty', async (c) => {
    const s = c.get('session');
    if (s.role !== 'driver') throw new TrackError(403, 'Only drivers go on duty.');
    const b = await c.req.json<any>().catch(() => ({}));
    if (typeof b.onDuty !== 'boolean') throw new TrackError(422, 'onDuty must be true or false.');
    return c.json(await setDuty(s.companyId, s.userId, b.onDuty));
  });

  app.post('/me/duty/locations', async (c) => {
    const s = c.get('session');
    if (s.role !== 'driver') throw new TrackError(403, "Location is only recorded from a driver's phone.");
    return c.json(await uploadDuty(s.companyId, s.userId, await c.req.json().catch(() => ({}))));
  });
}
