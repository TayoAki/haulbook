// Truck match: "best truck for each load". Ranks drivers (with the truck they drive) for a load, and suggests
// assignments for every unassigned load on the board. It only reads and suggests; assigning goes through the
// load PATCH (overlap 409, pay prefill, truck, push), so nothing here writes a driver to a load.
//
// Travel: legMiles() in mileage.ts (HERE truck routing, cached). When routing is off, down or slow, the leg is an
// estimate: straight line × 1.2. Drive time is always miles ÷ 50 mph. A route matrix module can replace legs() later.
//
// The hours rule (conservative, US property-carrying HOS, simplified):
//   - Clock now = the ELD's drive / shift / cycle minutes left. No ELD match: a fresh day (11 h drive, 14 h shift,
//     70 h cycle) is assumed and the reason says "hours not known".
//   - The driver's own schedule is played forward from now: each load still to run (booked / in transit, before this
//     one) waits for its pickup time, 1 h loading, its full loaded miles at 50 mph, waits for its delivery time,
//     1 h unloading. In-transit loads count their full miles (we don't know how far along they are).
//   - Driving stops when the 11 h drive or 14 h shift runs out; the driver then takes a 10-hour break (fresh day).
//     After 8 h of driving there is a 30-minute break. Waiting 10 h or more anywhere counts as the 10-hour break.
//     On-duty time (loading, unloading) uses the shift and the cycle. The 34-hour restart is NOT modelled: a cycle
//     that runs out disqualifies the driver.
//   - Then: empty miles to the pickup. Arriving after the pickup appointment disqualifies. Then 1 h loading, the
//     loaded miles, 1 h unloading; arriving after the delivery appointment is a warning ("may deliver late"), not a
//     disqualification. If the driver has a later load, missing its pickup after this one disqualifies.
//   - "h left after" = drive time left in the day at the end of this load (min of drive and shift).
import type { Context, Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { rows, sql, setFields } from './db';
import { addDay, board, isDay, LOCKED_STATUSES, overlaps } from './dispatch';
import { env } from './env';
import { cachedPoint, legMiles, ProviderDown, routingOn, straightMiles, type LatLng } from './mileage';
import { requireFeature } from './plans';
import { companyProfile, EQUIPMENT, type TruckProfile } from './trucks';
import { eldBrief, hoursLeft } from './telematics';

export const FEATURE = 'route_optimization';
export const MPH = 50;
export const ROAD_FACTOR = 1.2;
export const SERVICE_MIN = 60;
const RESET_MIN = 600, DAY_DRIVE = 660, DAY_SHIFT = 840, CYCLE = 70 * 60, BREAK_AFTER = 480, BREAK_MIN = 30;
const MIN = 60_000, H = 3600_000;
/** A driver we can't place costs this much (in empty-mile terms): ranked after every driver we can place. */
const UNKNOWN_COST = 3000;
/** A booked load whose delivery is this far past is treated as done (the driver just didn't tap Delivered). */
const STALE_MS = 12 * H;
/** Per load, the nearest this many drivers (straight line) get a routed leg; the rest an estimate. */
const ROUTED_PER_LOAD = 8;
export { EQUIPMENT };
const EQUIP_LABEL: Record<string, string> = { van: 'van', reefer: 'reefer', flatbed: 'flatbed', step_deck: 'step deck', tanker: 'tanker', power_only: 'power only', other: 'other' };

export class MatchError extends Error {
  constructor(public status: 404 | 409 | 422, message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------- hours (pure)

export interface Clock { driveMin: number | null; shiftMin: number | null; cycleMin: number | null }
export interface Hos { drive: number; shift: number; cycle: number; sinceBreak: number }

export const freshDay = (cycle = CYCLE): Hos => ({ drive: DAY_DRIVE, shift: DAY_SHIFT, cycle, sinceBreak: 0 });
/** The clock now from the ELD (missing parts: a fresh day). Time driven since a break is unknown: assume all of today's driving. */
export function hosFrom(c: Clock | null | undefined): Hos {
  if (!c) return freshDay();
  const drive = c.driveMin ?? DAY_DRIVE;
  return { drive, shift: c.shiftMin ?? DAY_SHIFT, cycle: c.cycleMin ?? CYCLE, sinceBreak: Math.min(BREAK_AFTER, Math.max(0, DAY_DRIVE - drive)) };
}

/** Wait (off duty) from t for `min` minutes. 10 h or more is the 10-hour break. */
export function rest(s: Hos, min: number): Hos {
  if (min <= 0) return s;
  if (min >= RESET_MIN) return freshDay(s.cycle);
  return { ...s, shift: s.shift - min, sinceBreak: min >= BREAK_MIN ? 0 : s.sinceBreak };
}
/** On duty, not driving (loading, unloading). */
export function work(t: number, s: Hos, min: number): { t: number; s: Hos; ok: boolean } {
  let st = s;
  if (st.shift < min) st = freshDay(st.cycle), t += RESET_MIN * MIN; // no shift left to load: break first
  return { t: t + min * MIN, s: { ...st, shift: st.shift - min, cycle: st.cycle - min, sinceBreak: min >= BREAK_MIN ? 0 : st.sinceBreak }, ok: st.cycle - min >= 0 };
}
/** Drive `min` minutes from t, taking the breaks the rules need. ok false = the 70-hour cycle runs out. */
export function drive(t: number, s: Hos, min: number): { t: number; s: Hos; ok: boolean; resets: number } {
  let rem = Math.max(0, min), st = { ...s }, resets = 0;
  for (let guard = 0; rem > 0.001 && guard < 1000; guard++) {
    if (st.cycle <= 0) return { t, s: st, ok: false, resets };
    if (st.sinceBreak >= BREAK_AFTER) {
      t += BREAK_MIN * MIN;
      st = { ...st, shift: st.shift - BREAK_MIN, sinceBreak: 0 };
      continue;
    }
    const can = Math.min(st.drive, st.shift, BREAK_AFTER - st.sinceBreak, st.cycle);
    if (can <= 0) {
      t += RESET_MIN * MIN;
      st = freshDay(st.cycle);
      resets++;
      continue;
    }
    const d = Math.min(can, rem);
    t += d * MIN;
    rem -= d;
    st = { drive: st.drive - d, shift: st.shift - d, cycle: st.cycle - d, sinceBreak: st.sinceBreak + d };
  }
  return { t, s: st, ok: rem <= 0.001, resets };
}
/** Wait until `until` (if later), as rest. */
const waitUntil = (t: number, s: Hos, until: number) => (until > t ? { t: until, s: rest(s, (until - t) / MIN) } : { t, s });

export const driveMinutes = (miles: number) => (miles / MPH) * 60;
export const dur = (min: number) => {
  const m = Math.round(Math.abs(min));
  const h = Math.floor(m / 60), r = m % 60;
  return h && r ? `${h} h ${r} m` : h ? `${h} h` : `${r} m`;
};

// ---------------------------------------------------------------- the world (one read per request)

export interface MLoad {
  id: string; loadNumber: string; status: string; pickupCity: string; deliveryCity: string; pickupAt: string; deliveryAt: string;
  deliveredAt?: string | null; driverId?: string | null; coDriverId?: string | null; truckId?: string | null; miles?: number | null; rate: number;
  needsEquipment?: string | null; needsHazmat?: boolean; maxHeightCm?: number | null;
}
interface MDriver { id: string; name: string; active: boolean; truckId: string | null }
interface MTruck { id: string; unit: string; active: boolean; equipment: string | null; heightCm: number | null; hazmat: string | null; grossWeightKg: number | null; axleCount: number | null }
interface Seen { at: string; point: LatLng; source: 'eld' | 'phone' }
export interface World {
  companyId: string; now: number; settings: any; profile: TruckProfile;
  drivers: MDriver[]; trucks: Map<string, MTruck>; loads: MLoad[];
  clocks: Map<string, Clock & { asOf: string }>; hoursError: string | null; eldConnected: boolean;
  truckSeen: Map<string, Seen>; phoneSeen: Map<string, Seen>;
}

const iso = (v: any) => (v ? new Date(v).toISOString() : null);
const tm = (v: string) => Date.parse(v);
const onLoad = (l: MLoad, driverId: string) => l.driverId === driverId || l.coDriverId === driverId;

export async function loadWorld(companyId: string, span: { from: number; to: number }, now = Date.now()): Promise<World> {
  const [co] = await sql`select settings from companies where id = ${companyId}`;
  const settings = (typeof co?.settings === 'string' ? JSON.parse(co.settings) : co?.settings) ?? {};
  const lo = new Date(Math.min(span.from, now) - 30 * 24 * H), hi = new Date(Math.max(span.to, now) + 14 * 24 * H);
  const [drivers, trucks, loads, truckPos, phonePos, eld] = await Promise.all([
    sql`select u.id, u.name, u.active, (select a."truckId" from truck_assignments a where a."driverId" = u.id and a."endsAt" is null limit 1) as "truckId"
        from users u where u."companyId" = ${companyId} and u.role = 'driver' order by u.name`,
    sql`select id, unit, active, equipment, "heightCm", hazmat, "grossWeightKg", "axleCount" from trucks where "companyId" = ${companyId}`,
    sql`select id, "loadNumber", status, "pickupCity", "deliveryCity", "pickupAt", "deliveryAt", "deliveredAt", "driverId", "coDriverId", "truckId", miles, rate,
          "needsEquipment", "needsHazmat", "maxHeightCm"
        from loads where "companyId" = ${companyId} and "pickupAt" < ${hi} and coalesce("deliveredAt", "deliveryAt") > ${lo} order by "pickupAt"`,
    sql`select distinct on ("truckId") "truckId", at, lat, lng from truck_positions where "companyId" = ${companyId} and at > ${lo} order by "truckId", at desc`,
    sql`select distinct on ("userId") "userId", at, lat, lng from location_events where "companyId" = ${companyId} and lat is not null and at > ${lo} order by "userId", at desc`,
    eldBrief(companyId),
  ]);
  let hours: { hours: any[]; error: string | null } = { hours: [], error: null };
  if (eld.connected.length) hours = await hoursLeft(companyId).catch(() => ({ hours: [], error: 'Hours are not available right now.' }));
  return {
    companyId, now, settings, profile: companyProfile(settings).profile,
    drivers: rows<any>(drivers).map((d) => ({ id: d.id, name: d.name, active: d.active !== false, truckId: d.truckId ?? null })),
    trucks: new Map(rows<any>(trucks).map((t) => [t.id, { id: t.id, unit: t.unit, active: t.active !== false, equipment: t.equipment ?? null, heightCm: t.heightCm ?? null, hazmat: t.hazmat ?? null, grossWeightKg: t.grossWeightKg ?? null, axleCount: t.axleCount ?? null }])),
    loads: rows<any>(loads).map((l) => ({ ...l, pickupAt: iso(l.pickupAt)!, deliveryAt: iso(l.deliveryAt)!, deliveredAt: iso(l.deliveredAt), rate: Number(l.rate), miles: l.miles ?? null, needsHazmat: !!l.needsHazmat })),
    clocks: new Map(hours.hours.map((h) => [h.driverId, h])),
    hoursError: hours.error,
    eldConnected: eld.connected.length > 0,
    truckSeen: new Map(truckPos.map((p: any) => [p.truckId, { at: iso(p.at)!, point: { lat: Number(p.lat), lng: Number(p.lng) }, source: 'eld' as const }])),
    phoneSeen: new Map(phonePos.map((p: any) => [p.userId, { at: iso(p.at)!, point: { lat: Number(p.lat), lng: Number(p.lng) }, source: 'phone' as const }])),
  };
}

// ---------------------------------------------------------------- legs (routed, or estimated)

export interface Leg { miles: number; estimate: boolean }
type Place = { city: string } | { point: LatLng };
const keyOf = (p: Place) => ('city' in p ? `c:${p.city.trim().toUpperCase()}` : `p:${p.point.lat.toFixed(3)},${p.point.lng.toFixed(3)}`);

/** Legs for one request: memoised, routed through mileage.ts while it answers, estimated after the first failure. */
export class Legs {
  private memo = new Map<string, Promise<Leg | null>>();
  private down = false;
  routed = 0;
  estimated = 0;
  constructor(private companyId: string, private profile: TruckProfile, private timeoutMs = env.mileage.timeoutMs) {}
  async point(p: Place): Promise<LatLng | null> {
    return 'point' in p ? p.point : cachedPoint(p.city);
  }
  /** Straight line (no network); null when a place can't be placed. */
  async straight(a: Place, b: Place) {
    const [x, y] = await Promise.all([this.point(a), this.point(b)]);
    return x && y ? straightMiles(x, y) : null;
  }
  async estimate(a: Place, b: Place): Promise<Leg | null> {
    const s = await this.straight(a, b);
    return s === null ? null : { miles: Math.round(s * ROAD_FACTOR), estimate: true };
  }
  /** Truck miles from a to b. route=false: estimate only (saves provider calls for far-away drivers). */
  leg(a: Place, b: Place, route = true): Promise<Leg | null> {
    if ('city' in a && 'city' in b && a.city.trim().toUpperCase() === b.city.trim().toUpperCase()) return Promise.resolve({ miles: 0, estimate: false });
    const k = `${keyOf(a)}>${keyOf(b)}>${route && !this.down ? 'r' : 'e'}`;
    let hit = this.memo.get(k);
    if (!hit) {
      hit = this.compute(a, b, route);
      this.memo.set(k, hit);
    }
    return hit;
  }
  private async compute(a: Place, b: Place, route: boolean): Promise<Leg | null> {
    if (route && !this.down && routingOn()) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), this.timeoutMs);
      try {
        const r = await legMiles(this.companyId, 'city' in a ? a.city : a.point, 'city' in b ? b.city : b.point, this.profile, ac.signal);
        if (r) { this.routed++; return { miles: r.miles, estimate: false }; }
        // No such place or no truck route: estimate this leg, keep routing the others.
      } catch (e) {
        if (!(e instanceof ProviderDown)) throw e;
        this.down = true; // down or slow: estimate the rest of this request without asking again
      } finally {
        clearTimeout(timer);
      }
    }
    const e = await this.estimate(a, b);
    if (e) this.estimated++;
    return e;
  }
}

