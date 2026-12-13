// Books taxes (plan 17, phase 3): HVUT (Form 2290) per truck, 1099 totals from the ledger, and the tax worksheet
// (MCPBooks tax-worksheets.js): each income and expense account mapped to a line of the business's tax form.
import { BooksError, isDay, lockBooks, postIn, reverseIn } from './books';
import { cashLedger } from './books-reports';
import { sweep } from './books-sync';
import { id, json, sql } from './db';

type Tx = any;

// ---------------------------------------------------------------- HVUT (Form 2290)

/**
 * Heavy vehicle use tax for one vehicle and tax period (July to June), in cents. $100 at 55,000 lb, $22 more for each
 * 1,000 lb or part over that, $550 over 75,000 lb; prorated by the months left when first used after July (Table I);
 * $0 under 55,000 lb or when suspended (5,000 miles or less). Logging vehicles' lower rates aren't covered.
 */
export function hvutTax(weightLbs: number, firstUsedMonth: number, suspended = false): number {
  if (suspended || weightLbs < 55000) return 0;
  const annual = weightLbs > 75000 ? 55000 : 10000 + 2200 * Math.ceil((weightLbs - 55000) / 1000);
  const months = firstUsedMonth >= 7 ? 19 - firstUsedMonth : 7 - firstUsedMonth;
  return Math.round((annual * months) / 12);
}

/** When the 2290 is due: August 31 for vehicles first used in July, else the end of the month after first use. */
export function hvutDue(periodYear: number, firstUsedMonth: number) {
  if (firstUsedMonth === 7) return `${periodYear}-08-31`;
  const y = firstUsedMonth >= 7 ? periodYear : periodYear + 1;
  return new Date(Date.UTC(y, firstUsedMonth + 1, 0)).toISOString().slice(0, 10);
}

const KG_TO_LB = 2.20462;
const periodOf = (today: string) => (Number(today.slice(5, 7)) >= 7 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) - 1);

/** The trucks' HVUT for a tax period: each truck's default weight and tax, and the payments recorded. */
export async function hvutWorksheet(companyId: string, periodYear: number | undefined, today: string) {
  const period = periodYear ?? periodOf(today);
  if (!Number.isInteger(period) || period < 2000 || period > 2100) throw new BooksError(400, 'Pick the tax period (the year it starts in July).');
  const trucks = await sql`select id, unit, "grossWeightKg" from trucks where "companyId" = ${companyId} and active order by lower(unit)`;
  const filings = await sql`select h.id, h."paidOn"::text as "paidOn", h."totalCents"::bigint as total, h.lines, h."voidedAt", f.name as "fundingName"
    from books_hvut h join books_accounts f on f.id = h."fundingAccountId" where h."companyId" = ${companyId} and h."periodYear" = ${period} order by h."createdAt"`;
  const paid = new Map<string, { filingId: string; amountCents: number }>();
  for (const f of filings) if (!f.voidedAt) for (const l of (typeof f.lines === 'string' ? JSON.parse(f.lines) : f.lines) as any[]) paid.set(l.truckId, { filingId: f.id, amountCents: l.amountCents });
  return {
    periodYear: period, label: `July ${period} – June ${period + 1}`, dueDate: hvutDue(period, 7),
    trucks: trucks.map((t: any) => {
      // The routing weight in pounds, rounded up to the next 10 lb (kilograms convert with noise: 36,287 kg is 79,999 lb).
      const weightLbs = t.grossWeightKg ? Math.ceil(Math.round(t.grossWeightKg * KG_TO_LB) / 10) * 10 : null;
      return { truckId: t.id, unit: t.unit, weightLbs, taxCents: weightLbs ? hvutTax(weightLbs, 7) : 0, paid: paid.get(t.id) ?? null };
    }),
    filings: filings.map((f: any) => ({ id: f.id, paidOn: f.paidOn, totalCents: Number(f.total), fundingName: f.fundingName, voided: !!f.voidedAt,
      lines: (typeof f.lines === 'string' ? JSON.parse(f.lines) : f.lines) })),
  };
}

