// The phone's trip location module (app/src/lib/tripLocationCore.ts) with expo-location, the file system and the
// API mocked at their boundary: OS events in, queue file out, batched uploads. Needs no server:
// `bun test test/app-trip-location.test.ts`. Real background behaviour needs a field test on real phones.
import { describe, expect, test } from 'bun:test';
import * as core from '../../app/src/lib/tripLocationCore';

type Answer = 'ok' | 'stop' | 'drop' | 'retry';

function phone(o: { os?: string; fg?: string; bg?: string; answers?: Answer[]; active?: core.ActiveAnswer; fix?: boolean } = {}) {
  const files: Record<string, string> = {};
  const calls: string[] = [];
  const uploads: { loadId: string; batch: string; kinds: string[]; body: any }[] = [];
  const answers = [...(o.answers ?? [])];
  let fg = o.fg ?? 'granted', bg = o.bg ?? 'granted';
  let geofencing = false, updating = false, keys = 0;
  let clock = Date.parse('2026-12-11T14:00:00Z');
  const d: core.TripDeps = {
    os: o.os ?? 'ios',
    backgroundCapable: true,
    storage: { get: (k) => files[k] ?? null, set: (k, v) => { files[k] = v; } },
    location: {
      getForegroundPermissionsAsync: async () => ({ status: fg }),
      getBackgroundPermissionsAsync: async () => ({ status: bg }),
      requestForegroundPermissionsAsync: async () => { calls.push('ask:fg'); fg = 'granted'; return { status: fg }; },
      requestBackgroundPermissionsAsync: async () => { calls.push('ask:bg'); bg = 'granted'; return { status: bg }; },
      getCurrentPositionAsync: async () => {
        if (o.fix === false) throw new Error('no fix');
        return { coords: { latitude: 33.7383, longitude: -84.5501, accuracy: 12 }, timestamp: clock };
      },
      startGeofencingAsync: async (_t, regions) => { geofencing = true; calls.push(`geofence:${regions.map((r) => r.identifier).join(',')}`); },
      stopGeofencingAsync: async () => { geofencing = false; calls.push('geofence:stop'); },
      hasStartedGeofencingAsync: async () => geofencing,
      startLocationUpdatesAsync: async (_t, opts: any) => { updating = true; calls.push(`updates:${opts.foregroundService?.notificationTitle}`); },
      stopLocationUpdatesAsync: async () => { updating = false; calls.push('updates:stop'); },
      hasStartedLocationUpdatesAsync: async () => updating,
    },
    consts: { high: 4, balanced: 3, enter: 1, exit: 2 },
    server: {
      active: async () => o.active ?? { on: true, reason: null, loads: [] },
      upload: async (loadId, body, batch) => {
        const a = answers.shift() ?? 'ok';
        uploads.push({ loadId, batch, kinds: body.events.map((e) => e.kind), body });
        return a;
      },
    },
    now: () => new Date(clock),
    newKey: () => `batch-${++keys}`,
    notice: (n) => ({ title: `HaulBook · #${n}`, body: 'Recording arrival and departure times at your stops.' }),
  };
  return { d, files, calls, uploads, tick: (ms: number) => { clock += ms; }, queue: () => core.readQueue(d) };
}

const LOAD: core.ActiveLoad = {
  loadId: 'l_1', loadNumber: '4411', status: 'in_transit',
  regions: [{ identifier: 'l_1|pickup', latitude: 36.09, longitude: -86.74, radius: 300 }, { identifier: 'l_1|delivery', latitude: 33.738, longitude: -84.55, radius: 300 }],
};
const ON: core.ActiveAnswer = { on: true, reason: null, loads: [LOAD] };

