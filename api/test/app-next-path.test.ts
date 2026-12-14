// The app's "sign in, then open the page you asked for" rules (app/src/lib/nextPath.ts): which pages need a sign-in,
// which tab the sign-in page shows first, and where each role lands after signing in. No server needed:
// `bun test test/app-next-path.test.ts`.
import { describe, expect, test } from 'bun:test';
import { isPublicPath, roleForPath, safeNext, signInHref } from '../../app/src/lib/nextPath';

describe('pages that need a sign-in', () => {
  test('only the sign-in page and company setup are open to everyone', () => {
    for (const p of ['/', '/setup', '/setup/', '/?next=/broker/b1']) expect(isPublicPath(p)).toBe(true);
    for (const p of ['/home', '/broker/b1', '/driver-pay/d1', '/fuel', '/trips', '/load/new', '/setup-extra']) expect(isPublicPath(p)).toBe(false);
  });

  test('a signed-out visit remembers the page, query included', () => {
    expect(signInHref('/broker/b1')).toEqual({ pathname: '/', params: { next: '/broker/b1' } });
    expect(signInHref('/statement/s1?from=push')).toEqual({ pathname: '/', params: { next: '/statement/s1?from=push' } });
    expect(signInHref('/')).toBe('/');
    expect(signInHref('/setup')).toBe('/');
  });

  test('driver pages open the sign-in page on the Driver tab', () => {
    for (const p of ['/trips', '/pay', '/trip/l1', '/scan/l1?type=pod', '/report/l1', '/fuel', '/location', '/visit/l1', '/esign/l1']) expect(roleForPath(p)).toBe('driver');
    for (const p of ['/home', '/broker/b1', '/driver-pay/d1', '/statement/s1', '/feedback', '/fuel-cards', '/payroll', '/trips-report']) expect(roleForPath(p)).toBe('office');
  });
});

describe('where you land after signing in', () => {
  test('office staff go back to the office page they opened', () => {
    for (const p of ['/broker/b1', '/driver-pay/d1', '/load/l1', '/invoice/l1', '/billing', '/statement/s1', '/feedback', '/fuel-cards', '/load/l1?tab=docs'])
      expect(safeNext(p, 'office')).toBe(p);
  });

  test('drivers go back to driver pages and shared pages', () => {
    for (const p of ['/trips', '/pay', '/trip/l1', '/scan/l1?type=pod', '/report/l1', '/fuel', '/statement/s1', '/feedback'])
      expect(safeNext(p, 'driver')).toBe(p);
  });

  test('a page for the other role goes to your own home instead', () => {
    for (const p of ['/home', '/broker/b1', '/driver-pay/d1', '/billing', '/fuel-cards']) expect(safeNext(p, 'driver')).toBeNull();
    for (const p of ['/trips', '/pay', '/trip/l1', '/scan/l1', '/fuel', '/location']) expect(safeNext(p, 'office')).toBeNull();
  });

  test('never another site, never the sign-in pages, nothing odd', () => {
    for (const p of ['https://evil.example/x', '//evil.example/x', '/\\evil.example', 'javascript:alert(1)', 'home', '/load/l1 x', '/', '/setup', '', undefined, null, 42])
      expect(safeNext(p, 'office')).toBeNull();
    expect(safeNext('/x?u=https://a.example', 'office')).toBeNull();
  });

  test('a repeated query value uses the first', () => {
    expect(safeNext(['/broker/b1', '/home'], 'office')).toBe('/broker/b1');
  });
});
