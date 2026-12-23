// Billing speed (billing lag) report. Seam 1 (in process, fixed clock): a seeded timeline of five loads, clean and
// held, this month and last, with each blocker's hours and who it waited on, the summary (median days to bill,
// billed same day, top blockers, per broker and driver, clean vs held) and the CSV. Seam 2 (HTTP): the same timeline
// written to the database, read back through GET /reports/billing-speed?asOf=..., the CSV export and the Today line;
// and the database triggers that keep the times (scan uploaded, rescan asked, extra decided).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { loadLag, reportCsv, summarize, type Timeline } from '../src/billing-lag';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
afterAll(() => db.close());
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
  return { status: res.status, json, headers: res.headers };
}
const rnd = () => Math.random().toString(36).slice(2, 8);

// The fixed clock: Friday Nov 20 2026, noon in Chicago.
const NOW = '2026-11-20T18:00:00.000Z';
const TZ = 'America/Chicago';
const Z = (s: string) => `2026-${s}:00.000Z`;

/** Five loads. A: clean, billed same day. B: held by a cut-off page and an extra waiting for review. C: last month.
 *  D: delivered yesterday, no POD yet. E: POD not signed (POD check), then a rescan for the signature. */
function seeded(ids: Record<string, string> = {}, people = { bw: 'Bluewater Logistics', sf: 'Summit Freight', ana: 'Ana Ruiz', jose: 'Jose Park' }): Timeline[] {
  const L = (k: string, broker: 'bw' | 'sf', driver: 'ana' | 'jose', createdAt: string, deliveredAt: string) =>
    ({ id: ids[k] ?? k, loadNumber: `LAG-${k}`, brokerId: ids[broker] ?? broker, brokerName: people[broker], driverId: ids[driver] ?? driver, driverName: people[driver], createdAt: Z(createdAt), deliveredAt: Z(deliveredAt) });
  const up = (docType: string, at: string) => ({ docType, kind: 'uploaded', at: Z(at) });
  const inv = (n: string, sentAt: string | null) => ({ number: n, exportedAt: null, sentAt: sentAt && Z(sentAt), fundedAt: null, paidAt: null });
  return [
    { load: L('A', 'bw', 'ana', '11-10T14:00', '11-12T15:00'), invoice: inv('INV-A', '11-12T19:00'), docEvents: [up('rate_con', '11-10T14:05'), up('pod', '11-12T15:30')], pods: [], extras: [], requests: [] },
    {
      load: L('B', 'sf', 'ana', '11-10T14:00', '11-13T16:00'), invoice: inv('INV-B', '11-15T15:00'),
      docEvents: [up('rate_con', '11-10T14:00'), up('pod', '11-13T17:00'), { docType: 'pod', kind: 'rescan', at: Z('11-13T18:00'), note: 'Part of the page is cut off' }, up('pod', '11-14T15:00')],
      pods: [{ uploadedAt: Z('11-14T15:00'), signed: true }], extras: [{ type: 'detention', reportedAt: Z('11-13T16:30'), decidedAt: Z('11-14T20:00'), status: 'approved' }], requests: [],
    },
    { load: L('C', 'bw', 'jose', '10-15T14:00', '10-20T15:00'), invoice: inv('INV-C', '10-21T15:00'), docEvents: [up('rate_con', '10-15T14:00'), up('pod', '10-20T16:00')], pods: [], extras: [], requests: [] },
    { load: L('D', 'bw', 'jose', '11-15T14:00', '11-19T15:00'), invoice: null, docEvents: [up('rate_con', '11-15T14:00')], pods: [], extras: [], requests: [] },
    {
      load: L('E', 'sf', 'jose', '11-12T14:00', '11-16T15:00'), invoice: inv('INV-E', '11-17T16:00'),
      docEvents: [up('rate_con', '11-12T14:00'), up('pod', '11-16T16:00'), { docType: 'pod', kind: 'rescan', at: Z('11-16T20:00'), note: 'Signature is missing' }, up('pod', '11-17T14:00')],
      pods: [{ uploadedAt: Z('11-16T16:00'), signed: false }], extras: [], requests: [],
    },
  ];
}

const blockersOf = (l: ReturnType<typeof loadLag>) => l.blockers.map((b) => [b.kind, b.hours, b.waitingOn, b.who, !!b.closedAt]);

