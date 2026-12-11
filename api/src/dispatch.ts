// Dispatch board: loads in a date range laid out by driver (or truck), with warnings, and the overlap check that the
// load PATCH runs before it assigns a driver. Assigning itself stays in PATCH /loads/:id (pay prefill, truck, push).
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { rows, sql } from './db';
import { listTrucks } from './trucks';
import { eldBrief, hoursLeft } from './telematics';

const DAY = 864e5;
/** Loads that can't change driver from the board (or anywhere): the pay and the invoice already follow them. */
export const LOCKED_STATUSES = new Set(['delivered', 'invoiced', 'paid']);

export const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
/** The calendar day (YYYY-MM-DD) of an instant in a time zone. */
export const dayIn = (iso: string | Date, tz: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
export const addDay = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
/** Monday of the week holding this instant, in the time zone. */
export function mondayOf(now: Date, tz: string) {
  const today = dayIn(now, tz);
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDay(today, -((dow + 6) % 7));
}

export interface Window { id: string; loadNumber?: string; pickupAt: string | Date; deliveryAt: string | Date; driverId?: string | null; coDriverId?: string | null }
const t = (v: string | Date) => new Date(v).getTime();
/** Two loads overlap when one picks up before the other delivers, both ways. Touching end to start is fine. */
export const overlaps = (a: Window, b: Window) => t(a.pickupAt) < t(b.deliveryAt) && t(b.pickupAt) < t(a.deliveryAt);
const people = (l: Window) => [l.driverId, l.coDriverId].filter(Boolean) as string[];

export interface Conflict { loadId: string; loadNumber: string; pickupAt: string; deliveryAt: string; driverId: string }

/**
 * Other loads of these drivers (as driver or co-driver) whose window overlaps the given one. The one check behind
 * the board's warning and the 409 on assigning.
 */
export async function findOverlaps(companyId: string, driverIds: string[], w: { pickupAt: string | Date; deliveryAt: string | Date }, excludeIds: string[] = []): Promise<Conflict[]> {
  const ids = [...new Set(driverIds.filter(Boolean))];
  if (!ids.length) return [];
  const others = rows<any>(await sql`select id, "loadNumber", "pickupAt", "deliveryAt", "driverId", "coDriverId" from loads
    where "companyId" = ${companyId} and ("driverId" in ${sql(ids)} or "coDriverId" in ${sql(ids)})
    and "pickupAt" < ${new Date(w.deliveryAt)} and "deliveryAt" > ${new Date(w.pickupAt)} order by "pickupAt"`);
  return others
    .filter((o) => !excludeIds.includes(o.id) && overlaps(o, w as Window))
    .map((o) => ({ loadId: o.id, loadNumber: o.loadNumber, pickupAt: new Date(o.pickupAt).toISOString(), deliveryAt: new Date(o.deliveryAt).toISOString(), driverId: people(o).find((d) => ids.includes(d))! }));
}

/** Drive time a load needs at 50 mph, in minutes. Null without miles. */
export const minutesNeeded = (miles?: number | null) => (miles && miles > 0 ? Math.round((miles / 50) * 60) : null);
type Clock = { driveMin: number | null; shiftMin: number | null; cycleMin: number | null };
/**
 * Hours left too low for a load: less cycle time than the drive needs, or (picking up within a day) less drive time
 * today than the first day's drive. A warning only; it never blocks assigning.
 */
export function hoursShort(h: Clock | null | undefined, load: { miles?: number | null; pickupAt: string | Date; status?: string }, now = new Date()) {
  const need = minutesNeeded(load.miles);
  if (!h || need === null || (load.status && load.status !== 'booked')) return false;
  if (h.cycleMin !== null && h.cycleMin < need) return true;
  const soon = t(load.pickupAt) - now.getTime() < DAY;
  return soon && h.driveMin !== null && h.driveMin < Math.min(need, 11 * 60);
}

/**
 * PATCH /loads/:id runs this before saving an office edit that carries confirmOverlap (the board always sends it;
 * older callers that don't keep today's behaviour). A driver change on a delivered / invoiced / paid load is refused;
 * a new driver whose other loads overlap gets a 409 with the details unless confirmOverlap is true.
 */
export async function assignGuard(companyId: string, load: any, patch: Record<string, unknown>, body: any): Promise<{ status: 409; body: unknown } | null> {
  if (!body || typeof body.confirmOverlap !== 'boolean') return null;
  const changed = (['driverId', 'coDriverId'] as const).filter((k) => k in patch && (patch[k] ?? null) !== (load[k] ?? null));
  if (!changed.length) return null;
  if (LOCKED_STATUSES.has(load.status))
    return { status: 409, body: { error: `This load is ${load.status}. Its driver can't change.`, locked: true, status: load.status } };
  const added = changed.map((k) => patch[k] as string).filter((d) => d && d !== load.driverId && d !== load.coDriverId);
  if (!added.length || body?.confirmOverlap === true) return null;
  const w = { pickupAt: (patch.pickupAt as string) ?? load.pickupAt, deliveryAt: (patch.deliveryAt as string) ?? load.deliveryAt };
  const found = await findOverlaps(companyId, added, w, [load.id]);
  if (!found.length) return null;
  const [u] = await sql`select name from users where id = ${found[0].driverId}`;
  const nums = found.map((f) => `#${f.loadNumber}`).join(', ');
  return { status: 409, body: { error: `${u?.name ?? 'This driver'} already has ${found.length === 1 ? 'load' : 'loads'} ${nums} at that time.`, overlap: true, overlaps: found } };
}

export type Warning = { kind: 'paperwork' | 'no_truck' | 'overlap' | 'hours'; text: string; loadIds?: string[] };

/** The board for [from, from + days) in the company time zone. */
export async function board(companyId: string, opts: { from?: string; days?: number; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const [co] = await sql`select settings from companies where id = ${companyId}`;
  const tz: string = co?.settings?.timeZone || 'America/Chicago';
  const days = Math.min(Math.max(Math.round(Number(opts.days) || 7), 1), 31);
  const from = isDay(opts.from) ? opts.from : mondayOf(now, tz);
  const last = addDay(from, days - 1);
  const dayList = Array.from({ length: days }, (_, i) => addDay(from, i));
  // A day either side in UTC covers every time zone; the exact cut is by the company's calendar day below.
  const lo = new Date(Date.parse(`${from}T00:00:00Z`) - 2 * DAY), hi = new Date(Date.parse(`${last}T00:00:00Z`) + 3 * DAY);

  const [loadRows, drivers, trucks, brokers, eld] = await Promise.all([
    sql`select id, "loadNumber", status, "pickupCity", "pickupAt", "deliveryCity", "deliveryAt", "brokerId", "driverId", "coDriverId", "truckId", miles, "driverPay", "coDriverPay"
        from loads where "companyId" = ${companyId} and "pickupAt" < ${hi} and "deliveryAt" >= ${lo} order by "pickupAt"`,
    sql`select u.id, u.name, u.active, u.role, u.truck, (select a."truckId" from truck_assignments a where a."driverId" = u.id and a."endsAt" is null limit 1) as "truckId"
        from users u where u."companyId" = ${companyId} and u.role = 'driver' order by u.name`,
    listTrucks(companyId),
    sql`select id, name from brokers where "companyId" = ${companyId}`,
    eldBrief(companyId),
  ]);
  const loads = rows<any>(loadRows)
    .map((l) => ({ ...l, pickupAt: new Date(l.pickupAt).toISOString(), deliveryAt: new Date(l.deliveryAt).toISOString(), startDay: dayIn(l.pickupAt, tz), endDay: dayIn(l.deliveryAt, tz) }))
    .filter((l) => l.startDay <= last && l.endDay >= from);
  const ids = loads.map((l) => l.id);
  const docs = ids.length ? rows<any>(await sql`select "loadId", type from documents where "loadId" in ${sql(ids)}`) : [];
  const brokerName = new Map(rows<any>(brokers).map((b) => [b.id, b.name]));
  const truckUnit = new Map(trucks.map((x: any) => [x.id, x.unit]));

  // Drivers: everyone active, plus inactive drivers and office users who still have loads in the range.
  const driverList = rows<any>(drivers);
  const onBoard = new Set(loads.flatMap((l) => people(l)));
  const missing = [...onBoard].filter((d) => !driverList.some((x) => x.id === d));
  if (missing.length) driverList.push(...rows<any>(await sql`select id, name, active, role, truck, null as "truckId" from users where id in ${sql(missing)}`));

  // ELD hours: hidden on a vendor error, never blocking.
  let hours: Awaited<ReturnType<typeof hoursLeft>> = { hours: [], error: null };
  if (eld.connected.length) hours = await hoursLeft(companyId).catch(() => ({ hours: [], error: 'Hours are not available right now.' }));
  const clock = new Map(hours.hours.map((h) => [h.driverId, h]));

  // Overlaps: one query for every driver on the board, then pairs in memory (same rule as findOverlaps).
  const driverIds = [...onBoard];
  const span = loads.length ? { pickupAt: new Date(Math.min(...loads.map((l) => t(l.pickupAt)))), deliveryAt: new Date(Math.max(...loads.map((l) => t(l.deliveryAt)))) } : null;
  const nearby = span && driverIds.length
    ? rows<any>(await sql`select id, "loadNumber", "pickupAt", "deliveryAt", "driverId", "coDriverId" from loads where "companyId" = ${companyId}
        and ("driverId" in ${sql(driverIds)} or "coDriverId" in ${sql(driverIds)}) and "pickupAt" < ${span.deliveryAt} and "deliveryAt" > ${span.pickupAt}`)
    : [];

  const out = loads.map((l) => {
    const have = new Set(docs.filter((d) => d.loadId === l.id).map((d) => d.type));
    const warnings: Warning[] = [];
    const paper = [!have.has('rate_con') ? 'rate con' : null, LOCKED_STATUSES.has(l.status) && !have.has('pod') ? 'POD' : null].filter(Boolean);
    if (paper.length) warnings.push({ kind: 'paperwork', text: `No ${paper.join(' or ')}` });
    if (l.driverId && !l.truckId) warnings.push({ kind: 'no_truck', text: 'No truck' });
    const mine = people(l);
    const clash = nearby.filter((o) => o.id !== l.id && people(o).some((d) => mine.includes(d)) && overlaps(o, l));
    if (clash.length) warnings.push({ kind: 'overlap', text: `Overlaps #${clash.map((c) => c.loadNumber).join(', #')}`, loadIds: clash.map((c) => c.id) });
    if (mine.some((d) => hoursShort(clock.get(d), l, now))) warnings.push({ kind: 'hours', text: 'Low hours' });
    return {
      id: l.id, loadNumber: l.loadNumber, status: l.status, pickupCity: l.pickupCity, pickupAt: l.pickupAt, deliveryCity: l.deliveryCity, deliveryAt: l.deliveryAt,
      startDay: l.startDay, endDay: l.endDay, brokerId: l.brokerId, brokerName: brokerName.get(l.brokerId) ?? null,
      driverId: l.driverId ?? null, coDriverId: l.coDriverId ?? null, truckId: l.truckId ?? null, truckUnit: l.truckId ? truckUnit.get(l.truckId) ?? null : null,
      miles: l.miles ?? null, driverPay: l.driverPay ?? null, coDriverPay: l.coDriverPay ?? null, minutesNeeded: minutesNeeded(l.miles), warnings,
    };
  });

  const nowMs = now.getTime();
  return {
    from, days, to: last, timeZone: tz, dayList,
    eld: { connected: eld.connected.length > 0, error: hours.error },
    drivers: driverList.map((d) => {
      const busy = loads.some((l) => people(l).includes(d.id) && (l.status === 'in_transit' || (l.status === 'booked' && t(l.pickupAt) <= nowMs && t(l.deliveryAt) > nowMs)));
      const h = clock.get(d.id);
      return {
        id: d.id, name: d.name, active: d.active !== false, office: d.role !== 'driver',
        // No truck record yet: the truck the office typed on the driver (it becomes a record on the first assignment).
        truckId: d.truckId ?? null, truckUnit: (d.truckId ? truckUnit.get(d.truckId) : null) ?? (String(d.truck ?? '').trim() || null),
        status: d.active === false ? 'off' : busy ? 'on_load' : 'available',
        hours: h ? { driveMin: h.driveMin, shiftMin: h.shiftMin, cycleMin: h.cycleMin, asOf: h.asOf } : null,
      };
    }),
    trucks: trucks.filter((x: any) => x.active || loads.some((l) => l.truckId === x.id)).map((x: any) => ({ id: x.id, unit: x.unit, active: x.active, driverIds: x.driverIds })),
    loads: out,
  };
}

export function registerDispatch(app: Hono<Env>) {
  app.get('/dispatch/board', officeOnly, async (c) => {
    const from = c.req.query('from');
    if (from !== undefined && !isDay(from)) return c.json({ error: 'from must be a day (YYYY-MM-DD).' }, 422);
    return c.json(await board(c.get('session').companyId, { from, days: Number(c.req.query('days') ?? 7) }));
  });
  /** The same check the assign call makes, for a load and a driver, without saving. */
  app.get('/dispatch/overlaps', officeOnly, async (c) => {
    const s = c.get('session');
    const loadId = c.req.query('loadId'), driverId = c.req.query('driverId');
    if (!loadId || !driverId) return c.json({ error: 'loadId and driverId are required.' }, 422);
    const [l] = await sql`select id, "pickupAt", "deliveryAt" from loads where id = ${loadId} and "companyId" = ${s.companyId}`;
    if (!l) return c.json({ error: 'Load not found' }, 404);
    return c.json({ overlaps: await findOverlaps(s.companyId, [driverId], l, [l.id]) });
  });
}
