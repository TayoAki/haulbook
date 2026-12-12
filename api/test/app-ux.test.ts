// Mobbin comparison improvements (see "HaulBook Mobbin comparison.md"): the pure logic behind the driver's
// one-button flow, the paperwork checklist, Billing headline, board totals, load stages, route legs,
// setup checklist and the tracking page's ETA window. No server needed: `bun test test/app-ux.test.ts`.
import { describe, expect, mock, test } from 'bun:test';
import { missingDocs, nextAction, nextAppointment, requiredDocs, stopCounter } from '../../app/src/lib/tripFlow';
import {
  billingHeadline, boardDayTotals, dayStrip, boardRowTotals, countBy, fmtDrive, legMinutes, loadStages, planDiff, setupChecklist, stopMark, windowMissMin,
} from '../../app/src/lib/summaries';
import { etaWindow, renderPage, type TrackView } from '../src/tracking';
import { OFFICE_TOUR, TRACK_TOUR } from '../../app/src/lib/tourSteps';

// lib/billingDocs → lib/billing → lib/format → lib/i18n touches React Native and Expo: stub them at that boundary.
mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('expo-localization', () => ({ getLocales: () => [{ languageCode: 'en' }] }));
mock.module('expo-secure-store', () => ({ getItem: () => null, setItem: () => undefined, getItemAsync: async () => null, setItemAsync: async () => undefined }));
const app = (m: string) => import(`../../app/src/lib/${m}`);
const { packetChecks, packetPages } = (await app('billingDocs')) as any;

const base = { recording: false, arrivedPickup: false, arrivedDelivery: false, hasPod: false, podBad: false, missing: [] as any[] };

describe('driver flow: one button walks the load (MD §5)', () => {
  test('without GPS taps: picked up → delivered → scan POD → done', () => {
    expect(nextAction({ ...base, status: 'booked' })).toMatchObject({ kind: 'picked_up' });
    expect(nextAction({ ...base, status: 'in_transit' })).toMatchObject({ kind: 'delivered', label: 'Delivered, scan the POD' });
    expect(nextAction({ ...base, status: 'delivered', missing: ['pod'] })).toMatchObject({ kind: 'scan', doc: 'pod' });
    expect(nextAction({ ...base, status: 'delivered', hasPod: true })).toEqual({ kind: 'done' });
  });
  test('with GPS taps: arrive at shipper first, then at receiver', () => {
    expect(nextAction({ ...base, recording: true, status: 'booked' })).toMatchObject({ kind: 'arrive', stopKey: 'pickup', label: "I'm at the shipper" });
    expect(nextAction({ ...base, recording: true, arrivedPickup: true, status: 'booked' })).toMatchObject({ kind: 'picked_up' });
    expect(nextAction({ ...base, recording: true, status: 'in_transit' })).toMatchObject({ kind: 'arrive', stopKey: 'delivery' });
    expect(nextAction({ ...base, recording: true, arrivedDelivery: true, status: 'in_transit' })).toMatchObject({ kind: 'delivered' });
  });
  test('bad POD asks for a rescan; after POD, the next missing paper', () => {
    expect(nextAction({ ...base, status: 'delivered', hasPod: true, podBad: true })).toMatchObject({ kind: 'scan', doc: 'pod', label: 'Rescan the POD' });
    expect(nextAction({ ...base, status: 'delivered', hasPod: true, missing: ['lumper'] })).toMatchObject({ kind: 'scan', doc: 'lumper', label: 'Scan the lumper receipt' });
  });
  test('header line and stop counter', () => {
    const fmt = (s: string) => `T${s.slice(11, 16)}`, city = (c: string) => c.split(',')[0];
    expect(nextAppointment({ status: 'booked', pickupAt: '2026-12-12T08:00:00Z', pickupCity: 'Dallas, TX' }, fmt, city)).toEqual({ verb: 'Pick up', when: 'T08:00', where: 'Dallas' });
    expect(nextAppointment({ status: 'in_transit', deliveryCity: 'Atlanta, GA' }, fmt, city)).toEqual({ verb: 'Deliver', when: null, where: 'Atlanta' });
    expect(nextAppointment({ status: 'delivered' }, fmt, city)).toBeNull();
    expect(stopCounter('booked', 1)).toEqual({ at: 1, of: 3 });
    expect(stopCounter('in_transit', 0)).toEqual({ at: 2, of: 2 });
  });
});

