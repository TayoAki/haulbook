// Installs the HaulBook Docs and HaulBook PDF web editors into web/editors/ at build time.
//
// The built files live on the `dist` branch of the private repos TayoAki/haulbook-docs and TayoAki/haulbook-pdf.
// Downloading needs EDITORS_GITHUB_TOKEN: a fine-grained GitHub token with read-only "Contents" access to those
// two repos. Every file is checked against the SHA-256 in editors.lock.json before it is unpacked.
//
// Never fails the build: without a token, or if a download fails, it says why and the app still deploys
// (the editors then show "not installed").
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lock = JSON.parse(readFileSync(join(here, '..', 'editors.lock.json'), 'utf8'));
const out = join(here, '..', 'web', 'editors');
const token = (process.env.EDITORS_GITHUB_TOKEN ?? '').trim();

const say = (m) => console.log(`[editors] ${m}`);

async function download(repo, ref, path) {
  const url = `https://api.github.com/repos/${repo}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`;
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github.raw', 'user-agent': 'haulbook-build', 'x-github-api-version': '2022-11-28' },
  });
  if (!res.ok) throw new Error(`${repo}/${path}: GitHub answered ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  if (!token) {
    say('EDITORS_GITHUB_TOKEN is not set, so the editors are not installed. Add a read-only token to install them.');
    return;
  }
  const staging = mkdtempSync(join(tmpdir(), 'hb-editors-'));
  try {
    for (const item of lock.web) {
      const bytes = await download(item.repo, lock.ref, item.file);
      const sum = createHash('sha256').update(bytes).digest('hex');
      if (sum !== item.sha256) throw new Error(`${item.file}: checksum ${sum} does not match editors.lock.json`);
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

main().catch((e) => {
  say(`not installed: ${e.message}`);
});
