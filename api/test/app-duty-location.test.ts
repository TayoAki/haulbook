// Track plan: the phone's on-duty mode in app/src/lib/tripLocationCore.ts (the same module as plan 07/08 trip location),
// with expo-location, the file system and the API mocked. Needs no server: `bun test test/app-duty-location.test.ts`.
import { describe, expect, test } from 'bun:test';
import * as core from '../../app/src/lib/tripLocationCore';

type Answer = 'ok' | 'stop' | 'drop' | 'retry';

function phone(o: { os?: string; bg?: string; active: core.ActiveAnswer; duty?: Answer[]; noDutyUpload?: boolean }) {
  const files: Record<string, string> = {};
  const calls: string[] = [];
  const uploads: { to: string; body: any }[] = [];
  const duty = [...(o.duty ?? [])];
  let updating = false, keys = 0, active = o.active;
  const clock = Date.parse('2026-12-11T14:00:00Z');
  const d: core.TripDeps = {
    os: o.os ?? 'ios',
    backgroundCapable: true,
    storage: { get: (k) => files[k] ?? null, set: (k, v) => { files[k] = v; } },
    location: {
      getForegroundPermissionsAsync: async () => ({ status: 'granted' }),
      getBackgroundPermissionsAsync: async () => ({ status: o.bg ?? 'granted' }),
      requestForegroundPermissionsAsync: async () => ({ status: 'granted' }),
      requestBackgroundPermissionsAsync: async () => ({ status: 'granted' }),
      getCurrentPositionAsync: async () => ({ coords: { latitude: 1, longitude: 2, accuracy: 5 }, timestamp: clock }),
      startGeofencingAsync: async () => { calls.push('geofence'); },
      stopGeofencingAsync: async () => { calls.push('geofence:stop'); },
      hasStartedGeofencingAsync: async () => false,
      startLocationUpdatesAsync: async (_t, opts: any) => { updating = true; calls.push(`updates:${opts.foregroundService?.notificationBody}`); },
      stopLocationUpdatesAsync: async () => { updating = false; calls.push('updates:stop'); },
      hasStartedLocationUpdatesAsync: async () => updating,
    },
    consts: { high: 4, balanced: 3, enter: 1, exit: 2 },
    server: {
      active: async () => active,
      upload: async (loadId, body) => { uploads.push({ to: `load:${loadId}`, body }); return 'ok'; },
      ...(o.noDutyUpload ? {} : { dutyUpload: async (body: any) => { uploads.push({ to: 'duty', body }); return duty.shift() ?? 'ok'; } }),
    },
    now: () => new Date(clock),
    newKey: () => `batch-${++keys}`,
    notice: (n, mode) => ({ title: 'HaulBook', body: mode === 'duty' ? `Sharing location with ${n}` : mode === 'share' ? `Sharing location with the broker for #${n}` : 'Recording arrival and departure times at your stops.' }),
  };
  return { d, calls, uploads, setActive: (a: core.ActiveAnswer) => { active = a; }, queue: () => core.readQueue(d), updating: () => updating };
}

const OFF_LOAD: core.ActiveAnswer = { on: false, reason: 'GPS arrival times are off for your company.', loads: [] };
const ON_DUTY: core.ActiveAnswer = { ...OFF_LOAD, duty: { on: true, company: 'Reed Transport' } };
const fixes = (n: number, t0 = Date.parse('2026-12-11T13:50:00Z')) => ({ data: { locations: Array.from({ length: n }, (_, i) => ({ coords: { latitude: 35 + i / 100, longitude: -90, accuracy: 10, speed: 25, heading: 90 }, timestamp: t0 + i * 60e3 })) } });

