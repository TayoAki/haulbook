// Push notifications on the phone, without React Native imports so it can be tested with the OS mocked.
// push.ts wires it to expo-notifications, expo-device and the API.

export type PushStatus = 'unsupported' | 'granted' | 'denied' | 'undetermined';
export type Lang = 'en' | 'es';

/** What the server puts in every push's data (see api/src/push.ts). */
export interface PushData { route?: string; loadId?: string; documentId?: string; accessorialId?: string; type?: string; statementId?: string }

export interface PushDeps {
  os: string;
  isDevice: boolean;
  projectId?: string;
  appVersion: string;
  notifications: {
    getPermissionsAsync(): Promise<{ status: string }>;
    requestPermissionsAsync(): Promise<{ status: string }>;
    getExpoPushTokenAsync(o: { projectId?: string }): Promise<{ data: string }>;
    setNotificationChannelAsync(id: string, channel: { name: string; importance: number; sound?: string | null; lightColor?: string }): Promise<unknown>;
  };
  /** AndroidImportance.HIGH */
  importanceHigh: number;
  server: {
    register(body: { token: string; platform: string; appVersion: string; lang: Lang }): Promise<unknown>;
    unregister(token: string): Promise<unknown>;
    denied(): Promise<unknown>;
  };
  /** The token this phone last registered, kept for sign-out. */
  saved: { get(): Promise<string | null>; set(token: string | null): Promise<void> };
}

/**
 * Android drops a push whose channel doesn't exist on the phone, so both are created before asking.
 * Names show in the phone's notification settings.
 */
export const CHANNELS = [
  { id: 'loads', name: 'Loads' },
  { id: 'paperwork', name: 'Paperwork requests' },
] as const;

const toStatus = (s: string): PushStatus => (s === 'granted' ? 'granted' : s === 'denied' ? 'denied' : 'undetermined');

export function createPush(d: PushDeps) {
  const supported = d.os !== 'web' && d.isDevice;

  async function channels() {
    if (d.os !== 'android') return;
    for (const c of CHANNELS) await d.notifications.setNotificationChannelAsync(c.id, { name: c.name, importance: d.importanceHigh, sound: 'default', lightColor: '#E8590C' });
  }

  async function register(lang: Lang) {
    const { data: token } = await d.notifications.getExpoPushTokenAsync({ projectId: d.projectId });
    await d.server.register({ token, platform: d.os, appVersion: d.appVersion, lang });
    await d.saved.set(token);
    return token;
  }

  return {
    supported,

    async status(): Promise<PushStatus> {
      if (!supported) return 'unsupported';
      try {
        return toStatus((await d.notifications.getPermissionsAsync()).status);
      } catch {
        return 'unsupported';
      }
    },

    /** After the explainer card: ask the OS, then register. A "no" is reported so the office knows to call. */
    async enable(lang: Lang): Promise<PushStatus> {
      if (!supported) return 'unsupported';
      try {
        await channels();
        let st = toStatus((await d.notifications.getPermissionsAsync()).status);
        if (st === 'undetermined') st = toStatus((await d.notifications.requestPermissionsAsync()).status);
        if (st === 'granted') await register(lang);
        else if (st === 'denied') await d.server.denied().catch(() => {});
        return st;
      } catch {
        // No project id, no network, Expo down: the app keeps working without push.
        return 'undetermined';
      }
    },

    /** App start and language change: re-register if allowed. Never asks. */
    async sync(lang: Lang) {
      if (!supported) return;
      try {
        const st = toStatus((await d.notifications.getPermissionsAsync()).status);
        if (st !== 'granted') return;
        await channels();
        await register(lang);
      } catch {
        // Try again next start.
      }
    },

    /** Sign-out: this phone stops getting this user's pushes. */
    async disable() {
      if (!supported) return;
      const token = await d.saved.get().catch(() => null);
      if (!token) return;
      await d.server.unregister(token).catch(() => {});
      await d.saved.set(null).catch(() => {});
    },
  };
}

/** Where a tap on a push goes. Drivers land on the trip or the scanner; the office on the load, document or extra. */
export function hrefFor(data: PushData | undefined | null, role: 'office' | 'driver'): string | null {
  if (!data?.route) return null;
  const load = data.loadId && data.loadId !== 'any' ? data.loadId : null;
  if (role === 'driver') {
    if (data.route === 'statement' && data.statementId) return `/statement/${encodeURIComponent(data.statementId)}`;
    if (data.route === 'scan') return `/scan/${encodeURIComponent(data.loadId || 'any')}${data.type ? `?type=${encodeURIComponent(data.type)}` : ''}`;
    return load ? `/trip/${encodeURIComponent(load)}` : '/trips';
  }
  if (data.route === 'doc' && data.documentId) return `/doc/${encodeURIComponent(data.documentId)}`;
  if (data.route === 'extra' && data.accessorialId) return `/extra/${encodeURIComponent(data.accessorialId)}`;
  return load ? `/load/${encodeURIComponent(load)}` : '/inbox';
}

/** A push for the screen that is already open shows as a quiet banner (no sound). */
export function isOpen(data: PushData | undefined | null, role: 'office' | 'driver', pathname: string) {
  const href = hrefFor(data, role);
  return !!href && href.split('?')[0] === pathname;
}

/** Tap handling: open the screen once per tap (cold start and warm start both arrive here). */
export function routeTap(
  response: { notification: { request: { identifier: string; content: { data?: unknown } } } } | null | undefined,
  role: 'office' | 'driver' | undefined,
  seen: Set<string>,
  navigate: (href: string) => void,
) {
  if (!response || !role) return false;
  const idf = response.notification.request.identifier;
  if (seen.has(idf)) return false;
  seen.add(idf);
  const href = hrefFor(response.notification.request.content.data as PushData, role);
  if (!href) return false;
  navigate(href);
  return true;
}

/** "1.2.10" < "1.10.0" compares by number. */
export function olderThan(version: string, min: string | null | undefined) {
  if (!min) return false;
  const a = version.split('.').map((n) => parseInt(n, 10) || 0), b = min.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}
