// HTTP for plan 11 (truck miles and rate per mile) and the shared trucks records.
// Registered from routes.ts with registerMileage(app); load create / edit call the hooks below.
import { plainCell } from './csv';
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { id, row, rows, sql } from './db';
import { MileageError, autoMilesOn, mileageStatus, quote, requireMileage, routeLoad } from './mileage';
import { isTonu, rpm, type RpmExtra } from './rpm';
import { fileUrl, putFile } from './storage';
import { DEFAULT_PROFILE, TruckError, assignDriver, cleanProfile, companyProfile, createTruck, currentTruckId, listTrucks, truckById, updateTruck } from './trucks';

const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v));

// ---------------------------------------------------------------- hooks for loads

/** New load: miles the office typed or the rate con gave. Typed miles are locked; rate con miles are kept as agreed. */
export function milesOnCreate(b: any) {
  const m = Number(b.miles);
  if (!(m > 0)) return { miles: null, milesSource: null, rateConMiles: null, milesLocked: false };
  const miles = Math.round(m);
  const src = b.milesSource === 'rate_con' ? 'rate_con' : 'typed';
  return { miles, milesSource: src, rateConMiles: src === 'rate_con' ? miles : null, milesLocked: src === 'typed' };
}

/** Office edit of a load's miles: type them, clear them (back to routed), or pick routed / rate con miles. */
export async function milesOnPatch(load: any, b: any): Promise<Record<string, unknown>> {
  const touches = 'miles' in b || 'milesSource' in b;
  if (!touches) return {};
  const [inv] = await sql`select 1 from invoices where "loadId" = ${load.id} and status not in ('draft', 'void') limit 1`;
  if (inv) throw new MileageError(422, 'Miles are fixed once the invoice is exported or sent.');
  if (!('miles' in b) || (b.miles === load.miles && b.milesSource && b.milesSource !== load.milesSource)) {
    if (b.milesSource === 'here' || b.milesSource === 'routed')
      return { miles: load.routedMiles ?? null, milesSource: load.routedMiles != null ? (String(load.routeVersion ?? '').startsWith('fake') ? 'fake' : 'here') : null, milesLocked: false };
    if (b.milesSource === 'rate_con') {
      if (!load.rateConMiles) throw new MileageError(422, 'This load has no rate con miles.');
      return { miles: load.rateConMiles, milesSource: 'rate_con', milesLocked: false };
    }
    if (!('miles' in b)) return {};
  }
  const v = b.miles;
  if (v === null || v === '' || Number(v) === 0) return { miles: null, milesSource: null, milesLocked: false };
  const n = Math.round(Number(v));
  if (!(n > 0) || n > 20000) throw new MileageError(422, 'Miles must be a number between 1 and 20,000.');
  if (n === load.miles && !b.milesSource) return {};
  const src = b.milesSource === 'rate_con' ? 'rate_con' : 'typed';
  return { miles: n, milesSource: src, milesLocked: src === 'typed', rateConMiles: src === 'rate_con' ? n : (load.rateConMiles ?? null) };
}

/** The truck a load runs on: given (checked), or the driver's current truck. */
export async function truckForLoad(companyId: string, b: any, driverId: string | null | undefined): Promise<string | null> {
  if (b.truckId !== undefined && b.truckId !== null && b.truckId !== '') {
    const t = await truckById(companyId, String(b.truckId));
    if (!t || !t.active) throw new MileageError(422, 'Truck not found');
    return t.id;
  }
  if (b.truckId === null || b.truckId === '') return null;
  return currentTruckId(companyId, driverId);
}

/** Fields that change the route or the empty miles. */
export const ROUTE_KEYS = ['pickupCity', 'deliveryCity', 'stops', 'driverId', 'coDriverId', 'truckId', 'pickupAt', 'miles', 'milesSource'];

/** After a load is saved: work out miles within the time budget. Never fails the save. */
export async function afterLoadSaved(companyId: string, loadId: string) {
  try {
    await routeLoad(companyId, loadId);
  } catch (e) {
    console.error('Mileage: routing failed', e);
  }
}

