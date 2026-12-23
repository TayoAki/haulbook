// Load boards (plan 14, tickets 01 and 02): board-neutral "Open board" links, the wider "Booked from",
// and saved postings that pre-fill Book a load. No board is called: link-out only, so no fake board server.
import { afterAll, describe, expect, test } from 'bun:test';
import { addOfficeLogin } from './helpers';
import { SQL } from 'bun';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
afterAll(async () => { await db.close(); });
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();
const phone = () => `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;

async function call(method: string, path: string, token = '', body?: unknown) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}

async function company() {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Boards ${rnd()} (safe to delete)`, name: 'Owner', email: `boards-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  return r.json.token as string;
}
async function driverOf(office: string) {
  const p = phone();
  expect((await call('POST', '/drivers', office, { name: `Driver ${rnd()}`, phone: p, pin: '654321' })).status).toBe(201);
  return (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token as string;
}
async function secondOffice(office: string) {
  const email = `boards2-${rnd()}@example.com`;
  expect((await addOfficeLogin(API, office, { name: 'Second dispatcher', email, password: 'password123' })).status).toBe(201);
  return (await call('POST', '/auth/office/login', '', { email, password: 'password123' })).json.token as string;
}
const load = (extra: Record<string, unknown> = {}) => ({ loadNumber: `LB-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: day(1), deliveryAt: day(2), rate: 1800, ...extra });
const posting = (extra: Record<string, unknown> = {}) => ({ board: 'dat', ref: `DAT-${rnd()}`, origin: 'Dallas, TX', destination: 'Memphis, TN', pickupDate: day(1).slice(0, 10), brokerName: 'Bluewater Logistics', ...extra });

