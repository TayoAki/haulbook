// HTTP for Books (plan 17). Office only, and only for companies with settings.booksBeta (set from the admin API).
// Every read sweeps first (books-sync.ts), so reports always include the latest invoices, settlements and fuel.
import type { Context, Hono } from 'hono';
import { ownerOf } from './account';
import { officeOnly, type Env } from './auth';
import * as books from './books';
import * as assets from './books-assets';
import * as bank from './books-bank';
import * as closing from './books-close';
import * as cutover from './books-cutover';
import * as drivers from './books-drivers';
import * as expenses from './books-expenses';
import * as loans from './books-loans';
import * as payables from './books-payables';
import * as payroll from './books-payroll';
import * as receivables from './books-receivables';
import * as reports from './books-reports';
import * as tax from './books-tax';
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

  /**
   * Reports: trial-balance | profit-loss (?by=truck|load|driver) | balance-sheet | general-ledger (?accountId) | checks.
   * Trial balance, profit and loss and the balance sheet take ?basis=cash (phase 2b).
   */
  app.get('/books/reports/:name', officeOnly, async (c) => {
    const x = await ctx(c);
    await sweep(x.cid, x);
    const q = { from: day(c.req.query('from')), to: day(c.req.query('to')), by: c.req.query('by') || undefined, accountId: c.req.query('accountId') || undefined, basis: c.req.query('basis') || undefined };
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

/** Phase 2a: expenses, bank and card import, the review queue, rules and reconciliation. */
export function registerBooksBank(app: Hono<Env>) {
  // ---- expenses
  app.get('/books/expenses', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ expenses: await expenses.listExpenses(x.cid, { from: day(c.req.query('from')), to: day(c.req.query('to')), truckId: c.req.query('truckId') || undefined }) });
  });
  app.post('/books/expenses', officeOnly, async (c) => {
    const x = await ctx(c);
    await books.ensureBooks(x.cid);
    return c.json(await expenses.createExpense(x.cid, await c.req.json<any>(), x.userId), 201);
  });
  app.post('/books/expenses/:id/void', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await expenses.voidExpense(x.cid, c.req.param('id')!, x.userId, x.today));
  });

  // ---- bank and card registers, import
  app.get('/books/bank', officeOnly, async (c) => {
    const x = await ctx(c);
    await sweep(x.cid, x);
    return c.json({ registers: await bank.registers(x.cid) });
  });
  /** { accountId, file: base64 | text, filename?, flip? } -> what would be imported. Nothing changes. */
  app.post('/books/bank/preview', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.previewImport(x.cid, await c.req.json<any>()));
  });
  app.post('/books/bank/import', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.importStatement(x.cid, await c.req.json<any>(), x.userId), 201);
  });

  // ---- rules
  app.get('/books/bank/rules', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ rules: await bank.listRules(x.cid) });
  });
  app.post('/books/bank/rules', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.addRule(x.cid, await c.req.json<any>()), 201);
  });
  app.delete('/books/bank/rules/:id', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.deleteRule(x.cid, c.req.param('id')!));
  });

  // ---- the review queue
  app.get('/books/bank/:accountId/lines', officeOnly, async (c) => {
    const x = await ctx(c);
    await sweep(x.cid, x);
    return c.json({ lines: await bank.listLines(x.cid, c.req.param('accountId')!, c.req.query('state') || undefined) });
  });
  app.post('/books/bank/:accountId/apply-rules', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.applyRules(x.cid, c.req.param('accountId')!, x.userId));
  });
  app.post('/books/bank/lines/:id/match', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.match(x.cid, c.req.param('id')!, (await c.req.json<any>())?.lineIds));
  });
  app.post('/books/bank/lines/:id/add', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.add(x.cid, c.req.param('id')!, await c.req.json<any>(), x.userId));
  });
  app.post('/books/bank/lines/:id/exclude', officeOnly, async (c) => c.json(await bank.exclude((await ctx(c)).cid, c.req.param('id')!, true)));
  app.post('/books/bank/lines/:id/restore', officeOnly, async (c) => c.json(await bank.exclude((await ctx(c)).cid, c.req.param('id')!, false)));
  app.post('/books/bank/lines/:id/undo', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.undo(x.cid, c.req.param('id')!, x.userId, x.today));
  });

  // ---- reconciliation
  app.get('/books/bank/:accountId/reconcile', officeOnly, async (c) => {
    const x = await ctx(c);
    await sweep(x.cid, x);
    return c.json(await bank.reconcileView(x.cid, c.req.param('accountId')!, c.req.query('date') ?? ''));
  });
  app.post('/books/bank/:accountId/reconcile', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.reconcile(x.cid, { ...(await c.req.json<any>()), accountId: c.req.param('accountId') }, x.userId), 201);
  });
  app.get('/books/bank/:accountId/reconciliations', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ reconciliations: await bank.listReconciliations(x.cid, c.req.param('accountId')!) });
  });
  app.delete('/books/bank/reconciliations/:id', officeOnly, async (c) => {
    const x = await ctx(c);
    if ((await ownerOf(x.cid)) !== x.userId) throw new books.BooksError(403, 'Only the company owner can reopen a reconciled statement.');
    return c.json(await bank.reopen(x.cid, c.req.param('id')!));
  });
}

