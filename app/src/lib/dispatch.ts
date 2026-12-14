// Dispatch board helpers: calendar days in the company time zone, card layout, and the checks the board makes before
// a move (the server makes the overlap and delivered checks again). The offline demo builds its board here too.
import type { DispatchBoard, DispatchDriver, DispatchLoad, DispatchWarning, Driver, Load, LoadDocument, Truck } from '../types';

const DAY = 864e5;
export const DEFAULT_TZ = 'America/Chicago';

export const dayIn = (iso: string | Date, tz: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
export const addDay = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
/** The week Dispatch opens on: this week, but next week on a Sunday (the week is ending; tomorrow's loads are next week). */
export function boardWeek(now: Date, tz: string) {
  const monday = mondayOf(now, tz);
  return dayIn(now, tz) === addDay(monday, 6) ? addDay(monday, 7) : monday;
}

export function mondayOf(now: Date, tz: string) {
  const today = dayIn(now, tz);
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  return addDay(today, -((dow + 6) % 7));
}
/** "Mon 14" */
export const dayLabel = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
/** "Dec 14" */
export const dayShort = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
/** "Mon 8:00 AM" in the company time zone. */
export const whenIn = (iso: string, tz: string) =>
  new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: tz });
export const hoursText = (min: number | null | undefined) => (min === null || min === undefined ? '—' : `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ''}`);

type W = { pickupAt: string; deliveryAt: string };
const ms = (v: string) => new Date(v).getTime();
export const overlaps = (a: W, b: W) => ms(a.pickupAt) < ms(b.deliveryAt) && ms(b.pickupAt) < ms(a.deliveryAt);
const people = (l: { driverId?: string | null; coDriverId?: string | null }) => [l.driverId, l.coDriverId].filter(Boolean) as string[];

export const minutesNeeded = (miles?: number | null) => (miles && miles > 0 ? Math.round((miles / 50) * 60) : null);
type Clock = { driveMin: number | null; cycleMin: number | null };
/** Same rule as the server: less cycle than the drive, or a pickup within a day with less drive time than its first day. */
export function hoursShort(h: Clock | null | undefined, load: { miles?: number | null; pickupAt: string; status?: string }, now = new Date()) {
  const need = minutesNeeded(load.miles);
  if (!h || need === null || (load.status && load.status !== 'booked')) return false;
  if (h.cycleMin !== null && h.cycleMin < need) return true;
  return ms(load.pickupAt) - now.getTime() < DAY && h.driveMin !== null && h.driveMin < Math.min(need, 11 * 60);
}

export const LOCKED = new Set(['delivered', 'invoiced', 'paid']);

/** Card placement in a row: first column, columns spanned, and the lane (so overlapping cards stack). */
export function layoutRow(loads: DispatchLoad[], dayList: string[]) {
  const first = dayList[0], last = dayList[dayList.length - 1];
  const idx = (d: string) => dayList.indexOf(d);
  const placed = [...loads]
    .sort((a, b) => a.pickupAt.localeCompare(b.pickupAt))
    .map((l) => {
      const s = l.startDay < first ? 0 : idx(l.startDay);
      const e = l.endDay > last ? dayList.length - 1 : idx(l.endDay);
      return { load: l, col: Math.max(0, s), span: Math.max(1, e - s + 1), lane: 0, clipStart: l.startDay < first, clipEnd: l.endDay > last };
    });
  const lanes: number[] = []; // last column used in each lane
  for (const p of placed) {
    let lane = lanes.findIndex((end) => end < p.col);
    if (lane === -1) { lane = lanes.length; lanes.push(-1); }
    lanes[lane] = p.col + p.span - 1;
    p.lane = lane;
  }
  return { placed, lanes: Math.max(1, lanes.length) };
}

export type RowKind = 'driver' | 'truck';
export interface Target { kind: RowKind; id: string | null; label: string }

/**
 * Before a move: refuse (delivered / invoiced / paid, inactive driver) or list what to confirm (overlaps with the
 * driver's other loads on the board, hours left too low). Returns null when there's nothing to say.
 */
