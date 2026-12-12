/**
 * Small pure summaries behind the Mobbin MD improvements (see "HaulBook Mobbin comparison.md").
 * Kept free of React so they can be unit tested from api/test.
 */

// ── §2 Billing: money headline above the tabs (Stripe, Xero, Square) ──
export interface BillingHeadline { ready: number; needsWork: number; outstanding: number; overdue: number; overdueCount: number }

export function billingHeadline(
  readyTotals: number[],
  needsWorkTotals: number[],
  invoices: { status: string; total: number; amountPaid?: number; dueAt?: string | null }[],
  now = new Date(),
): BillingHeadline {
  const sum = (xs: number[]) => xs.reduce((s, x) => s + (x || 0), 0);
  const open = invoices.filter((i) => i.status === 'sent');
  const owed = (i: (typeof open)[number]) => Math.max(0, i.total - (i.amountPaid ?? 0));
  const late = open.filter((i) => i.dueAt && new Date(i.dueAt).getTime() < startOfDay(now));
  return { ready: sum(readyTotals), needsWork: sum(needsWorkTotals), outstanding: sum(open.map(owed)), overdue: sum(late.map(owed)), overdueCount: late.length };
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

// ── §1 Dispatch: day totals in column headers, week totals per driver (7shifts, Square, Fresha) ──
export interface BoardLoad { id: string; driverId?: string | null; pickupAt?: string | null; deliveryAt?: string | null; rate: number; miles?: number | null }

/** Loads that touch a given local day (pickup or delivery that day, or spanning it). */
export function loadsOnDay<T extends BoardLoad>(loads: T[], day: Date): T[] {
  const a = startOfDay(day), b = a + 86_400_000;
  return loads.filter((l) => {
    const s = l.pickupAt ? new Date(l.pickupAt).getTime() : NaN;
    const e = l.deliveryAt ? new Date(l.deliveryAt).getTime() : s;
    if (Number.isNaN(s)) return false;
    return s < b && (Number.isNaN(e) ? s : e) >= a;
  });
}

/** Per-day header: count of loads starting that day and their revenue (counted once, on pickup day). */
export function dayTotals(loads: BoardLoad[], day: Date): { loads: number; revenue: number; miles: number } {
  const a = startOfDay(day), b = a + 86_400_000;
  const starting = loads.filter((l) => l.pickupAt && new Date(l.pickupAt).getTime() >= a && new Date(l.pickupAt).getTime() < b);
  return { loads: starting.length, revenue: starting.reduce((s, l) => s + l.rate, 0), miles: starting.reduce((s, l) => s + (l.miles ?? 0), 0) };
}

/** Per-driver line under the name: miles, revenue and rate per mile for loads picked up in [from, to). */
export function driverWeek(loads: BoardLoad[], driverId: string, from: Date, to: Date): { loads: number; revenue: number; miles: number; rpm: number | null } {
  const a = startOfDay(from), b = startOfDay(to);
  const mine = loads.filter((l) => l.driverId === driverId && l.pickupAt && new Date(l.pickupAt).getTime() >= a && new Date(l.pickupAt).getTime() < b);
  const revenue = mine.reduce((s, l) => s + l.rate, 0), miles = mine.reduce((s, l) => s + (l.miles ?? 0), 0);
  return { loads: mine.length, revenue, miles, rpm: miles > 0 ? Math.round((revenue / miles) * 100) / 100 : null };
}

// ── §1/§3 Status legend with counts that filters (Deputy, Felt) ──
export function countBy<T, K extends string>(xs: T[], key: (x: T) => K): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const x of xs) { const k = key(x); out[k] = (out[k] ?? 0) + 1; }
  return out;
}

// ── §8 Load detail: stage tracker (ZARA) ──
export type Stage = 'booked' | 'dispatched' | 'picked_up' | 'delivered' | 'paperwork' | 'invoiced' | 'paid';
export const STAGE_LABELS: Record<Stage, string> = { booked: 'Booked', dispatched: 'Dispatched', picked_up: 'Picked up', delivered: 'Delivered', paperwork: 'Paperwork', invoiced: 'Invoiced', paid: 'Paid' };

