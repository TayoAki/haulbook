// Telematics (plan 13): one module that turns each ELD vendor's data into HaulBook's terms.
//   connectUrl(companyId, provider)            OAuth providers (Samsara, Motive) -> vendor approval page
//   connectGeotab(companyId, creds)            Geotab API user (service account)
//   sync(companyId)                            positions, stop events, detention drafts, IFTA rows (cron)
//   overview(companyId) / applyMatches(...)    vendor vehicles and drivers, matched to trucks and drivers
//   hoursLeft(companyId, driverIds)            drive / shift / cycle time left (15-minute cache, never stored)
//   jurisdictionMiles(companyId, truckId, ...) IFTA miles by state, for plan 12
//   disconnect(companyId, provider)
// Vendors sit behind adapters (telematics-adapters.ts). Stop detection is the pure StopEvents function.
import { priceDetention, ruleForLoad } from './detention-terms';
import { id, json, row, rows, sql } from './db';
import { env } from './env';
import { placeFor } from './mileage';
import * as oauth from './oauth';
import { allows } from './plans';
import { loadIntegration, patchIntegration, saveIntegration } from './secrets';
import { detectStopEvents, distMi, type StopPoint } from './stopevents';
import {
  ADAPTERS, EldAuthError, EldError, LABEL, PROVIDERS, configured, geotabAuthenticate,
  type Adapter, type Clock, type Ctx, type Position, type Provider,
} from './telematics-adapters';

export { EldError, LABEL, PROVIDERS, configured };
export type { Provider };

const H = 3600_000;
const SLOT_MS = 5 * 60_000;
const POSITIONS_KEEP_DAYS = 90;
const LISTS_EVERY_MS = H;
const IFTA_EVERY_MS = H;
const HOURS_CACHE_MS = 15 * 60_000;

export const redirectUri = (p: Provider) => `${env.publicUrl}/v1/integrations/eld/${p}/callback`;

function requireConfigured(p: Provider) {
  if (!configured(p)) throw new EldError(501, `${LABEL[p]} isn't set up on this server yet.`);
}

// ---------------------------------------------------------------- connect

export function connectUrl(companyId: string, p: Provider) {
  requireConfigured(p);
  const a = ADAPTERS[p];
  if (a.kind !== 'oauth') throw new EldError(422, `${LABEL[p]} connects with an API user, not a sign-in page.`);
  return oauth.authorizeUrl(a.oauthApp!(), companyId, redirectUri(p));
}

/** The vendor sent the office back with a code. Returns the company, or throws. */
export async function finishConnect(p: Provider, state: string, code: string) {
  requireConfigured(p);
  const companyId = oauth.verifyState(p, state);
  if (!companyId || !code) throw new EldError(400, 'This link is not valid or has expired. Start again from Settings.');
  const t = await oauth.exchangeCode(ADAPTERS[p].oauthApp!(), code, redirectUri(p));
  const old = (await loadIntegration(companyId, p).catch(() => null)) ?? {};
  await saveIntegration(companyId, p, { cursor: old.cursor, ...t, status: 'connected', connectedAt: new Date().toISOString(), lastError: null });
  hoursCache.delete(`${companyId}:${p}`);
  await refreshLists(companyId, p).catch((e) => console.error('ELD lists after connect failed', e));
  return companyId;
}

