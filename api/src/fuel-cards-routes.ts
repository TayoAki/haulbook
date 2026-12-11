// HTTP for plan 16 (fuel cards). Registered from routes.ts: registerFuelCards(app) (signed in) and
// registerFuelCardsPublic(api) (AtoB webhook). Office pages are gated by the 'fuel_cards' plan feature.
import type { Context, Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { accOut } from './data';
import { id, row } from './db';
import {
  CardError, CARD_PROVIDERS, PROVIDER_LABEL, addCard, billAsExtra, confirmImport, deleteImport, fuelCardMatches, fuelForLoad, importStatement,
  listCards, listImports, myCardFuel, patchCard, purchasesFor, stateSummary, stateSummaryCsv, unlinked,
} from './fuel-cards';
import { acceptWebhook, connectFeed, disconnectFeed, feeds } from './fuel-feeds';
import { requireFeature } from './plans';
import { fileUrl, putFile } from './storage';

export function registerFuelCards(app: Hono<Env>) {
  const office = async (c: Context<Env>) => {
    const cid = c.get('session').companyId;
    await requireFeature(cid, 'fuel_cards');
    return cid;
  };

  /** Settings → Fuel cards: cards, card companies, unlinked cards, live feeds. */
  app.get('/fuel-cards', officeOnly, async (c) => {
    const cid = await office(c);
    return c.json({
      providers: CARD_PROVIDERS.map((p) => ({ key: p, label: PROVIDER_LABEL[p] })),
      cards: await listCards(cid), unlinked: await unlinked(cid), feeds: await feeds(cid),
    });
  });
  app.post('/fuel-cards', officeOnly, async (c) => c.json(await addCard(await office(c), await c.req.json<any>()), 201));
  app.patch('/fuel-cards/:id', officeOnly, async (c) => c.json(await patchCard(await office(c), c.req.param('id')!, await c.req.json<any>())));

  /** Statement import: { csv, provider, filename?, mapping? } -> preview with a batchId; nothing saved yet. */
  app.post('/fuel-cards/imports', officeOnly, async (c) => {
    const cid = await office(c);
    const r = await importStatement(cid, await c.req.json<any>(), c.get('session').userId);
    return c.json(r, r.batchId ? 200 : 422);
  });
  app.get('/fuel-cards/imports', officeOnly, async (c) => c.json({ imports: await listImports(await office(c)) }));
  app.post('/fuel-cards/imports/:id/confirm', officeOnly, async (c) => c.json(await confirmImport(await office(c), c.req.param('id')!, c.get('session').userId)));
  app.delete('/fuel-cards/imports/:id', officeOnly, async (c) => c.json(await deleteImport(await office(c), c.req.param('id')!)));

  /** Purchases (?driverId, ?loadId, ?from, ?to, ?card=1 for card lines only). */
  app.get('/fuel-cards/purchases', officeOnly, async (c) => {
    const cid = await office(c);
    const q = (k: string) => c.req.query(k) || undefined;
    return c.json({ purchases: await purchasesFor(cid, { driverId: q('driverId'), loadId: q('loadId'), from: q('from'), to: q('to'), cardOnly: c.req.query('card') === '1' }) });
  });
  /** A card purchase billed to the broker as a fuel extra (not paid to the driver): { loadId? }. */
  app.post('/fuel-cards/purchases/:id/bill', officeOnly, async (c) => {
    const cid = await office(c);
    await requireFeature(cid, 'extra_charges');
    const a = await billAsExtra(cid, c.req.param('id')!, await c.req.json<any>().catch(() => ({})));
    return c.json(accOut(row(a)), 201);
  });

  /** Fuel on a load and the rate after fuel. */
  app.get('/loads/:id/fuel', officeOnly, async (c) => c.json(await fuelForLoad(await office(c), c.req.param('id')!)));
  /** "Already on the fuel card" for a driver's fuel extra. */
  app.get('/accessorials/:id/fuel-card', officeOnly, async (c) => c.json(await fuelCardMatches(await office(c), c.req.param('id')!)));

  /** IFTA: taxable card fuel per state for a quarter (?csv=1 gives a download link). */
  app.get('/fuel-cards/summary/:quarter', officeOnly, async (c) => {
    const cid = await office(c);
    const s = await stateSummary(cid, c.req.param('quarter')!);
    if (c.req.query('csv') !== '1') return c.json(s);
    const key = `${cid}/fuel-cards/${id('x')}-fuel-by-state-${s.quarter}.csv`;
    await putFile(key, new TextEncoder().encode(stateSummaryCsv(s)), 'text/csv');
    return c.json({ url: fileUrl(key, 3600), name: `fuel-by-state-${s.quarter}.csv` });
  });

  /** Live feeds: connect with the AtoB account ID, or disconnect. */
  app.post('/fuel-cards/feeds/:provider', officeOnly, async (c) => c.json(await connectFeed(await office(c), c.req.param('provider'), await c.req.json<any>().catch(() => ({})))));
  app.delete('/fuel-cards/feeds/:provider', officeOnly, async (c) => c.json({ feeds: await disconnectFeed(await office(c), c.req.param('provider')) }));

  /** Driver: own card fuel taken off pay (last 60 days). Company drivers get an empty list. */
  app.get('/fuel-cards/mine', async (c) => {
    const s = c.get('session');
    if (s.role !== 'driver') throw new CardError(403, 'Drivers only.');
    return c.json({ purchases: await myCardFuel(s.companyId, s.userId) });
  });
}

export function registerFuelCardsPublic(api: Hono<any>) {
  api.post('/integrations/fuel-cards/:provider/webhook', async (c) => {
    const r = await acceptWebhook(c.req.param('provider')!, await c.req.text(), (n) => c.req.header(n));
    return c.json(r.body, r.status);
  });
}
