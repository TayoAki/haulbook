// Track plan over HTTP: sign-up choice, catalog, on-duty phone location without a load (and refusals), best-available
// source (ELD vs phone), the map data and truck card, map pictures (fake Mapbox, and the plain fallback), per-truck
// tracking links, retention, and "Upgrade to Fleet" keeping everything. Needs the API started like `./dev.sh api`
// (MAPBOX_API_BASE pointed at FAKE_MAPBOX_PORT). Plan enforcement (402s) and Stripe truck quantities are in plans.test.ts.
import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import catalogFile from '../pricing/catalog.json';
import { freshness, motion, pickPosition, truckStatus, encodePolyline } from '../src/truck-status';
import { placeName } from '../src/truck-map';
import { ownMapCaches } from './helpers';

// This file's fake map service answers in its own way: start from empty shared map caches (helpers.ts).
ownMapCaches();

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const ROOT = API.replace(/\/v1$/, '');
const CRON = Bun.env.CRON_SECRET ?? 'cron-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const rnd = () => Math.random().toString(36).slice(2, 8);
const M = 6e4, H = 36e5;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const phoneNo = () => `7${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}

// ---- fake Mapbox Static Images (counts pictures; can be "down")
const mapbox = { images: 0, down: false, last: '' };
const fakeMapbox = Bun.serve({
  port: Number(Bun.env.FAKE_MAPBOX_PORT ?? 4810),
  fetch(req) {
    const u = new URL(req.url);
    if (!u.pathname.includes('/static/')) return new Response('?', { status: 404 });
    if (mapbox.down) return new Response('down', { status: 503 });
    mapbox.images++;
    mapbox.last = decodeURIComponent(u.pathname);
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), { headers: { 'content-type': 'image/png' } });
  },
});
// ---- fake HERE reverse geocode (nearest city on the truck card)
const here = { rev: 0 };
const fakeHere = Bun.serve({
  port: Number(Bun.env.FAKE_HERE_PORT ?? 4811),
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname !== '/revgeocode' || u.searchParams.get('apiKey') !== 'here_test_x') return new Response('?', { status: 404 });
    here.rev++;
    const north = Number((u.searchParams.get('at') ?? '0').split(',')[0]) > 40;
    return Response.json({ items: [north
      ? { title: 'Great Falls, MT, United States', address: { city: 'Great Falls', stateCode: 'MT' }, position: { lat: 47.5053, lng: -111.3008 } }
      : { title: 'Memphis, TN, United States', address: { city: 'Memphis', stateCode: 'TN' }, position: { lat: 35.1495, lng: -90.049 } }] });
  },
});
const companies: string[] = [];
afterAll(async () => {
  fakeMapbox.stop(true);
  fakeHere.stop(true);
  // The ELD row is fake (no tokens): remove it so the telematics cron in other suites never tries it.
  if (companies.length) await db`delete from integrations where "companyId" in ${db(companies)} and provider = 'samsara'`;
  await db.close();
});

const cidOf = (token: string) => JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid as string;
async function signup(use?: 'track' | 'full') {
  const r = await call('POST', '/auth/setup', '', { setupKey: Bun.env.SETUP_KEY ?? 'setup-local', companyName: `Track ${rnd()} (safe to delete)`, name: 'Owner', email: `track-${rnd()}-${Date.now()}@example.com`, password: 'password123', ...(use ? { use } : {}) });
  expect(r.status).toBe(200);
  companies.push(cidOf(r.json.token));
  return { token: r.json.token as string, cid: cidOf(r.json.token) };
}
async function addDriver(office: string, truck: string, name = `Dana ${rnd()}`) {
  const phone = phoneNo();
  const d = await call('POST', '/drivers', office, { name, phone, pin: '654321', truck });
  expect(d.status).toBe(201);
  const login = await call('POST', '/auth/driver/login', '', { phone, pin: '654321' });
  expect(login.status).toBe(200);
  return { id: d.json.id as string, name, token: login.json.token as string };
}
const truckOf = async (office: string, unit: string) => (await call('GET', '/trucks', office)).json.trucks.find((t: any) => t.unit === unit);
const pt = (lat: number, lng: number, msAgo: number, extra: Record<string, unknown> = {}) => ({ at: ago(msAgo), lat, lng, accuracyM: 12, ...extra });

describe('best-available source and status (pure)', () => {
  test('a cached place is named the usual way, with or without a label from the map service', () => {
    expect(placeName(null, 'memphis, tn')).toBe('Memphis, TN');
    expect(placeName('', 'fort worth, tx')).toBe('Fort Worth, TX');
    expect(placeName(undefined, 'winston-salem, nc')).toBe('Winston-Salem, NC');
    expect(placeName(null, 'st. louis, mo')).toBe('St. Louis, MO');
    expect(placeName('Memphis, TN, United States', 'memphis, tn')).toBe('Memphis, TN');
    expect(placeName('Laredo, Texas', 'laredo, tx')).toBe('Laredo, Texas');
  });
  const now = Date.parse('2026-12-11T18:00:00Z');
  const at = (min: number) => new Date(now - min * M).toISOString();
  const eld = { at: at(2), lat: 35, lng: -90 }, phone = { at: at(1), lat: 35.1, lng: -90.1 };

  test('ELD when connected and matched; phone otherwise', () => {
    expect(pickPosition({ eldLinked: true, eld, phone, now })!.source).toBe('eld');
    expect(pickPosition({ eldLinked: false, eld, phone, now })!.source).toBe('phone');
    expect(pickPosition({ eldLinked: true, eld: null, phone, now })!.source).toBe('phone');
    expect(pickPosition({ eldLinked: false, eld, phone: null, now })!.source).toBe('eld');
    expect(pickPosition({ eldLinked: true, eld: null, phone: null, now })).toBeNull();
  });
  test('a stale ELD point loses to a newer phone point; a stale phone does not beat a fresh ELD', () => {
    expect(pickPosition({ eldLinked: true, eld: { ...eld, at: at(45) }, phone: { ...phone, at: at(3) }, now })!.source).toBe('phone');
    expect(pickPosition({ eldLinked: true, eld: { ...eld, at: at(45) }, phone: { ...phone, at: at(50) }, now })!.source).toBe('eld');
    expect(pickPosition({ eldLinked: true, eld: { ...eld, at: at(10) }, phone: { ...phone, at: at(1) }, now })!.source).toBe('eld');
  });
  test('speed and heading from two points; status and freshness', () => {
    // ~1.1 km north in one minute ≈ 41 mph, heading 0.
    const m = motion({ at: at(1), lat: 35.01, lng: -90 }, { at: at(2), lat: 35, lng: -90 });
    expect(m.speedMph).toBeGreaterThan(35);
    expect(m.speedMph).toBeLessThan(45);
    expect(m.heading).toBe(0);
    expect(motion({ at: at(1), lat: 35, lng: -90 }, { at: at(60), lat: 34, lng: -90 }).speedMph).toBeNull(); // too far apart in time
    expect(motion({ at: at(1), lat: 35, lng: -90, speedMph: 61.4, heading: 92 }, null)).toEqual({ speedMph: 61, heading: 92 });
    expect(truckStatus({ at: at(2), lat: 0, lng: 0, speedMph: 50 }, now)).toBe('moving');
    expect(truckStatus({ at: at(2), lat: 0, lng: 0, speedMph: 0 }, now)).toBe('stopped');
    expect(truckStatus({ at: at(31), lat: 0, lng: 0, speedMph: 50 }, now)).toBe('stale');
    expect(truckStatus({ at: at(25 * 60), lat: 0, lng: 0 }, now)).toBe('offline');
    expect(truckStatus(null, now)).toBe('offline');
    expect(freshness('eld', at(2), now)).toBe('ELD · 2 min ago');
    expect(freshness('phone', at(14), now)).toBe('Phone · 14 min ago');
    expect(encodePolyline([{ lat: 38.5, lng: -120.2 }, { lat: 40.7, lng: -120.95 }, { lat: 43.252, lng: -126.453 }])).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  });
});

describe('Track plan', () => {
  let office = '', cid = '';
  let dana: Awaited<ReturnType<typeof addDriver>>;
  let eli: Awaited<ReturnType<typeof addDriver>>;

  test('catalog: Track is $27 a month for up to 3 trucks, then $9 per truck, with the truck map and route planning; Fleet, Pro and Enterprise get the map too', async () => {
    const track = catalogFile.plans.find((p) => p.key === 'track')! as any;
    expect(track.trucks).toEqual({ included: 3, extraCents: 900 });
    expect(track.monthlyCents).toBe(2700);
    expect(track.officeSeats.included).toBe(2);
    expect(track.features).toEqual(['truck_tracking', 'load_board_links', 'route_optimization']);
    expect((catalogFile.features as any).truck_tracking.status).toBe('live');
    for (const k of ['fleet', 'pro', 'enterprise']) expect(catalogFile.plans.find((p) => p.key === k)!.features).toContain('truck_tracking');
    expect(catalogFile.plans.find((p) => p.key === 'solo')!.features).not.toContain('truck_tracking');
  });

  test('sign-up choice: "Track my trucks" starts a 14-day Track trial with on-duty sharing on; the default is the Fleet trial', async () => {
    ({ token: office, cid } = await signup('track'));
    const p = await call('GET', '/plan', office);
    expect(p.json.plan.key).toBe('track');
    expect(p.json.plan.status).toBe('trialing');
    expect(p.json.plan.officeScope).toBe('tracking');
    expect(Math.round((Date.parse(p.json.plan.trialEndsAt) - Date.now()) / 864e5)).toBe(14);
    expect(p.json.plan.limits.trucks).toEqual({ included: 3, extraCents: 900 });
    expect(p.json.plan.notices).toEqual([]); // no "0 of 0 loads" on a tracking-only plan
    const choice = p.json.choices.find((c: any) => c.key === 'track');
    expect(choice).toMatchObject({ monthlyCents: 2700, annualCents: 27000, annualTruckCents: 9000 });
    expect((await call('GET', '/snapshot', office)).json.settings.shareOnDuty).toBe(true);
    const full = await signup();
    const fp = (await call('GET', '/plan', full.token)).json.plan;
    expect(fp.key).toBe('fleet');
    expect(fp.officeScope).toBe('full');
    expect(fp.features).toContain('truck_tracking');
  });

  test('trucks count toward the price: $27 covers the first 3', async () => {
    dana = await addDriver(office, 'T1');
    eli = await addDriver(office, 'T2');
    expect((await call('POST', '/trucks', office, { unit: 'T3' })).status).toBe(201);
    const p = (await call('GET', '/plan', office)).json.plan;
    expect(p.usage.trucks).toBe(3);
    expect(p.price.perMonthCents).toBe(2700);
  });

  test('on duty: off-duty points are refused; on duty they are stored with no load', async () => {
    const off = await call('POST', '/me/duty/locations', dana.token, { events: [pt(35.1, -90.0, 1 * M)] });
    expect(off.status).toBe(409);
    expect(off.json).toMatchObject({ stop: true, offDuty: true });
    const st = await call('GET', '/me/duty', dana.token);
    expect(st.json).toMatchObject({ available: true, onDuty: false });
    expect(st.json.company).toContain('Track');
    const on = await call('POST', '/me/duty', dana.token, { onDuty: true });
    expect(on.status).toBe(200);
    expect(on.json.onDuty).toBe(true);
    // Two points a minute apart, ~1.1 km: moving. One from before going on duty is ignored.
    const up = await call('POST', '/me/duty/locations', dana.token, { deviceTime: new Date().toISOString(), events: [pt(35.0, -90.0, 10 * M), pt(35.0, -90.0, 1.2 * M, { speedMps: null }), pt(35.01, -90.0, 0.2 * M, { heading: 2 })] });
    expect(up.status).toBe(200);
    expect(up.json).toMatchObject({ accepted: 2, ignored: 1 });
    // Same minute again: thinned to one point per minute.
    const again = await call('POST', '/me/duty/locations', dana.token, { events: [pt(35.01, -90.0, 0.2 * M)] });
    expect(again.json.accepted).toBe(0);
    expect((await db`select count(*)::int as n from loads where "companyId" = ${cid}`)[0].n).toBe(0);
    // The office can't post phone points.
    expect((await call('POST', '/me/duty/locations', office, { events: [pt(35, -90, M)] })).status).toBe(403);
    expect((await call('POST', '/me/duty/locations', dana.token, { events: [{ at: 'x', lat: 1, lng: 1 }] })).status).toBe(422);
  });

  test('map data: phone source with freshness; ELD source for a matched truck; offline without positions', async () => {
    const t2 = await truckOf(office, 'T2');
    // T2 has an ELD (connected, matched) with a point 2 minutes old; its driver is off duty.
    await db`insert into integrations ("companyId", provider, data) values (${cid}, 'samsara', ${JSON.stringify({ status: 'connected' })}::jsonb) on conflict do nothing`;
    await db`update trucks set "eldProvider" = 'samsara', "eldVehicleId" = ${'veh-' + rnd()} where id = ${t2.id}`;
    const slot = (ms: number) => Math.floor((Date.now() - ms) / 300e3);
    await db`insert into truck_positions ("companyId", "truckId", at, slot, lat, lng, source) values
      (${cid}, ${t2.id}, ${ago(7 * M)}, ${slot(7 * M)}, 36.1, -86.8, 'samsara'), (${cid}, ${t2.id}, ${ago(2 * M)}, ${slot(2 * M)}, 36.1, -86.8, 'samsara')`;
    const r = await call('GET', '/map/trucks', office);
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.json.trucks.map((t: any) => [t.unit, t]));
    expect(by.T1.position.source).toBe('phone');
    expect(by.T1.position.label).toMatch(/^Phone · (just now|\d min ago)$/);
    expect(by.T1.status).toBe('moving');
    expect(by.T1.position.speedMph).toBeGreaterThan(20);
    expect(by.T1.position.heading).toBe(2);
    expect(by.T1.drivers).toEqual([{ id: dana.id, name: dana.name, onDuty: true }]);
    expect(by.T2.position.source).toBe('eld');
    expect(by.T2.position.label).toBe('ELD · 2 min ago');
    expect(by.T2.status).toBe('stopped');
    expect(by.T2.eld.linked).toBe(true);
    expect(by.T3.status).toBe('offline');
    expect(by.T3.position).toBeNull();
    expect(r.json.counts).toEqual({ moving: 1, stopped: 1, stale: 0, offline: 1 });
    expect(r.json.sources).toEqual({ eldConnected: true, shareOnDuty: true });
    expect(r.json.map.publicToken).toBeNull();
    expect(r.json.map.staticUrl).toContain('/v1/truck-map/');
  });

  test('ELD gone quiet for 30+ minutes and the phone is newer: the phone wins, and T2 shows as stale only if both are old', async () => {
    const t2 = await truckOf(office, 'T2');
    await db`update truck_positions set at = at - interval '50 minutes', slot = slot - 10 where "truckId" = ${t2.id}`;
    let by = Object.fromEntries((await call('GET', '/map/trucks', office)).json.trucks.map((t: any) => [t.unit, t]));
    expect(by.T2.status).toBe('stale');
    expect(by.T2.position.label).toBe('ELD · 52 min ago');
    expect((await call('POST', '/me/duty', eli.token, { onDuty: true })).json.onDuty).toBe(true);
    expect((await call('POST', '/me/duty/locations', eli.token, { events: [pt(36.2, -86.7, 0.5 * M)] })).json.accepted).toBe(1);
    by = Object.fromEntries((await call('GET', '/map/trucks', office)).json.trucks.map((t: any) => [t.unit, t]));
    expect(by.T2.position.source).toBe('phone');
    expect(by.T2.status).toBe('stopped');
  });

  test("truck card: driver, position, today's trail and the map picture (Mapbox, or the plain map when it's down)", async () => {
    const t1 = await truckOf(office, 'T1');
    const card = await call('GET', `/map/trucks/${t1.id}`, office);
    expect(card.status).toBe(200);
    expect(card.json.position.near.name).toBe('Memphis, TN');
    // Nearest city far from any geocoded place: one HERE reverse geocode for the ~10 km square, then cached
    // (and the map list reads the cache for free).
    const t3 = await truckOf(office, 'T3');
    await db`delete from near_cities where grid = '47.6,-111.4'`;
    await db`insert into duty_locations (id, "companyId", "userId", "truckId", at, slot, lat, lng) values (${'dl_' + rnd()}, ${cid}, ${eli.id}, ${t3.id}, ${ago(40 * H)}, ${Math.floor((Date.now() - 40 * H) / M)}, 47.61, -111.42)`;
    const revBefore = here.rev;
    const c3 = await call('GET', `/map/trucks/${t3.id}`, office);
    expect(c3.json.position.near).toEqual({ name: 'Great Falls, MT', miles: 9 });
    expect(c3.json.status).toBe('offline'); // 40 hours old
    await call('GET', `/map/trucks/${t3.id}`, office);
    expect(here.rev).toBe(revBefore + 1);
    expect((await call('GET', '/map/trucks', office)).json.trucks.find((t: any) => t.unit === 'T3').position.near.name).toBe('Great Falls, MT');
    expect((await db`select count(*)::int as n from usage_costs where "companyId" = ${cid} and kind = 'here_revgeocode'`)[0].n).toBeGreaterThanOrEqual(1);
    expect(card.json.unit).toBe('T1');
    expect(card.json.trail.source).toBe('phone');
    expect(card.json.trail.points.length).toBe(2);
    expect(card.json.day).toBe(card.json.today);
    expect(card.json.drivers[0].name).toBe(dana.name);
    const before = mapbox.images;
    const pic = await fetch(card.json.staticUrl);
    expect(pic.status).toBe(200);
    expect(pic.headers.get('content-type')).toBe('image/png');
    expect(mapbox.images).toBe(before + 1);
    expect(mapbox.last).toContain('path-4+E8590C');
    expect((await db`select count(*)::int as n from usage_costs where "companyId" = ${cid} and kind = 'mapbox_image'`)[0].n).toBeGreaterThan(0);
    // Mapbox down: the plain SVG map, with the trucks drawn.
    mapbox.down = true;
    const all = await fetch((await call('GET', '/map/trucks', office)).json.map.staticUrl);
    expect(all.headers.get('content-type')).toBe('image/svg+xml');
    expect(await all.text()).toContain('>T1<');
    mapbox.down = false;
    // A tampered signature is refused; another day has no trail.
    expect((await fetch(card.json.staticUrl.replace(/sig=[^&]+/, 'sig=nope'))).status).toBe(403);
    const old = await call('GET', `/map/trucks/${t1.id}?day=2026-01-05`, office);
    expect(old.json.trail.points).toEqual([]);
    expect((await call('GET', '/map/trucks/tk_nope', office)).status).toBe(404);
    expect((await call('GET', '/map/trucks', dana.token)).status).toBe(403);
  });

  test('tracking link per truck: expiry, public page without the driver, map picture, revoke', async () => {
    const t1 = await truckOf(office, 'T1');
    expect((await call('POST', `/trucks/${t1.id}/links`, office, { hours: 0 })).status).toBe(422);
    expect((await call('POST', `/trucks/${t1.id}/links`, office, { hours: 200 })).status).toBe(422);
    const r = await call('POST', `/trucks/${t1.id}/links`, office, { hours: 6, note: 'Acme dock' });
    expect(r.status).toBe(201);
    expect(r.json.url).toMatch(/\/tt\/[A-Za-z0-9_-]{40,}$/);
    expect(Math.round((Date.parse(r.json.link.expiresAt) - Date.now()) / H)).toBe(6);
    const pageUrl = r.json.url.replace(/^https?:\/\/[^/]+/, ROOT);
    const page = await fetch(pageUrl);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Truck T1');
    expect(html).toContain('Moving');
    expect(html).not.toContain(dana.name);
    expect(page.headers.get('x-robots-tag')).toContain('noindex');
    expect((await fetch(`${pageUrl}/map.png`)).status).toBe(200);
    const list = await call('GET', `/trucks/${t1.id}/links`, office);
    expect(list.json.links[0]).toMatchObject({ state: 'active', views: 1, note: 'Acme dock' });
    expect((await call('GET', `/map/trucks/${t1.id}`, office)).json.links.length).toBe(1);
    expect((await call('DELETE', `/truck-links/${r.json.link.id}`, office)).json.state).toBe('revoked');
    expect((await fetch(pageUrl)).status).toBe(404);
    // Expired links stop too.
    const r2 = await call('POST', `/trucks/${t1.id}/links`, office, { hours: 1 });
    await db`update truck_links set "expiresAt" = now() - interval '1 minute' where id = ${r2.json.link.id}`;
    expect((await fetch(r2.json.url.replace(/^https?:\/\/[^/]+/, ROOT))).status).toBe(404);
  });

  test('sharing off: uploads stop and every driver goes off duty; turning on duty is refused', async () => {
    expect((await call('PATCH', '/settings', office, { shareOnDuty: false })).json.shareOnDuty).toBe(false);
    const up = await call('POST', '/me/duty/locations', dana.token, { events: [pt(35.02, -90, 0.1 * M)] });
    expect(up.status).toBe(409);
    expect(up.json).toMatchObject({ stop: true, sharingOff: true });
    expect((await call('GET', '/me/duty', dana.token)).json).toMatchObject({ available: false, onDuty: false });
    expect((await call('POST', '/me/duty', dana.token, { onDuty: true })).status).toBe(409);
    expect((await call('PATCH', '/settings', office, { shareOnDuty: true })).json.shareOnDuty).toBe(true);
    expect((await call('GET', '/me/duty', dana.token)).json.onDuty).toBe(false); // the driver turns it on again
  });

  test('on duty ends by itself after 16 hours', async () => {
    await call('POST', '/me/duty', dana.token, { onDuty: true });
    await db`update users set "onDutyAt" = now() - interval '17 hours' where id = ${dana.id}`;
    expect((await call('GET', '/me/duty', dana.token)).json.onDuty).toBe(false);
    expect((await call('POST', '/me/duty/locations', dana.token, { events: [pt(35.03, -90, 0.1 * M)] })).json.offDuty).toBe(true);
    expect((await db`select reason from duty_events where "userId" = ${dana.id} order by at desc limit 1`)[0].reason).toBe('timeout');
  });

  test("retention: on-duty points older than the company's GPS retention days are purged by the location-purge job", async () => {
    await call('PATCH', '/settings', office, { gps: { retentionDays: 5 } });
    const t1 = await truckOf(office, 'T1');
    const old = Date.now() - 6 * 864e5, kept = Date.now() - 4 * 864e5;
    await db`insert into duty_locations (id, "companyId", "userId", "truckId", at, slot, lat, lng) values
      (${'dl_old_' + rnd()}, ${cid}, ${dana.id}, ${t1.id}, ${new Date(old).toISOString()}, ${Math.floor(old / M)}, 35, -90),
      (${'dl_kept_' + rnd()}, ${cid}, ${dana.id}, ${t1.id}, ${new Date(kept).toISOString()}, ${Math.floor(kept / M)}, 35, -90)`;
    const r = await call('POST', '/cron/location-purge', '', undefined, { 'x-cron-secret': CRON });
    expect(r.status).toBe(200);
    expect(r.json.duty.deleted).toBeGreaterThanOrEqual(1);
    expect(typeof r.json.deleted).toBe('number'); // plan 07's own count is still there
    const left = await db`select id from duty_locations where "companyId" = ${cid} and at < now() - interval '3 days'`;
    expect(left.map((x: any) => x.id.slice(0, 8))).toEqual(['dl_kept_']);
  });

  test('Upgrade to Fleet keeps trucks, drivers, positions and links; the map keeps working', async () => {
    const before = {
      trucks: (await call('GET', '/trucks', office)).json.trucks.length,
      points: (await db`select count(*)::int as n from duty_locations where "companyId" = ${cid}`)[0].n,
      links: (await db`select count(*)::int as n from truck_links where "companyId" = ${cid}`)[0].n,
    };
    const r = await call('POST', '/plan/switch-trial', office, { planKey: 'fleet' });
    expect(r.status).toBe(200);
    expect(r.json.key).toBe('fleet');
    expect(r.json.status).toBe('trialing');
    expect(r.json.officeScope).toBe('full');
    expect((await call('GET', '/trucks', office)).json.trucks.length).toBe(before.trucks);
    expect((await db`select count(*)::int as n from duty_locations where "companyId" = ${cid}`)[0].n).toBe(before.points);
    expect((await db`select count(*)::int as n from truck_links where "companyId" = ${cid}`)[0].n).toBe(before.links);
    const snap = (await call('GET', '/snapshot', office)).json;
    expect(snap.drivers.length).toBe(2);
    expect(snap.settings.shareOnDuty).toBe(true);
    expect((await call('GET', '/map/trucks', office)).json.trucks.length).toBe(3);
    expect((await call('POST', '/plan/switch-trial', office, { planKey: 'enterprise' })).status).toBe(422);
  });
});