export async function connectGeotab(companyId: string, b: { database?: string; userName?: string; password?: string; server?: string }) {
  requireConfigured('geotab');
  const database = String(b.database ?? '').trim(), userName = String(b.userName ?? '').trim(), password = String(b.password ?? '');
  if (!database || !userName || !password) throw new EldError(422, 'Enter the Geotab database, user name and password of the HaulBook API user.');
  const server = String(b.server ?? '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '') || undefined;
  const s = await geotabAuthenticate({ database, userName, password, server });
  await saveIntegration(companyId, 'geotab', { database, userName, password, ...s, status: 'connected', connectedAt: new Date().toISOString(), lastError: null });
  hoursCache.delete(`${companyId}:geotab`);
  await refreshLists(companyId, 'geotab').catch((e) => console.error('Geotab lists after connect failed', e));
}

export async function disconnect(companyId: string, p: Provider, deleteData = false) {
  const conn = await loadIntegration(companyId, p).catch(() => null);
  if (conn && ADAPTERS[p].revoke) await ADAPTERS[p].revoke!(ctxFor(companyId, p, conn)).catch(() => {});
  await sql`delete from integrations where "companyId" = ${companyId} and provider = ${p}`;
  hoursCache.delete(`${companyId}:${p}`);
  if (deleteData) {
    await sql`delete from truck_positions where "companyId" = ${companyId} and source = ${p}`;
    await sql`delete from eld_vehicles where "companyId" = ${companyId} and provider = ${p}`;
    await sql`delete from eld_drivers where "companyId" = ${companyId} and provider = ${p}`;
    await sql`update trucks set "eldProvider" = null, "eldVehicleId" = null where "companyId" = ${companyId} and "eldProvider" = ${p}`;
  }
}

function ctxFor(companyId: string, p: Provider, conn: Record<string, any>): Ctx {
  const ctx: Ctx = {
    companyId,
    conn,
    async save(patch) {
      ctx.conn = { ...ctx.conn, ...patch };
      await patchIntegration(companyId, p, patch);
    },
  };
  return ctx;
}

async function connection(companyId: string, p: Provider) {
  const conn = await loadIntegration(companyId, p).catch(() => null);
  return conn && conn.status ? conn : null;
}

async function markBroken(companyId: string, p: Provider, message: string) {
  await patchIntegration(companyId, p, { status: 'broken', lastError: message, brokenAt: new Date().toISOString() });
  hoursCache.delete(`${companyId}:${p}`);
}

// ---------------------------------------------------------------- vehicles and drivers

async function refreshLists(companyId: string, p: Provider, ctx?: Ctx) {
  const conn = ctx?.conn ?? (await connection(companyId, p));
  if (!conn) return;
  const c = ctx ?? ctxFor(companyId, p, conn);
  const a = ADAPTERS[p];
  const [vehicles, drivers] = [await a.vehicles(c), await a.drivers(c)];
  for (const v of vehicles)
    await sql`insert into eld_vehicles ("companyId", provider, "externalId", name, vin) values (${companyId}, ${p}, ${v.externalId}, ${v.name}, ${v.vin?.toUpperCase() || null})
      on conflict ("companyId", provider, "externalId") do update set name = excluded.name, vin = excluded.vin, "seenAt" = now()`;
  for (const d of drivers)
    await sql`insert into eld_drivers ("companyId", provider, "externalId", name) values (${companyId}, ${p}, ${d.externalId}, ${d.name})
      on conflict ("companyId", provider, "externalId") do update set name = excluded.name, "seenAt" = now()`;
  await c.save({ listsAt: new Date().toISOString() });
}

/** "Truck 12", "unit #12", "12" -> "12"; names -> lowercase words. */
const unitKey = (s: string) => String(s ?? '').toLowerCase().replace(/\b(truck|unit|tractor|trk|no)\b/g, '').replace(/[^a-z0-9]/g, '').replace(/^0+(?=\d)/, '');
const nameKey = (s: string) => String(s ?? '').toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');

export async function overview(companyId: string, settings: any) {
  const conns = await Promise.all(PROVIDERS.map(async (p) => ({ p, c: await connection(companyId, p) })));
  const trucks = rows<any>(await sql`select id, unit, vin, "eldProvider", "eldVehicleId" from trucks where "companyId" = ${companyId} and active order by unit`);
  const drivers = rows<any>(await sql`select id, name from users where "companyId" = ${companyId} and role = 'driver' and active order by name`);
  const vehicles = rows<any>(await sql`select provider, "externalId", name, vin from eld_vehicles where "companyId" = ${companyId} order by provider, name`);
  const eldDrivers = rows<any>(await sql`select provider, "externalId", name, "driverId" from eld_drivers where "companyId" = ${companyId} order by provider, name`);
  const linkedTrucks = new Set(trucks.filter((t) => t.eldVehicleId).map((t) => t.id));
  const linkedDrivers = new Set(eldDrivers.filter((d) => d.driverId).map((d) => d.driverId));
  const vOut = vehicles.map((v) => {
    const linked = trucks.find((t) => t.eldProvider === v.provider && t.eldVehicleId === v.externalId);
    let suggestedTruckId: string | null = null, suggestedBy: 'vin' | 'unit' | null = null;
    if (!linked) {
      const free = trucks.filter((t) => !linkedTrucks.has(t.id));
      const byVin = v.vin ? free.find((t) => t.vin && t.vin.toUpperCase() === v.vin.toUpperCase()) : undefined;
      const byUnit = free.find((t) => unitKey(t.unit) && unitKey(t.unit) === unitKey(v.name));
      if (byVin) [suggestedTruckId, suggestedBy] = [byVin.id, 'vin'];
      else if (byUnit) [suggestedTruckId, suggestedBy] = [byUnit.id, 'unit'];
    }
    return { ...v, truckId: linked?.id ?? null, suggestedTruckId, suggestedBy };
  });
  const dOut = eldDrivers.map((d) => {
    const hit = d.driverId ? null : drivers.find((u) => !linkedDrivers.has(u.id) && nameKey(u.name) === nameKey(d.name));
    return { ...d, driverId: d.driverId ?? null, suggestedDriverId: hit?.id ?? null };
  });
  return {
    settings: eldSettingsOut(settings),
    providers: conns.map(({ p, c }) => ({
      provider: p, label: LABEL[p], kind: ADAPTERS[p].kind, available: configured(p),
      connected: !!c, status: c?.status ?? 'off', lastSyncAt: c?.lastSyncAt ?? null, lastError: c?.lastError ?? null,
      ...(p === 'geotab' && c ? { database: c.database, userName: c.userName } : {}),
    })),
    vehicles: vOut,
    drivers: dOut,
    unmatchedVehicles: vOut.filter((v) => !v.truckId).length,
  };
}

export async function applyMatches(companyId: string, b: { vehicles?: any[]; drivers?: any[] }) {
  for (const v of b.vehicles ?? []) {
    const p = String(v.provider) as Provider;
    const ext = String(v.externalId ?? '');
    const [known] = await sql`select 1 from eld_vehicles where "companyId" = ${companyId} and provider = ${p} and "externalId" = ${ext}`;
    if (!known) throw new EldError(422, 'Unknown ELD vehicle.');
    if (v.truckId) {
      const [t] = await sql`select 1 from trucks where id = ${String(v.truckId)} and "companyId" = ${companyId} and active`;
      if (!t) throw new EldError(422, 'Truck not found');
    }
    await sql`update trucks set "eldProvider" = null, "eldVehicleId" = null where "companyId" = ${companyId} and "eldProvider" = ${p} and "eldVehicleId" = ${ext}`;
    if (v.truckId) {
      await sql`update trucks set "eldProvider" = ${p}, "eldVehicleId" = ${ext} where id = ${String(v.truckId)}`;
      await sql`update eld_ifta set "truckId" = ${String(v.truckId)} where "companyId" = ${companyId} and provider = ${p} and "externalVehicleId" = ${ext} and "truckId" is null`;
    }
  }
  for (const d of b.drivers ?? []) {
    const p = String(d.provider);
    if (d.driverId) {
      const [u] = await sql`select 1 from users where id = ${String(d.driverId)} and "companyId" = ${companyId} and role = 'driver'`;
      if (!u) throw new EldError(422, 'Driver not found');
      await sql`update eld_drivers set "driverId" = null where "companyId" = ${companyId} and provider = ${p} and "driverId" = ${String(d.driverId)}`;
    }
    const r = await sql`update eld_drivers set "driverId" = ${d.driverId ? String(d.driverId) : null} where "companyId" = ${companyId} and provider = ${p} and "externalId" = ${String(d.externalId ?? '')} returning 1`;
    if (!r.length) throw new EldError(422, 'Unknown ELD driver.');
  }
  for (const p of PROVIDERS) hoursCache.delete(`${companyId}:${p}`);
}

// ---------------------------------------------------------------- settings

export function eldSettingsOut(settings: any) {
  return { autoDetentionFromEld: settings?.autoDetentionFromEld ?? true, eldRadiusMi: Number(settings?.eldRadiusMi) > 0 ? Number(settings.eldRadiusMi) : 0.5 };
}

/** Settings keys this plan owns, validated. */
export function eldSettings(b: any) {
  const out: Record<string, unknown> = {};
  if ('autoDetentionFromEld' in b) out.autoDetentionFromEld = !!b.autoDetentionFromEld;
  if ('eldRadiusMi' in b) {
    const r = Number(b.eldRadiusMi);
    if (!(r >= 0.1 && r <= 5)) throw new EldError(422, 'Stop radius must be between 0.1 and 5 miles.');
    out.eldRadiusMi = r;
  }
  return out;
}

// ---------------------------------------------------------------- sync

type SyncResult = { positions: number; ignored: number; unmatched: number; loads: number; drafted: number; ifta: number; more?: boolean; error?: string; skipped?: string };

/** One company, every connected provider. Runs from cron every 5 minutes and from "Sync now". */
export async function sync(companyId: string, opts: { full?: boolean } = {}) {
  const out: Partial<Record<Provider, SyncResult>> = {};
  const connected: Provider[] = (await sql`select provider from integrations where "companyId" = ${companyId} and provider in ${sql(PROVIDERS)}`).map((r: any) => r.provider as Provider);
  if (!connected.length) return out;
  // One run at a time per company (advisory lock on a reserved connection).
  const db = await sql.reserve();
  try {
    const [lock] = await db`select pg_try_advisory_lock(hashtext(${`telematics:${companyId}`})) as ok`;
    if (!lock.ok) {
      for (const p of connected) out[p] = { positions: 0, ignored: 0, unmatched: 0, loads: 0, drafted: 0, ifta: 0, skipped: 'already running' };
      return out;
    }
    try {
      for (const p of connected) out[p] = await syncProvider(companyId, p, opts);
      await sql`delete from truck_positions where "companyId" = ${companyId} and at < now() - make_interval(days => ${POSITIONS_KEEP_DAYS})`;
      await sql`delete from eld_ifta where "companyId" = ${companyId} and "keepUntil" is not null and "keepUntil" < now()`;
    } finally {
      await db`select pg_advisory_unlock(hashtext(${`telematics:${companyId}`}))`;
    }
  } finally {
    db.release();
  }
  return out;
}

async function syncProvider(companyId: string, p: Provider, opts: { full?: boolean }): Promise<SyncResult> {
  const res: SyncResult = { positions: 0, ignored: 0, unmatched: 0, loads: 0, drafted: 0, ifta: 0 };
  const conn = await connection(companyId, p);
  if (!conn) return { ...res, skipped: 'not connected' };
  if (conn.status === 'broken') return { ...res, skipped: 'needs reconnect' };
  if (!configured(p)) return { ...res, skipped: 'provider off' };
  const ctx = ctxFor(companyId, p, conn);
  const a = ADAPTERS[p];
  try {
    if (opts.full || !conn.listsAt || Date.now() - Date.parse(conn.listsAt) > LISTS_EVERY_MS) await refreshLists(companyId, p, ctx);
    const trucks = new Map<string, string>(
      (await sql`select id, "eldVehicleId" from trucks where "companyId" = ${companyId} and "eldProvider" = ${p} and "eldVehicleId" is not null`).map((t: any) => [t.eldVehicleId, t.id]),
    );
    const touched = new Map<string, { min: number; max: number }>();
    const r = await a.positions(ctx, async (batch) => {
      const s = await storePositions(companyId, p, batch, trucks, touched);
      res.positions += s.stored;
      res.ignored += s.personal;
      res.unmatched += s.unmatched;
    });
    if (r.more) res.more = true;
    // Track plan: an ELD connected only for the truck map (truck_tracking without "eld") stores positions, nothing more.
    const fullEld = !env.billingEnforce || (await allows(companyId, 'eld'));
    if (fullEld) {
      const d = await processTrucks(companyId, touched);
      res.loads = d.loads;
      res.drafted = d.drafted;
      if (opts.full || !conn.iftaAt || Date.now() - Date.parse(conn.iftaAt) > IFTA_EVERY_MS) res.ifta = await syncIfta(companyId, p, a, ctx, trucks);
    }
    await ctx.save({ lastSyncAt: new Date().toISOString(), lastError: null });
  } catch (e) {
    if (e instanceof EldAuthError) {
      await markBroken(companyId, p, e.message);
      return { ...res, error: e.message };
    }
    const msg = (e as Error).message || 'Sync failed';
    await patchIntegration(companyId, p, { lastError: msg, lastErrorAt: new Date().toISOString() });
    return { ...res, error: msg };
  }
  return res;
}

async function storePositions(companyId: string, p: Provider, batch: Position[], trucks: Map<string, string>, touched: Map<string, { min: number; max: number }>) {
  let personal = 0, unmatched = 0;
  const vals: Record<string, unknown>[] = [];
  for (const x of batch) {
    // Personal conveyance and off-duty positions are never stored (privacy, and they can't prove detention).
    if (x.personal) { personal++; continue; }
    const truckId = trucks.get(x.vehicleId);
    // Data for a vendor vehicle that isn't matched to a truck is ignored.
    if (!truckId) { unmatched++; continue; }
    const t = Date.parse(x.at);
    if (!Number.isFinite(t) || !Number.isFinite(x.lat) || !Number.isFinite(x.lng)) continue;
    vals.push({ companyId, truckId, at: new Date(t).toISOString(), slot: Math.floor(t / SLOT_MS), lat: x.lat, lng: x.lng, odometerMi: x.odometerMi ?? null, source: p });
    const w = touched.get(truckId) ?? { min: t, max: t };
    touched.set(truckId, { min: Math.min(w.min, t), max: Math.max(w.max, t) });
  }
  let stored = 0;
  for (let i = 0; i < vals.length; i += 500) {
    // Replays (same time, or same 5-minute slot) are dropped: thinned to one point per slot.
    const r = await sql`insert into truck_positions ${sql(vals.slice(i, i + 500))} on conflict do nothing returning 1`;
    stored += r.length;
  }
  return { stored, personal, unmatched };
}

// ---------------------------------------------------------------- stop events and detention

async function processTrucks(companyId: string, touched: Map<string, { min: number; max: number }>) {
  let loads = 0, drafted = 0;
  if (!touched.size) return { loads, drafted };
  const [co] = await sql`select settings from companies where id = ${companyId}`;
  const settings = (typeof co?.settings === 'string' ? JSON.parse(co.settings) : co?.settings) ?? {};
  for (const [truckId, w] of touched) {
    const ls = rows<any>(await sql`select * from loads where "companyId" = ${companyId} and "truckId" = ${truckId} and status <> 'cancelled'
      and "pickupAt" - interval '1 day' <= ${new Date(w.max).toISOString()} and coalesce("deliveredAt", "deliveryAt") + interval '2 days' >= ${new Date(w.min).toISOString()}`);
    for (const l of ls) {
      const r = await processLoad(companyId, l, settings);
      loads++;
      drafted += r.drafted;
    }
  }
  return { loads, drafted };
}

const stopCities = (l: any): string[] => [l.pickupCity, ...((Array.isArray(l.stops) ? l.stops : []) as any[]).map((s) => s.city), l.deliveryCity].map((c) => String(c ?? '').trim());

/** Recompute ELD arrive/depart events for a load from the stored positions, then draft detention where due. */
export async function processLoad(companyId: string, l: any, settings: any) {
  const cities = stopCities(l);
  const placed: StopPoint[] = [];
  for (let i = 0; i < cities.length; i++) {
    const ll = cities[i] ? await placeFor(companyId, cities[i]) : null;
    if (ll) placed.push({ index: i, ...ll });
  }
  const from = new Date(Date.parse(l.pickupAt) - 12 * H).toISOString();
  const to = new Date(Date.parse(l.deliveredAt ?? l.deliveryAt) + 36 * H).toISOString();
  const pts = rows<any>(await sql`select at, lat, lng from truck_positions where "truckId" = ${l.truckId} and at between ${from} and ${to} order by at`);
  const { eldRadiusMi } = eldSettingsOut(settings);
  const events = detectStopEvents(pts.map((x) => ({ at: x.at, lat: Number(x.lat), lng: Number(x.lng) })), placed, { radiusMi: eldRadiusMi });
  await sql.begin(async (tx) => {
    await tx`delete from stop_events where "loadId" = ${l.id} and source = 'eld'`;
    for (const e of events)
      await tx`insert into stop_events (id, "companyId", "loadId", "stopIndex", kind, at, source, "truckId", evidence)
        values (${id('se')}, ${companyId}, ${l.id}, ${e.stopIndex}, ${e.kind}, ${e.at}, 'eld', ${l.truckId}, ${e.evidence}::jsonb)`;
  });
  let drafted = 0;
  const auto = eldSettingsOut(settings).autoDetentionFromEld && (!env.billingEnforce || (await allows(companyId, 'gps_detention')));
  if (!auto) return { drafted };
  // The broker's detention terms (free time, rate, increment, cap) when it has them, else the company's rule.
  const rule = await ruleForLoad(l, settings);
  for (const s of placed) {
    const arr = events.find((e) => e.stopIndex === s.index && e.kind === 'arrive');
    const dep = events.find((e) => e.stopIndex === s.index && e.kind === 'depart');
    if (!arr || !dep) continue;
    const priced = priceDetention({ arrivedAt: arr.at, departedAt: dep.at }, rule);
    if (!(priced.quantity > 0)) continue;
    const city = cities[s.index];
    // A driver-reported detention for this stop (no stop given = the delivery) is shown beside the ELD times: no second extra.
    const [dup] = await sql`select 1 from accessorials where "loadId" = ${l.id} and type = 'detention' and (
        (source = 'eld' and "stopIndex" = ${s.index})
        or (coalesce(source, '') <> 'eld' and (lower("stopCity") = lower(${city}) or (coalesce("stopCity", '') = '' and ${s.index === cities.length - 1})))) limit 1`;
    if (dup) continue;
    await sql`insert into accessorials (id, "companyId", "loadId", type, "arrivedAt", "departedAt", "stopCity", note, status, unit, quantity, "customerRate", "driverRate", "billCustomer", "payDriver", source, "stopIndex")
      values (${id('a')}, ${companyId}, ${l.id}, 'detention', ${arr.at}, ${dep.at}, ${city}, ${'From ELD: truck arrival and departure at the stop.'}, 'pending',
              ${priced.unit}, ${priced.quantity}, ${priced.customerRate}, ${priced.driverRate}, ${priced.billCustomer}, ${priced.payDriver}, 'eld', ${s.index})`;
    drafted++;
  }
  return { drafted };
}

// ---------------------------------------------------------------- what the office sees

async function nearPlace(lat: number, lng: number) {
  const cand = await sql`select key, label, lat, lng from places where lat between ${lat - 1} and ${lat + 1} and lng between ${lng - 1.3} and ${lng + 1.3} limit 500`;
  let best: { name: string; d: number } | null = null;
  for (const c of cand) {
    const d = distMi({ lat, lng }, { lat: Number(c.lat), lng: Number(c.lng) });
    if (d <= 60 && (!best || d < best.d)) best = { name: String(c.label || c.key).replace(/,\s*(United States|USA)$/i, ''), d };
  }
  return best?.name ?? null;
}

async function lastPosition(truckId: string) {
  const [p] = await sql`select at, lat, lng, source from truck_positions where "truckId" = ${truckId} order by at desc limit 1`;
  return p ? row<any>(p) : null;
}

/** Where the truck on the load is, how old that is, and how far to the next stop (straight line). */
async function positionFor(companyId: string, l: any, events: any[]) {
  if (!l.truckId) return null;
  const p = await lastPosition(l.truckId);
  if (!p) return null;
  const cities = stopCities(l);
  const departed = new Set(events.filter((e) => e.kind === 'depart').map((e) => e.stopIndex));
  const arrivedOnly = events.find((e) => e.kind === 'arrive' && !departed.has(e.stopIndex));
  const nextIndex = arrivedOnly ? arrivedOnly.stopIndex : cities.findIndex((_, i) => !departed.has(i) && !events.some((e) => e.stopIndex === i));
  let milesToNext: number | null = null;
  if (nextIndex >= 0) {
    const ll = await placeFor(companyId, cities[nextIndex]);
    if (ll) milesToNext = Math.round(distMi({ lat: Number(p.lat), lng: Number(p.lng) }, ll));
  }
  const ageMin = Math.max(0, Math.round((Date.now() - Date.parse(p.at)) / 60000));
  return {
    at: p.at, ageMin, stale: ageMin > 60, lat: Number(p.lat), lng: Number(p.lng), source: p.source,
    near: await nearPlace(Number(p.lat), Number(p.lng)),
    nextStop: nextIndex >= 0 ? { index: nextIndex, city: cities[nextIndex], kind: nextIndex === 0 ? 'pickup' : nextIndex === cities.length - 1 ? 'delivery' : 'stop', atStop: !!arrivedOnly } : null,
    milesToNext,
  };
}

/** Load detail: truck position, and ELD vs driver times per stop. */
export async function loadView(companyId: string, loadId: string) {
  const [lr] = await sql`select * from loads where id = ${loadId} and "companyId" = ${companyId}`;
  if (!lr) throw new EldError(404, 'Load not found');
  const l = row<any>(lr);
  const events = rows<any>(await sql`select "stopIndex", kind, at, source, evidence from stop_events where "loadId" = ${loadId} order by at`);
  const accs = rows<any>(await sql`select id, status, "arrivedAt", "departedAt", "stopCity", source, "stopIndex", quantity from accessorials where "loadId" = ${loadId} and type = 'detention'`);
  const cities = stopCities(l);
  const unplaced: string[] = [];
  const stops = [];
  for (let i = 0; i < cities.length; i++) {
    const placed = !!(cities[i] && (await placeFor(companyId, cities[i])));
    if (!placed && cities[i]) unplaced.push(cities[i]);
    const ev = (kind: string) => events.find((e) => e.stopIndex === i && e.kind === kind && e.source === 'eld')?.at ?? null;
    const driver = accs.find((a) => a.source !== 'eld' && (a.stopCity ? a.stopCity.toLowerCase() === cities[i].toLowerCase() : i === cities.length - 1));
    const eldExtra = accs.find((a) => a.source === 'eld' && a.stopIndex === i);
    stops.push({
      index: i, city: cities[i], kind: i === 0 ? 'pickup' : i === cities.length - 1 ? 'delivery' : 'stop', placed,
      eld: { arrivedAt: ev('arrive'), departedAt: ev('depart') },
      driver: driver ? { arrivedAt: driver.arrivedAt ?? null, departedAt: driver.departedAt ?? null, accessorialId: driver.id, status: driver.status } : null,
      eldExtra: eldExtra ? { accessorialId: eldExtra.id, status: eldExtra.status, quantity: eldExtra.quantity } : null,
    });
  }
  const [truck] = l.truckId ? await sql`select id, unit, "eldProvider" from trucks where id = ${l.truckId}` : [];
  const connected = (await sql`select 1 from integrations where "companyId" = ${companyId} and provider in ${sql(PROVIDERS)} limit 1`).length > 0;
  return {
    connected,
    truck: truck ? { id: truck.id, unit: truck.unit, linked: !!truck.eldProvider } : null,
    position: await positionFor(companyId, l, events.filter((e) => e.source === 'eld')),
    stops,
    note: unplaced.length ? `Couldn't place ${unplaced.join(', ')} on the map. Detention there uses the driver's times.` : null,
  };
}

/** Today: the truck on each active load, last seen where and when. */
export async function activePositions(companyId: string) {
  const ls = rows<any>(await sql`select l.*, t.unit from loads l join trucks t on t.id = l."truckId"
    where l."companyId" = ${companyId} and l.status in ('booked', 'in_transit') and l."pickupAt" < now() + interval '1 day' order by l."pickupAt"`);
  const out = [];
  for (const l of ls) {
    const events = rows<any>(await sql`select "stopIndex", kind, at from stop_events where "loadId" = ${l.id} and source = 'eld'`);
    const pos = await positionFor(companyId, l, events);
    if (pos) out.push({ loadId: l.id, loadNumber: l.loadNumber, truckId: l.truckId, unit: l.unit, ...pos });
  }
  return out;
}

// ---------------------------------------------------------------- hours left

const hoursCache = new Map<string, { at: number; clocks: Clock[] }>();

/** Drive, shift and cycle minutes left for matched drivers. Unmatched drivers are left out (not zero). Never throws. */
export async function hoursLeft(companyId: string, driverIds?: string[]) {
  const out: { driverId: string; driveMin: number | null; shiftMin: number | null; cycleMin: number | null; asOf: string; provider: Provider }[] = [];
  let error: string | null = null;
  for (const p of PROVIDERS) {
    const conn = await connection(companyId, p);
    if (!conn || conn.status !== 'connected' || !configured(p)) continue;
    const key = `${companyId}:${p}`;
    let hit = hoursCache.get(key);
    if (!hit || Date.now() - hit.at > HOURS_CACHE_MS) {
      try {
        hit = { at: Date.now(), clocks: await ADAPTERS[p].hours(ctxFor(companyId, p, conn)) };
        hoursCache.set(key, hit);
      } catch (e) {
        if (e instanceof EldAuthError) await markBroken(companyId, p, e.message).catch(() => {});
        error = `Hours from ${LABEL[p]} are not available right now.`;
        continue;
      }
    }
    const links = new Map<string, string>((await sql`select "externalId", "driverId" from eld_drivers where "companyId" = ${companyId} and provider = ${p} and "driverId" is not null`).map((r: any) => [r.externalId, r.driverId]));
    for (const c of hit.clocks) {
      const driverId = links.get(c.externalDriverId);
      if (!driverId || (driverIds && !driverIds.includes(driverId)) || out.some((o) => o.driverId === driverId)) continue;
      out.push({ driverId, driveMin: c.driveMin, shiftMin: c.shiftMin, cycleMin: c.cycleMin, asOf: c.asOf, provider: p });
    }
  }
  return { hours: out, error };
}

// ---------------------------------------------------------------- IFTA

const dayStr = (d: Date) => d.toISOString().slice(0, 10);

async function syncIfta(companyId: string, p: Provider, a: Adapter, ctx: Ctx, trucks: Map<string, string>) {
  const now = new Date();
  const qStart = new Date(Date.UTC(now.getUTCFullYear(), Math.floor(now.getUTCMonth() / 3) * 3, 1));
  const [m] = await sql`select min("periodStart") as d from eld_ifta where "companyId" = ${companyId} and provider = ${p} and "mayChange"`;
  // First run: this quarter so far. After that: everything that may still change, and the last 72 hours.
  let from = ctx.conn.iftaAt ? new Date(now.getTime() - 72 * H) : qStart;
  if (m?.d) from = new Date(Math.min(from.getTime(), new Date(m.d).getTime()));
  from = a.alignFrom(from);
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const got = await a.ifta(ctx, from, to);
  const changeAfter = dayStr(new Date(now.getTime() - 72 * H));
  await sql.begin(async (tx) => {
    await tx`delete from eld_ifta where "companyId" = ${companyId} and provider = ${p} and "periodStart" >= ${dayStr(from)} and "keepUntil" is null`;
    for (const r of got) {
      await tx`insert into eld_ifta (id, "companyId", provider, "externalVehicleId", "truckId", jurisdiction, "periodStart", "periodEnd", miles, "taxableMiles", ref, raw, "mayChange")
        values (${id('ifta')}, ${companyId}, ${p}, ${r.vehicleId}, ${trucks.get(r.vehicleId) ?? null}, ${r.jurisdiction}, ${r.periodStart}, ${r.periodEnd}, ${r.miles}, ${r.taxableMiles ?? null}, ${r.ref}, ${(r.raw ?? null) as any}::jsonb, ${r.periodEnd >= changeAfter})
        on conflict ("companyId", provider, "externalVehicleId", jurisdiction, "periodStart", "periodEnd", ref) do update
          set miles = excluded.miles, "taxableMiles" = excluded."taxableMiles", raw = excluded.raw, "mayChange" = excluded."mayChange", "fetchedAt" = now(), "truckId" = coalesce(eld_ifta."truckId", excluded."truckId")`;
    }
  });
  await ctx.save({ iftaAt: now.toISOString() });
  return got.length;
}

/**
 * For plan 12: a truck's miles by jurisdiction for [from, to) (dates), per source. Both sources are kept when the
 * fleet changed ELD vendor mid-quarter. refs are the stored row ids (the vendor rows, unedited).
 */
export async function jurisdictionMiles(companyId: string, truckId: string, from: string, to: string) {
  const rs = rows<any>(await sql`select id, provider, jurisdiction, miles, "taxableMiles", "mayChange" from eld_ifta
    where "companyId" = ${companyId} and "truckId" = ${truckId} and "periodStart" >= ${from} and "periodEnd" < ${to} order by jurisdiction, provider`);
  const by = new Map<string, { jurisdiction: string; miles: number; taxableMiles: number | null; source: string; mayChange: boolean; refs: string[] }>();
  for (const r of rs) {
    const k = `${r.jurisdiction}|${r.provider}`;
    const g = by.get(k) ?? { jurisdiction: r.jurisdiction, miles: 0, taxableMiles: null as number | null, source: r.provider, mayChange: false, refs: [] as string[] };
    g.miles += Number(r.miles);
    if (r.taxableMiles !== undefined && r.taxableMiles !== null) g.taxableMiles = (g.taxableMiles ?? 0) + Number(r.taxableMiles);
    g.mayChange ||= !!r.mayChange;
    g.refs.push(r.id);
    by.set(k, g);
  }
  return [...by.values()].map((g) => ({ ...g, miles: Math.round(g.miles * 10) / 10, taxableMiles: g.taxableMiles === null ? null : Math.round(g.taxableMiles * 10) / 10 }));
}

/** Plan 12 calls this when a quarter is filed: rows are kept at least 4 years after filing (IFTA P510). */
export async function markIftaFiled(companyId: string, from: string, to: string, filedAt = new Date()) {
  const keep = new Date(Date.UTC(filedAt.getUTCFullYear() + 4, filedAt.getUTCMonth(), filedAt.getUTCDate() + 1));
  const r = await sql`update eld_ifta set "keepUntil" = greatest(coalesce("keepUntil", ${dayStr(keep)}::date), ${dayStr(keep)}::date)
    where "companyId" = ${companyId} and "periodStart" >= ${from} and "periodEnd" < ${to} returning 1`;
  return { rows: r.length, keepUntil: dayStr(keep) };
}

/** Short status for settings and the driver app: which ELDs are connected (no secrets). */
export async function eldBrief(companyId: string) {
  const rs = await sql`select provider from integrations where "companyId" = ${companyId} and provider in ${sql(PROVIDERS)}`;
  return { connected: rs.map((r: any) => r.provider as Provider) as Provider[], available: PROVIDERS.filter((p) => configured(p)) };
}

export const telematicsStatus = () => Object.fromEntries(PROVIDERS.map((p) => [p, configured(p)])) as Record<Provider, boolean>;
