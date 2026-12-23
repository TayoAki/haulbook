// Fuel cards (plan 16). Seam 1: the HTTP API. Cards linked to drivers, a statement CSV previewed then saved, an
// overlapping statement, purchases matched to loads (actual and scheduled times, co-driver), fuel per load, driver
// settlements with fuel card deductions (owner-operator yes, company driver no), the double-count warning, "bill as
// extra", taxable fuel per state for IFTA, batch delete, and full card numbers never kept.
// Seam 2: a fake AtoB Partner API (FAKE_ATOB_PORT, default 4726): signed and badly signed webhooks, duplicate
// deliveries, the daily catch-up, and a connection failing for 2 days. Needs the API started with
//   ATOB_API_KEY=atob_test_x ATOB_API_BASE=http://127.0.0.1:<port> ATOB_WEBHOOK_SECRET=<same as this test>
// (./dev.sh api does this). The AtoB part is skipped when the API isn't set up that way.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHmac } from 'node:crypto';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const CRON = Bun.env.CRON_SECRET ?? 'cron-local';
const ATOB_PORT = Number(Bun.env.FAKE_ATOB_PORT ?? 4726);
const ATOB_SECRET = Bun.env.ATOB_WEBHOOK_SECRET ?? 'whsec_aGF1bGJvb2stZjE2LWF0b2ItdGVzdC1zZWNyZXQ=';
// Only used to set up time (a feed failing since 3 days ago), never to check results.
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
const rnd = () => Math.random().toString(36).slice(2, 8);
const phone = () => `6${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const mondayOf = (day: string) => { const d = new Date(`${day}T12:00:00Z`); return addDays(day, -((d.getUTCDay() + 6) % 7)); };
const LW = addDays(mondayOf(iso(new Date())), -7); // last week's Monday
const day = (n: number) => addDays(LW, n);
/** Chicago local "HH:MM" on day n -> ISO UTC (the company's default time zone). */
const cst = (n: number, hhmm: string) => {
  const noonUtc = new Date(`${day(n)}T12:00:00Z`);
  const chicagoHour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hourCycle: 'h23', hour: '2-digit' }).format(noonUtc));
  return new Date(Date.parse(`${day(n)}T${hhmm}:00Z`) + (12 - chicagoHour) * 36e5).toISOString();
};
const quarterKey = (d: string) => `${d.slice(0, 4)}Q${Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1}`;

let o = '', brokerId = '';
const people: Record<string, { id: string; token: string }> = {};
let l1 = '', l2 = '';

async function driver(name: string, truck: string, payType: string) {
  const p = phone();
  const d = await call('POST', '/drivers', o, { name, phone: p, pin: '654321', truck });
  expect(d.status).toBe(201);
  expect((await call('PUT', `/drivers/${d.json.id}/pay`, o, { payType })).status).toBe(200);
  const token = (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token;
  return { id: d.json.id as string, token };
}

// Statement in AtoB's export (columns matched by name). Row 1 carries a full card number; row 3 has one in the merchant text.
const HEAD = 'Transaction ID,Date,Time,Card Number,Unit,Merchant,City,State,Product,Gallons,Price,Amount';
const rowsA = () => [
  `A-1-${RUN},${day(1)},15:00,4111111111111111,,PILOT #44,AMARILLO,TX,ULSD,100,3.50,350.00`,
  `A-2-${RUN},${day(1)},15:05,****1111,,PILOT #44,AMARILLO,TX,DEF,5,4.00,20.00`,
  `A-3-${RUN},${day(5)},10:00,****1111,,CASEYS 5555555555554444,JOPLIN,MO,DIESEL,80,3.60,288.00`,
  `A-4-${RUN},${day(3)},15:00,****2222,,TA #12,MEMPHIS,TN,ULSD,120,3.75,450.00`,
  `A-5-${RUN},${day(3)},16:00,****3333,,TA #12,MEMPHIS,TN,REEFER,30,3.50,105.00`,
  `A-6-${RUN},${day(4)},09:00,****4444,,LOVES,DALLAS,TX,ULSD,90,3.75,337.50`,
  `A-7-${RUN},${day(4)},11:00,****1111,,LOVES,,,ULSD,50,3.60,180.00`,
];
const RUN = rnd();
let batch1 = '', batch3 = '';

