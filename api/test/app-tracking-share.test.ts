// Plan 08 seam 2: the phone's trip location module (app/src/lib/tripLocationCore.ts) with live sharing for a broker
// tracking link, OS mocked at its boundary. Needs no server: `bun test test/app-tracking-share.test.ts`.
// Real battery cost and background behaviour need the field test on real phones.
import { describe, expect, test } from 'bun:test';
import * as core from '../../app/src/lib/tripLocationCore';

function phone(o: { os?: string; bg?: string; active?: core.ActiveAnswer } = {}) {
  const files: Record<string, string> = {};
  const calls: string[] = [];
  const levels: string[] = [];
  const options: Record<string, any>[] = [];
  let bg = o.bg ?? 'granted';
  let geofencing = false, updating = false, keys = 0;
  let clock = Date.parse('2026-12-11T14:00:00Z');
  let active = o.active ?? { on: true, reason: null, loads: [] };
  const d: core.TripDeps = {
    os: o.os ?? 'ios',
    backgroundCapable: true,
    storage: { get: (k) => files[k] ?? null, set: (k, v) => { files[k] = v; } },
    location: {
      getForegroundPermissionsAsync: async () => ({ status: 'granted' }),
      getBackgroundPermissionsAsync: async () => ({ status: bg }),
      requestForegroundPermissionsAsync: async () => ({ status: 'granted' }),
      requestBackgroundPermissionsAsync: async () => ({ status: bg }),
      getCurrentPositionAsync: async () => ({ coords: { latitude: 33.7, longitude: -84.5, accuracy: 10 }, timestamp: clock }),
      startGeofencingAsync: async () => { geofencing = true; calls.push('geofence'); },
      stopGeofencingAsync: async () => { geofencing = false; calls.push('geofence:stop'); },
      hasStartedGeofencingAsync: async () => geofencing,
      startLocationUpdatesAsync: async (_t, opts: any) => { updating = true; options.push(opts); calls.push(`updates:${opts.foregroundService?.notificationBody}`); },
      stopLocationUpdatesAsync: async () => { updating = false; calls.push('updates:stop'); },
      hasStartedLocationUpdatesAsync: async () => updating,
    },
    consts: { high: 4, balanced: 3, enter: 1, exit: 2 },
    server: {
      active: async () => active,
      upload: async () => 'ok',
      level: async (lv) => { levels.push(lv); },
    },
    now: () => new Date(clock),
    newKey: () => `batch-${++keys}`,
    notice: (n, mode) => ({ title: `HaulBook · #${n}`, body: mode === 'share' ? `Sharing location with the broker for #${n}` : 'Recording arrival and departure times at your stops.' }),
  };
  return { d, calls, levels, options, tick: (ms: number) => { clock += ms; }, setActive: (a: core.ActiveAnswer) => { active = a; }, queue: () => core.readQueue(d) };
}

const UNTIL = '2026-12-11T20:00:00.000Z';
const load = (share: { until: string } | null, status = 'in_transit'): core.ActiveLoad => ({
  loadId: 'l_9', loadNumber: '123', status, share,
  regions: [{ identifier: 'l_9|delivery', latitude: 33.738, longitude: -84.55, radius: 300 }],
});
const answer = (...loads: core.ActiveLoad[]): core.ActiveAnswer => ({ on: true, reason: null, loads });
const fixAt = (p: ReturnType<typeof phone>, iso: string) =>
  core.handleTaskEvent(p.d, core.UPDATES_TASK, { data: { locations: [{ coords: { latitude: 34, longitude: -85, accuracy: 25 }, timestamp: Date.parse(iso) }] } });

