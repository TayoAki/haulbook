// Stop visits (plan 07): when the truck arrived at and left each stop of a load, worked out from the phone's
// location events. Pure: events and facilities in, visits out. No database, no clock (now is passed in).
//
// Rules (thresholds are company settings, these are the defaults):
//  - the first geofence enter or "I'm here" tap opens a visit; a geofence exit or "Leaving" tap closes it;
//  - an exit followed by a re-entry within 15 minutes is one visit (yard shuffle, scale);
//  - a point farther from the facility than its radius + the fix's accuracy is "not verified";
//  - a phone clock more than 5 minutes off the server's at upload is flagged;
//  - no exit by delivery (or 24 hours after arrival) is "no_exit": the departure stays unknown, never guessed;
//  - the driver's corrections (with a reason) win over the recorded times and are flagged "edited".

export type EventKind = 'fix' | 'enter' | 'exit' | 'tap_arrive' | 'tap_depart' | 'edit_arrive' | 'edit_depart';
export type Source = 'geofence' | 'tap' | 'update' | 'driver_edit';
export type VisitFlag = 'clock_skew' | 'no_exit' | 'far_from_facility' | 'edited' | 'no_pin';

export interface LocEvent {
  kind: EventKind;
  at: string;
  lat?: number | null;
  lng?: number | null;
  accuracyM?: number | null;
  stopKey?: string | null;
  source: Source;
  skewMs?: number;
  userId?: string;
  reason?: string | null;
}

export interface StopPlace {
  stopKey: string;
  /** "Pickup", "Delivery", "Stop 2" */
  label: string;
  city: string;
  facilityId?: string | null;
  name?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  radiusM?: number;
}

export interface Visit {
  id: string;
  stopKey: string;
  facilityId?: string;
  arrivedAt?: string;
  departedAt?: string;
  arrivedBy?: 'geofence' | 'tap' | 'driver_edit';
  departedBy?: 'geofence' | 'tap' | 'driver_edit';
  /** Metres from the facility's pin at arrival (or departure, if there was no arrival point). */
  distanceM?: number;
  accuracyM?: number;
  verified: boolean;
  flags: VisitFlag[];
  onSiteMinutes?: number;
  /** The driver's reason, when a time was corrected. */
  editReason?: string;
}

export interface VisitRules {
  mergeMinutes: number;
  skewMinutes: number;
  noExitHours: number;
  /** The load's delivered time, if delivered. */
  deliveredAt?: string | null;
  /** Grace after delivery for leaving the final stop. */
  afterDeliveryMinutes: number;
  now: Date;
}

export const DEFAULT_RULES = { mergeMinutes: 15, skewMinutes: 5, noExitHours: 24, afterDeliveryMinutes: 120, radiusM: 300, retentionDays: 30 };

const ARRIVE = new Set<EventKind>(['enter', 'tap_arrive']);
const DEPART = new Set<EventKind>(['exit', 'tap_depart']);
const by = (s: Source): Visit['arrivedBy'] => (s === 'geofence' ? 'geofence' : s === 'driver_edit' ? 'driver_edit' : 'tap');
const ms = (iso: string) => Date.parse(iso);

export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371000, rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}

interface Draft { arrive?: LocEvent; depart?: LocEvent; events: LocEvent[] }

