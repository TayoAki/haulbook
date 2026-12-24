// Reports (finished loads in folders), search from any office screen, and a load's whole file.
// Run against a live server like e2e.test.ts: API_URL, SETUP_KEY.
import { beforeAll, describe, expect, test } from 'bun:test';
import { cleanQuery, likeAnywhere, numberKey } from '../src/reports';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3290') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const rnd = () => Math.random().toString(36).slice(2, 8);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(200).fill(1), 0xff, 0xd9]);
const TZ = 'America/Chicago';

async function call(method: string, path: string, token = '', body?: unknown) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}
const get = (path: string, token: string, q: Record<string, string | number> = {}) => call('GET', `${path}?${new URLSearchParams(Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)])))}`, token);

async function company(name: string) {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `${name} ${rnd()} (safe to delete)`, name: 'Owner', email: `rep-${rnd()}${rnd()}@example.com`, password: 'password123' });
  expect(r.status).toBe(200);
  return r.json.token as string;
}
async function driver(office: string, name: string) {
  const phone = `4${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
  const d = await call('POST', '/drivers', office, { name, phone, pin: '654321' });
  expect(d.status).toBe(201);
  return { id: d.json.id as string, token: (await call('POST', '/auth/driver/login', '', { phone, pin: '654321' })).json.token as string };
}
async function upload(office: string, loadId: string, type: string, pages = 1) {
  const f = new FormData();
  f.append('type', type);
  for (let i = 0; i < pages; i++) f.append('files', new File([JPEG], `${type}-${i}.jpg`, { type: 'image/jpeg' }));
  expect((await call('POST', `/loads/${loadId}/documents`, office, f)).status).toBe(201);
}

// One fleet for every test: three drivers, two brokers, loads over three months, and a second company.
const tag = rnd().toUpperCase();
const f = { a: '', b: '', d1: { id: '', token: '' }, d2: { id: '', token: '' }, d3: { id: '', token: '' }, b1: '', b2: '', l: {} as Record<string, any>, other: {} as any, invoice: '' };

beforeAll(async () => {
  f.a = await company('Reports');
  f.b = await company('Elsewhere');
  f.d1 = await driver(f.a, 'Ana Reyes');
  f.d2 = await driver(f.a, 'Bo Tran');
  f.d3 = await driver(f.a, 'Cy Idle');
  f.b1 = (await call('POST', '/brokers', f.a, { name: `Bluewater ${tag}`, email: 'ap@bluewater.example' })).json.id;
  f.b2 = (await call('POST', '/brokers', f.a, { name: `Prairie ${tag}`, email: 'ap@prairie.example' })).json.id;
  const book = async (key: string, o: Record<string, unknown>, status?: string) => {
    const r = await call('POST', '/loads', f.a, { loadNumber: `${tag}-${key}`, pickupNumber: `PU ${key}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', rate: 1000, ...o });
    expect(r.status).toBe(201);
    if (status) expect((await call('PATCH', `/loads/${r.json.id}`, f.a, { status, pickedUpAt: o.pickupAt, deliveredAt: o.deliveryAt })).status).toBe(200);
    f.l[key] = r.json;
    return r.json;
  };
  // Finished: October (one), November (two, one of them a team load), December (one with nobody on it).
  await book('100', { driverId: f.d1.id, brokerId: f.b1, pickupAt: '2026-10-15T15:00:00.000Z', deliveryAt: '2026-10-16T15:00:00.000Z', rate: 1100, deliveryNumber: 'DL 7781' }, 'delivered');
  await book('200', { driverId: f.d1.id, coDriverId: f.d2.id, brokerId: f.b2, pickupAt: '2026-11-03T15:00:00.000Z', deliveryAt: '2026-11-04T15:00:00.000Z', rate: 2200, pickupCity: 'Laredo, TX', deliveryCity: 'Columbus, OH' }, 'delivered');
  await book('300', { driverId: f.d2.id, brokerId: f.b1, pickupAt: '2026-11-20T15:00:00.000Z', deliveryAt: '2026-11-21T15:00:00.000Z', rate: 3300 }, 'paid');
  await book('400', { brokerId: f.b1, pickupAt: '2026-12-01T15:00:00.000Z', deliveryAt: '2026-12-02T15:00:00.000Z', rate: 4400 }, 'invoiced');
  // Not finished: booked, and on the road.
  await book('500', { driverId: f.d1.id, brokerId: f.b1, pickupAt: '2026-12-20T15:00:00.000Z', deliveryAt: '2026-12-21T15:00:00.000Z', rate: 5500 });
  await book('600', { driverId: f.d2.id, brokerId: f.b2, pickupAt: '2026-12-22T15:00:00.000Z', deliveryAt: '2026-12-23T15:00:00.000Z', rate: 6600 }, 'in_transit');
  // 10:30 PM on October 31 in Chicago is already November 1 in UTC.
  await book('700', { driverId: f.d3.id, brokerId: f.b2, pickupAt: '2026-11-01T03:30:00.000Z', deliveryAt: '2026-11-02T15:00:00.000Z', rate: 700 }, 'delivered');
  await upload(f.a, f.l['200'].id, 'rate_con');
  await upload(f.a, f.l['200'].id, 'pod', 2);
  await upload(f.a, f.l['200'].id, 'bol');
  const inv = await call('POST', `/loads/${f.l['200'].id}/invoice/draft`, f.a);
  expect(inv.status).toBe(200);
  f.invoice = inv.json.number;
  // The other company has a load with the same number.
  const o = await call('POST', '/loads', f.b, { loadNumber: `${tag}-200`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: '2026-11-03T15:00:00.000Z', deliveryAt: '2026-11-04T15:00:00.000Z', rate: 9999 });
  expect(o.status).toBe(201);
  expect((await call('PATCH', `/loads/${o.json.id}`, f.b, { status: 'delivered', deliveredAt: '2026-11-04T15:00:00.000Z' })).status).toBe(200);
  f.other = o.json;
}, 60_000);

