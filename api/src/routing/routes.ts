// HTTP for route optimization. Registered from routes.ts: registerRouting(app, { request }) and registerRoutingPublic(api).
// Everything is office only and behind the route_optimization plan feature (except the signed map link).
import { plainCell } from '../csv';
import type { Hono } from 'hono';
import { officeOnly, type Env } from '../auth';
import { json, row, rows, sql, setFields } from '../db';
import { geocodeAddress, ProviderDown } from '../mileage';
import { PlanError, requireFeature, trackingOnly } from '../plans';
import { env } from '../env';
import { escapeHtml } from '../outbound';
import { fileUrl, putFile } from '../storage';
import { profileFor } from '../trucks';
import { cleanRoutingSettings, routingSettings, routingStatus, RoutingError } from './config';
import { fuelPriceFor, routeOptions } from './cost';
import { commitPlan, dayView, getPlan, parseStopsCsv, planDay, type Caller } from './day';
import { okMapSig, routeMapPng, routeMapSvg, routeMapUrl, ROUTE_COLORS, type MapRoute } from './map';
import { travelMatrix } from './matrix';
import { loadStops } from './places';
import { costRates, previewStopOrder, stopOrderPatch } from './stop-order';

export const FEATURE = 'route_optimization';

/** For the API's error handler: RoutingError → status and body. */
export function routingErrorOf(err: unknown) {
  if (err instanceof RoutingError) return { status: err.status, body: { error: err.message, ...err.detail } };
  return null;
}

async function settingsOf(companyId: string) {
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  return (typeof c?.settings === 'string' ? JSON.parse(c.settings) : c?.settings) ?? {};
}

/** Track plan: no loads. Planning from addresses is fine; anything load-based is part of the full office. */
async function noLoadsOnTrack(companyId: string, what: string) {
  if (env.billingEnforce && (await trackingOnly(companyId)))
    throw new PlanError(402, `Upgrade to Fleet to ${what}. Track plans routes from addresses; you can export them.`, { upgrade: true, feature: 'full_office' });
}

const csvCell = (v: unknown) => { const t = plainCell(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };

/** A planned day as a CSV (one row per stop) and a printable list per truck (one page each). */
function planExports(plan: any) {
  const tz = plan.timeZone || 'America/Chicago';
  const time = (iso?: string | null) => (iso ? new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz }) : '');
  const head = ['day', 'truck', 'driver', 'stop', 'kind', 'name', 'address', 'city', 'eta', 'window_start', 'window_end', 'lat', 'lng', 'route_miles', 'route_drive_min', 'route_cost'];
  const out = [head.join(',')];
  for (const r of plan.routes ?? [])
    (r.stops as any[]).forEach((st, i) => out.push([plan.day, r.unit, r.driverName ?? '', i + 1, st.kind, st.label, st.address, st.city, time(st.eta), time(st.windowStart), time(st.windowEnd), st.lat, st.lng, r.miles, r.driveMin, r.cost].map(csvCell).join(',')));
  const pages = (plan.routes ?? []).filter((r: any) => r.stops.length).map((r: any) => `<section>
<h1>${escapeHtml(r.unit)}${r.driverName ? ` · ${escapeHtml(r.driverName)}` : ''}</h1>
<p>${escapeHtml(plan.day)} · ${r.stops.length} stops · ${r.miles} mi · ${Math.floor(r.driveMin / 60)} h ${r.driveMin % 60} min driving · leaves ${escapeHtml(time(r.startAt))}${r.returnsToYard ? ' · back to the yard' : ''}</p>
<table><tr><th>#</th><th>Stop</th><th>Address</th><th>ETA</th><th>Window</th><th>Done</th></tr>
${(r.stops as any[]).map((st, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(st.label)}</td><td>${escapeHtml(st.address ?? st.city ?? '')}</td><td>${escapeHtml(time(st.eta))}</td><td>${escapeHtml([time(st.windowStart), time(st.windowEnd)].filter(Boolean).join('–'))}</td><td>☐</td></tr>`).join('\n')}
</table></section>`);
  const html = `<!doctype html><meta charset="utf-8"><title>Routes ${escapeHtml(plan.day)}</title>
