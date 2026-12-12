// The app's feedback core (app/src/lib/feedbackCore.ts): route → screen name, breadcrumb, last API error, the context
// and the "We'll include" line. No server needed: `bun test test/app-feedback.test.ts`.
import { beforeEach, describe, expect, test } from 'bun:test';
import { buildContext, cleanPath, clearApiError, createBreadcrumb, describeIncluded, ft, noteApiError, payloadOf, recentApiError, screenFor } from '../../app/src/lib/feedbackCore';

describe('screenFor: expo-router paths to names people use', () => {
  test('office tabs, with the tab inside a screen', () => {
    expect(screenFor('/billing', { role: 'office', tab: 'Needs work' })).toEqual({ route: '/billing', screen: 'Billing › Needs work', tab: 'Needs work', params: {} });
    expect(screenFor('/dispatch', { role: 'office' }).screen).toBe('Dispatch board');
    expect(screenFor('/home').screen).toBe('Today');
    expect(screenFor('/(office)/schedule').screen).toBe('Loads');
    expect(screenFor('/settings/').screen).toBe('Settings');
  });
  test('driver screens start with Driver ›', () => {
    expect(screenFor('/trips', { role: 'driver' }).screen).toBe('Driver › My loads');
    expect(screenFor('/(driver)/pay', { role: 'driver' }).screen).toBe('Driver › Pay');
    expect(screenFor('/trip/l_9', { role: 'driver' })).toMatchObject({ screen: 'Driver › Load', params: { loadId: 'l_9' } });
    // The sign-in screen is the same for everyone.
    expect(screenFor('/', { role: 'driver', tab: 'Driver' }).screen).toBe('Sign in › Driver');
  });
  test('ids in the path become params; the load number comes from the app data', () => {
    const lookup = (id: string) => (id === 'l_1' ? 'BW-11092' : undefined);
    expect(screenFor('/load/l_1', { role: 'office', loadNumber: lookup })).toEqual({ route: '/load/l_1', screen: 'Load page', tab: null, params: { loadId: 'l_1', loadNumber: 'BW-11092' } });
    expect(screenFor('/invoice/l_2', { loadNumber: lookup }).params).toEqual({ loadId: 'l_2' });
    expect(screenFor('/statement/st_5').params).toEqual({ statementId: 'st_5' });
    expect(screenFor('/broker/b_1').screen).toBe('Broker page');
    expect(screenFor('/load/new')).toMatchObject({ screen: 'Book a load', params: {} });
    expect(screenFor('/scan/any', { role: 'driver' })).toMatchObject({ screen: 'Driver › Scan paperwork', params: {} });
    expect(screenFor('/editor/docs').screen).toBe('HaulBook Docs');
  });
  test('query strings never leave (they can carry tokens); unknown paths get a readable name', () => {
    expect(cleanPath('/billing?tab=missing&token=abc#x')).toBe('/billing');
    expect(screenFor('/load/l_1?sig=secret').route).toBe('/load/l_1');
    expect(screenFor('/some-new-screen').screen).toBe('Some new screen');
    expect(screenFor('/feedback').screen).toBe("Feedback you've sent");
  });
});

describe('breadcrumb', () => {
  test('keeps the last screens, collapses repeats, previous() is up to 5 before the current one', () => {
    const b = createBreadcrumb();
    const at = new Date('2026-12-11T10:00:00Z');
    b.visit(screenFor('/home'), at);
    b.visit(screenFor('/home'), at); // same screen again: once
    for (const p of ['/schedule', '/load/l_1', '/billing', '/dispatch', '/map', '/trucks']) b.visit(screenFor(p), at);
    expect(b.all().map((c) => c.screen)).toEqual(['Loads', 'Load page', 'Billing', 'Dispatch board', 'Map', 'Trucks']);
    expect(b.previous().map((c) => c.screen)).toEqual(['Loads', 'Load page', 'Billing', 'Dispatch board', 'Map']);
    // A tab change on the same screen is a new step.
    b.visit(screenFor('/billing', { tab: 'Ready' }), at);
    b.visit(screenFor('/billing', { tab: 'Needs work' }), at);
    expect(b.previous().slice(-1)[0]).toMatchObject({ route: '/billing', screen: 'Billing › Ready', tab: 'Ready' });
    b.clear();
    expect(b.previous()).toEqual([]);
  });
});

describe('last API error, context and the "We\'ll include" line', () => {
  beforeEach(() => clearApiError());
  const device = { appVersion: '1.4.0', build: '42', platform: 'web' as const, userAgent: 'UA', width: 390.4, height: 844, scale: 3, language: 'es-US', timeZone: 'America/Chicago', online: false };

  test('the last error is kept 5 minutes, path only, and feedback calls never count', () => {
    const t0 = new Date('2026-12-11T10:00:00Z');
    noteApiError('Could not send the packet', '/invoices/send?sig=abc', 502, t0);
    expect(recentApiError(t0.getTime() + 60_000)).toEqual({ message: 'Could not send the packet', endpoint: '/invoices/send', status: 502, at: t0.toISOString() });
    expect(recentApiError(t0.getTime() + 6 * 60_000)).toBeNull();
    noteApiError('Too many', '/feedback', 429, t0);
    expect(recentApiError(t0.getTime())?.endpoint).toBe('/invoices/send');
  });

  test('buildContext + payloadOf: only the form fields and the context', () => {
    noteApiError('Boom', '/loads/l_1', 500);
    const b = createBreadcrumb();
    b.visit(screenFor('/home'));
    b.visit(screenFor('/billing', { tab: 'Needs work' }));
    const cx = buildContext(screenFor('/billing', { role: 'office', tab: 'Needs work' }), b.previous(), device, false);
    expect(cx).toMatchObject({ route: '/billing', screen: 'Billing › Needs work', tab: 'Needs work', appVersion: '1.4.0', build: '42', platform: 'web', language: 'es-US', timeZone: 'America/Chicago', online: false, demo: false, screenSize: { width: 390, height: 844, scale: 3 } });
    expect(cx.breadcrumb.map((c) => c.screen)).toEqual(['Today']);
    expect(cx.lastError?.message).toBe('Boom');
    const p = payloadOf({ type: 'change', message: '  Filter by driver  ', trying: ' ', impact: 'slows', contactOk: true }, cx, 'key-1');
    expect(Object.keys(p).sort()).toEqual(['clientKey', 'contactOk', 'context', 'impact', 'message', 'trying', 'type']);
    expect([p.message, p.trying]).toEqual(['Filter by driver', undefined]);
  });

  test('describeIncluded tells the user what goes with it, in Spanish for drivers', () => {
    const cx = { screen: 'Billing › Needs work', params: { loadId: 'l_1', loadNumber: 'BW-11092' }, platform: 'web', lastError: null };
    expect(describeIncluded(cx)).toBe("We'll include: screen Billing › Needs work, load #BW-11092, your browser and app version");
    expect(describeIncluded({ ...cx, platform: 'android', lastError: { message: 'x', endpoint: '/a', status: 500, at: '' } }, { screenshot: true, signedIn: true }))
      .toBe("We'll include: screen Billing › Needs work, load #BW-11092, your name and company, your phone type and app version, the last error you saw, your screenshot");
    expect(describeIncluded({ screen: 'Driver › My loads', params: {}, platform: 'ios', lastError: null }, { lang: 'es' })).toBe('Incluiremos: pantalla Driver › My loads, el tipo de teléfono y la versión de la app');
    expect(ft('Blocks my work', 'es')).toBe('No me deja trabajar');
    expect(ft('Blocks my work', 'en')).toBe('Blocks my work');
  });
});
