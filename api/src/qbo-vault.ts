import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

/**
 * Token vault for QuickBooks: AES-256-GCM with a key from QBO_TOKEN_KEY. The key id is stored next to the cipher
 * text, so the key can rotate: set the new key in QBO_TOKEN_KEY and the old one in QBO_TOKEN_KEY_PREVIOUS; rows are
 * re-encrypted with the new key on boot. The company id is bound in as associated data, so a cipher text copied to
 * another company's row does not decrypt.
 */
export interface Key { id: string; key: Buffer; realmKey: Buffer }

export function makeKey(secret: string): Key {
  return {
    id: createHash('sha256').update(`hb-qbo-key-id:${secret}`).digest('hex').slice(0, 12),
    key: createHash('sha256').update(`hb-qbo-enc:${secret}`).digest(),
    realmKey: createHash('sha256').update(`hb-qbo-realm:${secret}`).digest(),
  };
}

export function keyring(current: string, previous: string) {
  const cur = current.length >= 32 ? makeKey(current) : null;
  const old = previous.split(',').map((s) => s.trim()).filter((s) => s.length >= 32).map(makeKey);
  return { current: cur, all: [cur, ...old].filter(Boolean) as Key[] };
}

export function encrypt(k: Key, aad: string, plain: unknown) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k.key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(JSON.stringify(plain), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function decrypt<T>(k: Key, aad: string, cipher: string): T {
  const b = Buffer.from(cipher, 'base64');
  const d = createDecipheriv('aes-256-gcm', k.key, b.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')) as T;
}

/** Keyed hash of the realm id, so webhooks can find the company without storing the realm id readable. */
export const realmHash = (k: Key, realmId: string) => createHmac('sha256', k.realmKey).update(realmId).digest('base64url');
