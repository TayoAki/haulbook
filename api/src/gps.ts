// GPS arrival and departure (plan 07), server side of the shared Trip location module (plan 08 reads latest()).
//   POST /loads/:id/location     the driver's phone uploads a batch of events (Idempotency-Key = batch id)
//   GET  /loads/:id/stops        stops with their facility, the visits worked out from the events, detention to report
//   GET  /me/trip-location       which loads this phone may record location for, with the geofences to arm
//   PATCH /facilities/:id        office fixes an address, a pin, the name or the radius
// Location is recorded only from a driver on the load, only while the load is active, and only when the company
// turned "GPS arrival times" on (and its plan includes gps_detention). Raw fixes are deleted after retentionDays.
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { id, row, rows, sql } from './db';
import { env } from './env';
import { FacilityError, facilityById, geocodeFacility, pinFromDriver, stopPlaces, updateFacility, type Facility } from './facilities';
import { geocoderConfigured } from './mileage';
import { allows, requireFeature } from './plans';
import { notify } from './push';
import { sharesFor } from './tracking';
import { DEFAULT_RULES, overFreeTime, visitsFor, type EventKind, type LocEvent, type StopPlace, type Visit } from './visits';
import { ruleForLoad } from './detention-terms';

export class GpsError extends Error {
  constructor(public status: 403 | 404 | 409 | 422, message: string, public detail: Record<string, unknown> = {}) {
    super(message);
  }
}
export const gpsErrorStatus = (e: unknown) => (e instanceof GpsError || e instanceof FacilityError ? e.status : null);
export const gpsErrorBody = (e: unknown) => ({ error: (e as Error).message, ...(e instanceof GpsError ? e.detail : {}) });

// ---------------------------------------------------------------- settings

export interface GpsRules { mergeMinutes: number; skewMinutes: number; noExitHours: number; retentionDays: number; afterDeliveryMinutes: number }

async function settingsOf(companyId: string) {
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  return ((typeof c?.settings === 'string' ? JSON.parse(c.settings) : c?.settings) ?? {}) as any;
}

export function rulesFrom(settings: any): GpsRules {
  const g = settings?.gps ?? {};
  const n = (v: unknown, d: number, lo: number, hi: number) => (Number(v) >= lo && Number(v) <= hi ? Number(v) : d);
  return {
    mergeMinutes: n(g.mergeMinutes, DEFAULT_RULES.mergeMinutes, 0, 120),
    skewMinutes: n(g.skewMinutes, DEFAULT_RULES.skewMinutes, 1, 120),
    noExitHours: n(g.noExitHours, DEFAULT_RULES.noExitHours, 1, 72),
    retentionDays: n(g.retentionDays, DEFAULT_RULES.retentionDays, 1, 365),
    afterDeliveryMinutes: n(g.afterDeliveryMinutes, DEFAULT_RULES.afterDeliveryMinutes, 0, 360),
  };
}

/** Is GPS arrival on for this company: its own switch (off by default) and its plan. */
export async function gpsState(companyId: string, settings?: any) {
  const s = settings ?? (await settingsOf(companyId));
  if (!s.gpsArrival) return { on: false as const, reason: 'GPS arrival times are off for your company.' };
  if (env.billingEnforce && !(await allows(companyId, 'gps_detention'))) return { on: false as const, reason: "GPS arrival times aren't on your plan." };
  return { on: true as const, reason: null };
}

