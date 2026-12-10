// Upload a local folder into storage under a prefix (S3 bucket if S3_* env is set, otherwise Postgres).
//   bun scripts/upload.ts demo-assets demo
//   bun scripts/upload.ts ../haulbook/dist web
import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { guessType, putFile } from '../src/storage';

const [dir, prefix] = Bun.argv.slice(2);
if (!dir || !prefix) throw new Error('usage: bun scripts/upload.ts <dir> <prefix>');
const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
let n = 0;
for (const f of files) {
  const full = join(f.parentPath, f.name);
  const key = `${prefix}/${relative(dir, full).split('\\').join('/')}`;
  await putFile(key, new Uint8Array(await Bun.file(full).arrayBuffer()), guessType(key));
  n++;
}
console.log(`uploaded ${n} files to ${prefix}/`);
process.exit(0);
