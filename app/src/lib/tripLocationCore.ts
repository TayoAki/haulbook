// Trip location on the phone (plan 07, shared with plan 08), without React Native imports so it can be tested with
// the OS mocked. tripLocation.ts wires it to expo-location, expo-task-manager, the file system and the API.
//
// The background task only appends to a location queue on disk and returns; uploads happen in batches when the app
// runs and on each background wake. Each batch keeps its id across retries (Idempotency-Key), and the server drops
// duplicate events, so a retried or out-of-order batch never double-counts.
//
// Privacy: geofences are armed only for the loads the server says are active for this driver (GET /me/trip-location),
// and everything stops when the company turns GPS off, the load is delivered or the driver is taken off it.
//
// Plan 08 (broker tracking link): when the server says an in-transit load has an open link (share.until), the phone
// sends continuous updates (Balanced accuracy, ~200 m apart, batched every few minutes) on iOS and Android, with the
// notification "Sharing location with the broker for #123". It stops at the next sync after delivery, revoke or
// expiry, and on its own once share.until has passed.
//
// Track plan (on-duty mode): when the company shares location while on duty and the driver turned "On duty" on, the
// server's answer carries duty.on, and the phone sends updates with no load at all (notification "Sharing location
// with <company>"). They go to POST /me/duty/locations as DUTY events. Going off duty, the company turning it off,
// or the server refusing (stop) ends it at the next sync.

export type LocKind = 'fix' | 'enter' | 'exit' | 'tap_arrive' | 'tap_depart' | 'edit_arrive' | 'edit_depart';
export type LocSource = 'geofence' | 'tap' | 'update' | 'driver_edit';

/** loadId of on-duty points (they belong to no load). */
export const DUTY = '__duty__';

export interface QueuedEvent {
  /** DUTY for on-duty points. */
  loadId: string;
  kind: LocKind;
  at: string;
  source: LocSource;
  stopKey?: string;
  lat?: number;
  lng?: number;
  accuracyM?: number;
  reason?: string;
  /** On-duty points: what the phone reported. */
  speedMps?: number;
  heading?: number;
  /** Set when the event is put in a batch; the batch id is reused on every retry. */
  batch?: string;
}

export interface Region { identifier: string; latitude: number; longitude: number; radius: number; place?: string }
export interface ActiveLoad { loadId: string; loadNumber: string; status: string; regions: Region[]; share?: { until: string } | null }
export interface ActiveAnswer { on: boolean; reason: string | null; loads: ActiveLoad[]; /** Track plan: on duty with sharing on (no load needed). */ duty?: { on: boolean; company: string } | null }

/** What the module remembers between launches (and what the background task reads). */
export interface Armed { loads: { loadId: string; loadNumber: string; status: string }[]; geofences: boolean; updates: boolean; lastUpload?: string; offReason?: string | null; regionsKey?: string; /** Plan 08: the load whose location is shared with the broker, and until when. */ sharing?: { loadId: string; loadNumber: string; until: string } | null; /** Updates run for 07's Android in-transit mode too (not only because of sharing). */ androidStops?: boolean; /** Track plan: on duty, sharing with this company. */ duty?: { company: string } | null; /** Why updates run: the notification shown. */ updatesMode?: 'stops' | 'share' | 'duty' }

export type Perm = 'granted' | 'denied' | 'undetermined';
export type Level = 'always' | 'while_using' | 'denied' | 'undetermined' | 'unsupported';

export interface Position { coords: { latitude: number; longitude: number; accuracy: number | null }; timestamp: number }

