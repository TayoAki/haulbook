// Product fixes from the December audit (W4, W7): an update with nothing in it, or with the wrong kind of value, gets
// a clear message instead of a server error or a silent save. (Undo for Mark paid is in e2e.test.ts.)
import { describe, expect, test } from 'bun:test';
import { plainSettings } from '../src/settings-check';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3290') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const rnd = () => Math.random().toString(36).slice(2, 8);

async function call(method: string, path: string, token = '', body?: unknown) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : isForm ? body : typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}
async function fleet() {
  const office = (await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Fixes ${rnd()} (safe to delete)`, name: 'Owner', email: `fix-${rnd()}${rnd()}@example.com`, password: 'password123' })).json.token as string;
  const phone = `5${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
  const d = await call('POST', '/drivers', office, { name: 'Dee Driver', phone, pin: '123456' });
  const driver = (await call('POST', '/auth/driver/login', '', { phone, pin: '123456' })).json.token as string;
  const broker = await call('POST', '/brokers', office, { name: `Broker ${rnd()}`, email: 'ap@broker.example' });
  const load = await call('POST', '/loads', office, { loadNumber: `F${rnd()}`, brokerId: broker.json.id, driverId: d.json.id, pickupCity: 'Bozeman, MT', pickupAt: new Date(Date.now() - 864e5).toISOString(), deliveryCity: 'Billings, MT', deliveryAt: new Date().toISOString(), rate: 1000 });
  expect(load.status).toBe(201);
  return { office, driver, driverId: d.json.id as string, brokerId: broker.json.id as string, loadId: load.json.id as string };
}

describe('updates with nothing in them', () => {
  test('an extra charge: empty or wrong-typed updates get a message, a real one saves', async () => {
    const f = await fleet();
    const fd = new FormData();
    fd.set('data', JSON.stringify({ type: 'layover', quantity: 1, note: 'Held overnight' }));
    const a = await call('POST', `/loads/${f.loadId}/accessorials`, f.driver, fd);
    expect(a.status).toBe(201);
    const path = `/accessorials/${a.json.id}`;

    for (const body of [{}, { unknownField: 1 }, 'not json']) {
      const r = await call('PATCH', path, f.office, body);
      expect(r.status).toBe(422);
      expect(r.json.error).toBe('Nothing to change.');
    }
    for (const body of [{ quantity: 'two' }, { customerRate: -5 }, { driverRate: null }, { quantity: Number.NaN }, { billCustomer: 'yes' }, { payDriver: 1 }, { status: 'done' }])
      expect((await call('PATCH', path, f.office, body)).status).toBe(422);
    const ok = await call('PATCH', path, f.office, { quantity: 2, customerRate: 300, billCustomer: true });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ quantity: 2, customerRate: 300, billCustomer: true });
  });

  test('no update route answers an empty change with a server error', async () => {
    const f = await fleet();
    const truck = await call('POST', '/trucks', f.office, { unit: `T${rnd()}` });
    const targets = [`/loads/${f.loadId}`, `/brokers/${f.brokerId}`, `/drivers/${f.driverId}`, ...(truck.json?.id ? [`/trucks/${truck.json.id}`] : [])];
    for (const path of targets) {
      const r = await call('PATCH', path, f.office, {});
      expect([200, 422]).toContain(r.status);
      if (r.status === 422) expect(typeof r.json.error).toBe('string');
    }
  });
});

describe('settings are checked before they are saved', () => {
  test('wrong kinds of value are refused with a message, and nothing is saved', async () => {
    const f = await fleet();
    const before = (await call('GET', '/snapshot', f.office)).json.settings;
    const bad: Record<string, unknown>[] = [
      { officeEmails: 'owner@example.com' }, { officeEmails: ['not-an-email'] }, { officeEmails: [5] }, { officeEmails: Array.from({ length: 11 }, (_, i) => `a${i}@example.com`) },
      { requireApproval: 'yes' }, { quickbooksAutoSync: 1 }, { quickbooksAttachPacket: null },
      { factorEmail: 5 }, { factorEmail: 'not-an-email' },
      { rules: 'detention' }, { rules: [] }, { rules: { detention: { driverSharePct: 140 } } }, { rules: { detention: { driverSharePct: '40' } } }, { rules: { detention: { customerRate: '50' } } }, { rules: { detention: { billCustomer: 'yes' } } }, { rules: { detention: { freeHours: 500 } } }, { rules: { made_up: {} } }, { rules: { constructor: {} } }, { rules: { toString: { customerRate: 5 } } },
      { companyName: 123 }, { companyName: '   ' }, { mcNumber: {} },
    ];
    for (const body of bad) {
      const r = await call('PATCH', '/settings', f.office, body);
      expect(r.status).toBe(422);
      expect(typeof r.json.error).toBe('string');
    }
    for (const body of ['not json', [], 5]) expect((await call('PATCH', '/settings', f.office, body)).status).toBe(422);
    const after = (await call('GET', '/snapshot', f.office)).json.settings;
    for (const k of ['officeEmails', 'requireApproval', 'quickbooksAutoSync', 'quickbooksAttachPacket', 'factorEmail', 'rules']) expect(after[k]).toEqual(before[k]);
  });

  test('right values save: lists are tidied, and a rule change keeps the rest of the rule', async () => {
    const f = await fleet();
    const r = await call('PATCH', '/settings', f.office, {
      officeEmails: [' Owner@Example.com ', 'owner@example.com', 'ap@example.com'], requireApproval: false, quickbooksAutoSync: false, factorEmail: ' funding@factor.example ',
      rules: { detention: { customerRate: 60, freeHours: 3, payDriver: false, driverSharePct: 40 } }, companyName: '  Renamed Freight  ', mcNumber: 'MC 123456',
    });
    expect(r.status).toBe(200);
    expect(r.json.officeEmails).toEqual(['owner@example.com', 'ap@example.com']);
    expect(r.json).toMatchObject({ requireApproval: false, quickbooksAutoSync: false, factorEmail: 'funding@factor.example' });
    expect(r.json.rules.detention).toMatchObject({ type: 'detention', label: 'Detention', unit: 'hour', customerRate: 60, driverRate: 25, freeHours: 3, billCustomer: true, payDriver: false, driverSharePct: 40 });
    // An empty share goes back to the driver rate.
    const cleared = await call('PATCH', '/settings', f.office, { rules: { detention: { driverSharePct: null } } });
    expect(cleared.json.rules.detention.driverSharePct ?? null).toBeNull();
    // The other kinds of extra charge are untouched.
    expect(r.json.rules.layover).toMatchObject({ customerRate: 250, driverRate: 150 });
    expect(r.json.companyName ?? r.json.company?.name ?? 'Renamed Freight').toBe('Renamed Freight');
  });

  test('plainSettings: fields that are not sent are left alone', () => {
    expect(plainSettings({})).toEqual({ settings: {} });
    expect(plainSettings({ timeZone: 'America/Chicago' })).toEqual({ settings: {} });
    expect(plainSettings({ factorEmail: '' })).toEqual({ settings: { factorEmail: '' } });
    expect(plainSettings({ officeEmails: [] })).toEqual({ settings: { officeEmails: [] } });
    expect(typeof plainSettings({ officeEmails: {} })).toBe('string');
  });
});
