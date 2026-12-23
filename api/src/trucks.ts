// Trucks as records (shared by plans 11 mileage, 12 IFTA and 13 ELD).
// A truck has a unit number, VIN, plate, fuel type, IFTA flag, ELD link and a routing profile.
// Drivers are assigned to a truck by date (truck_assignments); a load stores the truck it ran on.
// The old free-text "truck" on the driver still works: it is kept in step with the assignment.
import { id, row, rows, sql, setFields } from './db';

export class TruckError extends Error {
  constructor(public status: 404 | 409 | 422, message: string) {
    super(message);
  }
}

export interface TruckProfile {
  heightCm: number;
  grossWeightKg: number;
  axleCount?: number;
  /** HERE shippedHazardousGoods value, e.g. flammable. Empty = none. Truck match: set = the truck can haul hazmat. */
  hazmat?: string;
  /** What it pulls (truck match, not routing): van, reefer, flatbed… Empty = not set. */
  equipment?: string;
}

/** Equipment types a truck pulls and a load can need. power_only fits any trailer the load brings. */
export const EQUIPMENT = ['van', 'reefer', 'flatbed', 'step_deck', 'tanker', 'power_only', 'other'] as const;
const EQUIP = new Set<string>(EQUIPMENT);

/** A 53' dry van at 80,000 lb gross: 13'6" tall, 5 axles. */
export const DEFAULT_PROFILE: TruckProfile = { heightCm: 411, grossWeightKg: 36287, axleCount: 5, hazmat: '' };

export const HAZMAT = new Set(['', 'explosive', 'gas', 'flammable', 'combustible', 'organic', 'poison', 'radioactive', 'corrosive', 'poisonousInhalation', 'harmfulToWater', 'other']);
const FUEL = new Set(['diesel', 'gasoline', 'propane', 'lng', 'cng', 'electric', 'other']);

/** Check a (partial) profile. Throws with a plain message. */
export function cleanProfile(p: any, partial = true): Partial<TruckProfile> {
  if (p === null || p === undefined) return {};
  if (typeof p !== 'object') throw new TruckError(422, 'Truck profile must be an object.');
  const out: Partial<TruckProfile> = {};
  const int = (v: unknown, lo: number, hi: number, what: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new TruckError(422, `${what} must be a whole number between ${lo} and ${hi}.`);
    return n;
  };
  if (p.heightCm !== undefined && p.heightCm !== null) out.heightCm = int(p.heightCm, 200, 500, 'Height (cm)');
  if (p.grossWeightKg !== undefined && p.grossWeightKg !== null) out.grossWeightKg = int(p.grossWeightKg, 3000, 70000, 'Gross weight (kg)');
  if (p.axleCount !== undefined && p.axleCount !== null) out.axleCount = int(p.axleCount, 2, 12, 'Axle count');
  if (p.hazmat !== undefined && p.hazmat !== null) {
    if (!HAZMAT.has(String(p.hazmat))) throw new TruckError(422, 'Unknown hazmat class.');
    out.hazmat = String(p.hazmat);
  }
  if (p.equipment !== undefined && p.equipment !== null) {
    if (p.equipment !== '' && !EQUIP.has(String(p.equipment))) throw new TruckError(422, `Equipment must be one of: ${EQUIPMENT.join(', ')}.`);
    out.equipment = String(p.equipment);
  }
  if (!partial && (out.heightCm === undefined || out.grossWeightKg === undefined)) throw new TruckError(422, 'Height and gross weight are required.');
  return out;
}

/** The company's default profile, with which fields are still the built-in defaults. */
export function companyProfile(settings: any) {
  const set = (settings?.truckProfile ?? {}) as Partial<TruckProfile>;
  const profile = { ...DEFAULT_PROFILE, ...set };
  const defaults = (Object.keys(DEFAULT_PROFILE) as (keyof TruckProfile)[]).filter((k) => set[k] === undefined);
  return { profile, defaults };
}

