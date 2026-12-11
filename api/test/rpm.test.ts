// Rate per mile: the money edge cases (pure function, no server needed).
import { describe, expect, test } from 'bun:test';
import { milesMismatch, rpm } from '../src/rpm';

const extra = (type: string, amount: number, status = 'approved', billCustomer = true) => ({ type, status, billCustomer, quantity: 1, customerRate: amount });

describe('rpm', () => {
  test('loaded and all-in', () => {
    expect(rpm({ rate: 3500, miles: 1000, deadheadMiles: 250 })).toEqual({ loaded: 3.5, allIn: 2.8, billableExtras: 0, tonu: false });
  });

  test('zero, blank or negative miles give no RPM instead of infinity', () => {
    expect(rpm({ rate: 3500, miles: 0 }).loaded).toBeNull();
    expect(rpm({ rate: 3500, miles: null }).allIn).toBeNull();
    expect(rpm({ rate: 3500 }).loaded).toBeNull();
    expect(rpm({ rate: 3500, miles: -5 }).loaded).toBeNull();
  });

  test('blank empty miles count as zero in all-in', () => {
    expect(rpm({ rate: 1000, miles: 400, deadheadMiles: null }).allIn).toBe(2.5);
  });

  test('all-in counts approved billable extras, not at-cost fuel or lumper, not pending, rejected or unbilled ones', () => {
    const r = rpm({ rate: 2000, miles: 392, deadheadMiles: 452 }, [
      extra('detention', 100),
      extra('layover', 250, 'pending'),
      extra('extra_stop', 75, 'rejected'),
      extra('early_late', 100, 'approved', false),
      extra('fuel', 184.6),
      extra('lumper', 185),
    ]);
    expect(r.billableExtras).toBe(100);
    expect(r.loaded).toBe(5.1);
    expect(r.allIn).toBe(2.49); // 2100 / 844
  });

  test('a TONU load has no RPM', () => {
    const r = rpm({ rate: 2000, miles: 500 }, [extra('tonu', 250)]);
    expect(r).toMatchObject({ loaded: null, allIn: null, tonu: true });
    // A rejected TONU doesn't cancel the load.
    expect(rpm({ rate: 2000, miles: 500 }, [extra('tonu', 250, 'rejected')]).loaded).toBe(4);
  });

  test('cents round half up', () => {
    expect(rpm({ rate: 1000, miles: 3 }).loaded).toBe(333.33);
    expect(rpm({ rate: 2, miles: 3 }).loaded).toBe(0.67);
  });
});

describe('miles mismatch', () => {
  test('warns only past 5%', () => {
    expect(milesMismatch(500, 525)).toBeNull();
    expect(milesMismatch(500, 475)).toBeNull();
    expect(milesMismatch(700, 781)).toBe('Rate con: 700 mi. Truck route: 781 mi (12% more).');
    expect(milesMismatch(900, 781, 'Typed miles')).toBe('Typed miles: 900 mi. Truck route: 781 mi (13% less).');
    expect(milesMismatch(null, 781)).toBeNull();
  });
});
