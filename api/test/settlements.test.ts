// Driver settlements (plan 10): weekly statements per driver from delivered loads and approved extras, deductions,
// escrow, approval, the driver's view, export and mark paid. Nothing here moves money.
// Run against a live server like e2e.test.ts: API_URL (default http://127.0.0.1:3100), SETUP_KEY, DATABASE_URL.
import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { inflateSync } from 'node:zlib';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
// Only used to set up time (paperwork that arrived weeks ago), never to check results.
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
afterAll(async () => { await db.close(); });
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(200).fill(1), 0xff, 0xd9]);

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
const rnd = () => Math.random().toString(36).slice(2, 8);
const phone = () => `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
/** Monday of the week that holds `day` (YYYY-MM-DD). */
const mondayOf = (day: string) => { const d = new Date(`${day}T12:00:00Z`); return addDays(day, -((d.getUTCDay() + 6) % 7)); };
/** Noon Chicago time on a given day, as an ISO timestamp. */
const noon = (day: string) => `${day}T18:00:00.000Z`;
const LAST_WEEK = addDays(mondayOf(iso(new Date())), -7);
const WEEK_BEFORE = addDays(LAST_WEEK, -7);
const THIS_WEEK = addDays(LAST_WEEK, 7);

async function company(name = 'Settle') {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `${name} ${rnd()} (safe to delete)`, name: 'Owner', email: `settle-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  return r.json.token as string;
}
async function driver(office: string, p = phone(), pin = '654321') {
  const d = await call('POST', '/drivers', office, { name: `Driver ${rnd()}`, phone: p, pin });
  expect(d.status).toBe(201);
  const login = await call('POST', '/auth/driver/login', '', { phone: p, pin });
  return { id: d.json.id as string, name: d.json.name as string, phone: p, pin, token: login.json?.token as string };
}
/** A load delivered at noon on `day`, with its POD scanned. */
async function delivered(office: string, day: string, extra: Record<string, unknown> = {}) {
  const l = await call('POST', '/loads', office, { loadNumber: `S-${rnd()}`, pickupNumber: 'PU 1', pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: noon(addDays(day, -1)), deliveryAt: noon(day), rate: 2000, miles: 450, ...extra });
  expect(l.status).toBe(201);
  const p = await call('PATCH', `/loads/${l.json.id}`, office, { status: 'delivered', pickedUpAt: noon(addDays(day, -1)), deliveredAt: noon(day) });
  expect(p.status).toBe(200);
  const f = new FormData();
  f.append('type', 'pod');
  f.append('files', new File([JPEG], 'pod.jpg', { type: 'image/jpeg' }));
  expect((await call('POST', `/loads/${l.json.id}/documents`, office, f)).status).toBe(201);
  return l.json;
}
async function extra(office: string, loadId: string, data: Record<string, unknown>) {
  const f = new FormData();
  f.append('data', JSON.stringify(data));
  const a = await call('POST', `/loads/${loadId}/accessorials`, office, f);
  expect(a.status).toBe(201);
  const ok = await call('PATCH', `/accessorials/${a.json.id}`, office, { status: 'approved' });
  expect(ok.status).toBe(200);
  return ok.json;
}
const draft = async (office: string, weekStart: string) => {
  const r = await call('POST', '/settlements/draft', office, { weekStart });
  expect(r.status).toBe(200);
  return r.json as { statements: any[]; waiting: any[] };
};
const forDriver = (statements: any[], id: string) => statements.find((s) => s.driverId === id);

