// Route optimization settings from the environment, and the company's routing settings (companies.settings.routing).
import { env, has } from '../env';

const e = (k: string, d = '') => (Bun.env[k] ?? d).trim();
const routerUrl = env.mileage.hereRouterUrl;
/** A test or self-hosted router (not hereapi.com) serves the matrix too, unless HERE_MATRIX_URL says otherwise. */
const fakeRouter = !/hereapi\.com/.test(routerUrl);

export const routingEnv = {
  /** HERE Matrix Routing v8. Tests point HERE_ROUTER_URL (and so this) at a fake. */
  matrixUrl: e('HERE_MATRIX_URL', fakeRouter ? routerUrl : 'https://matrix.router.hereapi.com/v8').replace(/\/$/, ''),
  /** Fuel price used when the company has no recent fuel purchases ($/gal). */
  defaultFuelPrice: Number(e('ROUTING_DEFAULT_FUEL_PRICE', '3.85')),
  /** Search time box per request, in ms. */
  timeLimitMs: Number(e('ROUTING_TIME_LIMIT_MS', '1800')),
  matrixTimeoutMs: Number(e('ROUTING_MATRIX_TIMEOUT_MS', '8000')),
};

/** HERE does the matrix and the toll routes when truck miles run on HERE. Otherwise straight-line estimates. */
export const hereRouting = () => has.mileage() && env.mileage.provider === 'here';
export const routingStatus = () => ({ matrix: hereRouting() ? 'here' : 'estimate', tolls: hereRouting() });

export interface RoutingSettings {
  /** Miles per gallon when the truck has none. */
  mpg: number;
  /** $/gal when there are no fuel purchases in the last 30 days. */
  fuelPrice: number;
  /** Driver cost per driving hour, added to route cost (0 = leave out). */
  driverCostPerHour: number;
  /** Pick the cheapest route that is at most this many % slower than the fastest. */
  timeTolerancePct: number;
  /** Minutes at each stop when none is given. */
  serviceMin: number;
  /** Minutes after an appointment that still count as on time. */
  apptGraceMin: number;
  /** Hours of service: soft = allowed with a warning, hard = never planned over. */
  hosMode: 'soft' | 'hard';
  /** Daily routes: the day starts and ends here (local time). */
  shiftStart: string;
  shiftEnd: string;
  /** The yard: trucks without a known position start here, and come back here when returnToYard is on. */
  yardAddress: string;
  yardLat: number | null;
  yardLng: number | null;
  returnToYard: boolean;
}

export const ROUTING_DEFAULTS: RoutingSettings = {
  mpg: 6.5, fuelPrice: routingEnv.defaultFuelPrice, driverCostPerHour: 0, timeTolerancePct: 10, serviceMin: 30, apptGraceMin: 15,
  hosMode: 'soft', shiftStart: '07:00', shiftEnd: '19:00', yardAddress: '', yardLat: null, yardLng: null, returnToYard: true,
};

export class RoutingError extends Error {
  constructor(public status: 404 | 409 | 422, message: string, public detail: Record<string, unknown> = {}) {
    super(message);
  }
}

export function routingSettings(settings: any): RoutingSettings {
  return { ...ROUTING_DEFAULTS, ...(settings?.routing ?? {}) };
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Check a settings patch. Throws RoutingError with a plain message. */
export function cleanRoutingSettings(b: any): Partial<RoutingSettings> {
  const out: Partial<RoutingSettings> = {};
  const num = (k: keyof RoutingSettings, lo: number, hi: number, what: string) => {
    if (!(k in b)) return;
    const n = Number(b[k]);
    if (!Number.isFinite(n) || n < lo || n > hi) throw new RoutingError(422, `${what} must be between ${lo} and ${hi}.`);
    (out as any)[k] = Math.round(n * 100) / 100;
  };
  num('mpg', 2, 30, 'Miles per gallon');
  num('fuelPrice', 0.5, 15, 'Fuel price');
  num('driverCostPerHour', 0, 500, 'Driver cost per hour');
  num('timeTolerancePct', 0, 100, 'Time tolerance');
  num('serviceMin', 0, 600, 'Minutes at each stop');
  num('apptGraceMin', 0, 240, 'Appointment grace');
  if ('hosMode' in b) {
    if (b.hosMode !== 'soft' && b.hosMode !== 'hard') throw new RoutingError(422, 'Hours must be soft or hard.');
    out.hosMode = b.hosMode;
  }
  for (const k of ['shiftStart', 'shiftEnd'] as const)
    if (k in b) {
      if (!HHMM.test(String(b[k]))) throw new RoutingError(422, 'Shift times look like 07:00.');
      out[k] = String(b[k]);
    }
  if ('returnToYard' in b) out.returnToYard = !!b.returnToYard;
  if ('yardAddress' in b) out.yardAddress = String(b.yardAddress ?? '').trim().slice(0, 200);
  return out;
}
