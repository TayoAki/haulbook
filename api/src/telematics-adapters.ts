// ELD vendor adapters (plan 13): Samsara, Motive, Geotab behind one small interface.
// Each adapter turns the vendor's data into HaulBook's terms; the Telematics module (telematics.ts) does the rest.
// Base URLs come from env (tests point them at a fake vendor server). Nothing here runs unless the provider
// is listed in TELEMATICS_PROVIDERS and its keys are set (has.telematics).
import { env, has } from './env';
import * as oauth from './oauth';
import type { OAuthApp } from './oauth';

export type Provider = 'samsara' | 'motive' | 'geotab';
export const PROVIDERS: Provider[] = ['samsara', 'motive', 'geotab'];
export const LABEL: Record<Provider, string> = { samsara: 'Samsara', motive: 'Motive', geotab: 'Geotab' };

export interface Vehicle { externalId: string; name: string; vin?: string | null }
export interface EldDriver { externalId: string; name: string }
export interface Position { vehicleId: string; at: string; lat: number; lng: number; odometerMi?: number | null; personal?: boolean }
export interface Clock { externalDriverId: string; driveMin: number | null; shiftMin: number | null; cycleMin: number | null; asOf: string }
export interface IftaRow { vehicleId: string; jurisdiction: string; periodStart: string; periodEnd: string; miles: number; taxableMiles?: number | null; ref: string; raw: unknown }

/** What an adapter gets: the company's opened connection row and a way to save changes to it. */
export interface Ctx {
  companyId: string;
  conn: Record<string, any>;
  save(patch: Record<string, any>): Promise<void>;
}

export interface Adapter {
  provider: Provider;
  kind: 'oauth' | 'credentials';
  oauthApp?(): OAuthApp;
  vehicles(ctx: Ctx): Promise<Vehicle[]>;
  drivers(ctx: Ctx): Promise<EldDriver[]>;
  /** Fetch new positions page by page. Calls store(batch) for each page, and only then saves the cursor. */
  positions(ctx: Ctx, store: (batch: Position[]) => Promise<void>): Promise<{ pages: number; more: boolean }>;
  hours(ctx: Ctx): Promise<Clock[]>;
  /** IFTA rows for [from, to). alignFrom: the vendor's period boundary at or before a date (month for Samsara). */
  ifta(ctx: Ctx, from: Date, to: Date): Promise<IftaRow[]>;
  alignFrom(d: Date): Date;
  revoke?(ctx: Ctx): Promise<void>;
}

/** The vendor said no: token expired and can't be refreshed, app removed, wrong password. Needs a reconnect. */
export class EldAuthError extends Error {}
/** Plain-message error for the office (bad Geotab user, provider off). */
export class EldError extends Error {
  constructor(public status: 400 | 404 | 409 | 422 | 501 | 502, message: string) {
    super(message);
  }
}

const MAX_PAGES = 20;
const MI_PER_M = 1 / 1609.344;
const MI_PER_KM = 0.621371;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * GET/POST with the retry rules from the plan: 429 waits for Retry-After (seconds, capped at 30) and tries again,
 * 5xx retries twice with a short backoff, 401/403 is an auth problem for the caller.
 */
export async function vendorFetch(label: string, url: string, init: RequestInit = {}, tries = 3): Promise<Response> {
  let lastStatus = 0;
  for (let i = 0; i < tries; i++) {
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch {
      lastStatus = 0;
      await sleep(250 * 2 ** i);
      continue;
    }
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Math.min(30, Number.isFinite(ra) && ra > 0 ? ra : 1) * 1000);
      lastStatus = 429;
      continue;
    }
    if (res.status >= 500) {
      lastStatus = res.status;
      await sleep(250 * 2 ** i);
      continue;
    }
    return res;
  }
  throw new Error(lastStatus ? `${label} is busy or down (${lastStatus}). Will try again on the next sync.` : `Can't reach ${label}.`);
}

