// Broker tracking link (plan 08), a thin layer on plan 07's Trip location module (latest(), stop visits, facilities).
//
//   POST   /loads/:id/tracking-links     office makes a link (revokes the load's previous one); optionally emails it
//   GET    /loads/:id/tracking-links     link history: created, sent, opened, revoked, expired, views
//   DELETE /tracking-links/:id           revoke
//   POST   /tracking-links/:id/sent      the office copied or shared the link (history only)
//   GET    /loads/:id/where              office "Where's my truck" card (any load in transit, link or not)
//   POST   /me/location-level            driver's phone: location permission level (office sees "location off")
//   GET    /v1/tracking-map/:loadId      office map picture (signed, expiring URL from /where)
//   GET    /t/:token                     public page, no login (server-rendered HTML, no app bundle, no JS)
//   GET    /t/:token/map.png             public map picture, proxied so the Mapbox token never reaches the browser
//
// Privacy: nothing is shared until the office makes a link (or sets a broker to get one at pickup) with the company
// switch "Broker tracking links" on. The token is 32 random bytes shown once; only its SHA-256 is stored. The page
// never shows the rate, amounts, the driver's name or phone. No truck position before pickup or after delivery.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { id, json, row, rows, sql } from './db';
import { env, has } from './env';
import { latest, visitsOfLoad } from './gps';
import * as mail from './mail';
import { estimate, etaFor, mapFor, NO_MAP_SVG, type Eta, type Point } from './maps';
import { escapeHtml } from './outbound';
import { requireFeature } from './plans';
import { notify } from './push';
import { profileFor } from './trucks';
import type { StopPlace, Visit } from './visits';

export const STALE_MS = 30 * 60e3;
export const AFTER_DELIVERY_MS = 2 * 3600e3;
export const NEVER_DELIVERED_MS = 7 * 864e5;
export const ETA_CACHE_MS = 10 * 60e3;
const DONE = new Set(['delivered', 'invoiced', 'paid']);

export class TrackingError extends Error {
  constructor(public status: 403 | 404 | 409 | 422 | 501, message: string) {
    super(message);
  }
}
export const trackingErrorStatus = (e: unknown) => (e instanceof TrackingError ? e.status : null);

// ---------------------------------------------------------------- settings

async function settingsOf(companyId: string) {
  const [c] = await sql`select settings, name, "mcNumber" from companies where id = ${companyId}`;
  const s = ((typeof c?.settings === 'string' ? JSON.parse(c.settings) : c?.settings) ?? {}) as any;
  return { settings: s, name: (c?.name as string) ?? '', mc: (c?.mcNumber as string) ?? '' };
}

/** PATCH /settings: "Broker tracking links" (off by default). It rides on GPS arrival times, so it needs that plan feature. */
export async function trackingSettings(companyId: string, b: any): Promise<Record<string, unknown>> {
  if (!('trackingLinks' in b)) return {};
  if (b.trackingLinks === true) await requireFeature(companyId, 'gps_detention');
  return { trackingLinks: b.trackingLinks === true };
}

export const trackingSettingsOut = (settings: any) => ({ trackingLinks: !!settings?.trackingLinks, tracking: { map: has.mapbox(), email: has.email() } });

// ---------------------------------------------------------------- tokens and expiry

const newToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
export const hashToken = (t: string) => new Bun.CryptoHasher('sha256').update(t).digest('hex');
export const linkUrl = (token: string) => `${env.publicUrl}/t/${token}`;

/** Two hours after delivery; seven days after the scheduled delivery if the load was never delivered. */
function expiryFor(load: any, current?: string | null) {
  if (DONE.has(load.status)) {
    if (load.deliveredAt) return new Date(Date.parse(load.deliveredAt) + AFTER_DELIVERY_MS).toISOString();
    const soon = Date.now() + AFTER_DELIVERY_MS;
    return new Date(current ? Math.min(Date.parse(current), soon) : soon).toISOString();
  }
  return new Date(Date.parse(load.deliveryAt) + NEVER_DELIVERED_MS).toISOString();
}

type LinkState = 'active' | 'expired' | 'revoked';
const stateOf = (l: any, now = Date.now()): LinkState => (l.revokedAt ? 'revoked' : Date.parse(l.expiresAt) <= now ? 'expired' : 'active');

async function loadOf(companyId: string, loadId: string) {
  const [l] = await sql`select * from loads where id = ${loadId} and "companyId" = ${companyId}`;
  if (!l) throw new TrackingError(404, 'Load not found');
  return row<any>(l);
}