/** PATCH /settings: gpsArrival on/off and the visit rules. Turning it on needs the plan feature. */
export async function gpsSettings(companyId: string, b: any): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  if ('gpsArrival' in b) {
    if (b.gpsArrival === true) await requireFeature(companyId, 'gps_detention');
    out.gpsArrival = b.gpsArrival === true;
  }
  if (b.gps && typeof b.gps === 'object') {
    const cur = rulesFrom(await settingsOf(companyId));
    const next = { ...cur };
    const set = (k: keyof GpsRules, lo: number, hi: number, label: string) => {
      if (!(k in b.gps)) return;
      const v = Math.round(Number(b.gps[k]));
      if (!(v >= lo && v <= hi)) throw new GpsError(422, `${label} must be between ${lo} and ${hi}.`);
      next[k] = v;
    };
    set('mergeMinutes', 0, 120, 'Merge window (minutes)');
    set('skewMinutes', 1, 120, 'Clock check (minutes)');
    set('noExitHours', 1, 72, 'Departure unknown after (hours)');
    set('retentionDays', 1, 365, 'Keep GPS points (days)');
    set('afterDeliveryMinutes', 0, 360, 'Time to leave the final stop (minutes)');
    out.gps = next;
  }
  return out;
}

/** What settingsOut adds: the switch, the rules, and whether the geocoder is set up. */
export async function gpsSettingsOut(companyId: string, settings: any) {
  const st = await gpsState(companyId, settings);
  return { gpsArrival: !!settings?.gpsArrival, gps: { ...rulesFrom(settings), on: st.on, geocoder: geocoderConfigured() } };
}

// ---------------------------------------------------------------- the load's location window

const ACTIVE = new Set(['booked', 'in_transit']);
/** Taps and geofences: from assignment (arrival at the shipper) until shortly after delivery. Raw fixes: only in transit. */
function windowFor(load: any, rules: GpsRules, kind: EventKind | 'any', now = Date.now()) {
  if (kind === 'fix') return load.status === 'in_transit';
  if (ACTIVE.has(load.status)) return true;
  if (load.status === 'delivered' && load.deliveredAt) return now <= Date.parse(load.deliveredAt) + rules.afterDeliveryMinutes * 60e3;
  return false;
}

const onLoad = (load: any, userId: string) => load.driverId === userId || load.coDriverId === userId;

async function loadOf(companyId: string, loadId: string) {
  const [l] = await sql`select * from loads where id = ${loadId} and "companyId" = ${companyId}`;
  if (!l) throw new GpsError(404, 'Load not found');
  return row<any>(l);
}

// ---------------------------------------------------------------- visits

async function eventsOf(loadId: string): Promise<LocEvent[]> {
  return rows<any>(await sql`select kind, at, lat, lng, "accuracyM", "stopKey", source, "skewMs", "userId", reason from location_events where "loadId" = ${loadId} and kind <> 'fix' order by at`)
    .map((e) => ({ ...e, skewMs: Number(e.skewMs ?? 0) }));
}

export async function visitsOfLoad(companyId: string, load: any, settings?: any) {
  const s = settings ?? (await settingsOf(companyId));
  const rules = rulesFrom(s);
  const stops = await stopPlaces(companyId, load);
  const visits = visitsFor(load.id, stops, await eventsOf(load.id), { ...rules, deliveredAt: load.deliveredAt ?? null, now: new Date() });
  return { stops, visits, rules, settings: s };
}

/** Free time at this load's stops: the broker's detention terms when it has them, else the company's rule. */
const freeHoursOf = async (load: any, settings: any) => (await ruleForLoad(load, settings)).freeHours;

/** Closed visits past free time with no detention reported for them yet: the phone offers "Report detention" filled in. */
async function detentionToReport(load: any, stops: StopPlace[], visits: Visit[], settings: any) {
  const free = await freeHoursOf(load, settings);
  const done = new Set((await sql`select "visitId" from accessorials where "loadId" = ${load.id} and "visitId" is not null`).map((r: any) => r.visitId));
  return visits.filter((v) => v.arrivedAt && v.departedAt && overFreeTime(v, free) && !done.has(v.id)).map((v) => {
    const s = stops.find((x) => x.stopKey === v.stopKey)!;
    return { visitId: v.id, stopKey: v.stopKey, place: s.name || s.city, city: s.city, arrivedAt: v.arrivedAt!, departedAt: v.departedAt!, onSiteMinutes: v.onSiteMinutes!, verified: v.verified };
  });
}

