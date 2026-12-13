// Rate con appointment times are the stop's local time. stop-zone.ts finds each stop's zone from its state
// (with the cities in split states), and turns the local time into the right instant, daylight saving included.
import { describe, expect, test } from 'bun:test';
import { localToIso } from '../src/ai';
import { rateConForm } from '../src/brokers';
import { placeOf, stopZone, wallTimeToIso } from '../src/stop-zone';

describe('placeOf: state and city from a city or address line', () => {
  test('city, state', () => {
    expect(placeOf('Dallas, TX')).toEqual({ state: 'TX', city: 'DALLAS' });
    expect(placeOf('Columbus OH')).toEqual({ state: 'OH', city: 'COLUMBUS' });
    expect(placeOf('Atlanta, GA, USA')).toEqual({ state: 'GA', city: 'ATLANTA' });
  });
  test('street addresses with ZIP or Canadian postal codes', () => {
    expect(placeOf('123 Main St, El Paso, TX 79901')).toEqual({ state: 'TX', city: 'EL PASO' });
    expect(placeOf('500 Dock Rd, Gary, IN 46402-1234')).toEqual({ state: 'IN', city: 'GARY' });
    expect(placeOf('Kenora ON P9N 1A1')).toEqual({ state: 'ON', city: 'KENORA' });
  });
  test('state names spelled out, longest name first', () => {
    expect(placeOf('Houston, Texas 77001')).toEqual({ state: 'TX', city: 'HOUSTON' });
    expect(placeOf('Charleston, West Virginia')).toEqual({ state: 'WV', city: 'CHARLESTON' });
    expect(placeOf('Little Rock, Arkansas')).toEqual({ state: 'AR', city: 'LITTLE ROCK' });
  });
  test('periods and apostrophes are dropped from city names', () => {
    expect(placeOf("Coeur d'Alene, ID")).toEqual({ state: 'ID', city: 'COEUR DALENE' });
    expect(placeOf('St. John, IN')).toEqual({ state: 'IN', city: 'ST JOHN' });
  });
  test('no state: null', () => {
    expect(placeOf('123 Main St')).toBeNull();
    expect(placeOf('')).toBeNull();
    expect(placeOf(undefined)).toBeNull();
  });
});

describe('stopZone', () => {
  test('by state', () => {
    expect(stopZone('Atlanta, GA')).toBe('America/New_York');
    expect(stopZone('Dallas, TX')).toBe('America/Chicago');
    expect(stopZone('Denver, CO')).toBe('America/Denver');
    expect(stopZone('Phoenix, AZ')).toBe('America/Phoenix');
    expect(stopZone('Los Angeles, CA')).toBe('America/Los_Angeles');
    expect(stopZone('Toronto, ON')).toBe('America/Toronto');
  });
  test('cities on the other side of a zone line in split states', () => {
    expect(stopZone('El Paso, TX')).toBe('America/Denver');
    expect(stopZone('Pensacola, FL')).toBe('America/Chicago');
    expect(stopZone('Knoxville, TN')).toBe('America/New_York');
    expect(stopZone('Nashville, TN')).toBe('America/Chicago');
    expect(stopZone('Bowling Green, KY')).toBe('America/Chicago');
    expect(stopZone('Louisville, KY')).toBe('America/New_York');
    expect(stopZone('Rapid City, SD')).toBe('America/Denver');
    expect(stopZone("Coeur d'Alene, ID")).toBe('America/Los_Angeles');
    expect(stopZone('Boise, ID')).toBe('America/Boise');
  });
  test('the address is used when the city field has no state', () => {
    expect(stopZone('Gary', '500 Dock Rd, Gary, IN 46402')).toBe('America/Chicago');
    expect(stopZone('', '1 Port Way, Savannah, GA 31401')).toBe('America/New_York');
  });
  test("unknown place: the company's zone; a bad company zone: Central", () => {
    expect(stopZone('Springfield', '', 'America/New_York')).toBe('America/New_York');
    expect(stopZone('', '', 'America/Los_Angeles')).toBe('America/Los_Angeles');
    expect(stopZone('Springfield', '', 'Mars/Base')).toBe('America/Chicago');
  });
});

