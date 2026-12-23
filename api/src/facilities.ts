// Facilities (plan 07): the pickup and delivery places a fleet goes to, with an address and a pin.
// A load's pickup, stops and delivery point at facilities; the same address is the same facility on later loads,
// so the office fixes a pin once. Pins come from the geocoder (HERE, the same adapter as truck miles), the office,
// or a driver's first good "I'm here" fix. A failed geocode never blocks booking: the facility has no pin yet.
import { id, row, rows, sql, setFields } from './db';
import { ProviderDown, geocodeAddress } from './mileage';
import { DEFAULT_RULES, type StopPlace } from './visits';

export interface Facility {
  id: string;
  companyId: string;
  name: string;
  address: string;
  lat?: number;
  lng?: number;
  radiusM: number;
  source?: 'geocode' | 'office_pin' | 'driver_fix';
  geocodeError?: string;
}

export class FacilityError extends Error {
  constructor(public status: 404 | 422, message: string) {
    super(message);
  }
}

const WORDS: Record<string, string> = {
  street: 'st', avenue: 'ave', av: 'ave', road: 'rd', boulevard: 'blvd', drive: 'dr', highway: 'hwy', parkway: 'pkwy', lane: 'ln',
  court: 'ct', place: 'pl', circle: 'cir', suite: 'ste', north: 'n', south: 's', east: 'e', west: 'w', building: 'bldg', freeway: 'fwy', expressway: 'expy',
};
/** "1200 Industrial Boulevard, Suite 4, Dallas, TX 75201" and "1200 industrial blvd ste 4 dallas tx 75201" are one place. */
export const addressKey = (a: string) =>
  a.toLowerCase().replace(/#/g, ' ste ').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean).map((w) => WORDS[w] ?? w).join(' ');

const cleanAddress = (a: unknown) => (typeof a === 'string' ? a.replace(/\s+/g, ' ').trim().slice(0, 200) : '');

/** Geocode within a short budget; any failure leaves the facility without a pin (and says why). */
async function pinFor(companyId: string, address: string): Promise<{ lat: number | null; lng: number | null; source: 'geocode' | null; error: string | null }> {
  try {
    const g = await geocodeAddress(companyId, address);
    if (g) return { lat: g.lat, lng: g.lng, source: 'geocode', error: null };
    return { lat: null, lng: null, source: null, error: 'Address not found on the map. Check it, or set the pin.' };
  } catch (e) {
    if (e instanceof ProviderDown) return { lat: null, lng: null, source: null, error: 'The map service was unavailable. Edit the address to try again.' };
    throw e;
  }
}

/** The company's facility at this address, or a new one (geocoded once). `geocode: false` stores it without a pin. */
export async function matchOrCreate(companyId: string, input: { address: string; name?: string }, opts: { geocode: boolean }): Promise<Facility | null> {
  const address = cleanAddress(input.address);
  if (address.length < 5) return null;
  const key = addressKey(address);
  const [hit] = await sql`select * from facilities where "companyId" = ${companyId} and "addressKey" = ${key}`;
  if (hit) {
    const f = row<Facility>(hit);
    if (!f.name && input.name) await sql`update facilities set name = ${cleanAddress(input.name)} where id = ${f.id}`;
    // Stored without a pin while GPS was off: geocode now that it is on.
    if (opts.geocode && f.lat == null && !f.geocodeError) return (await geocodeFacility(companyId, f.id)) ?? f;
    return f;
  }
  const pin = opts.geocode ? await pinFor(companyId, address) : { lat: null, lng: null, source: null, error: null };
  const [r] = await sql`insert into facilities (id, "companyId", name, address, "addressKey", lat, lng, "radiusM", source, "geocodeError")
    values (${id('fac')}, ${companyId}, ${cleanAddress(input.name)}, ${address}, ${key}, ${pin.lat}, ${pin.lng}, ${DEFAULT_RULES.radiusM}, ${pin.source}, ${pin.error})
    on conflict ("companyId", "addressKey") do update set "updatedAt" = now() returning *`;
  return row<Facility>(r);
}

export async function geocodeFacility(companyId: string, facilityId: string) {
  const [f] = await sql`select * from facilities where id = ${facilityId} and "companyId" = ${companyId}`;
  if (!f) return null;
  const pin = await pinFor(companyId, f.address);
  const [r] = await sql`update facilities set lat = ${pin.lat}, lng = ${pin.lng}, source = ${pin.source}, "geocodeError" = ${pin.error}, "updatedAt" = now()
    where id = ${facilityId} returning *`;
  return row<Facility>(r);
}

export async function facilityById(companyId: string, facilityId: string) {
  const [f] = await sql`select * from facilities where id = ${facilityId} and "companyId" = ${companyId}`;
  return f ? row<Facility>(f) : null;
}

export async function facilitiesByIds(companyId: string, ids: (string | null | undefined)[]) {
  const want = [...new Set(ids.filter(Boolean) as string[])];
  if (!want.length) return [] as Facility[];
  return rows<Facility>(await sql`select * from facilities where "companyId" = ${companyId} and id in ${sql(want)}`);
}

/** Office fixes a facility: address (geocoded again), the pin itself, the name or the radius. Every load using it follows. */
export async function updateFacility(companyId: string, facilityId: string, b: any, opts: { geocode: boolean }) {
  const f = await facilityById(companyId, facilityId);
  if (!f) throw new FacilityError(404, 'Facility not found');
  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (typeof b.name === 'string') patch.name = cleanAddress(b.name);
  if ('radiusM' in b) {
    const r = Math.round(Number(b.radiusM));
    if (!(r >= 50 && r <= 2000)) throw new FacilityError(422, 'The radius must be between 50 and 2,000 metres.');
    patch.radiusM = r;
  }
  if ('lat' in b || 'lng' in b) {
    const lat = Number(b.lat), lng = Number(b.lng);
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180) || b.lat === null || b.lat === '' || b.lng === '' || b.lng === null) throw new FacilityError(422, 'The pin needs a latitude and a longitude, like 32.7767, -96.7970.');
    Object.assign(patch, { lat, lng, source: 'office_pin', geocodeError: null });
  } else if (typeof b.address === 'string' && cleanAddress(b.address) !== f.address) {
    const address = cleanAddress(b.address);
    if (address.length < 5) throw new FacilityError(422, 'Enter the full street address.');
    const key = addressKey(address);
    const [other] = await sql`select id from facilities where "companyId" = ${companyId} and "addressKey" = ${key} and id <> ${facilityId}`;
    if (other) throw new FacilityError(422, 'Another facility already has this address. Pick it on the load instead.');
    const pin = opts.geocode ? await pinFor(companyId, address) : { lat: null, lng: null, source: null, error: null };
    Object.assign(patch, { address, addressKey: key, lat: pin.lat, lng: pin.lng, source: pin.source, geocodeError: pin.error });
  }
  const [r] = await sql`update facilities set ${setFields(patch)} where id = ${facilityId} returning *`;
  return row<Facility>(r);
}

