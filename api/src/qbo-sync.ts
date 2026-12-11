// QuickBooks sync: pushing approved invoices, reconciling payments, the connect flow, webhooks and the daily keep-alive.
// The QuickBooks API itself (tokens, calls, the "never touch foreign invoices" rule) is in qbo.ts.
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { company } from './data';
import { json, row, rows, sql } from './db';
import { env, has } from './env';
import * as mail from './mail';
import { escapeHtml } from './outbound';
import * as plans from './plans';
import * as qbo from './qbo';
import { getFile } from './storage';

export class QboHttpError extends Error {
  constructor(public status: 403 | 404 | 409 | 422 | 501 | 502, msg: string) { super(msg); }
}

const WAITING = 'Waiting for QuickBooks to be reconnected.';
const reconnectLink = () => `${env.publicUrl}/v1/integrations/quickbooks/reconnect`;

/** In-flight background work (catch-up after reconnect, debounced reconciles). */
export const pendingQbo = new Set<Promise<unknown>>();
const background = (p: Promise<unknown>) => { pendingQbo.add(p); p.finally(() => pendingQbo.delete(p)); };

// ---------------------------------------------------------------- lost connection: invoices wait, the office is told

async function officeEmails(companyId: string) {
  const co = await company(companyId);
  if (co?.settings?.officeEmails?.length) return co.settings.officeEmails as string[];
  return (await sql`select email from users where "companyId" = ${companyId} and role = 'office' and active and email is not null`).map((r: any) => r.email as string);
}

async function tellOffice(companyId: string, subject: string, text: string) {
  if (!has.email()) return;
  const to = await officeEmails(companyId);
  if (!to.length) return;
  const html = `<p>${escapeHtml(text)}</p><p><a href="${escapeHtml(reconnectLink())}">Reconnect QuickBooks</a></p>`;
  await mail.send({ kind: 'notice', companyId, to, subject, html, idempotencyKey: mail.mailKey('qbo-notice', companyId, subject, new Date().toISOString().slice(0, 10)) }).catch((e: unknown) => console.error('QuickBooks notice email failed', (e as Error).message));
}

qbo.onLostConnection(async (companyId, reason) => {
  await sql`update invoices set quickbooks = 'waiting', "qboError" = ${WAITING}
            where "companyId" = ${companyId} and status in ('exported', 'sent') and quickbooks in ('error', 'pending') and "qboErrorCode" is null`;
  await tellOffice(companyId, 'QuickBooks is disconnected from HaulBook',
    `${reason} Invoices are waiting and will sync when you reconnect QuickBooks in HaulBook Settings.`);
});

// ---------------------------------------------------------------- invoice sync

async function brokerFor(companyId: string, loadId: string) {
  const [b] = await sql`select b.* from loads l join brokers b on b.id = l."brokerId" where l.id = ${loadId} and l."companyId" = ${companyId}`;
  return b ? row<any>(b) : undefined;
}

/** Approved invoices go to QuickBooks right away, unless auto-sync is off. While the connection is broken they wait. */
export async function autoSync(companyId: string, invIds: string[]) {
  if (!invIds.length) return;
  const co = await company(companyId);
  const st = await qbo.info(companyId);
  if (co?.settings?.quickbooksAutoSync === false || !st || st.status === 'disconnected') return;
  if (st.status === 'needs_reconnect') {
    await sql`update invoices set quickbooks = 'waiting', "qboError" = ${WAITING} where id in ${sql(invIds)} and status in ('exported', 'sent') and quickbooks <> 'synced'`;
    return;
  }
  for (const i of invIds) await syncToQuickBooks(companyId, i).catch(() => {});
}

/**
 * Create or update one invoice in QuickBooks and attach its packet. Retrying is safe.
 * usePrefix: the number is used by another invoice in QuickBooks, so sync as e.g. HB-1001.
 */