export interface TripDeps {
  os: string;
  /** Background location is possible on this phone and build (false on web and in Expo Go). */
  backgroundCapable: boolean;
  storage: { get(key: 'queue' | 'armed'): string | null; set(key: 'queue' | 'armed', value: string): void };
  location: {
    getForegroundPermissionsAsync(): Promise<{ status: string }>;
    getBackgroundPermissionsAsync(): Promise<{ status: string }>;
    requestForegroundPermissionsAsync(): Promise<{ status: string }>;
    requestBackgroundPermissionsAsync(): Promise<{ status: string }>;
    getCurrentPositionAsync(o: { accuracy: number }): Promise<Position>;
    startGeofencingAsync(task: string, regions: { identifier: string; latitude: number; longitude: number; radius: number; notifyOnEnter: boolean; notifyOnExit: boolean }[]): Promise<void>;
    stopGeofencingAsync(task: string): Promise<void>;
    hasStartedGeofencingAsync(task: string): Promise<boolean>;
    startLocationUpdatesAsync(task: string, o: Record<string, unknown>): Promise<void>;
    stopLocationUpdatesAsync(task: string): Promise<void>;
    hasStartedLocationUpdatesAsync(task: string): Promise<boolean>;
  };
  /** Accuracy.High, Accuracy.Balanced; GeofencingEventType.Enter / Exit. */
  consts: { high: number; balanced: number; enter: number; exit: number };
  server: {
    active(): Promise<ActiveAnswer>;
    /** ok: stored. stop: the server won't take location for this load any more. drop: refused as bad. retry: no signal / server trouble. */
    upload(loadId: string, body: { deviceTime: string; events: Omit<QueuedEvent, 'loadId' | 'batch'>[] }, batchId: string): Promise<'ok' | 'stop' | 'drop' | 'retry'>;
    /** Track plan: on-duty points (no load). Same answers as upload; stop = off duty or sharing turned off. */
    dutyUpload?(body: { deviceTime: string; events: Omit<QueuedEvent, 'loadId' | 'batch'>[] }, batchId: string): Promise<'ok' | 'stop' | 'drop' | 'retry'>;
    /** Plan 08: tell the office this phone's location permission while a link is open ("location off on driver's phone"). */
    level?(level: Level): Promise<void>;
  };
  now(): Date;
  newKey(): string;
  /** Android's foreground service notification (shown while a load is in transit, while sharing with the broker, or on duty).
   *  For 'duty' the first argument is the company name. */
  notice(loadNumber: string, mode?: 'stops' | 'share' | 'duty'): { title: string; body: string };
}

export const GEOFENCE_TASK = 'haulbook-geofence';
export const UPDATES_TASK = 'haulbook-location-updates';
const MAX_QUEUE = 5000;
const BATCH = 200;

// ---------------------------------------------------------------- queue

/** A damaged queue file (killed mid-write) starts over instead of breaking every later write. */
export function readQueue(d: Pick<TripDeps, 'storage'>): QueuedEvent[] {
  try {
    const v = JSON.parse(d.storage.get('queue') ?? '[]');
    return Array.isArray(v) ? v.filter((e) => e && typeof e.loadId === 'string' && typeof e.kind === 'string' && typeof e.at === 'string') : [];
  } catch {
    return [];
  }
}
function writeQueue(d: Pick<TripDeps, 'storage'>, q: QueuedEvent[]) {
  // Oldest raw fixes go first when the phone has been offline for very long; taps and geofence events are kept.
  while (q.length > MAX_QUEUE) {
    const i = q.findIndex((e) => e.kind === 'fix');
    q.splice(i >= 0 ? i : 0, 1);
  }
  d.storage.set('queue', JSON.stringify(q));
}
export function append(d: Pick<TripDeps, 'storage'>, events: QueuedEvent[]) {
  if (!events.length) return 0;
  writeQueue(d, [...readQueue(d), ...events]);
  return events.length;
}

export function readArmed(d: Pick<TripDeps, 'storage'>): Armed {
  try {
    const v = JSON.parse(d.storage.get('armed') ?? 'null');
    if (v && Array.isArray(v.loads)) return v;
  } catch { /* fall through */ }
  return { loads: [], geofences: false, updates: false };
}
const writeArmed = (d: Pick<TripDeps, 'storage'>, a: Armed) => d.storage.set('armed', JSON.stringify(a));

// ---------------------------------------------------------------- background task

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The TaskManager handler, for both tasks. Turns OS events into queued events and returns.
 * Geofence region identifiers are "<loadId>|<stopKey>". Location updates belong to the armed in-transit load.
 */