describe('ticket 01: board-neutral Open board and wider Booked from', () => {
  test('a new fleet uses DAT only, and the snapshot lists every board with its link', async () => {
    const o = await company();
    const s = (await call('GET', '/snapshot', o)).json.settings;
    expect(s.loadBoards).toEqual(['dat']);
    expect(s.integrations.dat.mode).toBe('link');
    const boards = s.integrations.boards;
    expect(boards.map((b: any) => b.board)).toEqual(['dat', 'truckstop', '123loadboard']);
    for (const b of boards) {
      expect(b.mode).toBe('link');
      expect(b.url).toMatch(/^https:\/\//);
      expect(b.name.length).toBeGreaterThan(0);
    }
  });

  test('the owner picks the boards the fleet uses; unknown boards are refused', async () => {
    const o = await company();
    const r = await call('PATCH', '/settings', o, { loadBoards: ['truckstop', 'dat', 'truckstop'] });
    expect(r.status).toBe(200);
    expect(r.json.loadBoards).toEqual(['dat', 'truckstop']);
    const bad = await call('PATCH', '/settings', o, { loadBoards: ['dat', 'craigslist'] });
    expect(bad.status).toBe(422);
    expect(bad.json.error).toMatch(/craigslist/);
    expect((await call('GET', '/snapshot', o)).json.settings.loadBoards).toEqual(['dat', 'truckstop']);
    // No board at all is allowed: the office then sees no Open buttons.
    expect((await call('PATCH', '/settings', o, { loadBoards: [] })).json.loadBoards).toEqual([]);
  });

  test('a load can be saved from each source; unknown sources are refused with a plain message', async () => {
    const o = await company();
    for (const source of ['dat', 'truckstop', '123loadboard', 'broker', 'other']) {
      const r = await call('POST', '/loads', o, load({ source, sourceRef: `REF ${source}` }));
      expect(r.status).toBe(201);
      expect(r.json.source).toBe(source);
      expect(r.json.sourceRef).toBe(`REF ${source}`);
    }
    const bad = await call('POST', '/loads', o, load({ source: 'craigslist' }));
    expect(bad.status).toBe(422);
    expect(bad.json.error).toMatch(/Booked from/);
    const l = await call('POST', '/loads', o, load({ source: 'broker' }));
    expect((await call('PATCH', `/loads/${l.json.id}`, o, { source: '123loadboard' })).json.source).toBe('123loadboard');
    expect((await call('PATCH', `/loads/${l.json.id}`, o, { source: 'craigslist' })).status).toBe(422);
  });

  test('the DAT search stub still answers 501 with the open link', async () => {
    const o = await company();
    const r = await call('GET', '/integrations/dat/loads', o);
    expect(r.status).toBe(501);
    expect(r.json.openUrl).toMatch(/^https:\/\//);
  });
});

describe('ticket 02: save a posting and book it later', () => {
  test('saving the same board + reference twice gives one saved posting', async () => {
    const o = await company();
    const p = posting({ postedRate: 2100 });
    const a = await call('POST', '/postings', o, p);
    expect(a.status).toBe(201);
    expect(a.json.postedRate).toBe(2100);
    const b = await call('POST', '/postings', o, { ...p, brokerMc: 'MC 712455' });
    expect(b.status).toBe(200);
    expect(b.json.id).toBe(a.json.id);
    expect(b.json.brokerMc).toBe('MC 712455');
    // Same reference on another board is another posting.
    expect((await call('POST', '/postings', o, { ...p, board: 'truckstop' })).status).toBe(201);
    const list = await call('GET', '/postings', o);
    expect(list.json.filter((x: any) => x.ref === p.ref)).toHaveLength(2);
  });

  test('a posting needs a known board, a reference and both cities', async () => {
    const o = await company();
    expect((await call('POST', '/postings', o, posting({ board: 'craigslist' }))).status).toBe(422);
    expect((await call('POST', '/postings', o, posting({ ref: '  ' }))).status).toBe(422);
    expect((await call('POST', '/postings', o, posting({ destination: '' }))).status).toBe(422);
    expect((await call('POST', '/postings', o, posting({ pickupDate: 'next tuesday' }))).status).toBe(422);
    expect((await call('POST', '/postings', o, posting({ postedRate: -5 }))).status).toBe(422);
  });

  test('every office user in the company sees the postings, newest first; other companies see none', async () => {
    const o = await company();
    const o2 = await secondOffice(o);
    const first = await call('POST', '/postings', o, posting({ ref: 'FIRST-1' }));
    const second = await call('POST', '/postings', o2, posting({ ref: 'SECOND-2' }));
    const seen = await call('GET', '/postings', o);
    expect(seen.json.map((x: any) => x.id)).toEqual([second.json.id, first.json.id]);
    expect(seen.json[0].savedByName).toBe('Second dispatcher');
    const other = await company();
    expect((await call('GET', '/postings', other)).json).toEqual([]);
    expect((await call('POST', `/postings/${first.json.id}/dismiss`, other)).status).toBe(404);
    expect((await call('POST', `/postings/${first.json.id}/book`, other)).status).toBe(404);
    // A posting id from another company can't be linked to a load.
    expect((await call('POST', '/loads', other, load({ postingId: first.json.id }))).status).toBe(422);
  });

  test('dismissed postings and postings older than 5 days drop off the list', async () => {
    const o = await company();
    const gone = await call('POST', '/postings', o, posting());
    const old = await call('POST', '/postings', o, posting());
    const kept = await call('POST', '/postings', o, posting());
    expect((await call('POST', `/postings/${gone.json.id}/dismiss`, o)).status).toBe(200);
    await db`update saved_postings set "savedAt" = now() - interval '6 days' where id = ${old.json.id}`;
    expect((await call('GET', '/postings', o)).json.map((x: any) => x.id)).toEqual([kept.json.id]);
    // Saving a dismissed posting again brings it back.
    const back = await call('POST', '/postings', o, { board: gone.json.board, ref: gone.json.ref, origin: 'Dallas, TX', destination: 'Memphis, TN' });
    expect(back.json.id).toBe(gone.json.id);
    expect((await call('GET', '/postings', o)).json).toHaveLength(2);
  });

  test('Book it returns a pre-filled draft and writes nothing; saving the load links the posting', async () => {
    const o = await company();
    const br = await call('POST', '/brokers', o, { name: 'Bluewater Logistics', email: 'billing@bluewater.example', mc: 'MC 712455' });
    const before = (await call('GET', '/snapshot', o)).json.loads.length;
    const p = await call('POST', '/postings', o, posting({ board: 'truckstop', ref: 'TS-55102', brokerName: 'bluewater logistics', pickupDate: '2026-12-14', postedRate: 2400 }));
    const d = await call('POST', `/postings/${p.json.id}/book`, o);
    expect(d.status).toBe(200);
    expect(d.json).toMatchObject({ postingId: p.json.id, source: 'truckstop', sourceRef: 'TS-55102', pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupDate: '2026-12-14', brokerId: br.json.id, brokerName: 'bluewater logistics' });
    expect((await call('GET', '/snapshot', o)).json.loads.length).toBe(before);
    // The posting stays saved until the load is booked.
    expect((await call('GET', '/postings', o)).json).toHaveLength(1);

    const l = await call('POST', '/loads', o, load({ source: d.json.source, sourceRef: d.json.sourceRef, brokerId: d.json.brokerId, postingId: d.json.postingId }));
    expect(l.status).toBe(201);
    expect(l.json.source).toBe('truckstop');
    expect(l.json.sourceRef).toBe('TS-55102');
    expect((await call('GET', '/postings', o)).json).toEqual([]);
    const [row] = await db`select "loadId" from saved_postings where id = ${p.json.id}`;
    expect(row.loadId).toBe(l.json.id);
  });

  test('the broker is matched by MC when the name differs; unknown brokers stay unmatched', async () => {
    const o = await company();
    const br = await call('POST', '/brokers', o, { name: 'Coyote', mc: 'MC 123456' });
    const byMc = await call('POST', '/postings', o, posting({ brokerName: 'Coyote Logistics LLC', brokerMc: '123456' }));
    expect((await call('POST', `/postings/${byMc.json.id}/book`, o)).json.brokerId).toBe(br.json.id);
    const none = await call('POST', '/postings', o, posting({ brokerName: 'Nobody Freight' }));
    const d = await call('POST', `/postings/${none.json.id}/book`, o);
    expect(d.json.brokerId).toBeUndefined();
    expect(d.json.brokerName).toBe('Nobody Freight');
  });

  test('a posting booked as a load number that already exists gets the duplicate warning', async () => {
    const o = await company();
    const first = await call('POST', '/loads', o, load({ loadNumber: 'DUP-777' }));
    expect(first.status).toBe(201);
    const p = await call('POST', '/postings', o, posting());
    const again = await call('POST', '/loads', o, load({ loadNumber: 'DUP-777', source: 'dat', postingId: p.json.id }));
    expect(again.status).toBe(409);
    expect(again.json.duplicate).toBe(true);
    // Not booked, so the posting is still on the list.
    expect((await call('GET', '/postings', o)).json).toHaveLength(1);
  });

  test('drivers get 403 on every saved-posting endpoint', async () => {
    const o = await company();
    const d = await driverOf(o);
    const p = await call('POST', '/postings', o, posting());
    expect((await call('GET', '/postings', d)).status).toBe(403);
    expect((await call('POST', '/postings', d, posting())).status).toBe(403);
    expect((await call('POST', `/postings/${p.json.id}/dismiss`, d)).status).toBe(403);
    expect((await call('POST', `/postings/${p.json.id}/book`, d)).status).toBe(403);
  });
});