// ---------------------------------------------------------------- scoring one driver for one load

export interface Candidate {
  driverId: string; driverName: string; truckId: string | null; truckUnit: string | null;
  current?: boolean;
  /** Lower is better (miles-equivalent). */
  cost: number;
  score: number;
  emptyMiles: number | null; emptyFrom: string | null; emptyFromKind: 'previous_load' | 'eld' | 'phone' | 'last_delivery' | 'unknown';
  estimate: boolean;
  loadedMiles: number | null;
  arriveAt: string | null; slackMin: number | null; resets: number;
  hoursKnown: boolean; hoursLeftAfterMin: number | null; cycleLeftAfterMin: number | null;
  loadedRpm: number | null; allInRpm: number | null;
  lateDeliveryMin: number | null;
  reasons: string[]; summary: string;
}
export interface Disqualified { driverId: string; driverName: string; truckId: string | null; truckUnit: string | null; reason: string; reasons: string[] }

const cityOf = (s: string) => s.split(',')[0].trim();

/** Where and when the driver is empty before `load`, and the clock then. Pure over the world, except legs. */
async function emptyBefore(w: World, d: MDriver, load: MLoad, legs: Legs) {
  const clock = w.clocks.get(d.id) ?? null;
  let s = hosFrom(clock);
  let t = w.now;
  const mine = w.loads.filter((l) => l.id !== load.id && onLoad(l, d.id) && tm(l.pickupAt) < tm(load.pickupAt)).sort((a, b) => tm(a.pickupAt) - tm(b.pickupAt));
  const done = (l: MLoad) => ['delivered', 'invoiced', 'paid'].includes(l.status) || tm(l.deliveryAt) < w.now - STALE_MS;
  const todo = mine.filter((l) => !done(l));
  let place: Place | null = null, from: string | null = null, kind: Candidate['emptyFromKind'] = 'unknown';
  let prevCity: string | null = null;
  for (const l of todo) {
    // Get to its pickup (empty miles from the last place, when known), load, drive, wait for delivery, unload.
    if (prevCity && prevCity !== l.pickupCity) {
      const dh = await legs.leg({ city: prevCity }, { city: l.pickupCity }, false);
      if (dh) { const r = drive(t, s, driveMinutes(dh.miles)); if (!r.ok) return { cycleOut: true as const }; t = r.t; s = r.s; }
    }
    ({ t, s } = waitUntil(t, s, tm(l.pickupAt)));
    let r = work(t, s, SERVICE_MIN); t = r.t; s = r.s;
    const m = l.miles ?? (await legs.leg({ city: l.pickupCity }, { city: l.deliveryCity }, false))?.miles ?? 0;
    const dr = drive(t, s, driveMinutes(m));
    if (!dr.ok) return { cycleOut: true as const };
    ({ t, s } = waitUntil(dr.t, dr.s, tm(l.deliveryAt)));
    r = work(t, s, SERVICE_MIN); t = r.t; s = r.s;
    if (!r.ok) return { cycleOut: true as const };
    prevCity = l.deliveryCity;
  }
  if (todo.length) {
    const last = todo[todo.length - 1];
    place = { city: last.deliveryCity }; from = last.deliveryCity; kind = 'previous_load';
  } else {
    // Idle: the freshest of the ELD position, the phone's last fix, and the last delivery.
    const lastDone = [...mine].filter(done).sort((a, b) => tm(a.deliveredAt ?? a.deliveryAt) - tm(b.deliveredAt ?? b.deliveryAt)).pop();
    const opts: { at: number; place: Place; from: string; kind: Candidate['emptyFromKind'] }[] = [];
    const eld = d.truckId ? w.truckSeen.get(d.truckId) : undefined;
    if (eld) opts.push({ at: tm(eld.at), place: { point: eld.point }, from: 'ELD position', kind: 'eld' });
    const ph = w.phoneSeen.get(d.id);
    if (ph) opts.push({ at: tm(ph.at), place: { point: ph.point }, from: 'phone location', kind: 'phone' });
    if (lastDone) opts.push({ at: tm(lastDone.deliveredAt ?? lastDone.deliveryAt), place: { city: lastDone.deliveryCity }, from: lastDone.deliveryCity, kind: 'last_delivery' });
    const best = opts.sort((a, b) => b.at - a.at)[0];
    if (best) { place = best.place; from = best.from; kind = best.kind; }
  }
  return { cycleOut: false as const, t, s, place, from, kind, hoursKnown: !!clock };
}