/** Bearer-token JSON GET for the OAuth vendors. A 401 forces one refresh; a second 401 means reconnect. */
async function bearerGet(app: OAuthApp, ctx: Ctx, url: string): Promise<any> {
  let t = await tokens(app, ctx);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await vendorFetch(app.label, url, { headers: { Authorization: `Bearer ${t.accessToken}`, accept: 'application/json' } });
    if (res.status === 401 || res.status === 403) {
      if (attempt === 0) { t = await tokens(app, ctx, t.accessToken); continue; }
      throw new EldAuthError(`${app.label} stopped accepting HaulBook's access. Reconnect ${app.label}.`);
    }
    if (!res.ok) throw new Error(`${app.label} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }
}

async function tokens(app: OAuthApp, ctx: Ctx, rejected?: string) {
  try {
    const t = await oauth.freshTokens(app, ctx.companyId, 120_000, rejected);
    ctx.conn = { ...ctx.conn, ...t };
    return t as { accessToken: string };
  } catch (e) {
    if (e instanceof oauth.OAuthError && (e.code === 'invalid_grant' || e.code === 'not_connected'))
      throw new EldAuthError(`${app.label} access was removed or has expired. Reconnect ${app.label}.`);
    throw e;
  }
}

// ---------------------------------------------------------------- Samsara

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const samsaraApp = (): OAuthApp => ({
  provider: 'samsara', label: 'Samsara',
  authorizeUrl: `${env.telematics.samsara.apiBase}/oauth2/authorize`,
  tokenUrl: `${env.telematics.samsara.apiBase}/oauth2/token`,
  clientId: env.telematics.samsara.clientId, clientSecret: env.telematics.samsara.clientSecret,
  clientAuth: 'basic',
});

async function samsaraPaged(ctx: Ctx, path: string): Promise<any[]> {
  const out: any[] = [];
  let after = '';
  for (let i = 0; i < MAX_PAGES; i++) {
    const sep = path.includes('?') ? '&' : '?';
    const j = await bearerGet(samsaraApp(), ctx, `${env.telematics.samsara.apiBase}${path}${after ? `${sep}after=${encodeURIComponent(after)}` : ''}`);
    out.push(...(j.data ?? []));
    if (!j.pagination?.hasNextPage) break;
    after = j.pagination.endCursor;
  }
  return out;
}

export const samsara: Adapter = {
  provider: 'samsara',
  kind: 'oauth',
  oauthApp: samsaraApp,
  async vehicles(ctx) {
    return (await samsaraPaged(ctx, '/fleet/vehicles?limit=512')).map((v) => ({ externalId: String(v.id), name: String(v.name ?? ''), vin: v.vin ?? null }));
  },
  async drivers(ctx) {
    return (await samsaraPaged(ctx, '/fleet/drivers?limit=512')).map((d) => ({ externalId: String(d.id), name: String(d.name ?? '') }));
  },
  async positions(ctx, store) {
    // Vehicle stats feed, GPS only. The first call (no cursor) returns the latest point per vehicle and a cursor.
    let pages = 0;
    for (; pages < MAX_PAGES; pages++) {
      const cursor = ctx.conn.cursor as string | undefined;
      const j = await bearerGet(samsaraApp(), ctx, `${env.telematics.samsara.apiBase}/fleet/vehicles/stats/feed?types=gps${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`);
      const batch: Position[] = [];
      for (const v of j.data ?? []) for (const g of v.gps ?? [])
        batch.push({ vehicleId: String(v.id), at: new Date(g.time).toISOString(), lat: Number(g.latitude), lng: Number(g.longitude), odometerMi: null });
      if (batch.length) await markPersonalSamsara(ctx, batch);
      await store(batch);
      await ctx.save({ cursor: j.pagination?.endCursor ?? cursor });
      if (!j.pagination?.hasNextPage) return { pages: pages + 1, more: false };
    }
    return { pages, more: true };
  },
  async hours(ctx) {
    const asOf = new Date().toISOString();
    const ms = (v: unknown) => (typeof v === 'number' ? Math.round(v / 60000) : null);
    return (await samsaraPaged(ctx, '/fleet/hos/clocks')).map((c) => ({
      externalDriverId: String(c.driver?.id),
      driveMin: ms(c.clocks?.drive?.driveRemainingDurationMs),
      shiftMin: ms(c.clocks?.shift?.shiftRemainingDurationMs),
      cycleMin: ms(c.clocks?.cycle?.cycleRemainingDurationMs),
      asOf,
    }));
  },
  alignFrom: (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)),
  async ifta(ctx, from, to) {
    // One report per calendar month; distances in meters.
    const rows: IftaRow[] = [];
    for (let m = this.alignFrom(from); m < to; m = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1))) {
      const end = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 0));
      const j = await bearerGet(samsaraApp(), ctx, `${env.telematics.samsara.apiBase}/fleet/reports/ifta/vehicle?year=${m.getUTCFullYear()}&month=${MONTHS[m.getUTCMonth()]}`);
      for (const vr of j.data?.vehicleReports ?? [])
        for (const jr of vr.jurisdictions ?? [])
          rows.push({
            vehicleId: String(vr.vehicle?.id), jurisdiction: String(jr.jurisdiction).toUpperCase(), periodStart: day(m), periodEnd: day(end),
            miles: Number(jr.totalMeters ?? 0) * MI_PER_M, taxableMiles: jr.taxableMeters !== undefined ? Number(jr.taxableMeters) * MI_PER_M : null, ref: '', raw: jr,
          });
    }
    return rows;
  },
  async revoke(ctx) {
    const app = samsaraApp();
    if (!ctx.conn.refreshToken) return;
    await fetch(`${env.telematics.samsara.apiBase}/oauth2/revoke`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: ctx.conn.refreshToken }),
    }).catch(() => {});
  },
};

/** Samsara flags personal conveyance in HOS logs: positions inside a PC log on that vehicle are marked personal. */
async function markPersonalSamsara(ctx: Ctx, batch: Position[]) {
  const times = batch.map((p) => Date.parse(p.at));
  const start = new Date(Math.min(...times)).toISOString(), end = new Date(Math.max(...times) + 1000).toISOString();
  let logs: any[] = [];
  try {
    logs = await samsaraPaged(ctx, `/fleet/hos/logs?startTime=${encodeURIComponent(start)}&endTime=${encodeURIComponent(end)}`);
  } catch (e) {
    if (e instanceof EldAuthError) throw e;
    return; // No HOS read: positions are kept as they are.
  }
  const pc: { v: string; a: number; b: number }[] = [];
  for (const d of logs) for (const l of d.hosLogs ?? [])
    if (/personal|offduty/i.test(String(l.hosStatusType ?? '')) && l.vehicle?.id)
      pc.push({ v: String(l.vehicle.id), a: Date.parse(l.logStartTime), b: l.logEndTime ? Date.parse(l.logEndTime) : Infinity });
  for (const p of batch) {
    const t = Date.parse(p.at);
    if (pc.some((x) => x.v === p.vehicleId && t >= x.a && t < x.b)) p.personal = true;
  }
}

// ---------------------------------------------------------------- Motive

const motiveApp = (): OAuthApp => ({
  provider: 'motive', label: 'Motive',
  authorizeUrl: `${env.telematics.motive.oauthBase}/oauth/authorize`,
  tokenUrl: `${env.telematics.motive.oauthBase}/oauth/token`,
  clientId: env.telematics.motive.clientId, clientSecret: env.telematics.motive.clientSecret,
  scope: 'vehicles.read users.read locations.read hos_logs.available_time ifta_reports.read',
  clientAuth: 'body',
});

async function motivePaged(ctx: Ctx, path: string, key: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const j = await bearerGet(motiveApp(), ctx, `${env.telematics.motive.apiBase}${path}${sep}per_page=100&page_no=${page}`);
    const items = j[key] ?? [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

const motiveName = (u: any) => [u?.first_name, u?.last_name].filter(Boolean).join(' ').trim();

export const motive: Adapter = {
  provider: 'motive',
  kind: 'oauth',
  oauthApp: motiveApp,
  async vehicles(ctx) {
    return (await motivePaged(ctx, '/v1/vehicles', 'vehicles')).map((x) => ({ externalId: String(x.vehicle.id), name: String(x.vehicle.number ?? ''), vin: x.vehicle.vin ?? null }));
  },
  async drivers(ctx) {
    return (await motivePaged(ctx, '/v1/users?role=driver', 'users')).map((x) => ({ externalId: String(x.user.id), name: motiveName(x.user) }));
  },
  async positions(ctx, store) {
    // Current location per vehicle (polled every 5 minutes); positions already stored are skipped by the database.
    const list = await motivePaged(ctx, '/v1/vehicle_locations', 'vehicles');
    const batch: Position[] = [];
    for (const x of list) {
      const l = x.vehicle?.current_location;
      if (!l?.located_at) continue;
      batch.push({ vehicleId: String(x.vehicle.id), at: new Date(l.located_at).toISOString(), lat: Number(l.lat), lng: Number(l.lon), odometerMi: l.odometer ?? null });
    }
    await store(batch);
    await ctx.save({ lastLocatedAt: new Date().toISOString() });
    return { pages: 1, more: false };
  },
  async hours(ctx) {
    const asOf = new Date().toISOString();
    const s = (v: unknown) => (typeof v === 'number' ? Math.round(v / 60) : null);
    return (await motivePaged(ctx, '/v1/available_time', 'users')).map((x) => ({
      externalDriverId: String(x.user.id),
      driveMin: s(x.user.available_time?.drive), shiftMin: s(x.user.available_time?.shift), cycleMin: s(x.user.available_time?.cycle), asOf,
    }));
  },
  alignFrom: (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())),
  async ifta(ctx, from, to) {
    // IFTA trips: one row per vehicle, day and jurisdiction; distance in miles.
    const last = new Date(to.getTime() - 1);
    const trips = await motivePaged(ctx, `/v1/ifta/trips?start_date=${day(from)}&end_date=${day(last)}`, 'ifta_trips');
    return trips.map((x) => {
      const t = x.ifta_trip;
      return { vehicleId: String(t.vehicle?.id), jurisdiction: String(t.jurisdiction).toUpperCase(), periodStart: t.date, periodEnd: t.date, miles: Number(t.distance ?? 0), taxableMiles: null, ref: String(t.id), raw: t };
    });
  },
  async revoke(ctx) {
    const app = motiveApp();
    if (!ctx.conn.accessToken) return;
    await fetch(`${env.telematics.motive.oauthBase}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: ctx.conn.accessToken, client_id: app.clientId, client_secret: app.clientSecret }),
    }).catch(() => {});
  },
};