describe('on-duty location (Track plan)', () => {
  test('on duty with no load: updates run with "Sharing location with <company>", points go to the duty upload', async () => {
    const p = phone({ active: ON_DUTY });
    const a = await core.sync(p.d);
    expect(a.duty).toEqual({ company: 'Reed Transport' });
    expect(a.updatesMode).toBe('duty');
    expect(p.calls).toContain('updates:Sharing location with Reed Transport');
    expect(core.handleTaskEvent(p.d, core.UPDATES_TASK, fixes(3))).toBe(3);
    expect(p.queue().every((e) => e.loadId === core.DUTY && e.kind === 'fix')).toBe(true);
    const r = await core.flush(p.d);
    expect(r.sent).toBe(3);
    expect(p.uploads.map((u) => u.to)).toEqual(['duty']);
    expect(p.uploads[0].body.events[0]).toMatchObject({ lat: 35, lng: -90, accuracyM: 10, speedMps: 25, heading: 90 });
  });

  test('off duty (or sharing off): nothing runs and nothing is recorded', async () => {
    const p = phone({ active: { ...OFF_LOAD, duty: { on: false, company: 'Reed Transport' } } });
    const a = await core.sync(p.d);
    expect(a.updates).toBe(false);
    expect(p.calls.some((c) => c.startsWith('updates:Sharing'))).toBe(false);
    expect(core.handleTaskEvent(p.d, core.UPDATES_TASK, fixes(2))).toBe(0);
    expect(p.queue()).toEqual([]);
  });

  test('going off duty at the next sync stops the updates', async () => {
    const p = phone({ active: ON_DUTY });
    await core.sync(p.d);
    expect(p.updating()).toBe(true);
    p.setActive({ ...OFF_LOAD, duty: { on: false, company: 'Reed Transport' } });
    await core.sync(p.d);
    expect(p.updating()).toBe(false);
    expect(core.readArmed(p.d).duty).toBeNull();
  });

  test('the server refuses (off duty elsewhere, sharing turned off): queued points are dropped and updates stop', async () => {
    const p = phone({ active: ON_DUTY, duty: ['stop'] });
    await core.sync(p.d);
    core.handleTaskEvent(p.d, core.UPDATES_TASK, fixes(2));
    const r = await core.flush(p.d);
    expect(r.stopped).toEqual([core.DUTY]);
    expect(p.queue()).toEqual([]);
    expect(p.updating()).toBe(false);
    expect(core.readArmed(p.d).duty).toBeNull();
    expect(core.handleTaskEvent(p.d, core.UPDATES_TASK, fixes(1))).toBe(0);
  });

  test('no signal keeps the points for later; "Always" permission is needed for background sharing', async () => {
    const p = phone({ active: ON_DUTY, duty: ['retry'] });
    await core.sync(p.d);
    core.handleTaskEvent(p.d, core.UPDATES_TASK, fixes(2));
    expect((await core.flush(p.d)).left).toBe(2);
    expect((await core.flush(p.d)).sent).toBe(2);
    const w = phone({ active: ON_DUTY, bg: 'denied' });
    expect((await core.sync(w.d)).updates).toBe(false);
  });

  test('on duty and on an in-transit load: Android records for the load (plan 07), iOS with a broker link shares for the load', async () => {
    const load: core.ActiveLoad = { loadId: 'l_9', loadNumber: '77', status: 'in_transit', regions: [] };
    const android = phone({ os: 'android', active: { on: true, reason: null, loads: [load], duty: { on: true, company: 'Reed Transport' } } });
    expect((await core.sync(android.d)).updatesMode).toBe('stops');
    core.handleTaskEvent(android.d, core.UPDATES_TASK, fixes(1));
    expect(android.queue()[0].loadId).toBe('l_9');
    // iOS, no broker link: on-duty points (the load alone wouldn't run updates on iOS).
    const ios = phone({ active: { on: true, reason: null, loads: [load], duty: { on: true, company: 'Reed Transport' } } });
    expect((await core.sync(ios.d)).updatesMode).toBe('duty');
    core.handleTaskEvent(ios.d, core.UPDATES_TASK, fixes(1));
    expect(ios.queue()[0].loadId).toBe(core.DUTY);
  });

  test('web: nothing runs (the phone app shares)', async () => {
    const p = phone({ os: 'web', active: ON_DUTY });
    expect((await core.sync(p.d)).updates).toBe(false);
  });

  test('an old build without the duty upload drops duty points instead of sending them to a load', async () => {
    const p = phone({ active: ON_DUTY, noDutyUpload: true });
    await core.sync(p.d);
    core.handleTaskEvent(p.d, core.UPDATES_TASK, fixes(1));
    await core.flush(p.d);
    expect(p.uploads).toEqual([]);
    expect(p.queue()).toEqual([]);
  });
});