/** Fields a driver may see: miles, never the rate or where the miles came from. */
export const OFFICE_ONLY_LOAD_FIELDS = ['rate', 'fuelSurcharge', 'invoiceId', 'rateConMiles', 'routedMiles', 'deadheadMiles', 'deadheadFrom', 'routedAt', 'routeVersion', 'routeHash', 'milesNote', 'milesLocked', 'milesSource'] as const;
export const driverLoad = (l: Record<string, unknown>) => {
  const out = { ...l };
  for (const k of OFFICE_ONLY_LOAD_FIELDS) delete out[k];
  return out;
};

/** Settings keys this plan owns. Returns the validated values to merge into company settings. */
export function mileageSettings(b: any) {
  const out: Record<string, unknown> = {};
  if ('truckProfile' in b) out.truckProfile = cleanProfile(b.truckProfile);
  if ('autoMiles' in b) out.autoMiles = !!b.autoMiles;
  if ('deadheadHours' in b) {
    const h = Number(b.deadheadHours);
    if (!Number.isInteger(h) || h < 1 || h > 336) throw new MileageError(422, 'Empty-miles lookback must be 1 to 336 hours.');
    out.deadheadHours = h;
  }
  return out;
}

/** What settings shows for mileage. */
export async function mileageSettingsOut(companyId: string, settings: any) {
  const { profile, defaults } = companyProfile(settings);
  return {
    truckProfile: profile,
    truckProfileDefaults: defaults,
    autoMiles: await autoMilesOn(companyId, settings),
    autoMilesSetting: settings?.autoMiles ?? companyId !== 'co_demo',
    deadheadHours: Number(settings?.deadheadHours) > 0 ? Number(settings.deadheadHours) : 72,
  };
}

// ---------------------------------------------------------------- report

async function milesReport(companyId: string, from: string, to: string, group: 'truck' | 'driver' | 'broker') {
  const loads = rows<any>(await sql`select l.id, l."loadNumber", l."pickupAt", l."pickupCity", l."deliveryCity", l.rate, l.miles, l."deadheadMiles", l."milesSource", l.status,
      l."truckId", l."driverId", l."brokerId", t.unit as "truckUnit", u.name as "driverName", b.name as "brokerName"
    from loads l left join trucks t on t.id = l."truckId" left join users u on u.id = l."driverId" left join brokers b on b.id = l."brokerId"
    where l."companyId" = ${companyId} and l."pickupAt" >= ${from} and l."pickupAt" < ${to} order by l."pickupAt"`);
  const ids = loads.map((l) => l.id);
  const accs = ids.length ? rows<RpmExtra & { loadId: string }>(await sql`select "loadId", type, status, "billCustomer", quantity, "customerRate" from accessorials where "loadId" in ${sql(ids)}`) : [];
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const blank = () => ({ loads: 0, revenue: 0, extras: 0, loadedMiles: 0, emptyMiles: 0, revenueWithMiles: 0, extrasWithMiles: 0, missingMiles: 0, excluded: 0 });
  const groups = new Map<string, { key: string; label: string } & ReturnType<typeof blank>>();
  const total = blank();
  const items: any[] = [];
  for (const l of loads) {
    const ex = accs.filter((a) => a.loadId === l.id);
    // TONU and cancelled loads didn't move: left out of miles and RPM. A team load is one load (main driver).
    const excluded = isTonu(ex) || l.status === 'cancelled';
    const r = rpm(l, ex);
    const key = group === 'truck' ? l.truckId ?? '' : group === 'driver' ? l.driverId ?? '' : l.brokerId ?? '';
    const label = group === 'truck' ? l.truckUnit ?? 'No truck' : group === 'driver' ? l.driverName ?? 'No driver' : l.brokerName ?? 'No broker';
    const g = groups.get(key) ?? { key, label, ...blank() };
    for (const acc of [g, total]) {
      if (excluded) { acc.excluded++; continue; }
      acc.loads++;
      acc.revenue += l.rate;
      acc.extras += r.billableExtras;
      if (l.miles > 0) {
        acc.loadedMiles += l.miles;
        acc.emptyMiles += l.deadheadMiles ?? 0;
        acc.revenueWithMiles += l.rate;
        acc.extrasWithMiles += r.billableExtras;
      } else acc.missingMiles++;
    }
    groups.set(key, g);
    items.push({ ...l, extras: r.billableExtras, rpm: excluded ? null : r.loaded, allInRpm: excluded ? null : r.allIn, excluded });
  }
  const finish = (g: ReturnType<typeof blank> & Record<string, unknown>) => {
    const all = g.loadedMiles + g.emptyMiles;
    const { revenueWithMiles, extrasWithMiles, ...rest } = g;
    return {
      ...rest,
      revenue: r2(g.revenue), extras: r2(g.extras),
      emptyPct: all ? Math.round((g.emptyMiles / all) * 1000) / 10 : null,
      rpm: g.loadedMiles ? r2(revenueWithMiles / g.loadedMiles) : null,
      allInRpm: all ? r2((revenueWithMiles + extrasWithMiles) / all) : null,
    };
  };
  return { from, to, group, groups: [...groups.values()].map(finish).sort((a, b) => b.revenue - a.revenue), total: finish(total), loads: items };
}

