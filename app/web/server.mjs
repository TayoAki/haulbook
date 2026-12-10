// Serves the web build of HaulBook (dist/, from `npx expo export -p web`). No dependencies.
// Unknown paths fall back to index.html so app routes like /home and /inbox work on refresh.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'dist');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.svg': 'image/svg+xml' };

createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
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
}).listen(Number(process.env.PORT) || 8080, () => console.log('HaulBook web on', process.env.PORT || 8080));
