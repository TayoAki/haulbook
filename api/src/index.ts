import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { migrate } from './db';
import { env } from './env';
import { api } from './routes';
import { ensureDemo } from './demo';
import { keepServing } from './guard';
import { ensureCatalog } from './plans';
import { getFile } from './storage';
import { migrateVault } from './qbo';
import { setBrokerAuthority } from './brokerAuthority';
import { fmcsaAuthorityLookup } from './fmcsa';
import { sealPlainRows } from './secrets';
import { registerTrackingPages } from './tracking';
import { registerTruckLinkPages } from './truck-map';

if (!env.databaseUrl || !env.jwtSecret) {
  console.error('DATABASE_URL and JWT_SECRET must be set.');
  process.exit(1);
}

// Collections (plan 09) looks up broker authority through plan 15's FMCSA client (same cache, same webKey).
setBrokerAuthority(fmcsaAuthorityLookup);

await migrate();
const sealed = await sealPlainRows();
if (sealed) console.log(`Sealed secrets on ${sealed} integration rows.`);
await ensureDemo();
await ensureCatalog();
// QuickBooks tokens left readable (or under an old key) are encrypted with QBO_TOKEN_KEY.
await migrateVault().catch((e) => console.error('QuickBooks vault migration failed', e));

const app = new Hono();
// Public tracking links (/t/<token>) are kept out of the request log: the path is the secret.
const log = logger();
app.use('*', (c, next) => (c.req.path.startsWith('/t/') || c.req.path.startsWith('/tt/') ? next() : log(c, next)));
// The mobile app sends no Origin; the web build of the app does.
app.use('/v1/*', cors({ origin: '*', allowHeaders: ['authorization', 'content-type', 'idempotency-key'], allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] }));
app.route('/v1', api);
// Plan 08: the broker's tracking page, served by the API (no app bundle).
registerTrackingPages(app);
// Track plan: per-truck tracking links (/tt/<token>).
registerTruckLinkPages(app);

// The web build of the app is served from storage under web/ (uploaded by scripts/upload-web.ts).
// Unknown paths fall back to index.html so app routes like /home work on refresh.
app.get('*', async (c) => {
  const path = decodeURIComponent(new URL(c.req.url).pathname).replace(/^\/+/, '') || 'index.html';
  if (path.includes('..')) return c.text('Not found', 404);
  const isAsset = /\.[a-z0-9]+$/i.test(path);
  const f = (await getFile(`web/${path}`)) ?? (isAsset ? null : await getFile('web/index.html'));
  if (!f) return path === 'index.html' ? c.text('HaulBook API') : c.text('Not found', 404);
  const type = path.endsWith('.js') ? 'application/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.ttf') ? 'font/ttf' : path.endsWith('.ico') ? 'image/x-icon' : path.endsWith('.json') ? 'application/json' : isAsset ? f.contentType : 'text/html; charset=utf-8';
  const cache = path.startsWith('_expo/') || path.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
  return new Response(f.data, { headers: { 'content-type': type, 'cache-control': cache } });
});

const server = Bun.serve({ port: env.port, fetch: app.fetch, maxRequestBodySize: 80 * 1024 * 1024 });
console.log(`HaulBook API on :${server.port}`);
// From here on, an error that escapes every route is logged and the server keeps answering (guard.ts).
keepServing();
