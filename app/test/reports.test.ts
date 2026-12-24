// Reports and search without the server (offline demo): the same answers the API gives, and the labels on screen.
import { describe, expect, test } from 'bun:test';
import { cleanQuery, finishedGroupsLocal, finishedRowsLocal, groupLabel, loadFileLocal, monthKey, numberKey, opensOnLoadPage, otherPapers, rowAmount, searchLocal, weekKey, type WorkData } from '../src/lib/reports';
import type { Broker, Driver, Invoice, Load, LoadDocument } from '../src/types';

/** A local date and time as ISO. */
const at = (y: number, m: number, d: number, h = 9) => new Date(y, m - 1, d, h, 0, 0, 0).toISOString();
const load = (id: string, o: Partial<Load>): Load => ({ id, loadNumber: `BW-${id}`, pickupNumber: `PU ${id}`, brokerId: 'b1', pickupCity: 'Dallas, TX', pickupAt: at(2026, 11, 3), deliveryCity: 'Memphis, TN', deliveryAt: at(2026, 11, 4), rate: 1000, status: 'delivered', ...o });
const drivers = [{ id: 'd1', name: 'Ana Reyes', phone: '1', truck: 'T1' }, { id: 'd2', name: 'Bo Tran', phone: '2', truck: 'T2' }, { id: 'd3', name: 'Cy Idle', phone: '3', truck: 'T3' }, { id: 'd4', name: 'Di Gone', phone: '4', truck: 'T4', active: false }] as Driver[];
const brokers = [{ id: 'b1', name: 'Bluewater Logistics', email: 'ap@bw.example', mc: '1' }, { id: 'b2', name: 'Prairie Lane', email: 'ap@pl.example', mc: '2' }] as Broker[];
const data: WorkData = {
  drivers, brokers,
  loads: [
    load('100', { driverId: 'd1', pickupAt: at(2026, 10, 15), rate: 1100, deliveryNumber: 'DL 7781' }),
    load('200', { driverId: 'd1', coDriverId: 'd2', brokerId: 'b2', pickupAt: at(2026, 11, 3), rate: 2200, pickupCity: 'Laredo, TX', deliveryCity: 'Columbus, OH', invoiceId: 'i2' }),
    load('300', { driverId: 'd2', pickupAt: at(2026, 11, 20), rate: 3300, status: 'paid' }),
    load('400', { driverId: undefined, pickupAt: at(2026, 12, 1), rate: 4400, status: 'invoiced' }),
    load('500', { driverId: 'd1', pickupAt: at(2026, 12, 20), rate: 5500, status: 'booked' }),
    load('5', { driverId: 'd1', pickupAt: at(2026, 1, 5), rate: 500, status: 'booked' }),
  ],
  invoices: [
    { id: 'i1', number: 'INV-1001', loadId: '200', lines: [], total: 9, status: 'void', quickbooks: 'not_connected' },
    { id: 'i2', number: 'INV-1042', loadId: '200', lines: [], total: 2350, status: 'sent', quickbooks: 'not_connected', sentAt: at(2026, 11, 5) },
  ] as Invoice[],
  documents: [
    { id: 'x1', loadId: '200', type: 'rate_con', pages: [{ uri: 'sample:ratecon' }], uploadedBy: 'office', uploadedAt: at(2026, 11, 2) },
    { id: 'x2', loadId: '200', type: 'pod', pages: [{ uri: 'sample:pod' }, { uri: 'sample:pod' }], uploadedBy: 'driver', uploadedAt: at(2026, 11, 4) },
    { id: 'x3', loadId: '200', type: 'lumper', pages: [{ uri: 'sample:receipt' }], uploadedBy: 'driver', uploadedAt: at(2026, 11, 4) },
    { id: 'x4', type: 'pod', pages: [{ uri: 'sample:pod' }], uploadedBy: 'driver', uploadedAt: at(2026, 11, 4) },
  ] as LoadDocument[],
};
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe('finished loads in folders (offline)', () => {
  test('a folder per driver: team loads in both, every active driver shown, nobody-on-it last', () => {
    const g = finishedGroupsLocal(data, 'driver');
    expect(g.total).toBe(4);
    expect(g.amount).toBe(1100 + 2350 + 3300 + 4400);
    expect(g.groups.map((x) => [x.label ?? '', x.loads, x.amount])).toEqual([['Ana Reyes', 2, 3450], ['Bo Tran', 2, 5650], ['Cy Idle', 0, 0], ['', 1, 4400]]);
    // A driver who left and has no finished load gets no folder.
    expect(g.groups.some((x) => x.key === 'd4')).toBe(false);
    expect(finishedGroupsLocal(data, 'driver', { q: 'columbus' }).groups.map((x) => x.label)).toEqual(['Ana Reyes', 'Bo Tran']);
  });

  test("a driver's loads, newest first, with broker, invoice and paperwork", () => {
    const r = finishedRowsLocal(data, { driverId: 'd1' });
    expect(ids(r.rows)).toEqual(['200', '100']);
    expect(r.rows[0]).toMatchObject({ brokerName: 'Prairie Lane', driverName: 'Ana Reyes', coDriverName: 'Bo Tran', docs: { rate_con: 1, pod: 1, lumper: 1 } });
    // The voided invoice is not the load's invoice.
    expect(r.rows[0].invoice).toMatchObject({ number: 'INV-1042', status: 'sent', total: 2350 });
    expect(rowAmount(r.rows[0])).toBe(2350);
    expect(rowAmount(r.rows[1])).toBe(1100);
    expect(otherPapers(r.rows[0].docs)).toBe(1);
    expect(ids(finishedRowsLocal(data, { driverId: 'none' }).rows)).toEqual(['400']);
    expect(ids(finishedRowsLocal(data, {}).rows)).toEqual(['400', '300', '200', '100']);
    expect(ids(finishedRowsLocal(data, {}, 1, 2).rows)).toEqual(['300', '200']);
    expect(finishedRowsLocal(data, {}, 1, 2).total).toBe(4);
  });

  test('by month, by week and by broker', () => {
    expect(finishedGroupsLocal(data, 'month').groups.map((x) => [x.key, x.loads])).toEqual([['2026-12', 1], ['2026-11', 2], ['2026-10', 1]]);
    expect(finishedGroupsLocal(data, 'month', { driverId: 'd1' }).groups.map((x) => x.key)).toEqual(['2026-11', '2026-10']);
    expect(ids(finishedRowsLocal(data, { month: '2026-11' }).rows)).toEqual(['300', '200']);
    // November 3, 2026 is a Tuesday: its week starts Monday November 2.
    expect(finishedGroupsLocal(data, 'week', { driverId: 'd1' }).groups.map((x) => x.key)).toEqual(['2026-11-02', '2026-10-12']);
    expect(ids(finishedRowsLocal(data, { week: '2026-11-02' }).rows)).toEqual(['200']);
    expect(finishedGroupsLocal(data, 'broker').groups.map((x) => [x.label, x.loads])).toEqual([['Bluewater Logistics', 3], ['Prairie Lane', 1]]);
    expect(ids(finishedRowsLocal(data, { brokerId: 'b2', driverId: 'd2' }).rows)).toEqual(['200']);
  });
});