/** The driver's next load after this one (to check it can still be reached). */
const nextAfter = (w: World, d: MDriver, load: MLoad) =>
  w.loads.filter((l) => l.id !== load.id && onLoad(l, d.id) && l.status === 'booked' && tm(l.pickupAt) >= tm(load.deliveryAt)).sort((a, b) => tm(a.pickupAt) - tm(b.pickupAt))[0];

/** Equipment, hazmat and height. Returns disqualifying reasons and soft notes. */
export function fits(load: Pick<MLoad, 'needsEquipment' | 'needsHazmat' | 'maxHeightCm'>, truck: MTruck | null, profile: TruckProfile) {
  const no: string[] = [], soft: string[] = [];
  if (!truck) return { no, soft };
  // The truck's own values, else the company's truck profile (Settings → Your truck): equipment, hazmat, height.
  const equipment = truck.equipment || profile.equipment || null;
  if (load.needsEquipment) {
    if (!equipment) soft.push(`${truck.unit}: equipment not set`);
    else if (equipment !== load.needsEquipment && equipment !== 'power_only')
      no.push(`Needs ${EQUIP_LABEL[load.needsEquipment] ?? load.needsEquipment}; ${truck.unit} is ${EQUIP_LABEL[equipment] ?? equipment}`);
  }
  if (load.needsHazmat && !(truck.hazmat ?? profile.hazmat)) no.push(`Hazmat load; ${truck.unit} isn't set up for hazmat`);
  const h = truck.heightCm ?? profile.heightCm;
  if (load.maxHeightCm && h > load.maxHeightCm) no.push(`${truck.unit} is ${h} cm tall; this load allows ${load.maxHeightCm} cm`);
  return { no, soft };
}