/** Profile used to route a load: the truck's own values over the company default. */
export async function profileFor(companyId: string, settings: any, truckId?: string | null): Promise<TruckProfile> {
  const base = companyProfile(settings).profile;
  if (!truckId) return base;
  const [t] = await sql`select "heightCm", "grossWeightKg", "axleCount", hazmat, equipment from trucks where id = ${truckId} and "companyId" = ${companyId}`;
  if (!t) return base;
  return {
    heightCm: t.heightCm ?? base.heightCm,
    grossWeightKg: t.grossWeightKg ?? base.grossWeightKg,
    axleCount: t.axleCount ?? base.axleCount,
    hazmat: t.hazmat ?? base.hazmat,
    equipment: t.equipment ?? base.equipment,
  };
}

const unitOf = (text: string) => String(text ?? '').split('·')[0].trim().slice(0, 40);

export async function truckById(companyId: string, truckId: string) {
  const [t] = await sql`select * from trucks where id = ${truckId} and "companyId" = ${companyId}`;
  return t ? row<any>(t) : null;
}

/** Trucks with the drivers assigned to them now. */
export async function listTrucks(companyId: string) {
  const list = rows<any>(await sql`select t.*, coalesce((select json_agg(a."driverId") from truck_assignments a where a."truckId" = t.id and a."endsAt" is null), '[]'::json) as "driverIds"
    from trucks t where t."companyId" = ${companyId} order by t.active desc, t.unit`);
  return list.map((t) => ({ ...t, driverIds: typeof t.driverIds === 'string' ? JSON.parse(t.driverIds) : t.driverIds }));
}

/** End the driver's current assignment and start one on truckId (null = no truck). Keeps the driver's truck text in step. */
export async function assignDriver(companyId: string, driverId: string, truckId: string | null) {
  const [cur] = await sql`select "truckId" from truck_assignments where "driverId" = ${driverId} and "endsAt" is null`;
  if (cur?.truckId === truckId) return;
  await sql`update truck_assignments set "endsAt" = now() where "driverId" = ${driverId} and "endsAt" is null`;
  if (truckId) {
    const t = await truckById(companyId, truckId);
    if (!t || !t.active) throw new TruckError(422, 'Truck not found');
    await sql`insert into truck_assignments (id, "companyId", "truckId", "driverId") values (${id('ta')}, ${companyId}, ${truckId}, ${driverId})`;
    // Keep any model text the office typed after the unit ("Truck 12 · Cascadia").
    await sql`update users set truck = case when lower(trim(split_part(truck, '·', 1))) = lower(${t.unit}) then truck else ${t.unit} end where id = ${driverId}`;
  } else {
    await sql`update users set truck = '' where id = ${driverId}`;
  }
}

/** The driver form's free-text truck: find or create the truck with that unit, and assign the driver to it. */
export async function assignByText(companyId: string, driverId: string, text: string) {
  const unit = unitOf(text);
  if (!unit) return assignDriver(companyId, driverId, null);
  let [t] = await sql`select id from trucks where "companyId" = ${companyId} and lower(unit) = lower(${unit}) and active`;
  if (!t) [t] = await sql`insert into trucks (id, "companyId", unit) values (${id('tk')}, ${companyId}, ${unit}) returning id`;
  await assignDriver(companyId, driverId, t.id);
  if (text.trim() !== unit) await sql`update users set truck = ${text.trim()} where id = ${driverId}`;
}

/** The truck a driver drives now. Drivers made before trucks existed (or by the sample/demo seeders) get one from their truck text. */
export async function currentTruckId(companyId: string, driverId?: string | null): Promise<string | null> {
  if (!driverId) return null;
  const [a] = await sql`select "truckId" from truck_assignments where "driverId" = ${driverId} and "endsAt" is null`;
  if (a) return a.truckId;
  const [u] = await sql`select truck from users where id = ${driverId} and "companyId" = ${companyId}`;
  if (!u || !unitOf(u.truck)) return null;
  await assignByText(companyId, driverId, u.truck);
  const [b] = await sql`select "truckId" from truck_assignments where "driverId" = ${driverId} and "endsAt" is null`;
  return b?.truckId ?? null;
}

