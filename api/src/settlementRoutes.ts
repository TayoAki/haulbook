// HTTP routes for driver settlements (plan 10). Mounted on the signed-in app by registerSettlements() in routes.ts.
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import * as plans from './plans';
import * as st from './settlements';

type Deps = {
  /** routes.ts once(): replay-safe POSTs with an Idempotency-Key. */
  once: (c: any, companyId: string, run: () => Promise<{ status: number; body: unknown }>) => Promise<Response>;
  /** routes.ts storeUploads(): photos / PDFs from a multipart body into storage. */
  storeUploads: (companyId: string, prefix: string, files: unknown[], samples?: unknown[]) => Promise<{ key: string; contentType: string }[]>;
};

const asFiles = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []);
const gate = (companyId: string) => plans.requireFeature(companyId, 'settlements');

export function registerSettlements(app: Hono<Env>, deps: Deps) {
  // ---- settings and driver pay setup
  app.put('/settlements/settings', officeOnly, async (c) => {
    await gate(c.get('session').companyId);
    return c.json(await st.saveSettings(c.get('session').companyId, await c.req.json()));
  });
  app.put('/drivers/:id/pay', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    return c.json(await st.setPay(s.companyId, c.req.param('id')!, await c.req.json()));
  });

  // ---- the week
  app.get('/settlements', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const week = c.req.query('week') || (await st.currentWeek(s.companyId));
    if (!st.isDay(week)) return c.json({ error: 'Pick a week (YYYY-MM-DD).' }, 422);
    return c.json({ weekStart: week, weekEnd: st.addDays(week, 7), statements: await st.weekStatements(s.companyId, week), warnings: await st.warnings(s.companyId) });
  });
  app.post('/settlements/draft', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const b = await c.req.json<{ weekStart?: string }>().catch(() => ({}) as { weekStart?: string });
    const r = await st.draftWeek(s.companyId, b.weekStart || (await st.currentWeek(s.companyId)));
    return c.json({ ...r, warnings: await st.warnings(s.companyId) });
  });
  app.get('/settlements/warnings', officeOnly, async (c) => c.json(await st.warnings(c.get('session').companyId)));
  app.post('/settlements/export', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const { csvKey, pdfKey, ...out } = await st.exportWeek(s.companyId, (await c.req.json<{ weekStart?: string }>()).weekStart);
    return c.json(out, 201);
  });
  app.get('/settlements/year/:year', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    return c.json(await st.yearTotals(s.companyId, Number(c.req.param('year'))));
  });
  app.post('/settlements/paid', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const b = await c.req.json<{ ids: string[]; paidAt?: string; method: string; reference?: string }>();
    return deps.once(c, s.companyId, async () => ({ status: 200, body: await st.markPaid(s.companyId, b.ids, b) }));
  });

  // ---- one statement
  app.get('/settlements/:id', async (c) => {
    const s = c.get('session');
    const stm = await st.getStatement(s.companyId, c.req.param('id')!);
    if (s.role === 'driver') {
      if (stm.driverId !== s.userId || (stm.status !== 'approved' && stm.status !== 'paid')) return c.json({ error: 'Statement not found' }, 404);
      return c.json(st.driverSafe(stm));
    }
    return c.json(stm);
  });
  app.get('/settlements/:id/pdf', async (c) => {
    const s = c.get('session');
    const stm = await st.getStatement(s.companyId, c.req.param('id')!);
    if (s.role === 'driver' && (stm.driverId !== s.userId || (stm.status !== 'approved' && stm.status !== 'paid'))) return c.json({ error: 'Statement not found' }, 404);
    // The PDF is the driver's copy: built from the driver-safe statement either way.
    const safe = { ...stm, ...st.driverSafe(stm), held: [] } as unknown as st.Statement;
    return c.json({ url: await st.pdfLink(s.companyId, safe, c.req.query('lang') === 'es' ? 'es' : 'en') });
  });
  app.put('/settlements/:id/lines', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    return c.json(await st.edit(s.companyId, c.req.param('id')!, (await c.req.json<{ lines: unknown }>()).lines));
  });
  app.post('/settlements/:id/approve', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    return c.json(await st.approve(s.companyId, c.req.param('id')!, s.userId));
  });
  app.post('/settlements/:id/void', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    return c.json(await st.voidStatement(s.companyId, c.req.param('id')!));
  });
  app.post('/settlements/:id/adjust', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const b = await c.req.json<{ amount: number; note: string }>();
    return c.json(await st.adjust(s.companyId, c.req.param('id')!, b.amount, b.note), 201);
  });

  // ---- deductions and escrow
  app.get('/drivers/:id/deductions', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const did = c.req.param('id')!;
    return c.json({ deductions: await st.deductionsFor(s.companyId, did), escrow: await st.escrowFor(s.companyId, did) });
  });
  /** JSON, or multipart with `data` (JSON) and receipt `files`. */
  app.post('/drivers/:id/deductions', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    const did = c.req.param('id')!;
    const multipart = (c.req.header('content-type') ?? '').includes('multipart/form-data');
    let b: any, files: unknown[] = [], samples: unknown[] = [];
    if (multipart) {
      const body = await c.req.parseBody({ all: true });
      try { b = JSON.parse(String(body.data ?? '{}')); } catch { return c.json({ error: 'The request was cut off. Send it again.' }, 422); }
      files = asFiles(body.files);
      samples = asFiles(body.samples);
    } else b = await c.req.json();
    return deps.once(c, s.companyId, async () => {
      const receipt = files.length || samples.length ? await deps.storeUploads(s.companyId, `drivers/${did}/deductions`, files, samples) : undefined;
      return { status: 201, body: await st.addDeduction(s.companyId, did, { kind: b.kind, amount: b.amount, note: b.note, recurring: b.recurring, receipt }) };
    });
  });
  app.delete('/deductions/:id', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    return c.json(await st.removeDeduction(s.companyId, c.req.param('id')!));
  });
  app.post('/drivers/:id/escrow', officeOnly, async (c) => {
    const s = c.get('session');
    await gate(s.companyId);
    return c.json(await st.escrowOut(s.companyId, c.req.param('id')!, await c.req.json()));
  });

  // ---- driver: own statements (also in the snapshot)
  app.get('/my/statements', async (c) => {
    const s = c.get('session');
    return c.json(await st.forDriver(s.companyId, s.userId));
  });
}