const money = (n: number) => `$${n.toFixed(2)}`;

export async function scoreDriver(w: World, d: MDriver, load: MLoad, legs: Legs, opts: { route?: boolean } = {}): Promise<{ ok: Candidate } | { no: Disqualified }> {
  const truck = d.truckId ? w.trucks.get(d.truckId) ?? null : null;
  const who = { driverId: d.id, driverName: d.name, truckId: truck?.id ?? null, truckUnit: truck?.unit ?? null };
  const no = (...reasons: string[]) => ({ no: { ...who, reason: reasons[0], reasons } });
  if (!d.active) return no('Driver is inactive');
  if (!truck) return no('No truck assigned');
  if (!truck.active) return no(`${truck.unit} is inactive`);
  const fit = fits(load, truck, w.profile);
  if (fit.no.length) return no(...fit.no);
  const clash = w.loads.filter((l) => l.id !== load.id && onLoad(l, d.id) && !['delivered', 'invoiced', 'paid'].includes(l.status) && overlaps(l, load));
  if (clash.length) return no(`Has #${clash.map((c) => c.loadNumber).join(', #')} at that time`);
  const busyTruck = w.loads.filter((l) => l.id !== load.id && l.truckId === truck.id && !onLoad(l, d.id) && !['delivered', 'invoiced', 'paid'].includes(l.status) && overlaps(l, load));
  if (busyTruck.length) return no(`${truck.unit} is on #${busyTruck[0].loadNumber} then`);

  const e = await emptyBefore(w, d, load, legs);
  if (e.cycleOut) return no('Not enough cycle hours for the loads before this one');
  const reasons: string[] = [];
  const pickup: Place = { city: load.pickupCity };
  const dh = e.place ? await legs.leg(e.place, pickup, opts.route !== false) : null;
  const loaded = load.miles ? { miles: load.miles, estimate: false } : await legs.leg(pickup, { city: load.deliveryCity }, opts.route !== false);
  const estimate = !!dh?.estimate || !!loaded?.estimate;

  // Get there: empty miles from the empty point, at 50 mph, with the hours rules.
  let t = e.t, s = e.s, resets = 0;
  const pastPickup = tm(load.pickupAt) < w.now;
  let slackMin: number | null = null, arriveAt: number | null = null;
  if (dh) {
    const r = drive(t, s, driveMinutes(dh.miles));
    if (!r.ok) return no(`Not enough cycle hours to reach the pickup (${dur(s.cycle)} left)`);
    arriveAt = r.t;
    slackMin = Math.round((tm(load.pickupAt) - r.t) / MIN);
    if (!pastPickup && slackMin < 0) return no(`Can't make the pickup: ${dur(-slackMin)} late${r.resets ? ' (with a 10-hour break)' : ''}`);
    // Time to spare but less than a 10-hour wait: the driver may take the 10-hour break first and still make it.
    const first = slackMin > 0 && slackMin < RESET_MIN ? drive(t + RESET_MIN * MIN, freshDay(s.cycle), driveMinutes(dh.miles)) : null;
    const goNow = waitUntil(r.t, r.s, tm(load.pickupAt));
    if (first?.ok && first.t <= tm(load.pickupAt) && Math.min(first.s.drive, first.s.shift) > Math.min(goNow.s.drive, goNow.s.shift)) { t = first.t; s = first.s; }
    else { t = r.t; s = r.s; resets += r.resets; }
  } else {
    // Unknown empty point: start the clock at pickup.
    t = Math.max(t, tm(load.pickupAt));
  }
  const breaksToPickup = resets;
  // The load: wait for the appointment, load, drive, unload.
  ({ t, s } = waitUntil(t, s, tm(load.pickupAt)));
  let wk = work(t, s, SERVICE_MIN); t = wk.t; s = wk.s;
  const lm = loaded?.miles ?? null;
  if (lm !== null) {
    const r = drive(t, s, driveMinutes(lm));
    if (!r.ok) return no(`Not enough cycle hours for this load (${dur(s.cycle)} left, needs ${dur(driveMinutes(lm))})`);
    t = r.t; s = r.s; resets += r.resets;
  }
  const lateDeliveryMin = lm !== null && t > tm(load.deliveryAt) ? Math.round((t - tm(load.deliveryAt)) / MIN) : null;
  ({ t, s } = waitUntil(t, s, tm(load.deliveryAt)));
  wk = work(t, s, SERVICE_MIN); t = wk.t; s = wk.s;
  if (!wk.ok) return no('Not enough cycle hours for this load');
  const leftAfter = Math.max(0, Math.min(s.drive, s.shift));

  // The next load must still work.
  const next = nextAfter(w, d, load);
  if (next) {
    const leg = await legs.leg({ city: load.deliveryCity }, { city: next.pickupCity }, false);
    if (leg) {
      const r = drive(t, s, driveMinutes(leg.miles));
      if (!r.ok || r.t > tm(next.pickupAt)) return no(`Would miss the pickup of #${next.loadNumber}`);
    }
  }

  // Reasons, in the order a dispatcher reads them.
  if (dh) reasons.push(`${dh.miles} empty mi${dh.estimate ? ' (estimate)' : ''}`);
  else reasons.push('Location unknown');
  if (pastPickup) reasons.push('pickup time has passed');
  else if (slackMin !== null) reasons.push(`makes pickup with ${dur(slackMin)} to spare${breaksToPickup ? ' after a 10-hour break' : ''}`);
  if (e.hoursKnown) reasons.push(`${dur(leftAfter)} left after`);
  else reasons.push('hours not known');
  if (lateDeliveryMin) reasons.push(`may deliver ${dur(lateDeliveryMin)} late`);
  const loadedRpm = lm ? load.rate / lm : null;
  const allInRpm = lm ? load.rate / (lm + (dh?.miles ?? 0)) : null;
  if (loadedRpm !== null && allInRpm !== null) reasons.push(`${money(loadedRpm)}/mi loaded, ${money(allInRpm)}/mi all-in`);
  if (e.kind === 'eld' || e.kind === 'phone') reasons.push(`from ${e.kind === 'eld' ? 'ELD' : 'phone'} position`);
  else if (e.kind === 'previous_load' || e.kind === 'last_delivery') reasons.push(`from ${cityOf(e.from!)}`);
  reasons.push(...fit.soft);

  // Cost in miles-equivalent: empty miles, plus penalties for tight / unknown / late, plus a little for idle waiting.
  const waitH = arriveAt !== null && slackMin !== null && slackMin > 0 ? slackMin / 60 : 0;
  const cost = Math.round((dh ? dh.miles : UNKNOWN_COST) + (slackMin !== null && slackMin < 60 && !pastPickup ? 50 : 0) + (lateDeliveryMin ? 200 : 0) + (e.hoursKnown ? 0 : 20) + Math.min(60, waitH) + (fit.soft.length ? 25 : 0));
  return {
    ok: {
      ...who, current: load.driverId === d.id || undefined, cost, score: Math.max(0, Math.round(100 - cost / 5)),
      emptyMiles: dh?.miles ?? null, emptyFrom: e.from, emptyFromKind: e.kind, estimate, loadedMiles: lm,
      arriveAt: arriveAt !== null ? new Date(arriveAt).toISOString() : null, slackMin, resets,
      hoursKnown: e.hoursKnown, hoursLeftAfterMin: e.hoursKnown ? Math.round(leftAfter) : null, cycleLeftAfterMin: e.hoursKnown ? Math.round(s.cycle) : null,
      loadedRpm: loadedRpm !== null ? Math.round(loadedRpm * 100) / 100 : null, allInRpm: allInRpm !== null ? Math.round(allInRpm * 100) / 100 : null,
      lateDeliveryMin, reasons, summary: reasons.slice(0, 3).join(' · '),
    },
  };
}