const numbers = (list: any[]) => list.map((r) => String(r.loadNumber).replace(`${tag}-`, ''));

describe('who may ask', () => {
  const paths = () => ['/search?q=abc', '/reports/finished', '/reports/finished/groups?by=driver', `/loads/${f.l['100'].id}/file`];
  test('nobody without signing in; never a driver', async () => {
    for (const p of paths()) {
      expect((await call('GET', p)).status).toBe(401);
      expect((await call('GET', p, 'not-a-token')).status).toBe(401);
      expect((await call('GET', p, f.d1.token)).status).toBe(403);
    }
  });

  test('another company sees none of it', async () => {
    const rowsB = await get('/reports/finished', f.b, { tz: TZ });
    expect(rowsB.json.rows.map((r: any) => r.id)).toEqual([f.other.id]);
    const groupsB = await get('/reports/finished/groups', f.b, { by: 'driver', tz: TZ });
    expect(groupsB.json.total).toBe(1);
    expect(groupsB.json.groups.map((g: any) => g.key)).toEqual(['']);
    // Asking for this company's driver, broker or load by id gets nothing.
    expect((await get('/reports/finished', f.b, { driverId: f.d1.id })).json.total).toBe(0);
    expect((await get('/reports/finished', f.b, { brokerId: f.b1 })).json.total).toBe(0);
    expect((await get('/reports/finished/groups', f.b, { by: 'month', driverId: f.d1.id })).json.groups).toEqual([]);
    expect((await call('GET', `/loads/${f.l['200'].id}/file`, f.b)).status).toBe(404);
    const found = await get('/search', f.b, { q: `${tag}-200` });
    expect(found.json.loads.map((r: any) => r.id)).toEqual([f.other.id]);
    expect((await get('/search', f.b, { q: f.invoice })).json.loads.some((r: any) => r.id === f.l['200'].id)).toBe(false);
    // And the other way round.
    expect((await get('/search', f.a, { q: `${tag}-200` })).json.loads.map((r: any) => r.id)).toEqual([f.l['200'].id]);
  });
});