export async function syncToQuickBooks(companyId: string, invId: string, opts: { usePrefix?: boolean } = {}) {
  const [r] = await sql`select * from invoices where id = ${invId} and "companyId" = ${companyId}`;
  if (!r) throw new QboHttpError(404, 'Not found');
  const inv = row<any>(r);
  if (inv.status === 'draft') throw new QboHttpError(409, 'Approve the invoice (export or send it) before it goes to QuickBooks.');
  const st = await qbo.info(companyId);
  if (!st || st.status === 'disconnected') throw new QboHttpError(409, 'Connect QuickBooks in Settings first.');
  if (st.status === 'needs_reconnect') {
    if (inv.quickbooks !== 'synced') await sql`update invoices set quickbooks = 'waiting', "qboError" = ${WAITING} where id = ${invId}`;
    throw new QboHttpError(409, new qbo.QboDisconnected().message);
  }
  const broker = await brokerFor(companyId, inv.loadId);
  if (!broker) {
    await sql`update invoices set quickbooks = 'error', "qboError" = 'Add the broker to this load first.', "qboErrorCode" = 'broker_missing' where id = ${invId}`;
    throw new QboHttpError(422, 'Add the broker to this load first.');
  }
  const co = await company(companyId);
  const setPrefix = String(co?.settings?.quickbooksNumberPrefix ?? '').trim();
  const prefix = opts.usePrefix ? setPrefix || 'HB-' : setPrefix;
  // Once an invoice is in QuickBooks its number there never changes.
  const docNumber: string = inv.qboDocNumber ?? (inv.qboId ? inv.number : `${prefix}${inv.number}`);
  try {
    const customerId = await qbo.ensureCustomer(companyId, broker);
    if (!broker.qboCustomerId) await sql`update brokers set "qboCustomerId" = ${customerId} where id = ${broker.id}`;
    const date = inv.exportedAt ?? inv.sentAt ?? new Date().toISOString();
    const res = await qbo.upsertInvoice(companyId, { id: inv.id, docNumber, lines: inv.lines, date, qboId: inv.qboId }, customerId, broker.email || undefined);
    // Save the QuickBooks id straight away, so a failed attachment retry still updates the same invoice.
    await sql`update invoices set "qboId" = ${res.id}, "qboDocNumber" = ${docNumber} where id = ${invId}`;
    if (co?.settings?.quickbooksAttachPacket !== false && inv.packetKey && !inv.qboAttachableId) {
      const f = await getFile(inv.packetKey);
      if (f) {
        const att = await qbo.attachPdf(companyId, res.id, `${docNumber}.pdf`, f.data);
        await sql`update invoices set "qboAttachableId" = ${att} where id = ${invId}`;
      }
    }
    await sql`update invoices set quickbooks = 'synced', "qboError" = null, "qboErrorCode" = null, "qboSyncedAt" = now() where id = ${invId}`;
  } catch (e) {
    if (e instanceof qbo.NumberClash) {
      const msg = `Number ${e.docNumber} is already used in QuickBooks. Sync it as ${setPrefix || 'HB-'}${inv.number} instead.`;
      await sql`update invoices set quickbooks = 'error', "qboError" = ${msg}, "qboErrorCode" = 'number_clash' where id = ${invId}`;
      throw new QboHttpError(409, msg);
    }
    if (e instanceof qbo.QboDisconnected) {
      await sql`update invoices set quickbooks = 'waiting', "qboError" = ${WAITING}, "qboErrorCode" = null where id = ${invId}`;
      throw new QboHttpError(409, e.message);
    }
    const msg = (e as Error).message.slice(0, 300);
    if (!(e instanceof qbo.QboFault)) console.error('QuickBooks sync failed', msg);
    await sql`update invoices set quickbooks = 'error', "qboError" = ${msg}, "qboErrorCode" = null where id = ${invId}`;
    throw new QboHttpError(502, msg);
  }
}

/** After a reconnect: send the invoices that waited, once each. */
async function catchUp(companyId: string) {
  const waiting = rows<any>(await sql`select id from invoices where "companyId" = ${companyId} and quickbooks = 'waiting' and status in ('exported', 'sent') order by number`);
  for (const w of waiting) await syncToQuickBooks(companyId, w.id).catch(() => {});
  await syncPayments(companyId).catch(() => {});
}