export function handleTaskEvent(d: Pick<TripDeps, 'storage' | 'consts' | 'now'>, task: string, body: { data?: any; error?: { message?: string } | null }): number {
  if (body.error || !body.data) return 0;
  if (task === GEOFENCE_TASK) {
    const { eventType, region } = body.data;
    const [loadId, stopKey] = String(region?.identifier ?? '').split('|');
    if (!loadId || !stopKey) return 0;
    if (!readArmed(d).loads.some((l) => l.loadId === loadId)) return 0; // stopped since: record nothing
    const kind: LocKind | null = eventType === d.consts.enter ? 'enter' : eventType === d.consts.exit ? 'exit' : null;
    if (!kind) return 0;
    return append(d, [{ loadId, kind, at: d.now().toISOString(), source: 'geofence', stopKey }]);
  }
  if (task === UPDATES_TASK) {
    const a = readArmed(d);
    const moving = a.loads.find((l) => l.status === 'in_transit');
    const locs: Position[] = Array.isArray(body.data.locations) ? body.data.locations : [];
    // Sharing ended (link expired) and this phone only sent updates because of it: record nothing more for the load.
    const shareOver = !!a.sharing && Date.parse(a.sharing.until) <= d.now().getTime() && !a.androidStops;
    const forLoad = !!moving && (a.androidStops || (!!a.sharing && !shareOver) || (!a.duty && !shareOver));
    if (moving && forLoad) {
      return append(d, locs.filter((p) => p?.coords).map((p) => ({
        loadId: moving.loadId, kind: 'fix' as const, at: iso(p.timestamp), source: 'update' as const,
        lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: p.coords.accuracy ?? undefined,
      })));
    }
    // Track plan: on duty, no load to record for: on-duty points.
    if (!a.duty) return 0;
    return append(d, locs.filter((p) => p?.coords).map((p) => {
      const c = p.coords as Position['coords'] & { speed?: number | null; heading?: number | null };
      return {
        loadId: DUTY, kind: 'fix' as const, at: iso(p.timestamp), source: 'update' as const,
        lat: c.latitude, lng: c.longitude, accuracyM: c.accuracy ?? undefined,
        speedMps: c.speed != null && c.speed >= 0 ? c.speed : undefined, heading: c.heading != null && c.heading >= 0 ? c.heading : undefined,
      };
    }));
  }
  return 0;
}

// ---------------------------------------------------------------- upload

/** Send what's queued, per load, in batches. Stops at the first "no signal". */
export async function flush(d: TripDeps): Promise<{ sent: number; left: number; stopped: string[] }> {
  let q = readQueue(d);
  // Give every unbatched event a batch id first and save it, so a retry after a timeout reuses the same key.
  const open = new Map<string, { id: string; n: number }>();
  for (const e of q) {
    if (e.batch) continue;
    let b = open.get(e.loadId);
    if (!b || b.n >= BATCH) { b = { id: d.newKey(), n: 0 }; open.set(e.loadId, b); }
    e.batch = b.id;
    b.n++;
  }
  writeQueue(d, q);
  let sent = 0;
  const stopped: string[] = [];
  for (const batch of [...new Set(q.map((e) => e.batch!))]) {
    const events = q.filter((e) => e.batch === batch);
    const loadId = events[0].loadId;
    if (stopped.includes(loadId)) { q = q.filter((e) => e.batch !== batch); continue; }
    const body = { deviceTime: d.now().toISOString(), events: events.map(({ loadId: _l, batch: _b, ...e }) => e) };
    const r = loadId === DUTY
      ? (d.server.dutyUpload ? await d.server.dutyUpload(body, batch) : 'drop')
      : await d.server.upload(loadId, body, batch);
    if (r === 'retry') break;
    q = q.filter((e) => e.batch !== batch);
    if (r === 'ok') sent += events.length;
    if (r === 'stop') { stopped.push(loadId); q = q.filter((e) => e.loadId !== loadId); }
    writeQueue(d, q);
  }
  writeQueue(d, q);
  if (sent) writeArmed(d, { ...readArmed(d), lastUpload: d.now().toISOString() });
  if (stopped.includes(DUTY)) {
    // Off duty, or the company stopped sharing: on-duty updates end now (load updates, if any, keep running).
    const a = readArmed(d);
    const loadUpdates = a.updates && (a.androidStops || !!a.sharing);
    if (a.updates && !loadUpdates && (await d.location.hasStartedLocationUpdatesAsync(UPDATES_TASK).catch(() => false))) await d.location.stopLocationUpdatesAsync(UPDATES_TASK);
    writeArmed(d, { ...a, duty: null, updates: loadUpdates, updatesMode: loadUpdates ? a.updatesMode : undefined });
  }
  const loadStops = stopped.filter((x) => x !== DUTY);
  if (loadStops.length) {
    // That load's events are ignored from now on; with no load left (and not on duty), the OS stops too. Other loads
    // keep their geofences until the next sync re-arms from the server's list.
    const a = readArmed(d);
    const rest = a.loads.filter((l) => !loadStops.includes(l.loadId));
    if (rest.length || a.duty) writeArmed(d, { ...a, loads: rest });
    else await stopAll(d);
  }
  return { sent, left: q.length, stopped };
}