describe('paperwork checklist (MD §6)', () => {
  test('POD always; lumper and scale only when charged; BOL when required', () => {
    expect(requiredDocs([])).toEqual(['pod']);
    expect(requiredDocs(['lumper', 'detention'], { bolRequired: true })).toEqual(['pod', 'bol', 'lumper']);
    expect(missingDocs(['pod', 'lumper'], ['pod', 'rate_con'])).toEqual(['lumper']);
  });
});

describe('Billing headline (MD §2)', () => {
  test('ready, needs work, outstanding (net of partial payments) and overdue', () => {
    const now = new Date('2026-12-12T15:00:00');
    const h = billingHeadline([1000, 2500], [800], [
      { status: 'sent', total: 2000, dueAt: '2026-12-01T00:00:00' },
      { status: 'sent', total: 1500, amountPaid: 500, dueAt: '2026-12-30T00:00:00' },
      { status: 'paid', total: 900, dueAt: '2026-11-01T00:00:00' },
      { status: 'exported', total: 700 },
    ], now);
    expect(h).toEqual({ ready: 3500, needsWork: 800, outstanding: 3000, overdue: 2000, overdueCount: 1 });
  });
  test('due today is not overdue', () => {
    expect(billingHeadline([], [], [{ status: 'sent', total: 100, dueAt: '2026-12-12T00:00:00' }], new Date('2026-12-12T18:00:00')).overdue).toBe(0);
  });
});

describe('dispatch totals and legend (MD §1)', () => {
  const loads = [
    { id: 'a', startDay: '2026-12-14', miles: 500, driverId: 'd1' },
    { id: 'b', startDay: '2026-12-14', miles: 300, driverId: 'd2' },
    { id: 'c', startDay: '2026-12-15', miles: null, driverId: 'd1' },
  ];
  const rate = (id: string) => ({ a: 2000, b: 900, c: 600 } as Record<string, number>)[id];
  test('day header counts loads starting that day', () => {
    expect(boardDayTotals(loads, '2026-12-14', rate)).toEqual({ loads: 2, revenue: 2900, miles: 800 });
    expect(boardDayTotals(loads, '2026-12-16', rate)).toEqual({ loads: 0, revenue: 0, miles: 0 });
  });
  test('row totals with rate per mile', () => {
    expect(boardRowTotals(loads.filter((l) => l.driverId === 'd1'), rate)).toEqual({ loads: 2, revenue: 2600, miles: 500, rpm: 5.2 });
    expect(boardRowTotals([], rate).rpm).toBeNull();
  });
  test('status counts', () => {
    expect(countBy([{ s: 'on_load' }, { s: 'off' }, { s: 'on_load' }], (x) => x.s)).toEqual({ on_load: 2, off: 1 });
  });
});

describe('load stages (MD §8)', () => {
  test('delivered + invoiced: everything up to invoiced is done, dated where known', () => {
    const st = loadStages({ status: 'delivered', driverId: 'd1', pickedUpAt: '2026-12-10T08:00:00Z', deliveredAt: '2026-12-11T16:00:00Z' }, { paperworkAt: '2026-12-11T17:00:00Z', invoicedAt: '2026-12-12T09:00:00Z' });
    expect(st.map((s) => s.done)).toEqual([true, true, true, true, true, true, false]);
    expect(st.find((s) => s.stage === 'delivered')?.at).toBe('2026-12-11T16:00:00Z');
  });
  test('booked with no driver: only booked', () => {
    expect(loadStages({ status: 'booked' }, {}).filter((s) => s.done).map((s) => s.stage)).toEqual(['booked']);
  });
  test('a later stage implies the earlier ones (paid without a recorded pickup)', () => {
    expect(loadStages({ status: 'paid' }, { paidAt: '2026-12-20T00:00:00Z' }).every((s) => s.done)).toBe(true);
  });
});