describe('phone live sharing for a broker tracking link', () => {
  test('iPhone: an open link switches on continuous updates (Balanced, ~200 m, batched); revoke switches them off', async () => {
    const p = phone({ os: 'ios' });
    expect(await core.arm(p.d, answer(load(null)))).toMatchObject({ updates: false, sharing: null });
    const a = await core.arm(p.d, answer(load({ until: UNTIL })));
    expect(a).toMatchObject({ updates: true, sharing: { loadId: 'l_9', loadNumber: '123', until: UNTIL } });
    expect(p.options[0]).toMatchObject({ accuracy: 3, distanceInterval: 200, deferredUpdatesInterval: 3 * 60e3, showsBackgroundLocationIndicator: true });
    expect(p.options[0].foregroundService.notificationBody).toBe('Sharing location with the broker for #123');
    expect(fixAt(p, '2026-12-11T14:01:00Z')).toBe(1);
    // The office revoked the link: seen at the next sync.
    await core.arm(p.d, answer(load(null)));
    expect(p.calls.at(-1)).toBe('updates:stop');
    expect(core.readArmed(p.d)).toMatchObject({ updates: false, sharing: null });
    expect(fixAt(p, '2026-12-11T14:02:00Z')).toBe(1); // the OS may still deliver one batch; the armed load is unchanged
  });

  test('Android: 07\'s in-transit service gets the sharing notice while a link is open, and the plain one after', async () => {
    const p = phone({ os: 'android' });
    await core.arm(p.d, answer(load(null)));
    await core.arm(p.d, answer(load({ until: UNTIL })));
    await core.arm(p.d, answer(load({ until: UNTIL }))); // unchanged: the OS is left alone
    await core.arm(p.d, answer(load(null)));
    expect(p.calls.filter((c) => c.startsWith('updates'))).toEqual([
      'updates:Recording arrival and departure times at your stops.',
      'updates:Sharing location with the broker for #123',
      'updates:Recording arrival and departure times at your stops.',
    ]);
  });

  test('delivered: the server stops listing the load and sharing stops by itself', async () => {
    const p = phone({ os: 'ios', active: answer(load({ until: UNTIL })) });
    await core.sync(p.d);
    expect(core.readArmed(p.d).sharing?.loadId).toBe('l_9');
    p.setActive(answer(load(null, 'delivered')));
    const a = await core.sync(p.d);
    expect(a).toMatchObject({ updates: false, sharing: null });
    expect(p.calls).toContain('updates:stop');
    expect(fixAt(p, '2026-12-11T14:05:00Z')).toBe(0); // nothing in transit any more: nothing recorded
  });

  test('past the link\'s end the phone records nothing more, even before the next sync', async () => {
    const p = phone({ os: 'ios' });
    await core.arm(p.d, answer(load({ until: '2026-12-11T15:00:00.000Z' })));
    expect(fixAt(p, '2026-12-11T14:30:00Z')).toBe(1);
    p.tick(2 * 3600e3);
    expect(fixAt(p, '2026-12-11T16:00:00Z')).toBe(0);
    // And a sync with an already-ended link doesn't start anything.
    const q = phone({ os: 'ios' });
    q.tick(2 * 3600e3);
    expect(await core.arm(q.d, answer(load({ until: '2026-12-11T15:00:00.000Z' })))).toMatchObject({ updates: false, sharing: null });
  });

  test('a booked load never shares; location off means no sharing and the office is told', async () => {
    const booked = phone({ os: 'ios' });
    expect(await core.arm(booked.d, answer(load({ until: UNTIL }, 'booked')))).toMatchObject({ updates: false, sharing: null });
    const off = phone({ os: 'ios', bg: 'denied', active: answer(load({ until: UNTIL })) });
    expect(await core.sync(off.d)).toMatchObject({ updates: false, sharing: null });
    expect(off.levels).toEqual(['while_using']);
    const r = await core.shareLive(off.d, 'l_9', UNTIL);
    expect(r).toEqual({ started: false, reason: 'Location is not allowed all the time on this phone.' });
  });

  test('shareLive re-syncs with the server and reports what is running; no level report without a link', async () => {
    const p = phone({ os: 'ios', active: answer(load({ until: UNTIL })) });
    expect(await core.shareLive(p.d, 'l_9', UNTIL)).toEqual({ started: true, until: UNTIL });
    expect(p.levels).toEqual(['always']);
    p.setActive(answer(load(null)));
    expect(await core.shareLive(p.d, 'l_9', UNTIL)).toMatchObject({ started: false });
    expect(p.levels).toEqual(['always']);
    expect(await core.shareLive(phone({ os: 'web' }).d, 'l_9', UNTIL)).toMatchObject({ started: false });
  });
});
