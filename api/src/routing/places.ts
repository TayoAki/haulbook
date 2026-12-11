// Where things are, for routing: a load's stops (facility pins, else the city through the geocoder cache), a truck's
// start (ELD position, else the driver's phone, else the yard), and the driver's hours left.
import { sql } from '../db';
import { facilitiesByIds } from '../facilities';
import { geocodeAddress, placeFor, ProviderDown } from '../mileage';
import { hoursLeft } from '../telematics';
import type { LatLng } from './matrix';

export type StopKey = string; // pickup | s0..s9 | delivery (as in facilities.stopPlaces)
export interface LoadStop {
  key: StopKey;
  type: 'pickup' | 'delivery';
  label: string;
  city: string;
  at: string | null;
  ref?: string;
  facilityId: string | null;
  address: string | null;
  name: string | null;
  point: LatLng | null;
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

/** The load's stops in driving order, each with a point when one can be found. */
export async function loadStops(companyId: string, load: any): Promise<LoadStop[]> {
  const stops: any[] = load.stops ?? [];
  const facs = await facilitiesByIds(companyId, [load.pickupFacilityId, load.deliveryFacilityId, ...stops.map((s) => s.facilityId)]);
  const byId = new Map(facs.map((f) => [f.id, f]));
  const make = async (key: string, type: 'pickup' | 'delivery', label: string, city: string, at: unknown, fid: string | null | undefined, ref?: string): Promise<LoadStop> => {
    const f = fid ? byId.get(fid) : undefined;
    let point: LatLng | null = f?.lat != null && f?.lng != null ? { lat: Number(f.lat), lng: Number(f.lng) } : null;
    if (!point && city) point = await placeFor(companyId, city);
    return { key, type, label, city, at: iso(at), ref, facilityId: f?.id ?? null, address: f?.address ?? null, name: f?.name || null, point };
  };
  const out: LoadStop[] = [await make('pickup', 'pickup', 'Pickup', load.pickupCity, load.pickupAt, load.pickupFacilityId, load.pickupNumber || undefined)];
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    out.push(await make(`s${i}`, s.type === 'delivery' ? 'delivery' : 'pickup', s.type === 'delivery' ? 'Extra drop' : 'Extra pickup', s.city, s.at, s.facilityId, s.ref));
  }
  out.push(await make('delivery', 'delivery', 'Delivery', load.deliveryCity, load.deliveryAt, load.deliveryFacilityId));
  return out;
}

/** Stops the truck has already reached: GPS / ELD arrivals, detention notices, and the pickup once the load is picked up. */
export async function visitedKeys(load: any, stops: LoadStop[]): Promise<Set<StopKey>> {
  const out = new Set<StopKey>();
  if (load.status !== 'booked') out.add('pickup');
  const evs = await sql`select distinct "stopIndex" from stop_events where "loadId" = ${load.id}`;
  for (const e of evs) { const s = stops[Number(e.stopIndex)]; if (s) out.add(s.key); }
  const loc = await sql`select distinct "stopKey" from location_events where "loadId" = ${load.id} and "stopKey" <> '' and kind in ('enter', 'tap_arrive', 'edit_arrive')`;
  for (const e of loc) out.add(e.stopKey);
  const dn = await sql`select "stopKey" from detention_notices where "loadId" = ${load.id}`;
  for (const e of dn) out.add(e.stopKey);
  return out;
}

const FRESH_MS = 12 * 3600e3;

/** Where the truck (or its driver's phone) was last seen, if in the last 12 hours. */
export async function lastSeen(companyId: string, truckId: string | null | undefined, driverId: string | null | undefined): Promise<(LatLng & { source: 'eld' | 'phone'; at: string }) | null> {
  const since = new Date(Date.now() - FRESH_MS);
  if (truckId) {
    const [p] = await sql`select lat, lng, at from truck_positions where "truckId" = ${truckId} and "companyId" = ${companyId} and at > ${since} order by at desc limit 1`;
    if (p) return { lat: Number(p.lat), lng: Number(p.lng), source: 'eld', at: new Date(p.at).toISOString() };
  }
  if (driverId) {
    const [p] = await sql`select lat, lng, at from location_events where "userId" = ${driverId} and "companyId" = ${companyId} and lat is not null and at > ${since} order by at desc limit 1`;
    if (p) return { lat: Number(p.lat), lng: Number(p.lng), source: 'phone', at: new Date(p.at).toISOString() };
  }
  return null;
}

/** Drive minutes left per driver from the ELD (nothing for drivers without an ELD match). */
export async function driveMinutes(companyId: string, driverIds: string[]): Promise<Map<string, number>> {
  const ids = driverIds.filter(Boolean);
  if (!ids.length) return new Map();
  const h = await hoursLeft(companyId, ids).catch(() => ({ hours: [] as { driverId: string; driveMin: number | null }[] }));
  return new Map(h.hours.filter((x) => x.driveMin != null).map((x) => [x.driverId, x.driveMin as number]));
}

/** The yard's point: stored on the settings, or geocoded once from its address. */
export async function yardPoint(companyId: string, rs: { yardAddress: string; yardLat: number | null; yardLng: number | null }): Promise<LatLng | null> {
  if (rs.yardLat != null && rs.yardLng != null) return { lat: rs.yardLat, lng: rs.yardLng };
  if (!rs.yardAddress) return null;
  try {
    const g = await geocodeAddress(companyId, rs.yardAddress);
    return g ? { lat: g.lat, lng: g.lng } : null;
  } catch (e) {
    if (e instanceof ProviderDown) return null;
    throw e;
  }
}
