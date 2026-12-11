// Track plan: the truck map, per-truck tracking links, the drivers' on-duty switch and the trial switch.
// Live server only (the offline demo has no positions): callers pass the session token.
import { ApiError, request } from './http';

export type TruckState = 'moving' | 'stopped' | 'stale' | 'offline';
export interface TruckPosition {
  at: string; lat: number; lng: number; source: 'eld' | 'phone'; label: string; ageMin: number;
  speedMph: number | null; heading: number | null; near: { name: string; miles: number } | null;
}
export interface TruckOnMap {
  id: string; unit: string; status: TruckState;
  drivers: { id: string; name: string; onDuty: boolean }[];
  eld: { linked: boolean; provider: string | null };
  position: TruckPosition | null;
}
export interface MapData {
  trucks: TruckOnMap[];
  counts: Record<TruckState, number>;
  sources: { eldConnected: boolean; shareOnDuty: boolean };
  map: { publicToken: string | null; style: string; staticUrl: string | null; picture: boolean };
  staleMinutes: number; timeZone: string; updatedAt: string;
}
export interface TruckLink { id: string; createdAt: string; expiresAt: string; revokedAt: string | null; state: 'active' | 'expired' | 'revoked'; views: number; lastViewedAt: string | null; note: string }
export interface TruckCard extends TruckOnMap {
  vin: string | null; plate: string | null; day: string; today: string; timeZone: string;
  trail: { source: 'eld' | 'phone' | null; points: { at: string; lat: number; lng: number }[]; miles: number };
  staticUrl: string | null;
  links: TruckLink[];
}
export interface DutyState { available: boolean; reason: string | null; onDuty: boolean; since: string | null; company: string; maxHours: number }

export const trackApi = {
  map: (token: string) => request<MapData>(token, 'GET', '/map/trucks'),
  truck: (token: string, id: string, day?: string) => request<TruckCard>(token, 'GET', `/map/trucks/${id}${day ? `?day=${day}` : ''}`),
  createLink: (token: string, truckId: string, hours: number, note = '') => request<{ url: string; link: TruckLink }>(token, 'POST', `/trucks/${truckId}/links`, { hours, note }),
  revokeLink: (token: string, linkId: string) => request<TruckLink>(token, 'DELETE', `/truck-links/${linkId}`),
  /** Trucks: add one. A paying Track company gets ApiError 402 with data.confirm first, then sends confirmExtraTruck. */
  addTruck: (token: string, b: { unit: string; vin?: string; plate?: string; driverId?: string; confirmExtraTruck?: boolean }) => request<unknown>(token, 'POST', '/trucks', b),
  setTruckActive: (token: string, id: string, active: boolean, confirmExtraTruck = false) => request<unknown>(token, 'PATCH', `/trucks/${id}`, { active, confirmExtraTruck }),
  trucks: (token: string) => request<{ trucks: { id: string; unit: string; vin?: string; plate?: string; active: boolean; driverIds: string[]; eldProvider?: string | null }[] }>(token, 'GET', '/trucks'),
  /** A trial moves to another plan (Track → Fleet), keeping its data and trial days. */
  switchTrial: (token: string, planKey: string) => request<unknown>(token, 'POST', '/plan/switch-trial', { planKey }),
  duty: (token: string) => request<DutyState>(token, 'GET', '/me/duty'),
  setDuty: (token: string, onDuty: boolean) => request<DutyState>(token, 'POST', '/me/duty', { onDuty }),
  /** Phone on-duty points: ok / stop (off duty, sharing off) / drop (bad) / retry (no signal, server trouble). */
  async dutyUpload(token: string, body: unknown, batchId: string): Promise<'ok' | 'stop' | 'drop' | 'retry'> {
    try {
      await request(token, 'POST', '/me/duty/locations', body, { 'idempotency-key': batchId });
      return 'ok';
    } catch (e) {
      if (!(e instanceof ApiError) || e.status === 0 || e.status >= 500 || e.status === 401) return 'retry';
      if (e.status === 409 || e.status === 403 || e.status === 402) return 'stop';
      return 'drop';
    }
  },
};

/** Is this office on the Track plan (tracking only)? */
export const isTrackOffice = (plan?: { officeScope?: string } | null) => plan?.officeScope === 'tracking';