beforeAll(async () => {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Fuel cards ${rnd()} (safe to delete)`, name: 'Owner', email: `fc-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  o = r.json.token;
  brokerId = (await call('POST', '/brokers', o, { name: 'Bluewater Logistics' })).json.id;
  for (const u of ['21', '22', '23']) expect((await call('POST', '/trucks', o, { unit: u })).status).toBe(201);
  people.olga = await driver('Olga Owner', '21', 'owner_operator');
  people.carl = await driver('Carl Company', '22', 'employee');
  people.dee = await driver('Dee Codriver', '23', 'contractor');
  // L1: Olga, picked up Tue noon, delivered Wed noon (actual times).
  l1 = (await call('POST', '/loads', o, { loadNumber: `FC-${rnd()}`, brokerId, pickupCity: 'Dallas, TX', deliveryCity: 'Joplin, MO', pickupAt: cst(1, '06:00'), deliveryAt: cst(2, '08:00'), rate: 3000, miles: 600, driverId: people.olga.id, driverPay: 2500 })).json.id;
  expect((await call('PATCH', `/loads/${l1}`, o, { status: 'delivered', pickedUpAt: cst(1, '12:00'), deliveredAt: cst(2, '12:00') })).status).toBe(200);
  // L2: Carl with Dee as co-driver; scheduled pickup Thu 08:00 (never marked picked up), delivered Fri 20:00.
  l2 = (await call('POST', '/loads', o, { loadNumber: `FC-${rnd()}`, brokerId, pickupCity: 'Memphis, TN', deliveryCity: 'Dallas, TX', pickupAt: cst(3, '08:00'), deliveryAt: cst(4, '18:00'), rate: 2200, miles: 450, driverId: people.carl.id, coDriverId: people.dee.id, driverPay: 900, coDriverPay: 600 })).json.id;
  expect((await call('PATCH', `/loads/${l2}`, o, { status: 'delivered', deliveredAt: cst(4, '20:00') })).status).toBe(200);
});
afterAll(async () => { atob?.stop(true); await db.close(); });

describe('cards linked to drivers (ticket 01)', () => {
  test('add, edit, deactivate; last 4 only; one active driver per card; drivers get 403', async () => {
    expect((await call('POST', '/fuel-cards', people.olga.token, { provider: 'atob', last4: '1111', driverId: people.olga.id })).status).toBe(403);
    expect((await call('GET', '/fuel-cards', people.olga.token)).status).toBe(403);
    expect((await call('POST', '/fuel-cards', o, { provider: 'atob', last4: '4111111111111111', driverId: people.olga.id })).status).toBe(422);
    expect((await call('POST', '/fuel-cards', o, { provider: 'nope', last4: '1111' })).status).toBe(422);

    const olga = await call('POST', '/fuel-cards', o, { provider: 'atob', last4: '1111', driverId: people.olga.id });
    expect(olga.status).toBe(201);
    expect(olga.json).toMatchObject({ provider: 'atob', last4: '1111', driverName: 'Olga Owner', deductFromPay: true, active: true }); // owner-operator: on by default
    const carl = await call('POST', '/fuel-cards', o, { provider: 'atob', last4: '2222', driverId: people.carl.id });
    expect(carl.json.deductFromPay).toBe(false); // company driver: off by default
    expect((await call('POST', '/fuel-cards', o, { provider: 'atob', last4: '3333', driverId: people.dee.id, deductFromPay: false })).status).toBe(201);
    expect((await call('POST', '/fuel-cards', o, { provider: 'atob', last4: '1111', driverId: people.carl.id })).status).toBe(409);
    // The same last 4 at another card company is a different card.
    const wex = await call('POST', '/fuel-cards', o, { provider: 'wex', last4: '1111', driverId: people.carl.id });
    expect(wex.status).toBe(201);

    // Edit, then deactivate: a new card with the same number can then be linked.
    expect((await call('PATCH', `/fuel-cards/${wex.json.id}`, o, { deductFromPay: true, nickname: 'Spare' })).json).toMatchObject({ deductFromPay: true, nickname: 'Spare' });
    expect((await call('PATCH', `/fuel-cards/${wex.json.id}`, o, { last4: '9999' })).status).toBe(422);
    expect((await call('PATCH', `/fuel-cards/${wex.json.id}`, o, { active: false })).json.active).toBe(false);
    expect((await call('POST', '/fuel-cards', o, { provider: 'wex', last4: '1111', driverId: people.dee.id })).status).toBe(201);
    const list = (await call('GET', '/fuel-cards', o)).json;
    expect(list.cards.filter((c: any) => c.active).map((c: any) => `${c.provider}:${c.last4}:${c.driverName}`).sort())
      .toEqual(['atob:1111:Olga Owner', 'atob:2222:Carl Company', 'atob:3333:Dee Codriver', 'wex:1111:Dee Codriver']);
    expect(list.providers.map((p: any) => p.key)).toContain('mudflap');
  });
});

