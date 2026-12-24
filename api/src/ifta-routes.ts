// HTTP for plan 12 (IFTA fuel-tax report and fuel purchases). Registered from routes.ts with registerIfta(app).
// Office pages are gated by the 'ifta' plan feature; drivers can add fuel when the company turned settings.ifta on.
import { sniffType } from './filetype';
import type { Context, Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { id, sql } from './db';
import { samplesAllowed } from './demo';
import { IftaError, addFuel, deleteFuel, importFuel, listFuel, parseFuelCsv, patchFuel, type FuelMapping } from './fuel';
import {
  addAdjustment, addTripSheet, auditPack, deleteAdjustment, deleteTripSheet, iftaReminder, listTripSheets, lockQuarter, markFiled,
  quarterList, quarterOrThrow, quarterView, unlockQuarter, worksheetCsv, worksheetPdf,
} from './ifta';
import { clearRates, uploadRates } from './ifta-rates';
import { assertOpen } from './fuel';
import { extractFuel } from './ocr';
import { requireFeature } from './plans';
import { extFor, fileUrl, putFile } from './storage';
import { currentTruckId } from './trucks';
import { afterFuelSaved, fillFuel, fuelMissing, readForCompany } from './tickets';

const MAX_FILE = 15 * 1024 * 1024;

async function settingsOf(cid: string) {
  const [co] = await sql`select name, settings from companies where id = ${cid}`;
  return { name: (co?.name as string) ?? '', settings: ((typeof co?.settings === 'string' ? JSON.parse(co.settings) : co?.settings) ?? {}) as any };
}

/** Settings keys this plan owns. */
export function iftaSettings(b: any) {
  return 'ifta' in b ? { ifta: !!b.ifta } : {};
}

async function storeReceipt(companyId: string, files: unknown[], samples: unknown[]) {
  const pages: { key: string; contentType: string; sample?: string }[] = [];
  if (samples.length && !samplesAllowed(companyId)) throw new IftaError(422, 'Sample receipts are only for the demo. Take a photo of the receipt.');
  for (const sm of samples) if (sm === 'receipt') pages.push({ key: '', contentType: 'image/jpeg', sample: 'receipt' });
  for (const f of files) {
    if (!(f instanceof File)) continue;
    if (f.size > MAX_FILE) throw new IftaError(422, `${f.name || 'A file'} is over 15 MB.`);
    // The type comes from the file's bytes, never from what the sender called it (filetype.ts).
    const bytes = new Uint8Array(await f.arrayBuffer());
    const type = sniffType(bytes);
    if (!type) throw new IftaError(422, 'Receipts must be a JPEG, PNG or PDF. iPhone HEIC photos: take them with the scanner in HaulBook.');
    const key = `${companyId}/fuel/${id('f')}.${extFor(type)}`;
    await putFile(key, bytes, type);
    pages.push({ key, contentType: type });
  }
  return pages;
}
const asList = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []);

/** A download link like packet exports: stored, signed, expires in an hour. */
async function link(companyId: string, name: string, data: Uint8Array | string, type: string) {
  const key = `${companyId}/ifta/${id('x')}-${name}`;
  await putFile(key, typeof data === 'string' ? new TextEncoder().encode(data) : data, type);
  return { url: fileUrl(key, 3600), name };
}