export interface Check { refuse?: string; confirm: string[]; overlap: boolean; same?: boolean }
export function precheck(board: DispatchBoard, load: DispatchLoad, to: Target, now = new Date()): Check | null {
  if (to.kind === 'driver') {
    if ((to.id ?? null) === (load.driverId ?? null)) return { confirm: [], overlap: false, same: true };
    if (LOCKED.has(load.status)) return { refuse: `Load #${load.loadNumber} is ${load.status}. Its driver can't change.`, confirm: [], overlap: false };
    if (!to.id) return null;
    const d = board.drivers.find((x) => x.id === to.id);
    if (d && !d.active) return { refuse: `${d.name} is turned off. Turn them back on in Drivers to give them loads.`, confirm: [], overlap: false };
    const confirm: string[] = [];
    const clash = board.loads.filter((o) => o.id !== load.id && people(o).includes(to.id!) && overlaps(o, load));
    if (clash.length) confirm.push(`${to.label} already has ${clash.map((c) => `#${c.loadNumber}`).join(', ')} at that time.`);
    if (d?.hours && hoursShort(d.hours, load, now)) confirm.push(`${to.label} may not have enough hours: ${hoursText(d.hours.driveMin)} drive, ${hoursText(d.hours.cycleMin)} cycle left; this load needs about ${hoursText(load.minutesNeeded)}.`);
    return confirm.length ? { confirm, overlap: clash.length > 0 } : null;
  }
  if ((to.id ?? null) === (load.truckId ?? null)) return { confirm: [], overlap: false, same: true };
  const clash = board.loads.filter((o) => o.id !== load.id && to.id && o.truckId === to.id && overlaps(o, load));
  return clash.length ? { confirm: [`${to.label} is already on ${clash.map((c) => `#${c.loadNumber}`).join(', ')} at that time.`], overlap: false } : null;
}

/** The board for the offline demo, built from the in-memory data. */
export function buildBoard(
  db: { loads: Load[]; drivers: Driver[]; brokers: { id: string; name: string }[]; documents: LoadDocument[]; trucks?: Truck[]; settings?: { timeZone?: string } },
  from: string | undefined,
  days: number,
  now = new Date(),
): DispatchBoard {
  const tz = db.settings?.timeZone || DEFAULT_TZ;
  const n = Math.min(Math.max(Math.round(days) || 7, 1), 31);
  const start = from ?? mondayOf(now, tz);
  const last = addDay(start, n - 1);
  const trucks = db.trucks ?? [];
  const unit = (id?: string | null) => trucks.find((t) => t.id === id)?.unit ?? null;
  const truckOf = (driverId: string) => trucks.find((t) => t.driverIds?.includes(driverId))?.id ?? null;
  const loads = db.loads
    .map((l) => ({ l, startDay: dayIn(l.pickupAt, tz), endDay: dayIn(l.deliveryAt, tz) }))
    .filter((x) => x.startDay <= last && x.endDay >= start);
  const out: DispatchLoad[] = loads.map(({ l, startDay, endDay }) => {
    const have = new Set(db.documents.filter((d) => d.loadId === l.id).map((d) => d.type));
    const warnings: DispatchWarning[] = [];
    const paper = [!have.has('rate_con') ? 'rate con' : null, LOCKED.has(l.status) && !have.has('pod') ? 'POD' : null].filter(Boolean);
    if (paper.length) warnings.push({ kind: 'paperwork', text: `No ${paper.join(' or ')}` });
    const truckId = l.truckId ?? (l.driverId ? truckOf(l.driverId) : null);
    if (l.driverId && !truckId && !db.drivers.find((d) => d.id === l.driverId)?.truck) warnings.push({ kind: 'no_truck', text: 'No truck' });
    const mine = people(l);
    const clash = db.loads.filter((o) => o.id !== l.id && people(o).some((d) => mine.includes(d)) && overlaps(o, l));
    if (clash.length) warnings.push({ kind: 'overlap', text: `Overlaps #${clash.map((c) => c.loadNumber).join(', #')}`, loadIds: clash.map((c) => c.id) });
    return {
      id: l.id, loadNumber: l.loadNumber, status: l.status, pickupCity: l.pickupCity, pickupAt: l.pickupAt, deliveryCity: l.deliveryCity, deliveryAt: l.deliveryAt,
      startDay, endDay, brokerId: l.brokerId, brokerName: db.brokers.find((b) => b.id === l.brokerId)?.name ?? null,
      driverId: l.driverId ?? null, coDriverId: l.coDriverId ?? null, truckId, truckUnit: unit(truckId) ?? (l.driverId ? db.drivers.find((d) => d.id === l.driverId)?.truck || null : null),
      miles: l.miles ?? null, driverPay: l.driverPay ?? null, coDriverPay: l.coDriverPay ?? null, minutesNeeded: minutesNeeded(l.miles), warnings,
    };
  });
  const t = now.getTime();
  const drivers: DispatchDriver[] = db.drivers.map((d) => {
    const busy = out.some((l) => people(l).includes(d.id) && (l.status === 'in_transit' || (l.status === 'booked' && ms(l.pickupAt) <= t && ms(l.deliveryAt) > t)));
    const truckId = truckOf(d.id);
    return { id: d.id, name: d.name, active: d.active !== false, truckId, truckUnit: unit(truckId) ?? (d.truck || null), status: d.active === false ? 'off' : busy ? 'on_load' : 'available', hours: null };
  });
  return {
    from: start, to: last, days: n, timeZone: tz, dayList: Array.from({ length: n }, (_, i) => addDay(start, i)),
    eld: { connected: false, error: null }, drivers,
    trucks: trucks.filter((x) => x.active).map((x) => ({ id: x.id, unit: x.unit, active: x.active, driverIds: x.driverIds ?? [] })),
    loads: out,
  };
}
