// Ticket and receipt reading, the rules half (tickets.ts): realistic receipt texts in test/fixtures/tickets.
// No server, no AI: `bun test test/tickets.test.ts`.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { detectKind, fillFuel, lowFields, parseTicket, readTicket, readingOut, type TicketReading } from '../src/tickets';

const fx = (name: string) => readFileSync(`${import.meta.dir}/fixtures/tickets/${name}.txt`, 'utf8');

describe('rules parser', () => {
  test('lumper receipt: total charges, not the unload fee line', () => {
    const r = parseTicket(fx('lumper-capstone'));
    expect(r.kind).toBe('lumper');
    expect(r.fields).toMatchObject({ amount: 185, date: '2026-12-09', time: '06:42', ticketNumber: 'CL-2291847', vendor: 'CAPSTONE LOGISTICS' });
    expect(r.confidence.amount).toBeGreaterThanOrEqual(0.9);
    expect(lowFields(r.kind, r.fields, r.confidence)).not.toContain('amount');
  });

  test('CAT scale ticket: axles add up to the gross, under 80,000', () => {
    const r = parseTicket(fx('cat-scale'));
    expect(r.kind).toBe('scale');
    expect(r.fields).toMatchObject({ grossLbs: 79880, axleLbs: [11820, 33960, 34100], amount: 14.5, ticketNumber: '0458821', date: '2026-12-08', time: '14:17' });
    expect(r.confidence.grossLbs).toBeGreaterThanOrEqual(0.95);
  });

  test('scale ticket with gross, tare and net: over 80,000 is flagged', async () => {
    const r = parseTicket(fx('scale-overweight'));
    expect(r.fields).toMatchObject({ grossLbs: 81240, tareLbs: 33100, netLbs: 48140, axleLbs: [12040, 34420, 34780], amount: 15, date: '2026-12-10', ticketNumber: '77120' });
    expect(r.confidence.netLbs).toBeGreaterThanOrEqual(0.95);
  });

  test('fuel receipt: diesel and DEF kept apart, the math checks out', () => {
    const r = parseTicket(fx('fuel-pilot-def'));
    expect(r.kind).toBe('fuel');
    expect(r.fields).toMatchObject({ gallons: 120.456, pricePerGallon: 3.899, fuelTotal: 469.66, amount: 502.65, defGallons: 10, defAmount: 32.99, state: 'OK', date: '2026-12-09', time: '21:14', ticketNumber: '884120' });
    for (const k of ['gallons', 'fuelTotal', 'amount'] as const) expect(r.confidence[k]).toBeGreaterThanOrEqual(0.95);
  });

  test('toll receipt: written-out date, PM time, amount paid', () => {
    const r = parseTicket(fx('toll-receipt'));
    expect(r.kind).toBe('receipt');
    expect(r.fields).toMatchObject({ amount: 28.4, date: '2026-12-07', time: '15:12', ticketNumber: '99012334', vendor: 'ILLINOIS TOLLWAY' });
  });

  test('repair invoice: total due, not the subtotal or tax', () => {
    const r = parseTicket(fx('repair-invoice'));
    expect(r.fields).toMatchObject({ amount: 576.73, ticketNumber: 'R-55102', date: '2026-12-06' });
  });

  test('a noisy scan with no labelled total is a low-confidence guess', () => {
    const r = parseTicket(fx('lumper-noisy'));
    expect(r.kind).toBe('lumper');
    expect(r.fields.amount).toBe(210);
    expect(r.confidence.amount!).toBeLessThan(0.7);
    expect(lowFields(r.kind, r.fields, r.confidence)).toContain('amount');
  });

  test('scale numbers that do not add up lose confidence', () => {
    const r = parseTicket('CAT SCALE\nSTEER 12,000\nDRIVE 34,000\nTRAILER 34,000\nGROSS 88,000 LB');
    expect(r.confidence.grossLbs).toBeLessThan(0.7);
  });

  test('kind from text', () => {
    expect(detectKind('LUMPER SERVICES INC unloading')).toBe('lumper');
    expect(detectKind('DIESEL GALLONS 50.000')).toBe('fuel');
    expect(detectKind('PARKING GARAGE AMOUNT $20.00')).toBe('receipt');
  });
});

describe('off and helpers', () => {
  test('without an AI key the reader returns not_read, even with good text', async () => {
    const r = await readTicket([], { kind: 'lumper', ocrText: fx('lumper-capstone') });
    expect(r.status).toBe('not_read');
    expect(r.fields).toEqual({});
  });

  const reading = (amount: number): TicketReading => ({ status: 'read', kind: 'lumper', fields: { amount }, confidence: { amount: 0.95 }, lowConfidence: [], source: 'rules', cost: 0, readAt: '' });
  test('mismatch: $1 or more between the driver and the receipt', () => {
    expect(readingOut(reading(185), 150)?.mismatch).toBe(true);
    expect(readingOut(reading(185), '185.00')?.mismatch).toBe(false);
    expect(readingOut(reading(185), 184.5)?.mismatch).toBe(false);
    expect(readingOut(JSON.stringify(reading(185)))?.mismatch).toBeUndefined();
    expect(readingOut(null)).toBeUndefined();
  });

  test('fuel: the AI fills only what the phone missed', () => {
    const r: TicketReading = { status: 'read', kind: 'fuel', fields: { gallons: 120.456, state: 'OK', fuelTotal: 469.66, amount: 502.65, defGallons: 10, defAmount: 32.99 }, confidence: { gallons: 0.95, state: 0.5 }, lowConfidence: ['state'], source: 'x', cost: 0, readAt: '' };
    const m = fillFuel({ totalAmount: 470 }, r);
    expect(m.fields).toMatchObject({ gallons: 120.456, jurisdiction: 'OK', totalAmount: 470, defGallons: 10, defAmount: 32.99 });
    expect(m.filled).toEqual(['gallons', 'jurisdiction']);
    expect(m.lowConfidence).toEqual(['jurisdiction']);
  });
});