async function event(companyId: string, loadId: string, linkId: string | null, kind: string, userId: string | null, detail: Record<string, unknown> = {}) {
  await sql`insert into tracking_events (id, "companyId", "loadId", "linkId", kind, "userId", detail) values (${id('te')}, ${companyId}, ${loadId}, ${linkId}, ${kind}, ${userId}, ${json(detail)}::text::jsonb)`;
}

/** The load's link that works right now, if any. */
async function activeLink(loadId: string) {
  const [l] = await sql`select * from tracking_links where "loadId" = ${loadId} and "revokedAt" is null and "expiresAt" > now()`;
  return l ? row<any>(l) : null;
}

/** For plan 07's /me/trip-location and the driver snapshot: in-transit loads whose broker link is open, and until when. */
export async function sharesFor(loadIds: string[]) {
  const out = new Map<string, { until: string }>();
  if (!loadIds.length) return out;
  const r = await sql`select t."loadId", t."expiresAt" from tracking_links t join loads l on l.id = t."loadId"
    where t."loadId" in ${sql(loadIds)} and t."revokedAt" is null and t."expiresAt" > now() and l.status = 'in_transit'`;
  for (const x of r as any[]) out.set(x.loadId, { until: new Date(x.expiresAt).toISOString() });
  return out;
}

/** After any change to a load: links follow its delivery (expiry), and pickup may send a link by itself. */
export async function afterLoadChange(companyId: string, before: any, after: any, _actorUserId: string) {
  try {
    const links = rows<any>(await sql`select id, "expiresAt" from tracking_links where "loadId" = ${after.id} and "revokedAt" is null`);
    for (const l of links) {
      const next = expiryFor(after, l.expiresAt);
      if (Date.parse(next) !== Date.parse(l.expiresAt)) await sql`update tracking_links set "expiresAt" = ${next} where id = ${l.id}`;
    }
    if (before.status !== 'in_transit' && after.status === 'in_transit') await atPickup(companyId, after);
  } catch (e) {
    console.error('Tracking link update failed', e);
  }
}

/** Picked up: sharing starts for an open link; a broker set to "send tracking link at pickup" gets one. */
async function atPickup(companyId: string, load: any) {
  const { settings } = await settingsOf(companyId);
  if (!settings.trackingLinks) return;
  if (await activeLink(load.id)) {
    // Told even when the driver's own tap started it: this is about their location, not their action.
    notify(companyId, { kind: 'tracking_started', loadId: load.id, driverIds: [load.driverId, load.coDriverId] });
    return;
  }
  if (!load.brokerId) return;
  const [b] = await sql`select name, email, "emailBouncedAt", "autoTrackingLink" from brokers where id = ${load.brokerId} and "companyId" = ${companyId}`;
  if (!b?.autoTrackingLink) return;
  const email = String(b.email ?? '').trim();
  if (has.email() && email.includes('@') && !b.emailBouncedAt) {
    await createLink(companyId, load, null, { emailTo: [email], auto: true });
    return;
  }
  // No way to send it: the office gets a prompt on the load page instead (the token is never kept, so no link is made).
  await event(companyId, load.id, null, 'prompt', null, { reason: !has.email() ? 'Email is not set up.' : email ? 'The broker email bounced.' : 'The broker has no email.' });
}

// ---------------------------------------------------------------- create, revoke, history

const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

