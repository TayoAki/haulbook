// Puts the PDF page renderer (pdf.js by Mozilla, Apache-2.0) where the web app can load it:
// public/assets/pdfjs-<version>/. The web build copies public/ as it is, and /assets/ is cached for a year,
// so the folder name carries the version.
//
// The app never bundles pdf.js. It loads loader.mjs from that folder the first time someone opens a PDF, so
// pages without a PDF pay nothing for it. The version is pinned in package.json (and its checksum in
// package-lock.json); src/lib/pdf.ts names the same version and a test keeps the two in step.
//
// Never fails an install or a build: if the package is missing it says so, and PDFs then show an
// "Open the PDF" button instead of their pages.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', 'node_modules', 'pdfjs-dist');
const assets = join(here, '..', 'public', 'assets');
const say = (m) => console.log(`[pdfjs] ${m}`);

function main() {
  if (!existsSync(join(pkg, 'package.json'))) return say('pdfjs-dist is not installed, so PDF pages are not drawn in the app (the PDF still opens in a new tab).');
  const { version } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  const out = join(assets, `pdfjs-${version}`);
  mkdirSync(assets, { recursive: true });
  // Older copies would stay cached and unused.
  for (const name of readdirSync(assets)) if (/^pdfjs-/.test(name) && name !== `pdfjs-${version}`) rmSync(join(assets, name), { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) cpSync(join(pkg, 'legacy', 'build', f), join(out, f));
  // Fonts for PDFs that don't carry their own, image decoders for scans (JBIG2, JPEG 2000), colour profiles,
  // and character maps for East Asian text. Each is fetched only when a PDF needs it.
  for (const d of ['standard_fonts', 'wasm', 'iccs', 'cmaps']) if (existsSync(join(pkg, d))) cpSync(join(pkg, d), join(out, d), { recursive: true });
  cpSync(join(pkg, 'LICENSE'), join(out, 'LICENSE'));
  // A module the page can load with a plain <script type="module"> tag (no eval, no inline script).
  writeFileSync(join(out, 'loader.mjs'), [
    "import * as pdfjs from './pdf.min.mjs';",
    "pdfjs.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;",
    "globalThis.__haulbookPdfjs = { lib: pdfjs, base: new URL('./', import.meta.url).href };",
    "globalThis.dispatchEvent(new Event('haulbook-pdfjs'));",
    '',
  ].join('\n'));
  say(`${version} copied to public/assets/pdfjs-${version}/`);
}

try {
  main();
} catch (e) {
  say(`not copied: ${e instanceof Error ? e.message : e}`);
}