describe('routes (MD §10)', () => {
  const stops = [
    { eta: '2026-12-12T09:00:00Z', departAt: '2026-12-12T09:20:00Z', windowEnd: '2026-12-12T10:00:00Z' },
    { eta: '2026-12-12T11:05:00Z', departAt: '2026-12-12T11:30:00Z', windowEnd: '2026-12-12T11:00:00Z' },
  ];
  test('leg drive minutes from the previous departure', () => {
    expect(legMinutes(stops, '2026-12-12T08:15:00Z')).toEqual([45, 105]);
    expect(fmtDrive(45)).toBe('45 min');
    expect(fmtDrive(105)).toBe('1 h 45 min');
    expect(fmtDrive(120)).toBe('2 h');
  });
  test('missed window minutes', () => {
    expect(windowMissMin(stops[0])).toBe(0);
    expect(windowMissMin(stops[1])).toBe(5);
    expect(windowMissMin({ eta: stops[1].eta, windowEnd: null })).toBe(0);
  });
  test('plan diff text', () => {
    expect(planDiff({ miles: 300, cost: 120, driveMin: 400 }, { miles: 266, cost: 99, driveMin: 380 })).toBe('−34 mi · −20 min · −$21 vs the previous plan');
    expect(planDiff({ miles: 1, cost: 1, driveMin: 1 }, { miles: 1, cost: 1, driveMin: 1 })).toBe('Same as the previous plan');
  });
  test('stop marks', () => {
    expect([0, 1, 25, 26, 27].map(stopMark)).toEqual(['A', 'B', 'Z', 'AA', 'AB']);
  });
});

describe('setup checklist (MD §7)', () => {
  test('tracking shows only trucks, drivers, location', () => {
    const c = setupChecklist({ trucks: 2, drivers: 0, locationSource: false, brokers: 0, factor: false, loads: 0 }, 'tracking');
    expect(c.items.map((i) => i.key)).toEqual(['trucks', 'drivers', 'location']);
    expect([c.done, c.total]).toEqual([1, 3]);
  });
  test('full; direct billing drops the factor step', () => {
    const c = setupChecklist({ trucks: 1, drivers: 1, locationSource: true, brokers: 3, factor: null, loads: 1 }, 'full');
    expect(c.items.some((i) => i.key === 'factor')).toBe(false);
    expect(c.done).toBe(c.total);
  });
});

describe('tracking page (MD §4)', () => {
  test('ETA window: rounded to 15 min, wider further out', () => {
    expect(etaWindow('2026-12-12T14:07:00Z', 30)).toEqual({ from: '2026-12-12T13:45:00.000Z', to: '2026-12-12T14:30:00.000Z' });
    const far = etaWindow('2026-12-12T20:00:00Z', 600);
    expect((Date.parse(far.to) - Date.parse(far.from)) / 60e3).toBe(120);
    const huge = etaWindow('2026-12-13T20:00:00Z', 3000);
    expect((Date.parse(huge.to) - Date.parse(huge.from)) / 60e3).toBe(240);
  });
  const view = (over: Partial<TrackView> = {}): TrackView => ({
    loadNumber: '4410', carrier: 'Acme Trucking', mc: 'MC 1', pickupCity: 'Nashville, TN', deliveryCity: 'Atlanta, GA', stopCities: [],
    status: 'on_the_way', statusText: 'Picked up · on the way', deliveredAt: null, tz: 'America/New_York',
    fix: { at: new Date(Date.now() - 3 * 60e3).toISOString(), lat: 35, lng: -86, stale: false },
    eta: { arriveAt: new Date(Date.now() + 90 * 60e3).toISOString(), minutes: 90, distanceM: 120 * 1609.344, source: 'route', place: 'delivery in Atlanta' },
    etaNote: null, destination: { lat: 33.7, lng: -84.4 }, route: null, ...over,
  } as TrackView);
  test('headline window, stepper, plain sentence and shareable link; no scripts', () => {
    const h = renderPage(view(), 'tok_abcdefghijklmnopqrstuvwxyz123456');
    expect(h).toMatch(/<div class=hero>Arriving .+ – .+<\/div>/);
    expect(h).toContain('<span class=on>On the way</span>');
    expect(h).toContain('Truck is 120 mi from Atlanta.');
    expect(h).toContain('/t/tok_abcdefghijklmnopqrstuvwxyz123456"');
    expect(h).toContain('ETA to delivery in Atlanta');
    expect(h).not.toMatch(/<script|onfocus=|onclick=/i);
  });
  test('delivered: no window, no share box; stale fix: no distance sentence', () => {
    const d = renderPage(view({ status: 'delivered', eta: null, fix: null, statusText: 'Delivered at 3:00 PM' }), 'tok_abcdefghijklmnopqrstuvwxyz123456');
    expect(d).toContain('<div class=hero>Delivered</div>');
    expect(d).not.toContain('class=link');
    const s = renderPage(view({ fix: { at: new Date(Date.now() - 3 * 3600e3).toISOString(), lat: 35, lng: -86, stale: true } }), 'tok_abcdefghijklmnopqrstuvwxyz123456');
    expect(s).not.toContain('Truck is');
  });
});

