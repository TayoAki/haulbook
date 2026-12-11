// HTTP for factor statement import (factor-import.ts). Registered from routes.ts with registerFactorImport(app).
// Office only, on plans with factor-ready packets.
import type { Context, Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import * as f from './factor-import';
import { requireFeature } from './plans';

export function registerFactorImport(app: Hono<Env>) {
  const office = async (c: Context<Env>) => {
    const cid = c.get('session').companyId;
    await requireFeature(cid, 'factor_packets');
    return cid;
  };
  const opts = (b: any) => ({
    pick: b?.pick && typeof b.pick === 'object' ? Object.fromEntries(Object.entries(b.pick).map(([k, v]) => [Number(k), String(v)])) : undefined,
    skip: Array.isArray(b?.skip) ? b.skip.map(Number).filter(Number.isFinite) : undefined,
  });

  /** Upload: { file: base64 (CSV or .xlsx) | csv: text, filename?, factor?, mapping? } -> preview; nothing changes yet. */
  app.post('/factor/imports', officeOnly, async (c) => c.json(await f.createImport(await office(c), await c.req.json<any>(), { userId: c.get('session').userId }), 201));
  /** History: every import with who uploaded / applied / undid it and when, and the file. Emailed statements wait here. */
  app.get('/factor/imports', officeOnly, async (c) => c.json({ imports: await f.listImports(await office(c)), fields: f.FIELDS.map((k) => ({ key: k, label: f.FIELD_LABELS[k] })) }));
  app.get('/factor/imports/:id', officeOnly, async (c) => c.json(await f.previewImport(await office(c), c.req.param('id')!)));
  /** Preview again with another column map / factor name, or with picks for rows that matched several invoices. */
  app.post('/factor/imports/:id/preview', officeOnly, async (c) => {
    const b = await c.req.json<any>().catch(() => ({}));
    return c.json(await f.previewImport(await office(c), c.req.param('id')!, { mapping: b.mapping, factor: b.factor, ...opts(b) }));
  });
  /** Apply: { pick?: { [line]: invoiceId }, skip?: [line] }. Safe to repeat. */
  app.post('/factor/imports/:id/apply', officeOnly, async (c) => {
    const b = await c.req.json<any>().catch(() => ({}));
    return c.json(await f.applyImport(await office(c), c.req.param('id')!, c.get('session').userId, opts(b)));
  });
  app.post('/factor/imports/:id/undo', officeOnly, async (c) => c.json(await f.undoImport(await office(c), c.req.param('id')!, c.get('session').userId)));
  app.get('/factor/problems', officeOnly, async (c) => c.json({ problems: await f.problems(c.get('session').companyId) }));
  app.post('/invoices/:id/factor-problem/clear', officeOnly, async (c) => c.json(await f.clearProblem(c.get('session').companyId, c.req.param('id')!)));
}