describe('search (offline)', () => {
  test('load number however it is typed, every status, exact match first', () => {
    for (const q of ['BW-500', '#bw-500', 'bw 500', 'BW500']) expect(ids(searchLocal(data, q).loads)).toEqual(['500']);
    // "BW-5" is the start of "BW-500" too, and that one is newer: the exact number still leads.
    expect(ids(searchLocal(data, 'BW-5').loads)).toEqual(['5', '500']);
    const all = searchLocal(data, 'bw', 2);
    expect(all.total).toBe(6);
    expect(ids(all.loads)).toEqual(['500', '400']);
  });

  test('invoice number (voided ones too), other numbers, broker and city', () => {
    expect(ids(searchLocal(data, 'INV-1042').loads)).toEqual(['200']);
    expect(ids(searchLocal(data, 'inv 1001').loads)).toEqual(['200']);
    expect(ids(searchLocal(data, '1042').loads)).toEqual(['200']);
    expect(ids(searchLocal(data, 'dl7781').loads)).toEqual(['100']);
    expect(ids(searchLocal(data, 'prairie').loads)).toEqual(['200']);
    expect(ids(searchLocal(data, 'Columbus').loads)).toEqual(['200']);
  });

  test('too little to search, and nothing found', () => {
    for (const q of ['', ' ', 'a', '#', '# 7']) expect(searchLocal(data, q)).toEqual({ q: '', total: 0, loads: [] });
    expect(searchLocal(data, 'zzzz').total).toBe(0);
    expect(cleanQuery('  #BW-10984 ')).toBe('BW-10984');
    expect(cleanQuery('x'.repeat(100))).toHaveLength(60);
    expect(numberKey('BW-10 984')).toBe('bw10984');
  });
});

describe('a load file, labels and where a load opens', () => {
  test('everything filed on the load', () => {
    const f = loadFileLocal(data, '200')!;
    expect(f.load.loadNumber).toBe('BW-200');
    expect(f.broker?.name).toBe('Prairie Lane');
    expect(f.driver?.name).toBe('Ana Reyes');
    expect(f.coDriver?.name).toBe('Bo Tran');
    // Newest invoice first, the voided one after it.
    expect(f.invoices.map((i) => i.number)).toEqual(['INV-1042', 'INV-1001']);
    expect(f.documents.map((x) => x.type)).toEqual(['rate_con', 'pod', 'lumper']);
    expect(loadFileLocal(data, 'nope')).toBeNull();
    expect(loadFileLocal(data, '400')!.driver).toBeUndefined();
  });

  test('folder names', () => {
    expect(groupLabel('month', { key: '2026-12' })).toBe('December 2026');
    expect(groupLabel('week', { key: '2026-12-21' })).toBe('Dec 21 – Dec 27, 2026');
    expect(groupLabel('week', { key: '2026-12-28' })).toBe('Dec 28 – Jan 3, 2027');
    expect(groupLabel('driver', { key: 'd1', label: 'Ana Reyes' })).toBe('Ana Reyes');
    expect(groupLabel('driver', { key: '' })).toBe('No driver');
    expect(groupLabel('broker', { key: '' })).toBe('No broker');
    expect(monthKey(at(2026, 12, 31, 23))).toBe('2026-12');
    expect(weekKey(at(2026, 12, 27, 23))).toBe('2026-12-21');
    expect(weekKey(at(2026, 12, 28, 0))).toBe('2026-12-28');
  });

  test('recent loads open on their page; old ones and ones the app does not hold open as a file', () => {
    const now = Date.parse(at(2026, 12, 24));
    const held = [{ id: 'new', pickupAt: at(2026, 12, 1) }, { id: 'old', pickupAt: at(2026, 6, 1) }];
    expect(opensOnLoadPage(held, 'new', now)).toBe(true);
    expect(opensOnLoadPage(held, 'old', now)).toBe(false);
    expect(opensOnLoadPage(held, 'missing', now)).toBe(false);
  });
});
