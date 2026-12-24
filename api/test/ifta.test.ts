// IFTA fuel-tax report (plan 12), seam 1: the HTTP API. A small, known quarter (Q3 2026) worked by hand:
// trucks, a driver's receipt scan, a fuel card CSV, trip sheets, an adjustment, the shipped Q3 2026 rate file,
// then the worksheet, gaps, lock, downloads and filed. Q4 (this quarter) gets its miles from a fake Geotab ELD
// (plan 13's adapter) and an uploaded rate matrix.
// The fake Geotab listens on FAKE_ELD_PORT (default 4132, the same as eld.test via dev.sh) and needs the API started with
//   INTEGRATIONS_KEY=ik_test_x TELEMATICS_PROVIDERS=...,geotab GEOTAB_API_BASE=http://127.0.0.1:<port>/geotab
// (./dev.sh api does this). The ELD part is skipped when the API isn't set up that way.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { unzip } from '../src/zip';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
const rnd = () => Math.random().toString(36).slice(2, 8);
const H = 36e5;

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
const phone = () => `7${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);

const PILOT = `PILOT TRAVEL CENTER #123\n1200 N MAIN ST\nOKLAHOMA CITY, OK 73102\nDATE: 09/14/2026 TIME: 14:32\nDIESEL #2\nGALLONS 120.456\nPRICE/GAL $3.899\nFUEL TOTAL $469.66\nTRUCK # 21`;

// Card statement: the Pilot fill again (merged with the scan), two more fills, a DEF line, and a truck we don't have.
const CARD_CSV = [
  'Transaction ID,Trans Date,Time,Unit,Card Number,Merchant,City,State,Product,Gallons,PPG,Amount',
  'T-1001,09/14/2026,14:40,21,****1234,PILOT #123,OKLAHOMA CITY,OK,ULSD,120.4,3.899,469.44',
  'T-1002,09/11/2026,09:15,21,****1234,LOVES #77,AMARILLO,TX,ULSD,150,3.70,555.00',
  'T-1003,09/15/2026,18:02,21,****1234,CASEYS,JOPLIN,MO,DIESEL,80,3.60,288.00',
  'T-1004,09/16/2026,07:30,21,****1234,CASEYS,JOPLIN,MO,DEF,5,4.00,20.00',
  'T-1005,09/18/2026,10:00,99,****9999,TA,DALLAS,TX,ULSD,90,3.75,337.50',
].join('\n');

let co = { token: '', companyId: '', brokerId: '' };
let dana = '', danaToken = '', eli = '', eliToken = '';
let t21 = '', t22 = '', pickup = '';
let pilotId = '', loadQ3 = '';

