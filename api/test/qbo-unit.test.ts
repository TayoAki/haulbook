// QuickBooks pieces that depend on server settings the shared test server can't switch: the token vault without a
// key or after a key change, and the production beta gate.
import { describe, expect, test } from 'bun:test';
import { decrypt, encrypt, keyring, realmHash } from '../src/qbo-vault';
import { access, plainFault } from '../src/qbo';

describe('token vault', () => {
  test('no key (or a short one): nothing to encrypt with, so Connect stays off', () => {
    expect(keyring('', '').current).toBeNull();
    expect(keyring('too-short', '').current).toBeNull();
    expect(access({ configured: false, betaOnly: false, companyBeta: true })).toBe('not_configured');
  });

  test('encrypts per company; a rotated key still opens old rows', () => {
    const old = keyring('old-key-0123456789abcdef0123456789abcdef', '').current!;
    const ring = keyring('new-key-0123456789abcdef0123456789abcdef', 'old-key-0123456789abcdef0123456789abcdef');
    const c = encrypt(old, 'co_1', { refreshToken: 'rt-secret' });
    expect(c).not.toContain('rt-secret');
    const k = ring.all.find((x) => x.id === old.id)!;
    expect(decrypt<any>(k, 'co_1', c).refreshToken).toBe('rt-secret');
    expect(() => decrypt(k, 'co_2', c)).toThrow(); // copied to another company's row: refused
    expect(ring.current!.id).not.toBe(old.id);
    expect(realmHash(old, '123')).not.toBe(realmHash(ring.current!, '123'));
  });
});

describe('production beta gate', () => {
  test('beta-only: companies without the flag see "coming soon"; flagged ones can connect', () => {
    expect(access({ configured: true, betaOnly: true, companyBeta: false })).toBe('coming_soon');
    expect(access({ configured: true, betaOnly: true, companyBeta: true })).toBe('ok');
    expect(access({ configured: true, betaOnly: false, companyBeta: false })).toBe('ok');
  });
});

describe('Intuit faults in plain words', () => {
  test('common faults', () => {
    expect(plainFault(400, '6240', 'Duplicate Name Exists Error', '')).toContain('already in QuickBooks');
    expect(plainFault(400, '6210', 'Account Period Closed', '')).toContain('books are closed');
    expect(plainFault(400, '2500', 'Invalid Reference Id', 'Invalid Reference Id : Accounts element id 9 not found')).toContain('Pick them again in Settings');
    expect(plainFault(503, '', '', '')).toContain('not answering');
  });
});
