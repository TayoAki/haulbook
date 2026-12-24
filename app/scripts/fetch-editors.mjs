// Installs the HaulBook Docs and HaulBook PDF web editors into web/editors/ at build time.
//
// The built files live in the private Railway bucket "haulbook-editors" (prefix editors/). This service reads
// it through Railway variable references (EDITORS_S3_*), so no secret is copied anywhere. Every file is checked
// against the SHA-256 in editors.lock.json before it is unpacked.
//
// Never fails the build: if the bucket isn't set up or a download fails, it says why and the app still deploys
// (the editors then show "not installed").
import { Buffer } from 'node:buffer';
import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lock = JSON.parse(readFileSync(join(here, '..', 'editors.lock.json'), 'utf8'));
const out = join(here, '..', 'web', 'editors');
const env = (k) => (process.env[k] ?? '').trim();
const cfg = { endpoint: env('EDITORS_S3_ENDPOINT'), bucket: env('EDITORS_S3_BUCKET'), region: env('EDITORS_S3_REGION') || 'auto', key: env('EDITORS_S3_ACCESS_KEY_ID'), secret: env('EDITORS_S3_SECRET_ACCESS_KEY') };
const say = (m) => console.log(`[editors] ${m}`);

const sha = (b) => createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();

// Plain AWS Signature V4 GET (virtual-host style), enough for one private object.
async function getObject(key) {
  const host = `${cfg.bucket}.${new URL(cfg.endpoint).host}`;
  const path = '/' + key.split('/').map(encodeURIComponent).join('/');
  const now = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = now.slice(0, 8);
  const payload = 'UNSIGNED-PAYLOAD';
  const canonical = ['GET', path, '', `host:${host}`, `x-amz-content-sha256:${payload}`, `x-amz-date:${now}`, '', 'host;x-amz-content-sha256;x-amz-date', payload].join('\n');
  const scope = `${day}/${cfg.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', now, scope, sha(canonical)].join('\n');
  const kSig = hmac(hmac(hmac(hmac(`AWS4${cfg.secret}`, day), cfg.region), 's3'), 'aws4_request');
  const auth = `AWS4-HMAC-SHA256 Credential=${cfg.key}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${createHmac('sha256', kSig).update(toSign).digest('hex')}`;
  const res = await fetch(`https://${host}${path}`, { headers: { authorization: auth, 'x-amz-date': now, 'x-amz-content-sha256': payload } });
  if (!res.ok) throw new Error(`${key}: storage answered ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  if (!cfg.endpoint || !cfg.bucket || !cfg.key || !cfg.secret) {
    say('the haulbook-editors bucket is not linked to this service (EDITORS_S3_*), so the editors are not installed.');
    return;
  }
  const staging = mkdtempSync(join(tmpdir(), 'hb-editors-'));
  try {
    for (const item of lock.web) {
      const bytes = await getObject(`${lock.prefix}${item.file}`);
      if (sha(bytes) !== item.sha256) throw new Error(`${item.file}: checksum does not match editors.lock.json`);
      const tgz = join(staging, item.file);
      writeFileSync(tgz, bytes);
      execFileSync('tar', ['-xzf', tgz, '-C', staging, '--no-same-owner'], { stdio: 'inherit' });
      if (!existsSync(join(staging, item.dir, 'index.html'))) throw new Error(`${item.file}: no ${item.dir}/index.html inside`);
      say(`${item.dir}: ${(bytes.length / 1048576).toFixed(1)} MB, checksum ok`);
    }
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    for (const item of lock.web) renameSync(join(staging, item.dir), join(out, item.dir));
    say(`installed in ${out}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

main().catch((e) => say(`not installed: ${e.message}`));