<style>body{font:13px system-ui;margin:24px}section{page-break-after:always}h1{font-size:20px;margin:0 0 4px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:6px;text-align:left;vertical-align:top}</style>
${pages.join('\n') || '<p>No stops on this plan.</p>'}`;
  return { csv: out.join('\n') + '\n', html };
}

const finite = (x: number) => (Number.isFinite(x) ? x : null);

/** The plan's map as data for the picture: one route, or all of them. */
function mapRoutes(plan: any, which: string): MapRoute[] {
  const list: any[] = plan.routes ?? [];
  const pick = which === 'all' ? list.map((r, i) => ({ r, i })) : list[Number(which)] ? [{ r: list[Number(which)], i: Number(which) }] : [];
  return pick.filter((x) => x.r.stops.length).map(({ r, i }) => ({
    color: ROUTE_COLORS[i % ROUTE_COLORS.length],
    start: r.start ? { lat: r.start.lat, lng: r.start.lng } : null,
    stops: r.stops.map((s: any) => ({ lat: s.lat, lng: s.lng })),
    end: r.returnsToYard && plan.yard ? plan.yard : null,
  }));
}

const withMaps = (companyId: string, plan: any) => ({
  ...plan,
  mapUrl: routeMapUrl(companyId, plan.id, 'all'),
  routes: plan.routes.map((r: any, i: number) => ({ ...r, color: ROUTE_COLORS[i % ROUTE_COLORS.length], mapUrl: r.stops.length ? routeMapUrl(companyId, plan.id, String(i)) : null })),
});

export function registerRoutingPublic(api: Hono<Env>) {
  /** Signed link: the plan's map picture (Mapbox PNG, or an SVG sketch without Mapbox). */
  api.get('/route-map/:companyId/:planId/:which', async (c) => {
    const { companyId, planId, which } = c.req.param();
    if (!okMapSig(companyId, planId, which, c.req.query('exp'), c.req.query('sig'))) return c.json({ error: 'Link expired' }, 403);
    const plan = await getPlan(companyId, planId).catch(() => null);
    if (!plan) return c.json({ error: 'Not found' }, 404);
    const routes = mapRoutes(plan, which);
    const png = await routeMapPng(companyId, routes);
    if (png) return new Response(png, { headers: { 'content-type': 'image/png', 'cache-control': 'private, max-age=600' } });
    return new Response(routeMapSvg(routes), { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'private, max-age=60' } });
  });
}

export function registerRouting(app: Hono<Env>, deps: { request: (path: string, init: RequestInit) => Response | Promise<Response> }) {
  const caller = (auth: string): Caller => async (method, path, body) => {
    const res = await deps.request(path, { method, headers: { authorization: auth, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json };
  };
  const gate = (companyId: string) => requireFeature(companyId, FEATURE);

  // ---- settings: fuel economy, fuel price default, driver cost, time tolerance, stops, shift, yard
  app.get('/routing/settings', officeOnly, async (c) => {
    const s = c.get('session');
    const settings = await settingsOf(s.companyId);
    return c.json({ settings: routingSettings(settings), status: routingStatus(), fuelPrice: await fuelPriceFor(s.companyId, settings) });
  });
  app.put('/routing/settings', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const patch: any = cleanRoutingSettings(await c.req.json<any>().catch(() => ({})));
    const settings = await settingsOf(s.companyId);
    const cur = routingSettings(settings);
    if ('yardAddress' in patch && patch.yardAddress !== cur.yardAddress) {
      patch.yardLat = null; patch.yardLng = null;
      if (patch.yardAddress) {
        try {
          const g = await geocodeAddress(s.companyId, patch.yardAddress);
          if (!g) throw new RoutingError(422, "We couldn't find the yard address on the map.");
          patch.yardLat = g.lat; patch.yardLng = g.lng;
        } catch (e) {
          if (!(e instanceof ProviderDown)) throw e;
        }
      }
    }
    const next = { ...(settings.routing ?? {}), ...patch };
    // Written the same way as the main settings save (routes.ts), so every reader sees the same shape.
    await sql`update companies set settings = ${json({ ...settings, routing: next })}::jsonb where id = ${s.companyId}`;
    return c.json({ settings: routingSettings({ routing: next }) });
  });

  // ---- trucks: MPG and capacity (shared trucks records; these fields are routing's)
  app.get('/routing/trucks', officeOnly, async (c) => {
    const s = c.get('session');
    const list = rows<any>(await sql`select id, unit, mpg, "capacityPallets", "capacityLbs", active from trucks where "companyId" = ${s.companyId} order by active desc, unit`);
    return c.json({ trucks: list.map((t) => ({ ...t, mpg: t.mpg != null ? Number(t.mpg) : null })) });
  });
  app.patch('/routing/trucks/:id', officeOnly, async (c) => {
    const s = c.get('session');
    const b = await c.req.json<any>().catch(() => ({}));
    const patch: Record<string, number | null> = {};
    const num = (k: 'mpg' | 'capacityPallets' | 'capacityLbs', lo: number, hi: number, what: string, int: boolean) => {
      if (!(k in b)) return;
      if (b[k] === null || b[k] === '') { patch[k] = null; return; }
      const n = Number(b[k]);
      if (!Number.isFinite(n) || n < lo || n > hi || (int && !Number.isInteger(n))) throw new RoutingError(422, `${what} must be ${int ? 'a whole number ' : ''}between ${lo} and ${hi}.`);
      patch[k] = n;
    };
    num('mpg', 2, 30, 'Miles per gallon', false);
    num('capacityPallets', 1, 60, 'Pallets', true);
    num('capacityLbs', 500, 80000, 'Capacity (lbs)', true);
    if (!Object.keys(patch).length) throw new RoutingError(422, 'Nothing to change.');
    const [t] = await sql`update trucks set ${setFields(patch)} where id = ${c.req.param('id')!} and "companyId" = ${s.companyId} returning id, unit, mpg, "capacityPallets", "capacityLbs"`;
    if (!t) throw new RoutingError(404, 'Truck not found');
    return c.json({ ...row<any>(t), mpg: t.mpg != null ? Number(t.mpg) : null });
  });

  /** For other screens and agents: the truck travel matrix between points (HERE or estimate). */
  app.post('/routing/matrix', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const b = await c.req.json<any>().catch(() => ({}));
    const pts = Array.isArray(b.points) ? b.points.map((p: any) => ({ lat: Number(p?.lat), lng: Number(p?.lng) })) : [];
    if (pts.length < 2 || pts.length > 120 || pts.some((p: any) => !(Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180))) throw new RoutingError(422, 'Send 2 to 120 points with lat and lng.');
    const profile = await profileFor(s.companyId, await settingsOf(s.companyId), b.truckId ? String(b.truckId) : null);
    const mx = await travelMatrix(s.companyId, pts, profile);
    return c.json({ source: mx.source, estimated: mx.estimated, note: mx.note, seconds: mx.sec.map((r) => r.map(finite)), meters: mx.m.map((r) => r.map(finite)) });
  });

  // ---- one load: stop order
  app.post('/loads/:id/stop-order/preview', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const b = await c.req.json<any>().catch(() => ({}));
    return c.json(await previewStopOrder(s.companyId, c.req.param('id')!, {
      fixFirst: b.fixFirst === undefined ? true : !!b.fixFirst,
      lockedKeys: Array.isArray(b.lockedKeys) ? b.lockedKeys.map(String) : [],
      hosMode: b.hosMode === 'hard' || b.hosMode === 'soft' ? b.hosMode : undefined,
    }));
  });
  app.post('/loads/:id/stop-order/apply', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const b = await c.req.json<any>().catch(() => ({}));
    const lid = c.req.param('id')!;
    const patch = await stopOrderPatch(s.companyId, lid, b.order, b.confirm === true);
    if (!patch) return c.json({ changed: false, load: row(((await sql`select * from loads where id = ${lid}`) as any[])[0]) });
    // The normal load edit: miles re-routed, facilities linked, tracking and the driver's "stops changed" push.
    const r = await caller(c.req.header('authorization') ?? '')('PATCH', `/loads/${lid}`, patch);
    if (r.status !== 200) return c.json(typeof r.json === 'object' ? r.json : { error: String(r.json) }, r.status as 422);
    return c.json({ changed: true, load: r.json });
  });

  // ---- one load: fuel, tolls and route choices (the miles card)
  app.get('/loads/:id/route-cost', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const [l] = await sql`select * from loads where id = ${c.req.param('id')!} and "companyId" = ${s.companyId}`;
    if (!l) throw new RoutingError(404, 'Load not found');
    const load = { ...l, stops: typeof l.stops === 'string' ? JSON.parse(l.stops) : l.stops ?? [] };
    const settings = await settingsOf(s.companyId);
    const rs = routingSettings(settings);
    const stops = await loadStops(s.companyId, load);
    const missing = stops.filter((x) => !x.point);
    const rates = await costRates(s.companyId, settings, load.truckId);
    const base = { mpg: rates.mpg, fuelPrice: rates.fuelPrice, fuelPriceSource: rates.fuelPriceSource, driverCostPerHour: rates.driverCostPerHour, tolerancePct: rs.timeTolerancePct };
    if (missing.length) return c.json({ ...base, options: [], picked: -1, source: 'estimate', note: `${missing.map((x) => x.city).join(', ')} isn't on the map yet.` });
    const profile = await profileFor(s.companyId, settings, load.truckId);
    const r = await routeOptions(s.companyId, stops.map((x) => x.point!), profile, rates, rs.timeTolerancePct);
    return c.json({ ...base, ...r });
  });

  // ---- daily multi-drop routes
  app.get('/routing/day', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    return c.json(await dayView(s.companyId, c.req.query('day') ?? ''));
  });
  /** Check a CSV before planning: the stops it holds and problems per line. */
  app.post('/routing/csv', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const b = await c.req.json<any>().catch(() => ({}));
    return c.json(parseStopsCsv(String(b.csv ?? '')));
  });
  app.post('/routing/plans', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const body = await c.req.json<any>().catch(() => ({}));
    if (Array.isArray(body?.loadIds) && body.loadIds.length) await noLoadsOnTrack(s.companyId, 'plan routes from loads');
    const plan = await planDay(s.companyId, s.userId, body);
    return c.json(withMaps(s.companyId, plan), 201);
  });
  app.get('/routing/plans/:id', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    return c.json(withMaps(s.companyId, await getPlan(s.companyId, c.req.param('id')!)));
  });
  /** Export a planned day: CSV (one row per stop) and a printable list per truck. Links expire in an hour. */
  app.post('/routing/plans/:id/export', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const plan = await getPlan(s.companyId, c.req.param('id')!);
    const { csv, html } = planExports(plan);
    const base = `${s.companyId}/routes/${plan.id}`;
    await putFile(`${base}.csv`, new TextEncoder().encode(csv), 'text/csv');
    await putFile(`${base}.html`, new TextEncoder().encode(html), 'text/html; charset=utf-8');
    return c.json({ csvUrl: fileUrl(`${base}.csv`), printUrl: fileUrl(`${base}.html`) });
  });
  /** "Create loads": assigns the plan's loads and books its CSV stops as loads, per truck. */
  app.post('/routing/plans/:id/commit', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    await noLoadsOnTrack(s.companyId, 'turn routes into loads');
    const r = await commitPlan(s.companyId, c.req.param('id')!, await c.req.json<any>().catch(() => ({})), caller(c.req.header('authorization') ?? ''));
    return c.json(r, r.created.length || r.assigned.length ? 200 : 422);
  });
}

export { PlanError };