// ---------------------------------------------------------------- Geotab

/** JSON-RPC endpoint for a server. Tests route every server through GEOTAB_API_BASE. */
export const geotabUrl = (server: string) => (env.telematics.geotab.apiBase ? `${env.telematics.geotab.apiBase}/${server}/apiv1` : `https://${server}/apiv1`);

const BAD_USER = "Geotab didn't accept that user. Ask your Geotab admin to create a HaulBook API user (a service account with read access at the root group) and enter its database, user name and password here.";

async function rpc(server: string, method: string, params: Record<string, unknown>) {
  const res = await vendorFetch('Geotab', geotabUrl(server), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, params }) });
  if (!res.ok) throw new Error(`Geotab ${res.status}`);
  const j: any = await res.json();
  if (j.error) {
    const name = j.error.errors?.[0]?.name ?? j.error.name ?? '';
    if (/InvalidUser|DbUnavailable|Authentication/i.test(name)) throw new EldAuthError(name);
    if (/OverLimit/i.test(name)) throw new Error('Geotab rate limit reached. Will try again on the next sync.');
    throw new Error(`Geotab: ${j.error.message ?? name}`);
  }
  return j.result;
}

/** Sign in once and keep the session. Geotab may say the database lives on another server (path): use that one. */
export async function geotabAuthenticate(creds: { database: string; userName: string; password: string; server?: string }) {
  const server = creds.server || env.telematics.geotab.server;
  let r: any;
  try {
    r = await rpc(server, 'Authenticate', { database: creds.database, userName: creds.userName, password: creds.password });
  } catch (e) {
    if (e instanceof EldAuthError) throw new EldError(422, BAD_USER);
    throw e;
  }
  const path = r.path && r.path !== 'ThisServer' ? String(r.path) : server;
  return { server: path, sessionId: String(r.credentials.sessionId) };
}