describe('phone trip location module', () => {
  test('a geofence event for an armed load goes in the queue as enter / exit with its stop', async () => {
    const p = phone({ answers: ['retry'] });
    await core.arm(p.d, ON);
    expect(core.handleTaskEvent(p.d, core.GEOFENCE_TASK, { data: { eventType: 1, region: { identifier: 'l_1|delivery' } } })).toBe(1);
    p.tick(3600e3);
    core.handleTaskEvent(p.d, core.GEOFENCE_TASK, { data: { eventType: 2, region: { identifier: 'l_1|delivery' } } });
    expect(p.queue().map((e) => [e.loadId, e.kind, e.stopKey, e.source])).toEqual([['l_1', 'enter', 'delivery', 'geofence'], ['l_1', 'exit', 'delivery', 'geofence']]);
  });

  test('events for a load no longer armed, errors and junk are ignored', async () => {
    const p = phone();
    await core.arm(p.d, ON);
    expect(core.handleTaskEvent(p.d, core.GEOFENCE_TASK, { data: { eventType: 1, region: { identifier: 'l_old|pickup' } } })).toBe(0);
    expect(core.handleTaskEvent(p.d, core.GEOFENCE_TASK, { error: { message: 'denied' }, data: null })).toBe(0);
    expect(core.handleTaskEvent(p.d, core.GEOFENCE_TASK, { data: { eventType: 1, region: { identifier: 'nonsense' } } })).toBe(0);
    expect(p.queue()).toEqual([]);
  });

  test('a damaged queue file (killed mid-write) starts over instead of breaking later writes', async () => {
    const p = phone();
    await core.arm(p.d, ON);
    p.files.queue = '[{"loadId":"l_1","kind":"enter","at":"2026-12-11T1';
    core.handleTaskEvent(p.d, core.GEOFENCE_TASK, { data: { eventType: 1, region: { identifier: 'l_1|pickup' } } });
    expect(p.queue()).toHaveLength(1);
    expect(JSON.parse(p.files.queue)).toHaveLength(1);
  });

  test('background location updates become fixes for the in-transit load', async () => {
    const p = phone({ os: 'android' });
    await core.arm(p.d, ON);
    core.handleTaskEvent(p.d, core.UPDATES_TASK, { data: { locations: [{ coords: { latitude: 35, longitude: -86, accuracy: 30 }, timestamp: Date.parse('2026-12-11T13:00:00Z') }] } });
    expect(p.queue()).toEqual([{ loadId: 'l_1', kind: 'fix', at: '2026-12-11T13:00:00.000Z', source: 'update', lat: 35, lng: -86, accuracyM: 30 }]);
  });

  test('upload: one batch per load, the same batch id on retry after no signal, queue emptied when sent', async () => {
    const p = phone({ answers: ['retry', 'ok'] });
    await core.arm(p.d, ON);
    core.handleTaskEvent(p.d, core.GEOFENCE_TASK, { data: { eventType: 1, region: { identifier: 'l_1|pickup' } } });
    const first = await core.flush(p.d);
    expect(first).toMatchObject({ sent: 0, left: 1 });
    // Back in coverage; a new event arrived meanwhile, so it goes in a second batch.
    core.handleTaskEvent(p.d, core.GEOFENCE_TASK, { data: { eventType: 2, region: { identifier: 'l_1|pickup' } } });
    const again = await core.flush(p.d);
    expect(p.uploads.map((u) => u.batch)).toEqual(['batch-1', 'batch-1', 'batch-2']);
    expect(again).toMatchObject({ sent: 2, left: 0 });
    expect(p.uploads[0].body.deviceTime).toBe('2026-12-11T14:00:00.000Z');
    expect(p.uploads[0].body.events[0]).not.toHaveProperty('batch');
    expect(core.readArmed(p.d).lastUpload).toBeTruthy();
  });

  test('when the server says stop (GPS off, load finished), that load is dropped and disarmed', async () => {
    const p = phone({ answers: ['stop'] });
    await core.arm(p.d, ON);
    core.handleTaskEvent(p.d, core.GEOFENCE_TASK, { data: { eventType: 1, region: { identifier: 'l_1|delivery' } } });
    const r = await core.flush(p.d);
    expect(r.stopped).toEqual(['l_1']);
    expect(p.queue()).toEqual([]);
    expect(core.readArmed(p.d).loads).toEqual([]);
    expect(p.calls).toContain('geofence:stop');
  });

  test('Always: geofences for every stop; iPhone needs no foreground service', async () => {
    const p = phone({ os: 'ios' });
    const a = await core.arm(p.d, ON);
    expect(a).toMatchObject({ geofences: true, updates: false });
    expect(p.calls).toEqual(['geofence:l_1|pickup,l_1|delivery']);
  });

  test('Android in transit: a foreground service with a visible "HaulBook · #4411" notice', async () => {
    const p = phone({ os: 'android' });
    const a = await core.arm(p.d, ON);
    expect(a.updates).toBe(true);
    expect(p.calls).toContain('updates:HaulBook · #4411');
    // Delivered: the server stops listing the load, everything stops.
    await core.arm(p.d, { on: true, reason: null, loads: [] });
    expect(p.calls).toContain('updates:stop');
    expect(p.calls).toContain('geofence:stop');
  });

  test('While using only (or denied): no geofences and no service; the taps still work', async () => {
    const p = phone({ bg: 'denied' });
    expect(await core.level(p.d)).toBe('while_using');
    expect(await core.arm(p.d, ON)).toMatchObject({ geofences: false, updates: false });
    expect(p.calls.filter((c) => c.startsWith('geofence:l'))).toEqual([]);
    const r = await core.stamp(p.d, 'l_1', 'delivery', 'arrive');
    expect(r.event).toMatchObject({ kind: 'tap_arrive', source: 'tap', stopKey: 'delivery', lat: 33.7383, accuracyM: 12 });
    expect(p.uploads[0].kinds).toEqual(['tap_arrive']);
  });

  test('a tap with location denied stamps the time only (never prompts by itself)', async () => {
    const p = phone({ fg: 'denied', bg: 'denied' });
    const r = await core.stamp(p.d, 'l_1', 'pickup', 'depart');
    expect(r.event).toEqual({ loadId: 'l_1', kind: 'tap_depart', at: '2026-12-11T14:00:00.000Z', source: 'tap', stopKey: 'pickup' });
    expect(p.calls.filter((c) => c.startsWith('ask'))).toEqual([]);
  });

  test('company turned GPS off: sync stops everything and keeps the reason for the screen', async () => {
    const p = phone({ active: { on: false, reason: 'GPS arrival times are off for your company.', loads: [] } });
    await core.arm(p.d, ON);
    const a = await core.sync(p.d);
    expect(a).toMatchObject({ geofences: false, loads: [], offReason: 'GPS arrival times are off for your company.' });
  });

  test('permission is asked in the stores\' order: while using, then all the time', async () => {
    const p = phone({ fg: 'undetermined', bg: 'undetermined' });
    expect(await core.askPermission(p.d, 'always')).toBe('always');
    expect(p.calls).toEqual(['ask:fg', 'ask:bg']);
    expect(await core.level(phone({ os: 'web' }).d)).toBe('unsupported');
  });

  test('a driver correction is queued with its reason', async () => {
    const p = phone();
    await core.correct(p.d, 'l_1', 'delivery', 'arrive', '2026-12-11T10:00:00.000Z', '  Yard next door  ');
    expect(p.uploads[0].body.events[0]).toEqual({ kind: 'edit_arrive', at: '2026-12-11T10:00:00.000Z', source: 'driver_edit', stopKey: 'delivery', reason: 'Yard next door' });
  });
});
