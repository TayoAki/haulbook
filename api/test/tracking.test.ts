// Broker tracking link (plan 08) over HTTP, acting like the office, the driver's phone and the broker's browser:
// links (create, one active, revoke, history), the public page (what it shows and never shows, stale, delivered,
// expired, 404, rate limit), the map picture and ETA (fake Mapbox: caching, failure), auto-send at pickup (fake
// Resend), the driver push and live-share state. Needs the API started like `./dev.sh api`:
//   MAPBOX_SERVER_TOKEN=sk.test_x MAPBOX_API_BASE=http://127.0.0.1:<FAKE_MAPBOX_PORT> RESEND_API_KEY=re_test_x ...
//   EXPO_ACCESS_TOKEN=expo_test_x EXPO_PUSH_API_BASE=http://127.0.0.1:<FAKE_EXPO_PORT>
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { ownMapCaches } from './helpers';

// This file's fake map service answers in its own way: start from empty shared map caches (helpers.ts).
ownMapCaches();

const ROOT = Bun.env.API_URL ?? 'http://127.0.0.1:3208';
const API = ROOT + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_f08');
const rnd = () => Math.random().toString(36).slice(2, 8);
const H = 36e5, M = 6e4;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const phone = () => `8${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
const sha = (t: string) => new Bun.CryptoHasher('sha256').update(t).digest('hex');

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
/** The broker's browser. Each request comes from its own address so the per-IP limit only bites where it is tested (and reruns against the same server don't add up). */
const open = async (url: string, ip = `2001:db8::${rnd()}`) => {
  const res = await fetch(url.replace(/^https?:\/\/[^/]+/, ROOT), { headers: { 'x-forwarded-for': `10.0.0.1, ${ip}` } });
  return { status: res.status, headers: res.headers, body: res.headers.get('content-type')?.startsWith('text/') ? await res.text() : '', bytes: res.headers.get('content-type')?.startsWith('image/') ? new Uint8Array(await res.arrayBuffer()) : null };
};

// ---- fake Mapbox: Directions and Static Images; counts calls; can be "down"
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const mb = { routes: [] as string[], images: [] as string[], directionsDown: false };
const fakeMapbox = Bun.serve({
  port: Number(Bun.env.FAKE_MAPBOX_PORT ?? 4718),
  fetch(req) {
    const u = new URL(req.url);
    if (u.searchParams.get('access_token') !== 'sk.test_x') return Response.json({ message: 'Not Authorized' }, { status: 401 });
    if (u.pathname.startsWith('/directions/v5/mapbox/driving-traffic/')) {
      mb.routes.push(u.pathname + u.search);
      if (mb.directionsDown) return Response.json({ message: 'down' }, { status: 503 });
      return Response.json({ code: 'Ok', routes: [{ duration: 2 * 3600 + 15 * 60, distance: 210_000, geometry: 'mfp_I~hbpAaE' }] });
    }
    if (u.pathname.startsWith('/styles/v1/')) {
      mb.images.push(decodeURIComponent(u.pathname));
      return new Response(PNG, { headers: { 'content-type': 'image/png' } });
    }
    return new Response('?', { status: 404 });
  },
});
// ---- fake HERE (facility pins from plan 07), fake Resend, fake Expo push
const PLACES: Record<string, [number, number]> = {
  '4606 commerce dr, nashville, tn 37211': [36.0901, -86.7406],
  '9035 industrial pkwy, atlanta, ga 30336': [33.7381, -84.5503],
};
const fakeHere = Bun.serve({
  port: Number(Bun.env.FAKE_HERE_PORT ?? 4121),
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/geocode') {
      const hit = PLACES[(u.searchParams.get('q') ?? '').toLowerCase()];
      return Response.json({ items: hit ? [{ title: 'x', position: { lat: hit[0], lng: hit[1] }, address: { label: 'x' } }] : [] });
    }
    if (u.pathname === '/routes') return Response.json({ routes: [{ id: 'r', sections: [{ summary: { length: 400 * 1609.344 } }] }] });
    return new Response('?', { status: 404 });
  },
});
const emails: any[] = [];
const fakeResend = Bun.serve({
  port: Number(Bun.env.FAKE_RESEND_PORT ?? 4111),
  async fetch(req) {
    if (new URL(req.url).pathname === '/emails' && req.method === 'POST') {
      const body: any = await req.json();
      emails.push(body);
      return Response.json({ id: `re_${rnd()}${rnd()}` });
    }
    return Response.json({ data: [] });
  },
});
const pushes: { to: string; title: string; body: string }[] = [];
const fakeExpo = Bun.serve({
  port: Number(Bun.env.FAKE_EXPO_PORT ?? 4112),
  async fetch(req) {
    if (new URL(req.url).pathname === '/--/api/v2/push/send') {
      const m = (await req.json()) as any[];
      pushes.push(...m);
      return Response.json({ data: m.map(() => ({ status: 'ok', id: `tk-${rnd()}` })) });
    }
    return Response.json({ data: {} });
  },
});
afterAll(() => { fakeMapbox.stop(true); fakeHere.stop(true); fakeResend.stop(true); fakeExpo.stop(true); db.close(); });

async function waitFor<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(50);
  }
}

const health: any = await fetch(API + '/health').then((r) => r.json()).catch(() => ({}));
const ready = health?.tracking?.map && health?.email && health?.push && health?.gps?.geocoder;
if (!ready) console.warn('tracking.test: API not started with the fake Mapbox, Resend, HERE and Expo push (./dev.sh api); skipping.');

describe.skipIf(!ready)('broker tracking link', () => {
  let office = '', driver = '', driverId = '', driverPhone = '', brokerId = '';
  const driverPush = `ExponentPushToken[trk-${rnd()}]`;
  const book = async (b: Record<string, unknown> = {}) => {
    const r = await call('POST', '/loads', office, {
      loadNumber: `T-${rnd()}`, brokerId, driverId, pickupCity: 'Nashville, TN', deliveryCity: 'Atlanta, GA',
      pickupAt: ago(2 * H), deliveryAt: ago(-6 * H), rate: 2765.5, driverPay: 912.25,
      pickupAddress: '4606 Commerce Dr, Nashville, TN 37211', deliveryAddress: '9035 Industrial Pkwy, Atlanta, GA 30336', ...b,
    });
    expect(r.status).toBe(201);
    return r.json;
  };
  const pickUp = (loadId: string) => call('PATCH', `/loads/${loadId}`, driver, { status: 'in_transit' });
  const fix = (loadId: string, atMs: number, lat = 35.0, lng = -85.3) =>
    call('POST', `/loads/${loadId}/location`, driver, { deviceTime: new Date().toISOString(), events: [{ kind: 'fix', at: ago(atMs), lat, lng, accuracyM: 20, source: 'update' }] }, { 'idempotency-key': `b-${rnd()}${rnd()}` });
  const share = (loadId: string, b: Record<string, unknown> = {}) => call('POST', `/loads/${loadId}/tracking-links`, office, b);
  /** A load in transit with a fresh fix and an open link. */
  async function moving() {
    const load = await book();
    expect((await pickUp(load.id)).status).toBe(200);
    expect((await fix(load.id, 4 * M)).status).toBe(200);
    const l = await share(load.id);
    expect(l.status).toBe(201);
    return { load, url: l.json.url as string, link: l.json.link };
  }

  beforeAll(async () => {
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Track ${rnd()} Freight`, mcNumber: 'MC 123456', name: 'Owner', email: `trk-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    office = r.json.token;
    driverPhone = phone();
    driverId = (await call('POST', '/drivers', office, { name: 'Zebulon Quixote', phone: driverPhone, pin: '654321' })).json.id;
    driver = (await call('POST', '/auth/driver/login', '', { phone: driverPhone, pin: '654321' })).json.token;
    brokerId = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: 'track@bluewater.example' })).json.id;
    expect((await call('PATCH', '/settings', office, { gpsArrival: true })).status).toBe(200);
    expect((await call('POST', '/me/push-devices', driver, { token: driverPush, platform: 'android', lang: 'en' })).status).toBe(200);
  });

  // ---- 01
  test('off by default: no link until the office turns on "Broker tracking links"', async () => {
    const load = await book();
    const r = await share(load.id);
    expect(r.status).toBe(409);
    expect(r.json.error).toContain('Broker tracking links');
    const st = await call('PATCH', '/settings', office, { trackingLinks: true });
    expect(st.json).toMatchObject({ trackingLinks: true, tracking: { map: true } });
  });

  test('drivers cannot make links; the token is long, random and stored only as its hash', async () => {
    const load = await book();
    expect((await call('POST', `/loads/${load.id}/tracking-links`, driver, {})).status).toBe(403);
    const r = await share(load.id);
    expect(r.status).toBe(201);
    const token = r.json.url.split('/t/')[1];
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = await db`select * from tracking_links where id = ${r.json.link.id}`;
    expect(row.tokenHash).toBe(sha(token));
    expect(JSON.stringify(row)).not.toContain(token);
    const [hit] = await db`select count(*)::int as n from tracking_links where "tokenHash" = ${token}`;
    expect(hit.n).toBe(0);
    // The history never carries the token or the URL.
    const h = await call('GET', `/loads/${load.id}/tracking-links`, office);
    expect(JSON.stringify(h.json)).not.toContain(token);
  });

  test('before pickup the broker sees status and cities, no truck position', async () => {
    const load = await book();
    const r = await share(load.id);
    const p = await open(r.json.url);
    expect(p.status).toBe(200);
    expect(p.body).toContain(`Load #${load.loadNumber}`);
    expect(p.body).toContain('MC 123456');
    expect(p.body).toContain('Nashville, TN');
    expect(p.body).toContain('Not picked up yet');
    expect(p.body).not.toContain('map.png');
    expect((await open(r.json.url + '/map.png')).status).toBe(404);
  });

  test('in transit: status, ETA from Directions with truck limits, updated n min ago, map; never the rate, pay or driver', async () => {
    const before = mb.routes.length;
    const { load, url } = await moving();
    const p = await open(url);
    expect(p.status).toBe(200);
    expect(p.body).toContain('on the way');
    expect(p.body).toContain('ETA to delivery in Atlanta');
    expect(p.body).toMatch(/about 2 h 1[01] min · 130 mi/); // 2 h 15 min from a fix 4 minutes old
    expect(p.body).toMatch(/Updated (4|5) min ago/);
    expect(p.body).toContain(`/t/${url.split('/t/')[1]}/map.png`);
    expect(p.body).toContain('Open in Maps');
    const text = p.body.replaceAll(url.split('/t/')[1], '<token>');
    for (const secret of ['2765', '2,765', '912', 'Zebulon', 'Quixote', driverPhone, 'Bluewater', '$'])
      expect(text).not.toContain(secret);
    expect(p.headers.get('x-robots-tag')).toContain('noindex');
    expect(p.headers.get('referrer-policy')).toBe('no-referrer');
    expect(p.headers.get('cache-control')).toBe('no-store');
    expect(p.body).toContain('<meta name=robots content="noindex,nofollow">');
    // Directions: driving-traffic from the fix to the delivery pin, with the truck's height and weight.
    const route = mb.routes.slice(before).pop()!;
    expect(route).toContain('/driving-traffic/-85.30000,35.00000;-84.55030,33.73810');
    expect(route).toContain('max_height=4.11');
    expect(route).toContain('max_weight=36.3');
    // The map picture is proxied: PNG bytes, no Mapbox token in the page.
    expect(p.body).not.toContain('sk.test_x');
    const img = await open(url + '/map.png');
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.bytes).toEqual(PNG);
    const drawn = mb.images.pop()!;
    expect(drawn).toContain('pin-l-t+E8590C(-85.30000,35.00000)');
    expect(drawn).toContain('pin-l-d+1C7C54(-84.55030,33.73810)');
    expect(drawn).toContain('path-4+2563EB');
    // Map costs are recorded per use.
    const [c] = await db`select count(*)::int as n from usage_costs where "companyId" = ${load.companyId} and kind in ('mapbox_route', 'mapbox_image')`;
    expect(c.n).toBeGreaterThanOrEqual(2);
  });

  test('the ETA is cached 10 minutes per load: two views, one route call', async () => {
    const { url } = await moving();
    const before = mb.routes.length;
    await open(url);
    await open(url);
    await open(url + '/map.png');
    expect(mb.routes.length - before).toBe(1);
  });

  test('Directions down: a straight-line estimate, clearly labelled', async () => {
    mb.directionsDown = true;
    try {
      const { url } = await moving();
      const p = await open(url);
      expect(p.status).toBe(200);
      expect(p.body).toContain('<span class=tag>estimate</span>');
      expect(p.body).toContain('Estimate from straight-line distance at 50 mph');
    } finally {
      mb.directionsDown = false;
    }
  });

  test('stale: no fix for 30 minutes says "not updated since", greys the truck and gives no ETA', async () => {
    const load = await book();
    await pickUp(load.id);
    await fix(load.id, 45 * M);
    const { json } = await share(load.id);
    const p = await open(json.url);
    expect(p.body).toContain('Location not updated since');
    expect(p.body).toContain('No ETA while the location is not updating');
    expect(p.body).not.toContain('ETA to');
    await open(json.url + '/map.png');
    expect(mb.images.pop()).toContain('pin-l-t+9AA0A6');
  });

  test('delivered: "Delivered at", no truck, no map; two hours later the link has expired', async () => {
    const { load, url } = await moving();
    expect((await call('PATCH', `/loads/${load.id}`, driver, { status: 'delivered' })).status).toBe(200);
    const p = await open(url);
    expect(p.status).toBe(200);
    expect(p.body).toContain('Delivered at');
    expect(p.body).not.toContain('map.png');
    expect(p.body).not.toContain('Open in Maps');
    expect((await open(url + '/map.png')).status).toBe(404);
    const [l] = await db`select "expiresAt", (select "deliveredAt" from loads where id = ${load.id}) as d from tracking_links where "loadId" = ${load.id} and "revokedAt" is null`;
    expect(new Date(l.expiresAt).getTime() - new Date(l.d).getTime()).toBe(2 * H);
    // The office corrects the delivery time to 3 hours ago: the link is now past its 2 hours.
    expect((await call('PATCH', `/loads/${load.id}`, office, { deliveredAt: ago(3 * H) })).status).toBe(200);
    const gone = await open(url);
    expect(gone.status).toBe(410);
    expect(gone.body).toContain(`Tracking for load #${load.loadNumber} ended`);
    expect(gone.body).toContain('Delivered at');
    const h = await call('GET', `/loads/${load.id}/tracking-links`, office);
    expect(h.json.links[0].state).toBe('expired');
  });

  test('never delivered: the link expires 7 days after the scheduled delivery', async () => {
    const load = await book();
    const r = await share(load.id);
    expect(Date.parse(r.json.link.expiresAt) - Date.parse(load.deliveryAt)).toBe(7 * 24 * H);
  });

  test('revoked and unknown links show the 404 page; a second link revokes the first', async () => {
    const { load, url, link } = await moving();
    expect((await open(url)).status).toBe(200);
    const second = await share(load.id);
    expect(second.status).toBe(201);
    expect((await open(url)).status).toBe(404);
    expect((await open(second.json.url)).status).toBe(200);
    expect((await call('DELETE', `/tracking-links/${second.json.link.id}`, office)).status).toBe(200);
    const p = await open(second.json.url);
    expect(p.status).toBe(404);
    expect(p.body).toContain("This tracking link doesn't work");
    expect((await open(`${ROOT}/t/${'x'.repeat(43)}`)).status).toBe(404);
    const h = await call('GET', `/loads/${load.id}/tracking-links`, office);
    expect(h.json.links.map((x: any) => x.state)).toEqual(['revoked', 'revoked']);
    expect(h.json.links.find((x: any) => x.id === link.id).events.map((e: any) => e.kind)).toEqual(['created', 'opened', 'revoked']);
    const [n] = await db`select count(*)::int as n from tracking_links where "loadId" = ${load.id} and "revokedAt" is null`;
    expect(n.n).toBe(0);
  });

  test('history keeps views and last viewed; another company cannot see or revoke the link', async () => {
    const { load, url, link } = await moving();
    await open(url); await open(url);
    await call('POST', `/tracking-links/${link.id}/sent`, office, { via: 'copy' });
    const h = await call('GET', `/loads/${load.id}/tracking-links`, office);
    expect(h.json.links[0]).toMatchObject({ state: 'active', views: 2 });
    expect(h.json.links[0].lastViewedAt).toBeTruthy();
    expect(h.json.links[0].events.map((e: any) => e.kind)).toEqual(['created', 'opened', 'sent']);
    const other = (await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Other ${rnd()}`, name: 'O', email: `o-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' })).json.token;
    expect((await call('DELETE', `/tracking-links/${link.id}`, other)).status).toBe(404);
    expect((await call('GET', `/loads/${load.id}/tracking-links`, other)).status).toBe(404);
    expect((await call('GET', `/loads/${load.id}/where`, other)).status).toBe(404);
  });

  test('rate limit: 60 requests an hour per link, and per IP', async () => {
    const { url } = await moving();
    const codes: number[] = [];
    for (let i = 0; i < 61; i++) codes.push((await open(url, `2001:db8:1::${rnd()}`)).status);
    expect(codes.slice(0, 60).every((c) => c === 200)).toBe(true);
    expect(codes[60]).toBe(429);
    const ip = `2001:db8:2::${rnd()}`;
    const ipCodes: number[] = [];
    for (let i = 0; i < 61; i++) ipCodes.push((await open(`${ROOT}/t/${rnd()}${'y'.repeat(40)}`, ip)).status);
    expect(ipCodes[59]).toBe(404);
    expect(ipCodes[60]).toBe(429);
  });

  test('emailing the link from the office: one email to the broker, "sent" in the history', async () => {
    const load = await book();
    const r = await share(load.id, { emailTo: 'Track@Bluewater.example' });
    expect(r.status).toBe(201);
    expect(r.json.emailed).toBe(true);
    const mail = emails.find((m) => m.subject === `Tracking for load #${load.loadNumber}`);
    expect(mail.to).toEqual(['track@bluewater.example']);
    expect(mail.html).toContain(r.json.url);
    expect(mail.html).not.toContain('2765');
    const h = await call('GET', `/loads/${load.id}/tracking-links`, office);
    expect(h.json.links[0].sentTo).toEqual(['track@bluewater.example']);
    expect((await share(load.id, { emailTo: 'not an email' })).status).toBe(422);
  });

  // ---- 02 live share
  test('live share: the phone is told to share while the link is open and in transit, and the driver gets a push', async () => {
    // A driver with only this load (the phone is told about at most 3 active loads).
    const p2 = phone();
    const d2 = (await call('POST', '/drivers', office, { name: 'Ana', phone: p2, pin: '654321' })).json.id;
    const t2 = (await call('POST', '/auth/driver/login', '', { phone: p2, pin: '654321' })).json.token;
    const push2 = `ExponentPushToken[trk2-${rnd()}]`;
    await call('POST', '/me/push-devices', t2, { token: push2, platform: 'ios', lang: 'en' });
    const load = await book({ driverId: d2 });
    const r = await share(load.id);
    let tl = await call('GET', '/me/trip-location', t2);
    expect(tl.json.loads.find((x: any) => x.loadId === load.id).share).toBeNull(); // not before pickup
    await call('PATCH', `/loads/${load.id}`, t2, { status: 'in_transit' });
    const push = await waitFor(() => pushes.find((p) => p.to === push2 && p.title === `Location shared for #${load.loadNumber}`));
    expect(push.body).toContain('stops at delivery');
    tl = await call('GET', '/me/trip-location', t2);
    expect(tl.json.loads.find((x: any) => x.loadId === load.id).share.until).toBe(r.json.link.expiresAt);
    const snap = await call('GET', '/snapshot', t2);
    const mine = snap.json.loads.find((x: any) => x.id === load.id);
    expect(mine.sharingUntil).toBe(r.json.link.expiresAt);
    expect(JSON.stringify(snap.json)).not.toContain('/t/');
    await call('DELETE', `/tracking-links/${r.json.link.id}`, office);
    tl = await call('GET', '/me/trip-location', t2);
    expect(tl.json.loads.find((x: any) => x.loadId === load.id).share).toBeNull();
  });

  test('"location off on the driver\'s phone" reaches the office card', async () => {
    const { load } = await moving();
    expect((await call('POST', '/me/location-level', driver, { level: 'denied' })).status).toBe(200);
    let w = await call('GET', `/loads/${load.id}/where`, office);
    expect(w.json.driverLocation).toBe('off');
    await call('POST', '/me/location-level', driver, { level: 'always' });
    w = await call('GET', `/loads/${load.id}/where`, office);
    expect(w.json.driverLocation).toBe('on');
  });

  // ---- 03 / 04 office card
  test('"Where\'s my truck" for any load in transit, link or not; its map picture is a signed, expiring URL', async () => {
    const load = await book();
    await pickUp(load.id);
    await fix(load.id, 2 * M);
    const w = await call('GET', `/loads/${load.id}/where`, office);
    expect(w.status).toBe(200);
    expect(w.json).toMatchObject({ status: 'on_the_way', links: [], fix: { stale: false }, eta: { source: 'route', minutes: 135 } });
    expect(w.json.mapUrl).toContain('/v1/tracking-map/');
    const img = await fetch(w.json.mapUrl.replace(/^https?:\/\/[^/]+/, ROOT));
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    const bad = await fetch(w.json.mapUrl.replace(/^https?:\/\/[^/]+/, ROOT).replace(/sig=[^&]+/, 'sig=forged'));
    expect(bad.status).toBe(403);
    expect((await call('GET', `/loads/${load.id}/where`, driver)).status).toBe(403);
  });

  test('auto-send at pickup: a broker set to get links is emailed one; without an email the office gets a prompt', async () => {
    expect((await call('PATCH', `/brokers/${brokerId}`, office, { autoTrackingLink: true })).json.autoTrackingLink).toBe(true);
    const load = await book();
    expect((await call('GET', `/loads/${load.id}/tracking-links`, office)).json.links).toEqual([]); // nothing at booking
    await pickUp(load.id);
    const mail = await waitFor(() => emails.find((m) => m.subject === `Tracking for load #${load.loadNumber}`));
    expect(mail.to).toEqual(['track@bluewater.example']);
    const token = mail.html.match(/\/t\/([A-Za-z0-9_-]{43})/)[1];
    expect((await open(`${ROOT}/t/${token}`)).status).toBe(200);
    const h = await call('GET', `/loads/${load.id}/tracking-links`, office);
    expect(h.json.links[0].events.map((e: any) => e.kind).slice(0, 2)).toEqual(['created', 'sent']);
    expect(h.json.links[0].createdBy).toBe('Automatic');

    const noEmail = (await call('POST', '/brokers', office, { name: 'Phone-only Brokerage', autoTrackingLink: true })).json.id;
    const l2 = await book({ brokerId: noEmail });
    await pickUp(l2.id);
    const w = await call('GET', `/loads/${l2.id}/where`, office);
    expect(w.json.links).toEqual([]);
    expect(w.json.prompt.reason).toBe('The broker has no email.');
    await share(l2.id);
    expect((await call('GET', `/loads/${l2.id}/where`, office)).json.prompt).toBeNull();
    await call('PATCH', `/brokers/${brokerId}`, office, { autoTrackingLink: false });
  });

  test('delivered loads get no new link', async () => {
    const load = await book();
    await pickUp(load.id);
    await call('PATCH', `/loads/${load.id}`, driver, { status: 'delivered' });
    const r = await share(load.id);
    expect(r.status).toBe(409);
  });
});