async function geotabCall(ctx: Ctx, method: string, params: Record<string, unknown>) {
  const c = ctx.conn;
  if (!c.sessionId) Object.assign(c, await geotabSignIn(ctx));
  const credentials = () => ({ database: c.database, userName: c.userName, sessionId: c.sessionId });
  try {
    return await rpc(c.server, method, { ...params, credentials: credentials() });
  } catch (e) {
    if (!(e instanceof EldAuthError)) throw e;
    // Session expired: sign in again once with the saved API user.
    Object.assign(c, await geotabSignIn(ctx));
    return rpc(c.server, method, { ...params, credentials: credentials() });
  }
}

async function geotabSignIn(ctx: Ctx) {
  try {
    const s = await geotabAuthenticate({ database: ctx.conn.database, userName: ctx.conn.userName, password: ctx.conn.password, server: ctx.conn.server });
    await ctx.save(s);
    return s;
  } catch (e) {
    if (e instanceof EldError) throw new EldAuthError(`Geotab no longer accepts the HaulBook API user. Ask your Geotab admin to check it, then reconnect Geotab.`);
    throw e;
  }
}

/** GetFeed is limited to 60 calls a minute per database. We stay at 50 or under, across companies on this server. */
const FEED_PER_MIN = 50;
const feedCalls = new Map<string, number[]>();
function feedAllowed(db: string) {
  const now = Date.now();
  const list = (feedCalls.get(db) ?? []).filter((t) => now - t < 60_000);
  feedCalls.set(db, list);
  if (list.length >= FEED_PER_MIN) return false;
  list.push(now);
  return true;
}