/** Books phase 2b: vendors, bills and bill payments, A/P aging, receivables corrections, driver advances and escrow. */
export function registerBooksPayables(app: Hono<Env>) {
  // ---- vendors and bills
  app.get('/books/vendors', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ vendors: await payables.listVendors(x.cid) });
  });
  app.patch('/books/vendors/:id', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await payables.updateVendor(x.cid, c.req.param('id')!, await c.req.json<any>()));
  });
  app.get('/books/bills', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ bills: await payables.listBills(x.cid, { status: c.req.query('status') || undefined, vendorId: c.req.query('vendorId') || undefined, today: x.today }) });
  });
  app.post('/books/bills', officeOnly, async (c) => {
    const x = await ctx(c);
    await books.ensureBooks(x.cid);
    return c.json(await payables.createBill(x.cid, await c.req.json<any>(), x.userId), 201);
  });
  app.post('/books/bills/:id/void', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await payables.voidBill(x.cid, c.req.param('id')!, x.userId, x.today));
  });
  app.get('/books/bill-payments', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ payments: await payables.listPayments(x.cid, { vendorId: c.req.query('vendorId') || undefined }) });
  });
  app.post('/books/bill-payments', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await payables.payBills(x.cid, await c.req.json<any>(), x.userId), 201);
  });
  app.post('/books/bill-payments/:id/void', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await payables.voidPayment(x.cid, c.req.param('id')!, x.userId, x.today));
  });
  app.get('/books/ap-aging', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await payables.apAging(x.cid, day(c.req.query('asOf')) ?? x.today));
  });

  // ---- receivables: credit memos and short-pay write-offs
  app.get('/books/receivables', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ invoices: await receivables.listReceivables(x.cid, { all: c.req.query('all') === '1' }) });
  });
  app.post('/books/receivables/:invoiceId/adjust', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await receivables.createAdjustment(x.cid, c.req.param('invoiceId')!, await c.req.json<any>(), x.userId, x.today), 201);
  });
  app.post('/books/adjustments/:id/void', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await receivables.voidAdjustment(x.cid, c.req.param('id')!, x.userId, x.today));
  });

  // ---- driver advances and escrow
  app.get('/books/drivers', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ drivers: await drivers.driverMoney(x.cid) });
  });
  app.post('/books/advances', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await drivers.giveAdvance(x.cid, await c.req.json<any>()), 201);
  });
  app.patch('/books/advances/:id', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await drivers.updateAdvance(x.cid, c.req.param('id')!, await c.req.json<any>()));
  });

  // ---- the bank review's two 2b actions
  app.post('/books/bank/lines/:id/pay-bill', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.payBill(x.cid, c.req.param('id')!, String((await c.req.json<any>())?.billId ?? ''), x.userId));
  });
  app.post('/books/bank/lines/:id/advance', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.addAdvance(x.cid, c.req.param('id')!, await c.req.json<any>()));
  });
}