describe('statement import (tickets 02, 04)', () => {
  test('preview first: rows, duplicates, cards not linked; nothing saved until confirmed; full card numbers cut', async () => {
    const p = await call('POST', '/fuel-cards/imports', o, { provider: 'atob', filename: 'atob-4111111111111111.csv', csv: [HEAD, ...rowsA()].join('\n') });
    expect(p.status).toBe(200);
    expect(p.json).toMatchObject({ rows: 7, newRows: 7, duplicates: 0, unknownCards: ['4444'], layout: 'guessed' });
    expect(p.json.cardNumbersRemoved).toBe(2);
    expect(p.json.filename).toBe('atob-****1111.csv');
    expect(p.json.preview[0]).toMatchObject({ card: '1111', driver: 'Olga Owner', linked: true, state: 'TX', gallons: 100, amount: 350 });
    expect(p.json.preview[5]).toMatchObject({ card: '4444', driver: null, linked: false });
    expect(JSON.stringify(p.json)).not.toMatch(/\d{13,}/);
    batch1 = p.json.batchId;
    expect((await call('GET', '/fuel-cards/purchases?card=1', o)).json.purchases).toEqual([]);
    // The parsed lines waiting for confirm hold no full card number either.
    const [waiting] = await db`select lines::text as l from fuel_imports where id = ${batch1}`;
    expect(waiting.l).not.toMatch(/\d{13,}/);
  });

  test('confirm saves once; purchases land on drivers and loads (actual times, scheduled times, co-driver)', async () => {
    const c = await call('POST', `/fuel-cards/imports/${batch1}/confirm`, o, {});
    expect(c.status).toBe(200);
    expect(c.json).toMatchObject({ status: 'saved', saved: 7, duplicates: 0, deductions: 4, unknownCards: ['4444'] });
    const again = await call('POST', `/fuel-cards/imports/${batch1}/confirm`, o, {});
    expect(again.json).toMatchObject({ status: 'saved', saved: 7 });

    const all = (await call('GET', '/fuel-cards/purchases?card=1', o)).json.purchases as any[];
    expect(all).toHaveLength(7);
    expect(JSON.stringify(all)).not.toMatch(/\d{13,}/);
    const by = (ext: string) => all.find((f) => f.externalId === `${ext}-${RUN}`);
    expect(by('A-1')).toMatchObject({ cardRef: '1111', driverId: people.olga.id, loadId: l1, fuelType: 'diesel', status: 'confirmed', deducted: true });
    expect(by('A-2')).toMatchObject({ loadId: l1, fuelType: 'def', deducted: true });
    expect(by('A-3').loadId).toBeUndefined(); // between loads: stays on the driver
    expect(by('A-3').driverId).toBe(people.olga.id);
    expect(by('A-3').seller).toBe('CASEYS ****4444');
    expect(by('A-4')).toMatchObject({ driverId: people.carl.id, loadId: l2, deducted: false }); // scheduled pickup time
    expect(by('A-5')).toMatchObject({ driverId: people.dee.id, loadId: l2, fuelType: 'reefer' }); // co-driver
    expect(by('A-6').driverId).toBeUndefined(); // card not linked
    expect(by('A-7')).toMatchObject({ status: 'new', missing: ['state'] });
    // Truck comes from the driver.
    const trucks = (await call('GET', '/trucks', o)).json;
    const t21 = (Array.isArray(trucks) ? trucks : trucks.trucks).find((t: any) => t.unit === '21');
    expect(by('A-1').truckId).toBe(t21.id);

    const un = (await call('GET', '/fuel-cards', o)).json.unlinked;
    expect(un).toEqual([expect.objectContaining({ provider: 'atob', last4: '4444', purchases: 1, amount: 337.5 })]);
  });

  test('an overlapping statement saves only the new purchase', async () => {
    const extra = `A-8-${RUN},${day(6)},09:30,****1111,,QT,TULSA,OK,ULSD,40,3.60,144.00`;
    const p = await call('POST', '/fuel-cards/imports', o, { provider: 'atob', csv: [HEAD, ...rowsA().slice(2), extra].join('\n') });
    expect(p.json).toMatchObject({ rows: 6, newRows: 1, duplicates: 5 });
    const c = await call('POST', `/fuel-cards/imports/${p.json.batchId}/confirm`, o, {});
    expect(c.json).toMatchObject({ saved: 1, duplicates: 5, deductions: 1 });
    expect((await call('GET', '/fuel-cards/purchases?card=1', o)).json.purchases).toHaveLength(8);
  });

  test('linking the card re-matches its purchases to the driver and the load', async () => {
    const r = await call('POST', '/fuel-cards', o, { provider: 'atob', last4: '4444', driverId: people.dee.id, deductFromPay: false });
    expect(r.status).toBe(201);
    expect(r.json.rematched).toBe(1);
    const f = (await call('GET', `/fuel-cards/purchases?driverId=${people.dee.id}`, o)).json.purchases.find((x: any) => x.cardRef === '4444');
    expect(f).toMatchObject({ driverId: people.dee.id, loadId: l2, status: 'confirmed' });
    expect((await call('GET', '/fuel-cards', o)).json.unlinked).toEqual([]);
  });

  test('an unknown layout is mapped once and remembered for that card company; a batch can be deleted', async () => {
    const csv = ['Txn,When,Plastic,ST,Gal,Total,Item', `W-1-${RUN},${day(2)},****1111,OK,60,210.00,DSL`].join('\n');
    const bad = await call('POST', '/fuel-cards/imports', o, { provider: 'wex', csv });
    expect(bad.status).toBe(422);
    expect(bad.json.problems.join(' ')).toContain('Pick the column');
    const mapping = { id: 'Txn', date: 'When', card: 'Plastic', state: 'ST', gallons: 'Gal', amount: 'Total', product: 'Item' };
    const p = await call('POST', '/fuel-cards/imports', o, { provider: 'wex', csv, mapping });
    expect(p.json).toMatchObject({ layout: 'given', newRows: 1 });
    expect(p.json.preview[0]).toMatchObject({ driver: 'Dee Codriver', state: 'OK', gallons: 60 });
    expect((await call('POST', `/fuel-cards/imports/${p.json.batchId}/confirm`, o, {})).json.saved).toBe(1);
    batch3 = p.json.batchId;
    const next = await call('POST', '/fuel-cards/imports', o, { provider: 'wex', csv: ['Txn,When,Plastic,ST,Gal,Total,Item', `W-2-${RUN},${day(2)},****1111,KS,20,70.00,DSL`].join('\n') });
    expect(next.json).toMatchObject({ layout: 'saved', newRows: 1 });
    expect((await call('DELETE', `/fuel-cards/imports/${next.json.batchId}`, o)).status).toBe(200); // an unconfirmed preview

    expect((await call('DELETE', `/fuel-cards/imports/${batch3}`, o)).json).toEqual({ deleted: 1 });
    expect((await call('GET', '/fuel-cards/purchases?card=1', o)).json.purchases.find((f: any) => f.externalId === `W-1-${RUN}`)).toBeUndefined();
    const hist = (await call('GET', '/fuel-cards/imports', o)).json.imports;
    expect(hist.find((i: any) => i.id === batch3).status).toBe('deleted');
    expect(hist.find((i: any) => i.id === batch1)).toMatchObject({ status: 'saved', saved: 7 });
  });
});