const FEED_LIMIT = 5000;
/** "1.02:30:00" or "06:10:00" (TimeSpan) -> minutes. */
const timespanMin = (v: unknown) => {
  if (typeof v !== 'string') return null;
  const m = v.match(/^(?:(\d+)\.)?(\d+):(\d+)(?::(\d+))?/);
  if (!m) return null;
  return Number(m[1] ?? 0) * 1440 + Number(m[2]) * 60 + Number(m[3]);
};

export const geotab: Adapter = {
  provider: 'geotab',
  kind: 'credentials',
  async vehicles(ctx) {
    const r = await geotabCall(ctx, 'Get', { typeName: 'Device' });
    return (r ?? []).map((d: any) => ({ externalId: String(d.id), name: String(d.name ?? ''), vin: d.vehicleIdentificationNumber || null }));
  },
  async drivers(ctx) {
    const r = await geotabCall(ctx, 'Get', { typeName: 'User', search: { isDriver: true } });
    return (r ?? []).map((u: any) => ({ externalId: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(' ') || String(u.name ?? '') }));
  },
  async positions(ctx, store) {
    let pages = 0;
    for (; pages < MAX_PAGES; pages++) {
      if (!feedAllowed(ctx.conn.database)) return { pages, more: true };
      const from = ctx.conn.feedVersion as string | undefined;
      const r = await geotabCall(ctx, 'GetFeed', {
        typeName: 'LogRecord', resultsLimit: FEED_LIMIT,
        ...(from ? { fromVersion: from } : { search: { fromDate: new Date(Date.now() - 3600_000).toISOString() } }),
      });
      const batch: Position[] = (r?.data ?? []).map((x: any) => ({ vehicleId: String(x.device?.id), at: new Date(x.dateTime).toISOString(), lat: Number(x.latitude), lng: Number(x.longitude), odometerMi: null }));
      await store(batch);
      // toVersion is saved only after the batch is stored.
      await ctx.save({ feedVersion: r?.toVersion ?? from });
      if ((r?.data ?? []).length < FEED_LIMIT) return { pages: pages + 1, more: false };
    }
    return { pages, more: true };
  },
  async hours(ctx) {
    const asOf = new Date().toISOString();
    const r = await geotabCall(ctx, 'Get', { typeName: 'DutyStatusAvailability' });
    return (r ?? []).map((a: any) => ({ externalDriverId: String(a.driver?.id), driveMin: timespanMin(a.driving), shiftMin: timespanMin(a.duty), cycleMin: timespanMin(a.cycle), asOf }));
  },
  alignFrom: (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())),
  async ifta(ctx, from, to) {
    // FuelTaxDetail: one row per stretch in a jurisdiction, odometer in km.
    const r = await geotabCall(ctx, 'Get', { typeName: 'FuelTaxDetail', search: { fromDate: from.toISOString(), toDate: to.toISOString() } });
    return (r ?? []).map((x: any) => ({
      vehicleId: String(x.device?.id), jurisdiction: String(x.jurisdiction).toUpperCase(),
      periodStart: String(x.enterTime).slice(0, 10), periodEnd: String(x.exitTime ?? x.enterTime).slice(0, 10),
      miles: (Number(x.exitOdometer) - Number(x.enterOdometer)) * MI_PER_KM, taxableMiles: null, ref: String(x.id), raw: x,
    }));
  },
};

export const ADAPTERS: Record<Provider, Adapter> = { samsara, motive, geotab };
export const isProvider = (p: unknown): p is Provider => typeof p === 'string' && (PROVIDERS as string[]).includes(p);
export const configured = (p: Provider) => has.telematics(p);
