// The rest of the beta findings: fuel surcharge apart from line haul (reader, invoice, pay), what the driver needs at
// delivery, repeated stops, broker billing address and direct billing, funding split, void and reissue, company
// details on invoices, and no IFTA warning for a quarter that ended before the company joined.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { buildInvoiceLines } from '../src/billing';
import { extraStops, rateConForm } from '../src/brokers';
import { equipmentFrom, parseRateCon, pdfText } from '../src/ratecon';
import { payFromBasis } from '../src/settlements';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const FIX = `${import.meta.dir}/fixtures`;
const rnd = () => Math.random().toString(36).slice(2, 8);

async function call(method: string, path: string, token = '', body?: unknown) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
async function signup(extra: Record<string, unknown> = {}) {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Polish ${rnd()} (safe to delete)`, mcNumber: '1048837', name: 'Owner', email: `polish-${rnd()}${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring', ...extra });
  expect(r.status).toBe(200);
  return r.json.token as string;
}
/** A delivered load with a rate con and a POD on file: ready to bill. */
async function readyLoad(office: string, input: Record<string, unknown>) {
  const l = await call('POST', '/loads', office, { loadNumber: `P-${rnd()}`, pickupNumber: `PU-${rnd()}`, pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY', pickupAt: '2026-11-20T14:00:00Z', deliveryAt: '2026-11-21T14:00:00Z', rate: 2500, ...input });
  expect(l.status).toBe(201);
  for (const type of ['rate_con', 'pod']) {
    const f = new FormData();
    f.set('type', type);
    f.append('samples', type === 'pod' ? 'pod' : 'ratecon');
    expect((await call('POST', `/loads/${l.json.id}/documents`, office, f)).status).toBe(201);
  }
  expect((await call('PATCH', `/loads/${l.json.id}`, office, { status: 'delivered', deliveredAt: '2026-11-21T16:00:00Z' })).status).toBe(200);
  return l.json;
}

describe('rate con reading', () => {
  test('fuel surcharge, delivery number, trailer and reefer setting from the PDF text', async () => {
    const read = async (f: string) => parseRateCon(await pdfText(new Uint8Array(readFileSync(`${FIX}/${f}`))), 'MC 1048837', 'Reed Transport LLC');
    const bw = await read('ratecon-bluewater.pdf');
    expect(bw).toMatchObject({ loadNumber: 'BW-88907', rate: 2500, fuelSurcharge: 225, equipment: 'van' });
    const sf = await read('ratecon-summit-2.pdf');
    expect(sf).toMatchObject({ loadNumber: 'SF-68800', deliveryNumber: 'D82132', equipment: 'reefer', temperature: '34°F' });
    // "Flat $2,125.00 + FSC $200.00 = $2,325.00": FSC is the fuel surcharge.
    expect(sf.fuelSurcharge).toBe(200);
    expect((await read('ratecon-summit-1.pdf')).fuelSurcharge).toBe(215);
    expect(equipmentFrom("53' Dry Van")).toBe('van');
    expect(equipmentFrom('Step deck 48')).toBe('step_deck');
    expect(equipmentFrom('Conestoga')).toBe('');
  });

  test('the pickup and delivery repeated as stops are dropped; a real middle stop stays', () => {
    const base = { pickupCity: 'Laredo, TX', pickupAddress: '1 Port Dr, Laredo, TX 78045', deliveryCity: 'Houston, TX', deliveryAddress: '9 Ship Ch, Houston, TX 77029' };
    expect(extraStops({ ...base, stops: [{ city: 'Laredo, TX', type: 'pickup', address: '1 Port Dr, Laredo, TX 78045' }, { city: 'Houston, TX', type: 'delivery' }] })).toBeUndefined();
    expect(extraStops({ ...base, stops: [{ city: 'Laredo, TX', type: 'pickup' }, { city: 'San Antonio, TX', type: 'delivery', address: '5 Elm' }, { city: 'Houston, TX', type: 'delivery', address: '9 Ship Ch, Houston, TX 77029' }] }))
      .toEqual([{ city: 'San Antonio, TX', type: 'delivery', address: '5 Elm' }]);
    // A second pickup in the same city at another address is a real stop.
    expect(extraStops({ ...base, stops: [{ city: 'Laredo, TX', type: 'pickup', address: '77 Mines Rd, Laredo, TX' }] })).toHaveLength(1);
  });

  test('the form carries the new fields; a fuel surcharge as big as the rate is ignored', () => {
    const r = { loadNumber: 'A-1', pickupNumber: '', brokerName: 'X', brokerEmail: '', brokerMc: '', pickupCity: 'Dallas, TX', pickupAt: '2026-12-20T08:00', deliveryCity: 'Austin, TX', deliveryAt: '2026-12-21T08:00', rate: 1000, miles: 0, commodity: '', weightLbs: 0, stops: [], lowConfidence: [], source: 'rules',
      fuelSurcharge: 120, deliveryNumber: ' D-9 ', equipment: 'reefer' as const, temperature: '-10°F', instructions: 'Call 1 hour out.' };
    expect(rateConForm(r).fields).toMatchObject({ fuelSurcharge: 120, deliveryNumber: 'D-9', needsEquipment: 'reefer', temperature: '-10°F', notes: 'Call 1 hour out.' });
    expect(rateConForm({ ...r, fuelSurcharge: 1000 }).fields.fuelSurcharge).toBeUndefined();
  });
});

describe('fuel surcharge: invoice and pay', () => {
  test('the invoice shows line haul and fuel surcharge as two lines with the same total', () => {
    const lines = buildInvoiceLines({ id: 'l1', rate: 2500, fuelSurcharge: 225, pickupCity: 'A, TX', deliveryCity: 'B, TX' }, []);
    expect(lines.map((l) => [l.label, l.amount, l.kind])).toEqual([['Line haul', 2275, 'linehaul'], ['Fuel surcharge', 225, 'linehaul']]);
    expect(buildInvoiceLines({ id: 'l1', rate: 2500, pickupCity: 'A, TX', deliveryCity: 'B, TX' }, [])).toHaveLength(1);
  });

  test('percent pay: whole rate (default), line haul only, or line haul plus the whole surcharge', () => {
    const load = { rate: 2500, fuelSurcharge: 225 };
    expect(payFromBasis({ kind: 'percent', rate: 88 }, load)).toBe(2200);
    expect(payFromBasis({ kind: 'percent', rate: 88, fsc: 'exclude' }, load)).toBe(2002);
    expect(payFromBasis({ kind: 'percent', rate: 88, fsc: 'all' }, load)).toBe(2227);
    expect(payFromBasis({ kind: 'per_mile', rate: 0.62, fsc: 'exclude' }, { ...load, miles: 316 })).toBe(195.92);
  });
});

describe('loads, brokers and invoices (HTTP)', () => {
  test('fuel surcharge must be part of the rate; drivers see the delivery number and reefer setting, never money', async () => {
    const office = await signup();
    const driver = await call('POST', '/drivers', office, { name: 'Dee Driver', phone: `214555${String(Math.floor(Math.random() * 1e4)).padStart(4, '0')}`, pin: '654321', truck: '7' });
    expect(driver.status).toBe(201);
    const base = { loadNumber: `F-${rnd()}`, pickupCity: 'Dallas, TX', deliveryCity: 'Austin, TX', pickupAt: '2026-12-20T14:00:00Z', deliveryAt: '2026-12-21T14:00:00Z', rate: 1500 };
    expect((await call('POST', '/loads', office, { ...base, fuelSurcharge: 1500 })).status).toBe(422);
    const l = await call('POST', '/loads', office, { ...base, fuelSurcharge: 150, deliveryNumber: ' D-77 ', temperature: '34°F', needsEquipment: 'reefer', driverId: driver.json.id });
    expect(l.status).toBe(201);
    expect(l.json).toMatchObject({ fuelSurcharge: 150, deliveryNumber: 'D-77', temperature: '34°F', needsEquipment: 'reefer' });
    expect((await call('PATCH', `/loads/${l.json.id}`, office, { rate: 100 })).status).toBe(422);
    const login = await call('POST', '/auth/driver/login', '', { phone: driver.json.phone, pin: '654321' });
    const mine = (await call('GET', '/snapshot', login.json.token)).json.loads.find((x: any) => x.id === l.json.id);
    expect(mine).toMatchObject({ deliveryNumber: 'D-77', temperature: '34°F' });
    expect(mine.rate).toBeUndefined();
    expect(mine.fuelSurcharge).toBeUndefined();
  });

  test('company details and a broker billing address are saved and checked', async () => {
    const office = await signup();
    expect((await call('PATCH', '/settings', office, { companyAddress: '4120 Commerce St\nDallas, TX 75226', companyPhone: '(214) 555-0100', remitInstructions: 'ACH: First National, routing 111000025' })).status).toBe(200);
    expect((await call('PATCH', '/settings', office, { remitInstructions: 'x'.repeat(401) })).status).toBe(422);
    expect((await call('GET', '/snapshot', office)).json.settings).toMatchObject({ companyAddress: '4120 Commerce St\nDallas, TX 75226', companyPhone: '(214) 555-0100' });
    const b = await call('POST', '/brokers', office, { name: 'Summit Freight', email: 'ap@summit.example', address: ' Accounts Payable \n\n500 Main St\nChicago, IL 60601 ', billDirect: true });
    expect(b.json).toMatchObject({ address: 'Accounts Payable\n500 Main St\nChicago, IL 60601', billDirect: true });
    const p = await call('PATCH', `/brokers/${b.json.id}`, office, { billDirect: false, address: '' });
    expect(p.json.billDirect).toBe(false);
    expect(p.json.address).toBeUndefined();
  });

  test('a broker billed directly is never exported to the factor, and mixed batches are refused', async () => {
    const office = await signup();
    const direct = (await call('POST', '/brokers', office, { name: 'Quick Pay Brokerage', email: 'ap@quickpay.example', billDirect: true })).json.id;
    const factored = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: 'ap@bluewater.example' })).json.id;
    const a = await readyLoad(office, { brokerId: direct });
    const b = await readyLoad(office, { brokerId: factored });
    const exp = await call('POST', '/packets/export', office, { loadIds: [a.id] });
    expect(exp.status).toBe(422);
    expect(exp.json.error).toMatch(/bill directly/);
    const mixed = await call('POST', '/packets/send', office, { loadIds: [a.id, b.id] });
    expect(mixed.status).toBe(422);
    expect(mixed.json.error).toMatch(/separately/);
    expect((await call('POST', '/packets/export', office, { loadIds: [b.id] })).status).toBe(201);
  });

  test('funding with fee and reserve; void and reissue puts the load back in Ready to bill', async () => {
    const office = await signup();
    const br = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: 'ap@bluewater.example' })).json.id;
    const l1 = await readyLoad(office, { brokerId: br });
    const l2 = await readyLoad(office, { brokerId: br });
    const exp = (await call('POST', '/packets/export', office, { loadIds: [l1.id, l2.id] })).json.invoices as any[];
    const [i1, i2] = [exp.find((i) => i.loadId === l1.id), exp.find((i) => i.loadId === l2.id)];
    expect((await call('POST', '/invoices/submitted', office, { invoiceIds: [i1.id, i2.id], reference: 'S-1' })).status).toBe(200);

    expect((await call('POST', `/invoices/${i1.id}/funded`, office, { amount: 2300, fee: 75, reserve: 250 })).status).toBe(422);
    const f = await call('POST', `/invoices/${i1.id}/funded`, office, { amount: 2275, fee: 75, reserve: 150 });
    expect(f.status).toBe(200);
    expect(f.json).toMatchObject({ fundedAmount: 2275, fundedFee: 75, reserveAmount: 150 });
    // Money moved: no void.
    expect((await call('POST', `/invoices/${i1.id}/void`, office, { reason: 'wrong' })).status).toBe(409);

    expect((await call('POST', `/invoices/${i2.id}/void`, office, {})).status).toBe(422);
    const v = await call('POST', `/invoices/${i2.id}/void`, office, { reason: 'Wrong detention amount' });
    expect(v.status).toBe(200);
    expect(v.json).toMatchObject({ status: 'void', voidReason: 'Wrong detention amount' });
    const snap = (await call('GET', '/snapshot', office)).json;
    expect(snap.loads.find((x: any) => x.id === l2.id)).toMatchObject({ status: 'delivered' });
    expect(snap.loads.find((x: any) => x.id === l2.id).invoiceId ?? null).toBeNull();
    // Billed again: a new invoice with a new number; the void one stays on file.
    const again = (await call('POST', '/packets/export', office, { loadIds: [l2.id] })).json.invoices[0];
    expect(again.number).not.toBe(i2.number);
    expect((await call('POST', `/invoices/${i2.id}/void`, office, { reason: 'again' })).status).toBe(409);
  });

  test('no overdue IFTA warning for a quarter that ended before the company joined', async () => {
    const office = await signup();
    expect((await call('PATCH', '/settings', office, { ifta: true })).status).toBe(200);
    const o = (await call('GET', '/ifta', office)).json;
    expect(o.reminder).toBeNull();
  });
});