describe('wallTimeToIso', () => {
  test("the stop's local clock time, standard time", () => {
    expect(wallTimeToIso('2026-12-09T14:00', 'America/New_York')).toBe('2026-12-09T19:00:00.000Z');
    expect(wallTimeToIso('2026-12-08T08:00', 'America/Chicago')).toBe('2026-12-08T14:00:00.000Z');
    expect(wallTimeToIso('2026-12-08T08:00', 'America/Los_Angeles')).toBe('2026-12-08T16:00:00.000Z');
  });
  test('daylight saving time in summer; Arizona has none', () => {
    expect(wallTimeToIso('2026-07-15T08:00', 'America/Chicago')).toBe('2026-07-15T13:00:00.000Z');
    expect(wallTimeToIso('2026-07-15T08:00', 'America/Phoenix')).toBe('2026-07-15T15:00:00.000Z');
  });
  test('either side of the changes (March 8 and November 1, 2026)', () => {
    expect(wallTimeToIso('2026-03-08T01:30', 'America/Chicago')).toBe('2026-03-08T07:30:00.000Z');
    expect(wallTimeToIso('2026-03-08T03:30', 'America/Chicago')).toBe('2026-03-08T08:30:00.000Z');
    expect(wallTimeToIso('2026-10-31T12:00', 'America/New_York')).toBe('2026-10-31T16:00:00.000Z');
    expect(wallTimeToIso('2026-11-01T12:00', 'America/New_York')).toBe('2026-11-01T17:00:00.000Z');
  });
  test('a date alone means 08:00 local; seconds are allowed', () => {
    expect(wallTimeToIso('2026-12-09', 'America/New_York')).toBe('2026-12-09T13:00:00.000Z');
    expect(wallTimeToIso('2026-12-09T14:00:30', 'America/New_York')).toBe('2026-12-09T19:00:30.000Z');
  });
  test('times that already carry a zone are kept', () => {
    expect(wallTimeToIso('2026-12-09T14:00:00Z', 'America/New_York')).toBe('2026-12-09T14:00:00.000Z');
    expect(wallTimeToIso('2026-12-09T14:00-05:00', 'America/Chicago')).toBe('2026-12-09T19:00:00.000Z');
  });
  test('bad input: empty string', () => {
    for (const s of ['', 'tomorrow', '2026-13-01T08:00', '2026-02-30T08:00', '2026-12-09T25:00', '12/09/2026']) expect(wallTimeToIso(s, 'America/Chicago')).toBe('');
  });
  test('localToIso defaults to Central', () => {
    expect(localToIso('2026-12-08T08:00')).toBe('2026-12-08T14:00:00.000Z');
  });
});

describe('rateConForm reads each stop in its own zone', () => {
  const reading = {
    loadNumber: 'SF-48213', pickupNumber: '77120', brokerName: 'Summit Freight Brokerage', brokerEmail: '', brokerMc: '',
    pickupCity: 'Dallas, TX', pickupAt: '2026-12-08T08:00', deliveryCity: 'Atlanta, GA', deliveryAt: '2026-12-09T14:00',
    rate: 3500, miles: 0, commodity: '', weightLbs: 0, pickupAddress: '', pickupName: '', deliveryAddress: '', deliveryName: '',
    stops: [], lowConfidence: [], source: 'test',
  } as any;
  test('Dallas 8am Central and Atlanta 2pm Eastern', () => {
    const f = rateConForm(reading).fields;
    expect(f.pickupAt).toBe('2026-12-08T14:00:00.000Z');
    expect(f.deliveryAt).toBe('2026-12-09T19:00:00.000Z');
  });
  test("the company's zone only when the stop's state is unknown", () => {
    const f = rateConForm({ ...reading, pickupCity: 'Warehouse 4', deliveryCity: 'Atlanta, GA' }, undefined, 'America/Los_Angeles').fields;
    expect(f.pickupAt).toBe('2026-12-08T16:00:00.000Z');
    expect(f.deliveryAt).toBe('2026-12-09T19:00:00.000Z');
  });
});