export function loadStages(l: {
  createdAt?: string | null; status: string; driverId?: string | null; pickedUpAt?: string | null; deliveredAt?: string | null;
}, extra: { paperworkAt?: string | null; invoicedAt?: string | null; paidAt?: string | null }): { stage: Stage; label: string; at: string | null; done: boolean }[] {
  const order: Stage[] = ['booked', 'dispatched', 'picked_up', 'delivered', 'paperwork', 'invoiced', 'paid'];
  const at: Record<Stage, string | null> = {
    booked: l.createdAt ?? null,
    dispatched: null,
    picked_up: l.pickedUpAt ?? null,
    delivered: l.deliveredAt ?? null,
    paperwork: extra.paperworkAt ?? null,
    invoiced: extra.invoicedAt ?? null,
    paid: extra.paidAt ?? null,
  };
  const reached = new Set<Stage>(['booked']);
  if (l.driverId) reached.add('dispatched');
  if (l.status === 'in_transit' || l.status === 'delivered' || at.picked_up) { reached.add('dispatched'); reached.add('picked_up'); }
  if (l.status === 'delivered' || at.delivered) reached.add('delivered');
  for (const s of ['paperwork', 'invoiced', 'paid'] as Stage[]) if (at[s]) reached.add(s);
  // A later stage implies every earlier one.
  const last = Math.max(...order.map((s, i) => (reached.has(s) ? i : -1)));
  return order.map((s, i) => ({ stage: s, label: STAGE_LABELS[s], at: at[s], done: i <= last }));
}

// ── §10 Routes: totals bar and leg lines (komoot, Mindtrip) ──
export interface Leg { miles: number; minutes: number }
export function routeTotals(legs: Leg[], o: { fuelPerMile?: number; tolls?: number; revenue?: number } = {}) {
  const miles = legs.reduce((s, l) => s + l.miles, 0), minutes = legs.reduce((s, l) => s + l.minutes, 0);
  const fuel = o.fuelPerMile ? Math.round(miles * o.fuelPerMile) : null;
  return { miles: Math.round(miles), hours: Math.round((minutes / 60) * 10) / 10, fuel, tolls: o.tolls ?? null, rpm: o.revenue && miles > 0 ? Math.round((o.revenue / miles) * 100) / 100 : null };
}