export interface HvutIn { periodYear?: number; paidOn?: string; fundingAccountId?: string; lines?: { truckId?: string; weightLbs?: number; firstUsedMonth?: number; suspended?: boolean }[] }

/** Record a 2290 payment: Dr Permits, licenses and HVUT per truck (tagged) / Cr the register. */
export async function recordHvut(companyId: string, b: HvutIn, actorId: string) {
  const period = Number(b.periodYear);
  if (!Number.isInteger(period) || period < 2000 || period > 2100) throw new BooksError(400, 'Pick the tax period (the year it starts in July).');
  if (!isDay(b.paidOn)) throw new BooksError(400, 'Pick the day it was paid.');
  if (!Array.isArray(b.lines) || !b.lines.length || b.lines.length > 500) throw new BooksError(400, 'Pick the trucks this return covers.');
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const ids = b.lines!.map((l) => String(l.truckId ?? ''));
    if (new Set(ids).size !== ids.length) throw new BooksError(400, 'A truck is listed twice.');
    const trucks = new Map<string, string>((await tx`select id, unit from trucks where "companyId" = ${companyId} and id in ${tx(ids)}`).map((t: any) => [t.id, t.unit]));
    if (trucks.size !== ids.length) throw new BooksError(400, 'A truck on this return is not in this company.');
    const already = await tx`select lines from books_hvut where "companyId" = ${companyId} and "periodYear" = ${period} and "voidedAt" is null`;
    const done = new Set(already.flatMap((f: any) => ((typeof f.lines === 'string' ? JSON.parse(f.lines) : f.lines) as any[]).map((l) => l.truckId)));
    const lines = b.lines!.map((l) => {
      const weightLbs = Math.round(Number(l.weightLbs));
      const month = Number(l.firstUsedMonth ?? 7);
      if (!Number.isFinite(weightLbs) || weightLbs < 0 || weightLbs > 200000) throw new BooksError(400, 'Enter each truck’s taxable gross weight in pounds.');
      if (!Number.isInteger(month) || month < 1 || month > 12) throw new BooksError(400, 'The month first used is 1 to 12.');
      if (done.has(l.truckId)) throw new BooksError(409, `HVUT for ${trucks.get(l.truckId!)} is already recorded for this period.`);
      return { truckId: l.truckId!, unit: trucks.get(l.truckId!)!, weightLbs, firstUsedMonth: month, suspended: l.suspended === true,
        amountCents: hvutTax(weightLbs, month, l.suspended === true), dueDate: hvutDue(period, month) };
    });
    const total = lines.reduce((s, l) => s + l.amountCents, 0);
    const [fund] = await tx`select id, register, active from books_accounts where id = ${b.fundingAccountId ?? ''} and "companyId" = ${companyId}`;
    if (!fund || !fund.register || !fund.active) throw new BooksError(400, 'Pick the bank account or card it was paid from.');
    const [permits] = await tx`select id from books_accounts where "companyId" = ${companyId} and purpose = 'permits'`;
    const hid = id('bhv');
    const label = `HVUT ${period}–${String(period + 1).slice(2)}`;
    const entryId = total ? await postIn(tx, companyId, {
      date: b.paidOn!, description: `${label} (Form 2290)`, source: 'hvut', sourceKey: `hvut:${hid}`, actorId,
      lines: [...lines.filter((l) => l.amountCents).map((l) => ({ accountId: permits.id, amountCents: l.amountCents, memo: `${label} · ${l.unit}`, truckId: l.truckId })),
        { accountId: fund.id, amountCents: -total, memo: label }],
    }, { closedThrough }) : null;
    await tx`insert into books_hvut (id, "companyId", "periodYear", "paidOn", "fundingAccountId", lines, "totalCents", "entryId", "createdBy")
      values (${hid}, ${companyId}, ${period}, ${b.paidOn}, ${fund.id}, ${json(lines)}::jsonb, ${total}, ${entryId}, ${actorId})`;
    return { id: hid, entryId, totalCents: total, lines };
  });
}