export async function createLink(companyId: string, load: any, userId: string | null, o: { emailTo?: string[]; auto?: boolean } = {}) {
  const { settings, name } = await settingsOf(companyId);
  if (!settings.trackingLinks) throw new TrackingError(409, 'Turn on "Broker tracking links" in Settings first.');
  if (load.status !== 'booked' && load.status !== 'in_transit') throw new TrackingError(409, 'Tracking links are only for loads that are not delivered yet.');
  const to = [...new Set((o.emailTo ?? []).map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
  if (to.some((x) => !EMAIL_RE.test(x)) || to.length > 5) throw new TrackingError(422, 'Check the email address.');
  if (to.length && !has.email()) throw new TrackingError(501, "Email isn't set up on the server. Copy or share the link instead.");
  const token = newToken();
  const linkId = id('tl');
  const expiresAt = expiryFor(load);
  // One active link per load: the old one stops working the moment a new one is made.
  const replaced = await sql.begin(async (tx) => {
    const old = await tx`update tracking_links set "revokedAt" = now(), "revokedBy" = ${userId ?? 'auto'} where "loadId" = ${load.id} and "revokedAt" is null returning id`;
    await tx`insert into tracking_links (id, "companyId", "loadId", "tokenHash", "createdBy", "expiresAt") values (${linkId}, ${companyId}, ${load.id}, ${hashToken(token)}, ${userId}, ${expiresAt})`;
    return old.map((x: any) => x.id as string);
  });
  for (const r of replaced) await event(companyId, load.id, r, 'revoked', userId, { reason: 'replaced' });
  await event(companyId, load.id, linkId, 'created', userId, o.auto ? { auto: true } : {});
  const url = linkUrl(token);
  let emailed = false;
  if (to.length) {
    try {
      await mail.send({
        kind: 'notice', to, companyId, fromName: name, replyTo: (settings.officeEmails ?? []).filter((x: string) => EMAIL_RE.test(x)).slice(0, 3),
        idempotencyKey: mail.mailKey('tracking', linkId),
        subject: `Tracking for load #${load.loadNumber}`,
        html: `<p>Track load #${escapeHtml(load.loadNumber)} (${escapeHtml(load.pickupCity)} to ${escapeHtml(load.deliveryCity)}):</p><p><a href="${url}">${url}</a></p><p>Status, location and ETA. The link stops working 2 hours after delivery.</p><p>${escapeHtml(name)}</p>`,
      });
      emailed = true;
      await sql`update tracking_links set "sentTo" = ${json(to)}::text::jsonb where id = ${linkId}`;
      await event(companyId, load.id, linkId, 'sent', userId, { via: 'email', to });
    } catch (e) {
      await event(companyId, load.id, linkId, 'email_failed', userId, { to, error: (e as Error).message.slice(0, 200) });
      if (!o.auto) throw new TrackingError(409, `The link was made but the email failed: ${(e as Error).message}. Copy or share it instead.`);
    }
  }
  if (load.status === 'in_transit') notify(companyId, { kind: 'tracking_started', loadId: load.id, driverIds: [load.driverId, load.coDriverId], actorUserId: userId ?? undefined });
  return { url, emailed, link: linkOut(row(await one(linkId)), []) };
}

const one = async (linkId: string) => (await sql`select * from tracking_links where id = ${linkId}`)[0];
const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);

function linkOut(l: any, events: any[]) {
  return {
    id: l.id, createdAt: l.createdAt, createdBy: l.createdByName ?? (l.createdBy ? 'Office' : 'Automatic'), expiresAt: l.expiresAt, revokedAt: l.revokedAt ?? null,
    state: stateOf(l), views: Number(l.views ?? 0), lastViewedAt: l.lastViewedAt ?? null, sentTo: parse(l.sentTo) ?? [],
    events: events.filter((e) => e.linkId === l.id).map((e) => ({ kind: e.kind, at: e.at, by: e.userName ?? null, detail: parse(e.detail) ?? {} })),
  };
}

export async function history(companyId: string, loadId: string) {
  const links = rows<any>(await sql`select t.*, u.name as "createdByName" from tracking_links t left join users u on u.id = t."createdBy" where t."loadId" = ${loadId} and t."companyId" = ${companyId} order by t."createdAt" desc limit 20`);
  const events = rows<any>(await sql`select e.*, u.name as "userName" from tracking_events e left join users u on u.id = e."userId" where e."loadId" = ${loadId} and e."companyId" = ${companyId} order by e.at`);
  const lastPrompt = events.filter((e) => e.kind === 'prompt').pop();
  const prompt = lastPrompt && !links.some((l) => Date.parse(l.createdAt) >= Date.parse(lastPrompt.at)) ? { at: lastPrompt.at, reason: parse(lastPrompt.detail)?.reason ?? '' } : null;
  return { links: links.map((l) => linkOut(l, events)), prompt };
}

async function revoke(companyId: string, linkId: string, userId: string) {
  const [l] = await sql`update tracking_links set "revokedAt" = now(), "revokedBy" = ${userId} where id = ${linkId} and "companyId" = ${companyId} and "revokedAt" is null returning *`;
  if (!l) {
    const [x] = await sql`select 1 from tracking_links where id = ${linkId} and "companyId" = ${companyId}`;
    if (!x) throw new TrackingError(404, 'Link not found');
    return;
  }
  await event(companyId, l.loadId, linkId, 'revoked', userId);
}

// ---------------------------------------------------------------- what the broker and the office see

const fmtTime = (iso: string, tz: string, withDay = false) =>
  new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', ...(withDay ? { weekday: 'short', month: 'short', day: 'numeric' } : {}), timeZoneName: 'short' }).format(new Date(iso));
const sameDay = (a: string, b: number, tz: string) => {
  const d = (x: number) => new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'short' }).format(new Date(x));
  return d(Date.parse(a)) === d(b);
};
const at = (iso: string, tz: string) => fmtTime(iso, tz, !sameDay(iso, Date.now(), tz));
const city = (c?: string) => String(c ?? '').trim();
export function ago(ms: number) {
  const m = Math.max(0, Math.round(ms / 60e3));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${m % 60} min ago` : `${Math.floor(h / 24)} d ago`;
}
const duration = (min: number) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`);