/** A driver's first good "I'm here" at a facility with no pin becomes its pin. */
export async function pinFromDriver(companyId: string, facilityId: string, p: { lat: number; lng: number; accuracyM?: number | null }) {
  if (!(p.accuracyM != null && p.accuracyM <= 100)) return false;
  const r = await sql`update facilities set lat = ${p.lat}, lng = ${p.lng}, source = 'driver_fix', "geocodeError" = null, "updatedAt" = now()
    where id = ${facilityId} and "companyId" = ${companyId} and lat is null returning id`;
  return r.length > 0;
}

// ---------------------------------------------------------------- loads and their stops

/**
 * After the office saves a load: link the pickup, each stop and the delivery to a facility.
 * Body fields: pickupAddress / pickupFacilityName, deliveryAddress / deliveryFacilityName, stops[i].address / stops[i].name.
 * Only the parts present in the body change. Never throws for a geocode problem.
 */
export async function linkLoadFacilities(companyId: string, loadId: string, b: any, opts: { geocode: boolean }) {
  const patch: Record<string, unknown> = {};
  for (const end of ['pickup', 'delivery'] as const) {
    const a = b[`${end}Address`];
    if (a === undefined) continue;
    const f = a ? await matchOrCreate(companyId, { address: a, name: b[`${end}FacilityName`] }, opts) : null;
    patch[`${end}FacilityId`] = f?.id ?? null;
  }
  if (Object.keys(patch).length) await sql`update loads set ${setFields(patch)} where id = ${loadId} and "companyId" = ${companyId}`;
  if (Array.isArray(b.stops) && b.stops.some((s: any) => s && ('address' in s || 'facilityId' in s))) {
    const [l] = await sql`select stops from loads where id = ${loadId}`;
    const stops: any[] = (typeof l.stops === 'string' ? JSON.parse(l.stops) : l.stops) ?? [];
    for (let i = 0; i < stops.length; i++) {
      const given = b.stops[i] ?? {};
      if (given.address) {
        const f = await matchOrCreate(companyId, { address: given.address, name: given.name }, opts);
        stops[i] = { ...stops[i], facilityId: f?.id };
      } else if (given.facilityId && (await facilityById(companyId, String(given.facilityId)))) stops[i] = { ...stops[i], facilityId: given.facilityId };
      else if ('address' in given) stops[i] = { ...stops[i], facilityId: undefined };
      delete stops[i].address;
      delete stops[i].name;
    }
    await sql`update loads set stops = ${JSON.stringify(stops)}::jsonb where id = ${loadId}`;
  }
}

/** The load's stops in driving order, each with its facility. Stop keys: pickup, s0..s9, delivery. */
export async function stopPlaces(companyId: string, load: any): Promise<StopPlace[]> {
  const stops: any[] = load.stops ?? [];
  const facs = await facilitiesByIds(companyId, [load.pickupFacilityId, load.deliveryFacilityId, ...stops.map((s) => s.facilityId)]);
  const byId = new Map(facs.map((f) => [f.id, f]));
  const place = (stopKey: string, label: string, city: string, fid?: string | null): StopPlace => {
    const f = fid ? byId.get(fid) : undefined;
    return { stopKey, label, city, facilityId: f?.id ?? null, name: f?.name || undefined, address: f?.address, lat: f?.lat ?? null, lng: f?.lng ?? null, radiusM: f?.radiusM ?? DEFAULT_RULES.radiusM };
  };
  return [
    place('pickup', 'Pickup', load.pickupCity, load.pickupFacilityId),
    ...stops.map((s, i) => place(`s${i}`, s.type === 'pickup' ? 'Extra pickup' : 'Extra drop', s.city, s.facilityId)),
    place('delivery', 'Delivery', load.deliveryCity, load.deliveryFacilityId),
  ];
}
