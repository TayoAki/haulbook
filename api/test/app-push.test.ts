// The phone's notification module (app/src/lib/pushCore.ts) with expo-notifications and the API mocked at
// their boundary. Lives here because the app has no test runner; it needs no server: `bun test test/app-push.test.ts`.
import { describe, expect, test } from 'bun:test';
import { createPush, hrefFor, olderThan, routeTap, type PushDeps } from '../../app/src/lib/pushCore';

function phone(o: { os?: string; isDevice?: boolean; permission?: string; answer?: string; tokenFails?: boolean } = {}) {
  const calls: string[] = [];
  const registered: any[] = [];
  let saved: string | null = null;
  let permission = o.permission ?? 'undetermined';
  const deps: PushDeps = {
    os: o.os ?? 'android',
    isDevice: o.isDevice ?? true,
    projectId: 'proj-1',
    appVersion: '1.2.0',
    importanceHigh: 6,
    notifications: {
      getPermissionsAsync: async () => ({ status: permission }),
      requestPermissionsAsync: async () => { calls.push('prompt'); permission = o.answer ?? 'granted'; return { status: permission }; },
      getExpoPushTokenAsync: async ({ projectId }) => {
        if (o.tokenFails) throw new Error('no network');
        calls.push(`token:${projectId}`);
        return { data: 'ExponentPushToken[abc]' };
      },
      setNotificationChannelAsync: async (id) => { calls.push(`channel:${id}`); return null; },
    },
    server: {
      register: async (b) => { registered.push(b); },
      unregister: async (t) => { calls.push(`unregister:${t}`); },
      denied: async () => { calls.push('denied'); },
    },
    saved: { get: async () => saved, set: async (v) => { saved = v; } },
  };
  return { push: createPush(deps), calls, registered, saved: () => saved };
}

describe('phone notification module', () => {
  test('allowing notifications registers the token with language, platform and version; channels come first', async () => {
    const p = phone();
    expect(await p.push.status()).toBe('undetermined');
    expect(await p.push.enable('es')).toBe('granted');
    expect(p.registered).toEqual([{ token: 'ExponentPushToken[abc]', platform: 'android', appVersion: '1.2.0', lang: 'es' }]);
    expect(p.calls.indexOf('channel:loads')).toBeLessThan(p.calls.indexOf('prompt'));
    expect(p.calls).toContain('channel:paperwork');
    expect(p.calls).toContain('token:proj-1');
  });

  test('saying no leaves the app working and tells the office', async () => {
    const p = phone({ answer: 'denied' });
    expect(await p.push.enable('en')).toBe('denied');
    expect(p.registered).toHaveLength(0);
    expect(p.calls).toContain('denied');
    await p.push.sync('en'); // app start: no prompt, no register
    expect(p.calls.filter((c) => c === 'prompt')).toHaveLength(1);
    expect(p.registered).toHaveLength(0);
  });

  test('a failure getting the token never throws', async () => {
    const p = phone({ tokenFails: true });
    expect(await p.push.enable('en')).toBe('undetermined');
    await p.push.sync('en');
  });

  test('app start and language change re-register without asking; sign-out unregisters', async () => {
    const p = phone({ permission: 'granted', os: 'ios' });
    await p.push.sync('en');
    await p.push.sync('es');
    expect(p.registered.map((r) => r.lang)).toEqual(['en', 'es']);
    expect(p.calls).not.toContain('prompt');
    expect(p.calls.some((c) => c.startsWith('channel'))).toBe(false); // iOS has no channels
    await p.push.disable();
    expect(p.calls).toContain('unregister:ExponentPushToken[abc]');
    expect(p.saved()).toBeNull();
  });

  test('does nothing on the web or a simulator', async () => {
    for (const p of [phone({ os: 'web' }), phone({ isDevice: false })]) {
      expect(await p.push.status()).toBe('unsupported');
      expect(await p.push.enable('en')).toBe('unsupported');
      expect(p.calls).toHaveLength(0);
    }
  });
});

describe('tapping a push', () => {
  test('opens the trip for a driver and the load for the office', () => {
    expect(hrefFor({ route: 'trip', loadId: 'l_1' }, 'driver')).toBe('/trip/l_1');
    expect(hrefFor({ route: 'trip', loadId: 'l_1' }, 'office')).toBe('/load/l_1');
    expect(hrefFor({ route: 'scan', loadId: 'l_1', type: 'pod' }, 'driver')).toBe('/scan/l_1?type=pod');
    expect(hrefFor({ route: 'scan', loadId: 'any', type: 'bol' }, 'driver')).toBe('/scan/any?type=bol');
    expect(hrefFor({ route: 'doc', documentId: 'doc_9' }, 'office')).toBe('/doc/doc_9');
    expect(hrefFor({ route: 'extra', loadId: 'l_1', accessorialId: 'a_2' }, 'office')).toBe('/extra/a_2');
    expect(hrefFor({}, 'driver')).toBeNull();
  });

  test('each tap navigates once (cold and warm start deliver the same response)', () => {
    const seen = new Set<string>();
    const went: string[] = [];
    const tap = { notification: { request: { identifier: 'n1', content: { data: { route: 'trip', loadId: 'l_7' } } } } };
    expect(routeTap(tap, 'driver', seen, (h) => went.push(h))).toBe(true);
    expect(routeTap(tap, 'driver', seen, (h) => went.push(h))).toBe(false);
    expect(went).toEqual(['/trip/l_7']);
    expect(routeTap(tap, undefined, new Set(), (h) => went.push(h))).toBe(false);
  });
});

test('app version gate compares numbers, not text', () => {
  expect(olderThan('1.2.10', '1.10.0')).toBe(true);
  expect(olderThan('1.10.0', '1.2.10')).toBe(false);
  expect(olderThan('1.0.0', '1.0.0')).toBe(false);
  expect(olderThan('1.0.0', null)).toBe(false);
});