/** For plan 08 (broker tracking link): the newest point for a load. */
export async function latest(loadId: string) {
  const [e] = await sql`select at, lat, lng, "accuracyM", kind, source from location_events where "loadId" = ${loadId} and lat is not null order by at desc limit 1`;
  return e ? row<{ at: string; lat: number; lng: number; accuracyM?: number; kind: EventKind; source: string }>(e) : null;
}

/** Evidence for a detention report: a snapshot of the visit, so later edits can't change what was claimed. */
export async function detentionEvidence(companyId: string, load: any, visitId: string, reported: { arrivedAt?: string; departedAt?: string }) {
  await requireFeature(companyId, 'gps_detention');
  const { stops, visits, settings } = await visitsOfLoad(companyId, load);
  const v = visits.find((x) => x.id === visitId);
  if (!v) throw new GpsError(422, 'That GPS visit is not on this load.');
  const s = stops.find((x) => x.stopKey === v.stopKey)!;
  const arrivedAt = reported.arrivedAt ?? v.arrivedAt, departedAt = reported.departedAt ?? v.departedAt;
  const same = (a?: string, b?: string) => !!a && !!b && Date.parse(a) === Date.parse(b);
  return {
    arrivedAt, departedAt,
    evidence: {
      visit: v,
      stop: { stopKey: s.stopKey, label: s.label, city: s.city, name: s.name ?? null, address: s.address ?? null, lat: s.lat ?? null, lng: s.lng ?? null, radiusM: s.radiusM },
      freeHours: await freeHoursOf(load, settings),
      /** The times on the report are the GPS times (the driver didn't change them on the form). */
      matchesGps: same(arrivedAt, v.arrivedAt) && same(departedAt, v.departedAt),
      takenAt: new Date().toISOString(),
    },
  };
}

// ---------------------------------------------------------------- upload

const KINDS = new Set<EventKind>(['fix', 'enter', 'exit', 'tap_arrive', 'tap_depart', 'edit_arrive', 'edit_depart']);
const SOURCE_FOR: Record<EventKind, string[]> = {
  fix: ['update', 'geofence', 'tap'], enter: ['geofence'], exit: ['geofence'], tap_arrive: ['tap'], tap_depart: ['tap'], edit_arrive: ['driver_edit'], edit_depart: ['driver_edit'],
};
const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v));
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));

function cleanEvents(raw: unknown, stopKeys: Set<string>) {
  if (!Array.isArray(raw) || !raw.length) throw new GpsError(422, 'No location events in the batch.');
  if (raw.length > 500) throw new GpsError(422, 'Send at most 500 location events at a time.');
  return raw.map((e: any, i) => {
    const where = `Event ${i + 1}`;
    if (!e || !KINDS.has(e.kind)) throw new GpsError(422, `${where}: unknown kind.`);
    if (!isDate(e.at)) throw new GpsError(422, `${where}: the time is not a time.`);
    const source = e.source ?? SOURCE_FOR[e.kind as EventKind][0];
    if (!SOURCE_FOR[e.kind as EventKind].includes(source)) throw new GpsError(422, `${where}: source ${source} doesn't go with ${e.kind}.`);
    const lat = num(e.lat), lng = num(e.lng), acc = num(e.accuracyM);
    if ((lat === null) !== (lng === null) || (lat !== null && !(Math.abs(lat) <= 90 && Math.abs(lng!) <= 180))) throw new GpsError(422, `${where}: bad position.`);
    if (acc !== null && !(acc >= 0 && acc < 100000)) throw new GpsError(422, `${where}: bad accuracy.`);
    if (e.kind === 'fix' && lat === null) throw new GpsError(422, `${where}: a fix needs a position.`);
    const stopKey = e.stopKey == null || e.stopKey === '' ? null : String(e.stopKey);
    if (e.kind !== 'fix' && (!stopKey || !stopKeys.has(stopKey))) throw new GpsError(422, `${where}: which stop? (${stopKey ?? 'none'} is not on this load)`);
    const reason = typeof e.reason === 'string' ? e.reason.trim().slice(0, 200) : '';
    if (e.kind.startsWith('edit_') && reason.length < 3) throw new GpsError(422, 'Say why the time is wrong (for example: "yard next door, not the dock").');
    return { kind: e.kind as EventKind, at: new Date(e.at).toISOString(), lat, lng, accuracyM: acc, stopKey, source, reason: reason || null };
  });
}

