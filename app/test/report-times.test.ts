// The detention report a driver types by hand opens with usable times (audit W5): checked in at the appointment for
// the stop the driver is at, left now, never the same moment and never in the future.
// No server needed: `bun test test/report-times.test.ts`.
import { describe, expect, test } from 'bun:test';
import { startingTimes, stopAppointment } from '../src/lib/reportTimes';

const NOW = Date.parse('2026-12-22T18:00:00Z');
const at = (h: number) => new Date(NOW + h * 36e5).toISOString();

describe('detention report starting times', () => {
  test('at the pickup, with the delivery still ahead: checked in at the pickup appointment', () => {
    const load = { status: 'booked', pickupAt: at(-3), deliveryAt: at(20) };
    expect(stopAppointment(load)).toBe(at(-3));
    expect(startingTimes(load, NOW)).toEqual({ arrivedAt: at(-3), departedAt: at(0) });
  });
  test('rolling or delivered: checked in at the delivery appointment', () => {
    for (const status of ['in_transit', 'delivered', 'invoiced', 'paid']) {
      const load = { status, pickupAt: at(-30), deliveryAt: at(-4) };
      expect(startingTimes(load, NOW)).toEqual({ arrivedAt: at(-4), departedAt: at(0) });
    }
  });
  test('an appointment that has not come yet, or none at all: an hour ago, so the form still opens valid', () => {
    for (const load of [{ status: 'booked', pickupAt: at(2), deliveryAt: at(20) }, { status: 'in_transit', pickupAt: at(-9), deliveryAt: at(5) }, { status: 'booked' }, { status: 'booked', pickupAt: 'not a date' }, undefined]) {
      const t = startingTimes(load, NOW);
      expect(t).toEqual({ arrivedAt: at(-1), departedAt: at(0) });
    }
  });
  test('the pair is always in order and never in the future', () => {
    for (const h of [-100, -3, -0.01, 0, 0.5, 40]) {
      const t = startingTimes({ status: 'booked', pickupAt: at(h) }, NOW);
      expect(Date.parse(t.departedAt)).toBeGreaterThan(Date.parse(t.arrivedAt));
      expect(Date.parse(t.departedAt)).toBeLessThanOrEqual(NOW);
    }
  });
});