describe('finished loads in folders', () => {
  test('a folder per driver: team loads count for both, drivers with nothing still show, nobody-on-it comes last', async () => {
    const r = await get('/reports/finished/groups', f.a, { by: 'driver', tz: TZ });
    expect(r.status).toBe(200);
    expect(r.json.by).toBe('driver');
    // Five finished loads; the booked one and the one on the road are not finished.
    expect(r.json.total).toBe(5);
    expect(r.json.amount).toBe(1100 + 2200 + 3300 + 4400 + 700);
    expect(r.json.groups.map((g: any) => [g.label ?? '', g.loads, g.amount])).toEqual([['Ana Reyes', 2, 3300], ['Bo Tran', 2, 5500], ['Cy Idle', 1, 700], ['', 1, 4400]]);
    expect(r.json.groups[0].key).toBe(f.d1.id);
    expect(r.json.groups[3].key).toBe('');
    expect(r.json.groups[0].lastPickupAt).toBe('2026-11-03T15:00:00.000Z');
    // A driver with no finished load has an empty folder.
    const idle = await driver(f.a, 'Di Newhire');
    const again = await get('/reports/finished/groups', f.a, { by: 'driver', tz: TZ });
    expect(again.json.groups.find((g: any) => g.key === idle.id)).toMatchObject({ label: 'Di Newhire', loads: 0, amount: 0 });
    // With a search on, only folders that have a match.
    const some = await get('/reports/finished/groups', f.a, { by: 'driver', q: 'Columbus' });
    expect(some.json.groups.map((g: any) => g.label)).toEqual(['Ana Reyes', 'Bo Tran']);
    expect(some.json.total).toBe(1);
  });

  test("a driver's loads, newest pickup first, with broker, invoice and paperwork", async () => {
    const r = await get('/reports/finished', f.a, { driverId: f.d1.id, tz: TZ });
    expect(r.json.total).toBe(2);
    expect(numbers(r.json.rows)).toEqual(['200', '100']);
    const team = r.json.rows[0];
    expect(team).toMatchObject({ id: f.l['200'].id, status: 'delivered', pickupAt: '2026-11-03T15:00:00.000Z', pickupCity: 'Laredo, TX', deliveryCity: 'Columbus, OH', rate: 2200, brokerName: `Prairie ${tag}`, driverName: 'Ana Reyes', coDriverName: 'Bo Tran' });
    expect(team.invoice).toMatchObject({ number: f.invoice, status: 'draft', total: 2200 });
    // A two-page POD is one document: documents are counted, not pages.
    expect(team.docs).toEqual({ pod: 1, rate_con: 1, bol: 1 });
    const plain = r.json.rows[1];
    expect(plain.invoice).toBeUndefined();
    expect(plain.docs).toEqual({});
    expect(plain.coDriverName).toBeUndefined();
    // The co-driver's folder has the team load too. Nobody's folder has the load without a driver.
    expect(numbers((await get('/reports/finished', f.a, { driverId: f.d2.id })).json.rows)).toEqual(['300', '200']);
    expect(numbers((await get('/reports/finished', f.a, { driverId: 'none' })).json.rows)).toEqual(['400']);
    // No filter: every finished load of the company.
    expect(numbers((await get('/reports/finished', f.a, { tz: TZ })).json.rows)).toEqual(['400', '300', '200', '700', '100']);
  });

  test('by month and by week, in the time zone of whoever is looking', async () => {
    const m = await get('/reports/finished/groups', f.a, { by: 'month', tz: TZ });
    // The late-night pickup on October 31 (Chicago) is an October load there.
    expect(m.json.groups.map((g: any) => [g.key, g.loads, g.amount])).toEqual([['2026-12', 1, 4400], ['2026-11', 2, 5500], ['2026-10', 2, 1800]]);
    const utc = await get('/reports/finished/groups', f.a, { by: 'month', tz: 'UTC' });
    expect(utc.json.groups.map((g: any) => [g.key, g.loads])).toEqual([['2026-12', 1], ['2026-11', 3], ['2026-10', 1]]);
    expect(numbers((await get('/reports/finished', f.a, { month: '2026-10', tz: TZ })).json.rows)).toEqual(['700', '100']);
    expect(numbers((await get('/reports/finished', f.a, { month: '2026-10', tz: 'UTC' })).json.rows)).toEqual(['100']);
    // One driver, by month.
    const mine = await get('/reports/finished/groups', f.a, { by: 'month', driverId: f.d1.id, tz: TZ });
    expect(mine.json.groups.map((g: any) => [g.key, g.loads])).toEqual([['2026-11', 1], ['2026-10', 1]]);
    expect(mine.json.total).toBe(2);
    // Weeks start on Monday: November 3, 2026 is a Tuesday in the week of November 2.
    const w = await get('/reports/finished/groups', f.a, { by: 'week', driverId: f.d1.id, tz: TZ });
    expect(w.json.groups.map((g: any) => g.key)).toEqual(['2026-11-02', '2026-10-12']);
    expect(numbers((await get('/reports/finished', f.a, { week: '2026-11-02', tz: TZ })).json.rows)).toEqual(['200']);
    // A time zone that does not exist falls back to the company's own instead of failing.
    expect((await get('/reports/finished/groups', f.a, { by: 'month', tz: 'Mars/Olympus' })).status).toBe(200);
  });

  test('by broker', async () => {
    const r = await get('/reports/finished/groups', f.a, { by: 'broker', tz: TZ });
    expect(r.json.groups.map((g: any) => [g.label, g.loads, g.amount])).toEqual([[`Bluewater ${tag}`, 3, 8800], [`Prairie ${tag}`, 2, 2900]]);
    expect(numbers((await get('/reports/finished', f.a, { brokerId: f.b2, driverId: f.d1.id })).json.rows)).toEqual(['200']);
  });

  test('pages of a long list', async () => {
    const a = await get('/reports/finished', f.a, { limit: 2, offset: 0 });
    const b = await get('/reports/finished', f.a, { limit: 2, offset: 2 });
    const c = await get('/reports/finished', f.a, { limit: 2, offset: 4 });
    expect(a.json).toMatchObject({ total: 5, limit: 2, offset: 0 });
    expect([...numbers(a.json.rows), ...numbers(b.json.rows), ...numbers(c.json.rows)]).toEqual(['400', '300', '200', '700', '100']);
    // Odd paging values are tidied, never an error.
    const odd = await get('/reports/finished', f.a, { limit: 'lots', offset: -5 });
    expect(odd.status).toBe(200);
    expect(odd.json).toMatchObject({ limit: 100, offset: 0 });
    expect((await get('/reports/finished', f.a, { limit: 99999 })).json.limit).toBe(200);
  });

  test('a filter that is not what it should be is refused with the reason', async () => {
    for (const [q, why] of [[{ by: 'colour' }, 'Group by'], [{ by: 'month', month: '2026-13' }, 'month'], [{ by: 'month', month: 'December' }, 'month'], [{ by: 'week', week: '12/21/2026' }, 'Monday'], [{ by: 'driver', driverId: 'x'.repeat(200) }, 'driver']] as const) {
      const r = await get('/reports/finished/groups', f.a, q);
      expect(r.status).toBe(422);
      expect(r.json.error).toContain(why);
    }
    expect((await get('/reports/finished', f.a, { month: "2026-12'; drop table loads; --" })).status).toBe(422);
    // Still there.
    expect((await get('/reports/finished', f.a)).json.total).toBe(5);
  });
});

