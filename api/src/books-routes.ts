// HTTP for Books (plan 17). Office only, and only for companies with settings.booksBeta (set from the admin API).
// Every read sweeps first (books-sync.ts), so reports always include the latest invoices, settlements and fuel.
import type { Context, Hono } from 'hono';
import { ownerOf } from './account';
import { officeOnly, type Env } from './auth';
import * as books from './books';
import * as reports from './books-reports';
import { sweep } from './books-sync';
import { json, sql } from './db';

const settingsOf = (v: unknown): any => {
  let s = v;
  for (let i = 0; i < 2 && typeof s === 'string'; i++) s = JSON.parse(s);
  return s ?? {};
};

async function ctx(c: Context<Env>) {
  const s = c.get('session');
  const [co] = await sql`select settings from companies where id = ${s.companyId}`;
  const settings = settingsOf(co?.settings);
  if (!settings.booksBeta) throw new books.BooksError(403, 'Books is not turned on for this company yet.');
  const tz = settings.timeZone || 'America/Chicago';
  return { cid: s.companyId as string, userId: s.userId as string, tz, today: books.localDay(Date.now(), tz) };
}

const day = (v: string | undefined) => (v && books.isDay(v) ? v : undefined);

export function registerBooks(app: Hono<Env>) {
  /** Status: period lock, last sync, and the sweep that just ran. */
  app.get('/books', officeOnly, async (c) => {
    const x = await ctx(c);
    const synced = await sweep(x.cid, x);
    const [s] = await sql`select "closedThrough"::text as "closedThrough", "lastSyncAt" from books_settings where "companyId" = ${x.cid}`;
    return c.json({ closedThrough: s?.closedThrough ?? null, lastSyncAt: s?.lastSyncAt ?? null, synced, today: x.today, isOwner: (await ownerOf(x.cid)) === x.userId });
  });
  app.post('/books/sync', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await sweep(x.cid, x));
  });

  app.get('/books/accounts', officeOnly, async (c) => {
    const x = await ctx(c);
    await sweep(x.cid, x);
    return c.json({ accounts: await books.accounts(x.cid, day(c.req.query('to'))) });
  });
  app.post('/books/accounts', officeOnly, async (c) => {
    const x = await ctx(c);
    await books.ensureBooks(x.cid);
    return c.json(await books.addAccount(x.cid, await c.req.json<any>()), 201);
  });
  app.patch('/books/accounts/:id', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await books.updateAccount(x.cid, c.req.param('id')!, await c.req.json<any>()));
  });

  /** Reports: trial-balance | profit-loss (?by=truck|load|driver) | balance-sheet | general-ledger (?accountId) | checks. */
  app.get('/books/reports/:name', officeOnly, async (c) => {
    const x = await ctx(c);
    await sweep(x.cid, x);
    const q = { from: day(c.req.query('from')), to: day(c.req.query('to')), by: c.req.query('by') || undefined, accountId: c.req.query('accountId') || undefined };
    switch (c.req.param('name')) {
      case 'trial-balance': return c.json(await reports.trialBalance(x.cid, q, x.today));
      case 'profit-loss': return c.json(await reports.profitLoss(x.cid, q, x.today));
      case 'balance-sheet': return c.json(await reports.balanceSheet(x.cid, q, x.today));
      case 'general-ledger': return c.json(await reports.generalLedger(x.cid, q, x.today));
      case 'checks': return c.json(await reports.checks(x.cid, x.tz, x.today));
      default: return c.json({ error: 'Unknown report.' }, 404);
    }
  });

  /** Manual journal: { date, description, lines: [{ accountId, debit?, credit?, memo?, truckId? }] }. */
  app.post('/books/journal', officeOnly, async (c) => {
    const x = await ctx(c);
    await books.ensureBooks(x.cid);
    return c.json({ id: await books.journal(x.cid, await c.req.json<any>(), x.userId) }, 201);
  });
  app.get('/books/entries/:id', officeOnly, async (c) => {
    const x = await ctx(c);
    const [e] = await sql`select id, date::text as date, description, source, "sourceKey", "reversesId", "actorId", "createdAt"
      from books_entries where id = ${c.req.param('id')} and "companyId" = ${x.cid}`;
    if (!e) return c.json({ error: 'Entry not found.' }, 404);
    const lines = await sql`select l.id, l."accountId", a.code, a.name, l."amountCents"::bigint as cents, l.memo, l."truckId", l."loadId", l."driverId"
      from books_lines l join books_accounts a on a.id = l."accountId" where l."entryId" = ${e.id} order by l."amountCents" desc`;
    const [rev] = await sql`select id from books_entries where "reversesId" = ${e.id}`;
    return c.json({
      ...e, reversedBy: rev?.id ?? null,
      lines: lines.map((l: any) => ({ id: l.id, accountId: l.accountId, code: l.code, name: l.name, debitCents: Math.max(0, Number(l.cents)), creditCents: Math.max(0, -Number(l.cents)), memo: l.memo || undefined, truckId: l.truckId ?? undefined, loadId: l.loadId ?? undefined, driverId: l.driverId ?? undefined })),
    });
  });
  app.post('/books/entries/:id/reverse', officeOnly, async (c) => {
    const x = await ctx(c);
    const b = await c.req.json<any>().catch(() => ({}));
    return c.json({ id: await books.reverse(x.cid, c.req.param('id')!, { date: day(b?.date), actorId: x.userId, today: x.today }) }, 201);
  });
  /** Close the books through a day (owner only). Nothing can be dated on or before it afterwards. */
  app.put('/books/close', officeOnly, async (c) => {
    const x = await ctx(c);
    if ((await ownerOf(x.cid)) !== x.userId) throw new books.BooksError(403, 'Only the company owner can close the books.');
    const b = await c.req.json<any>();
    return c.json(await books.closeThrough(x.cid, b?.through, x.today));
  });
}

/** Admin: turn Books on or off for a company (beta). Turning it on sets up the chart of accounts. */
export function registerBooksAdmin(admin: Hono<Env>) {
  admin.patch('/companies/:id/books-beta', async (c) => {
    const b = await c.req.json<{ on: boolean }>();
    const [co] = await sql`select id, settings from companies where id = ${c.req.param('id')}`;
    if (!co) return c.json({ error: 'Not found' }, 404);
    await sql`update companies set settings = ${json({ ...settingsOf(co.settings), booksBeta: b.on === true })}::jsonb where id = ${co.id}`;
    if (b.on === true) await books.ensureBooks(co.id);
    return c.json({ companyId: co.id, booksBeta: b.on === true });
  });
}