/** The next stop the truck is heading to: the first one not yet left (pickup is done once picked up). */
function nextStop(load: any, stops: StopPlace[], visits: Visit[]) {
  const left = new Set(visits.filter((v) => v.departedAt).map((v) => v.stopKey));
  return stops.find((s) => !(s.stopKey === 'pickup' && load.status === 'in_transit') && !left.has(s.stopKey)) ?? stops[stops.length - 1];
}

async function cachedEta(companyId: string, load: any, fix: { at: string; lat: number; lng: number }, stop: StopPlace, settings: any): Promise<Eta & { fixAt: string }> {
  const dest = { lat: stop.lat!, lng: stop.lng! };
  const [c] = await sql`select * from tracking_eta where "loadId" = ${load.id} and "stopKey" = ${stop.stopKey} and "fetchedAt" > now() - make_interval(secs => ${ETA_CACHE_MS / 1000})`;
  if (c) return { minutes: c.minutes, distanceM: c.distanceM, source: c.source, geometry: c.geometry, fixAt: new Date(c.fixAt).toISOString() };
  const p = await profileFor(companyId, settings, load.truckId);
  const eta = await etaFor(companyId, fix, dest, { heightCm: p.heightCm, grossWeightKg: p.grossWeightKg });
  // Only real routes are kept; after a failure the next view tries Directions again.
  if (eta.source === 'route')
    await sql`insert into tracking_eta ("loadId", "stopKey", "fetchedAt", "fixAt", minutes, "distanceM", source, geometry) values (${load.id}, ${stop.stopKey}, now(), ${fix.at}, ${eta.minutes}, ${eta.distanceM}, ${eta.source}, ${eta.geometry ?? null})
      on conflict ("loadId") do update set "stopKey" = excluded."stopKey", "fetchedAt" = excluded."fetchedAt", "fixAt" = excluded."fixAt", minutes = excluded.minutes, "distanceM" = excluded."distanceM", source = excluded.source, geometry = excluded.geometry`;
  return { ...eta, fixAt: fix.at };
}

export interface TrackView {
  loadNumber: string; carrier: string; mc: string; pickupCity: string; deliveryCity: string; stopCities: string[];
  status: 'booked' | 'at_pickup' | 'on_the_way' | 'at_stop' | 'at_delivery' | 'delivered';
  statusText: string; deliveredAt: string | null; tz: string;
  fix: { at: string; lat: number; lng: number; stale: boolean } | null;
  eta: { arriveAt: string; minutes: number; distanceM: number; source: 'route' | 'estimate'; place: string } | null;
  etaNote: string | null;
  destination: Point | null;
  route: string | null;
}