describe('billing lag (fixed clock)', () => {
  const now = Date.parse(NOW);
  const lags = seeded().map((t) => loadLag(t, now));
  const by = Object.fromEntries(lags.map((l) => [l.loadNumber, l]));

  test('clean load: POD half an hour after delivery, billed 3.5 hours after the paperwork was in', () => {
    const a = by['LAG-A'];
    expect(blockersOf(a)).toEqual([['missing_pod', 0.5, 'driver', 'Ana Ruiz', true], ['ready_not_billed', 3.5, 'office', 'Office', true]]);
    expect(a).toMatchObject({ paperworkCompleteAt: Z('11-12T15:30'), billedAt: Z('11-12T19:00'), daysToBill: 0.2, held: false, driverHours: 0.5, officeHours: 3.5 });
  });

  test('held load: a cut-off page (driver) and an extra waiting for review (office)', () => {
    const b = by['LAG-B'];
    expect(blockersOf(b)).toEqual([
      ['missing_pod', 1, 'driver', 'Ana Ruiz', true],
      ['extras', 27.5, 'office', 'Office', true],
      ['missing_page', 21, 'driver', 'Ana Ruiz', true],
      ['ready_not_billed', 19, 'office', 'Office', true],
    ]);
    expect(b).toMatchObject({ paperworkCompleteAt: Z('11-14T20:00'), daysToBill: 2, held: true, driverHours: 22, officeHours: 46.5 });
  });

  test('unsigned POD: open until the rescan, then the rescan until the new POD', () => {
    expect(blockersOf(by['LAG-E'])).toEqual([['missing_pod', 1, 'driver', 'Jose Park', true], ['unsigned', 4, 'driver', 'Jose Park', true], ['unsigned', 18, 'driver', 'Jose Park', true], ['ready_not_billed', 2, 'office', 'Office', true]]);
    expect(by['LAG-E'].daysToBill).toBe(1);
  });

  test('not billed yet: the POD is still missing, open until now; paperwork not complete', () => {
    expect(blockersOf(by['LAG-D'])).toEqual([['missing_pod', 27, 'driver', 'Jose Park', false]]);
    expect(by['LAG-D']).toMatchObject({ paperworkCompleteAt: null, billedAt: null, daysToBill: null, held: true });
  });

  test('summary: this month vs last, billed same day, top blockers, per broker and driver, clean vs held', () => {
    const s = summarize(lags, TZ, now, 'this_month');
    expect(s.loads.map((l) => l.loadNumber)).toEqual(['LAG-D', 'LAG-E', 'LAG-B', 'LAG-A']);
    // Billed: A 0.2, E 1.0, B 2.0 -> median 1.0. Same day: A of A, B, D, E (D was delivered yesterday) -> 25%.
    expect(s.thisMonth).toMatchObject({ loads: 4, billed: 3, medianDays: 1, sameDayPct: 25 });
    expect(s.lastMonth).toMatchObject({ loads: 1, billed: 1, medianDays: 1, sameDayPct: 0 });
    expect(s.topBlockers.map((b) => [b.kind, b.hours, b.loads, b.open])).toEqual([['missing_pod', 29.5, 4, 1], ['extras', 27.5, 1, 0], ['unsigned', 22, 1, 0], ['missing_page', 21, 1, 0]]);
    expect(s.readyNotBilled).toMatchObject({ hours: 24.5, loads: 3 });
    expect(s.byBroker.map((b) => [b.name, b.loads, b.medianDays, b.sameDayPct, b.topBlocker?.kind])).toEqual([['Bluewater Logistics', 2, 0.2, 50, 'missing_pod'], ['Summit Freight', 2, 1.5, 0, 'extras']]);
    expect(s.byDriver.map((d) => [d.name, d.loads, d.driverHours, d.officeHours])).toEqual([['Ana Ruiz', 2, 22.5, 50], ['Jose Park', 2, 50, 2]]);
    expect(s.clean).toEqual({ loads: 1, medianDays: 0.2, officeHours: 3.5, driverHours: 0.5 });
    expect(s.held).toEqual({ loads: 2, medianDays: 1.5, officeHours: 24.3, driverHours: 22.5 });
    // Same day is by the company's calendar day: 8pm Chicago is still the same day though it is past midnight UTC.
    const late = loadLag({ ...seeded()[0], invoice: { number: 'X', exportedAt: null, sentAt: Z('11-13T01:30'), fundedAt: null, paidAt: null } }, now);
    expect(summarize([late], TZ, now).thisMonth.sameDayPct).toBe(100);
    expect(summarize([late], 'UTC', now).thisMonth.sameDayPct).toBe(0);
  });

  test('CSV: a row per load with every timestamp, and a row per blocker', () => {
    const r = { asOf: NOW, timeZone: TZ, ...summarize(lags, TZ, now, 'this_month') };
    const loads = reportCsv(r, 'loads').trim().split('\n');
    expect(loads[0]).toBe('load,invoice,broker,driver,delivered,paperwork_complete,exported,submitted,funded,paid,days_to_bill,billed_same_day,held,driver_hours,office_hours,blockers');
    expect(loads.find((l) => l.startsWith('LAG-A'))).toBe('LAG-A,INV-A,Bluewater Logistics,Ana Ruiz,2026-11-12 09:00,2026-11-12 09:30,,2026-11-12 13:00,,,0.2,yes,no,0.5,3.5,"Missing POD 0.5h (driver); Ready, not billed 3.5h (office)"');
    const blockers = reportCsv(r, 'blockers').trim().split('\n');
    expect(blockers[0]).toBe('load,broker,driver,blocker,waiting_on,who,opened,closed,hours');
    expect(blockers).toContain('LAG-D,Bluewater Logistics,Jose Park,Missing POD,driver,Jose Park,2026-11-19 09:00,open,27');
    expect(blockers.length).toBe(1 + 11);
  });
});