beforeAll(async () => {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `IFTA ${rnd()} (safe to delete)`, name: 'Owner', email: `ifta-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  co.token = r.json.token;
  co.companyId = JSON.parse(atob(co.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).cid;
  co.brokerId = (await call('POST', '/brokers', co.token, { name: 'Bluewater Logistics' })).json.id;
  t21 = (await call('POST', '/trucks', co.token, { unit: '21', vin: '1FUJGLDR12LM34567', plate: 'ab1234', plateState: 'tx' })).json.id;
  t22 = (await call('POST', '/trucks', co.token, { unit: '22' })).json.id;
  pickup = (await call('POST', '/trucks', co.token, { unit: 'P1', fuelType: 'gasoline', iftaQualified: false })).json.id;
  const p1 = phone(), p2 = phone();
  dana = (await call('POST', '/drivers', co.token, { name: 'Dana Diaz', phone: p1, pin: '654321', truck: '21' })).json.id;
  eli = (await call('POST', '/drivers', co.token, { name: 'Eli Fox', phone: p2, pin: '654321', truck: '22' })).json.id;
  danaToken = (await call('POST', '/auth/driver/login', '', { phone: p1, pin: '654321' })).json.token;
  eliToken = (await call('POST', '/auth/driver/login', '', { phone: p2, pin: '654321' })).json.token;
  // A Q3 load on truck 22 (delivered), with miles typed: 22 has no IFTA record yet.
  loadQ3 = (await call('POST', '/loads', co.token, { loadNumber: `IF-${rnd()}`, brokerId: co.brokerId, rate: 1500, miles: 500, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: '2026-09-05T08:00:00Z', deliveryAt: '2026-09-06T08:00:00Z', driverId: eli, truckId: t22 })).json.id;
  await call('PATCH', `/loads/${loadQ3}`, co.token, { status: 'delivered', deliveredAt: '2026-09-06T09:00:00Z' });
});

const scan = (token: string, data: object, key?: string, ocrText = PILOT) => {
  const f = new FormData();
  f.set('data', JSON.stringify(data));
  f.set('ocrText', ocrText);
  f.append('files', new File([JPEG], 'r.jpg', { type: 'image/jpeg' }));
  return call('POST', '/fuel', token, f, key ? { 'idempotency-key': key } : {});
};

describe('IFTA: fuel purchases', () => {
  test('with fuel tracking off, drivers have no Fuel and the API says why', async () => {
    const r = await scan(danaToken, {});
    expect(r.status).toBe(409);
    expect(r.json.error).toContain('Fuel tracking is off');
    expect((await call('GET', '/fuel', danaToken)).json.enabled).toBe(false);
    await call('PATCH', '/settings', co.token, { ifta: true });
    const snap = await call('GET', '/snapshot', danaToken);
    expect(snap.json.settings.ifta).toBe(true);
  });

  test('a driver scans a receipt: fields read from the text, the truck from the assignment, waiting for the office', async () => {
    const read = await call('POST', '/fuel/read', danaToken, { ocrText: PILOT });
    expect(read.json).toMatchObject({ gallons: 120.456, jurisdiction: 'OK', date: '2026-09-14' });
    const r = await scan(danaToken, { paidBy: 'driver', loadId: undefined }, 'k-pilot-1');
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ truckId: t21, driverId: dana, jurisdiction: 'OK', gallons: 120.456, fuelType: 'diesel', totalAmount: 469.66, status: 'new', paidBy: 'driver', source: 'scan', taxPaid: true });
    expect(r.json.purchasedAt).toBe('2026-09-14T19:32:00.000Z'); // 14:32 on the receipt, Central time
    expect(r.json.receipt).toHaveLength(1);
    pilotId = r.json.id;
  });

  test('retrying the same send never makes a duplicate or a second receipt file', async () => {
    const r = await scan(danaToken, { paidBy: 'driver' }, 'k-pilot-1');
    expect(r.status).toBe(200);
    expect(r.json.id).toBe(pilotId);
    const [n] = await db`select count(*)::int as n from fuel_purchases where "companyId" = ${co.companyId}`;
    expect(n.n).toBe(1);
    const [f] = await db`select count(*)::int as n from files where key like ${`${co.companyId}/fuel/%`}`;
    expect(f.n).toBe(1);
  });

  test('drivers see only their own fuel, and pick a truck when fuel belongs to another', async () => {
    const other = await scan(eliToken, { truckId: t22, gallons: 10, jurisdiction: 'TX', purchasedAt: '2026-10-02' }, 'k-eli', 'X');
    expect(other.status).toBe(201);
    expect(other.json.truckId).toBe(t22);
    const mine = (await call('GET', '/fuel', danaToken)).json;
    expect(mine.enabled).toBe(true);
    expect(mine.purchases.map((p: any) => p.id)).toEqual([pilotId]);
    expect(mine.trucks.map((t: any) => t.unit)).toContain('21');
    expect(mine.truckId).toBe(t21);
    expect((await call('PATCH', `/fuel/${pilotId}`, danaToken, { status: 'confirmed' })).status).toBe(403);
    expect((await call('GET', '/ifta/2026Q3', danaToken)).status).toBe(403);
    await call('DELETE', `/fuel/${other.json.id}`, co.token);
  });

  test('confirming needs gallons, state, truck and fuel type, and the error names the field', async () => {
    const r = await call('POST', '/fuel', co.token, { purchasedAt: '2026-09-20T15:00:00Z', jurisdiction: 'TX', fuelType: 'diesel', truckId: t21, seller: 'Cash, no card' });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ status: 'new', missing: ['gallons'], source: 'typed' });
    const bad = await call('PATCH', `/fuel/${r.json.id}`, co.token, { status: 'confirmed' });
    expect(bad.status).toBe(422);
    expect(bad.json.error).toBe('Add the gallons before confirming.');
    const ok = await call('PATCH', `/fuel/${r.json.id}`, co.token, { gallons: 49.544, status: 'confirmed' });
    expect(ok.status).toBe(200);
    expect(ok.json.status).toBe('confirmed');
  });

  test('card CSV: columns guessed, the receipt for the same fill merged, DEF kept apart, re-import adds nothing', async () => {
    const pre = await call('POST', '/fuel/import', co.token, { csv: CARD_CSV, provider: 'Acme Fuel Card', preview: true });
    expect(pre.status).toBe(200);
    expect(pre.json.mapping).toMatchObject({ date: 'Trans Date', time: 'Time', gallons: 'Gallons', state: 'State', unit: 'Unit', id: 'Transaction ID', product: 'Product', amount: 'Amount' });
    expect(pre.json.saved).toBe(false);
    expect((await db`select count(*)::int as n from fuel_purchases where "companyId" = ${co.companyId} and source = 'card_csv'`)[0].n).toBe(0);
    const r = await call('POST', '/fuel/import', co.token, { csv: CARD_CSV, provider: 'Acme Fuel Card' });
    expect(r.json).toMatchObject({ added: 4, merged: 1, duplicates: 0 });
    const [p] = await db`select "cardRef", "externalId", source, gallons::float as g from fuel_purchases where id = ${pilotId}`;
    expect(p).toMatchObject({ cardRef: '1234', externalId: 'T-1001', source: 'scan', g: 120.456 });
    const again = await call('POST', '/fuel/import', co.token, { csv: CARD_CSV, provider: 'Acme Fuel Card' });
    expect(again.json).toMatchObject({ added: 0, merged: 0, duplicates: 5 });
    const def = await db`select "fuelType", status from fuel_purchases where "companyId" = ${co.companyId} and "externalId" = 'T-1004'`;
    expect(def[0]).toMatchObject({ fuelType: 'def', status: 'confirmed' });
    const unknown = await db`select "truckId", status from fuel_purchases where "companyId" = ${co.companyId} and "externalId" = 'T-1005'`;
    expect(unknown[0]).toMatchObject({ truckId: null, status: 'new' });
  });

  test('a receipt can be flagged "no tax-paid evidence"; the office confirms the scan', async () => {
    const [mo] = await db`select id from fuel_purchases where "companyId" = ${co.companyId} and "externalId" = 'T-1003'`;
    expect((await call('PATCH', `/fuel/${mo.id}`, co.token, { taxPaid: false, note: 'Receipt shows no tax line' })).json.taxPaid).toBe(false);
    expect((await call('PATCH', `/fuel/${pilotId}`, co.token, { status: 'confirmed' })).json.status).toBe('confirmed');
  });

  test('tractor fuel never shows on invoices', async () => {
    const l = (await call('POST', '/loads', co.token, { loadNumber: `IF-${rnd()}`, brokerId: co.brokerId, rate: 900, pickupCity: 'Tulsa, OK', deliveryCity: 'Joplin, MO', pickupAt: '2026-09-14T08:00:00Z', deliveryAt: '2026-09-14T18:00:00Z', driverId: dana, truckId: t21 })).json.id;
    await call('PATCH', `/fuel/${pilotId}`, co.token, { status: 'confirmed' });
    await db`update fuel_purchases set "loadId" = ${l} where id = ${pilotId}`;
    const inv = await call('POST', `/loads/${l}/invoice/draft`, co.token);
    expect(JSON.stringify(inv.json)).not.toContain('469.66');
    await db`update fuel_purchases set "loadId" = null where id = ${pilotId}`;
    await call('DELETE', `/loads/${l}`, co.token);
  });
});

describe('IFTA: Q3 2026 worksheet', () => {
  test('trip sheets: odometers at state lines; one quarter per sheet; odometers must go forward', async () => {
    const a = await call('POST', '/ifta/trip-sheets', co.token, { truckId: t21, startedOn: '2026-09-10', endedOn: '2026-09-12', startOdometer: 100000, startJurisdiction: 'TX', crossings: [{ odometer: 100600, into: 'OK' }, { odometer: 101000, into: 'MO' }], endOdometer: 101400, driverId: dana });
    expect(a.status).toBe(201);
    expect(a.json.legs).toEqual([{ jurisdiction: 'TX', miles: 600 }, { jurisdiction: 'OK', miles: 400 }, { jurisdiction: 'MO', miles: 400 }]);
    expect((await call('POST', '/ifta/trip-sheets', co.token, { truckId: t21, startedOn: '2026-09-14', endedOn: '2026-09-16', startOdometer: 101400, startJurisdiction: 'MO', crossings: [{ odometer: 101800, into: 'KY' }], endOdometer: 102000 })).status).toBe(201);
    const back = await call('POST', '/ifta/trip-sheets', co.token, { truckId: t21, startedOn: '2026-09-20', startOdometer: 5000, startJurisdiction: 'TX', crossings: [{ odometer: 4000, into: 'OK' }], endOdometer: 6000 });
    expect(back.json.error).toContain('odometer goes backwards');
    const span = await call('POST', '/ifta/trip-sheets', co.token, { truckId: t21, startedOn: '2026-09-30', endedOn: '2026-10-01', startOdometer: 1, startJurisdiction: 'TX', endOdometer: 2 });
    expect(span.json.error).toContain('Split the trip');
    const adj = await call('POST', '/ifta/2026Q3/adjustments', co.token, { truckId: t21, jurisdiction: 'OK', miles: 100, note: 'Yard move to the OKC shop, not on a sheet' });
    expect(adj.status).toBe(201);
    expect((await call('POST', '/ifta/2026Q3/adjustments', co.token, { truckId: t21, jurisdiction: 'OK', miles: 5, note: '' })).json.error).toContain('note');
  });

  test('gaps an owner would see: a truck with loads and no record, fuel with no truck, the reminder', async () => {
    const v = (await call('GET', '/ifta/2026Q3', co.token)).json;
    expect(v.blocked).toBe(true);
    const texts = v.gaps.map((g: any) => g.text).join('\n');
    // Route estimate: plan 11's truck-route miles when the load was routed (HERE), else the typed 500.
    expect(texts).toMatch(/22: about [\d,]+ miles on 1 load \(route estimate\) and no IFTA miles record/);
    expect(texts).toContain('1 fuel purchase has no truck');
    expect(texts).toContain('without tax-paid evidence');
    expect(texts).toContain('reefer fuel, DEF or other left out');
    expect(v.rates).toMatchObject({ source: 'bundled', count: expect.any(Number) });
    expect(v.rates.note).toContain('IFTA-105');
    const lock = await call('POST', '/ifta/2026Q3/lock', co.token);
    expect(lock.status).toBe(409);
    expect(lock.json.error).toContain('Fix these before locking');
    const o = (await call('GET', '/ifta', co.token)).json;
    expect(o.reminder).toMatchObject({ quarter: '2026Q3', due: '2026-10-31', late: true });
    expect(o.reminder.text).toContain('was due 31 Oct');
    expect(o.quarters.map((x: any) => x.quarter)).toContain('2026Q3');
  });

  test('the worksheet matches the hand-worked quarter to the cent', async () => {
    // Truck 21, diesel: TX 600, OK 400 + 100 (adjustment), MO 400 + 400, KY 200 = 2,100 miles.
    // Fuel: TX 150 + 49.544, OK 120.456, MO 80 (no tax-paid evidence) = 400 gal -> 5.25 MPG.
    //   TX 600/5.25 = 114 gal, paid 200 -> -86 x 0.20  = -17.20
    //   OK 500/5.25 =  95 gal, paid 120 -> -25 x 0.19  =  -4.75
    //   MO 800/5.25 = 152 gal, paid   0 -> 152 x 0.295 =  44.84
    //   KY 200/5.25 =  38 gal, paid   0 ->  38 x 0.22  =   8.36, surcharge 38 x 0.105 = 3.99
    //   Net 35.24
    const v = (await call('GET', '/ifta/2026Q3', co.token)).json;
    const d = v.worksheet.fuelTypes.find((f: any) => f.fuelType === 'diesel');
    expect(d).toMatchObject({ totalMiles: 2100, totalGallons: 400, mpg: 5.25 });
    const line = (j: string, kind = 'base') => d.lines.find((l: any) => l.jurisdiction === j && l.kind === kind);
    expect(line('TX')).toMatchObject({ taxableMiles: 600, taxableGallons: 114, taxPaidGallons: 200, netTaxableGallons: -86, rate: 0.2, tax: -17.2 });
    expect(line('OK')).toMatchObject({ taxableMiles: 500, taxableGallons: 95, taxPaidGallons: 120, tax: -4.75 });
    expect(line('MO')).toMatchObject({ taxableGallons: 152, taxPaidGallons: 0, tax: 44.84 });
    expect(line('KY')).toMatchObject({ taxableGallons: 38, tax: 8.36 });
    expect(line('KY', 'surcharge')).toMatchObject({ rate: 0.105, tax: 3.99 });
    expect(v.worksheet.tax).toBe(35.24);
    const t = v.trucks.find((x: any) => x.truckId === t21);
    expect(t).toMatchObject({ source: 'trip_sheet', totalMiles: 2100, vin: '1FUJGLDR12LM34567', plate: 'AB1234 (TX)' });
    expect(t.rows.find((r: any) => r.source === 'Adjustment')).toMatchObject({ jurisdiction: 'OK', totalMiles: 100, note: 'Yard move to the OKC shop, not on a sheet' });
    expect(v.trucks.find((x: any) => x.truckId === pickup)).toBeUndefined(); // no activity
  });

  test('settlements show driver-paid fuel as a reimbursement', async () => {
    const r = (await call('GET', '/reports/settlements?from=2026-09-01T00:00:00Z&to=2026-10-01T00:00:00Z', co.token)).json;
    const d = r.drivers.find((x: any) => x.driverId === dana);
    expect(d).toMatchObject({ fuelBack: 469.66 });
    expect(d.reimbursements[0]).toMatchObject({ fuelId: pilotId, amount: 469.66 });
    expect(d.total).toBe(0); // a reimbursement, not pay
  });

  test("driver-paid fuel goes on the driver's weekly statement as a reimbursement line, once", async () => {
    // Integration with plan 10: the week of the 14 Sep receipt (a Monday pay week).
    const draft = async (weekStart: string) => (await call('POST', '/settlements/draft', co.token, { weekStart })).json;
    const mine = (w: any) => w.statements.find((x: any) => x.driverId === dana);
    const w = await draft('2026-09-14');
    const st = mine(w);
    expect(st).toMatchObject({ gross: 0, reimbursements: 469.66, net: 469.66 });
    expect(st.lines.filter((l: any) => l.key === `fuel:${pilotId}`)).toEqual([expect.objectContaining({ kind: 'reimbursement', label: 'Fuel paid by driver', amount: 469.66 })]);
    // Drafting again rebuilds the same draft; the next week doesn't take it a second time.
    expect(mine(await draft('2026-09-14')).lines.filter((l: any) => l.key === `fuel:${pilotId}`)).toHaveLength(1);
    expect(mine(await draft('2026-09-21'))?.lines.some((l: any) => l.key === `fuel:${pilotId}`) ?? false).toBe(false);
  });

  test('fix the gaps, lock: the snapshot holds and edits inside the quarter are refused', async () => {
    const [nt] = await db`select id from fuel_purchases where "companyId" = ${co.companyId} and "externalId" = 'T-1005'`;
    await call('PATCH', `/fuel/${nt.id}`, co.token, { status: 'rejected', note: 'Not our card' });
    await call('PATCH', `/trucks/${t22}`, co.token, { iftaQualified: false }); // a 2-axle box truck under 26,000 lb
    const v = (await call('GET', '/ifta/2026Q3', co.token)).json;
    expect(v.gaps.filter((g: any) => g.level === 'block')).toEqual([]);
    const lock = await call('POST', '/ifta/2026Q3/lock', co.token);
    expect(lock.status).toBe(200);
    expect(lock.json).toMatchObject({ status: 'locked', fromSnapshot: true });
    expect(lock.json.worksheet.tax).toBe(35.24);
    const e1 = await call('PATCH', `/fuel/${pilotId}`, co.token, { gallons: 200 });
    expect(e1.status).toBe(409);
    expect(e1.json.error).toBe('Q3 2026 is locked. Unlock it on the IFTA page to change it.');
    expect((await call('POST', '/ifta/trip-sheets', co.token, { truckId: t21, startedOn: '2026-09-25', startOdometer: 102000, startJurisdiction: 'MO', endOdometer: 102100 })).status).toBe(409);
    expect((await call('POST', '/ifta/2026Q3/adjustments', co.token, { truckId: t21, jurisdiction: 'OK', miles: 5, note: 'late fix' })).status).toBe(409);
    expect((await call('POST', '/fuel/import', co.token, { csv: CARD_CSV.replace('T-1002', 'T-2002'), provider: 'Acme Fuel Card' })).json).toMatchObject({ added: 0, locked: 1 });
    expect((await scan(danaToken, {}, 'k-late')).status).toBe(409); // the Pilot text dates it in Q3
    // Even a change behind the snapshot's back (a truck setting) doesn't move the locked numbers.
    await call('PATCH', `/trucks/${t22}`, co.token, { iftaQualified: true });
    expect((await call('GET', '/ifta/2026Q3', co.token)).json.worksheet.tax).toBe(35.24);
  });

  test('downloads: CSV and PDF worksheet, and the audit pack with trip records and receipts', async () => {
    const csv = (await call('GET', '/ifta/2026Q3/csv', co.token)).json;
    const text = await (await fetch(csv.url)).text();
    expect(text).toContain('Kentucky surcharge');
    expect(text).toContain('35.24');
    expect(text).toContain('Worksheet, not a filing');
    const pdf = (await call('GET', '/ifta/2026Q3/pdf', co.token)).json;
    expect(new TextDecoder().decode((await (await fetch(pdf.url)).arrayBuffer()).slice(0, 5))).toBe('%PDF-');
    const pack = (await call('GET', '/ifta/2026Q3/pack', co.token)).json;
    const files = unzip(new Uint8Array(await (await fetch(pack.url)).arrayBuffer()));
    const names = files.map((f) => f.name);
    expect(names).toEqual(expect.arrayContaining(['worksheet.csv', 'worksheet.pdf', 'trip-records/eld-miles.csv', 'trip-records/trip-sheets.csv', 'trip-records/adjustments.csv', 'fuel-purchases.csv', 'README.txt']));
    const receipt = files.find((f) => f.name.startsWith('receipts/') && f.name.includes(pilotId))!;
    expect([...receipt.data]).toEqual([...JPEG]);
    const sheets = new TextDecoder().decode(files.find((f) => f.name === 'trip-records/trip-sheets.csv')!.data);
    expect(sheets).toContain('100600 > OK; 101000 > MO');
  });

  test('filed: amount and confirmation kept, receipts kept 4 years, the reminder stops', async () => {
    const r = await call('POST', '/ifta/2026Q3/filed', co.token, { filedAt: '2026-10-28', amountPaid: 35.24, confirmation: 'TX-IFTA-88812' });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: 'filed', amountPaid: 35.24, confirmation: 'TX-IFTA-88812', keepUntil: '2030-10-29' });
    const del = await call('DELETE', `/fuel/${pilotId}`, co.token);
    expect(del.status).toBe(409);
    expect(del.json.error).toContain('kept until 2030-10-29');
    expect((await call('POST', '/ifta/2026Q3/unlock', co.token)).status).toBe(409);
    expect((await call('GET', '/ifta', co.token)).json.reminder).toBeNull();
  });

  test('a quarter with no activity is a zero worksheet that can still be locked', async () => {
    const v = (await call('GET', '/ifta/2026Q2', co.token)).json;
    expect(v).toMatchObject({ zero: true, blocked: false, worksheet: { tax: 0, totalMiles: 0, fuelTypes: [] } });
    expect(v.gaps.map((g: any) => g.text).join(' ')).toContain('zero return');
    expect((await call('POST', '/ifta/2026Q2/lock', co.token)).json.status).toBe('locked');
  });
});

// ---------------------------------------------------------------- Q4 from the ELD (fake Geotab)
const health: any = await fetch(API + '/health').then((r) => r.json()).catch(() => ({}));
const eldReady = !!health?.eld?.geotab;
let fake: ReturnType<typeof Bun.serve> | null = null;
const now = Date.now();

describe.skipIf(!eldReady)('IFTA: miles from the connected ELD', () => {
  beforeAll(async () => {
    const sessions = new Set<string>();
    fake = Bun.serve({
      port: Number(Bun.env.FAKE_ELD_PORT ?? 4132),
      async fetch(req) {
        const [, vendor, server] = new URL(req.url).pathname.split('/');
        if (vendor !== 'geotab') return new Response('?', { status: 404 });
        const { method, params } = (await req.json()) as any;
        const err = (name: string) => Response.json({ error: { message: name, errors: [{ name }] } });
        if (method === 'Authenticate') {
          if (params.password !== 'right-pass') return err('InvalidUserException');
          const sid = `s_${rnd()}`;
          sessions.add(sid);
          return Response.json({ result: { credentials: { database: params.database, userName: params.userName, sessionId: sid }, path: server } });
        }
        if (!sessions.has(params.credentials?.sessionId)) return err('InvalidUserException');
        if (params.typeName === 'Device') return Response.json({ result: [{ id: 'g21', name: 'Truck 21' }] });
        if (params.typeName === 'User') return Response.json({ result: [] });
        if (params.typeName === 'DutyStatusAvailability') return Response.json({ result: [] });
        if (method === 'GetFeed') return Response.json({ result: { data: [], toVersion: '0000000000000001' } });
        if (params.typeName === 'FuelTaxDetail') return Response.json({ result: [
          // 100 mi in KS, then 50 mi in OK (odometer in km).
          { id: 'ftd-ks', device: { id: 'g21' }, jurisdiction: 'KS', enterTime: new Date(now - 30 * H).toISOString(), exitTime: new Date(now - 28 * H).toISOString(), enterOdometer: 1000, exitOdometer: 1160.934 },
          { id: 'ftd-ok', device: { id: 'g21' }, jurisdiction: 'OK', enterTime: new Date(now - 28 * H).toISOString(), exitTime: new Date(now - 27 * H).toISOString(), enterOdometer: 1160.934, exitOdometer: 1241.401 },
        ] });
        return err('UnknownMethod');
      },
    });
    await db`delete from integrations where "companyId" = ${co.companyId} and provider = 'geotab'`;
  });
  afterAll(() => { fake?.stop(true); });

  const qNow = `${new Date(now).getUTCFullYear()}Q${Math.floor(new Date(now).getUTCMonth() / 3) + 1}`;

  test('Geotab miles by jurisdiction fill the truck, marked "may change"; no rates blocks the quarter', async () => {
    const c = await call('POST', '/eld/geotab', co.token, { database: 'hb_f12', userName: 'haulbook-api', password: 'right-pass' });
    expect(c.status).toBe(200);
    await call('POST', '/eld/match', co.token, { vehicles: [{ provider: 'geotab', externalId: 'g21', truckId: t21 }] });
    const s = await call('POST', '/eld/sync', co.token);
    expect(s.json.geotab?.error).toBeUndefined();
    const v = (await call('GET', `/ifta/${qNow}`, co.token)).json;
    const t = v.trucks.find((x: any) => x.truckId === t21);
    expect(t.source).toBe('eld');
    expect(t.rows.map((r: any) => [r.jurisdiction, r.totalMiles, r.source])).toEqual([['KS', 100, 'Geotab'], ['OK', 50, 'Geotab']]);
    expect(t.rows.every((r: any) => r.mayChange)).toBe(true);
    const texts = v.gaps.map((g: any) => g.text).join('\n');
    expect(texts).toContain('may still change');
    expect(texts).toContain(`Upload Q${qNow.slice(-1)} ${qNow.slice(0, 4)} rates`);
    expect(v.blocked).toBe(true);
  });

  test('upload the quarter\'s matrix: preview, then save; surcharges kept apart', async () => {
    const csv = 'Jurisdiction,Fuel Type,Rate,Surcharge\nKS,Diesel,0.26,\nOK,Diesel,0.19,\nKY,Diesel,0.22,0.105\nTX,Diesel,0.20,\n';
    const pre = await call('POST', `/ifta/${qNow}/rates`, co.token, { csv });
    expect(pre.json).toMatchObject({ saved: false, jurisdictions: 4, surcharges: ['KY diesel'], problems: [] });
    expect((await call('GET', `/ifta/${qNow}`, co.token)).json.rates.source).toBe('none');
    const saved = await call('POST', `/ifta/${qNow}/rates`, co.token, { csv, save: true, note: 'IFTA Inc. matrix, downloaded by the owner' });
    expect(saved.json.saved).toBe(true);
    const v = (await call('GET', `/ifta/${qNow}`, co.token)).json;
    expect(v.rates).toMatchObject({ source: 'upload', note: 'IFTA Inc. matrix, downloaded by the owner', count: 5 });
  });

  test('office adjustments are stored apart, with a note; the vendor rows stay as received', async () => {
    const before = await db`select id, miles from eld_ifta where "companyId" = ${co.companyId} order by jurisdiction`;
    expect((await call('POST', `/ifta/${qNow}/adjustments`, co.token, { truckId: t21, jurisdiction: 'KS', miles: -4, note: 'ELD double-counted the scale house loop' })).status).toBe(201);
    const v = (await call('GET', `/ifta/${qNow}`, co.token)).json;
    const t = v.trucks.find((x: any) => x.truckId === t21);
    expect(t.totalMiles).toBe(146);
    expect(t.rows.find((r: any) => r.source === 'Adjustment')).toMatchObject({ jurisdiction: 'KS', totalMiles: -4 });
    expect(await db`select id, miles from eld_ifta where "companyId" = ${co.companyId} order by jurisdiction`).toEqual(before);
  });
});

afterAll(async () => { await db.close(); });