describe('fuel per load (ticket 04)', () => {
  test('load detail shows the fuel and the rate after fuel', async () => {
    const f1 = (await call('GET', `/loads/${l1}/fuel`, o)).json;
    expect(f1).toMatchObject({ rate: 3000, gallons: 105, amount: 370, afterFuel: 2630 });
    const f2 = (await call('GET', `/loads/${l2}/fuel`, o)).json;
    expect(f2.purchases).toHaveLength(3); // Carl's fill, Dee's reefer fill, Dee's card once linked
    expect(f2.amount).toBe(892.5);
  });
});

describe('fuel deductions on settlements (ticket 06)', () => {
  test('owner-operator: fuel taken off pay; company driver: no fuel lines; the driver sees date, place and amount', async () => {
    const w = await call('POST', '/settlements/draft', o, { weekStart: LW });
    expect(w.status).toBe(200);
    const olga = w.json.statements.find((s: any) => s.driverId === people.olga.id);
    const fuel = olga.lines.filter((l: any) => l.label === 'Fuel card');
    expect(fuel.map((l: any) => l.amount).sort((a: number, b: number) => a - b)).toEqual([-350, -288, -180, -144, -20]);
    expect(olga).toMatchObject({ gross: 2500, deductions: 982, net: 1518 });
    expect(fuel.find((l: any) => l.amount === -350).detail).toMatch(/Amarillo, TX · 100 gal · card 1111/);
    const carl = w.json.statements.find((s: any) => s.driverId === people.carl.id);
    expect(carl.lines.some((l: any) => l.label === 'Fuel card')).toBe(false);
    expect(carl.net).toBe(900);
    // Re-drafting adds nothing twice.
    const again = await call('POST', '/settlements/draft', o, { weekStart: LW });
    expect(again.json.statements.find((s: any) => s.driverId === people.olga.id).net).toBe(1518);

    // The driver's Pay screen: own card fuel taken off pay; company drivers see none.
    const mine = (await call('GET', '/fuel-cards/mine', people.olga.token)).json.purchases;
    expect(mine).toHaveLength(5);
    expect(mine.find((f: any) => f.amount === 350)).toMatchObject({ city: 'AMARILLO', state: 'TX', gallons: 100, onStatement: false });
    expect((await call('GET', '/fuel-cards/mine', people.carl.token)).json.purchases).toEqual([]);

    expect((await call('POST', `/settlements/${olga.id}/approve`, o, {})).status).toBe(200);
    expect((await call('GET', '/fuel-cards/mine', people.olga.token)).json.purchases.every((f: any) => f.onStatement)).toBe(true);
    // Fuel on an approved statement: the import can't be undone.
    const del = await call('DELETE', `/fuel-cards/imports/${batch1}`, o);
    expect(del.status).toBe(409);
    expect(del.json.error).toContain('approved driver statement');
  });
});