/** Every driver for one load: ranked (best first) and disqualified. */
export async function rankLoad(w: World, load: MLoad, legs: Legs) {
  // Straight line from each driver's likely spot decides who gets a routed leg (the nearest few).
  const near = new Map<string, number>();
  await Promise.all(w.drivers.map(async (d) => {
    const truck = d.truckId ? w.truckSeen.get(d.truckId) : undefined;
    const ph = w.phoneSeen.get(d.id);
    const last = w.loads.filter((l) => onLoad(l, d.id) && tm(l.deliveryAt) <= tm(load.pickupAt)).sort((a, b) => tm(b.deliveryAt) - tm(a.deliveryAt))[0];
    const p: Place | null = last ? { city: last.deliveryCity } : truck ? { point: truck.point } : ph ? { point: ph.point } : null;
    const s = p ? await legs.straight(p, { city: load.pickupCity }) : null;
    near.set(d.id, s ?? 1e6);
  }));
  const order = [...w.drivers].sort((a, b) => near.get(a.id)! - near.get(b.id)!);
  const routed = new Set(order.filter((d) => d.active).slice(0, ROUTED_PER_LOAD).map((d) => d.id));
  const ranked: Candidate[] = [], disqualified: Disqualified[] = [];
  for (const d of order) {
    const r = await scoreDriver(w, d, load, legs, { route: routed.has(d.id) });
    if ('ok' in r) ranked.push(r.ok);
    else disqualified.push(r.no);
  }
  ranked.sort((a, b) => a.cost - b.cost || a.driverName.localeCompare(b.driverName));
  return { ranked, disqualified };
}