const csvCell = (v: unknown) => {
  const s = plainCell(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function milesCsv(rep: Awaited<ReturnType<typeof milesReport>>) {
  const head = ['Load', 'Pickup date', 'From', 'To', 'Truck', 'Driver', 'Broker', 'Rate', 'Extras', 'Loaded miles', 'Empty miles', 'Miles from', 'RPM', 'All-in RPM', 'Note'];
  const SRC: Record<string, string> = { here: 'HERE truck route', fake: 'Estimate', rate_con: 'Rate con', typed: 'Typed', pcmiler: 'PC*MILER' };
  const lines: unknown[][] = [head];
  for (const l of rep.loads)
    lines.push([l.loadNumber, String(l.pickupAt).slice(0, 10), l.pickupCity, l.deliveryCity, l.truckUnit ?? '', l.driverName ?? '', l.brokerName ?? '', l.rate.toFixed(2), l.extras.toFixed(2),
      l.miles ?? '', l.deadheadMiles ?? '', SRC[l.milesSource] ?? '', l.rpm?.toFixed(2) ?? '', l.allInRpm?.toFixed(2) ?? '', l.excluded ? 'TONU / cancelled: not in totals' : l.miles ? '' : 'No miles']);
  const t = rep.total;
  lines.push(['Total', '', '', '', '', '', '', t.revenue.toFixed(2), t.extras.toFixed(2), t.loadedMiles, t.emptyMiles, '', t.rpm?.toFixed(2) ?? '', t.allInRpm?.toFixed(2) ?? '', `${t.loads} loads`]);
  // BOM + CRLF so Excel opens it straight away.
  return '﻿' + lines.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function range(q: (k: string) => string | undefined) {
  const to = isDate(q('to')) ? q('to')! : new Date().toISOString();
  const from = isDate(q('from')) ? q('from')! : new Date(Date.parse(to) - 7 * 864e5).toISOString();
  const g = q('group');
  return { from, to, group: (g === 'driver' || g === 'broker' ? g : 'truck') as 'truck' | 'driver' | 'broker' };
}

// ---------------------------------------------------------------- routes

export function registerMileage(app: Hono<Env>) {
  /** Book a load: miles, empty miles and RPM before saving. Call again as the rate is typed (cached: no new map calls). */
  app.post('/mileage/quote', officeOnly, async (c) => {
    const s = c.get('session');
    await requireMileage(s.companyId);
    const b = await c.req.json<any>();
    if (b.driverId) {
      const [u] = await sql`select 1 from users where id = ${String(b.driverId)} and "companyId" = ${s.companyId}`;
      if (!u) return c.json({ error: 'Driver not found' }, 422);
    }
    if (b.truckId) {
      const t = await truckById(s.companyId, String(b.truckId));
      if (!t) return c.json({ error: 'Truck not found' }, 422);
    }
    const stops = Array.isArray(b.stops) ? b.stops.filter((x: any) => typeof x?.city === 'string' && x.city.trim()).slice(0, 10) : [];
    return c.json(await quote(s.companyId, {
      pickupCity: String(b.pickupCity ?? ''), deliveryCity: String(b.deliveryCity ?? ''), stops,
      pickupAt: isDate(b.pickupAt) ? b.pickupAt : undefined, driverId: b.driverId || null, truckId: b.truckId || null,
      rate: Number(b.rate) || 0, miles: b.miles, milesSource: b.milesSource,
    }));
  });

  /** "Retry miles" on a load. */
  app.post('/loads/:id/miles', officeOnly, async (c) => {
    const s = c.get('session');
    await requireMileage(s.companyId);
    const lid = c.req.param('id')!;
    const [l] = await sql`select id from loads where id = ${lid} and "companyId" = ${s.companyId}`;
    if (!l) return c.json({ error: 'Load not found' }, 404);
    const r = await routeLoad(s.companyId, lid, { force: true });
    if ('skipped' in r && r.skipped === 'off') return c.json({ error: 'Truck miles are off. Turn them on in Settings, or type the miles.' }, 422);
    if ('skipped' in r && r.skipped === 'invoiced') return c.json({ error: 'Miles are fixed once the invoice is exported or sent.' }, 409);
    const [out] = await sql`select * from loads where id = ${lid}`;
    return c.json(row(out));
  });

  app.get('/reports/miles', officeOnly, async (c) => {
    const s = c.get('session');
    await requireMileage(s.companyId);
    const r = range((k) => c.req.query(k));
    return c.json(await milesReport(s.companyId, r.from, r.to, r.group));
  });

  /** CSV for the accountant: one row per load and a totals row. Returns a link, like packet exports. */
  app.get('/reports/miles/csv', officeOnly, async (c) => {
    const s = c.get('session');
    await requireMileage(s.companyId);
    const r = range((k) => c.req.query(k));
    const csv = milesCsv(await milesReport(s.companyId, r.from, r.to, r.group));
    const key = `${s.companyId}/reports/${id('miles')}.csv`;
    await putFile(key, new TextEncoder().encode(csv), 'text/csv; charset=utf-8');
    return c.json({ url: fileUrl(key), from: r.from, to: r.to });
  });

  // ---- trucks (shared records; not a paid feature)
  app.get('/trucks', officeOnly, async (c) => c.json({ trucks: await listTrucks(c.get('session').companyId), defaultProfile: DEFAULT_PROFILE }));
  app.post('/trucks', officeOnly, async (c) => {
    const s = c.get('session');
    const b = await c.req.json<any>();
    if (b.driverId) {
      const [u] = await sql`select 1 from users where id = ${String(b.driverId)} and "companyId" = ${s.companyId} and active`;
      if (!u) return c.json({ error: 'Driver not found' }, 422);
    }
    return c.json(await createTruck(s.companyId, b), 201);
  });
  app.patch('/trucks/:id', officeOnly, async (c) => c.json(await updateTruck(c.get('session').companyId, c.req.param('id')!, await c.req.json<any>())));
  /** Put a driver on a truck from today (truckId null = no truck). */
  app.post('/trucks/assign', officeOnly, async (c) => {
    const s = c.get('session');
    const b = await c.req.json<{ driverId: string; truckId: string | null }>();
    const [u] = await sql`select 1 from users where id = ${String(b.driverId)} and "companyId" = ${s.companyId}`;
    if (!u) return c.json({ error: 'Driver not found' }, 422);
    await assignDriver(s.companyId, b.driverId, b.truckId || null);
    return c.json({ trucks: await listTrucks(s.companyId) });
  });
}

export { mileageStatus };

/** For routes.ts onError: plain-message errors from this plan's modules. */
export const mileageErrorStatus = (err: unknown) => (err instanceof MileageError || err instanceof TruckError ? err.status : null);