describe('double-count warning and bill as extra (ticket 05)', () => {
  test('a fuel extra matching a card purchase shows "Already on the fuel card"', async () => {
    const report = async (amountPaid: number) => {
      const f = new FormData();
      f.append('data', JSON.stringify({ type: 'fuel', amountPaid, arrivedAt: cst(3, '15:40') }));
      const r = await fetch(`${API}/loads/${l2}/accessorials`, { method: 'POST', headers: { authorization: `Bearer ${people.carl.token}` }, body: f });
      expect(r.status).toBe(201);
      return ((await r.json()) as { id: string }).id;
    };
    const same = await report(450.6);
    const m = await call('GET', `/accessorials/${same}/fuel-card`, o);
    expect(m.json.warning).toBe('Already on the fuel card');
    expect(m.json.matches.map((x: any) => x.externalId)).toEqual([`A-4-${RUN}`]);
    const other = await report(300);
    expect((await call('GET', `/accessorials/${other}/fuel-card`, o)).json.matches).toEqual([]);
  });

  test('a reefer card purchase becomes a fuel extra billed to the broker, not paid to the driver, once', async () => {
    const reefer = (await call('GET', '/fuel-cards/purchases?card=1', o)).json.purchases.find((f: any) => f.externalId === `A-5-${RUN}`);
    const r = await call('POST', `/fuel-cards/purchases/${reefer.id}/bill`, o, {});
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ loadId: l2, type: 'fuel', status: 'approved', billCustomer: true, payDriver: false, customerRate: 105, driverRate: 0 });
    expect((await call('POST', `/fuel-cards/purchases/${reefer.id}/bill`, o, {})).status).toBe(409);
    const inv = await call('POST', `/loads/${l2}/invoice/draft`, o, {});
    expect(inv.status).toBe(200);
    expect(JSON.stringify(inv.json)).toContain('105');
    expect((inv.json.lines ?? inv.json.invoice?.lines ?? []).some((l: any) => l.label === 'Fuel' && Number(l.amount) === 105)).toBe(true);
  });
});

