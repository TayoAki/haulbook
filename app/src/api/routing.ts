// Route optimization calls (live server only). Kept out of HaulbookApi: the offline demo has no maps or solver,
// so every call here says "needs the live server" when there's no live session.
import { ApiError, apiBase } from './http';
import type { StoredSession } from './session';

export interface StopLine { key: string; type: 'pickup' | 'delivery'; label: string; city: string; name: string | null; at: string | null; eta: string | null; lateMin: number | null; locked: boolean }
export interface OrderSummary { stops: StopLine[]; miles: number; driveMin: number; fuel: number; tolls: number | null; driver: number; cost: number; problems: string[] }
export interface StopOrderPreview {
  loadId: string; status: string; source: 'here' | 'estimate'; note: string | null; exact: boolean; searchMs: number;
  startsFrom: string | null; hoursLeftMin: number | null; hosMode: 'soft' | 'hard'; fuelPrice: number; fuelPriceSource: 'purchases' | 'default'; mpg: number;
  needsConfirm: boolean; current: OrderSummary; optimized: OrderSummary; changed: boolean; order: string[];
  savings: { miles: number; driveMin: number; cost: number };
}
export interface RouteOption { label: string; mode: string; miles: number; driveMin: number; tolls: number | null; tollList: { name: string; amount: number }[]; gallons: number; fuel: number; driver: number; total: number; tags: string[] }
export interface RouteCost { options: RouteOption[]; picked: number; source: 'here' | 'estimate'; note: string | null; mpg: number; fuelPrice: number; fuelPriceSource: 'purchases' | 'default'; driverCostPerHour: number; tolerancePct: number }
export interface RoutingSettings { mpg: number; fuelPrice: number; driverCostPerHour: number; timeTolerancePct: number; serviceMin: number; apptGraceMin: number; hosMode: 'soft' | 'hard'; shiftStart: string; shiftEnd: string; yardAddress: string; yardLat: number | null; yardLng: number | null; returnToYard: boolean }
export interface DayTruck { id: string; unit: string; driverId: string | null; driverName: string | null; mpg: number | null; capacityPallets: number | null; capacityLbs: number | null; start: { lat: number; lng: number; label: string; source: string } | null; driveMinLeft: number | null; ready: boolean; why: string | null }
export interface DayCandidate { loadId: string; loadNumber: string; pickupCity: string; deliveryCity: string; pickupAt: string; deliveryAt: string; stops: number; driverName: string | null; weightLbs: number | null; local: boolean; miles: number | null; placed: boolean }
export interface DayView { day: string; timeZone: string; settings: RoutingSettings; candidates: DayCandidate[]; trucks: DayTruck[] }
export interface CsvStop { address: string; name?: string; city?: string; windowStart?: string | null; windowEnd?: string | null; serviceMin?: number | null; pallets?: number | null; weightLbs?: number | null; rate?: number | null; ref?: string }
export interface PlanStop { ref: string; kind: 'pickup' | 'drop'; source: 'load' | 'csv'; loadId: string | null; loadNumber: string | null; label: string; address: string | null; city: string; eta: string; startAt: string; departAt: string; windowStart: string | null; windowEnd: string | null; csv: CsvStop | null }
export interface PlanRoute {
  truckId: string; unit: string; driverId: string | null; driverName: string | null; color: string; mapUrl: string | null; start: { label: string } | null;
  stops: PlanStop[]; miles: number; driveMin: number; waitMin: number; startAt: string; endAt: string; hoursOverMin: number; driveMinLeft: number | null;
  load: { pallets: number; weight: number }; capacity: { pallets: number | null; lbs: number | null }; fuel: number; gallons: number; driverCost: number; cost: number; returnsToYard: boolean;
}
export interface RoutePlan {
  id: string; day: string; timeZone: string; source: 'here' | 'estimate'; note: string | null; searchMs: number; timedOut: boolean; mapUrl: string;
  routes: PlanRoute[]; unassigned: { ref: string; label: string; reason: string; text: string }[]; problems: string[];
  totals: { stops: number; miles: number; driveMin: number; cost: number }; committedAt: string | null; committed?: { created: string[]; assigned: string[]; failed: { truckId: string; error: string }[] } | null;
}

async function call<T>(session: StoredSession | null | undefined, method: string, path: string, body?: unknown): Promise<T> {
  if (session?.mode !== 'live' || !session.token) throw new ApiError(501, 'Route optimization needs the live server.');
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/v1${path}`, { method, headers: { authorization: `Bearer ${session.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch {
    throw new ApiError(0, "Can't reach the HaulBook server. Check your connection.");
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`, data);
  return data as T;
}

export const routingApi = (s: StoredSession | null | undefined) => ({
  previewStopOrder: (loadId: string, b: { fixFirst?: boolean; lockedKeys?: string[] } = {}) => call<StopOrderPreview>(s, 'POST', `/loads/${loadId}/stop-order/preview`, b),
  applyStopOrder: (loadId: string, order: string[], confirm = false) => call<{ changed: boolean }>(s, 'POST', `/loads/${loadId}/stop-order/apply`, { order, confirm }),
  routeCost: (loadId: string) => call<RouteCost>(s, 'GET', `/loads/${loadId}/route-cost`),
  settings: () => call<{ settings: RoutingSettings; fuelPrice: { price: number; source: string } }>(s, 'GET', '/routing/settings'),
  saveSettings: (patch: Partial<RoutingSettings>) => call<{ settings: RoutingSettings }>(s, 'PUT', '/routing/settings', patch),
  day: (day: string) => call<DayView>(s, 'GET', `/routing/day?day=${day}`),
  checkCsv: (csv: string) => call<{ stops: CsvStop[]; problems: string[] }>(s, 'POST', '/routing/csv', { csv }),
  plan: (b: { day: string; loadIds: string[]; stops: CsvStop[]; truckIds: string[] }) => call<RoutePlan>(s, 'POST', '/routing/plans', b),
  commit: (planId: string, routes: { truckId: string; rate?: number }[]) => call<{ created: string[]; assigned: string[]; failed: { truckId: string; error: string }[] }>(s, 'POST', `/routing/plans/${planId}/commit`, { routes }),
  /** CSV (one row per stop) and a printable list per truck: signed links, an hour. */
  exportPlan: (planId: string) => call<{ csvUrl: string; printUrl: string }>(s, 'POST', `/routing/plans/${planId}/export`, {}),
  setTruck: (truckId: string, patch: { mpg?: number | null; capacityPallets?: number | null; capacityLbs?: number | null }) => call(s, 'PATCH', `/routing/trucks/${truckId}`, patch),
});

/** "2 h 15 min" */
export const hm = (min: number) => (min >= 60 ? `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}` : `${min} min`);
export const usd = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
