// "Open DAT" beside HaulBook: where the side window goes, and that each site keeps one window.
import { describe, expect, test } from 'bun:test';
import { sideWindowFeatures, sideWindowName } from '../src/lib/sideWindowCore';

describe('side window', () => {
  test('takes the right half of a desktop screen, full height', () => {
    expect(sideWindowFeatures({ availWidth: 1920, availHeight: 1040, availLeft: 0, availTop: 0 })).toBe('popup=yes,width=960,height=1040,left=960,top=0');
    // A second monitor to the right starts at its own left edge.
    expect(sideWindowFeatures({ availWidth: 1600, availHeight: 860, availLeft: 1920, availTop: 25 })).toBe('popup=yes,width=800,height=860,left=2720,top=25');
  });

  test('is never narrower than a load board needs', () => {
    expect(sideWindowFeatures({ availWidth: 1000, availHeight: 700 })).toBe('popup=yes,width=520,height=700,left=480,top=0');
  });

  test('small screens get a normal tab', () => {
    expect(sideWindowFeatures({ availWidth: 390, availHeight: 844 })).toBeNull();
    expect(sideWindowFeatures({ availWidth: 1024, availHeight: 400 })).toBeNull();
    expect(sideWindowFeatures({ availWidth: Number.NaN, availHeight: 900 })).toBeNull();
  });

  test('one window per site, whatever the name looks like', () => {
    expect(sideWindowName('dat')).toBe('haulbook-side-dat');
    expect(sideWindowName('123Loadboard')).toBe('haulbook-side-123loadboard');
    expect(sideWindowName('Truck Stop!')).toBe('haulbook-side-truck-stop-');
    expect(sideWindowName('DAT')).toBe(sideWindowName('dat'));
  });
});