// ---------------------------------------------------------------- permissions

export async function level(d: TripDeps): Promise<Level> {
  if (d.os === 'web') return 'unsupported';
  const fg = (await d.location.getForegroundPermissionsAsync()).status as Perm;
  if (fg !== 'granted') return fg === 'denied' ? 'denied' : 'undetermined';
  if (!d.backgroundCapable) return 'while_using';
  const bg = (await d.location.getBackgroundPermissionsAsync()).status as Perm;
  return bg === 'granted' ? 'always' : 'while_using';
}

/** Ask in the order both stores require: while using first, then all the time. Call only after the disclosure. */
export async function askPermission(d: TripDeps, want: 'while_using' | 'always'): Promise<Level> {
  if (d.os === 'web') return 'unsupported';
  const fg = await d.location.requestForegroundPermissionsAsync();
  if (fg.status !== 'granted') return 'denied';
  if (want === 'always' && d.backgroundCapable) await d.location.requestBackgroundPermissionsAsync();
  return level(d);
}

// ---------------------------------------------------------------- sessions

/**
 * Arm the OS for the server's list of active loads: geofences around the stops not yet left (Always only), and on
 * Android a foreground service with a visible notification while a load is in transit (Android does not restart a
 * closed app for geofence events). Anything not on the list is stopped.
 */
export async function arm(d: TripDeps, answer: ActiveAnswer): Promise<Armed> {
  const prev = readArmed(d);
  const lv = await level(d);
  const loads = answer.on ? answer.loads : [];
  const regions = loads.flatMap((l) => l.regions);
  const can = lv === 'always';
  const geofences = can && regions.length > 0;
  const moving = loads.find((l) => l.status === 'in_transit');
  // Plan 08: an open broker link on the in-transit load means live updates on any phone, until it ends.
  const share = moving?.share && Date.parse(moving.share.until) > d.now().getTime() ? moving.share : null;
  const androidStops = d.os === 'android' && !!moving;
  // Track plan: on duty, updates run with or without a load.
  const duty = answer.duty?.on ? { company: answer.duty.company } : null;
  const updates = can && ((!!moving && (androidStops || !!share)) || !!duty);
  const sharing = updates && share && moving ? { loadId: moving.loadId, loadNumber: moving.loadNumber, until: share.until } : null;
  const updatesMode: Armed['updatesMode'] = !updates ? undefined : sharing ? 'share' : moving && androidStops ? 'stops' : 'duty';
  // Same regions as last time and still running: leave the OS alone (re-arming can repeat "enter" events).
  const regionsKey = regions.map((r) => `${r.identifier}@${r.latitude},${r.longitude},${r.radius}`).join(';');
  const same = geofences && prev.geofences && prev.regionsKey === regionsKey && (await d.location.hasStartedGeofencingAsync(GEOFENCE_TASK).catch(() => false));
  if (same) { /* already armed */ }
  else if (geofences) await d.location.startGeofencingAsync(GEOFENCE_TASK, regions.map((r) => ({ identifier: r.identifier, latitude: r.latitude, longitude: r.longitude, radius: r.radius, notifyOnEnter: true, notifyOnExit: true })));
  else if (await d.location.hasStartedGeofencingAsync(GEOFENCE_TASK).catch(() => false)) await d.location.stopGeofencingAsync(GEOFENCE_TASK);
  const sameUpdates = updates && prev.updates && prev.loads.find((l) => l.status === 'in_transit')?.loadId === moving?.loadId
    && (prev.sharing?.loadId ?? null) === (sharing?.loadId ?? null) && (prev.updatesMode ?? (prev.sharing ? 'share' : 'stops')) === updatesMode
    && (prev.duty?.company ?? null) === (duty?.company ?? null) && (await d.location.hasStartedLocationUpdatesAsync(UPDATES_TASK).catch(() => false));
  if (sameUpdates) { /* already running */ }
  else if (updates) {
    // Same task either way; starting it again swaps the options and the notification text.
    const n = updatesMode === 'duty' ? d.notice(duty!.company, 'duty') : d.notice(moving!.loadNumber, sharing ? 'share' : 'stops');
    const live = !!sharing || updatesMode === 'duty';
    await d.location.startLocationUpdatesAsync(UPDATES_TASK, {
      // Sharing and on duty: batched every 3 minutes so the map stays fresh; otherwise every 5. Both Balanced, ~200 m apart.
      accuracy: d.consts.balanced, distanceInterval: 200, deferredUpdatesInterval: (live ? 3 : 5) * 60e3, deferredUpdatesDistance: live ? 500 : 1000, pausesUpdatesAutomatically: true,
      activityType: 2, // CLActivityType.automotiveNavigation (iOS)
      showsBackgroundLocationIndicator: true,
      foregroundService: { notificationTitle: n.title, notificationBody: n.body, killServiceOnDestroy: false },
    });
  } else if (await d.location.hasStartedLocationUpdatesAsync(UPDATES_TASK).catch(() => false)) await d.location.stopLocationUpdatesAsync(UPDATES_TASK);
  const next: Armed = { loads: loads.map(({ loadId, loadNumber, status }) => ({ loadId, loadNumber, status })), geofences, updates, lastUpload: prev.lastUpload, offReason: answer.on ? null : answer.reason, regionsKey: geofences ? regionsKey : undefined, sharing, androidStops: updates && androidStops, duty: updates ? duty : null, updatesMode };
  writeArmed(d, next);
  return next;
}