export function registerIfta(app: Hono<Env>) {
  const office = async (c: Context<Env>) => {
    const cid = c.get('session').companyId;
    await requireFeature(cid, 'ifta');
    return cid;
  };
  const q = (c: Context<Env>) => quarterOrThrow(c.req.param('quarter') ?? '').key;

  // ---- fuel purchases

  /** Office: the fuel inbox (?quarter=2026Q3&status=new). Driver: their own purchases, and the trucks to pick from. */
  app.get('/fuel', async (c) => {
    const s = c.get('session');
    if (s.role === 'driver') {
      const { settings } = await settingsOf(s.companyId);
      const trucks = await sql`select id, unit from trucks where "companyId" = ${s.companyId} and active order by unit`;
      return c.json({ enabled: !!settings.ifta, purchases: await listFuel(s.companyId, { driverId: s.userId, days: 120 }), trucks, truckId: await currentTruckId(s.companyId, s.userId) });
    }
    const cid = await office(c);
    const status = c.req.query('status');
    if (status && !['new', 'confirmed', 'rejected'].includes(status)) throw new IftaError(422, 'Status must be new, confirmed or rejected.');
    return c.json({ purchases: await listFuel(cid, { quarter: c.req.query('quarter') || undefined, status: status || undefined }) });
  });

  /**
   * Read a receipt's text (from the phone's OCR) for the driver to confirm. Nothing is saved.
   * Multipart with the photo (files) too: when the phone's text leaves gallons, state or total missing, the AI
   * reading of the photo fills the gaps (aiFilled lists them, aiLow the ones to check).
   */
  app.post('/fuel/read', async (c) => {
    if ((c.req.header('content-type') ?? '').includes('multipart/form-data')) {
      const s = c.get('session');
      const body = await c.req.parseBody({ all: true });
      const ocr = extractFuel(String(body.ocrText ?? '').slice(0, 20000));
      const files = asList(body.files).filter((f): f is File => f instanceof File);
      if (!fuelMissing(ocr) || !files.length) return c.json(ocr);
      const pages: { key: string; contentType: string }[] = [];
      for (const f of files.slice(0, 4)) {
        if (f.size > MAX_FILE) continue;
        const bytes = new Uint8Array(await f.arrayBuffer());
        const type = sniffType(bytes);
        if (!type) continue;
        const key = `${s.companyId}/fuel/${id('f')}.${extFor(type)}`;
        await putFile(key, bytes, type);
        pages.push({ key, contentType: type });
      }
      const r = await readForCompany(s.companyId, pages, { kind: 'fuel', ocrText: String(body.ocrText ?? '') });
      const m = fillFuel(ocr, r);
      return c.json({ ...m.fields, aiFilled: m.filled, aiLow: m.lowConfidence, aiStatus: r.status });
    }
    const b = await c.req.json<{ ocrText?: string }>().catch(() => ({} as { ocrText?: string }));
    return c.json(extractFuel(String(b.ocrText ?? '').slice(0, 20000)));
  });

  /**
   * Add a purchase: a driver's receipt scan (multipart: data = JSON fields, files, ocrText) or an office entry (JSON or multipart).
   * Idempotency-Key: a retried send returns the first purchase.
   */
  app.post('/fuel', async (c) => {
    const s = c.get('session');
    if (s.role === 'office') await office(c);
    else {
      const { settings } = await settingsOf(s.companyId);
      if (!settings.ifta) throw new IftaError(409, 'Fuel tracking is off for your company. Ask the office.');
    }
    const key = String(c.req.header('idempotency-key') ?? '').slice(0, 120) || undefined;
    let fields: any = {}, files: unknown[] = [], samples: unknown[] = [], ocrText = '';
    if ((c.req.header('content-type') ?? '').includes('multipart/form-data')) {
      const body = await c.req.parseBody({ all: true });
      try { fields = JSON.parse(String(body.data ?? '{}')); } catch { throw new IftaError(422, 'The request was cut off. Send it again.'); }
      files = asList(body.files); samples = asList(body.samples);
      ocrText = typeof body.ocrText === 'string' ? body.ocrText : '';
    } else {
      fields = await c.req.json<any>();
      ocrText = typeof fields.ocrText === 'string' ? fields.ocrText : '';
    }
    // A replay must not store the receipt twice: check before storing files.
    if (key) {
      const [hit] = await sql`select id from fuel_purchases where "companyId" = ${s.companyId} and provider = 'app' and "externalId" = ${`${s.userId}:${key}`.slice(0, 160)}`;
      if (hit) return c.json((await addFuel(s.companyId, fields, { source: 'scan', role: s.role, userId: s.userId, key })).purchase, 200);
    }
    const hasReceipt = files.some((f) => f instanceof File) || samples.length > 0;
    const r = await addFuel(s.companyId, fields, { source: hasReceipt || ocrText ? 'scan' : 'typed', role: s.role, userId: s.userId, key, storeReceipt: () => storeReceipt(s.companyId, files, samples), ocrText: ocrText.slice(0, 20000) });
    // Blanks the phone's text couldn't fill are read from the photo in the background (tickets.ts).
    if (!r.replay && hasReceipt) afterFuelSaved(s.companyId, r.purchase.id);
    return c.json(r.purchase, r.replay ? 200 : 201);
  });

  app.patch('/fuel/:id', officeOnly, async (c) => c.json(await patchFuel(await office(c), c.req.param('id')!, await c.req.json<any>())));

  app.delete('/fuel/:id', officeOnly, async (c) => {
    await deleteFuel(await office(c), c.req.param('id')!);
    return c.json({ ok: true });
  });

  /** Fuel card CSV: { csv, mapping?, provider?, preview? }. Preview shows the guessed columns and counts without saving. */
  app.post('/fuel/import', officeOnly, async (c) => {
    const cid = await office(c);
    const b = await c.req.json<{ csv?: string; mapping?: FuelMapping; provider?: string; preview?: boolean }>();
    if (!b.csv || typeof b.csv !== 'string') throw new IftaError(422, 'Upload the CSV file.');
    if (b.csv.length > 5_000_000) throw new IftaError(422, 'The file is over 5 MB. Split it by month.');
    const parsed = parseFuelCsv(b.csv, b.mapping ?? {});
    const base = { headers: parsed.headers, mapping: parsed.mapping, rows: parsed.lines.length, sample: parsed.lines.slice(0, 5), problems: parsed.problems };
    if (!parsed.lines.length) return c.json({ ...base, added: 0, merged: 0, duplicates: 0, saved: false }, parsed.problems.length ? 422 : 200);
    const r = await importFuel(cid, parsed.lines, { provider: b.provider || 'card', source: 'card_csv', userId: c.get('session').userId, dryRun: !!b.preview });
    return c.json({ ...base, ...r, problems: [...parsed.problems, ...r.problems], saved: !b.preview });
  });

  // ---- IFTA quarters

  /** Quarter picker and the due-date reminder. */
  app.get('/ifta', officeOnly, async (c) => {
    const cid = await office(c);
    const { settings } = await settingsOf(cid);
    return c.json({ enabled: !!settings.ifta, quarters: await quarterList(cid), reminder: await iftaReminder(cid) });
  });

  app.get('/ifta/:quarter', officeOnly, async (c) => c.json(await quarterView(await office(c), q(c))));

  app.get('/ifta/:quarter/trip-sheets', officeOnly, async (c) => c.json({ tripSheets: await listTripSheets(await office(c), q(c)) }));
  app.post('/ifta/trip-sheets', officeOnly, async (c) => c.json(await addTripSheet(await office(c), await c.req.json<any>(), c.get('session').userId), 201));
  app.delete('/ifta/trip-sheets/:id', officeOnly, async (c) => {
    await deleteTripSheet(await office(c), c.req.param('id')!);
    return c.json({ ok: true });
  });

  app.post('/ifta/:quarter/adjustments', officeOnly, async (c) => c.json(await addAdjustment(await office(c), q(c), await c.req.json<any>(), c.get('session').userId), 201));
  app.delete('/ifta/adjustments/:id', officeOnly, async (c) => {
    await deleteAdjustment(await office(c), c.req.param('id')!);
    return c.json({ ok: true });
  });

  /** Upload the quarter's rate matrix: { csv, save?: false = preview, note? }. */
  app.post('/ifta/:quarter/rates', officeOnly, async (c) => {
    const cid = await office(c);
    const key = q(c);
    const b = await c.req.json<{ csv?: string; save?: boolean; note?: string }>();
    if (!b.csv) throw new IftaError(422, 'Upload the rate matrix CSV.');
    if (b.save) await assertOpen(cid, quarterOrThrow(key).from);
    const r = await uploadRates(cid, key, b.csv, { save: !!b.save, note: b.note });
    return c.json(r, r.rates.length ? 200 : 422);
  });
  app.delete('/ifta/:quarter/rates', officeOnly, async (c) => {
    const cid = await office(c);
    await assertOpen(cid, quarterOrThrow(q(c)).from);
    await clearRates(cid, q(c));
    return c.json(await quarterView(cid, q(c)));
  });

  app.post('/ifta/:quarter/lock', officeOnly, async (c) => c.json(await lockQuarter(await office(c), q(c), c.get('session').userId)));
  app.post('/ifta/:quarter/unlock', officeOnly, async (c) => c.json(await unlockQuarter(await office(c), q(c))));
  /** The owner filed with their base jurisdiction: { filedAt?, amountPaid?, confirmation? }. HaulBook never files. */
  app.post('/ifta/:quarter/filed', officeOnly, async (c) => c.json(await markFiled(await office(c), q(c), await c.req.json<any>().catch(() => ({})), c.get('session').userId)));

  app.get('/ifta/:quarter/csv', officeOnly, async (c) => {
    const cid = await office(c);
    const { name } = await settingsOf(cid);
    const v = await quarterView(cid, q(c));
    return c.json(await link(cid, `ifta-${v.quarter}.csv`, worksheetCsv(v, name), 'text/csv'));
  });
  app.get('/ifta/:quarter/pdf', officeOnly, async (c) => {
    const cid = await office(c);
    const { name } = await settingsOf(cid);
    const v = await quarterView(cid, q(c));
    return c.json(await link(cid, `ifta-${v.quarter}.pdf`, await worksheetPdf(v, name), 'application/pdf'));
  });
  app.get('/ifta/:quarter/pack', officeOnly, async (c) => {
    const cid = await office(c);
    const { name } = await settingsOf(cid);
    const p = await auditPack(cid, q(c), name);
    return c.json({ ...(await link(cid, `ifta-${q(c)}-audit-pack.zip`, p.zip, 'application/zip')), files: p.files });
  });
}

/** For routes.ts onError. */
export const iftaError = (err: unknown) => (err instanceof IftaError ? { status: err.status, body: { error: err.message, ...err.detail } } : null);
