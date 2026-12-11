// StopEvents as a pure function (plan 13, second seam): arrive, linger, leave; jitter at the fence; gaps; personal conveyance.
import { describe, expect, test } from 'bun:test';
import { detectStopEvents, type Pt } from '../src/stopevents';

// Receiver in Joplin, MO. 0.01° of latitude is about 0.69 mi.
const STOP = { index: 1, lat: 37.0842, lng: -94.5133 };
const t = (hhmm: string) => `2026-12-08T${hhmm}:00.000Z`;
const at = (hhmm: string, dLat: number, extra: Partial<Pt> = {}): Pt => ({ at: t(hhmm), lat: STOP.lat + dLat, lng: STOP.lng, ...extra });

describe('stop events', () => {
  test('arrive, linger, leave: one arrive and one depart at the right times', () => {
    const pts = [at('07:40', 0.2), at('07:55', 0.03), at('08:02', 0.002), at('09:00', 0.001), at('10:30', 0), at('11:40', 0.05), at('12:10', 0.3)];
    const ev = detectStopEvents(pts, [STOP]);
    expect(ev.map((e) => [e.kind, e.at])).toEqual([['arrive', t('08:02')], ['depart', t('11:40')]]);
  });

  test('jitter at the fence edge does not make extra events', () => {
    // 0.45 mi in, 0.55 mi out (just over the radius, inside the exit ring), back in, then really gone.
    const pts = [at('08:00', 0.0065), at('08:10', 0.008), at('08:20', 0.0066), at('08:30', 0.0079), at('09:30', 0.0064), at('10:00', 0.1)];
    const ev = detectStopEvents(pts, [STOP]);
    expect(ev.map((e) => [e.kind, e.at])).toEqual([['arrive', t('08:00')], ['depart', t('10:00')]]);
  });

  test('driving past the stop is not a visit', () => {
    const pts = [at('06:00', 0.1), at('06:05', 0.001), at('06:08', -0.1), at('08:02', 0.001), at('10:00', 0.001), at('10:05', 0.2)];
    const ev = detectStopEvents(pts, [STOP]);
    expect(ev.map((e) => [e.kind, e.at])).toEqual([['arrive', t('08:02')], ['depart', t('10:05')]]);
  });

  test('personal conveyance positions are ignored', () => {
    // The driver went to dinner in the truck on personal conveyance: those points don't count as being at the stop.
    const pts = [at('18:00', 0.001, { personal: true }), at('19:30', 0.001, { personal: true }), at('20:00', 0.3, { personal: true })];
    expect(detectStopEvents(pts, [STOP])).toEqual([]);
  });

  test('a gap in the data is noted on the depart', () => {
    const pts = [at('08:00', 0.001), at('08:10', 0.001), at('12:00', 0.2)];
    const ev = detectStopEvents(pts, [STOP]);
    expect(ev[1].kind).toBe('depart');
    expect(ev[1].evidence.gapMin).toBe(230);
  });

  test('still at the stop: an arrive and no depart yet', () => {
    const ev = detectStopEvents([at('08:00', 0.3), at('08:30', 0.001), at('09:00', 0.001)], [STOP]);
    expect(ev.map((e) => e.kind)).toEqual(['arrive']);
  });

  test('several stops are handled on their own', () => {
    const other = { index: 0, lat: 36.0, lng: -94.5133 };
    const pts = [
      { at: t('01:00'), lat: 36.0, lng: -94.5133 }, { at: t('02:00'), lat: 36.0, lng: -94.5133 }, { at: t('02:30'), lat: 36.2, lng: -94.5133 },
      at('08:02', 0.001), at('11:40', 0.05),
    ];
    const ev = detectStopEvents(pts, [other, STOP]);
    expect(ev.map((e) => [e.stopIndex, e.kind, e.at])).toEqual([[0, 'arrive', t('01:00')], [0, 'depart', t('02:30')], [1, 'arrive', t('08:02')], [1, 'depart', t('11:40')]]);
  });
});
