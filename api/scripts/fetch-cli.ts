// Installs the HaulBook Docs / HaulBook PDF command-line tools into bin/ at build time (Linux x86_64).
// They fill Word templates into PDFs (invoice, statement, packet cover) and combine PDFs. Without them the
// API uses its built-in pdf-lib pages, so this never fails the build.
//
// Reads the private Railway bucket "haulbook-editors" through Railway variable references (EDITORS_S3_*).
// Each file is checked against the SHA-256 in editors.lock.json. The API finds bin/<name> on its own
// (DOCS_CLI_PATH / PDF_CLI_PATH still win when set).
import { S3Client } from 'bun';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import lock from '../editors.lock.json';

const say = (m: string) => console.log(`[editors-cli] ${m}`);
const env = (k: string) => (Bun.env[k] ?? '').trim();
const bin = join(import.meta.dir, '..', 'bin');

async function main() {
  const endpoint = env('EDITORS_S3_ENDPOINT'), bucket = env('EDITORS_S3_BUCKET');
  const accessKeyId = env('EDITORS_S3_ACCESS_KEY_ID'), secretAccessKey = env('EDITORS_S3_SECRET_ACCESS_KEY');
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return say('the haulbook-editors bucket is not linked to this service (EDITORS_S3_*), so the command-line tools are not installed.');
  if (process.platform !== 'linux' || process.arch !== 'x64') return say(`built for Linux x64 only (this is ${process.platform}/${process.arch}); skipped.`);
  const s3 = new S3Client({ endpoint, bucket, region: env('EDITORS_S3_REGION') || 'auto', accessKeyId, secretAccessKey });
  mkdirSync(bin, { recursive: true });
  for (const c of lock.cli) {
    const gz = Buffer.from(await s3.file(`${lock.prefix}${c.file}`).arrayBuffer());
    const sum = createHash('sha256').update(gz).digest('hex');
    if (sum !== c.sha256) throw new Error(`${c.file}: checksum does not match editors.lock.json`);
    const tmp = join(bin, `.${c.name}.tmp`);
    writeFileSync(tmp, gunzipSync(gz));
    chmodSync(tmp, 0o755);
    renameSync(tmp, join(bin, c.name));
    say(`${c.name}: checksum ok`);
  }
}

main().catch((e) => say(`not installed: ${(e as Error).message}`));