/** "Start fresh with this company": forget every QuickBooks id from the old company. Open invoices go to the new one. */
async function forgetOldCompany(companyId: string) {
  await sql`update brokers set "qboCustomerId" = null where "companyId" = ${companyId}`;
  await sql`update invoices set "qboId" = null, "qboAttachableId" = null, "qboDocNumber" = null, "qboErrorCode" = null, "qboSyncedAt" = null,
            quickbooks = case when status in ('exported', 'sent') then 'waiting' else 'not_connected' end,
            "qboError" = null where "companyId" = ${companyId}`;
}

// ---------------------------------------------------------------- reconcile (webhook, hourly cron, "Sync now")

/**
 * Reconcile with QuickBooks: paid there → paid here; part paid → amount received so far;
 * voided or deleted there → flagged for the office (we never delete our copy). Funded (factoring) stays separate.
 */
export async function syncPayments(companyId: string) {
  const empty = { checked: 0, paid: 0, partial: 0, removed: 0 };
  if (!(await qbo.isConnected(companyId))) return empty;
  const open = rows<any>(await sql`select id, "loadId", "qboId", total, quickbooks from invoices where "companyId" = ${companyId} and status in ('exported', 'sent') and "qboId" is not null`);
  if (!open.length) return empty;
  let states;
  try {
    states = new Map((await qbo.invoiceStates(companyId, open.map((r) => r.qboId))).map((x) => [x.id, x]));
  } catch (e) {
    if (e instanceof qbo.QboDisconnected) return { ...empty, error: e.message };
    throw e;
  }
  let paid = 0, partial = 0, removed = 0;
  for (const r of open) {
    const st = states.get(r.qboId);
    if (!st) continue;
    if (st.state === 'paid') {
      await sql`update invoices set status = 'paid', "paidAt" = now(), "amountPaid" = coalesce("amountPaid", total), "paymentNote" = coalesce("paymentNote", 'Paid in QuickBooks') where id = ${r.id}`;
      await sql`update loads set status = 'paid' where id = ${r.loadId}`;
      paid++;
    } else if (st.state === 'partial') {
      await sql`update invoices set "amountPaid" = ${Math.round((st.total - st.balance) * 100) / 100} where id = ${r.id}`;
      partial++;
    } else if (st.state === 'voided' || st.state === 'deleted') {
      if (r.quickbooks !== st.state) await sql`update invoices set quickbooks = ${st.state}, "qboError" = ${`This invoice was ${st.state} in QuickBooks.`} where id = ${r.id}`;
      removed++;
    }
  }
  return { checked: open.length, paid, partial, removed };
}

/** Many webhook events for one company within a short window → one reconcile (and at most a minute's wait). */
const debounce = new Map<string, { timer: ReturnType<typeof setTimeout>; firstAt: number }>();
export function scheduleReconcile(companyId: string) {
  const run = () => {
    debounce.delete(companyId);
    background(syncPayments(companyId).catch((e) => console.error('QuickBooks webhook reconcile failed', (e as Error).message)));
  };
  const quiet = env.qbo.webhookDebounceMs;
  const p = debounce.get(companyId);
  if (p) {
    clearTimeout(p.timer);
    p.timer = setTimeout(run, Math.max(0, Math.min(quiet, p.firstAt + 60_000 - Date.now())));
  } else {
    debounce.set(companyId, { firstAt: Date.now(), timer: setTimeout(run, quiet) });
  }
}

// ---------------------------------------------------------------- scheduled jobs

/** Daily: keep quiet connections alive and warn 30 days before the refresh token ends. */
export async function keepAliveJob(companyId: string) {
  const st = await qbo.info(companyId);
  if (!st || st.status !== 'connected') return st ? st.status : 'not connected';
  try {
    const r = await qbo.keepAlive(companyId);
    if (r.warn && r.refreshExpiresAt) {
      const by = new Date(r.refreshExpiresAt).toISOString().slice(0, 10);
      await tellOffice(companyId, 'Reconnect QuickBooks soon', `QuickBooks asks you to reconnect HaulBook before ${by}. It takes a minute in HaulBook Settings.`);
    }
    return r;
  } catch (e) {
    if (e instanceof qbo.QboDisconnected) return 'needs_reconnect';
    throw e;
  }
}