// ---------------------------------------------------------------- HTTP

describe('billing speed report (HTTP)', () => {
  let office = '';
  const ids: Record<string, string> = {};
  beforeAll(async () => {
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Lag Test ${rnd()}`, mcNumber: 'MC 1048837', name: 'Owner', email: `lag-${rnd()}${rnd()}@fleet.example`, password: 'password123', factorName: 'Test Factoring' });
    office = r.json.token;
    ids.bw = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: 'ap@bluewater.example', mc: 'MC 712455' })).json.id;
    ids.sf = (await call('POST', '/brokers', office, { name: 'Summit Freight', email: 'ap@summit.example', mc: 'MC 600100' })).json.id;
    for (const [k, name] of [['ana', 'Ana Ruiz'], ['jose', 'Jose Park']]) {
      const d = await call('POST', '/drivers', office, { name, phone: `6${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`, pin: '654321', truck: k === 'ana' ? '101' : '102' });
      expect(d.status).toBe(201);
      ids[k] = d.json.id;
    }
    const [co] = await db`select "companyId" from brokers where id = ${ids.bw}`;
    const cid = co.companyId as string;
    for (const k of ['A', 'B', 'C', 'D', 'E']) {
      const l = await call('POST', '/loads', office, { loadNumber: `LAG-${k}`, pickupNumber: 'PU 1', pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY', pickupAt: '2026-10-01T14:00:00Z', deliveryAt: '2026-10-02T14:00:00Z', rate: 2000 });
      ids[k] = l.json.id;
    }
    // Write the seeded timeline as the app would have left it.
    for (const t of seeded(ids)) {
      const l = t.load;
      await db`update loads set "createdAt" = ${l.createdAt}, "deliveredAt" = ${l.deliveredAt}, status = ${t.invoice ? 'invoiced' : 'delivered'}, "brokerId" = ${l.brokerId}, "driverId" = ${l.driverId} where id = ${l.id}`;
      for (const p of t.pods) await db`insert into documents (id, "companyId", "loadId", type, pages, "uploadedBy", "uploadedAt", "check") values (${`d_${rnd()}${rnd()}`}, ${cid}, ${l.id}, 'pod', '[]'::jsonb, 'driver', ${p.uploadedAt}, ${JSON.stringify({ signed: p.signed, legible: true })}::jsonb)`;
      await db`delete from doc_events where "loadId" = ${l.id}`;
      for (const e of t.docEvents) await db`insert into doc_events ("companyId", "loadId", "docType", kind, note, at) values (${cid}, ${l.id}, ${e.docType}, ${e.kind}, ${e.note ?? null}, ${e.at})`;
      for (const x of t.extras) await db`insert into accessorials (id, "companyId", "loadId", type, "reportedAt", status, unit, quantity, "customerRate", "driverRate", "billCustomer", "payDriver", "decidedAt") values (${`a_${rnd()}${rnd()}`}, ${cid}, ${l.id}, ${x.type}, ${x.reportedAt}, ${x.status}, 'hour', 2, 50, 25, true, true, ${x.decidedAt})`;
      if (t.invoice) await db`insert into invoices (id, "companyId", number, "loadId", lines, total, status, "sentAt", "sentVia", "createdAt") values (${`i_${rnd()}${rnd()}`}, ${cid}, ${t.invoice.number}, ${l.id}, '[]'::jsonb, 2000, 'sent', ${t.invoice.sentAt}, 'email', ${t.invoice.sentAt})`;
    }
  });

  test('GET /reports/billing-speed?asOf: the same numbers as the fixed-clock run', async () => {
    const r = await call('GET', `/reports/billing-speed?asOf=${NOW}`, office);
    expect(r.status).toBe(200);
    expect(r.json.timeZone).toBe(TZ);
    expect(r.json.thisMonth).toMatchObject({ loads: 4, billed: 3, medianDays: 1, sameDayPct: 25 });
    expect(r.json.lastMonth).toMatchObject({ loads: 1, medianDays: 1, sameDayPct: 0 });
    expect(r.json.topBlockers.map((b: any) => [b.kind, b.hours])).toEqual([['missing_pod', 29.5], ['extras', 27.5], ['unsigned', 22], ['missing_page', 21]]);
    expect(r.json.byDriver.map((d: any) => [d.name, d.driverHours])).toEqual([['Ana Ruiz', 22.5], ['Jose Park', 50]]);
    const b = r.json.loads.find((l: any) => l.loadNumber === 'LAG-B');
    expect(b.blockers.map((x: any) => [x.label, x.hours, x.who])).toEqual([['Missing POD', 1, 'Ana Ruiz'], ['Extras waiting for review', 27.5, 'Office'], ['Missing page', 21, 'Ana Ruiz'], ['Ready, not billed', 19, 'Office']]);
    const last = await call('GET', `/reports/billing-speed?asOf=${NOW}&period=last_month`, office);
    expect(last.json.loads.map((l: any) => l.loadNumber)).toEqual(['LAG-C']);
  });

  test('CSV export', async () => {
    const r = await fetch(`${API}/reports/billing-speed.csv?asOf=${NOW}`, { headers: { authorization: `Bearer ${office}` } });
    expect(r.headers.get('content-type')).toContain('text/csv');
    expect(r.headers.get('content-disposition')).toContain('billing-speed-this_month-loads.csv');
    const lines = (await r.text()).trim().split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[0].startsWith('load,invoice,broker,driver,delivered,paperwork_complete')).toBe(true);
    const b = await fetch(`${API}/reports/billing-speed.csv?asOf=${NOW}&rows=blockers`, { headers: { authorization: `Bearer ${office}` } });
    expect((await b.text()).trim().split('\n')).toHaveLength(12);
  });

  test('Today line: billed same day and median over the last 30 days', async () => {
    const r = await call('GET', `/reports/billing-speed/today?asOf=${NOW}`, office);
    // Last 30 days from Nov 20: A, B, D, E (C was Oct 20, 31 days before).
    expect(r.json.billing).toMatchObject({ loads: 4, billed: 3, sameDayPct: 25, medianDays: 1 });
    expect(r.json.billing.line).toBe('Billed same day: 25% · median 1 day');
    expect(r.json.factorProblems).toEqual([]);
    expect(r.json.pendingStatements).toBe(0);
  });

  test('the times are kept as things happen: scan uploaded, rescan asked (with its note), extra decided', async () => {
    const l = await call('POST', '/loads', office, { loadNumber: `LAG-T${rnd()}`, pickupNumber: 'PU', pickupCity: 'A, AR', deliveryCity: 'B, KY', pickupAt: '2026-11-01T14:00:00Z', deliveryAt: '2026-11-02T14:00:00Z', rate: 1000, driverId: ids.ana });
    const f = new FormData();
    f.set('type', 'pod');
    f.append('samples', 'pod');
    const d = await call('POST', `/loads/${l.json.id}/documents`, office, f);
    expect(d.status).toBe(201);
    expect((await call('PATCH', `/documents/${d.json.id}`, office, { reviewStatus: 'rescan', reviewNote: 'Scan every page' })).status).toBe(200);
    const ev = await db`select "docType", kind, note from doc_events where "loadId" = ${l.json.id} order by id`;
    expect(ev.map((e: any) => [e.docType, e.kind, e.note])).toEqual([['pod', 'uploaded', null], ['pod', 'rescan', 'Scan every page']]);
    const fd = new FormData();
    fd.set('data', JSON.stringify({ type: 'lumper', amountPaid: 150, note: 'Lumper' }));
    const a = await call('POST', `/loads/${l.json.id}/accessorials`, office, fd);
    expect(a.status).toBe(201);
    expect((await db`select "decidedAt" from accessorials where id = ${a.json.id}`)[0].decidedAt === null || a.json.status !== 'pending').toBe(true);
    await call('PATCH', `/accessorials/${a.json.id}`, office, { status: 'pending' });
    expect((await db`select "decidedAt" from accessorials where id = ${a.json.id}`)[0].decidedAt).toBeNull();
    await call('PATCH', `/accessorials/${a.json.id}`, office, { status: 'approved' });
    const [dec] = await db`select "decidedAt" from accessorials where id = ${a.json.id}`;
    expect(Date.now() - new Date(dec.decidedAt).getTime()).toBeLessThan(60_000);
  });
});