/** Text drawn on the pages of a pdf-lib PDF (inflate the content streams, decode the hex strings). */
function pdfText(bytes: Uint8Array) {
  const raw = Buffer.from(bytes).toString('latin1');
  let out = '';
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let s = m[1];
    try { s = inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { /* not compressed */ }
    for (const t of s.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out += Buffer.from(t[1], 'hex').toString('latin1') + '\n';
  }
  return out;
}

describe('team loads (ticket 01)', () => {
  test('the weekly report credits the co-driver too', async () => {
    const o = await company();
    const d1 = await driver(o), d2 = await driver(o), d3 = await driver(o), d4 = await driver(o);
    const day = addDays(LAST_WEEK, 2);
    // Team pay entered as one amount: split evenly.
    await delivered(o, day, { driverId: d1.id, coDriverId: d2.id, driverPay: 1000 });
    // Each driver's share set on the load.
    await delivered(o, day, { driverId: d3.id, coDriverId: d4.id, driverPay: 700, coDriverPay: 500 });
    const r = await call('GET', `/reports/settlements?from=${noon(LAST_WEEK)}&to=${noon(THIS_WEEK)}`, o);
    expect(r.status).toBe(200);
    const by = (id: string) => r.json.drivers.find((d: any) => d.driverId === id);
    expect(by(d1.id).total).toBe(500);
    expect(by(d2.id).total).toBe(500);
    expect(by(d2.id).loads).toBe(1);
    expect(by(d3.id).total).toBe(700);
    expect(by(d4.id).total).toBe(500);
  });
});

describe('driver pay setup (ticket 02)', () => {
  test('default pay basis fills driver pay; typed pay wins; changing the default leaves past loads alone', async () => {
    const o = await company();
    const d = await driver(o);
    const set = await call('PUT', `/drivers/${d.id}/pay`, o, { payType: 'contractor', payBasis: { kind: 'per_mile', rate: 0.6 } });
    expect(set.status).toBe(200);
    expect(set.json.payType).toBe('contractor');
    const snap = await call('GET', '/snapshot', o);
    expect(snap.json.drivers.find((x: any) => x.id === d.id).payBasis).toEqual({ kind: 'per_mile', rate: 0.6 });

    const book = (extra: Record<string, unknown>) => call('POST', '/loads', o, { loadNumber: `P-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: noon(THIS_WEEK), deliveryAt: noon(addDays(THIS_WEEK, 1)), rate: 2000, miles: 450, ...extra });
    const perMile = await book({ driverId: d.id });
    expect(perMile.json.driverPay).toBe(270);
    const typed = await book({ driverId: d.id, driverPay: 555 });
    expect(typed.json.driverPay).toBe(555);

    expect((await call('PUT', `/drivers/${d.id}/pay`, o, { payBasis: { kind: 'percent', rate: 25 } })).status).toBe(200);
    const percent = await book({ driverId: d.id });
    expect(percent.json.driverPay).toBe(500);
    // Assigning later fills it too.
    const later = await book({});
    expect((await call('PATCH', `/loads/${later.json.id}`, o, { driverId: d.id })).json.driverPay).toBe(500);

    const snap2 = await call('GET', '/snapshot', o);
    expect(snap2.json.loads.find((l: any) => l.id === perMile.json.id).driverPay).toBe(270);
    expect(snap2.json.loads.find((l: any) => l.id === typed.json.id).driverPay).toBe(555);

    expect((await call('PUT', `/drivers/${d.id}/pay`, o, { payType: 'boss' })).status).toBe(422);
    expect((await call('PUT', `/drivers/${d.id}/pay`, o, { payBasis: { kind: 'percent', rate: 150 } })).status).toBe(422);
    expect((await call('PUT', `/drivers/${d.id}/pay`, d.token, { payType: 'employee' })).status).toBe(403);
  });

  test('a pay rule set later fills the loads that had no pay, and only those', async () => {
    const o = await company();
    const d = await driver(o);
    const book = (extra: Record<string, unknown>) => call('POST', '/loads', o, { loadNumber: `Q-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: noon(THIS_WEEK), deliveryAt: noon(addDays(THIS_WEEK, 1)), rate: 2000, ...extra });
    // Booked before any rule: no pay on the load.
    const waiting = await book({ driverId: d.id, miles: 400 });
    expect(waiting.status).toBe(201);
    expect(waiting.json.driverPay).toBeUndefined();
    const typed = await book({ driverId: d.id, miles: 400, driverPay: 555 });
    // No miles typed and no truck route to work them out from (Honolulu has none), so a per-mile rule has to wait.
    const noMiles = await book({ driverId: d.id, pickupCity: 'Honolulu, HI' });
    expect(noMiles.json.miles).toBeUndefined();
    const noDriver = await book({ miles: 400 });

    const set = await call('PUT', `/drivers/${d.id}/pay`, o, { payBasis: { kind: 'per_mile', rate: 0.5 } });
    expect(set.status).toBe(200);
    expect(set.json.filled).toBe(1);
    const pay = async (id: string) => (await call('GET', '/snapshot', o)).json.loads.find((l: any) => l.id === id).driverPay;
    expect(await pay(waiting.json.id)).toBe(200);
    // Typed pay is never touched; a per-mile rule waits for miles; a load without a driver has nobody to pay.
    expect(await pay(typed.json.id)).toBe(555);
    expect(await pay(noMiles.json.id)).toBeUndefined();
    expect(await pay(noDriver.json.id)).toBeUndefined();

    // Miles typed later: the rule can be worked out now.
    const withMiles = await call('PATCH', `/loads/${noMiles.json.id}`, o, { miles: 300 });
    expect(withMiles.status).toBe(200);
    expect(withMiles.json.driverPay).toBe(150);
    // The driver is put on the open load: the rule fills it (as before).
    expect((await call('PATCH', `/loads/${noDriver.json.id}`, o, { driverId: d.id })).json.driverPay).toBe(200);

    // Saving the rule again finds nothing left to fill, and a new rule never rewrites pay that is there.
    const again = await call('PUT', `/drivers/${d.id}/pay`, o, { payBasis: { kind: 'per_load', rate: 900 } });
    expect(again.json.filled).toBe(0);
    expect(await pay(waiting.json.id)).toBe(200);
    expect(await pay(withMiles.json.id)).toBe(150);
    // Taking the rule away fills nothing and leaves the loads as they are.
    const off = await call('PUT', `/drivers/${d.id}/pay`, o, { payBasis: null });
    expect(off.json.filled).toBe(0);
    expect(off.json.payBasis).toBeUndefined();
    expect(await pay(waiting.json.id)).toBe(200);
    // Pay cleared on a load with no rule stays empty.
    expect((await call('PATCH', `/loads/${typed.json.id}`, o, { driverPay: null })).json.driverPay).toBeUndefined();
  });

  test('a load with no pay uses the pay rule on the statement, and an approved statement is left alone', async () => {
    const o = await company();
    const d1 = await driver(o), d2 = await driver(o);
    // Two delivered loads with no pay and no rule yet (one per driver), last week.
    const l1 = await delivered(o, addDays(LAST_WEEK, 1), { driverId: d1.id });
    const l2 = await delivered(o, addDays(LAST_WEEK, 2), { driverId: d2.id });
    expect(l1.driverPay).toBeUndefined();
    const w1 = await draft(o, LAST_WEEK);
    const s1 = forDriver(w1.statements, d1.id), s2 = forDriver(w1.statements, d2.id);
    expect(s1.lines.find((x: any) => x.loadId === l1.id).amount).toBe(0);
    expect(s1.lines.find((x: any) => x.loadId === l1.id).flag).toBe('No driver pay on this load');

    // Driver 1's statement is approved as it is: settled. Driver 2's stays a draft.
    expect((await call('POST', `/settlements/${s1.id}/approve`, o)).status).toBe(200);
    const r1 = await call('PUT', `/drivers/${d1.id}/pay`, o, { payBasis: { kind: 'per_load', rate: 700 } });
    const r2 = await call('PUT', `/drivers/${d2.id}/pay`, o, { payBasis: { kind: 'percent', rate: 25 } });
    expect(r1.json.filled).toBe(0);
    expect(r2.json.filled).toBe(1);
    const loads = (await call('GET', '/snapshot', o)).json.loads;
    expect(loads.find((l: any) => l.id === l1.id).driverPay).toBeUndefined();
    expect(loads.find((l: any) => l.id === l2.id).driverPay).toBe(500);

    // Drafting again: the approved statement keeps its lines, the draft now carries the pay.
    const w2 = await draft(o, LAST_WEEK);
    const a1 = forDriver(w2.statements, d1.id), a2 = forDriver(w2.statements, d2.id);
    expect(a1.status).toBe('approved');
    expect(a1.lines.find((x: any) => x.loadId === l1.id).amount).toBe(0);
    const line2 = a2.lines.find((x: any) => x.loadId === l2.id);
    expect(line2.amount).toBe(500);
    expect(line2.flag).toBeUndefined();
    expect(a2.gross).toBe(500);
    expect(s2.gross).toBe(0);
    // A load from before rules filled in pay (the rule is set, the load's pay is still empty): the statement
    // works the pay out from the rule instead of showing $0.
    await db`update loads set "driverPay" = null where id = ${l2.id}`;
    const w3 = await draft(o, LAST_WEEK);
    const line3 = forDriver(w3.statements, d2.id).lines.find((x: any) => x.loadId === l2.id);
    expect(line3.amount).toBe(500);
    expect(line3.flag).toBeUndefined();
    // Another company's driver is never reached by this company's rule.
    const other = await company('Other');
    expect((await call('PUT', `/drivers/${d2.id}/pay`, other, { payBasis: { kind: 'per_load', rate: 1 } })).status).toBe(404);
  });
});

describe('weekly statements (ticket 03)', () => {
  test('draft, approve, the driver sees only their own approved statement, with a PDF in Spanish', async () => {
    const o = await company();
    const d1 = await driver(o), d2 = await driver(o);
    const l1 = await delivered(o, addDays(LAST_WEEK, 1), { driverId: d1.id, driverPay: 800 });
    await delivered(o, addDays(LAST_WEEK, 3), { driverId: d1.id, driverPay: 650 });
    await delivered(o, addDays(LAST_WEEK, 2), { driverId: d2.id, driverPay: 900 });
    await delivered(o, addDays(WEEK_BEFORE, 2), { driverId: d1.id, driverPay: 111 }); // before the first drafted week
    await extra(o, l1.id, { type: 'detention', arrivedAt: `${addDays(LAST_WEEK, 1)}T14:00:00.000Z`, departedAt: `${addDays(LAST_WEEK, 1)}T18:00:00.000Z` });

    const w = await draft(o, LAST_WEEK);
    const s1 = forDriver(w.statements, d1.id);
    expect(s1.status).toBe('draft');
    expect(s1.lines.filter((l: any) => l.kind === 'load').map((l: any) => l.amount).sort()).toEqual([650, 800]);
    expect(s1.lines.find((l: any) => l.kind === 'extra')).toMatchObject({ label: 'Detention', amount: 50 }); // 2 hr over free time × $25
    expect(s1.gross).toBe(1500);
    expect(s1.net).toBe(1500);
    expect(forDriver(w.statements, d2.id).net).toBe(900);

    // Idempotent: drafting again gives the same statements.
    const again = await draft(o, LAST_WEEK);
    expect(again.statements.map((s: any) => [s.id, s.net])).toEqual(w.statements.map((s: any) => [s.id, s.net]));
    expect((await call('POST', '/settlements/draft', o, { weekStart: addDays(LAST_WEEK, 1) })).status).toBe(422); // not a Monday

    // Drivers can't see drafts.
    expect((await call('GET', '/snapshot', d1.token)).json.statements).toEqual([]);
    expect((await call('GET', `/settlements/${s1.id}`, d1.token)).status).toBe(404);

    const ok = await call('POST', `/settlements/${s1.id}/approve`, o);
    expect(ok.status).toBe(200);
    expect(ok.json.status).toBe('approved');
    // Locked: no edits, no second approve, a re-draft leaves it alone.
    expect((await call('PUT', `/settlements/${s1.id}/lines`, o, { lines: [] })).status).toBe(409);
    expect((await call('POST', `/settlements/${s1.id}/approve`, o)).status).toBe(409);
    await delivered(o, addDays(LAST_WEEK, 4), { driverId: d1.id, driverPay: 300 });
    expect(forDriver((await draft(o, LAST_WEEK)).statements, d1.id).net).toBe(1500);

    const mine = (await call('GET', '/snapshot', d1.token)).json.statements;
    expect(mine.length).toBe(1);
    expect(mine[0]).toMatchObject({ id: s1.id, status: 'approved', net: 1500 });
    expect(mine[0].held).toBeUndefined();
    expect((await call('GET', '/snapshot', d2.token)).json.statements).toEqual([]);
    expect((await call('GET', `/settlements/${s1.id}`, d2.token)).status).toBe(404);
    expect((await call('GET', `/settlements/${s1.id}/pdf`, d2.token)).status).toBe(404);

    const pdf = await call('GET', `/settlements/${s1.id}/pdf?lang=es`, d1.token);
    expect(pdf.status).toBe(200);
    const res = await fetch(pdf.json.url);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    const text = pdfText(new Uint8Array(await res.arrayBuffer()));
    expect(text).toContain('Estado de pago del chofer');
    expect(text).toContain('Pago neto');
    expect(text).toContain('$1,500.00');
    expect(text).toContain('Detención');
    const en = pdfText(new Uint8Array(await (await fetch((await call('GET', `/settlements/${s1.id}/pdf`, o)).json.url)).arrayBuffer()));
    expect(en).toContain('Net pay');
    expect(en).toContain('Load pay');

    // The 300 load delivered after approval goes on the next week's draft.
    const next = forDriver((await draft(o, THIS_WEEK)).statements, d1.id);
    expect(next.lines.filter((l: any) => l.kind === 'load').map((l: any) => l.amount)).toEqual([300]);
  });

  test('team load: both drivers get a statement', async () => {
    const o = await company();
    const d1 = await driver(o), d2 = await driver(o);
    await delivered(o, addDays(LAST_WEEK, 2), { driverId: d1.id, coDriverId: d2.id, driverPay: 1200, coDriverPay: 900 });
    const w = await draft(o, LAST_WEEK);
    expect(forDriver(w.statements, d1.id).net).toBe(1200);
    expect(forDriver(w.statements, d2.id).net).toBe(900);
    expect(forDriver(w.statements, d2.id).lines[0].label).toBe('Team load pay');
  });

  test('POD rule: loads wait for their POD when the office turns it on', async () => {
    const o = await company();
    const d = await driver(o);
    expect((await call('PUT', '/settlements/settings', o, { podRequired: true })).json.podRequired).toBe(true);
    const l = await call('POST', '/loads', o, { loadNumber: `N-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Memphis, TN', pickupAt: noon(LAST_WEEK), deliveryAt: noon(addDays(LAST_WEEK, 1)), rate: 2000, driverId: d.id, driverPay: 400 });
    await call('PATCH', `/loads/${l.json.id}`, o, { status: 'delivered', pickedUpAt: noon(LAST_WEEK), deliveredAt: noon(addDays(LAST_WEEK, 1)) });
    const w = await draft(o, LAST_WEEK);
    expect(forDriver(w.statements, d.id)).toBeUndefined();
    expect(w.waiting.map((x: any) => x.loadId)).toContain(l.json.id);
  });
});

describe('deductions and escrow (ticket 04)', () => {
  test('advances, recurring escrow up to a target, reimbursements kept apart from pay, escrow returned', async () => {
    const o = await company();
    const d = await driver(o);
    await call('PUT', `/drivers/${d.id}/pay`, o, { payType: 'owner_operator', payBasis: { kind: 'per_load', rate: 1000 } });
    const l = await delivered(o, addDays(WEEK_BEFORE, 2), { driverId: d.id });
    expect(l.driverPay).toBe(1000);
    await extra(o, l.id, { type: 'fuel', amountPaid: 180 });

    // Owner-operator charge-backs and advances need a note.
    expect((await call('POST', `/drivers/${d.id}/deductions`, o, { kind: 'advance', amount: 200 })).status).toBe(422);
    const f = new FormData();
    f.append('data', JSON.stringify({ kind: 'advance', amount: 200, note: 'Cash advance, Amarillo' }));
    f.append('files', new File([JPEG], 'r.jpg', { type: 'image/jpeg' }));
    const adv = await call('POST', `/drivers/${d.id}/deductions`, o, f);
    expect(adv.status).toBe(201);
    expect(adv.json.receipt.length).toBe(1);
    const esc = await call('POST', `/drivers/${d.id}/deductions`, o, { kind: 'escrow', note: 'Lease escrow', recurring: { perWeek: 300, target: 500 } });
    expect(esc.status).toBe(201);
    expect((await call('POST', `/drivers/${d.id}/deductions`, o, { kind: 'recurring', amount: 75, note: 'Occupational accident insurance' })).status).toBe(201);

    const w1 = forDriver((await draft(o, WEEK_BEFORE)).statements, d.id);
    const by = (label: string) => w1.lines.filter((x: any) => x.label === label);
    expect(by('Load pay')[0].amount).toBe(1000);
    expect(by('Fuel reimbursement')[0]).toMatchObject({ kind: 'reimbursement', amount: 180 });
    expect(by('Advance')[0]).toMatchObject({ kind: 'deduction', amount: -200, detail: 'Cash advance, Amarillo' });
    expect(by('Advance')[0].receipt.length).toBe(1);
    expect(by('Escrow')[0].amount).toBe(-300);
    expect(by('Recurring deduction')[0].amount).toBe(-75);
    expect(w1).toMatchObject({ gross: 1000, reimbursements: 180, deductions: 575, net: 605 });
    await call('POST', `/settlements/${w1.id}/approve`, o);

    await delivered(o, addDays(LAST_WEEK, 2), { driverId: d.id });
    const w2 = forDriver((await draft(o, LAST_WEEK)).statements, d.id);
    // The advance was taken once; escrow stops at the target.
    expect(w2.lines.some((x: any) => x.label === 'Advance')).toBe(false);
    expect(w2.lines.find((x: any) => x.label === 'Escrow').amount).toBe(-200);
    expect(w2.net).toBe(1000 - 200 - 75);
    await call('POST', `/settlements/${w2.id}/approve`, o);

    const ledger = await call('GET', `/drivers/${d.id}/deductions`, o);
    expect(ledger.json.escrow.balance).toBe(500);
    expect(ledger.json.escrow.entries.map((e: any) => e.amount)).toEqual([300, 200]);
    const mine = (await call('GET', '/snapshot', d.token)).json;
    expect(mine.escrow.balance).toBe(500);

    // The driver leaves: escrow comes back on the next statement.
    const back = await call('POST', `/drivers/${d.id}/escrow`, o, { kind: 'return', note: 'Lease ended' });
    expect(back.status).toBe(200);
    expect(back.json.balance).toBe(0);
    await delivered(o, addDays(THIS_WEEK, 0), { driverId: d.id, driverPay: 100 });
    const w3 = forDriver((await draft(o, THIS_WEEK)).statements, d.id);
    expect(w3.lines.find((x: any) => x.kind === 'adjustment')).toMatchObject({ label: 'Adjustment', amount: 500 });
    expect(w3.lines.some((x: any) => x.label === 'Escrow')).toBe(false);
  });
});

describe('owner-operator rules (ticket 05)', () => {
  test('percent-paid owner-operator sees the rated freight bill; a company driver never sees a rate', async () => {
    const o = await company();
    const oo = await driver(o), emp = await driver(o);
    await call('PUT', `/drivers/${oo.id}/pay`, o, { payType: 'owner_operator', payBasis: { kind: 'percent', rate: 75 } });
    await call('PUT', `/drivers/${emp.id}/pay`, o, { payType: 'employee', payBasis: { kind: 'per_mile', rate: 0.55 } });
    const a = await delivered(o, addDays(LAST_WEEK, 1), { driverId: oo.id, rate: 3137 });
    expect(a.driverPay).toBe(2352.75);
    await delivered(o, addDays(LAST_WEEK, 1), { driverId: emp.id, rate: 2971, miles: 500 });
    const w = await draft(o, LAST_WEEK);
    for (const s of w.statements) expect((await call('POST', `/settlements/${s.id}/approve`, o)).status).toBe(200);

    const ooView = (await call('GET', '/snapshot', oo.token)).json.statements[0];
    const rated = ooView.lines.find((l: any) => l.kind === 'load').rated;
    expect(rated.percent).toBe(75);
    expect(rated.lines[0]).toMatchObject({ label: 'Line haul', amount: 3137 });
    const ooPdf = pdfText(new Uint8Array(await (await fetch((await call('GET', `/settlements/${ooView.id}/pdf`, oo.token)).json.url)).arrayBuffer()));
    expect(ooPdf).toContain('Rated freight bill');
    expect(ooPdf).toContain('$3,137.00');

    const empSnap = await call('GET', '/snapshot', emp.token);
    const empView = empSnap.json.statements[0];
    expect(empView.net).toBe(275);
    expect(JSON.stringify(empSnap.json)).not.toContain('2971');
    expect(JSON.stringify(await call('GET', `/settlements/${empView.id}`, emp.token))).not.toContain('2971');
    const empPdf = pdfText(new Uint8Array(await (await fetch((await call('GET', `/settlements/${empView.id}/pdf`, emp.token)).json.url)).arrayBuffer()));
    expect(empPdf).not.toContain('2,971');
    expect(empPdf).not.toContain('Rated freight bill');
  });

  test('charge-backs need a note; the office is warned 15 days after the paperwork came in', async () => {
    const o = await company();
    const d = await driver(o);
    await call('PUT', `/drivers/${d.id}/pay`, o, { payType: 'owner_operator' });
    const l = await delivered(o, addDays(WEEK_BEFORE, 1), { driverId: d.id, driverPay: 1500 });
    expect((await call('POST', `/drivers/${d.id}/deductions`, o, { kind: 'chargeback', amount: 90 })).status).toBe(422);
    const s = forDriver((await draft(o, WEEK_BEFORE)).statements, d.id);
    const noNote = await call('PUT', `/settlements/${s.id}/lines`, o, { lines: [...s.lines, { kind: 'deduction', label: 'Charge-back', amount: 90 }] });
    expect(noNote.status).toBe(422);
    const withNote = await call('PUT', `/settlements/${s.id}/lines`, o, { lines: [...s.lines, { kind: 'deduction', label: 'Charge-back', detail: 'Cargo claim #44, receipt on file', amount: 90 }] });
    expect(withNote.status).toBe(200);
    expect(withNote.json.net).toBe(1410);
    await call('POST', `/settlements/${s.id}/approve`, o);

    expect((await call('GET', '/settlements/warnings', o)).json).toEqual([]);
    // Fixture: the POD came in 16 days ago.
    await db`update documents set "uploadedAt" = now() - interval '16 days' where "loadId" = ${l.id}`;
    const warn = await call('GET', '/settlements/warnings', o);
    expect(warn.json.length).toBe(1);
    expect(warn.json[0]).toMatchObject({ statementId: s.id, late: true });
    expect((await call('GET', '/snapshot', o)).json.settlementWarnings.length).toBe(1);
    await call('POST', '/settlements/paid', o, { ids: [s.id], method: 'check', reference: '10442' });
    expect((await call('GET', '/settlements/warnings', o)).json).toEqual([]);
  });
});

describe('export and mark paid (ticket 06)', () => {
  test('CSV totals match the statements; mark paid is idempotent; the driver sees Paid; year-end totals', async () => {
    const o = await company();
    const d1 = await driver(o), d2 = await driver(o);
    await call('PUT', `/drivers/${d1.id}/pay`, o, { payType: 'contractor' });
    await delivered(o, addDays(LAST_WEEK, 1), { driverId: d1.id, driverPay: 1234.5 });
    await delivered(o, addDays(LAST_WEEK, 2), { driverId: d2.id, driverPay: 800 });
    await call('POST', `/drivers/${d2.id}/deductions`, o, { kind: 'advance', amount: 100, note: 'Fuel advance' });
    const w = await draft(o, LAST_WEEK);
    expect((await call('POST', '/settlements/export', o, { weekStart: LAST_WEEK })).status).toBe(422); // nothing approved yet
    for (const s of w.statements) await call('POST', `/settlements/${s.id}/approve`, o);

    const ex = await call('POST', '/settlements/export', o, { weekStart: LAST_WEEK });
    expect(ex.status).toBe(201);
    expect(ex.json.count).toBe(2);
    expect(ex.json.totals).toEqual({ gross: 2034.5, reimbursements: 0, deductions: 100, net: 1934.5 });
    const csv = await (await fetch(ex.json.csvUrl)).text();
    const [head, ...rowsCsv] = csv.trim().split('\n');
    expect(head).toBe('statement_number,driver_name,pay_type,period_start,period_end,gross_pay,reimbursements,deductions,net_pay,status,paid_date,paid_method,paid_reference');
    expect(rowsCsv.length).toBe(2);
    const row1 = rowsCsv.find((r) => r.includes(d1.name))!;
    expect(row1).toContain('"contractor"');
    expect(row1).toContain(`"${LAST_WEEK}","${addDays(LAST_WEEK, 6)}","1234.50","0.00","0.00","1234.50"`);
    const pdf = new Uint8Array(await (await fetch(ex.json.pdfUrl)).arrayBuffer());
    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe('%PDF-');

    const ids = w.statements.map((s: any) => s.id);
    const key = `paid-${rnd()}`;
    const paid = await call('POST', '/settlements/paid', o, { ids, paidAt: `${THIS_WEEK}T17:00:00.000Z`, method: 'direct_deposit', reference: 'ACH 5521' }, { 'idempotency-key': key });
    expect(paid.status).toBe(200);
    expect(paid.json.every((s: any) => s.status === 'paid')).toBe(true);
    const replay = await call('POST', '/settlements/paid', o, { ids, paidAt: `${THIS_WEEK}T17:00:00.000Z`, method: 'direct_deposit', reference: 'ACH 5521' }, { 'idempotency-key': key });
    expect(replay.json).toEqual(paid.json);
    // Without a key it is still safe: already paid stays as recorded.
    const again = await call('POST', '/settlements/paid', o, { ids, method: 'check', reference: 'other' });
    expect(again.json.map((s: any) => s.paidRef)).toEqual(['ACH 5521', 'ACH 5521']);
    expect((await call('POST', '/settlements/paid', o, { ids, method: 'bitcoin' })).status).toBe(422);

    const mine = (await call('GET', '/snapshot', d1.token)).json.statements[0];
    expect(mine).toMatchObject({ status: 'paid', paidMethod: 'direct_deposit', paidRef: 'ACH 5521' });
    const text = pdfText(new Uint8Array(await (await fetch((await call('GET', `/settlements/${mine.id}/pdf`, d1.token)).json.url)).arrayBuffer()));
    expect(text).toContain('direct deposit');

    const year = Number(THIS_WEEK.slice(0, 4));
    const y = await call('GET', `/settlements/year/${year}`, o);
    expect(y.status).toBe(200);
    expect(y.json.rows.find((r: any) => r.driverName === d1.name)).toMatchObject({ payType: 'contractor', statements: 1, gross: 1234.5, net: 1234.5 });
    expect(y.json.rows.find((r: any) => r.driverName === d2.name)).toMatchObject({ gross: 800, deductions: 100, net: 700 });
    expect((await (await fetch(y.json.csvUrl)).text()).split('\n')[0]).toBe('driver_name,pay_type,statements,gross_pay,reimbursements,deductions,net_pay');
  });
});

describe('adjustments and voids (ticket 07)', () => {
  test('a correction goes on the next statement; void only before paid; voided loads come back', async () => {
    const o = await company();
    const d = await driver(o);
    await delivered(o, addDays(WEEK_BEFORE, 1), { driverId: d.id, driverPay: 1000 });
    const s1 = forDriver((await draft(o, WEEK_BEFORE)).statements, d.id);
    await call('POST', `/settlements/${s1.id}/approve`, o);
    expect((await call('POST', `/settlements/${s1.id}/adjust`, o, { amount: 45 })).status).toBe(422); // needs a note
    const adj = await call('POST', `/settlements/${s1.id}/adjust`, o, { amount: 45, note: 'Missed stop pay' });
    expect(adj.status).toBe(201);
    await call('POST', '/settlements/paid', o, { ids: [s1.id], method: 'payroll' });
    expect((await call('POST', `/settlements/${s1.id}/void`, o)).status).toBe(409);

    const l2 = await delivered(o, addDays(LAST_WEEK, 1), { driverId: d.id, driverPay: 700 });
    const s2 = forDriver((await draft(o, LAST_WEEK)).statements, d.id);
    const a = s2.lines.find((x: any) => x.kind === 'adjustment');
    expect(a).toMatchObject({ amount: 45, refStatementId: s1.id });
    expect(a.detail).toContain(`#${s1.number}`);
    expect(s2.net).toBe(745);
    // The original stays as it was.
    expect((await call('GET', `/settlements/${s1.id}`, o)).json.net).toBe(1000);

    // Approved but not paid: can be voided. Its load and the adjustment go on the next draft.
    await call('POST', `/settlements/${s2.id}/approve`, o);
    expect((await call('GET', '/snapshot', d.token)).json.statements.length).toBe(2);
    const v = await call('POST', `/settlements/${s2.id}/void`, o);
    expect(v.json.status).toBe('void');
    expect((await call('GET', '/snapshot', d.token)).json.statements.length).toBe(1);
    const s3 = forDriver((await draft(o, THIS_WEEK)).statements, d.id);
    expect(s3.lines.find((x: any) => x.kind === 'load').loadId).toBe(l2.id);
    expect(s3.net).toBe(745);

    // Removing a line from a draft moves it to the next week.
    const kept = s3.lines.filter((x: any) => x.kind !== 'adjustment');
    const edited = await call('PUT', `/settlements/${s3.id}/lines`, o, { lines: kept });
    expect(edited.json.net).toBe(700);
    expect(forDriver((await draft(o, THIS_WEEK)).statements, d.id).net).toBe(700); // re-draft keeps the edit
  });
});

describe('two carriers', () => {
  test('a lease driver at two carriers sees each carrier\'s statements separately', async () => {
    const a = await company('Carrier A'), b = await company('Carrier B');
    const p = phone();
    const da = await driver(a, p, '111111');
    const db2 = await call('POST', '/drivers', b, { name: 'Same person', phone: p, pin: '111111' });
    await delivered(a, addDays(LAST_WEEK, 1), { driverId: da.id, driverPay: 1111 });
    await delivered(b, addDays(LAST_WEEK, 1), { driverId: db2.json.id, driverPay: 2222 });
    for (const [o, id] of [[a, da.id], [b, db2.json.id]] as const) {
      const s = forDriver((await draft(o, LAST_WEEK)).statements, id);
      await call('POST', `/settlements/${s.id}/approve`, o);
    }
    const login = await call('POST', '/auth/driver/login', '', { phone: p, pin: '111111' });
    const choices = login.json.companies ?? login.json.choices;
    const tokens: string[] = choices
      ? await Promise.all(choices.map(async (c: any) => (await call('POST', '/auth/driver/login', '', { phone: p, pin: '111111', companyId: c.id ?? c.companyId })).json.token))
      : [login.json.token];
    const nets = await Promise.all(tokens.map(async (t) => (await call('GET', '/snapshot', t)).json.statements.map((s: any) => s.net)));
    expect(nets.sort()).toEqual([[1111], [2222]]);
  });
});

describe('plan gate', () => {
  test('settlements is live in the pricing catalog and on Fleet and up', async () => {
    const catalog = await Bun.file(new URL('../pricing/catalog.json', import.meta.url)).json();
    expect(catalog.features.settlements.status).toBe('live');
    expect(catalog.plans.filter((p: any) => p.features.includes('settlements')).map((p: any) => p.key)).toEqual(['fleet', 'pro', 'enterprise']);
  });
});