/** Visits for each stop, in stop order then time. */
export function visitsFor(loadId: string, stops: StopPlace[], events: LocEvent[], rules: VisitRules): Visit[] {
  const out: Visit[] = [];
  const merge = rules.mergeMinutes * 60e3;
  for (const stop of stops) {
    const mine = events.filter((e) => e.stopKey === stop.stopKey && e.kind !== 'fix').sort((a, b) => ms(a.at) - ms(b.at) || order(a) - order(b));
    const drafts: Draft[] = [];
    let open: Draft | null = null;
    for (const e of mine) {
      if (e.kind === 'edit_arrive' || e.kind === 'edit_depart') continue;
      if (ARRIVE.has(e.kind)) {
        if (open) { open.events.push(e); continue; } // already on site (a tap after the geofence, or a second phone)
        const last = drafts[drafts.length - 1];
        if (last?.depart && ms(e.at) - ms(last.depart.at) <= merge) {
          // Left and came back within the merge window: still the same visit.
          last.depart = undefined;
          last.events.push(e);
          open = last;
          continue;
        }
        open = { arrive: e, events: [e] };
        drafts.push(open);
      } else if (DEPART.has(e.kind)) {
        if (open) { open.depart = e; open.events.push(e); open = null; continue; }
        const last = drafts[drafts.length - 1];
        // A second "Leaving" (other phone, retry) moves nothing; a departure with no arrival is a visit with only an end.
        if (last?.depart && ms(e.at) - ms(last.depart.at) <= merge) { last.events.push(e); continue; }
        drafts.push({ depart: e, events: [e] });
      }
    }
    // Corrections: the latest edit of each kind applies to the stop's last visit (or starts one).
    const edits = mine.filter((e) => e.kind === 'edit_arrive' || e.kind === 'edit_depart');
    const lastEdit = (k: EventKind) => edits.filter((e) => e.kind === k).pop();
    const ea = lastEdit('edit_arrive'), ed = lastEdit('edit_depart');
    if ((ea || ed) && !drafts.length) drafts.push({ events: [] });
    drafts.forEach((d, i) => {
      const isLast = i === drafts.length - 1;
      const flags = new Set<VisitFlag>();
      let arrivedAt = d.arrive?.at, departedAt = d.depart?.at;
      let arrivedBy = d.arrive ? by(d.arrive.source) : undefined, departedBy = d.depart ? by(d.depart.source) : undefined;
      let editReason: string | undefined;
      if (isLast && ea) { arrivedAt = ea.at; arrivedBy = 'driver_edit'; flags.add('edited'); editReason = ea.reason ?? undefined; }
      if (isLast && ed) { departedAt = ed.at; departedBy = 'driver_edit'; flags.add('edited'); editReason = ed.reason ?? editReason; }
      // Where was the phone? The arrival point, else the departure point.
      const pinned = stop.lat != null && stop.lng != null;
      const point = [d.arrive, d.depart].find((e) => e && e.lat != null && e.lng != null);
      let dist: number | undefined, acc: number | undefined;
      let verified = false;
      if (!pinned) flags.add('no_pin');
      else if (point) {
        dist = distanceM({ lat: point.lat!, lng: point.lng! }, { lat: stop.lat!, lng: stop.lng! });
        acc = point.accuracyM ?? undefined;
        const far = (e?: LocEvent) => !!e && e.lat != null && e.lng != null && distanceM({ lat: e.lat, lng: e.lng! }, { lat: stop.lat!, lng: stop.lng! }) > (stop.radiusM ?? DEFAULT_RULES.radiusM) + (e.accuracyM ?? 0);
        if (far(d.arrive) || far(d.depart)) flags.add('far_from_facility');
        verified = !flags.has('far_from_facility');
      } else {
        // An OS geofence event without a point: the region is the facility.
        verified = !!d.arrive && d.arrive.source === 'geofence';
      }
      if (d.events.some((e) => Math.abs(e.skewMs ?? 0) > rules.skewMinutes * 60e3)) { flags.add('clock_skew'); verified = false; }
      if (arrivedAt && !departedAt) {
        const now = rules.now.getTime();
        const del = rules.deliveredAt ? ms(rules.deliveredAt) : null;
        const stale = now - ms(arrivedAt) > rules.noExitHours * 3600e3;
        const deliveredPast = del !== null && (stop.stopKey === 'delivery' ? now > del + rules.afterDeliveryMinutes * 60e3 : del > ms(arrivedAt));
        if (stale || deliveredPast || !isLast) flags.add('no_exit');
      }
      if (flags.has('edited')) verified = verified && !!d.arrive;
      out.push({
        id: `${loadId}:${stop.stopKey}:${i}`,
        stopKey: stop.stopKey,
        facilityId: stop.facilityId ?? undefined,
        arrivedAt, departedAt, arrivedBy, departedBy,
        distanceM: dist, accuracyM: acc,
        verified,
        flags: [...flags],
        onSiteMinutes: arrivedAt && departedAt && ms(departedAt) > ms(arrivedAt) ? Math.round((ms(departedAt) - ms(arrivedAt)) / 6e4) : undefined,
        editReason,
      });
    });
  }
  return out;
}

/** Same instant: arrivals before departures. */
const order = (e: LocEvent) => (ARRIVE.has(e.kind) ? 0 : 1);

/** Is the free time over? Detention starts after freeHours on site. */
export const overFreeTime = (v: Visit, freeHours: number) => (v.onSiteMinutes ?? 0) > freeHours * 60;