describe('search', () => {
  test('by load number, however it is typed, across every status', async () => {
    for (const q of [`${tag}-500`, `#${tag}-500`, `${tag.toLowerCase()} 500`, `${tag}500`]) {
      const r = await get('/search', f.a, { q });
      expect(r.status).toBe(200);
      expect(numbers(r.json.loads)).toEqual(['500']);
      expect(r.json.total).toBe(1);
    }
    expect((await get('/search', f.a, { q: `${tag}-500` })).json.loads[0]).toMatchObject({ status: 'booked', driverName: 'Ana Reyes', brokerName: `Bluewater ${tag}` });
    // Part of a number finds every load that has it; the list says how many there are in all.
    const all = await get('/search', f.a, { q: tag });
    expect(all.json.total).toBe(7);
    expect(new Set(numbers(all.json.loads))).toEqual(new Set(['100', '200', '300', '400', '500', '600', '700']));
    const two = await get('/search', f.a, { q: tag, limit: 2 });
    expect(two.json.loads).toHaveLength(2);
    expect(two.json.total).toBe(7);
    // Newest pickup first among equal matches.
    expect(numbers(two.json.loads)).toEqual(['600', '500']);
  });

  test('by invoice number, pickup number, delivery number, broker and city', async () => {
    const digits = f.invoice.replace(/\D/g, '');
    for (const q of [f.invoice, f.invoice.toLowerCase().replace('-', ' '), digits]) {
      const r = await get('/search', f.a, { q });
      expect(r.json.loads[0].id).toBe(f.l['200'].id);
      expect(r.json.loads[0].invoice.number).toBe(f.invoice);
    }
    expect(numbers((await get('/search', f.a, { q: 'DL 7781' })).json.loads)).toEqual(['100']);
    expect(numbers((await get('/search', f.a, { q: 'dl7781' })).json.loads)).toEqual(['100']);
    expect(numbers((await get('/search', f.a, { q: `Prairie ${tag}` })).json.loads)).toEqual(['600', '200', '700']);
    expect(numbers((await get('/search', f.a, { q: 'columbus' })).json.loads)).toEqual(['200']);
  });

  test('the exact number comes before numbers that merely contain it', async () => {
    const short = await call('POST', '/loads', f.a, { loadNumber: `${tag}-5`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: '2026-01-05T15:00:00.000Z', deliveryAt: '2026-01-06T15:00:00.000Z', rate: 500 });
    expect(short.status).toBe(201);
    // "-5" is in "-500" too, and that load is far newer; the exact one still leads.
    const r = await get('/search', f.a, { q: `${tag}-5` });
    expect(numbers(r.json.loads)).toEqual(['5', '500']);
  });

  test('too little to search, and characters that mean something to the database', async () => {
    for (const q of ['', ' ', 'a', '#', '# 7']) expect((await get('/search', f.a, { q })).json).toEqual({ q: '', total: 0, loads: [] });
    // % and _ are wildcards in the database's own matching. Here they are just characters, and match nothing.
    for (const q of ['%%', '__', '%_%', 'Dallas%', 'Da_las', "'; drop table loads; --", '\\\\']) {
      const r = await get('/search', f.a, { q });
      expect(r.status).toBe(200);
      expect(r.json.total).toBe(0);
    }
    expect((await get('/search', f.a, { q: 'x'.repeat(500) })).json.q).toHaveLength(60);
    expect((await get('/search', f.a, { q: tag, limit: 'many' })).status).toBe(200);
    expect((await get('/search', f.a, { q: tag, limit: 1000 })).json.loads.length).toBeLessThanOrEqual(50);
  });
});