type Once = (c: any, companyId: string, run: () => Promise<{ status: number; body: unknown }>) => Promise<Response>;

async function timeIn(companyId: string, iso: string, settings?: any) {
  const tz = (settings ?? (await settingsOf(companyId))).timeZone || 'America/Chicago';
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}

async function upload(c: any, once: Once) {
  const s = c.get('session');
  const load = await loadOf(s.companyId, c.req.param('id')!);
  if (s.role !== 'driver') throw new GpsError(403, "Location is only recorded from a driver's phone.");
  if (!onLoad(load, s.userId)) throw new GpsError(403, 'Not your load');
  await requireFeature(s.companyId, 'gps_detention');
  const settings = await settingsOf(s.companyId);
  const st = await gpsState(s.companyId, settings);
  if (!st.on) throw new GpsError(409, st.reason, { gpsOff: true, stop: true });
  const rules = rulesFrom(settings);
  if (!windowFor(load, rules, 'any')) throw new GpsError(409, 'This load is finished. Location is no longer recorded for it.', { stop: true });
  const b = await c.req.json().catch(() => ({}));
  const stopsBefore = await stopPlaces(s.companyId, load);
  const events = cleanEvents(b.events, new Set(stopsBefore.map((x) => x.stopKey)));
  // The phone's clock vs ours at upload. Off by more than skewMinutes: its times are flagged, never trusted as proof.
  const skewMs = isDate(b.deviceTime) ? Date.now() - Date.parse(b.deviceTime) : 0;
  const batchId = String(c.req.header('idempotency-key') ?? '').slice(0, 120) || null;
  return once(c, s.companyId, async () => {
    const before = await visitsOfLoad(s.companyId, load, settings);
    let accepted = 0, duplicates = 0, ignored = 0;
    for (const e of events) {
      if (!windowFor(load, rules, e.kind)) { ignored++; continue; }
      const r = await sql`insert into location_events (id, "companyId", "loadId", "userId", kind, at, lat, lng, "accuracyM", "stopKey", source, "batchId", "skewMs", reason)
        values (${id('le')}, ${s.companyId}, ${load.id}, ${s.userId}, ${e.kind}, ${e.at}, ${e.lat}, ${e.lng}, ${e.accuracyM}, ${e.stopKey ?? ''}, ${e.source}, ${batchId}, ${skewMs}, ${e.reason})
        on conflict ("loadId", "userId", kind, at, "stopKey") do nothing returning id`;
      if (r.length) accepted++;
      else duplicates++;
    }
    // A facility with no pin takes the driver's first accurate "I'm here".
    let pinned = 0;
    for (const e of events) {
      if (e.kind !== 'tap_arrive' || e.lat === null || Math.abs(skewMs) > rules.skewMinutes * 60e3) continue;
      const stop = stopsBefore.find((x) => x.stopKey === e.stopKey);
      if (stop?.facilityId && stop.lat == null && (await pinFromDriver(s.companyId, stop.facilityId, { lat: e.lat, lng: e.lng!, accuracyM: e.accuracyM }))) pinned++;
    }
    const after = await visitsOfLoad(s.companyId, load, settings);
    // The office hears about a new arrival once, whoever's phone sent it (team trucks have two).
    const wasOpen = new Set(before.visits.filter((v) => v.arrivedAt).map((v) => v.id));
    for (const v of after.visits) {
      if (!v.arrivedAt || wasOpen.has(v.id) || v.departedAt || Date.now() - Date.parse(v.arrivedAt) > 2 * 3600e3) continue;
      const [claimed] = await sql`insert into visit_alerts ("visitKey", kind, "companyId") values (${v.id}, 'truck_arrived', ${s.companyId}) on conflict do nothing returning kind`;
      if (!claimed) continue;
      const stop = after.stops.find((x) => x.stopKey === v.stopKey)!;
      notify(s.companyId, { kind: 'truck_arrived', loadId: load.id, place: stop.name || stop.city, time: await timeIn(s.companyId, v.arrivedAt, settings), actorUserId: s.userId });
    }
    return {
      status: 200,
      body: {
        accepted, duplicates, ignored, pinned,
        clockSkew: Math.abs(skewMs) > rules.skewMinutes * 60e3,
        visits: after.visits,
        detention: await detentionToReport(load, after.stops, after.visits, settings),
      },
    };
  });
}