export function fmtDrive(minutes: number): string {
  const m = Math.round(minutes);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

/** Stop marks shared by the list and the map pins: A, B, C… then AA, AB. */
export function stopMark(i: number): string {
  const A = 65;
  return i < 26 ? String.fromCharCode(A + i) : String.fromCharCode(A + Math.floor(i / 26) - 1) + String.fromCharCode(A + (i % 26));
}

// ── §7 Setup checklist (Revolut, HubSpot) ──
export interface SetupState { trucks: number; drivers: number; locationSource: boolean; brokers: number; factor: boolean | null; loads: number }
export function setupChecklist(s: SetupState, scope: 'tracking' | 'full') {
  const items = [
    { key: 'trucks', label: 'Add your trucks', done: s.trucks > 0, href: '/(office)/trucks' },
    { key: 'drivers', label: 'Invite your drivers', done: s.drivers > 0, href: '/(office)/drivers' },
    { key: 'location', label: 'Connect an ELD or turn on phone sharing', done: s.locationSource, href: '/eld' },
    ...(scope === 'full'
      ? [
          { key: 'brokers', label: 'Add the brokers you haul for', done: s.brokers > 0, href: '/(office)/brokers' },
          ...(s.factor === null ? [] : [{ key: 'factor', label: 'Add your factoring company', done: s.factor, href: '/(office)/settings' }]),
          { key: 'load', label: 'Book your first load', done: s.loads > 0, href: '/load/new' },
        ]
      : []),
  ];
  return { items, done: items.filter((i) => i.done).length, total: items.length };
}

// ── §4 Broker tracking page: ETA window and "updated N min ago" (DoorDash, sweetgreen) ──
export function etaWindow(eta: Date, minutesLeft: number): { from: Date; to: Date } {
  // Wider window the further out: ±10% of time left, at least 15 min, at most 2 h on each side.
  const pad = Math.min(120, Math.max(15, Math.round(minutesLeft * 0.1))) * 60_000;
  const round = (d: Date) => new Date(Math.round(d.getTime() / (15 * 60_000)) * 15 * 60_000);
  return { from: round(new Date(eta.getTime() - pad)), to: round(new Date(eta.getTime() + pad)) };
}

export function agoText(at: Date, now = new Date()): string {
  const m = Math.max(0, Math.round((now.getTime() - at.getTime()) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

// ── §1 Dispatch board totals keyed by the board's own day strings (company time zone) ──
export function boardDayTotals(loads: { id: string; startDay: string; miles: number | null }[], day: string, rateOf: (id: string) => number) {
  const starting = loads.filter((l) => l.startDay === day);
  return { loads: starting.length, revenue: starting.reduce((s, l) => s + rateOf(l.id), 0), miles: starting.reduce((s, l) => s + (l.miles ?? 0), 0) };
}

export function boardRowTotals(loads: { id: string; miles: number | null }[], rateOf: (id: string) => number) {
  const revenue = loads.reduce((s, l) => s + rateOf(l.id), 0), miles = loads.reduce((s, l) => s + (l.miles ?? 0), 0);
  return { loads: loads.length, revenue, miles, rpm: miles > 0 ? Math.round((revenue / miles) * 100) / 100 : null };
}

// ── §10 Routes: drive time between stops and missed windows, from the plan's own times ──
/** Minutes driven to reach each stop: from the previous stop's departure (or the route start) to this stop's arrival. */
export function legMinutes(stops: { eta: string; departAt: string }[], routeStart: string): number[] {
  return stops.map((s, i) => Math.max(0, Math.round((Date.parse(s.eta) - Date.parse(i ? stops[i - 1].departAt : routeStart)) / 60_000)));
}

/** Minutes past the end of the time window (0 when on time or no window). */
export function windowMissMin(s: { eta: string; windowEnd: string | null }): number {
  if (!s.windowEnd) return 0;
  return Math.max(0, Math.round((Date.parse(s.eta) - Date.parse(s.windowEnd)) / 60_000));
}

/** "−34 mi · −$21 vs the previous plan": what re-optimizing changed. */
export function planDiff(prev: { miles: number; cost: number; driveMin: number }, next: { miles: number; cost: number; driveMin: number }): string {
  const sign = (n: number, unit: string, money = false) => (n === 0 ? null : `${n > 0 ? '+' : '−'}${money ? '$' : ''}${Math.abs(Math.round(n)).toLocaleString()}${unit}`);
  const parts = [sign(next.miles - prev.miles, ' mi'), sign(next.driveMin - prev.driveMin, ' min'), sign(next.cost - prev.cost, '', true)].filter(Boolean);
  return parts.length ? `${parts.join(' · ')} vs the previous plan` : 'Same as the previous plan';
}

// ── §5 Driver day strip (Grab "Booking planner": Today, Fri 16, Sat 17… above the list) ──
export interface StripDay { key: string; dow: string; date: number; count: number; today: boolean; start: Date }

/** n days from today (local time) with how many of the driver's loads touch each day. */
export function dayStrip(loads: BoardLoad[], today: Date, n = 7, locale = 'en-US'): StripDay[] {
  const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(t0.getFullYear(), t0.getMonth(), t0.getDate() + i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return { key, start: d, dow: d.toLocaleDateString(locale, { weekday: 'short' }), date: d.getDate(), count: loadsOnDay(loads, d).length, today: i === 0 };
  });
}
