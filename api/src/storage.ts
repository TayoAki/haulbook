import { S3Client } from 'bun';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql } from './db';
import { env, has } from './env';

/** Files (scanned pages, receipts, packets) go to the S3 bucket when configured, otherwise into Postgres. */
const s3 = has.s3()
  ? new S3Client({
      endpoint: env.s3.endpoint,
      bucket: env.s3.bucket,
      region: env.s3.region,
      accessKeyId: env.s3.accessKeyId,
      secretAccessKey: env.s3.secretAccessKey,
    })
  : null;

export const storageKind = () => (s3 ? 's3' : 'postgres');

export async function putFile(key: string, data: Uint8Array, contentType: string) {
  if (s3) {
    await s3.write(key, data, { type: contentType });
  } else {
    await sql`insert into files (key, "contentType", data) values (${key}, ${contentType}, ${data})
              on conflict (key) do update set data = excluded.data, "contentType" = excluded."contentType"`;
  }
}

export async function getFile(key: string): Promise<{ data: Uint8Array; contentType: string } | null> {
  if (s3) {
    const f = s3.file(key);
    if (!(await f.exists())) return null;
    const data = new Uint8Array(await f.arrayBuffer());
    return { data, contentType: f.type || guessType(key) };
  }
  const [r] = await sql`select "contentType", data from files where key = ${key}`;
  if (!r) return null;
  return { data: new Uint8Array(r.data), contentType: r.contentType };
}

export function guessType(key: string) {
  if (key.endsWith('.pdf')) return 'application/pdf';
  if (key.endsWith('.png')) return 'image/png';
  if (key.endsWith('.webp')) return 'image/webp';
  if (key.endsWith('.html')) return 'text/html; charset=utf-8';
  if (key.endsWith('.js')) return 'application/javascript';
  if (key.endsWith('.css')) return 'text/css';
  if (key.endsWith('.ttf')) return 'font/ttf';
  if (key.endsWith('.json')) return 'application/json';
  if (key.endsWith('.ico')) return 'image/x-icon';
  return 'image/jpeg';
}

export function extFor(contentType: string) {
  if (contentType.includes('pdf')) return 'pdf';
  if (contentType.includes('png')) return 'png';
  if (contentType.includes('webp')) return 'webp';
  return 'jpg';
}

// Signed, expiring links so <Image> tags and PDF viewers can load files without an auth header.
const sign = (key: string, exp: number) => createHmac('sha256', env.jwtSecret).update(`${key}:${exp}`).digest('base64url');

export function fileUrl(key: string, ttlSeconds = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  return `${env.publicUrl}/v1/files/${encodeURIComponent(key)}?exp=${exp}&sig=${sign(key, exp)}`;
}

export function verifyFileSig(key: string, exp: string | undefined, sig: string | undefined) {
  if (!exp || !sig) return false;
  const e = Number(exp);
  if (!Number.isFinite(e) || e < Date.now() / 1000) return false;
  const a = Buffer.from(sign(key, e));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}