// ---------------------------------------------------------------- jobs

// companies.settings holds the settings as a JSON string inside jsonb (how the app writes them): the queries below read either form.

/** Cron "free-time-alerts" (every 5 minutes): "free time ends in 30 minutes", once per visit. */
export async function freeTimeAlerts(now = new Date()) {
  const loads = rows<any>(await sql`select l.* from loads l join companies c on c.id = l."companyId"
    where ((case when jsonb_typeof(c.settings) = 'string' then (c.settings #>> '{}')::jsonb else c.settings end)->>'gpsArrival') = 'true' and l.status in ('booked', 'in_transit', 'delivered')
      and exists (select 1 from location_events e where e."loadId" = l.id and e.kind <> 'fix' and e.at > now() - interval '24 hours')`);
  let sent = 0;
  for (const load of loads) {
    const settings = await settingsOf(load.companyId);
    if (!(await gpsState(load.companyId, settings)).on) continue;
    const { stops, visits } = await visitsOfLoad(load.companyId, load, settings);
    const free = (await freeHoursOf(load, settings)) * 3600e3;
    for (const v of visits) {
      if (!v.arrivedAt || v.departedAt || v.flags.includes('no_exit')) continue;
      const ends = Date.parse(v.arrivedAt) + free;
      if (now.getTime() < ends - 30 * 60e3 || now.getTime() >= ends) continue;
      const [claimed] = await sql`insert into visit_alerts ("visitKey", kind, "companyId") values (${v.id}, 'free_time_ending', ${load.companyId}) on conflict do nothing returning kind`;
      if (!claimed) continue;
      const stop = stops.find((x) => x.stopKey === v.stopKey)!;
      notify(load.companyId, { kind: 'free_time_ending', loadId: load.id, place: stop.name || stop.city, time: await timeIn(load.companyId, new Date(ends).toISOString(), settings) });
      sent++;
    }
  }
  return { checked: loads.length, sent };
}

/** Cron "location-purge" (daily): raw GPS points older than each company's retention days. Taps, geofence events, visits and evidence stay. */
export async function purgeLocation() {
  const r = await sql`delete from location_events e using companies c
    where c.id = e."companyId" and e.kind = 'fix'
      and e.at < now() - make_interval(days => coalesce(case when ((case when jsonb_typeof(c.settings) = 'string' then (c.settings #>> '{}')::jsonb else c.settings end)->'gps'->>'retentionDays') ~ '^[0-9]+$' then ((case when jsonb_typeof(c.settings) = 'string' then (c.settings #>> '{}')::jsonb else c.settings end)->'gps'->>'retentionDays')::int end, ${DEFAULT_RULES.retentionDays}))
    returning e.id`;
  await sql`delete from visit_alerts where "sentAt" < now() - interval '90 days'`;
  return { deleted: r.length };
}

// ---------------------------------------------------------------- HTTP

const facilityOut = (f: Facility | null) => f;

