// HTTP for plan 13 (ELD and telematics). Registered from routes.ts:
//   registerTelematicsPublic(api)  the OAuth callback (no session: the vendor redirects the browser here)
//   registerTelematics(app)        signed-in office routes, all gated by the 'eld' plan feature
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { sql } from './db';
import { escapeHtml } from './outbound';
import { requireAnyFeature, requireFeature } from './plans';
import { OAuthError } from './oauth';
import {
  EldError, LABEL, activePositions, applyMatches, connectGeotab, connectUrl, disconnect, finishConnect, hoursLeft,
  jurisdictionMiles, loadView, markIftaFiled, overview, sync, type Provider,
} from './telematics';
import { isProvider } from './telematics-adapters';

const isDay = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

function provider(p: string | undefined): Provider {
  if (!isProvider(p)) throw new EldError(404, 'Unknown ELD provider.');
  return p;
}

const page = (title: string, body = 'You can close this window and go back to HaulBook.') =>
  `<!doctype html><meta name=viewport content="width=device-width"><body style="font:17px system-ui;padding:40px;text-align:center"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p></body>`;

export function registerTelematicsPublic(api: Hono<Env>) {
  /** Samsara / Motive send the office back here after they approve HaulBook. */
  api.get('/integrations/eld/:provider/callback', async (c) => {
    const p = c.req.param('provider');
    if (!isProvider(p)) return c.html(page('Unknown ELD provider'), 404);
    if (c.req.query('error')) return c.html(page(`${LABEL[p]} was not connected`, 'The connection was cancelled. You can try again from Settings.'), 400);
    try {
      await finishConnect(p, c.req.query('state') ?? '', c.req.query('code') ?? '');
      return c.html(page(`${LABEL[p]} is connected`));
    } catch (e) {
      if (!(e instanceof EldError) && !(e instanceof OAuthError)) console.error(e);
      return c.html(page(`${LABEL[p]} connection failed`, e instanceof EldError ? e.message : 'Try again from Settings.'), 400);
    }
  });
}

export function registerTelematics(app: Hono<Env>) {
  // tracking = true: connecting and matching (positions for the Track plan's truck map), allowed with truck_tracking too.
  const office = async (c: any, tracking = false) => {
    const cid = c.get('session').companyId as string;
    if (tracking) await requireAnyFeature(cid, ['eld', 'truck_tracking']);
    else await requireFeature(cid, 'eld');
    return cid;
  };
  const settingsOf = async (cid: string) => {
    const [co] = await sql`select settings from companies where id = ${cid}`;
    return (typeof co?.settings === 'string' ? JSON.parse(co.settings) : co?.settings) ?? {};
  };

  /** Settings → Integrations → ELD: providers, connection state, vendor vehicles and drivers with suggested matches. */
  app.get('/eld', officeOnly, async (c) => {
    const cid = await office(c, true);
    return c.json(await overview(cid, await settingsOf(cid)));
  });

  app.get('/eld/connect/:provider', officeOnly, async (c) => {
    const cid = await office(c, true);
    return c.json({ url: connectUrl(cid, provider(c.req.param('provider'))) });
  });

  app.post('/eld/geotab', officeOnly, async (c) => {
    const cid = await office(c, true);
    await connectGeotab(cid, await c.req.json<any>());
    return c.json(await overview(cid, await settingsOf(cid)));
  });

  app.post('/eld/disconnect/:provider', officeOnly, async (c) => {
    const cid = await office(c, true);
    const b = await c.req.json<any>().catch(() => ({}));
    await disconnect(cid, provider(c.req.param('provider')), !!b?.deleteData);
    return c.json(await overview(cid, await settingsOf(cid)));
  });

  app.post('/eld/match', officeOnly, async (c) => {
    const cid = await office(c, true);
    await applyMatches(cid, await c.req.json<any>());
    return c.json(await overview(cid, await settingsOf(cid)));
  });

  /** "Sync now": lists, positions and IFTA, whatever the schedule says. */
  app.post('/eld/sync', officeOnly, async (c) => {
    const cid = await office(c, true);
    return c.json(await sync(cid, { full: true }));
  });

  /** Today: last seen position of the truck on each active load. */
  app.get('/eld/positions', officeOnly, async (c) => c.json({ positions: await activePositions(await office(c, true)) }));

  app.get('/loads/:id/eld', officeOnly, async (c) => c.json(await loadView(await office(c), c.req.param('id')!)));

  /** Driver picker: hours left for matched drivers. Errors hide the hours; they never block assigning. */
  app.get('/eld/hours', officeOnly, async (c) => {
    const cid = await office(c);
    const ids = (c.req.query('driverIds') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return c.json(await hoursLeft(cid, ids.length ? ids : undefined));
  });

  /** IFTA miles by jurisdiction for a truck (plan 12 reads the same rows through jurisdictionMiles). */
  app.get('/eld/ifta', officeOnly, async (c) => {
    const cid = await office(c);
    const truckId = c.req.query('truckId'), from = c.req.query('from'), to = c.req.query('to');
    if (!truckId || !isDay(from) || !isDay(to)) throw new EldError(422, 'truckId, from and to (YYYY-MM-DD) are required.');
    return c.json({ truckId, from, to, rows: await jurisdictionMiles(cid, truckId, from!, to!) });
  });

  /** Plan 12 marks a quarter filed: its rows are then kept 4 years from the filing date. */
  app.post('/eld/ifta/filed', officeOnly, async (c) => {
    const cid = await office(c);
    const b = await c.req.json<any>();
    if (!isDay(b.from) || !isDay(b.to)) throw new EldError(422, 'from and to (YYYY-MM-DD) are required.');
    return c.json(await markIftaFiled(cid, b.from, b.to, b.filedAt && isDay(String(b.filedAt).slice(0, 10)) ? new Date(b.filedAt) : new Date()));
  });
}

/** For routes.ts onError. */
export const telematicsErrorStatus = (err: unknown) => (err instanceof EldError ? err.status : err instanceof OAuthError ? 502 : null);