describe('round 2: driver day strip (MD §5)', () => {
  test('7 days from today with load counts, multi-day loads on each day they touch', () => {
    const today = new Date(2026, 11, 12, 9, 0);
    const loads = [
      { id: 'a', pickupAt: new Date(2026, 11, 12, 14).toISOString(), deliveryAt: new Date(2026, 11, 13, 10).toISOString(), rate: 1 },
      { id: 'b', pickupAt: new Date(2026, 11, 15, 6).toISOString(), deliveryAt: new Date(2026, 11, 15, 18).toISOString(), rate: 1 },
      { id: 'c', pickupAt: new Date(2026, 11, 30, 6).toISOString(), deliveryAt: null, rate: 1 },
    ];
    const s = dayStrip(loads, today);
    expect(s).toHaveLength(7);
    expect(s[0]).toMatchObject({ key: '2026-12-12', today: true, count: 1, date: 12 });
    expect(s.map((d) => d.count)).toEqual([1, 1, 0, 1, 0, 0, 0]);
    expect(s[1].dow).toBe('Sun');
    expect(dayStrip(loads, today, 7, 'es-US')[1].dow.toLowerCase()).toContain('dom');
  });
});

describe('round 2: packet side panel (MD §2)', () => {
  const docs: any[] = [
    { id: 'p', loadId: 'L', type: 'pod', pages: [{ uri: 'a' }, { uri: 'b' }], check: { legible: true, signed: true } },
    { id: 'r', loadId: 'L', type: 'rate_con', pages: [{ uri: 'c' }] },
    { id: 'x', loadId: 'OTHER', type: 'bol', pages: [{ uri: 'd' }] },
  ];
  test('pages in packet order (rate con first), numbered when a document has several', () => {
    expect(packetPages('L', docs).map((p: any) => p.label)).toEqual(['Rate confirmation', 'Proof of delivery 1', 'Proof of delivery 2']);
  });
  test('checks', () => {
    const c = packetChecks({ id: 'L', pickupNumber: '' } as any, docs, 1);
    expect(c.filter((x: any) => !x.ok).map((x: any) => x.label)).toEqual(['Pickup number on file', 'Extra charges reviewed']);
    expect(packetChecks({ id: 'L', pickupNumber: 'PU1' } as any, docs.filter((d) => d.type !== 'pod'), 0).find((x: any) => x.label === 'POD is readable')).toMatchObject({ ok: false, pending: false });
  });
});

describe('round 2: first-visit tour (MD §7)', () => {
  test('four short steps for each office kind, each with an icon and body under 200 characters', () => {
    for (const t of [OFFICE_TOUR, TRACK_TOUR]) {
      expect(t).toHaveLength(4);
      for (const s of t) { expect(s.title.length).toBeLessThan(45); expect(s.body.length).toBeLessThan(200); expect(s.icon).toBeTruthy(); }
    }
    expect(TRACK_TOUR.some((s) => s.href === '/billing')).toBe(false);
  });
});

describe('offline demo map fleet', () => {
  test('four trucks, one of each state, positions where the sample loads put them', async () => {
    const { demoMapData, demoTruckCard } = await import('../../app/src/lib/demoFleet');
    const d = demoMapData([{ id: 'd1', name: 'Marcus Reed' }, { id: 'd2', name: 'Luis Ortega' }, { id: 'd3', name: 'Dana Whitfield' }], new Date('2026-12-12T15:00:00Z'));
    expect(d.trucks.map((t) => t.unit)).toEqual(['Truck 12', 'Truck 7', 'Truck 3', 'Truck 21']);
    expect(d.counts).toEqual({ moving: 1, stopped: 1, stale: 1, offline: 1 });
    expect(d.trucks[0].drivers[0].name).toBe('Marcus Reed');
    expect(d.trucks[1].position?.near?.name).toBe('St. Louis, MO');
    expect(d.trucks[3].position).toBeNull();
    const c = demoTruckCard(d.trucks[0], new Date('2026-12-12T15:00:00Z'));
    expect(c.trail.points[0]).toMatchObject({ lat: 29.76, lng: -95.37 }); // starts in Houston, where SF-48377 picked up
    expect(c.trail.miles).toBeGreaterThan(250);
    expect(c.trail.miles).toBeLessThan(330);
    expect(Date.parse(c.trail.points[0].at)).toBeLessThan(Date.parse(c.trail.points.at(-1)!.at));
  });
});