/** Everything both pages show, worked out once. No rate, amounts, driver name or phone in here, ever. */
export async function trackView(companyId: string, load: any, o: { withEta?: boolean } = {}): Promise<TrackView> {
  const { settings, name, mc } = await settingsOf(companyId);
  const tz = settings.timeZone || 'America/Chicago';
  const { stops, visits } = await visitsOfLoad(companyId, load, settings);
  const open = visits.find((v) => v.arrivedAt && !v.departedAt && !v.flags.includes('no_exit'));
  const openStop = open && stops.find((s) => s.stopKey === open.stopKey);
  const delivered = DONE.has(load.status);
  let status: TrackView['status'];
  let statusText: string;
  if (delivered) { status = 'delivered'; statusText = load.deliveredAt ? `Delivered at ${at(load.deliveredAt, tz)}` : 'Delivered'; }
  else if (openStop?.stopKey === 'pickup') { status = 'at_pickup'; statusText = 'At pickup'; }
  else if (openStop?.stopKey === 'delivery') { status = 'at_delivery'; statusText = 'At delivery'; }
  else if (openStop) { status = 'at_stop'; statusText = `At stop in ${city(openStop.city)}`; }
  else if (load.status === 'in_transit') { status = 'on_the_way'; statusText = load.pickedUpAt ? `Picked up ${at(load.pickedUpAt, tz)} · on the way` : 'Picked up · on the way'; }
  else { status = 'booked'; statusText = `Not picked up yet · pickup scheduled ${at(load.pickupAt, tz)}`; }

  // The truck's position only between pickup and delivery.
  const f = load.status === 'in_transit' ? await latest(load.id) : null;
  const fix = f ? { at: f.at, lat: Number(f.lat), lng: Number(f.lng), stale: Date.now() - Date.parse(f.at) > STALE_MS } : null;
  const next = load.status === 'in_transit' ? nextStop(load, stops, visits) : null;
  const destination = next && next.lat != null && next.lng != null ? { lat: next.lat, lng: next.lng } : null;
  let eta: TrackView['eta'] = null, etaNote: string | null = null, route: string | null = null;
  if (o.withEta !== false && next && fix) {
    if (!destination) etaNote = 'No ETA: the next stop has no map pin yet.';
    else if (fix.stale) etaNote = 'No ETA while the location is not updating.';
    else if (openStop?.stopKey === next.stopKey) etaNote = null;
    else {
      const e = await cachedEta(companyId, load, fix, next, settings).catch(() => ({ ...estimate(fix, destination), fixAt: fix.at }));
      eta = { arriveAt: new Date(Date.parse(e.fixAt) + e.minutes * 60e3).toISOString(), minutes: e.minutes, distanceM: e.distanceM, source: e.source, place: next.stopKey === 'delivery' ? `delivery in ${city(next.city)}` : next.stopKey === 'pickup' ? `pickup in ${city(next.city)}` : `stop in ${city(next.city)}` };
      route = e.geometry ?? null;
    }
  } else if (load.status === 'in_transit' && !fix) etaNote = 'No location from the truck yet.';
  return {
    loadNumber: load.loadNumber, carrier: name, mc, pickupCity: load.pickupCity, deliveryCity: load.deliveryCity,
    stopCities: ((load.stops ?? []) as any[]).map((s) => city(s.city)),
    status, statusText, deliveredAt: load.deliveredAt ?? null, tz, fix, eta, etaNote, destination, route,
  };
}

// ---------------------------------------------------------------- public page

const page = (title: string, body: string, refresh = false) => `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content="noindex,nofollow"><meta name=referrer content=no-referrer>
${refresh ? '<meta http-equiv=refresh content=300>' : ''}<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1F2430;background:#F6F7F9;margin:0}
main{max-width:640px;margin:0 auto;padding:20px 16px 40px}h1{font-size:22px;margin:4px 0 2px}.muted{color:#6B7280;font-size:14px}
.card{background:#fff;border:1px solid #E5E7EB;border-radius:14px;padding:14px 16px;margin:14px 0}.status{font-size:19px;font-weight:700}
.row{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-top:1px solid #F0F1F3}.row:first-child{border-top:0}
.warn{color:#B45309;font-weight:600}img{width:100%;height:auto;border-radius:12px;display:block;background:#EEF0F3}a{color:#C2410C}
.hero{font-size:26px;font-weight:800;margin:2px 0 4px;letter-spacing:-.01em}.steps{display:flex;gap:4px;margin:12px 0 4px}
.steps div{flex:1;height:6px;border-radius:3px;background:#E5E7EB}.steps div.on{background:#1F2430}.labels{display:flex;font-size:12px;color:#9CA3AF;font-weight:600}
.labels span{flex:1}.labels span.on{color:#1F2430}.link{width:100%;box-sizing:border-box;font:13px ui-monospace,monospace;padding:8px;border:1px solid #E5E7EB;border-radius:8px;background:#F9FAFB;color:#374151}
.tag{display:inline-block;font-size:12px;font-weight:700;padding:2px 8px;border-radius:99px;background:#FEF3C7;color:#92400E;margin-left:6px}</style></head>
<body><main>${body}<p class=muted style="margin-top:28px">Shared by the carrier through HaulBook. The link stops working after delivery.</p></main></body></html>`;

