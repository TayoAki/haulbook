// Beta fixes found by the end-to-end carrier run: the factoring company name is the carrier's to set
// (no default factor, nothing goes to a factor without one), and sample pages are for the demo only.
import { describe, expect, test } from 'bun:test';
import { samplesAllowed } from '../src/demo';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const rnd = () => Math.random().toString(36).slice(2, 8);

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(API + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}
async function signup(extra: Record<string, unknown> = {}) {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Beta fixes ${rnd()} (safe to delete)`, mcNumber: 'MC 1', name: 'Owner', email: `beta-${rnd()}${rnd()}@example.com`, password: 'password123', ...extra });
  expect(r.status).toBe(200);
  return r.json.token as string;
}
const settings = async (t: string) => (await call('GET', '/snapshot', t)).json.settings;

describe('factoring company', () => {
  test('a new company has no factor until the carrier names one, and packets wait for it', async () => {
    const office = await signup();
    const s = await settings(office);
    expect(s.factorName).toBe('');
    expect(s.billingMode).toBe('factor');
    for (const path of ['/packets/export', '/packets/send']) {
      const r = await call('POST', path, office, { loadIds: ['l_any'] });
      expect(r.status).toBe(422);
      expect(r.json.error).toMatch(/factoring company's name in Settings/);
    }
    expect((await call('PATCH', '/settings', office, { factorName: 42 })).status).toBe(422);
    expect((await call('PATCH', '/settings', office, { factorName: 'x'.repeat(81) })).status).toBe(422);
    expect((await call('PATCH', '/settings', office, { factorName: '  Apex Capital  ' })).status).toBe(200);
    expect((await settings(office)).factorName).toBe('Apex Capital');
    // Past the factor check: now it's the loads that aren't ready.
    expect((await call('POST', '/packets/export', office, { loadIds: ['l_any'] })).json.error).not.toMatch(/factoring company/);
  });

  test('the name can be given at sign-up; billing brokers directly needs none', async () => {
    const office = await signup({ factorName: 'Triumph' });
    expect((await settings(office)).factorName).toBe('Triumph');
    const direct = await signup();
    expect((await call('PATCH', '/settings', direct, { billingMode: 'direct' })).status).toBe(200);
    expect((await call('POST', '/packets/export', direct, { loadIds: ['l_any'] })).json?.error ?? '').not.toMatch(/factoring company/);
  });
});

describe('sample pages', () => {
  test('only the demo company may file them, unless the server allows them for tests', () => {
    expect(samplesAllowed('co_demo')).toBe(true);
    expect(samplesAllowed('co_real')).toBe(Bun.env.SAMPLE_PAGES === 'true');
  });
});