// ---------------------------------------------------------------- fleet-wide: assignment

/** Hungarian method (min cost) on a rectangular matrix. Returns, per row, the column or -1. */
export function hungarian(cost: number[][]): number[] {
  const n = cost.length, m = n ? cost[0].length : 0;
  if (!n || !m) return Array(n).fill(-1);
  const N = Math.max(n, m), BIG = 1e9;
  const a = Array.from({ length: N + 1 }, (_, i) => Array.from({ length: N + 1 }, (_, j) => (i && j && i <= n && j <= m ? cost[i - 1][j - 1] : i && j ? 0 : 0)));
  const u = Array(N + 1).fill(0), v = Array(N + 1).fill(0), p = Array(N + 1).fill(0), way = Array(N + 1).fill(0);
  for (let i = 1; i <= N; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = Array(N + 1).fill(BIG * 10), used = Array(N + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = BIG * 10, j1 = 0;
      for (let j = 1; j <= N; j++) {
        if (used[j]) continue;
        const cur = a[i0][j] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= N; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const out = Array(n).fill(-1);
  for (let j = 1; j <= N; j++) if (p[j] && p[j] <= n && j <= m) out[p[j] - 1] = j - 1;
  return out;
}

export const INFEASIBLE = 1e6;
export interface Suggestion { loadId: string; loadNumber: string; pickupCity: string; deliveryCity: string; pickupAt: string; candidate: Candidate; alternatives: number }

/**
 * Suggestions for every unassigned load: a cost matrix (driver × load, infeasible = disqualified), solved with the
 * Hungarian method when it is 30 × 30 or smaller (one new load per driver), else greedy by pickup time. Loads left
 * over are then placed greedily, one by one in pickup order, each time re-scored with the planned loads on the
 * drivers' schedules, so a driver can get two loads in a row but never two that clash.
 */
export async function suggestAll(w: World, loads: MLoad[], legs: Legs) {
  const order = [...loads].sort((a, b) => tm(a.pickupAt) - tm(b.pickupAt));
  const plan = new Map<string, Candidate>();
  const firstRank = new Map<string, Awaited<ReturnType<typeof rankLoad>>>();
  for (const l of order) firstRank.set(l.id, await rankLoad(w, l, legs));
  const active = w.drivers.filter((d) => d.active);
  let method: 'hungarian' | 'greedy' = 'greedy';
  if (order.length && active.length && order.length <= 30 && active.length <= 30) {
    method = 'hungarian';
    const cost = order.map((l) => active.map((d) => firstRank.get(l.id)!.ranked.find((c) => c.driverId === d.id)?.cost ?? INFEASIBLE));
    const pick = hungarian(cost);
    pick.forEach((j, i) => {
      if (j < 0 || cost[i][j] >= INFEASIBLE) return;
      plan.set(order[i].id, firstRank.get(order[i].id)!.ranked.find((c) => c.driverId === active[j].id)!);
    });
    for (const [loadId, c] of plan) place(w, loads.find((l) => l.id === loadId)!, c);
  }
  // Greedy (all loads, or those the solve left over), re-scored against the plan so far.
  for (const l of order) {
    if (plan.has(l.id)) continue;
    const r = plan.size ? await rankLoad(w, l, legs) : firstRank.get(l.id)!;
    const best = r.ranked[0];
    if (best) { plan.set(l.id, best); place(w, l, best); }
  }
  const suggestions: Suggestion[] = [], unmatched: { loadId: string; loadNumber: string; reason: string }[] = [];
  for (const l of order) {
    const c = plan.get(l.id);
    const rank = firstRank.get(l.id)!;
    if (c) suggestions.push({ loadId: l.id, loadNumber: l.loadNumber, pickupCity: l.pickupCity, deliveryCity: l.deliveryCity, pickupAt: l.pickupAt, candidate: c, alternatives: rank.ranked.length - 1 });
    else unmatched.push({ loadId: l.id, loadNumber: l.loadNumber, reason: rank.ranked.length ? 'Every driver who could take it is planned on another load' : rank.disqualified[0] ? `No driver fits (${rank.disqualified.length}: e.g. ${rank.disqualified[0].driverName}: ${rank.disqualified[0].reason})` : 'No drivers yet' });
  }
  return { method, suggestions, unmatched };
}
/** Put a planned load on the driver's schedule in the world (for re-scoring). */
function place(w: World, load: MLoad, c: Candidate) {
  const l = w.loads.find((x) => x.id === load.id);
  if (l) Object.assign(l, { driverId: c.driverId, truckId: c.truckId });
  else w.loads.push({ ...load, driverId: c.driverId, truckId: c.truckId });
}

// ---------------------------------------------------------------- API

const top = (r: Awaited<ReturnType<typeof rankLoad>>, n = 5) => ({ ranked: r.ranked.slice(0, n), more: Math.max(0, r.ranked.length - n), disqualified: r.disqualified });
const meta = (w: World, legs: Legs) => ({
  routing: legs.estimated && !legs.routed ? 'estimate' : legs.estimated ? 'mixed' : routingOn() ? 'routed' : 'estimate',
  eld: { connected: w.eldConnected, error: w.hoursError },
  rule: 'Drive at 50 mph; 11 h drive and 14 h shift, then a 10-hour break; 30-minute break after 8 h driving; 1 h to load and to unload; the 70-hour cycle must last (no 34-hour restart).',
});

/** A load's needs (equipment, hazmat, max height), checked. Throws a MatchError(422) with a plain message. */
export function cleanNeeds(b: any) {
  const out: Record<string, unknown> = {};
  if (!b || typeof b !== 'object') return out;
  if ('needsEquipment' in b) {
    const v = b.needsEquipment || null;
    if (v !== null && !(EQUIPMENT as readonly string[]).includes(v)) throw new MatchError(422, `Equipment must be one of: ${EQUIPMENT.join(', ')}.`);
    out.needsEquipment = v;
  }
  if ('needsHazmat' in b) out.needsHazmat = !!b.needsHazmat;
  if ('maxHeightCm' in b) {
    const v = b.maxHeightCm === null || b.maxHeightCm === '' || b.maxHeightCm === undefined ? null : Number(b.maxHeightCm);
    if (v !== null && (!Number.isInteger(v) || v < 200 || v > 500)) throw new MatchError(422, 'Max height must be a whole number of cm between 200 and 500.');
    out.maxHeightCm = v;
  }
  return out;
}
/** For the load POST / PATCH: the needs in a body, checked, or the error message. */
export function loadNeeds(b: any): { needs: Record<string, unknown>; error: string | null } {
  try {
    return { needs: cleanNeeds(b), error: null };
  } catch (e) {
    if (e instanceof MatchError) return { needs: {}, error: e.message };
    throw e;
  }
}

async function loadById(companyId: string, w: World, id: string): Promise<MLoad> {
  const inWorld = w.loads.find((l) => l.id === id);
  if (inWorld) return inWorld;
  throw new MatchError(404, 'Load not found');
}

/** For routes.ts: assign one load the way the board does (the load PATCH), returning its status and body. */
export type PatchLoad = (loadId: string, body: Record<string, unknown>, auth: string) => Promise<{ status: number; body: any }>;

export function registerMatch(app: Hono<Env>, deps: { patchLoad: PatchLoad }) {
  const gate = async (c: Context<Env>) => {
    const s = c.get('session');
    await requireFeature(s.companyId, FEATURE);
    return s.companyId as string;
  };
  const wrap = (fn: (c: Context<Env>) => Promise<Response>) => async (c: Context<Env>) => {
    try {
      return await fn(c);
    } catch (e) {
      if (e instanceof MatchError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  };

  /** Ranked drivers for a saved load (top 5, plus everyone who can't take it and why). */
  app.get('/loads/:id/truck-match', officeOnly, wrap(async (c) => {
    const companyId = await gate(c);
    const [l] = await sql`select "pickupAt", "deliveryAt", status from loads where id = ${c.req.param('id')} and "companyId" = ${companyId}`;
    if (!l) throw new MatchError(404, 'Load not found');
    if (LOCKED_STATUSES.has(l.status)) throw new MatchError(409, `This load is ${l.status}. Its driver can't change.`);
    const w = await loadWorld(companyId, { from: tm(iso(l.pickupAt)!), to: tm(iso(l.deliveryAt)!) });
    const load = await loadById(companyId, w, c.req.param('id')!);
    const legs = new Legs(companyId, w.profile);
    const r = await rankLoad(w, load, legs);
    return c.json({ loadId: load.id, ...top(r), ...meta(w, legs) });
  }));

  /** Book a load, before saving: the same ranking for the form's values. */
  app.post('/truck-match/quote', officeOnly, wrap(async (c) => {
    const companyId = await gate(c);
    const b = await c.req.json<any>();
    const pickupAt = Date.parse(b.pickupAt), deliveryAt = Date.parse(b.deliveryAt);
    if (!String(b.pickupCity ?? '').trim() || !String(b.deliveryCity ?? '').trim()) throw new MatchError(422, 'Add pickup and delivery cities.');
    if (!Number.isFinite(pickupAt) || !Number.isFinite(deliveryAt) || deliveryAt < pickupAt) throw new MatchError(422, 'Add pickup and delivery times.');
    const w = await loadWorld(companyId, { from: pickupAt, to: deliveryAt });
    const load: MLoad = {
      id: '__new__', loadNumber: String(b.loadNumber ?? 'new'), status: 'booked', pickupCity: String(b.pickupCity), deliveryCity: String(b.deliveryCity),
      pickupAt: new Date(pickupAt).toISOString(), deliveryAt: new Date(deliveryAt).toISOString(), rate: Number(b.rate) || 0, miles: Number(b.miles) > 0 ? Math.round(Number(b.miles)) : null,
      needsEquipment: null, needsHazmat: false, maxHeightCm: null, ...cleanNeeds(b),
    };
    const legs = new Legs(companyId, w.profile);
    const r = await rankLoad(w, load, legs);
    return c.json({ ...top(r), ...meta(w, legs) });
  }));

  /** The board's hint: the best driver for each unassigned load in the range, each ranked on its own. */
  app.get('/truck-match/board', officeOnly, wrap(async (c) => {
    const companyId = await gate(c);
    const { w, loads, from, days } = await boardLoads(companyId, c.req.query('from'), c.req.query('days'));
    const legs = new Legs(companyId, w.profile);
    const best: Record<string, { driverId: string; driverName: string; truckUnit: string | null; emptyMiles: number | null; estimate: boolean; summary: string } | null> = {};
    for (const l of loads) {
      const r = await rankLoad(w, l, legs);
      const b = r.ranked[0];
      best[l.id] = b ? { driverId: b.driverId, driverName: b.driverName, truckUnit: b.truckUnit, emptyMiles: b.emptyMiles, estimate: b.estimate, summary: b.summary } : null;
    }
    return c.json({ from, days, best, ...meta(w, legs) });
  }));

  /** Suggest assignments for every unassigned load in the range (preview only; nothing is saved). */
  app.post('/truck-match/suggest', officeOnly, wrap(async (c) => {
    const companyId = await gate(c);
    const b = await c.req.json<any>().catch(() => ({}));
    const { w, loads, from, days } = await boardLoads(companyId, b.from, b.days);
    const legs = new Legs(companyId, w.profile);
    const r = await suggestAll(w, loads, legs);
    return c.json({ from, days, ...r, ...meta(w, legs) });
  }));

  /**
   * Apply picked suggestions, one by one, through the load PATCH the board uses (confirmOverlap false: an overlap
   * that appeared since the preview is refused, not forced). Each result carries what was there before, for undo.
   */
  app.post('/truck-match/apply', officeOnly, wrap(async (c) => {
    const companyId = await gate(c);
    const b = await c.req.json<any>();
    const items = Array.isArray(b.items) ? b.items.slice(0, 100) : [];
    if (!items.length) throw new MatchError(422, 'Pick at least one suggestion.');
    const auth = c.req.header('authorization') ?? '';
    const results = [];
    for (const it of items) {
      const loadId = String(it.loadId ?? ''), driverId = String(it.driverId ?? '');
      const [before] = await sql`select id, "loadNumber", "driverId", "coDriverId", "truckId", "driverPay", "coDriverPay" from loads where id = ${loadId} and "companyId" = ${companyId}`;
      if (!before || !driverId) { results.push({ loadId, ok: false, status: 404, error: 'Load not found' }); continue; }
      const r = await deps.patchLoad(loadId, { driverId, confirmOverlap: false }, auth);
      results.push({
        loadId, loadNumber: before.loadNumber, driverId, ok: r.status === 200, status: r.status, error: r.status === 200 ? null : r.body?.error ?? 'Could not assign',
        before: { driverId: before.driverId ?? null, coDriverId: before.coDriverId ?? null, truckId: before.truckId ?? null, driverPay: before.driverPay === null ? null : Number(before.driverPay), coDriverPay: before.coDriverPay === null ? null : Number(before.coDriverPay) },
        after: r.status === 200 ? { driverId: r.body.driverId ?? null, truckId: r.body.truckId ?? null, driverPay: r.body.driverPay ?? null } : null,
      });
    }
    return c.json({ applied: results.filter((r) => r.ok).length, results });
  }));

  /** What a load needs (equipment, hazmat, max height). Blank = not known. */
  app.put('/truck-match/loads/:id/needs', officeOnly, wrap(async (c) => {
    const companyId = c.get('session').companyId;
    const patch = cleanNeeds(await c.req.json<any>());
    if (!Object.keys(patch).length) throw new MatchError(422, 'Nothing to change.');
    const r = await sql`update loads set ${setFields(patch)} where id = ${c.req.param('id')} and "companyId" = ${companyId} returning id, "needsEquipment", "needsHazmat", "maxHeightCm"`;
    if (!r.length) throw new MatchError(404, 'Load not found');
    return c.json(r[0]);
  }));
  /** What a truck pulls (van, reefer…). Height and hazmat are on the truck's routing profile already. */
  app.put('/truck-match/trucks/:id/equipment', officeOnly, wrap(async (c) => {
    const companyId = c.get('session').companyId;
    const b = await c.req.json<any>();
    const v = b.equipment || null;
    if (v !== null && !(EQUIPMENT as readonly string[]).includes(v)) throw new MatchError(422, `Equipment must be one of: ${EQUIPMENT.join(', ')}.`);
    const r = await sql`update trucks set equipment = ${v} where id = ${c.req.param('id')} and "companyId" = ${companyId} returning id, unit, equipment`;
    if (!r.length) throw new MatchError(404, 'Truck not found');
    return c.json(r[0]);
  }));
}

/** Unassigned, booked loads in the board's range (same days and time zone as the board). */
async function boardLoads(companyId: string, fromQ: unknown, daysQ: unknown) {
  if (fromQ !== undefined && fromQ !== null && !isDay(fromQ)) throw new MatchError(422, 'from must be a day (YYYY-MM-DD).');
  const b = await board(companyId, { from: (fromQ as string) ?? undefined, days: Number(daysQ ?? 7) });
  const ids = new Set(b.loads.filter((l) => !l.driverId && l.status === 'booked').map((l) => l.id));
  const span = { from: Date.parse(`${b.from}T00:00:00Z`) - 24 * H, to: Date.parse(`${addDay(b.to, 1)}T00:00:00Z`) + 24 * H };
  const w = await loadWorld(companyId, span);
  return { w, loads: w.loads.filter((l) => ids.has(l.id)), from: b.from, days: b.days };
}