/** On app start, on each sync and after "I've picked up" / "I've delivered": ask the server, then arm or stop. */
export async function sync(d: TripDeps) {
  if (d.os === 'web') return readArmed(d);
  let answer: ActiveAnswer;
  try {
    answer = await d.server.active();
  } catch {
    return readArmed(d); // no signal: keep what's armed (the server still checks every upload)
  }
  const a = await arm(d, answer);
  // While a broker link is open, the office learns if this phone can't share (permission off or "while using" only).
  if (answer.on && answer.loads.some((l) => l.share) && d.server.level) await d.server.level(await level(d)).catch(() => undefined);
  await flush(d);
  return a;
}

/** "I'm here" / "Leaving": the time now and, with permission, one GPS fix. Queued, then sent. */
export async function stamp(d: TripDeps, loadId: string, stopKey: string, which: 'arrive' | 'depart') {
  const at = d.now().toISOString();
  let pos: Position | null = null;
  if (d.os !== 'web' && (await d.location.getForegroundPermissionsAsync()).status === 'granted') {
    pos = await Promise.race([
      d.location.getCurrentPositionAsync({ accuracy: d.consts.high }).catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), 15_000)),
    ]);
  }
  const ev: QueuedEvent = { loadId, kind: which === 'arrive' ? 'tap_arrive' : 'tap_depart', at, source: 'tap', stopKey };
  if (pos) Object.assign(ev, { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracyM: pos.coords.accuracy ?? undefined });
  append(d, [ev]);
  const r = await flush(d);
  return { event: ev, sent: r.left === 0 && !r.stopped.includes(loadId), stopped: r.stopped.includes(loadId) };
}

/** The driver fixes a time (yard next door, phone died). Needs a reason; the office sees "edited". */
export async function correct(d: TripDeps, loadId: string, stopKey: string, which: 'arrive' | 'depart', at: string, reason: string) {
  append(d, [{ loadId, kind: which === 'arrive' ? 'edit_arrive' : 'edit_depart', at, source: 'driver_edit', stopKey, reason: reason.trim() }]);
  return flush(d);
}

/** Stop everything (sign-out, or the driver turns location off). Queued events still upload. */
export async function stopAll(d: TripDeps) {
  return arm(d, { on: false, reason: null, loads: [] });
}

export async function status(d: TripDeps) {
  const a = readArmed(d);
  return { level: await level(d), armed: a, queued: readQueue(d).length };
}

/**
 * Plan 08: the snapshot shows an open broker link on this driver's in-transit load. The server's list is the truth
 * (it also knows about revoke and delivery), so this re-syncs and reports whether live sharing is running.
 */
export async function shareLive(d: TripDeps, loadId: string, until: string) {
  if (d.os === 'web') return { started: false as const, reason: 'Live sharing needs the phone app.' };
  if (Date.parse(until) <= d.now().getTime()) return { started: false as const, reason: 'The tracking link has ended.' };
  const a = await sync(d);
  if (a.sharing?.loadId === loadId) return { started: true as const, until: a.sharing.until };
  const lv = await level(d);
  return { started: false as const, reason: lv === 'always' ? 'The office stopped sharing for this load.' : 'Location is not allowed all the time on this phone.' };
}