/** Books phase 3: fixed assets and depreciation, equipment loans, HVUT, 1099 totals and the tax worksheet. */
export function registerBooksAssets(app: Hono<Env>) {
  // ---- trucks and trailers
  app.get('/books/assets', officeOnly, async (c) => {
    const x = await ctx(c);
    await sweep(x.cid, x);
    return c.json({ assets: await assets.listAssets(x.cid, x.today, { withSchedule: c.req.query('schedule') || undefined }) });
  });
  app.post('/books/assets', officeOnly, async (c) => {
    const x = await ctx(c);
    await books.ensureBooks(x.cid);
    return c.json(await assets.createAsset(x.cid, await c.req.json<any>(), x.userId, x.today), 201);
  });
  app.patch('/books/assets/:id', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await assets.updateAsset(x.cid, c.req.param('id')!, await c.req.json<any>()));
  });
  app.post('/books/assets/:id/dispose', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await assets.disposeAsset(x.cid, c.req.param('id')!, await c.req.json<any>(), x.userId, x.today));
  });
  app.post('/books/assets/:id/undo-disposal', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await assets.undoDisposal(x.cid, c.req.param('id')!, x.userId, x.today));
  });
  app.post('/books/assets/:id/void', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await assets.voidAsset(x.cid, c.req.param('id')!, x.userId, x.today));
  });

  // ---- equipment loans
  app.get('/books/loans', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ loans: await loans.listLoans(x.cid, x.today) });
  });
  app.post('/books/loans', officeOnly, async (c) => {
    const x = await ctx(c);
    await books.ensureBooks(x.cid);
    return c.json(await loans.createLoan(x.cid, await c.req.json<any>(), x.userId, x.today), 201);
  });
  app.post('/books/loans/:id/void', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await loans.voidLoan(x.cid, c.req.param('id')!, x.userId, x.today));
  });
  app.post('/books/loans/:id/payments', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await loans.payLoan(x.cid, c.req.param('id')!, await c.req.json<any>(), x.userId), 201);
  });
  app.post('/books/loan-payments/:id/void', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await loans.voidLoanPayment(x.cid, c.req.param('id')!, x.userId, x.today));
  });
  app.post('/books/bank/lines/:id/loan-payment', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await bank.payLoanFromBank(x.cid, c.req.param('id')!, String((await c.req.json<any>())?.loanId ?? ''), x.userId));
  });

  // ---- taxes
  app.get('/books/hvut', officeOnly, async (c) => {
    const x = await ctx(c);
    const p = c.req.query('period');
    return c.json(await tax.hvutWorksheet(x.cid, p ? Number(p) : undefined, x.today));
  });
  app.post('/books/hvut', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await tax.recordHvut(x.cid, await c.req.json<any>(), x.userId), 201);
  });
  app.post('/books/hvut/:id/void', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await tax.voidHvut(x.cid, c.req.param('id')!, x.userId, x.today));
  });
  app.get('/books/1099', officeOnly, async (c) => {
    const x = await ctx(c);
    const t = c.req.query('threshold');
    const r = await tax.report1099(x.cid, { year: Number(c.req.query('year') ?? Number(x.today.slice(0, 4)) - 1), threshold: t ? Number(t) : undefined });
    if (c.req.query('format') === 'csv') {
      return c.body(tax.csv1099(r), 200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="1099-${r.year}.csv"` });
    }
    return c.json(r);
  });
  app.get('/books/tax-worksheet', officeOnly, async (c) => {
    const x = await ctx(c);
    await sweep(x.cid, x);
    const q = { form: c.req.query('form') || undefined, year: Number(c.req.query('year') ?? x.today.slice(0, 4)), basis: c.req.query('basis') || undefined };
    return c.json(await tax.taxWorksheet(x.cid, q, (from, to, basis) => reports.profitLoss(x.cid, { from, to, basis }, x.today)));
  });
  app.put('/books/tax-worksheet/mappings', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await tax.mapAccount(x.cid, await c.req.json<any>()));
  });
}

/** Books phase 4: payroll for office staff, the QuickBooks cutover, month close and the accountant export. */
export function registerBooksClose(app: Hono<Env>) {
  const owner = async (x: { cid: string; userId: string }, what: string) => {
    if ((await ownerOf(x.cid)) !== x.userId) throw new books.BooksError(403, `Only the company owner can ${what}.`);
  };

  // ---- payroll
  app.get('/books/payroll', officeOnly, async (c) => {
    const x = await ctx(c);
    await books.ensureBooks(x.cid);
    const year = Number(c.req.query('year') ?? x.today.slice(0, 4));
    return c.json({ employees: await payroll.listEmployees(x.cid, year), ...(await payroll.listPayroll(x.cid)) });
  });
  app.post('/books/payroll/employees', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await payroll.addEmployee(x.cid, await c.req.json<any>()), 201);
  });
  app.patch('/books/payroll/employees/:id', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await payroll.updateEmployee(x.cid, c.req.param('id')!, await c.req.json<any>()));
  });
  app.post('/books/payroll/runs', officeOnly, async (c) => {
    const x = await ctx(c);
    await books.ensureBooks(x.cid);
    return c.json(await payroll.recordRun(x.cid, await c.req.json<any>(), x.userId, x.today), 201);
  });
  app.post('/books/payroll/runs/:id/void', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await payroll.voidRun(x.cid, c.req.param('id')!, x.userId, x.today));
  });
  app.post('/books/payroll/remittances', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await payroll.recordRemittance(x.cid, await c.req.json<any>(), x.userId), 201);
  });
  app.post('/books/payroll/remittances/:id/void', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await payroll.voidRemittance(x.cid, c.req.param('id')!, x.userId, x.today));
  });

  // ---- QuickBooks cutover (the owner posts and undoes it)
  app.post('/books/cutover/preview', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await cutover.previewCutover(x.cid, await c.req.json<any>(), x.today));
  });
  app.post('/books/cutover', officeOnly, async (c) => {
    const x = await ctx(c);
    await owner(x, 'bring balances over from QuickBooks');
    return c.json(await cutover.commitCutover(x.cid, await c.req.json<any>(), x.userId, x.today), 201);
  });
  app.get('/books/cutovers', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ cutovers: await cutover.listCutovers(x.cid) });
  });
  app.post('/books/cutovers/:id/undo', officeOnly, async (c) => {
    const x = await ctx(c);
    await owner(x, 'undo the QuickBooks cutover');
    return c.json(await cutover.undoCutover(x.cid, c.req.param('id')!, x.userId, x.today));
  });

  // ---- month close and the accountant export
  app.get('/books/months', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json({ closes: await closing.listCloses(x.cid) });
  });
  app.get('/books/months/:period', officeOnly, async (c) => {
    const x = await ctx(c);
    return c.json(await closing.readiness(x.cid, c.req.param('period')!, x.tz, x.today));
  });
  app.post('/books/months/:period/close', officeOnly, async (c) => {
    const x = await ctx(c);
    await owner(x, 'close the books');
    return c.json(await closing.closeMonth(x.cid, c.req.param('period')!, x.userId, x.tz, x.today));
  });
  app.get('/books/export', officeOnly, async (c) => {
    const x = await ctx(c);
    const from = day(c.req.query('from')) ?? `${x.today.slice(0, 7)}-01`, to = day(c.req.query('to')) ?? x.today;
    const data = closing.zip(await closing.exportFiles(x.cid, from, to, x.tz, x.today));
    return c.body(data as unknown as ArrayBuffer, 200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="books-${from}-to-${to}.zip"` });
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