/** Cron jobs this module owns. Returns undefined for jobs it doesn't know. */
export async function cronJob(job: string, companyId: string) {
  if (job === 'quickbooks-payments') return syncPayments(companyId);
  if (job === 'quickbooks-keepalive') return keepAliveJob(companyId);
  return undefined;
}

// ---------------------------------------------------------------- routes

const page = (title: string, body: string, status: 200 | 400 = 200) =>
  new Response(
    `<!doctype html><meta name=viewport content="width=device-width"><title>${escapeHtml(title)}</title><body style="font:17px system-ui;padding:40px;text-align:center;max-width:560px;margin:auto"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p></body>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8' } },
  );

/** Public routes (Intuit calls them, or the browser lands on them). */
export function registerPublic(api: Hono<Env>) {
  /** QuickBooks sends the office back here after they approve the connection. */
  api.get('/integrations/quickbooks/callback', async (c) => {
    if (c.req.query('error')) return page('QuickBooks was not connected', 'The connection was cancelled. You can try again from HaulBook Settings.');
    const st = await qbo.takeState(c.req.query('state') ?? '');
    const code = c.req.query('code');
    const realmId = c.req.query('realmId');
    if (!st) return page('This link has expired', 'Start again from HaulBook Settings: tap Connect QuickBooks.', 400);
    if (!code || !realmId) return page('QuickBooks connection failed', 'Start again from HaulBook Settings.', 400);
    try {
      const r = await qbo.connect(st.companyId, code, realmId, st.startFresh);
      if (r === 'other_company')
        return page('This is a different QuickBooks company', 'HaulBook was connected to another QuickBooks company. To switch, open HaulBook Settings and choose "Start fresh with another company". Nothing was changed.', 400);
      if (r === 'switched') await forgetOldCompany(st.companyId);
      background(catchUp(st.companyId));
      return page('QuickBooks is connected', 'You can close this window and go back to HaulBook.');
    } catch (e) {
      console.error('QuickBooks connect failed', (e as Error).message);
      return page('QuickBooks connection failed', 'Try again from HaulBook Settings in a few minutes.', 400);
    }
  });

  /** Reconnect URL (set in the Intuit app settings): opens HaulBook Settings, which starts the connect flow. */
  api.get('/integrations/quickbooks/reconnect', (c) => c.redirect(`${env.publicUrl}/settings?quickbooks=reconnect`, 302));

  /** Disconnect URL (set in the Intuit app settings): where Intuit sends someone who disconnected HaulBook in QuickBooks. */
  api.get('/integrations/quickbooks/disconnected', () =>
    page('QuickBooks is disconnected', 'HaulBook no longer sends invoices to QuickBooks or reads payments from it. Your invoices stay in HaulBook. To connect again, open HaulBook, go to Settings and tap Reconnect QuickBooks.'));

  // QuickBooks webhooks: Intuit posts here when an invoice or payment changes. Answer at once, reconcile after.
  api.post('/integrations/quickbooks/webhook', async (c) => {
    const raw = await c.req.text();
    if (!qbo.verifyWebhook(raw, c.req.header('intuit-signature'))) return c.json({ error: 'Bad signature' }, 401);
    let events: ReturnType<typeof qbo.webhookEvents> = [];
    try {
      events = qbo.webhookEvents(JSON.parse(raw));
    } catch {
      return c.json({ error: 'Bad payload' }, 400);
    }
    const realms = [...new Set(events.filter((e) => ['invoice', 'payment'].includes(e.entity)).map((e) => e.realmId).filter(Boolean))];
    for (const realm of realms) for (const cid of await qbo.companiesForRealm(realm)) scheduleReconcile(cid);
    return c.json({ ok: true });
  });
}

/** Signed-in office routes. */
export function registerApp(app: Hono<Env>, invoicesOut: (ids: string[]) => Promise<unknown[]>) {
  app.get('/integrations/quickbooks/connect', officeOnly, async (c) => {
    const s = c.get('session');
    await plans.requireFeature(s.companyId, 'quickbooks');
    const co = await company(s.companyId);
    const access = qbo.accessFor(!!co?.settings?.quickbooksBeta);
    if (access === 'coming_soon') return c.json({ error: 'QuickBooks is coming soon for your account.' }, 403);
    if (access === 'not_configured') return c.json({ error: qbo.setupProblem() }, 501);
    const state = await qbo.newState(s.companyId, s.userId, c.req.query('startFresh') === '1');
    return c.json({ url: qbo.authorizeUrl(state) });
  });

  app.post('/integrations/quickbooks/disconnect', officeOnly, async (c) => {
    await qbo.disconnect(c.get('session').companyId);
    return c.json({ ok: true });
  });

  app.post('/integrations/quickbooks/sync', officeOnly, async (c) => c.json(await syncPayments(c.get('session').companyId)));

  app.get('/integrations/quickbooks/status', officeOnly, async (c) => {
    const cid = c.get('session').companyId;
    const calls = await qbo.callReport(cid);
    return c.json({ ...(await qbo.integrationInfo(cid)), calls, readsToday: calls.find((x: { day: string }) => x.day === new Date().toISOString().slice(0, 10))?.reads ?? 0, errors: await qbo.recentErrors(cid) });
  });

  app.get('/integrations/quickbooks/mapping', officeOnly, async (c) => {
    const cid = c.get('session').companyId;
    if (!(await qbo.isConnected(cid))) return c.json({ error: 'Connect QuickBooks in Settings first.' }, 409);
    try {
      return c.json(await qbo.mappingOptions(cid));
    } catch (e) {
      return c.json({ error: (e as Error).message }, e instanceof qbo.QboDisconnected ? 409 : 502);
    }
  });

  app.put('/integrations/quickbooks/mapping', officeOnly, async (c) => {
    const cid = c.get('session').companyId;
    const b = await c.req.json<{ incomeAccountId?: string | null; itemId?: string | null }>();
    const ok = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.length < 40);
    if (!ok(b.incomeAccountId) || !ok(b.itemId)) return c.json({ error: 'Pick an account and a product/service from the lists.' }, 422);
    try {
      await qbo.setMapping(cid, b);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
    return c.json(await qbo.mappingOptions(cid).catch(() => ({ incomeAccountId: b.incomeAccountId ?? null, itemId: b.itemId ?? null })));
  });

  app.post('/invoices/:id/quickbooks', officeOnly, async (c) => {
    const s = c.get('session');
    const b = await c.req.json<{ usePrefix?: boolean }>().catch(() => ({}) as { usePrefix?: boolean });
    await syncToQuickBooks(s.companyId, c.req.param('id')!, { usePrefix: b.usePrefix === true });
    return c.json((await invoicesOut([c.req.param('id')!]))[0]);
  });
}

/** HaulBook's own team: the call budget and the per-company beta flag. */
export function registerAdmin(admin: Hono<Env>) {
  admin.get('/quickbooks/calls', async (c) => {
    const days = Math.min(90, Math.max(1, Number(c.req.query('days') ?? 30)));
    const list = await qbo.callReport(undefined, days);
    const byCompany = new Map<string, { companyId: string; reads: number; writes: number }>();
    for (const r of list) {
      const x = byCompany.get(r.companyId) ?? { companyId: r.companyId, reads: 0, writes: 0 };
      x.reads += r.reads; x.writes += r.writes;
      byCompany.set(r.companyId, x);
    }
    const total = [...byCompany.values()].reduce((t, x) => t + x.reads, 0);
    return c.json({ days, readsTotal: total, builderMonthlyCap: 500_000, companies: [...byCompany.values()].sort((a, b) => b.reads - a.reads), daily: list });
  });
  admin.patch('/companies/:id/quickbooks-beta', async (c) => {
    const b = await c.req.json<{ on: boolean }>();
    const co = await company(c.req.param('id')!);
    if (!co) return c.json({ error: 'Not found' }, 404);
    await sql`update companies set settings = ${json({ ...co.settings, quickbooksBeta: b.on === true })}::jsonb where id = ${co.id}`;
    return c.json({ companyId: co.id, quickbooksBeta: b.on === true });
  });
}