describe('fuel per state for IFTA (ticket 07)', () => {
  test('taxable diesel per state; DEF and reefer left out; no state flagged; CSV download', async () => {
    const q = quarterKey(day(1));
    const s = (await call('GET', `/fuel-cards/summary/${q}`, o)).json;
    // Worked by hand from the statement rows in this quarter.
    const rowsIn = [
      { d: day(1), st: 'TX', g: 100, a: 350 }, { d: day(5), st: 'MO', g: 80, a: 288 }, { d: day(3), st: 'TN', g: 120, a: 450 },
      { d: day(4), st: 'TX', g: 90, a: 337.5 }, { d: day(6), st: 'OK', g: 40, a: 144 },
    ].filter((r) => quarterKey(r.d) === q);
    const want: Record<string, { gallons: number; amount: number }> = {};
    for (const r of rowsIn) want[r.st] = { gallons: (want[r.st]?.gallons ?? 0) + r.g, amount: (want[r.st]?.amount ?? 0) + r.a };
    for (const [st, v] of Object.entries(want)) expect(s.states.find((x: any) => x.state === st)).toMatchObject(v);
    expect(s.states.map((x: any) => x.state).sort()).toEqual(Object.keys(want).sort());
    if (quarterKey(day(4)) === q) expect(s.needsFix).toEqual([expect.objectContaining({ cardRef: '1111', gallons: 50, problem: 'No state on the statement line' })]);
    expect(s.leftOut).toBeGreaterThanOrEqual(1); // the DEF line (and the reefer line)
    const csv = await call('GET', `/fuel-cards/summary/${q}?csv=1`, o);
    expect(csv.json.url).toBeTruthy();
    expect((await call('GET', `/fuel-cards/summary/2026Q9`, o)).status).toBe(422);
  });
});

// ---------------------------------------------------------------- seam 2: fake AtoB

let atob: ReturnType<typeof Bun.serve> | null = null;
const fake = { down: false, calls: [] as string[], txs: [] as any[] };
const tx = (id: string, n: number, lines: any[], extra: Record<string, unknown> = {}) => ({
  id, customer_id: ACCOUNT, status: 'settled', authorized_at: cst(n, '07:30'), merchant: { name: 'Pilot #9', city: 'Oklahoma City', state: 'OK' },
  card: { last_four: '1111' }, line_items: lines, ...extra,
});
const ACCOUNT = `cust_${rnd()}`;
function sign(body: string, wid = `msg_${rnd()}`, ts = Math.floor(Date.now() / 1000), secret = ATOB_SECRET) {
  const sig = createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${wid}.${ts}.${body}`).digest('base64');
  return { 'webhook-id': wid, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}`, 'content-type': 'application/json' };
}
const hook = (body: string, headers: Record<string, string>) => fetch(`${API}/integrations/fuel-cards/atob/webhook`, { method: 'POST', headers, body }).then(async (r) => ({ status: r.status, json: await r.json() }));
const cron = () => call('POST', '/cron/fuel-cards', '', undefined, { 'x-cron-secret': CRON });

