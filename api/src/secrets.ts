// Integration secrets at rest (plan 13 ticket 01).
// Tokens and passwords in integrations.data are sealed with AES-256-GCM under INTEGRATIONS_KEY.
// Everything else in the row (sync cursors, status) stays readable.
// Without INTEGRATIONS_KEY, secrets are stored as before (plain JSON) and ELD connections stay off.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { sql } from './db';
import { env } from './env';

/**
 * Integration: ELD/telematics rows and the factor FTP login use this module. QuickBooks keeps plan 03's own encryption (QBO_TOKEN_KEY,
 * qbo-vault.ts), so its rows are never touched here (no double encryption).
 */
export const TELEMATICS_ROWS = ['samsara', 'motive', 'geotab'] as const;
/** Rows this module seals: the ELD connections and the factor's FTP login (its password). */
const SEALED_ROWS = [...TELEMATICS_ROWS, 'factor_ftp'] as const;
const ours = (provider: string) => (SEALED_ROWS as readonly string[]).includes(provider);

/** Fields that are always sealed when a key is set. */
export const SECRET_FIELDS = ['accessToken', 'refreshToken', 'password', 'sessionId'] as const;
const PREFIX = 'enc:v1:';

const key = () => (env.integrationsKey ? createHash('sha256').update(env.integrationsKey).digest() : null);
export const sealing = () => !!env.integrationsKey;

export function encrypt(plain: string) {
  const k = key();
  if (!k) throw new Error('INTEGRATIONS_KEY is not set.');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function decrypt(sealed: string) {
  const k = key();
  if (!k) throw new Error('INTEGRATIONS_KEY is not set, so saved integration secrets cannot be read.');
  const b = Buffer.from(sealed.slice(PREFIX.length), 'base64');
  const d = createDecipheriv('aes-256-gcm', k, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

const parse = (d: unknown) => (typeof d === 'string' ? JSON.parse(d) : d) as Record<string, any>;

/** Row data -> plain object (secrets opened). Works on plain rows from before encryption too. */
export function open(data: unknown): Record<string, any> {
  const d = { ...parse(data) };
  if (typeof d.sealed === 'string' && d.sealed.startsWith(PREFIX)) {
    Object.assign(d, JSON.parse(decrypt(d.sealed)));
    delete d.sealed;
  }
  return d;
}

/** Plain object -> row data, secrets sealed into one field when a key is set. */
export function seal(obj: Record<string, any>): Record<string, any> {
  if (!sealing()) return obj;
  const out: Record<string, any> = {};
  const secret: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if ((SECRET_FIELDS as readonly string[]).includes(k) && v !== undefined && v !== null) secret[k] = v;
    else out[k] = v;
  }
  if (Object.keys(secret).length) out.sealed = encrypt(JSON.stringify(secret));
  return out;
}

const hasPlainSecret = (d: Record<string, any>) => SECRET_FIELDS.some((k) => typeof d[k] === 'string' && d[k]);

export async function loadIntegration(companyId: string, provider: string): Promise<Record<string, any> | null> {
  const [r] = await sql`select data from integrations where "companyId" = ${companyId} and provider = ${provider}`;
  if (!r) return null;
  const raw = parse(r.data);
  const plain = open(raw);
  // A row saved before INTEGRATIONS_KEY was set: seal it now.
  if (sealing() && ours(provider) && hasPlainSecret(raw)) await saveIntegration(companyId, provider, plain);
  return plain;
}

export async function saveIntegration(companyId: string, provider: string, obj: Record<string, any>, db: any = sql) {
  if (!ours(provider)) throw new Error(`secrets.ts is for ELD connections and the factor FTP login, not ${provider}`);
  await db`insert into integrations ("companyId", provider, data) values (${companyId}, ${provider}, ${seal(obj)}::jsonb)
            on conflict ("companyId", provider) do update set data = excluded.data`;
}

/** Change some fields of a connection row without touching anything else (tokens saved by a refresh stay). */
export async function patchIntegration(companyId: string, provider: string, patch: Record<string, any>) {
  await sql.begin(async (tx) => {
    const [r] = await tx`select data from integrations where "companyId" = ${companyId} and provider = ${provider} for update`;
    if (!r) return;
    await saveIntegration(companyId, provider, { ...open(r.data), ...patch }, tx);
  });
}

/** Boot: seal plain secrets left in ELD and factor FTP rows from before they were sealed. Never QuickBooks rows. */
export async function sealPlainRows() {
  if (!sealing()) return 0;
  const all = await sql`select "companyId", provider, data from integrations where provider in ${sql([...SEALED_ROWS])}`;
  let n = 0;
  for (const r of all) {
    const raw = parse(r.data);
    if (!hasPlainSecret(raw)) continue;
    try {
      await saveIntegration(r.companyId, r.provider, open(raw));
      n++;
    } catch (e) {
      console.error('Sealing integration secrets failed', r.companyId, r.provider, e);
    }
  }
  return n;
}