export const HEADERS = {
  'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
};
const html = (status: number, body: string) => new Response(body, { status, headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8' } });

/**
 * Mobbin MD §4 (DoorDash, sweetgreen, Uber Eats tracking): a window rather than one exact time,
 * ±10% of the time left (15 min to 2 h each side), rounded to 15 minutes.
 */
export function etaWindow(arriveAt: string, minutesLeft: number): { from: string; to: string } {
  const pad = Math.min(120, Math.max(15, Math.round(minutesLeft * 0.1))) * 60e3;
  const q = 15 * 60e3, t = Date.parse(arriveAt);
  return { from: new Date(Math.floor((t - pad) / q) * q).toISOString(), to: new Date(Math.ceil((t + pad) / q) * q).toISOString() };
}
const STEP_OF: Record<TrackView['status'], number> = { booked: 0, at_pickup: 1, on_the_way: 2, at_stop: 2, at_delivery: 3, delivered: 3 };
const STEP_LABELS = ['Booked', 'At pickup', 'On the way', 'Delivered'];

export function renderPage(v: TrackView, token: string) {
  const e = escapeHtml;
  const route = [v.pickupCity, ...v.stopCities, v.deliveryCity].map((x) => e(x)).join(' → ');
  const parts: string[] = [];
  parts.push(`<div class=muted>${e(v.carrier)}${v.mc ? ` · ${e(v.mc)}` : ''}</div><h1>Load #${e(v.loadNumber)}</h1><div class=muted>${route}</div>`);
  // Big headline: when it arrives (as a window) or what is happening, then a labelled stepper.
  const minsLeft = v.eta ? Math.max(1, Math.round((Date.parse(v.eta.arriveAt) - Date.now()) / 60e3)) : 0;
  const win = v.eta ? etaWindow(v.eta.arriveAt, minsLeft) : null;
  const hero = v.status === 'delivered' ? 'Delivered' : win ? `Arriving ${at(win.from, v.tz)} – ${at(win.to, v.tz)}` : v.status === 'booked' ? 'Not picked up yet' : v.status === 'at_delivery' ? 'At delivery now' : v.status === 'at_pickup' ? 'Loading at pickup' : 'On the way';
  const step = STEP_OF[v.status];
  parts.push(`<div class=card><div class=hero>${e(hero)}</div><div class=status>${e(v.statusText)}</div>`);
  parts.push(`<div class=steps aria-hidden=true>${STEP_LABELS.map((_, i) => `<div${i <= step ? ' class=on' : ''}></div>`).join('')}</div><div class=labels>${STEP_LABELS.map((l, i) => `<span${i === step ? ' class=on' : ''}>${e(l)}</span>`).join('')}</div>`);
  if (v.eta && !v.fix?.stale) parts.push(`<p style="margin:10px 0 2px">Truck is ${Math.round(v.eta.distanceM / 1609.344)} mi from ${e(v.eta.place.replace(/^(delivery|pickup|stop) in /, ''))}.</p>`);
  if (v.eta) {
    parts.push(`<div class=row><span>ETA to ${e(v.eta.place)}</span><b>${e(at(v.eta.arriveAt, v.tz))}${v.eta.source === 'estimate' ? '<span class=tag>estimate</span>' : ''}</b></div>`);
    parts.push(`<div class=row><span>Time left</span><span>about ${duration(Math.max(1, Math.round((Date.parse(v.eta.arriveAt) - Date.now()) / 60e3)))} · ${Math.round(v.eta.distanceM / 1609.344)} mi</span></div>`);
    if (v.eta.source === 'estimate') parts.push(`<div class=muted>Estimate from straight-line distance at 50 mph. The routing service didn't answer.</div>`);
  } else if (v.etaNote && v.status !== 'delivered') parts.push(`<div class=muted>${e(v.etaNote)}</div>`);
  if (v.fix && v.status !== 'delivered') {
    parts.push(v.fix.stale
      ? `<div class="row warn"><span>Location not updated since ${e(at(v.fix.at, v.tz))}</span></div>`
      : `<div class=row><span>Location</span><span>Updated ${ago(Date.now() - Date.parse(v.fix.at))}</span></div>`);
  }
  parts.push('</div>');
  if (v.fix && v.status !== 'delivered') {
    parts.push(`<img src="/t/${e(token)}/map.png" alt="Map: truck${v.fix.stale ? ' (last known position)' : ''} and next stop" width=600 height=340>`);
    parts.push(`<p><a href="https://www.google.com/maps/search/?api=1&amp;query=${v.fix.lat.toFixed(4)},${v.fix.lng.toFixed(4)}" rel="noopener noreferrer" target=_blank>Open in Maps</a>${v.fix.stale ? ' <span class=muted>(last known position)</span>' : ''}</p>`);
  }
  if (v.status !== 'delivered') {
    // No scripts are allowed on this page (CSP), so the link is shown ready to select and copy.
    const url = `${env.publicUrl}/t/${token}`;
    parts.push(`<div class=card><div class=muted style="margin-bottom:6px">Share this page with your team</div><input class=link readonly value="${e(url)}" aria-label="Tracking link"></div>`);
  }
  return page(`Load #${v.loadNumber}`, parts.join('\n'), v.status !== 'delivered');
}

// ---- rate limit: per link and per IP, fixed one-hour windows, in memory (one API instance)
const hits = new Map<string, { hour: number; n: number }>();
export function overLimit(keys: string[], now = Date.now()) {
  const hour = Math.floor(now / 3600e3);
  if (hits.size > 50_000) for (const [k, v] of hits) if (v.hour !== hour) hits.delete(k);
  let over = false;
  for (const k of keys) {
    const h = hits.get(k);
    const n = h && h.hour === hour ? h.n + 1 : 1;
    hits.set(k, { hour, n });
    if (n > env.trackingRatePerHour) over = true;
  }
  return over;
}
/** The client address the proxy saw (the last X-Forwarded-For entry is the one Railway's edge added). */
export const clientIp = (c: any) => String(c.req.header('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean).pop() || 'direct';

async function byToken(token: string) {
  if (!/^[A-Za-z0-9_-]{30,60}$/.test(token)) return null;
  const [l] = await sql`select * from tracking_links where "tokenHash" = ${hashToken(token)}`;
  if (!l) return null;
  const link = row<any>(l);
  const [ld] = await sql`select * from loads where id = ${link.loadId}`;
  return ld ? { link, load: row<any>(ld) } : null;
}

const GONE = page('Tracking link', `<h1>This tracking link doesn't work</h1><p>It was turned off or never existed. Ask the carrier for a new link.</p>`);
const LIMIT = page('Tracking link', `<h1>Too many requests</h1><p>This page was opened too many times in the last hour. Try again later.</p>`);

/** Public routes on the root app (outside /v1): /t/:token and /t/:token/map.png. */
export function registerTrackingPages(root: Hono) {
  root.get('/t/:token', async (c) => {
    const token = c.req.param('token');
    if (overLimit([`t:${hashToken(token)}`, `ip:${clientIp(c)}`])) return html(429, LIMIT);
    const x = await byToken(token);
    if (!x || x.link.revokedAt) return html(404, GONE);
    const { link, load } = x;
    if (stateOf(link) === 'expired') {
      const { settings } = await settingsOf(load.companyId);
      const tz = settings.timeZone || 'America/Chicago';
      return html(410, page('Tracking ended', `<h1>Tracking for load #${escapeHtml(load.loadNumber)} ended</h1><p>${load.deliveredAt && DONE.has(load.status) ? `Delivered at ${escapeHtml(at(load.deliveredAt, tz))}.` : 'This link has expired.'}</p>`));
    }
    // Views and "opened" for the link history (an "opened" entry at most every 30 minutes).
    await sql`update tracking_links set views = views + 1, "lastViewedAt" = now() where id = ${link.id}`;
    if (!link.lastViewedAt || Date.now() - Date.parse(link.lastViewedAt) > 30 * 60e3) await event(load.companyId, load.id, link.id, 'opened', null);
    return html(200, renderPage(await trackView(load.companyId, load), token));
  });

  root.get('/t/:token/map.png', async (c) => {
    const token = c.req.param('token');
    if (overLimit([`t:${hashToken(token)}`, `ip:${clientIp(c)}`])) return new Response('Too many requests', { status: 429, headers: HEADERS });
    const x = await byToken(token);
    if (!x || x.link.revokedAt || stateOf(x.link) === 'expired') return new Response('Not found', { status: 404, headers: HEADERS });
    return mapResponse(x.load.companyId, x.load);
  });
}

async function mapResponse(companyId: string, load: any) {
  if (load.status !== 'in_transit') return new Response('Not found', { status: 404, headers: HEADERS });
  const v = await trackView(companyId, load);
  if (!v.fix) return new Response('Not found', { status: 404, headers: HEADERS });
  const png = await mapFor(companyId, { truck: v.fix, stale: v.fix.stale, destination: v.destination, route: v.route });
  if (!png) return new Response(NO_MAP_SVG, { headers: { ...HEADERS, 'content-type': 'image/svg+xml' } });
  return new Response(png, { headers: { ...HEADERS, 'content-type': 'image/png' } });
}

// ---- office map picture: a signed, expiring URL (an <Image> can't send the sign-in header on the web)
const mapSig = (companyId: string, loadId: string, exp: number) => createHmac('sha256', env.jwtSecret).update(`trackmap:${companyId}:${loadId}:${exp}`).digest('base64url');
export function officeMapUrl(companyId: string, loadId: string) {
  const exp = Math.floor(Date.now() / 1000) + 600;
  return `${env.publicUrl}/v1/tracking-map/${companyId}/${loadId}?exp=${exp}&sig=${mapSig(companyId, loadId, exp)}`;
}
function okSig(companyId: string, loadId: string, exp?: string, sig?: string) {
  const e = Number(exp);
  if (!sig || !Number.isFinite(e) || e < Date.now() / 1000) return false;
  const a = Buffer.from(mapSig(companyId, loadId, e)), b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Unauthenticated /v1 routes (signed URLs). */
export function registerTrackingPublic(api: Hono<Env>) {
  api.get('/tracking-map/:companyId/:loadId', async (c) => {
    const { companyId, loadId } = c.req.param();
    if (!okSig(companyId, loadId, c.req.query('exp'), c.req.query('sig'))) return c.json({ error: 'Link expired' }, 403);
    const [l] = await sql`select * from loads where id = ${loadId} and "companyId" = ${companyId}`;
    if (!l) return c.json({ error: 'Not found' }, 404);
    return mapResponse(companyId, row(l));
  });
}

// ---------------------------------------------------------------- office and driver routes

const LEVELS = new Set(['always', 'while_using', 'denied', 'undetermined', 'unsupported']);

export function registerTracking(app: Hono<Env>) {
  app.post('/loads/:id/tracking-links', officeOnly, async (c) => {
    const s = c.get('session');
    const load = await loadOf(s.companyId, c.req.param('id')!);
    const b = await c.req.json().catch(() => ({}));
    const emailTo = Array.isArray(b.emailTo) ? b.emailTo : typeof b.emailTo === 'string' && b.emailTo ? [b.emailTo] : [];
    return c.json(await createLink(s.companyId, load, s.userId, { emailTo }), 201);
  });

  app.get('/loads/:id/tracking-links', officeOnly, async (c) => {
    const s = c.get('session');
    const load = await loadOf(s.companyId, c.req.param('id')!);
    return c.json(await history(s.companyId, load.id));
  });

  app.delete('/tracking-links/:id', officeOnly, async (c) => {
    const s = c.get('session');
    await revoke(s.companyId, c.req.param('id')!, s.userId);
    return c.json({ ok: true });
  });

  app.post('/tracking-links/:id/sent', officeOnly, async (c) => {
    const s = c.get('session');
    const b = await c.req.json().catch(() => ({}));
    const [l] = await sql`select "loadId" from tracking_links where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
    if (!l) throw new TrackingError(404, 'Link not found');
    await event(s.companyId, l.loadId, c.req.param('id')!, 'sent', s.userId, { via: b.via === 'share' ? 'share' : 'copy' });
    return c.json({ ok: true });
  });

  /** "Where's my truck": every load in transit, link or not. */
  app.get('/loads/:id/where', officeOnly, async (c) => {
    const s = c.get('session');
    const load = await loadOf(s.companyId, c.req.param('id')!);
    const { settings } = await settingsOf(s.companyId);
    const v = await trackView(s.companyId, load);
    const drivers = rows<any>(await sql`select "locationLevel", "locationLevelAt" from users where id in ${sql([load.driverId, load.coDriverId].filter(Boolean).concat(['-']))}`);
    const said = drivers.filter((d) => d.locationLevel);
    const driverLocation = !said.length ? 'unknown' : said.every((d) => d.locationLevel === 'denied' || d.locationLevel === 'undetermined') ? 'off' : said.some((d) => d.locationLevel === 'always') ? 'on' : 'limited';
    return c.json({
      status: v.status, statusText: v.statusText, fix: v.fix, eta: v.eta, etaNote: v.etaNote,
      mapUrl: v.fix && load.status === 'in_transit' ? officeMapUrl(s.companyId, load.id) : null,
      driverLocation, gpsOn: !!settings.gpsArrival, trackingLinks: !!settings.trackingLinks, map: has.mapbox(), email: has.email(),
      ...(await history(s.companyId, load.id)),
    });
  });

  /** The driver's phone says whether it may use location (sent on each sync while a link is open). */
  app.post('/me/location-level', async (c) => {
    const s = c.get('session');
    if (s.role !== 'driver') return c.json({ ok: true });
    const b = await c.req.json().catch(() => ({}));
    if (!LEVELS.has(b.level)) throw new TrackingError(422, 'Unknown location level');
    await sql`update users set "locationLevel" = ${b.level}, "locationLevelAt" = now() where id = ${s.userId}`;
    return c.json({ ok: true });
  });
}