describe('AtoB live feed (ticket 08, fake AtoB)', () => {
  let on = false;
  beforeAll(async () => {
    on = !!(await call('GET', '/health')).json.fuelCards?.feeds?.atob;
    if (!on) return;
    atob = Bun.serve({
      port: ATOB_PORT,
      fetch(req) {
        const u = new URL(req.url);
        fake.calls.push(u.pathname + u.search);
        if (req.headers.get('authorization') !== 'Bearer atob_test_x') return Response.json({ error: 'unauthorized' }, { status: 401 });
        if (fake.down) return Response.json({ error: 'unavailable' }, { status: 503 });
        const cust = u.pathname.match(/^\/v1\/customers\/([^/]+)$/);
        if (cust) return cust[1].startsWith('cust_') ? Response.json({ id: cust[1], name: 'Owner Trucking LLC' }) : Response.json({ error: 'not found' }, { status: 404 });
        if (u.pathname === '/v1/transactions') {
          const from = Date.parse(u.searchParams.get('start_time')!), to = Date.parse(u.searchParams.get('end_time')!);
          const mine = fake.txs.filter((t) => t.customer_id === u.searchParams.get('customer_id') && Date.parse(t.authorized_at) >= from && Date.parse(t.authorized_at) <= to);
          // Two pages: the cursor is the offset.
          const at = Number(u.searchParams.get('cursor') ?? 0);
          return Response.json({ data: mine.slice(at, at + 1), next_cursor: at + 1 < mine.length ? String(at + 1) : null });
        }
        return Response.json({ error: 'no route' }, { status: 404 });
      },
    });
  });

  test('connect checks the account with AtoB and pulls the last 14 days (all pages)', async () => {
    if (!on) return;
    fake.txs = [
      tx(`atx_1_${RUN}`, 6, [{ product: 'Diesel', gallons: 70, price_per_gallon: 3.6, amount: 252 }, { product: 'DEF', gallons: 3, price_per_gallon: 4, amount: 12 }]),
      tx(`atx_2_${RUN}`, 6, [{ product: 'Diesel', gallons: 10, price_per_gallon: 3.6, amount: 36 }], { status: 'declined' }),
      tx(`atx_3_${RUN}`, 5, [{ product: 'Diesel', gallons: 55, price_per_gallon: 3.5, amount: 192.5 }]),
    ];
    expect((await call('POST', '/fuel-cards/feeds/atob', o, { accountId: 'bad id!' })).status).toBe(422);
    expect((await call('POST', '/fuel-cards/feeds/atob', o, { accountId: 'unknown_9' })).status).toBe(422);
    const r = await call('POST', '/fuel-cards/feeds/atob', o, { accountId: ACCOUNT });
    expect(r.status).toBe(200);
    expect(r.json.connection).toMatchObject({ accountId: ACCOUNT, accountName: 'Owner Trucking LLC', status: 'connected' });
    expect(r.json.firstPull).toMatchObject({ added: 3, duplicates: 0 }); // diesel + DEF of tx 1, tx 3; the declined one is skipped
    expect(fake.calls.filter((c) => c.startsWith('/v1/transactions')).length).toBeGreaterThanOrEqual(3);
    const feedLines = (await call('GET', '/fuel-cards/purchases?card=1', o)).json.purchases.filter((f: any) => f.source === 'card_feed');
    expect(feedLines.map((f: any) => f.externalId).sort()).toEqual([`atx_1_${RUN}:1`, `atx_1_${RUN}:2`, `atx_3_${RUN}`]);
    expect(feedLines.every((f: any) => f.driverId === people.olga.id && f.deducted)).toBe(true);
    // A second company can't take the same AtoB account.
    const other = (await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `FC other ${rnd()} (safe to delete)`, name: 'Owner', email: `fc2-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' })).json.token;
    expect((await call('POST', '/fuel-cards/feeds/atob', other, { accountId: ACCOUNT })).status).toBe(409);
  });

  test('signed webhooks land once; bad signatures are refused; duplicate deliveries are saved once', async () => {
    if (!on) return;
    const body = JSON.stringify({ type: 'transaction.settled', data: tx(`atx_4_${RUN}`, 6, [{ product: 'Diesel', gallons: 45, price_per_gallon: 3.6, amount: 162 }]) });
    expect((await hook(body, sign(body, 'msg_bad', undefined, 'whsec_' + Buffer.from('wrong-secret-wrong-secret').toString('base64')))).status).toBe(401);
    expect((await hook(body, { ...sign(body), 'webhook-timestamp': String(Math.floor(Date.now() / 1000) - 3600) })).status).toBe(401);
    expect((await hook(body.replace('45', '450'), sign(body))).status).toBe(401); // body changed after signing
    const h = sign(body, `msg_${RUN}_4`);
    expect((await hook(body, h)).json).toMatchObject({ ok: true, added: 1 });
    expect((await hook(body, h)).json).toMatchObject({ ok: true, duplicate: true }); // AtoB retried the same delivery
    expect((await hook(body, sign(body))).json).toMatchObject({ ok: true, added: 0, duplicates: 1 }); // same purchase, new delivery
    const declined = JSON.stringify({ type: 'transaction.settled', data: tx(`atx_5_${RUN}`, 6, [{ product: 'Diesel', gallons: 1, amount: 3 }], { status: 'declined' }) });
    expect((await hook(declined, sign(declined))).json).toMatchObject({ added: 0 });
    const other = JSON.stringify({ type: 'funding_request.updated', data: { status: 'succeeded' } });
    expect((await hook(other, sign(other))).json).toMatchObject({ ignored: true });
    // The feed and a statement of the same card dedupe against each other (AtoB transaction id).
    const csv = [HEAD, `atx_4_${RUN},${day(6)},07:30,****1111,,Pilot #9,Oklahoma City,OK,Diesel,45,3.60,162.00`].join('\n');
    expect((await call('POST', '/fuel-cards/imports', o, { provider: 'atob', csv })).json).toMatchObject({ newRows: 0, duplicates: 1 });
  });

  test('the daily catch-up; failing for 2 days tells the office, and file import still works', async () => {
    if (!on) return;
    // Settled since the last pull (AtoB settles a day or more after the fill: the pull overlaps by 3 days).
    fake.txs.push(tx(`atx_6_${RUN}`, 6, [{ product: 'Diesel', gallons: 20, price_per_gallon: 3.6, amount: 72 }], { authorized_at: new Date(Date.now() - 50 * 36e5).toISOString() }));
    expect((await cron()).json[(await feedCompany())].atob).toMatchObject({ added: 1 });
    fake.down = true;
    expect((await cron()).json[await feedCompany()].atob).toMatchObject({ failing: false });
    let feed = (await call('GET', '/fuel-cards', o)).json.feeds.find((f: any) => f.provider === 'atob').connection;
    expect(feed.status).toBe('connected');
    expect(feed.lastError).toContain('503');
    await db`update fuel_card_feeds set "failingSince" = now() - interval '3 days' where "accountId" = ${ACCOUNT}`;
    // The office gets one email (a fake Resend, when its port is free in this run).
    const mails: any[] = [];
    let resend: ReturnType<typeof Bun.serve> | null = null;
    try {
      resend = Bun.serve({ port: Number(Bun.env.FAKE_RESEND_PORT ?? 4111), async fetch(req) { mails.push(await req.json()); return Response.json({ id: `em_${rnd()}` }); } });
    } catch { /* another suite's fake Resend has the port */ }
    expect((await cron()).json[await feedCompany()].atob).toMatchObject({ failing: true });
    expect((await cron()).json[await feedCompany()].atob).toMatchObject({ failing: true });
    resend?.stop(true);
    if (resend) {
      const mine = mails.filter((m) => m.subject === 'AtoB fuel purchases stopped coming in');
      expect(mine).toHaveLength(1);
      expect(mine[0].html).toContain('upload them in HaulBook');
    }
    feed = (await call('GET', '/fuel-cards', o)).json.feeds.find((f: any) => f.provider === 'atob').connection;
    expect(feed.status).toBe('failing');
    const csv = [HEAD, `A-9-${RUN},${day(6)},12:00,****1111,,QT,TULSA,OK,ULSD,10,3.60,36.00`].join('\n');
    expect((await call('POST', '/fuel-cards/imports', o, { provider: 'atob', csv })).json).toMatchObject({ newRows: 1 });
    fake.down = false;
    await cron();
    feed = (await call('GET', '/fuel-cards', o)).json.feeds.find((f: any) => f.provider === 'atob').connection;
    expect(feed).toMatchObject({ status: 'connected', lastError: null, failingSince: null });
    expect((await call('DELETE', '/fuel-cards/feeds/atob', o)).json.feeds[0].connection).toBeNull();
  });
});

async function feedCompany() {
  const [r] = await db`select "companyId" from fuel_card_feeds where "accountId" = ${ACCOUNT}`;
  return r.companyId as string;
}