describe('a load file', () => {
  test('everything filed on the load, with pages that open', async () => {
    const r = await call('GET', `/loads/${f.l['200'].id}/file`, f.a);
    expect(r.status).toBe(200);
    expect(r.json.load).toMatchObject({ id: f.l['200'].id, loadNumber: `${tag}-200`, rate: 2200, status: 'delivered' });
    expect(r.json.broker).toMatchObject({ id: f.b2, name: `Prairie ${tag}` });
    expect(r.json.driver).toMatchObject({ id: f.d1.id, name: 'Ana Reyes' });
    expect(r.json.coDriver).toMatchObject({ id: f.d2.id, name: 'Bo Tran' });
    expect(r.json.invoices.map((i: any) => [i.number, i.status, i.total])).toEqual([[f.invoice, 'draft', 2200]]);
    expect(r.json.documents.map((d: any) => [d.type, d.pages.length])).toEqual([['rate_con', 1], ['pod', 2], ['bol', 1]]);
    // Each page is a link that opens without signing in again, for an hour.
    const page = r.json.documents[1].pages[0];
    expect(page.uri).toMatch(/^http.*\/v1\/files\/.*sig=/);
    const img = await fetch(page.uri);
    expect(img.status).toBe(200);
    expect(new Uint8Array(await img.arrayBuffer()).slice(0, 2)).toEqual(new Uint8Array([0xff, 0xd8]));
    expect(r.json.accessorials).toEqual([]);
    // No password or sign-in data of the people on it.
    for (const k of Object.keys(r.json.driver)) expect(['id', 'name', 'phone', 'truck']).toContain(k);
    expect(JSON.stringify(r.json)).not.toContain('passwordHash');
  });

  test('a load with nothing on it, and one that does not exist', async () => {
    const r = await call('GET', `/loads/${f.l['400'].id}/file`, f.a);
    expect(r.status).toBe(200);
    expect(r.json.driver).toBeUndefined();
    expect(r.json.documents).toEqual([]);
    expect(r.json.invoices).toEqual([]);
    expect((await call('GET', '/loads/l_nope/file', f.a)).status).toBe(404);
  });
});

describe('the pieces', () => {
  test('what was typed is tidied', () => {
    expect(cleanQuery('  #BW-10984 ')).toBe('BW-10984');
    expect(cleanQuery('## 77')).toBe('77');
    expect(cleanQuery('a')).toBe('');
    expect(cleanQuery(null)).toBe('');
    expect(cleanQuery(undefined)).toBe('');
    expect(cleanQuery(12345)).toBe('12345');
    expect(cleanQuery('x'.repeat(100))).toHaveLength(60);
  });

  test('numbers compare without their punctuation', () => {
    expect(numberKey('BW-10984')).toBe('bw10984');
    expect(numberKey('bw 10 984')).toBe('bw10984');
    expect(numberKey('INV-1042')).toBe(numberKey('inv 1042'));
    expect(numberKey('--')).toBe('');
  });

  test('wildcards are taken as plain characters', () => {
    expect(likeAnywhere('50%')).toBe('%50\\%%');
    expect(likeAnywhere('a_b')).toBe('%a\\_b%');
    expect(likeAnywhere('back\\slash')).toBe('%back\\\\slash%');
  });
});