export function registerGps(app: Hono<Env>, deps: { once: Once }) {
  app.post('/loads/:id/location', (c) => upload(c, deps.once));

  app.get('/loads/:id/stops', async (c) => {
    const s = c.get('session');
    const load = await loadOf(s.companyId, c.req.param('id')!);
    if (s.role === 'driver' && !onLoad(load, s.userId)) throw new GpsError(403, 'Not your load');
    const { stops, visits, settings, rules } = await visitsOfLoad(s.companyId, load);
    const st = await gpsState(s.companyId, settings);
    return c.json({
      gps: { on: st.on, reason: st.reason, freeHours: await freeHoursOf(load, settings), recording: st.on && windowFor(load, rules, 'any') },
      stops, visits,
      detention: s.role === 'driver' || st.on ? await detentionToReport(load, stops, visits, settings) : [],
    });
  });

  /** The phone asks on start and on each sync: which loads may it record, and where are their geofences. */
  app.get('/me/trip-location', async (c) => {
    const s = c.get('session');
    if (s.role !== 'driver') return c.json({ on: false, reason: 'Location is only recorded on drivers’ phones.', loads: [] });
    const settings = await settingsOf(s.companyId);
    const st = await gpsState(s.companyId, settings);
    if (!st.on) return c.json({ on: false, reason: st.reason, loads: [] });
    const rules = rulesFrom(settings);
    const mine = rows<any>(await sql`select * from loads where "companyId" = ${s.companyId} and ("driverId" = ${s.userId} or "coDriverId" = ${s.userId})
      and (status in ('booked', 'in_transit') or (status = 'delivered' and "deliveredAt" > now() - make_interval(mins => ${rules.afterDeliveryMinutes})))
      order by (status = 'in_transit') desc, (status = 'booked') desc, "pickupAt" limit 3`);
    const loads = [];
    // Plan 08: loads whose broker tracking link is open get live updates (share.until) on the phone.
    const shares = await sharesFor(mine.map((x) => x.id));
    let budget = 18; // iOS monitors at most 20 regions per app
    for (const l of mine.filter((x) => windowFor(x, rules, 'any'))) {
      const { stops, visits } = await visitsOfLoad(s.companyId, l, settings);
      // Geofences for the stops not yet left (at most 12: pickup, up to 10 stops, delivery).
      const left = new Set(visits.filter((v) => v.departedAt).map((v) => v.stopKey));
      loads.push({
        loadId: l.id, loadNumber: l.loadNumber, status: l.status, share: shares.get(l.id) ?? null,
        regions: stops.filter((x) => x.lat != null && x.lng != null && !left.has(x.stopKey)).slice(0, Math.min(12, budget))
          .map((x) => ({ identifier: `${l.id}|${x.stopKey}`, latitude: x.lat!, longitude: x.lng!, radius: x.radiusM ?? DEFAULT_RULES.radiusM, place: x.name || x.city })),
      });
      budget -= loads[loads.length - 1].regions.length;
    }
    return c.json({ on: true, reason: null, loads });
  });

  app.get('/facilities', officeOnly, async (c) => {
    const q = String(c.req.query('q') ?? '').trim().toLowerCase();
    const list = rows<Facility>(await sql`select * from facilities where "companyId" = ${c.get('session').companyId}
      and (${q} = '' or lower(name) like ${'%' + q + '%'} or lower(address) like ${'%' + q + '%'}) order by "updatedAt" desc limit 50`);
    return c.json(list);
  });

  app.patch('/facilities/:id', officeOnly, async (c) => {
    const s = c.get('session');
    const b = await c.req.json().catch(() => ({}));
    const st = await gpsState(s.companyId);
    return c.json(facilityOut(await updateFacility(s.companyId, c.req.param('id')!, b, { geocode: st.on })));
  });

  /** "Find on map" again after the map service was down. */
  app.post('/facilities/:id/geocode', officeOnly, async (c) => {
    const s = c.get('session');
    if (!(await facilityById(s.companyId, c.req.param('id')!))) throw new FacilityError(404, 'Facility not found');
    return c.json(await geocodeFacility(s.companyId, c.req.param('id')!));
  });
}
