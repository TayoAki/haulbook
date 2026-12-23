// Serves the web build of HaulBook (dist/, from `npx expo export -p web`). No dependencies.
// Unknown paths fall back to index.html so app routes like /home and /inbox work on refresh.
// /editors/docs/ and /editors/pdf/ serve HaulBook Docs and HaulBook PDF (same origin as the app, which their
// postMessage bridge requires) from EDITORS_DIR (default: web/editors next to this file, if it exists).
// Install them with scripts/fetch-editors.sh; they are not in git (about 140 MB).
import { createServer } from 'node:http';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = join(here, '..', 'dist');
const defaultEditors = join(here, 'editors');
const editorsDir = process.env.EDITORS_DIR ? resolve(process.env.EDITORS_DIR) : existsSync(defaultEditors) ? defaultEditors : '';
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
};
const EDITOR_APPS = { docs: 'HaulBook Docs', pdf: 'HaulBook PDF' };

/**
 * Sent with every answer. Browsers are told not to guess file types, to keep to https, and to send other sites only
 * this site's name (never the page address). Only HaulBook itself may show these pages in a frame (it frames its own
 * editors), which stops another site from laying an invisible copy of the app under a visitor's clicks.
 */
const SAFE = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-frame-options': 'SAMEORIGIN',
};
/** The app's own pages also refuse plugins and forms that post elsewhere. The editors under /editors/ keep their own rules. */
const APP_POLICY = "frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'";

function notInstalled(res, app) {
  const name = EDITOR_APPS[app] ?? 'The editors';
  res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-editors': 'not-installed' }).end(
    `<!doctype html><meta charset="utf-8"><title>${name} is not installed</title><body style="font:15px system-ui;margin:0;display:grid;place-items:center;height:100vh;background:#f7f6f3;color:#16181d"><div style="max-width:420px;text-align:center"><h1 style="font-size:20px">${name} is not installed on this server</h1><p style="color:#6b7280">The office web app works without it. To turn it on, run <code>scripts/fetch-editors.sh</code> on the web server (or set EDITORS_DIR) and restart.</p></div>`,
  );
}

/** /editors/<app>/<path>: hashed assets cached for a year, index.html and the OCR models revalidated. */
async function serveEditor(req, res, path) {
  const m = /^\/editors\/(docs|pdf)(\/.*)?$/.exec(path);
  if (!m) return notInstalled(res, null);
  const [, app, rest] = m;
  // Relative asset URLs in index.html need the trailing slash.
  if (!rest) return res.writeHead(301, { location: `/editors/${app}/${new URL(req.url, 'http://x').search}` }).end();
  if (!editorsDir) return notInstalled(res, app);
  const base = join(editorsDir, app);
  const file = resolve(base, `.${rest.endsWith('/') ? `${rest}index.html` : rest}`);
  if (file !== base && !file.startsWith(base + sep)) return res.writeHead(404).end('Not found');
  let st;
  try {
    st = await stat(file);
    if (!st.isFile()) throw new Error();
  } catch {
    if (!existsSync(join(base, 'index.html'))) return notInstalled(res, app);
    return res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
  }
  const ext = extname(file);
  const name = file.slice(file.lastIndexOf(sep) + 1);
  const hashed = /-[0-9a-f]{16}(_bg|_loader)?\.(wasm|js|ico)$/.test(name);
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers = {
    'content-type': types[ext] ?? 'application/octet-stream',
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    etag,
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    vary: 'accept-encoding',
  };
  if (!hashed && req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end();
  // Pre-compressed copies (fetch-editors.sh --compress writes .br / .gz beside the big files).
  const accept = String(req.headers['accept-encoding'] ?? '');
  for (const [enc, suffix] of [['br', '.br'], ['gzip', '.gz']]) {
    if (!accept.includes(enc)) continue;
    const z = await stat(file + suffix).catch(() => null);
    if (!z?.isFile()) continue;
    res.writeHead(200, { ...headers, 'content-encoding': enc, 'content-length': z.size });
    if (req.method === 'HEAD') return res.end();
    return createReadStream(file + suffix).pipe(res);
  }
  res.writeHead(200, { ...headers, 'content-length': st.size });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
}

createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SAFE)) res.setHeader(k, v);
  let rawPath;
  try {
    rawPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    return res.writeHead(400).end('Bad request');
  }
  if (rawPath === '/editors' || rawPath.startsWith('/editors/')) return serveEditor(req, res, rawPath).catch(() => res.writeHead(500).end('Error'));
  res.setHeader('content-security-policy', APP_POLICY);
  const path = normalize(rawPath).replace(/^(\.\.[/\\])+/, '');
  let file = join(root, path);
  const isAsset = extname(path) !== '';
  try {
    if (!(await stat(file)).isFile()) throw new Error();
  } catch {
    if (isAsset) return res.writeHead(404).end('Not found');
    file = join(root, 'index.html');
  }
  const immutable = path.startsWith('/_expo/') || path.startsWith('/assets/');
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache' });
  res.end(await readFile(file));
}).listen(Number(process.env.PORT) || 8080, () => console.log('HaulBook web on', process.env.PORT || 8080, editorsDir ? `(editors from ${editorsDir})` : '(editors not installed)'));