const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;

function cleanTruck(b: any, partial: boolean) {
  const out: Record<string, unknown> = {};
  if (b.unit !== undefined || !partial) {
    const unit = unitOf(b.unit ?? '');
    if (!unit) throw new TruckError(422, 'Unit number is required.');
    out.unit = unit;
  }
  if (b.vin !== undefined) {
    const vin = String(b.vin ?? '').trim().toUpperCase();
    if (vin && !VIN.test(vin)) throw new TruckError(422, 'VIN must be 17 letters and digits (no I, O or Q).');
    out.vin = vin || null;
  }
  for (const k of ['plate', 'plateState'] as const) if (b[k] !== undefined) out[k] = String(b[k] ?? '').trim().toUpperCase().slice(0, 12) || null;
  if (b.fuelType !== undefined) {
    if (!FUEL.has(b.fuelType)) throw new TruckError(422, 'Unknown fuel type.');
    out.fuelType = b.fuelType;
  }
  if (b.iftaQualified !== undefined) out.iftaQualified = !!b.iftaQualified;
  if (b.active !== undefined) out.active = !!b.active;
  // Profile fields: null clears back to the company default.
  const prof = cleanProfile(b);
  for (const k of ['heightCm', 'grossWeightKg', 'axleCount', 'hazmat', 'equipment'] as const) if (b[k] !== undefined) out[k] = b[k] === null || b[k] === '' ? null : prof[k];
  return out;
}

async function uniqueOk(companyId: string, t: Record<string, unknown>, selfId = '') {
  if (t.unit) {
    const [d] = await sql`select 1 from trucks where "companyId" = ${companyId} and lower(unit) = lower(${t.unit as string}) and active and id <> ${selfId}`;
    if (d) throw new TruckError(409, `You already have a truck ${t.unit}.`);
  }
  if (t.vin) {
    const [d] = await sql`select unit from trucks where "companyId" = ${companyId} and upper(vin) = ${t.vin as string} and active and id <> ${selfId}`;
    if (d) throw new TruckError(409, `Truck ${d.unit} already has that VIN.`);
  }
}

export async function createTruck(companyId: string, b: any) {
  const t = cleanTruck(b, false);
  await uniqueOk(companyId, t);
  const tid = id('tk');
  await sql`insert into trucks ${sql({ id: tid, companyId, ...t })}`;
  if (b.driverId) await assignDriver(companyId, String(b.driverId), tid);
  return (await listTrucks(companyId)).find((x) => x.id === tid);
}

export async function updateTruck(companyId: string, truckId: string, b: any) {
  const cur = await truckById(companyId, truckId);
  if (!cur) throw new TruckError(404, 'Truck not found');
  const t = cleanTruck(b, true);
  if (t.active === true && !cur.active) await uniqueOk(companyId, { unit: t.unit ?? cur.unit, vin: t.vin ?? cur.vin }, truckId);
  else await uniqueOk(companyId, t, truckId);
  if (Object.keys(t).length) await sql`update trucks set ${setFields(t)} where id = ${truckId}`;
  if (t.active === false) {
    // A truck taken out of service has no drivers.
    const ds = await sql`select "driverId" from truck_assignments where "truckId" = ${truckId} and "endsAt" is null`;
    for (const d of ds) await assignDriver(companyId, d.driverId, null);
  } else if (t.unit && t.unit !== cur.unit) {
    await sql`update users set truck = ${t.unit} where id in (select "driverId" from truck_assignments where "truckId" = ${truckId} and "endsAt" is null)`;
  }
  return (await listTrucks(companyId)).find((x) => x.id === truckId);
}
