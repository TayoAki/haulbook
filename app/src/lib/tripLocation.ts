// Trip location on the phone (plan 07; plan 08 adds live sharing). Wires tripLocationCore to expo-location,
// expo-task-manager, a JSON file in the documents folder and the API. Imported once from the root layout so the
// background task is defined at the top level, as TaskManager requires (the OS may start the app just to run it).
//
//   TripLocation.watchStops()          arm geofences for the active loads the server lists (Always permission)
//   TripLocation.shareLive(loadId, t)  plan 08: live updates while a broker link is open (re-syncs with the server)
//   TripLocation.stamp(loadId, stop, 'arrive' | 'depart')   "I'm here" / "Leaving" with one GPS fix
//   TripLocation.stop()                stop everything on this phone
//   TripLocation.status()              permission level, what is running, last upload
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { Linking, Platform } from 'react-native';
import { tripLocationApi } from '../api/http';
import { trackApi } from '../api/track';
import { loadSession } from '../api/session';
import { t } from './i18n';
import { newKey } from './outbox';
import * as core from './tripLocationCore';

let fs: typeof import('expo-file-system') | null = null;
if (Platform.OS !== 'web') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    fs = require('expo-file-system');
  } catch {
    fs = null;
  }
}
const memory: Record<string, string> = {};
const WEB = 'haulbook.location.';
function file(key: string) {
  const d = new fs!.Directory(fs!.Paths.document, 'location');
  if (!d.exists) d.create({ idempotent: true, intermediates: true });
  return new fs!.File(d, `${key}.json`);
}
const storage: core.TripDeps['storage'] = {
  get(key) {
    try {
      if (Platform.OS === 'web') return globalThis.localStorage?.getItem(WEB + key) ?? null;
      if (!fs) return memory[key] ?? null;
      const f = file(key);
      return f.exists ? f.textSync() : null;
    } catch {
      return memory[key] ?? null;
    }
  },
  set(key, value) {
    memory[key] = value;
    try {
      if (Platform.OS === 'web') globalThis.localStorage?.setItem(WEB + key, value);
      else if (fs) {
        const f = file(key);
        if (!f.exists) f.create();
        f.write(value);
      }
    } catch {
      // Storage full: kept in memory for this run.
    }
  },
};

/** The signed-in driver's API token (also read by the background task, which has no React state). */
let tokenOverride: string | null = null;
async function token() {
  if (tokenOverride) return tokenOverride;
  const s = await loadSession();
  return s?.mode === 'live' && s.role === 'driver' && s.token ? s.token : null;
}

const deps: core.TripDeps = {
  os: Platform.OS,
  // Background location needs a development or store build (Expo Go and the web can't).
  backgroundCapable: Platform.OS !== 'web',
  storage,
  location: Location as unknown as core.TripDeps['location'],
  consts: { high: Location.Accuracy.High, balanced: Location.Accuracy.Balanced, enter: Location.GeofencingEventType.Enter, exit: Location.GeofencingEventType.Exit },
  server: {
    async active() {
      const tk = await token();
      if (!tk) return { on: false, reason: null, loads: [] };
      // Track plan: the on-duty switch rides along (an older server without it just means no on-duty sharing).
      const [trip, duty] = await Promise.all([
        tripLocationApi.active(tk),
        trackApi.duty(tk).catch((e) => { if (e?.status === 404) return null; throw e; }),
      ]);
      return { ...trip, duty: duty?.available ? { on: duty.onDuty, company: duty.company } : null };
    },
    async dutyUpload(body, batchId) {
      const tk = await token();
      return tk ? trackApi.dutyUpload(tk, body, batchId) : 'retry';
    },
    async upload(loadId, body, batchId) {
      const tk = await token();
      return tk ? tripLocationApi.upload(tk, loadId, body, batchId) : 'retry';
    },
    async level(lv) {
      const tk = await token();
      if (tk) await tripLocationApi.level(tk, lv);
    },
  },
  now: () => new Date(),
  newKey,
  notice: (n, mode) => mode === 'duty'
    ? { title: `HaulBook · ${t('On duty')}`, body: `${t('Sharing location with')} ${n}` }
    : { title: `HaulBook · #${n}`, body: mode === 'share' ? `${t('Sharing location with the broker for')} #${n}` : t('Recording arrival and departure times at your stops.') },
};

// ---- the background task (top level)
if (Platform.OS !== 'web') {
  const run = (task: string) => async (body: TaskManager.TaskManagerTaskBody<unknown>) => {
    core.handleTaskEvent(deps, task, body as { data?: unknown; error?: { message?: string } | null });
    // Each wake is a chance to upload what's queued.
    await core.flush(deps).catch(() => undefined);
  };
  try {
    TaskManager.defineTask(core.GEOFENCE_TASK, run(core.GEOFENCE_TASK));
    TaskManager.defineTask(core.UPDATES_TASK, run(core.UPDATES_TASK));
  } catch {
    // Task manager not available (Expo Go): taps still work.
  }
}

let lastSync = 0;
export const TripLocation = {
  /** Arm or stop geofences to match the server's list of active loads. At most every 5 minutes unless forced. */
  watchStops: async (force = false) => {
    if (!force && Date.now() - lastSync < 5 * 60e3) return core.readArmed(deps);
    lastSync = Date.now();
    return core.sync(deps);
  },
  /** Plan 08: the snapshot shows an open broker link on this load. Re-syncs; live updates run while the server lists it. */
  shareLive: async (loadId: string, until: string) => { lastSync = Date.now(); return core.shareLive(deps, loadId, until); },
  stamp: (loadId: string, stopKey: string, which: 'arrive' | 'depart') => core.stamp(deps, loadId, stopKey, which),
  correct: (loadId: string, stopKey: string, which: 'arrive' | 'depart', at: string, reason: string) => core.correct(deps, loadId, stopKey, which, at, reason),
  flush: () => core.flush(deps),
  stop: () => core.stopAll(deps),
  status: () => core.status(deps),
  /** Call only after the disclosure screen. */
  ask: (want: 'while_using' | 'always') => core.askPermission(deps, want),
  openSettings: () => Linking.openSettings(),
  /** Sign-in / sign-out. */
  setToken: (tk: string | null) => { tokenOverride = tk; },
};
