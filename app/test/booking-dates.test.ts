// Book a load: "Same day" and the other delivery-day choices.
import { describe, expect, test } from 'bun:test';
import { daysAfterPickup, deliveryOnDay } from '../src/lib/bookingDates';

/** A local date and time as ISO, the way the form holds it. */
const at = (y: number, m: number, d: number, h: number, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).toISOString();
const parts = (iso: string) => { const d = new Date(iso); return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()]; };

describe('delivery day', () => {
  test('counts calendar days, not 24-hour blocks', () => {
    expect(daysAfterPickup(at(2026, 12, 24, 8), at(2026, 12, 24, 17))).toBe(0);
    expect(daysAfterPickup(at(2026, 12, 24, 23), at(2026, 12, 25, 1))).toBe(1);
    expect(daysAfterPickup(at(2026, 12, 24, 8), at(2026, 12, 26, 6))).toBe(2);
    // Across the end of a month and of a year.
    expect(daysAfterPickup(at(2026, 12, 31, 8), at(2027, 1, 1, 8))).toBe(1);
  });

  test('same day keeps the delivery time when it is after the pickup', () => {
    const out = deliveryOnDay(at(2026, 12, 24, 8), at(2026, 12, 25, 15, 30), 0);
    expect(parts(out)).toEqual([2026, 12, 24, 15, 30]);
    expect(daysAfterPickup(at(2026, 12, 24, 8), out)).toBe(0);
  });

  test('same day with a delivery time before the pickup becomes four hours after pickup', () => {
    // Default form: pickup 8:00 AM tomorrow, delivery 10:00 AM the day after. Pickup moved to 2 PM.
    expect(parts(deliveryOnDay(at(2026, 12, 24, 14), at(2026, 12, 25, 10), 0))).toEqual([2026, 12, 24, 18, 0]);
    // The same clock time as the pickup is not a delivery either.
    expect(parts(deliveryOnDay(at(2026, 12, 24, 10), at(2026, 12, 25, 10), 0))).toEqual([2026, 12, 24, 14, 0]);
  });

  test('a late pickup stays on the same day', () => {
    expect(parts(deliveryOnDay(at(2026, 12, 24, 21), at(2026, 12, 25, 6), 0))).toEqual([2026, 12, 24, 23, 30]);
    // After 11:30 PM there is nothing later that day: delivery equals pickup, never before it.
    const p = at(2026, 12, 24, 23, 45);
    const out = deliveryOnDay(p, at(2026, 12, 25, 6), 0);
    expect(out).toBe(p);
    expect(daysAfterPickup(p, out)).toBe(0);
  });

  test('next day and two days later keep the time of day', () => {
    expect(parts(deliveryOnDay(at(2026, 12, 31, 8), at(2026, 12, 31, 16), 1))).toEqual([2027, 1, 1, 16, 0]);
    expect(parts(deliveryOnDay(at(2026, 2, 27, 8), at(2026, 2, 27, 9, 30), 2))).toEqual([2026, 3, 1, 9, 30]);
  });

  test('the result is never before the pickup', () => {
    for (const ph of [0, 6, 12, 18, 23]) for (const dh of [0, 6, 12, 18, 23]) for (const days of [0, 1, 2]) {
      const p = at(2026, 6, 10, ph, 30);
      const out = deliveryOnDay(p, at(2026, 6, 12, dh), days);
      expect(Date.parse(out)).toBeGreaterThanOrEqual(Date.parse(p));
      expect(daysAfterPickup(p, out)).toBe(days);
    }
  });
});
