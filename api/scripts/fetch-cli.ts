// Installs the HaulBook Docs / HaulBook PDF command-line tools into bin/ at build time (Linux x86_64).
// They fill Word templates into PDFs (invoice, statement, packet cover) and combine PDFs. Without them the
// API uses its built-in pdf-lib pages, so this never fails the build.
//
// Needs EDITORS_GITHUB_TOKEN (read-only "Contents" on TayoAki/haulbook-docs and TayoAki/haulbook-pdf). Each file is
// checked against the SHA-256 in editors.lock.json. The API finds bin/<name> on its own (DOCS_CLI_PATH /
// PDF_CLI_PATH still win when set).
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import lock from '../editors.lock.json';

const say = (m: string) => console.log(`[editors-cli] ${m}`);
const token = (Bun.env.EDITORS_GITHUB_TOKEN ?? '').trim();
const bin = join(import.meta.dir, '..', 'bin');

async function main() {
  if (!token) return say('EDITORS_GITHUB_TOKEN is not set, so the command-line tools are not installed.');
  if (process.platform !== 'linux' || process.arch !== 'x64') return say(`built for Linux x64 only (this is ${process.platform}/${process.arch}); skipped.`);
  mkdirSync(bin, { recursive: true });
  for (const c of lock.cli) {
    const res = await fetch(`https://api.github.com/repos/${c.repo}/contents/${encodeURIComponent(c.file)}?ref=${lock.ref}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github.raw', 'user-agent': 'haulbook-build', 'x-github-api-version': '2022-11-28' },
    });
    if (!res.ok) throw new Error(`${c.repo}/${c.file}: GitHub answered ${res.status}`);
    const gz = Buffer.from(await res.arrayBuffer());
    const sum = createHash('sha256').update(gz).digest('hex');
    if (sum !== c.sha256) throw new Error(`${c.file}: checksum ${sum} does not match editors.lock.json`);
    const tmp = join(bin, `.${c.name}.tmp`);
    writeFileSync(tmp, gunzipSync(gz));
    chmodSync(tmp, 0o755);
    renameSync(tmp, join(bin, c.name));
    say(`${c.name}: checksum ok`);
  }
}

main().catch((e) => say(`not installed: ${(e as Error).message}`));
