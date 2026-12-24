// ELD and telematics (plan 13), through the HTTP API and the cron endpoint, against one fake vendor server
// that speaks just enough Samsara, Motive and Geotab: OAuth with single-use refresh tokens, a positions feed
// with cursors, IFTA reports, HOS clocks, and failure switches (429 + Retry-After, 5xx, expired token, app removed).
// Needs the API started with (port = FAKE_ELD_PORT, default 4133):
//   INTEGRATIONS_KEY=ik_test_x TELEMATICS_PROVIDERS=samsara,motive,geotab
//   SAMSARA_CLIENT_ID=samsara_test_x SAMSARA_CLIENT_SECRET=samsara_secret_x SAMSARA_API_BASE=http://127.0.0.1:4133/samsara
//   MOTIVE_CLIENT_ID=motive_test_x MOTIVE_CLIENT_SECRET=motive_secret_x MOTIVE_API_BASE=http://127.0.0.1:4133/motive
//   GEOTAB_API_BASE=http://127.0.0.1:4133/geotab
// Skipped when the server isn't set up that way.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const CRON = Bun.env.CRON_SECRET ?? 'cron-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const rnd = () => Math.random().toString(36).slice(2, 8);
const H = 36e5;
const MIN = 6e4;

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
const cron = () => call('POST', '/cron/telematics', '', undefined, { 'x-cron-secret': CRON });
const extraForm = (r: object) => { const f = new FormData(); f.set('data', JSON.stringify(r)); return f; };