export async function voidHvut(companyId: string, hvutId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [h] = await tx`select id, "entryId", "voidedAt" from books_hvut where id = ${hvutId} and "companyId" = ${companyId} for update`;
    if (!h) throw new BooksError(404, 'HVUT payment not found.');
    if (h.voidedAt) throw new BooksError(409, 'This HVUT payment is already void.');
    const voidEntryId = h.entryId ? await reverseIn(tx, companyId, h.entryId, { actorId, today, closedThrough, via: 'hvut' }) : null;
    await tx`update books_hvut set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${h.id}`;
    return { id: h.id, voidEntryId };
  });
}

// ---------------------------------------------------------------- 1099 totals

/** $600 for payments through 2025; $2,000 from 2026 (payments after December 31, 2025). */
export const threshold1099 = (year: number) => (year >= 2026 ? 200000 : 60000);

/**
 * Who may need a 1099-NEC for a calendar year, from the ledger:
 *   contractor and owner-operator drivers: driver pay to contractors on a cash basis (paid in the year), per driver,
 *   with their reimbursements shown apart (not included);
 *   vendors marked for 1099: bill payments and expenses paid to them in the year, except by card (reported on 1099-K).
 */
export async function report1099(companyId: string, q: { year?: number; threshold?: number }) {
  const year = Number(q.year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new BooksError(400, 'Pick the year.');
  const threshold = q.threshold !== undefined && q.threshold !== null && !Number.isNaN(Number(q.threshold)) ? Math.round(Number(q.threshold) * 100) : threshold1099(year);
  await sweep(companyId);
  const from = `${year}-01-01`, to = `${year}-12-31`;
  const purposes = new Map<string, string>((await sql`select id, purpose from books_accounts where "companyId" = ${companyId} and purpose is not null`).map((a: any) => [a.id, a.purpose]));
  const pay = new Map<string, number>(), reimb = new Map<string, number>();
  for (const l of await cashLedger(companyId)) {
    if (l.date < from || l.date > to || !l.driverId) continue;
    const p = purposes.get(l.accountId);
    if (p === 'driver-pay-contractor') pay.set(l.driverId, (pay.get(l.driverId) ?? 0) + l.amountCents);
    else if (p === 'fuel' || p === 'lumper' || p === 'reimbursements') reimb.set(l.driverId, (reimb.get(l.driverId) ?? 0) + l.amountCents);
  }
  const driverIds = [...pay.keys()].filter((k) => pay.get(k));
  const drivers = driverIds.length ? await sql`select id, name, "payType" from users where id in ${sql(driverIds)}` : [];
  const vendors = await sql`select v.id, v.name, v."w9OnFile",
      coalesce((select sum(p."totalCents") filter (where f.register <> 'card') from books_bill_payments p join books_accounts f on f.id = p."fundingAccountId"
        where p."vendorId" = v.id and p."voidedAt" is null and p.date between ${from}::date and ${to}::date), 0)::bigint as bills,
      coalesce((select sum(p."totalCents") filter (where f.register = 'card') from books_bill_payments p join books_accounts f on f.id = p."fundingAccountId"
        where p."vendorId" = v.id and p."voidedAt" is null and p.date between ${from}::date and ${to}::date), 0)::bigint as "billsCard",
      coalesce((select sum(x."totalCents") filter (where f.register <> 'card') from books_expenses x join books_accounts f on f.id = x."fundingAccountId"
        where x."companyId" = v."companyId" and lower(x.payee) = lower(v.name) and x."voidedAt" is null and x.date between ${from}::date and ${to}::date), 0)::bigint as expenses,
      coalesce((select sum(x."totalCents") filter (where f.register = 'card') from books_expenses x join books_accounts f on f.id = x."fundingAccountId"
        where x."companyId" = v."companyId" and lower(x.payee) = lower(v.name) and x."voidedAt" is null and x.date between ${from}::date and ${to}::date), 0)::bigint as "expensesCard"
    from books_vendors v where v."companyId" = ${companyId} and v."is1099" order by lower(v.name)`;
  const payees = [
    ...drivers.map((d: any) => ({ kind: 'driver' as const, id: d.id, name: d.name, payType: d.payType ?? 'contractor', paidCents: pay.get(d.id) ?? 0, reimbursementsCents: reimb.get(d.id) ?? 0, cardCents: 0, w9OnFile: null as boolean | null })),
    ...vendors.map((v: any) => ({ kind: 'vendor' as const, id: v.id, name: v.name, payType: null, paidCents: Number(v.bills) + Number(v.expenses), reimbursementsCents: 0,
      cardCents: Number(v.billsCard) + Number(v.expensesCard), w9OnFile: !!v.w9OnFile })),
  ].map((p) => ({ ...p, reportable: p.paidCents >= threshold })).sort((a, b) => b.paidCents - a.paidCents);
  return { year, thresholdCents: threshold, payees, reportable: payees.filter((p) => p.reportable).length };
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : s;
};

export function csv1099(r: Awaited<ReturnType<typeof report1099>>) {
  const rows = [['Name', 'Kind', 'Paid in ' + r.year, 'Reportable (>= threshold)', 'W-9 on file', 'Paid by card (not included)', 'Driver reimbursements (not included)']];
  for (const p of r.payees) rows.push([p.name, p.kind === 'driver' ? `Driver (${p.payType})` : 'Vendor', (p.paidCents / 100).toFixed(2), p.reportable ? 'yes' : 'no',
    p.w9OnFile === null ? '' : p.w9OnFile ? 'yes' : 'no', (p.cardCents / 100).toFixed(2), (p.reimbursementsCents / 100).toFixed(2)]);
  return rows.map((r2) => r2.map(csvCell).join(',')).join('\n') + '\n';
}

// ---------------------------------------------------------------- tax worksheet

interface Line { number: string; label: string; type: 'income' | 'expense'; sign: number }
const inc = (number: string, label: string, sign = 1): Line => ({ number, label, type: 'income', sign });
const exp = (rows: [string, string][]): Line[] => rows.map(([number, label]) => ({ number, label, type: 'expense', sign: 1 }));

/** Line numbers from the final 2025 IRS forms (MCPBooks). Only operating profit and loss lines are mapped. */
export const FORMS: Record<string, { name: string; lines: Line[] }> = {
  'schedule-c': { name: 'Schedule C (Form 1040)', lines: [
    inc('1', 'Gross receipts or sales'), inc('2', 'Returns and allowances', -1), inc('6', 'Other income'),
    ...exp([['8', 'Advertising'], ['9', 'Car and truck expenses'], ['10', 'Commissions and fees'], ['11', 'Contract labor'], ['13', 'Depreciation and section 179 expense'],
      ['14', 'Employee benefit programs'], ['15', 'Insurance (other than health)'], ['16a', 'Mortgage interest'], ['16b', 'Other interest'], ['17', 'Legal and professional services'],
      ['18', 'Office expense'], ['19', 'Pension and profit-sharing plans'], ['20a', 'Rent or lease: vehicles, machinery, and equipment'], ['20b', 'Rent or lease: other business property'],
      ['21', 'Repairs and maintenance'], ['22', 'Supplies'], ['23', 'Taxes and licenses'], ['24a', 'Travel'], ['24b', 'Deductible meals'], ['25', 'Utilities'], ['26', 'Wages'],
      ['27b', 'Other expenses (Part V)']]),
  ] },
  '1065': { name: 'Form 1065', lines: [
    inc('1a', 'Gross receipts or sales'), inc('1b', 'Returns and allowances', -1), inc('7', 'Other income (loss)'),
    ...exp([['9', 'Salaries and wages'], ['10', 'Guaranteed payments to partners'], ['11', 'Repairs and maintenance'], ['12', 'Bad debts'], ['13', 'Rent'], ['14', 'Taxes and licenses'],
      ['15', 'Interest'], ['16a', 'Depreciation'], ['18', 'Retirement plans'], ['19', 'Employee benefit programs'], ['21', 'Other deductions']]),
  ] },
  '1120': { name: 'Form 1120', lines: [
    inc('1a', 'Gross receipts or sales'), inc('1b', 'Returns and allowances', -1), inc('10', 'Other income'),
    ...exp([['12', 'Compensation of officers'], ['13', 'Salaries and wages'], ['14', 'Repairs and maintenance'], ['15', 'Bad debts'], ['16', 'Rents'], ['17', 'Taxes and licenses'],
      ['18', 'Interest'], ['20', 'Depreciation'], ['22', 'Advertising'], ['23', 'Pension and profit-sharing plans'], ['24', 'Employee benefit programs'], ['26', 'Other deductions']]),
  ] },
  '1120-s': { name: 'Form 1120-S', lines: [
    inc('1a', 'Gross receipts or sales'), inc('1b', 'Returns and allowances', -1), inc('5', 'Other income (loss)'),
    ...exp([['7', 'Compensation of officers'], ['8', 'Salaries and wages'], ['9', 'Repairs and maintenance'], ['10', 'Bad debts'], ['11', 'Rents'], ['12', 'Taxes and licenses'],
      ['13', 'Interest'], ['14', 'Depreciation'], ['16', 'Advertising'], ['17', 'Pension and profit-sharing plans'], ['18', 'Employee benefit programs'], ['20', 'Other deductions']]),
  ] },
};

/** Where each trucking account goes by default, per form. Gain on equipment sold is left off (Form 4797). */
const DEFAULTS: Record<string, Record<string, string>> = {
  'schedule-c': {
    linehaul: '1', accessorial: '1', 'other-income': '6', 'driver-pay-employee': '26', 'driver-pay-contractor': '11', fuel: '9', tolls: '9', lumper: '27b',
    reimbursements: '27b', repairs: '21', insurance: '15', 'equipment-payments': '20a', permits: '23', ifta: '23', 'factoring-fees': '27b', office: '18',
    'bad-debt': '27b', depreciation: '13', interest: '16b', 'office-wages': '26', 'payroll-taxes': '23',
  },
  '1065': {
    linehaul: '1a', accessorial: '1a', 'other-income': '7', 'driver-pay-employee': '9', 'driver-pay-contractor': '21', fuel: '21', tolls: '21', lumper: '21',
    reimbursements: '21', repairs: '11', insurance: '21', 'equipment-payments': '13', permits: '14', ifta: '14', 'factoring-fees': '21', office: '21',
    'bad-debt': '12', depreciation: '16a', interest: '15', 'office-wages': '9', 'payroll-taxes': '14',
  },
  '1120': {
    linehaul: '1a', accessorial: '1a', 'other-income': '10', 'driver-pay-employee': '13', 'driver-pay-contractor': '26', fuel: '26', tolls: '26', lumper: '26',
    reimbursements: '26', repairs: '14', insurance: '26', 'equipment-payments': '16', permits: '17', ifta: '17', 'factoring-fees': '26', office: '26',
    'bad-debt': '15', depreciation: '20', interest: '18', 'office-wages': '13', 'payroll-taxes': '17',
  },
  '1120-s': {
    linehaul: '1a', accessorial: '1a', 'other-income': '5', 'driver-pay-employee': '8', 'driver-pay-contractor': '20', fuel: '20', tolls: '20', lumper: '20',
    reimbursements: '20', repairs: '9', insurance: '20', 'equipment-payments': '11', permits: '12', ifta: '12', 'factoring-fees': '20', office: '20',
    'bad-debt': '10', depreciation: '14', interest: '13', 'office-wages': '8', 'payroll-taxes': '12',
  },
};

const formOf = (f: unknown) => {
  const form = typeof f === 'string' && FORMS[f] ? f : f === undefined || f === null || f === '' ? 'schedule-c' : null;
  if (!form) throw new BooksError(400, 'Pick a form: Schedule C, 1065, 1120 or 1120-S.');
  return form;
};

/** Totals per line of a tax form for a year, from profit and loss on a basis, with each account's mapping. */
export async function taxWorksheet(companyId: string, q: { form?: string; year?: number; basis?: string }, profit: (from: string, to: string, basis: string) => Promise<any>) {
  const form = formOf(q.form);
  const year = Number(q.year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new BooksError(400, 'Pick the tax year.');
  const basis = q.basis === 'accrual' ? 'accrual' : 'cash';
  const sheet = FORMS[form];
  const pl = await profit(`${year}-01-01`, `${year}-12-31`, basis);
  const accts = new Map<string, { purpose: string | null; type: string }>(
    (await sql`select id, purpose, type from books_accounts where "companyId" = ${companyId}`).map((a: any) => [a.id, { purpose: a.purpose ?? null, type: a.type }]));
  const saved = new Map<string, string | null>(
    (await sql`select "accountId", line from books_tax_mappings where "companyId" = ${companyId} and form = ${form}`).map((m: any) => [m.accountId, m.line ?? null]));
  const totals = new Map(sheet.lines.map((l) => [l.number, { ...l, cents: 0 }]));
  const rows = [...pl.income.map((a: any) => ({ ...a, type: 'income' })), ...pl.expense.map((a: any) => ({ ...a, type: 'expense' }))].map((a: any) => {
    const purpose = accts.get(a.id)?.purpose ?? null;
    const suggested = purpose ? DEFAULTS[form][purpose] ?? null : null;
    const line = saved.has(a.id) ? saved.get(a.id)! : suggested;
    const target = line ? totals.get(line) : undefined;
    if (target) target.cents += a.cents * target.sign;
    return { id: a.id, code: a.code, name: a.name, type: a.type, cents: a.cents, line: target ? line : null, mapping: saved.has(a.id) ? 'manual' : suggested ? 'default' : 'unmapped' };
  });
  const unmapped = rows.filter((r) => !r.line);
  return {
    form, name: sheet.name, year, basis, note: 'Line numbers are from the 2025 forms. Check them against the form you file.',
    lines: [...totals.values()].map((l) => ({ number: l.number, label: l.label, type: l.type, cents: l.cents })),
    accounts: rows, netCents: pl.netCents,
    unmappedCents: unmapped.reduce((s, r) => s + (r.type === 'income' ? r.cents : -r.cents), 0), unmappedCount: unmapped.filter((r) => r.cents).length,
    // In this order: numeric-looking keys would otherwise come first.
    forms: ['schedule-c', '1065', '1120', '1120-s'].map((k) => ({ form: k, name: FORMS[k].name })),
  };
}

/** Put an account on a line of a form (line null: leave it off the worksheet on purpose). */
export async function mapAccount(companyId: string, b: { form?: string; accountId?: string; line?: string | null }) {
  const form = formOf(b.form);
  const [a] = await sql`select id, type from books_accounts where id = ${b.accountId ?? ''} and "companyId" = ${companyId}`;
  if (!a || (a.type !== 'income' && a.type !== 'expense')) throw new BooksError(400, 'Pick an income or expense account.');
  const line = b.line === undefined ? undefined : b.line;
  if (line === undefined) {
    await sql`delete from books_tax_mappings where "companyId" = ${companyId} and form = ${form} and "accountId" = ${a.id}`;
    return { form, accountId: a.id, line: null, mapping: 'default' };
  }
  if (line !== null && !FORMS[form].lines.some((l) => l.number === line && l.type === a.type)) throw new BooksError(400, 'Pick a line for this kind of account.');
  await sql`insert into books_tax_mappings ("companyId", form, "accountId", line) values (${companyId}, ${form}, ${a.id}, ${line})
    on conflict ("companyId", form, "accountId") do update set line = excluded.line`;
  return { form, accountId: a.id, line, mapping: 'manual' };
}