async function newCompany(label: string) {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `ELD ${label} ${rnd()} (safe to delete)`, name: 'Owner', email: `eld-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  const token = r.json.token as string;
  const companyId = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid as string;
  const brokerId = (await call('POST', '/brokers', token, { name: 'Bluewater Logistics' })).json.id;
  return { token, companyId, brokerId };
}
const phone = () => `7${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;

/** Follow the vendor's approval page (fake: redirects straight back with a code) to HaulBook's callback. */
async function approve(connectUrl: string) {
  const r1 = await fetch(connectUrl, { redirect: 'manual' });
  expect(r1.status).toBe(302);
  const back = r1.headers.get('location')!;
  expect(back.startsWith(API + '/integrations/eld/')).toBe(true);
  const r2 = await fetch(back, { redirect: 'manual' });
  return { status: r2.status, html: await r2.text(), back };
}

// ---------------------------------------------------------------- places (cities the stops are in)
const CITY: Record<string, [number, number]> = {
  'Tulsa, OK': [36.154, -95.9928], 'Joplin, MO': [37.0842, -94.5133], 'Springfield, MO': [37.209, -93.2923], 'Wichita, KS': [37.6872, -97.3301],
};
const near = (city: string, dLat = 0, dLng = 0) => ({ lat: CITY[city][0] + dLat, lng: CITY[city][1] + dLng });

// ---------------------------------------------------------------- the fake vendor server
type Gps = { v: string; time: string; lat: number; lng: number };
interface Tok { account: string; exp: number; refresh: string }
const f = {
  hits: [] as { at: number; path: string; account?: string; acct?: string }[],
  codes: new Map<string, { account: string; provider: string }>(),
  access: new Map<string, Tok>(),
  refresh: new Map<string, { account: string; used: boolean; provider: string }>(),
  refreshCalls: 0,
  reuse: 0,
  revoked: [] as string[],
  nextAccount: { samsara: 'sam1', motive: 'motA' } as Record<string, string>,
  codeExpiresIn: 3600,
  removed: new Set<string>(),
  // samsara
  gps: [] as Gps[],
  pageSize: 4,
  feedCursors: [] as string[],
  failFeedAt: '' as string,
  fail429Once: false,
  feedTimes: [] as number[],
  pc: [] as { v: string; start: string; end: string }[],
  clocksFail: false,
  ifta: {} as Record<string, { v: string; j: string; m: number }[]>, // "2026-12" -> rows (meters)
  iftaMonths: [] as string[],
  // motive
  motive: {} as Record<string, { vehicles: any[]; drivers: any[]; locations: Record<string, { lat: number; lon: number; located_at: string }>; trips: any[]; hours: any[] }>,
  // geotab
  geoAuth: 0,
  geoSessions: new Set<string>(),
  geoFeedCalls: [] as number[],
  geoFeed: [] as any[],
  geoFeedFrom: [] as (string | undefined)[],
  geoBadOnce: false,
  geoBacklog: false,
  geoWrongServer: 0,
};
let nextTok = 1;
const issue = (provider: string, account: string, expiresIn: number) => {
  const a = `${provider}_at_${nextTok}`, r = `${provider}_rt_${nextTok++}`;
  f.access.set(a, { account, exp: Date.now() + expiresIn * 1000, refresh: r });
  f.refresh.set(r, { account, used: false, provider });
  return { access_token: a, refresh_token: r, expires_in: expiresIn, token_type: 'bearer' };
};
const tokAccount = (req: Request) => f.access.get((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''))?.account;
const authed = (req: Request) => {
  const t = f.access.get((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
  if (!t || t.exp < Date.now() || f.removed.has(t.account)) return null;
  return t.account;
};
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

async function oauthToken(req: Request, provider: 'samsara' | 'motive') {
  const body = new URLSearchParams(await req.text());
  if (provider === 'samsara') {
    if (req.headers.get('authorization') !== `Basic ${btoa('samsara_test_x:samsara_secret_x')}`) return Response.json({ error: 'invalid_client' }, { status: 401 });
  } else if (body.get('client_id') !== 'motive_test_x' || body.get('client_secret') !== 'motive_secret_x') return Response.json({ error: 'invalid_client' }, { status: 401 });
  if (body.get('grant_type') === 'authorization_code') {
    const c = f.codes.get(body.get('code') ?? '');
    if (!c || c.provider !== provider || !body.get('redirect_uri')?.includes(`/integrations/eld/${provider}/callback`)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    f.codes.delete(body.get('code')!);
    return Response.json(issue(provider, c.account, f.codeExpiresIn));
  }
  if (body.get('grant_type') === 'refresh_token') {
    f.refreshCalls++;
    const r = f.refresh.get(body.get('refresh_token') ?? '');
    if (!r || r.provider !== provider) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    if (r.used) { f.reuse++; return Response.json({ error: 'invalid_grant', error_description: 'refresh token already used' }, { status: 400 }); }
    if (f.removed.has(r.account)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    r.used = true;
    await Bun.sleep(150); // slow enough that a second concurrent refresh would overlap
    return Response.json(issue(provider, r.account, 3600));
  }
  return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
}

function authorize(u: URL, provider: string) {
  const code = `code_${rnd()}`;
  f.codes.set(code, { account: f.nextAccount[provider], provider });
  const back = new URL(u.searchParams.get('redirect_uri')!);
  back.searchParams.set('code', code);
  back.searchParams.set('state', u.searchParams.get('state')!);
  return new Response(null, { status: 302, headers: { location: back.toString() } });
}

async function samsara(req: Request, u: URL, path: string) {
  if (path === '/oauth2/authorize') return authorize(u, 'samsara');
  if (path === '/oauth2/token') return oauthToken(req, 'samsara');
  if (path === '/oauth2/revoke') { f.revoked.push(new URLSearchParams(await req.text()).get('token') ?? ''); return Response.json({}); }
  const account = authed(req);
  f.hits.push({ at: Date.now(), path: `samsara${path}`, account: account ?? undefined, acct: tokAccount(req) });
  if (!account) return Response.json({ message: 'Unauthorized' }, { status: 401 });
  if (path === '/fleet/vehicles') return Response.json({ data: [
    { id: 'sv1', name: 'Truck 12' }, { id: 'sv2', name: 'Big Red', vin: '1FUJGLDR12LM34567' }, { id: 'sv3', name: 'Unit 14' }, { id: 'sv9', name: 'Yard Dog' },
  ], pagination: { endCursor: '', hasNextPage: false } });
  if (path === '/fleet/drivers') return Response.json({ data: [{ id: 'sd1', name: 'Ana Lopez' }, { id: 'sd2', name: 'Bob Ray' }], pagination: { hasNextPage: false } });
  if (path === '/fleet/vehicles/stats/feed') {
    f.feedTimes.push(Date.now());
    if (u.searchParams.get('types') !== 'gps') return Response.json({ message: 'types required' }, { status: 400 });
    if (f.fail429Once) { f.fail429Once = false; return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } }); }
    const after = u.searchParams.get('after') ?? '';
    f.feedCursors.push(after);
    if (f.failFeedAt && after === f.failFeedAt) return new Response('oops', { status: 500 });
    const start = after ? Number(after.slice(1)) : 0;
    const page = f.gps.slice(start, start + f.pageSize);
    const byV = new Map<string, any[]>();
    for (const g of page) byV.set(g.v, [...(byV.get(g.v) ?? []), { time: g.time, latitude: g.lat, longitude: g.lng }]);
    const end = start + page.length;
    return Response.json({ data: [...byV].map(([id, gps]) => ({ id, name: id, gps })), pagination: { endCursor: `c${end}`, hasNextPage: end < f.gps.length } });
  }
  if (path === '/fleet/hos/logs') {
    const s = Date.parse(u.searchParams.get('startTime')!), e = Date.parse(u.searchParams.get('endTime')!);
    const logs = f.pc.filter((p) => Date.parse(p.start) < e && Date.parse(p.end) > s).map((p) => ({ hosStatusType: 'personalConveyance', logStartTime: p.start, logEndTime: p.end, vehicle: { id: p.v } }));
    return Response.json({ data: [{ driver: { id: 'sd1' }, hosLogs: logs }], pagination: { hasNextPage: false } });
  }
  if (path === '/fleet/hos/clocks') {
    if (f.clocksFail) return new Response('down', { status: 503 });
    return Response.json({ data: [
      { driver: { id: 'sd1', name: 'Ana Lopez' }, clocks: { drive: { driveRemainingDurationMs: 370 * MIN }, shift: { shiftRemainingDurationMs: 500 * MIN }, cycle: { cycleRemainingDurationMs: 2400 * MIN } } },
      { driver: { id: 'sd2', name: 'Bob Ray' }, clocks: { drive: { driveRemainingDurationMs: 60 * MIN }, shift: { shiftRemainingDurationMs: 60 * MIN }, cycle: { cycleRemainingDurationMs: 60 * MIN } } },
    ], pagination: { hasNextPage: false } });
  }
  if (path === '/fleet/reports/ifta/vehicle') {
    const key = `${u.searchParams.get('year')}-${String(MONTHS.indexOf(u.searchParams.get('month')!) + 1).padStart(2, '0')}`;
    f.iftaMonths.push(key);
    const rows = f.ifta[key] ?? [];
    const vs = [...new Set(rows.map((r) => r.v))];
    return Response.json({ data: { vehicleReports: vs.map((v) => ({ vehicle: { id: v, name: v }, jurisdictions: rows.filter((r) => r.v === v).map((r) => ({ jurisdiction: r.j, totalMeters: r.m, taxableMeters: r.m })) })) } });
  }
  return new Response('?', { status: 404 });
}

async function motive(req: Request, u: URL, path: string) {
  if (path === '/oauth/authorize') return authorize(u, 'motive');
  if (path === '/oauth/token') return oauthToken(req, 'motive');
  if (path === '/oauth/revoke') { f.revoked.push(new URLSearchParams(await req.text()).get('token') ?? ''); return Response.json({}); }
  const account = authed(req);
  f.hits.push({ at: Date.now(), path: `motive${path}`, account: account ?? undefined, acct: tokAccount(req) });
  if (!account) return Response.json({ error_message: 'Unauthorized' }, { status: 401 });
  const d = f.motive[account];
  const page = Number(u.searchParams.get('page_no') ?? 1);
  const pg = <T,>(list: T[]) => (page === 1 ? list : []);
  if (path === '/v1/vehicles') return Response.json({ vehicles: pg(d.vehicles.map((v) => ({ vehicle: v }))) });
  if (path === '/v1/users') return Response.json({ users: pg(d.drivers.map((x) => ({ user: x }))) });
  if (path === '/v1/vehicle_locations') return Response.json({ vehicles: pg(d.vehicles.map((v) => ({ vehicle: { id: v.id, number: v.number, current_location: d.locations[v.id] ?? null } }))) });
  if (path === '/v1/available_time') return Response.json({ users: pg(d.hours.map((x) => ({ user: x }))) });
  if (path === '/v1/ifta/trips') {
    const s = u.searchParams.get('start_date')!, e = u.searchParams.get('end_date')!;
    return Response.json({ ifta_trips: pg(d.trips.filter((t) => t.date >= s && t.date <= e).map((t) => ({ ifta_trip: t }))) });
  }
  return new Response('?', { status: 404 });
}

async function geotab(req: Request, path: string) {
  const server = path.split('/')[1];
  const { method, params } = (await req.json()) as any;
  const err = (name: string) => Response.json({ error: { message: name, errors: [{ name }] } });
  if (method === 'Authenticate') {
    f.geoAuth++;
    if (server !== 'my.geotab.com') return err('InvalidUserException');
    if (params.password !== 'right-pass' || params.userName !== 'haulbook-api') return err('InvalidUserException');
    const sid = `s_${rnd()}`;
    f.geoSessions.add(sid);
    return Response.json({ result: { credentials: { database: params.database, userName: params.userName, sessionId: sid }, path: 'my9.geotab.com' } });
  }
  // Everything after Authenticate must go to the server Geotab named.
  if (server !== 'my9.geotab.com') { f.geoWrongServer++; return err('DbUnavailableException'); }
  if (!f.geoSessions.has(params.credentials?.sessionId)) return err('InvalidUserException');
  if (params.typeName === 'Device') return Response.json({ result: [{ id: 'b1', name: 'Truck 31' }, { id: 'b2', name: 'Spare' }] });
  if (params.typeName === 'User') return Response.json({ result: [{ id: 'gu1', name: 'carl@x', firstName: 'Carl', lastName: 'Diaz' }] });
  if (params.typeName === 'DutyStatusAvailability') return Response.json({ result: [{ driver: { id: 'gu1' }, driving: '04:30:00', duty: '07:00:00', cycle: '1.10:00:00' }] });
  if (params.typeName === 'FuelTaxDetail') return Response.json({ result: [
    { id: 'ftd1', device: { id: 'b1' }, jurisdiction: 'KS', enterTime: new Date(Date.now() - 30 * H).toISOString(), exitTime: new Date(Date.now() - 28 * H).toISOString(), enterOdometer: 1000, exitOdometer: 1160.934 },
    { id: 'ftd2', device: { id: 'b1' }, jurisdiction: 'OK', enterTime: new Date(Date.now() - 28 * H).toISOString(), exitTime: new Date(Date.now() - 27 * H).toISOString(), enterOdometer: 1160.934, exitOdometer: 1241.401 },
  ] });
  if (method === 'GetFeed' && params.typeName === 'LogRecord') {
    f.geoFeedCalls.push(Date.now());
    f.geoFeedFrom.push(params.fromVersion);
    if (f.geoBacklog) {
      const n = Number(params.fromVersion ?? 0);
      return Response.json({ result: { data: Array.from({ length: params.resultsLimit }, (_, i) => ({ device: { id: 'b2' }, dateTime: new Date(Date.now() - (i + 1) * 1000).toISOString(), latitude: 1, longitude: 1 })), toVersion: String(n + 1).padStart(16, '0') } });
    }
    const from = Number(params.fromVersion ?? 0);
    const data = f.geoFeed.slice(from, from + 3);
    if (f.geoBadOnce && from > 0) { f.geoBadOnce = false; return Response.json({ result: { data: [{ ...data[0], dateTime: 'garbage' }], toVersion: String(from + data.length).padStart(16, '0') } }); }
    return Response.json({ result: { data, toVersion: String(from + data.length).padStart(16, '0') } });
  }
  return err('UnknownMethod');
}

const fake = Bun.serve({
  port: Number(Bun.env.FAKE_ELD_PORT ?? 4133),
  async fetch(req) {
    const u = new URL(req.url);
    const [, vendor, ...rest] = u.pathname.split('/');
    const path = '/' + rest.join('/');
    if (vendor === 'samsara') return samsara(req, u, path);
    if (vendor === 'motive') return motive(req, u, path);
    if (vendor === 'geotab') return geotab(req, path);
    return new Response('?', { status: 404 });
  },
});
afterAll(async () => { fake.stop(true); await db.close(); });
const sam1Hits = () => f.hits.filter((h) => h.acct === 'sam1').length;

const health: any = await fetch(API + '/health').then((r) => r.json()).catch(() => ({}));
const ready = health?.eld?.samsara && health?.eld?.motive && health?.eld?.geotab;
if (!ready) console.warn('eld.test: API not started with the fake ELD settings (see the top of this file); skipping.');

// Connections left by earlier runs would call this run's fake: start clean.
beforeAll(async () => {
  if (ready) await db`delete from integrations where provider in ('samsara', 'motive', 'geotab')`;
});

// Times on yesterday's date (UTC), and "now".
const D = new Date(Date.now() - 24 * H).toISOString().slice(0, 10);
const y = (hhmm: string) => `${D}T${hhmm}:00.000Z`;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ym = new Date().toISOString().slice(0, 7);
const today = new Date();
const qStart = new Date(Date.UTC(today.getUTCFullYear(), Math.floor(today.getUTCMonth() / 3) * 3, 1)).toISOString().slice(0, 10);
const qEnd = new Date(Date.UTC(today.getUTCFullYear(), Math.floor(today.getUTCMonth() / 3) * 3 + 3, 1)).toISOString().slice(0, 10);

describe.skipIf(!ready)('ELD: Samsara', () => {
  let co: Awaited<ReturnType<typeof newCompany>>;
  let ana = '', bob = '', anaToken = '';
  let t12 = '', t15 = '', t14 = '';
  let load1 = '', load2 = '', load3 = '';

  beforeAll(async () => {
    for (const [k, [lat, lng]] of Object.entries(CITY))
      await db`insert into places (key, lat, lng, label, provider) values (${k.toUpperCase()}, ${lat}, ${lng}, ${k}, 'here')
        on conflict (key) do update set lat = excluded.lat, lng = excluded.lng, label = excluded.label, "fetchedAt" = now()`;
    co = await newCompany('Samsara');
    t12 = (await call('POST', '/trucks', co.token, { unit: 'Truck 12' })).json.id;
    t15 = (await call('POST', '/trucks', co.token, { unit: 'Truck 15', vin: '1FUJGLDR12LM34567' })).json.id;
    t14 = (await call('POST', '/trucks', co.token, { unit: 'Truck 14' })).json.id;
    const p = phone();
    ana = (await call('POST', '/drivers', co.token, { name: 'Ana Lopez', phone: p, pin: '654321', truck: 'Truck 12' })).json.id;
    bob = (await call('POST', '/drivers', co.token, { name: 'Robert Ray', phone: phone(), pin: '654321' })).json.id;
    anaToken = (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token;
    const book = (b: object) => call('POST', '/loads', co.token, { loadNumber: `E-${rnd()}`, brokerId: co.brokerId, rate: 2400, ...b });
    // 1: Tulsa -> Joplin yesterday. Truck 12 sits at the receiver 08:02-11:40 (2 h free): detention from ELD.
    load1 = (await book({ pickupCity: 'Tulsa, OK', deliveryCity: 'Joplin, MO', pickupAt: y('00:00'), deliveryAt: y('08:00'), driverId: ana, truckId: t12 })).json.id;
    // 2: Truck 15 at Springfield; the driver already reported detention there.
    load2 = (await book({ pickupCity: 'Wichita, KS', deliveryCity: 'Springfield, MO', pickupAt: y('00:00'), deliveryAt: y('08:00'), truckId: t15 })).json.id;
    // 3: Truck 14 on the road now: left Tulsa, 38 mi short of Joplin.
    load3 = (await book({ pickupCity: 'Tulsa, OK', deliveryCity: 'Joplin, MO', pickupAt: ago(6 * H), deliveryAt: new Date(Date.now() + 3 * H).toISOString(), truckId: t14 })).json.id;
    await call('PATCH', `/loads/${load3}`, co.token, { status: 'in_transit' });
    for (const l of [load1, load2]) await call('PATCH', `/loads/${l}`, co.token, { status: 'delivered', deliveredAt: y('12:00') });
    const rep = await call('POST', `/loads/${load2}/accessorials`, co.token, extraForm({ type: 'detention', arrivedAt: y('08:10'), departedAt: y('11:30'), stopCity: 'Springfield, MO', note: 'Driver says' }));
    expect(rep.status).toBe(201);

    const g: Gps[] = [];
    const add = (v: string, time: string, ll: { lat: number; lng: number }) => g.push({ v, time, lat: ll.lat, lng: ll.lng });
    // Truck 12 (sv1): arrive Joplin 08:02, linger, leave 11:40.
    add('sv1', y('07:40'), near('Joplin, MO', 0.2));
    add('sv1', y('08:02'), near('Joplin, MO', 0.002));
    for (const t of ['08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:20']) add('sv1', y(t), near('Joplin, MO', 0.001));
    add('sv1', y('11:40'), near('Joplin, MO', 0.05));
    add('sv1', y('12:10'), near('Joplin, MO', 0.3));
    // Personal conveyance at the pickup city in the evening: must not become a pickup visit.
    for (const t of ['18:00', '18:30', '19:00', '19:30', '20:20']) add('sv1', y(t), near('Tulsa, OK', 0.001));
    // Truck 15 (sv2): Springfield 08:05-11:45.
    add('sv2', y('08:05'), near('Springfield, MO', 0.001));
    add('sv2', y('09:00'), near('Springfield, MO', 0.001));
    add('sv2', y('11:00'), near('Springfield, MO', 0.001));
    add('sv2', y('11:45'), near('Springfield, MO', 0.2));
    // Unmatched vehicle: ignored.
    add('sv9', y('09:00'), near('Wichita, KS'));
    // Truck 14 (sv3): at the Tulsa pickup 5 h ago for 2 h 20 m, then on the road; a second point in the same 5 minutes is thinned.
    add('sv3', ago(5 * H), near('Tulsa, OK', 0.001));
    add('sv3', ago(4 * H), near('Tulsa, OK', 0.001));
    add('sv3', ago(2 * H - 20 * MIN), near('Tulsa, OK', 0.4));
    // Two points in one 5-minute slot, 4 to 9 minutes ago: the second is thinned.
    const slot = Math.floor((Date.now() - 4 * MIN) / 300_000) * 300_000;
    add('sv3', new Date(slot + 10_000).toISOString(), near('Joplin, MO', 0, -0.6872));
    add('sv3', new Date(slot + 40_000).toISOString(), near('Joplin, MO', 0, -0.6872));
    f.gps = g.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    f.pc = [{ v: 'sv1', start: y('17:55'), end: y('21:00') }];
    f.ifta[ym] = [{ v: 'sv1', j: 'TX', m: 160934.4 }, { v: 'sv1', j: 'OK', m: 80467.2 }];
  });

  // ---- 01 tokens at rest
  test('QuickBooks rows are left to plan 03 (QBO_TOKEN_KEY vault): ELD secrets handling never seals them', async () => {
    // Integration: QuickBooks keeps plan 03's own encryption, so secrets.ts (INTEGRATIONS_KEY) must not double-encrypt it.
    await db`insert into integrations ("companyId", provider, data) values (${co.companyId}, 'quickbooks', ${JSON.stringify({ realmId: 'realm-eld', accessToken: 'plain-access', refreshToken: 'plain-refresh', expiresAt: Date.now() + H })}::jsonb)`;
    expect((await call('GET', '/eld', co.token)).status).toBe(200);
    const [row] = await db`select data::text as d from integrations where "companyId" = ${co.companyId} and provider = 'quickbooks'`;
    expect(row.d).not.toContain('enc:v1:');
    await db`delete from integrations where "companyId" = ${co.companyId} and provider = 'quickbooks'`;
  });

  // ---- 02 connect Samsara and match
  test('a forged or expired state is rejected at the callback', async () => {
    const url = (await call('GET', '/eld/connect/samsara', co.token)).json.url as string;
    const state = new URL(url).searchParams.get('state')!;
    const bad = await fetch(`${API}/integrations/eld/samsara/callback?code=x&state=${encodeURIComponent(state.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')))}`);
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('connection failed');
    // A state made for Motive can't finish a Samsara connection.
    const other = await fetch(`${API}/integrations/eld/motive/callback?code=x&state=${encodeURIComponent(state)}`);
    expect(other.status).toBe(400);
    expect((await call('GET', '/eld', co.token)).json.providers.find((p: any) => p.provider === 'samsara').connected).toBe(false);
  });

  test('connect Samsara through its own approval page', async () => {
    const c = await call('GET', '/eld/connect/samsara', co.token);
    expect(c.status).toBe(200);
    expect(c.json.url).toContain('/samsara/oauth2/authorize?');
    const done = await approve(c.json.url);
    expect(done.status).toBe(200);
    expect(done.html).toContain('Samsara is connected');
    const [row] = await db`select data::text as d from integrations where "companyId" = ${co.companyId} and provider = 'samsara'`;
    expect(row.d).toContain('enc:v1:');
    expect(row.d).not.toMatch(/samsara_(at|rt)_/);
    const snap = await call('GET', '/snapshot', co.token);
    expect(snap.json.settings.integrations.eld.connected).toEqual(['samsara']);
  });

  test('vehicles and drivers are suggested by unit number, VIN and name; unmatched are listed', async () => {
    const o = (await call('GET', '/eld', co.token)).json;
    const v = (id: string) => o.vehicles.find((x: any) => x.externalId === id);
    expect([v('sv1').suggestedTruckId, v('sv1').suggestedBy]).toEqual([t12, 'unit']);
    expect([v('sv2').suggestedTruckId, v('sv2').suggestedBy]).toEqual([t15, 'vin']);
    expect([v('sv3').suggestedTruckId, v('sv3').suggestedBy]).toEqual([t14, 'unit']);
    expect(v('sv9').suggestedTruckId).toBeNull();
    expect(o.drivers.find((d: any) => d.externalId === 'sd1').suggestedDriverId).toBe(ana);
    expect(o.drivers.find((d: any) => d.externalId === 'sd2').suggestedDriverId).toBeNull();
    const m = await call('POST', '/eld/match', co.token, {
      vehicles: ['sv1', 'sv2', 'sv3'].map((x) => ({ provider: 'samsara', externalId: x, truckId: v(x).suggestedTruckId })),
      drivers: [{ provider: 'samsara', externalId: 'sd1', driverId: ana }],
    });
    expect(m.status).toBe(200);
    expect(m.json.unmatchedVehicles).toBe(1);
    expect(m.json.vehicles.filter((x: any) => !x.truckId).map((x: any) => x.name)).toEqual(['Yard Dog']);
    // Someone else's truck can't be linked.
    const other = await newCompany('Other');
    const theirs = (await call('POST', '/trucks', other.token, { unit: 'T1' })).json.id;
    expect((await call('POST', '/eld/match', co.token, { vehicles: [{ provider: 'samsara', externalId: 'sv9', truckId: theirs }] })).status).toBe(422);
  });

  // ---- 03 positions
  test('a crash mid-feed keeps the cursor of the last stored page, and the next sync carries on', async () => {
    f.failFeedAt = 'c8';
    const r = await call('POST', '/eld/sync', co.token);
    expect(r.status).toBe(200);
    expect(r.json.samsara.error).toContain('busy or down');
    const [c1] = await db`select data->>'cursor' as c from integrations where "companyId" = ${co.companyId} and provider = 'samsara'`;
    expect(c1.c).toBe('c8');
    f.failFeedAt = '';
    f.feedCursors = [];
    const r2 = await call('POST', '/eld/sync', co.token);
    expect(r2.json.samsara.error).toBeUndefined();
    expect(f.feedCursors[0]).toBe('c8');
  });

  test('positions are stored for matched trucks only, thinned to one per 5 minutes, without personal conveyance', async () => {
    const [n] = await db`select count(*)::int as n from truck_positions where "companyId" = ${co.companyId}`;
    // 26 points: 5 personal conveyance, 1 unmatched vehicle, 1 in the same 5 minutes as another -> 19.
    expect(f.gps.length).toBe(26);
    expect(n.n).toBe(19);
    // Replay the whole feed from the start (cursor lost): no duplicates.
    await db`update integrations set data = data - 'cursor' where "companyId" = ${co.companyId} and provider = 'samsara'`;
    await call('POST', '/eld/sync', co.token);
    const [n2] = await db`select count(*)::int as n from truck_positions where "companyId" = ${co.companyId}`;
    expect(n2.n).toBe(19);
  });

  test('a 429 is retried after Retry-After', async () => {
    f.fail429Once = true;
    f.feedTimes = [];
    const r = await call('POST', '/eld/sync', co.token);
    expect(r.json.samsara.error).toBeUndefined();
    expect(f.feedTimes.length).toBeGreaterThanOrEqual(2);
    expect(f.feedTimes[1] - f.feedTimes[0]).toBeGreaterThanOrEqual(1000);
  });

  test('Today and load detail show where the truck is, how old that is and how far to the delivery', async () => {
    const p = (await call('GET', '/eld/positions', co.token)).json.positions;
    const mine = p.find((x: any) => x.loadId === load3);
    expect(mine.unit).toBe('Truck 14');
    expect(mine.ageMin).toBeGreaterThanOrEqual(3);
    expect(mine.ageMin).toBeLessThan(10);
    expect(mine.near).toBe('Joplin, MO');
    expect(mine.nextStop).toMatchObject({ city: 'Joplin, MO', kind: 'delivery' });
    expect(mine.milesToNext).toBe(38);
    // Loads that aren't active don't show on Today.
    expect(p.find((x: any) => x.loadId === load1)).toBeUndefined();
    const d = (await call('GET', `/loads/${load3}/eld`, co.token)).json;
    expect(d.position.near).toBe('Joplin, MO');
    expect(d.stops[0].eld.departedAt).toBeTruthy();
  });

  test('drivers never see truck positions', async () => {
    expect((await call('GET', '/eld/positions', anaToken)).status).toBe(403);
    expect((await call('GET', `/loads/${load3}/eld`, anaToken)).status).toBe(403);
    expect((await call('GET', `/loads/${load1}/eld`, anaToken)).status).toBe(403);
    const snap = (await call('GET', '/snapshot', anaToken)).json;
    expect(JSON.stringify(snap)).not.toContain('"lat"');
    // The driver is told the ELD shares the truck's location.
    expect(snap.settings.integrations.eld.connected).toEqual(['samsara']);
  });

  test('positions older than 90 days are deleted', async () => {
    const old = Date.now() - 100 * 864e5;
    await db`insert into truck_positions ("companyId", "truckId", at, slot, lat, lng, source) values (${co.companyId}, ${t12}, ${new Date(old).toISOString()}, ${Math.floor(old / 300000)}, 1, 1, 'samsara')`;
    await cron();
    const [n] = await db`select count(*)::int as n from truck_positions where "truckId" = ${t12} and at < now() - interval '90 days'`;
    expect(n.n).toBe(0);
  });

  // ---- 04 arrive / depart and detention
  test('arrive 08:02, depart 11:40, 2 h free: a pending detention priced from the company rule', async () => {
    const accs = (await call('GET', '/snapshot', co.token)).json.accessorials.filter((a: any) => a.loadId === load1);
    expect(accs.length).toBe(1);
    const a = accs[0];
    expect(a).toMatchObject({ type: 'detention', status: 'pending', source: 'eld', stopCity: 'Joplin, MO', arrivedAt: y('08:02'), departedAt: y('11:40'), customerRate: 50 });
    // 3 h 38 m at the dock - 2 h free = 1 h 38 m, billed in quarter hours by the company rule.
    expect(a.quantity).toBe(1.75);
    const v = (await call('GET', `/loads/${load1}/eld`, co.token)).json;
    expect(v.stops[1].eld).toEqual({ arrivedAt: y('08:02'), departedAt: y('11:40') });
    // Personal conveyance at the pickup city in the evening made no pickup visit.
    expect(v.stops[0].eld).toEqual({ arrivedAt: null, departedAt: null });
  });

  test('nothing reaches the invoice until the office approves it', async () => {
    const inv = (await call('POST', `/loads/${load1}/invoice/draft`, co.token)).json;
    expect(JSON.stringify(inv.lines)).not.toContain('Detention');
    const a = (await call('GET', '/snapshot', co.token)).json.accessorials.find((x: any) => x.loadId === load1);
    expect((await call('PATCH', `/accessorials/${a.id}`, co.token, { status: 'approved' })).status).toBe(200);
    const inv2 = (await call('POST', `/loads/${load1}/invoice/draft`, co.token)).json;
    expect(JSON.stringify(inv2.lines)).toContain('Detention');
  });

  test('a driver-reported detention is shown beside the ELD times, with no second extra', async () => {
    const accs = (await call('GET', '/snapshot', co.token)).json.accessorials.filter((a: any) => a.loadId === load2);
    expect(accs.length).toBe(1);
    const v = (await call('GET', `/loads/${load2}/eld`, co.token)).json;
    expect(v.stops[1]).toMatchObject({ city: 'Springfield, MO', eld: { arrivedAt: y('08:05'), departedAt: y('11:45') }, driver: { arrivedAt: y('08:10'), departedAt: y('11:30') }, eldExtra: null });
    // Syncing again doesn't change that.
    await call('POST', '/eld/sync', co.token);
    expect((await call('GET', '/snapshot', co.token)).json.accessorials.filter((a: any) => a.loadId === load2).length).toBe(1);
  });

  test('a stop that cannot be placed falls back to the driver with a note', async () => {
    const l = (await call('POST', '/loads', co.token, { loadNumber: `E-${rnd()}`, brokerId: co.brokerId, rate: 900, pickupCity: 'Tulsa, OK', deliveryCity: 'Nowhereville, ZZ', pickupAt: y('00:00'), deliveryAt: y('08:00'), truckId: t12 })).json;
    const v = (await call('GET', `/loads/${l.id}/eld`, co.token)).json;
    expect(v.stops[1].placed).toBe(false);
    expect(v.note).toContain("Couldn't place Nowhereville, ZZ");
  });

  // ---- 05 IFTA
  test('IFTA miles by jurisdiction match the vendor report, and recent rows are refetched', async () => {
    const r = (await call('GET', `/eld/ifta?truckId=${t12}&from=${qStart}&to=${qEnd}`, co.token)).json.rows;
    expect(r.map((x: any) => [x.jurisdiction, x.miles, x.source])).toEqual([['OK', 50, 'samsara'], ['TX', 100, 'samsara']]);
    expect(r.every((x: any) => x.mayChange)).toBe(true);
    expect(f.iftaMonths).toContain(`${qStart.slice(0, 7)}`); // first run: the whole quarter so far
    f.ifta[ym] = [{ v: 'sv1', j: 'TX', m: 193121.28 }, { v: 'sv1', j: 'OK', m: 80467.2 }];
    await call('POST', '/eld/sync', co.token);
    const r2 = (await call('GET', `/eld/ifta?truckId=${t12}&from=${qStart}&to=${qEnd}`, co.token)).json.rows;
    expect(r2.find((x: any) => x.jurisdiction === 'TX').miles).toBe(120);
    const [n] = await db`select count(*)::int as n from eld_ifta where "companyId" = ${co.companyId}`;
    expect(n.n).toBe(2);
  });

  test('filed IFTA rows are kept at least 4 years', async () => {
    const r = await call('POST', '/eld/ifta/filed', co.token, { from: qStart, to: qEnd });
    expect(r.json.rows).toBe(2);
    expect(Date.parse(r.json.keepUntil)).toBeGreaterThanOrEqual(Date.now() + 4 * 365 * 864e5);
    await cron();
    await call('POST', '/eld/sync', co.token);
    const [n] = await db`select count(*)::int as n, min("keepUntil")::text as k from eld_ifta where "companyId" = ${co.companyId}`;
    expect(n.n).toBe(2);
    expect(n.k).toBe(r.json.keepUntil);
  });

  // ---- 06 hours left
  test('hours left show for matched drivers only, as of now', async () => {
    const r = (await call('GET', `/eld/hours?driverIds=${ana},${bob}`, co.token)).json;
    expect(r.error).toBeNull();
    expect(r.hours).toHaveLength(1);
    expect(r.hours[0]).toMatchObject({ driverId: ana, driveMin: 370, shiftMin: 500, cycleMin: 2400, provider: 'samsara' });
    expect(Math.abs(Date.parse(r.hours[0].asOf) - Date.now())).toBeLessThan(60_000);
  });

  test('a vendor error hides the hours and never blocks assigning', async () => {
    f.clocksFail = true;
    await call('POST', '/eld/match', co.token, {}); // clears the 15-minute cache
    const r = await call('GET', `/eld/hours?driverIds=${ana}`, co.token);
    expect(r.status).toBe(200);
    expect(r.json.hours).toEqual([]);
    expect(r.json.error).toContain('not available');
    expect((await call('PATCH', `/loads/${load2}`, co.token, { driverId: ana, truckId: t15 })).status).toBe(200);
    f.clocksFail = false;
  });

  // ---- 01 refresh under a lock
  test('two requests that both need a new token make one refresh call, and never reuse a refresh token', async () => {
    for (const t of f.access.values()) t.exp = Date.now() - 1; // the vendor expired every access token early
    await call('POST', '/eld/match', co.token, {});
    const before = f.refreshCalls;
    const [a, b] = await Promise.all([call('GET', `/eld/hours?driverIds=${ana}`, co.token), call('GET', `/eld/hours?driverIds=${ana}`, co.token)]);
    expect(a.json.hours[0]?.driveMin).toBe(370);
    expect(b.json.hours[0]?.driveMin).toBe(370);
    expect(f.refreshCalls - before).toBe(1);
    expect(f.reuse).toBe(0);
  });

  test('when the app is removed in Samsara the office sees "Reconnect Samsara"', async () => {
    f.removed.add('sam1');
    const r = await call('POST', '/eld/sync', co.token);
    expect(r.json.samsara.error).toContain('Reconnect Samsara');
    const p = (await call('GET', '/eld', co.token)).json.providers.find((x: any) => x.provider === 'samsara');
    expect(p).toMatchObject({ connected: true, status: 'broken' });
    expect(p.lastError).toContain('Reconnect Samsara');
    // A broken connection isn't polled.
    const hits = sam1Hits();
    await cron();
    expect(sam1Hits()).toBe(hits);
    // Reconnecting fixes it.
    f.removed.delete('sam1');
    await approve((await call('GET', '/eld/connect/samsara', co.token)).json.url);
    expect((await call('GET', '/eld', co.token)).json.providers.find((x: any) => x.provider === 'samsara').status).toBe('connected');
  });

  test('disconnect forgets the tokens, revokes them at Samsara and stops syncing', async () => {
    const r = await call('POST', '/eld/disconnect/samsara', co.token, {});
    expect(r.status).toBe(200);
    expect(f.revoked.some((t) => t.startsWith('samsara_rt_'))).toBe(true);
    const [row] = await db`select 1 from integrations where "companyId" = ${co.companyId} and provider = 'samsara'`;
    expect(row).toBeUndefined();
    const hits = sam1Hits();
    await cron();
    expect(sam1Hits()).toBe(hits);
    // Delete the data too, when asked.
    await approve((await call('GET', '/eld/connect/samsara', co.token)).json.url);
    await call('POST', '/eld/disconnect/samsara', co.token, { deleteData: true });
    const [n] = await db`select count(*)::int as n from truck_positions where "companyId" = ${co.companyId}`;
    expect(n.n).toBe(0);
    const [t] = await db`select "eldVehicleId" from trucks where id = ${t12}`;
    expect(t.eldVehicleId).toBeNull();
  });
});

describe.skipIf(!ready)('ELD: Motive', () => {
  let a: Awaited<ReturnType<typeof newCompany>>, b: Awaited<ReturnType<typeof newCompany>>;
  let truckA = '', truckB = '', driverA = '', loadA = '';

  beforeAll(async () => {
    a = await newCompany('Motive A');
    b = await newCompany('Motive B');
    truckA = (await call('POST', '/trucks', a.token, { unit: '501' })).json.id;
    truckB = (await call('POST', '/trucks', b.token, { unit: '501' })).json.id;
    driverA = (await call('POST', '/drivers', a.token, { name: 'Dee Park', phone: phone(), pin: '123456' })).json.id;
    loadA = (await call('POST', '/loads', a.token, { loadNumber: `M-${rnd()}`, brokerId: a.brokerId, rate: 1800, pickupCity: 'Wichita, KS', deliveryCity: 'Tulsa, OK', pickupAt: ago(10 * H), deliveryAt: ago(2 * H), truckId: truckA })).json.id;
    await call('PATCH', `/loads/${loadA}`, a.token, { status: 'in_transit' });
    f.motive.motA = {
      vehicles: [{ id: 9001, number: '501', vin: null }],
      drivers: [{ id: 7001, first_name: 'Dee', last_name: 'Park', role: 'driver' }],
      locations: { 9001: { ...(({ lat, lng }) => ({ lat, lon: lng }))(near('Tulsa, OK', 0.001)), located_at: ago(5 * H) } },
      trips: [{ id: 1, date: new Date().toISOString().slice(0, 10), jurisdiction: 'KS', vehicle: { id: 9001, number: '501' }, distance: 140.2 }, { id: 2, date: new Date().toISOString().slice(0, 10), jurisdiction: 'OK', vehicle: { id: 9001, number: '501' }, distance: 75.5 }],
      hours: [{ id: 7001, first_name: 'Dee', last_name: 'Park', available_time: { drive: 6 * 3600 + 600, shift: 9 * 3600, cycle: 40 * 3600 } }],
    };
    f.motive.motB = {
      vehicles: [{ id: 9101, number: '501', vin: null }], drivers: [], trips: [{ id: 3, date: new Date().toISOString().slice(0, 10), jurisdiction: 'TX', vehicle: { id: 9101 }, distance: 999 }], hours: [],
      locations: { 9101: { lat: 29.76, lon: -95.37, located_at: ago(3 * MIN) } },
    };
  });

  test('connect Motive for two fleets with their own Motive accounts', async () => {
    f.codeExpiresIn = 100; // shorter than HaulBook's 2-minute margin: the first call refreshes
    f.nextAccount.motive = 'motA';
    expect((await approve((await call('GET', '/eld/connect/motive', a.token)).json.url)).html).toContain('Motive is connected');
    f.nextAccount.motive = 'motB';
    expect((await approve((await call('GET', '/eld/connect/motive', b.token)).json.url)).html).toContain('Motive is connected');
    f.codeExpiresIn = 3600;
    const o = (await call('GET', '/eld', a.token)).json;
    expect(o.vehicles.map((v: any) => [v.externalId, v.suggestedTruckId])).toEqual([['9001', truckA]]);
    expect(o.drivers.map((d: any) => [d.name, d.suggestedDriverId])).toEqual([['Dee Park', driverA]]);
    await call('POST', '/eld/match', a.token, { vehicles: [{ provider: 'motive', externalId: '9001', truckId: truckA }], drivers: [{ provider: 'motive', externalId: '7001', driverId: driverA }] });
    await call('POST', '/eld/match', b.token, { vehicles: [{ provider: 'motive', externalId: '9101', truckId: truckB }] });
  });

  test('positions, arrival, hours and IFTA work through the same screens', async () => {
    // At the Tulsa receiver from 5 h ago; then the truck leaves.
    await call('POST', '/eld/sync', a.token);
    f.motive.motA.locations[9001] = { ...(({ lat, lng }) => ({ lat, lon: lng }))(near('Tulsa, OK', 0.001)), located_at: ago(2 * H) };
    await cron();
    f.motive.motA.locations[9001] = { ...(({ lat, lng }) => ({ lat, lon: lng }))(near('Tulsa, OK', 0.3)), located_at: ago(MIN) };
    await cron();
    const v = (await call('GET', `/loads/${loadA}/eld`, a.token)).json;
    expect(Date.parse(v.stops[1].eld.arrivedAt)).toBeLessThan(Date.now() - 4.9 * H);
    expect(v.stops[1].eld.departedAt).toBeTruthy();
    expect(v.position.near).toBe('Tulsa, OK');
    const accs = (await call('GET', '/snapshot', a.token)).json.accessorials.filter((x: any) => x.loadId === loadA);
    expect(accs).toHaveLength(1);
    expect(accs[0]).toMatchObject({ source: 'eld', status: 'pending', quantity: 3 });
    const h = (await call('GET', `/eld/hours?driverIds=${driverA}`, a.token)).json.hours;
    expect(h[0]).toMatchObject({ driverId: driverA, driveMin: 370, shiftMin: 540, cycleMin: 2400, provider: 'motive' });
    const r = (await call('GET', `/eld/ifta?truckId=${truckA}&from=${qStart}&to=${qEnd}`, a.token)).json.rows;
    expect(r.map((x: any) => [x.jurisdiction, x.miles, x.source])).toEqual([['KS', 140.2, 'motive'], ['OK', 75.5, 'motive']]);
  });

  test('single-use refresh tokens: the fake rejects a reused one, and HaulBook never reuses one', async () => {
    const used = [...f.refresh.entries()].find(([, r]) => r.used && r.provider === 'motive')![0];
    const again = await fetch(`http://127.0.0.1:${fake.port}/motive/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: used, client_id: 'motive_test_x', client_secret: 'motive_secret_x' }),
    });
    expect(again.status).toBe(400);
    expect(((await again.json()) as any).error).toBe('invalid_grant');
    const base = f.reuse; // that one was the test's, on purpose
    // Expire everything and work through several requests: each refresh uses the latest token.
    for (let i = 0; i < 3; i++) {
      for (const t of f.access.values()) t.exp = Date.now() - 1;
      await call('POST', '/eld/sync', a.token);
      await call('POST', '/eld/sync', b.token);
    }
    expect(f.reuse).toBe(base);
    const p = (await call('GET', '/eld', a.token)).json.providers.find((x: any) => x.provider === 'motive');
    expect(p.status).toBe('connected');
  });

  test("each fleet's data stays with that fleet", async () => {
    const oa = (await call('GET', '/eld', a.token)).json, ob = (await call('GET', '/eld', b.token)).json;
    expect(oa.vehicles.map((v: any) => v.externalId)).toEqual(['9001']);
    expect(ob.vehicles.map((v: any) => v.externalId)).toEqual(['9101']);
    const [pa] = await db`select count(*)::int as n from truck_positions where "companyId" = ${a.companyId} and "truckId" = ${truckB}`;
    expect(pa.n).toBe(0);
    const [pb] = await db`select count(*)::int as n from truck_positions where "companyId" = ${b.companyId} and "truckId" = ${truckA}`;
    expect(pb.n).toBe(0);
    const rb = (await call('GET', `/eld/ifta?truckId=${truckB}&from=${qStart}&to=${qEnd}`, b.token)).json.rows;
    expect(rb.map((x: any) => x.jurisdiction)).toEqual(['TX']);
    expect((await call('GET', `/eld/ifta?truckId=${truckB}&from=${qStart}&to=${qEnd}`, a.token)).json.rows).toEqual([]);
    expect((await call('GET', `/loads/${loadA}/eld`, b.token)).status).toBe(404);
    // Every Motive call for fleet A used fleet A's token.
    const [ia] = await db`select count(*)::int as n from eld_ifta where "companyId" = ${a.companyId} and jurisdiction = 'TX'`;
    expect(ia.n).toBe(0);
  });
});

describe.skipIf(!ready)('ELD: Geotab', () => {
  let co: Awaited<ReturnType<typeof newCompany>>;
  let truck = '', carl = '';
  beforeAll(async () => {
    co = await newCompany('Geotab');
    truck = (await call('POST', '/trucks', co.token, { unit: 'Truck 31' })).json.id;
    carl = (await call('POST', '/drivers', co.token, { name: 'Carl Diaz', phone: phone(), pin: '123456' })).json.id;
    f.geoFeed = [
      { device: { id: 'b1' }, dateTime: ago(40 * MIN), latitude: CITY['Wichita, KS'][0], longitude: CITY['Wichita, KS'][1] },
      { device: { id: 'b1' }, dateTime: ago(30 * MIN), latitude: CITY['Wichita, KS'][0] + 0.1, longitude: CITY['Wichita, KS'][1] },
      { device: { id: 'b2' }, dateTime: ago(25 * MIN), latitude: 1, longitude: 1 },
      { device: { id: 'b1' }, dateTime: ago(20 * MIN), latitude: CITY['Wichita, KS'][0] + 0.2, longitude: CITY['Wichita, KS'][1] },
      { device: { id: 'b1' }, dateTime: ago(10 * MIN), latitude: CITY['Wichita, KS'][0] + 0.3, longitude: CITY['Wichita, KS'][1] },
    ];
  });

  test('wrong credentials give a plain message that names the Geotab admin step', async () => {
    const r = await call('POST', '/eld/geotab', co.token, { database: 'hb_test', userName: 'haulbook-api', password: 'nope' });
    expect(r.status).toBe(422);
    expect(r.json.error).toContain('Geotab admin');
    expect(r.json.error).toContain('API user');
  });

  test('connect with an API user; the session is reused and the path server is followed', async () => {
    const before = f.geoAuth;
    const r = await call('POST', '/eld/geotab', co.token, { database: 'hb_test', userName: 'haulbook-api', password: 'right-pass' });
    expect(r.status).toBe(200);
    expect(r.json.providers.find((p: any) => p.provider === 'geotab')).toMatchObject({ connected: true, status: 'connected', database: 'hb_test' });
    const [row] = await db`select data::text as d from integrations where "companyId" = ${co.companyId} and provider = 'geotab'`;
    expect(row.d).not.toContain('right-pass');
    expect(row.d).toContain('my9.geotab.com');
    await call('POST', '/eld/match', co.token, { vehicles: [{ provider: 'geotab', externalId: 'b1', truckId: truck }], drivers: [{ provider: 'geotab', externalId: 'gu1', driverId: carl }] });
    await call('POST', '/eld/sync', co.token);
    await call('POST', '/eld/sync', co.token);
    expect(f.geoAuth - before).toBe(1);
    expect(f.geoWrongServer).toBe(0);
  });

  test('toVersion is saved only after the batch is stored', async () => {
    const [n] = await db`select count(*)::int as n from truck_positions where "truckId" = ${truck}`;
    expect(n.n).toBe(4); // b2 isn't matched
    const [v] = await db`select data->>'feedVersion' as v from integrations where "companyId" = ${co.companyId} and provider = 'geotab'`;
    expect(Number(v.v)).toBe(5);
    // A batch that fails to store leaves the version where it was: the next run asks for the same batch again.
    f.geoFeed.push({ device: { id: 'b1' }, dateTime: ago(5 * MIN), latitude: CITY['Wichita, KS'][0] + 0.4, longitude: CITY['Wichita, KS'][1] });
    f.geoBadOnce = true;
    f.geoFeedFrom = [];
    const r = await call('POST', '/eld/sync', co.token);
    expect(r.json.geotab.error).toBeTruthy();
    const [v2] = await db`select data->>'feedVersion' as v from integrations where "companyId" = ${co.companyId} and provider = 'geotab'`;
    expect(Number(v2.v)).toBe(5);
    await call('POST', '/eld/sync', co.token);
    expect(f.geoFeedFrom).toEqual(['0000000000000005', '0000000000000005']);
    const [n2] = await db`select count(*)::int as n from truck_positions where "truckId" = ${truck}`;
    expect(n2.n).toBe(5);
  });

  test('hours and IFTA from Geotab', async () => {
    const h = (await call('GET', `/eld/hours?driverIds=${carl}`, co.token)).json.hours;
    expect(h[0]).toMatchObject({ driverId: carl, driveMin: 270, shiftMin: 420, cycleMin: 2040, provider: 'geotab' });
    const r = (await call('GET', `/eld/ifta?truckId=${truck}&from=${qStart}&to=${qEnd}`, co.token)).json.rows;
    expect(r.map((x: any) => [x.jurisdiction, x.miles])).toEqual([['KS', 100], ['OK', 50]]);
  });

  test('GetFeed stays under 60 calls a minute per database', async () => {
    const busy = await newCompany('Geotab busy');
    await call('POST', '/eld/geotab', busy.token, { database: `hb_busy_${rnd()}`, userName: 'haulbook-api', password: 'right-pass' });
    f.geoBacklog = true;
    f.geoFeedCalls = [];
    let more = false;
    for (let i = 0; i < 4; i++) more = (await call('POST', '/eld/sync', busy.token)).json.geotab.more ?? more;
    f.geoBacklog = false;
    const inMinute = f.geoFeedCalls.filter((t) => t > Date.now() - 60_000).length;
    expect(inMinute).toBeGreaterThan(20);
    expect(inMinute).toBeLessThanOrEqual(60);
    expect(more).toBe(true);
  }, 60_000);
});
