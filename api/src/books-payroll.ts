// Books payroll for office staff (plan 17, phase 4), MCPBooks payroll.js "record a payroll register": HaulBook
// records what the payroll provider ran; it does not calculate withholding.
//   A run: Dr Office wages (gross), Dr Employer payroll taxes / Cr the register (net pay), Cr Payroll taxes payable
//   (withheld + employer), Cr Payroll deductions payable. With taxesPaidNow (the provider debits the taxes on pay
//   day) the register is credited the taxes too and nothing stays payable for them.
//   A remittance: Dr Payroll taxes payable, Dr Payroll deductions payable / Cr the register.
// Both are voided by reversal from Payroll (reverseIn refuses them elsewhere, and once matched or reconciled).
import { BooksError, isDay, lockBooks, postIn, reverseIn, toCents } from './books';
import { id, json, sql } from './db';

type Tx = any;

async function acct(tx: Tx, companyId: string, purpose: string) {
  const [a] = await tx`select id from books_accounts where "companyId" = ${companyId} and purpose = ${purpose}`;
  if (!a) throw new BooksError(409, 'Books are not set up for this company yet.');
  return a.id as string;
}
async function register(tx: Tx, companyId: string, accountId?: string) {
  const [f] = await tx`select id, register, active from books_accounts where id = ${accountId ?? ''} and "companyId" = ${companyId}`;
  if (!f || f.register !== 'bank' || !f.active) throw new BooksError(400, 'Pick the bank account payroll was paid from.');
  return f.id as string;
}

// ---------------------------------------------------------------- employees

export async function listEmployees(companyId: string, year: number) {
  const emps = await sql`select e.id, e.name, e.title, e."userId", e.active, u.email from books_employees e left join users u on u.id = e."userId"
    where e."companyId" = ${companyId} order by e.active desc, lower(e.name)`;
  const runs = await sql`select lines from books_payroll_runs where "companyId" = ${companyId} and "voidedAt" is null
    and "payDate" between ${`${year}-01-01`}::date and ${`${year}-12-31`}::date`;
  const ytd = new Map<string, { gross: number; withheld: number; deductions: number; employer: number; net: number; runs: number }>();
  for (const r of runs) {
    for (const l of (typeof r.lines === 'string' ? JSON.parse(r.lines) : r.lines) as any[]) {
      const t = ytd.get(l.employeeId) ?? { gross: 0, withheld: 0, deductions: 0, employer: 0, net: 0, runs: 0 };
      t.gross += l.grossCents; t.withheld += l.withheldCents; t.deductions += l.deductionsCents; t.employer += l.employerCents; t.net += l.netCents; t.runs++;
      ytd.set(l.employeeId, t);
    }
  }
  return emps.map((e: any) => {
    const t = ytd.get(e.id) ?? { gross: 0, withheld: 0, deductions: 0, employer: 0, net: 0, runs: 0 };
    return { id: e.id, name: e.name, title: e.title || undefined, userId: e.userId ?? undefined, email: e.email ?? undefined, active: e.active,
      ytd: { year, grossCents: t.gross, withheldCents: t.withheld, deductionsCents: t.deductions, employerCents: t.employer, netCents: t.net, runs: t.runs } };
  });
}

export async function addEmployee(companyId: string, b: { name?: string; title?: string; userId?: string }) {
  const name = (b.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (!name) throw new BooksError(400, 'Enter the employee’s name.');
  const [dup] = await sql`select 1 from books_employees where "companyId" = ${companyId} and lower(name) = lower(${name})`;
  if (dup) throw new BooksError(409, `${name} is already on payroll.`);
  let userId: string | null = null;
  if (b.userId) {
    const [u] = await sql`select id from users where id = ${b.userId} and "companyId" = ${companyId} and role <> 'driver'`;
    if (!u) throw new BooksError(400, 'That person is not an office user in this company.');
    userId = u.id;
  }
  const eid = id('bem');
  await sql`insert into books_employees (id, "companyId", name, title, "userId") values (${eid}, ${companyId}, ${name}, ${(b.title ?? '').trim().slice(0, 80)}, ${userId})`;
  return { id: eid, name };
}

export async function updateEmployee(companyId: string, employeeId: string, b: { name?: string; title?: string; active?: boolean }) {
  const [e] = await sql`select id from books_employees where id = ${employeeId} and "companyId" = ${companyId}`;
  if (!e) throw new BooksError(404, 'Employee not found.');
  if (b.name !== undefined) {
    const name = b.name.trim().replace(/\s+/g, ' ').slice(0, 120);
    if (!name) throw new BooksError(400, 'Enter the employee’s name.');
    const [dup] = await sql`select 1 from books_employees where "companyId" = ${companyId} and lower(name) = lower(${name}) and id <> ${employeeId}`;
    if (dup) throw new BooksError(409, `${name} is already on payroll.`);
    await sql`update books_employees set name = ${name} where id = ${employeeId}`;
  }
  if (b.title !== undefined) await sql`update books_employees set title = ${b.title.trim().slice(0, 80)} where id = ${employeeId}`;
  if (b.active !== undefined) await sql`update books_employees set active = ${b.active === true} where id = ${employeeId}`;
  return { ok: true };
}

// ---------------------------------------------------------------- runs

export interface RunIn {
  payDate?: string; periodStart?: string; periodEnd?: string; reference?: string; provider?: string; fundingAccountId?: string; taxesPaidNow?: boolean;
  lines?: { employeeId?: string; gross?: number; withheld?: number; deductions?: number; employer?: number }[];
}

export async function recordRun(companyId: string, b: RunIn, actorId: string, today: string) {
  if (!isDay(b.payDate)) throw new BooksError(400, 'Pick the pay date.');
  if (b.payDate > today) throw new BooksError(400, 'The pay date is in the future.');
  if (!isDay(b.periodStart) || !isDay(b.periodEnd) || b.periodStart > b.periodEnd) throw new BooksError(400, 'Pick the pay period.');
  if (b.periodEnd > b.payDate) throw new BooksError(400, 'The pay period ends after the pay date.');
  const reference = (b.reference ?? '').trim().slice(0, 80);
  if (!reference) throw new BooksError(400, 'Enter the payroll register’s reference (the provider’s run or check number).');
  if (!Array.isArray(b.lines) || !b.lines.length || b.lines.length > 200) throw new BooksError(400, 'Add who was paid.');
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [dup] = await tx`select 1 from books_payroll_runs where "companyId" = ${companyId} and lower(reference) = lower(${reference}) and "voidedAt" is null`;
    if (dup) throw new BooksError(409, `Payroll ${reference} is already recorded.`);
    const ids = b.lines!.map((l) => String(l.employeeId ?? ''));
    if (new Set(ids).size !== ids.length) throw new BooksError(400, 'Each employee is on a run once.');
    const emps = new Map<string, string>((await tx`select id, name from books_employees where "companyId" = ${companyId} and id in ${tx(ids)}`).map((e: any) => [e.id, e.name]));
    if (emps.size !== ids.length) throw new BooksError(400, 'An employee on this run is not on payroll here.');
    const lines = b.lines!.map((l) => {
      const gross = toCents(l.gross ?? 0), withheld = toCents(l.withheld ?? 0), deductions = toCents(l.deductions ?? 0), employer = toCents(l.employer ?? 0);
      const name = emps.get(String(l.employeeId))!;
      if (gross <= 0) throw new BooksError(400, `Enter ${name}’s gross pay.`);
      if (withheld < 0 || deductions < 0 || employer < 0) throw new BooksError(400, 'Taxes and deductions can’t be negative.');
      const net = gross - withheld - deductions;
      if (net < 0) throw new BooksError(400, `${name}’s taxes and deductions are more than the gross pay.`);
      return { employeeId: String(l.employeeId), name, grossCents: gross, withheldCents: withheld, deductionsCents: deductions, employerCents: employer, netCents: net };
    });
    const sum = (k: 'grossCents' | 'withheldCents' | 'deductionsCents' | 'employerCents' | 'netCents') => lines.reduce((s, l) => s + l[k], 0);
    const gross = sum('grossCents'), withheld = sum('withheldCents'), deductions = sum('deductionsCents'), employer = sum('employerCents'), net = sum('netCents');
    const taxes = withheld + employer;
    const fund = await register(tx, companyId, b.fundingAccountId);
    const paidNow = b.taxesPaidNow === true;
    const runId = id('bpr');
    const entryId = await postIn(tx, companyId, {
      date: b.payDate!, description: `Payroll · ${reference}${b.provider?.trim() ? ` · ${b.provider.trim()}` : ''}`, source: 'payroll', sourceKey: `payroll:${runId}`, actorId,
      lines: [
        { accountId: await acct(tx, companyId, 'office-wages'), amountCents: gross, memo: `${b.periodStart} to ${b.periodEnd}` },
        { accountId: await acct(tx, companyId, 'payroll-taxes'), amountCents: employer, memo: 'Employer taxes' },
        { accountId: fund, amountCents: -(net + (paidNow ? taxes : 0)), memo: paidNow ? 'Net pay and taxes' : 'Net pay' },
        { accountId: await acct(tx, companyId, 'payroll-taxes-payable'), amountCents: paidNow ? 0 : -taxes, memo: 'Withheld and employer taxes' },
        { accountId: await acct(tx, companyId, 'payroll-deductions-payable'), amountCents: -deductions, memo: 'Deductions' },
      ],
    }, { closedThrough, allowControl: true });
    await tx`insert into books_payroll_runs (id, "companyId", "payDate", "periodStart", "periodEnd", reference, provider, "fundingAccountId", "taxesPaidNow", lines,
        "grossCents", "withheldCents", "deductionsCents", "employerCents", "netCents", "entryId", "createdBy")
      values (${runId}, ${companyId}, ${b.payDate}, ${b.periodStart}, ${b.periodEnd}, ${reference}, ${(b.provider ?? '').trim().slice(0, 80)}, ${fund}, ${paidNow},
        ${json(lines)}::jsonb, ${gross}, ${withheld}, ${deductions}, ${employer}, ${net}, ${entryId}, ${actorId})`;
    return { id: runId, entryId, grossCents: gross, netCents: net, taxesCents: taxes };
  });
}

export async function recordRemittance(companyId: string, b: { date?: string; fundingAccountId?: string; taxes?: number; deductions?: number; memo?: string }, actorId: string) {
  if (!isDay(b.date)) throw new BooksError(400, 'Pick the date it was paid.');
  const taxes = toCents(b.taxes ?? 0), deductions = toCents(b.deductions ?? 0);
  if (taxes < 0 || deductions < 0 || taxes + deductions <= 0) throw new BooksError(400, 'Enter what was paid.');
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const fund = await register(tx, companyId, b.fundingAccountId);
    const owed = await liabilitiesIn(tx, companyId);
    if (taxes > owed.taxesCents) throw new BooksError(409, `Only $${(owed.taxesCents / 100).toFixed(2)} of payroll taxes is owed.`);
    if (deductions > owed.deductionsCents) throw new BooksError(409, `Only $${(owed.deductionsCents / 100).toFixed(2)} of deductions is owed.`);
    const remId = id('bpm');
    const memo = (b.memo ?? '').trim().slice(0, 200);
    const entryId = await postIn(tx, companyId, {
      date: b.date!, description: `Payroll taxes paid${memo ? ` · ${memo}` : ''}`, source: 'payroll-remittance', sourceKey: `payroll-remittance:${remId}`, actorId,
      lines: [
        { accountId: await acct(tx, companyId, 'payroll-taxes-payable'), amountCents: taxes, memo: 'Taxes' },
        { accountId: await acct(tx, companyId, 'payroll-deductions-payable'), amountCents: deductions, memo: 'Deductions' },
        { accountId: fund, amountCents: -(taxes + deductions), memo: memo || 'Payroll taxes' },
      ],
    }, { closedThrough, allowControl: true });
    await tx`insert into books_payroll_remittances (id, "companyId", date, "fundingAccountId", "taxesCents", "deductionsCents", memo, "entryId", "createdBy")
      values (${remId}, ${companyId}, ${b.date}, ${fund}, ${taxes}, ${deductions}, ${memo}, ${entryId}, ${actorId})`;
    return { id: remId, entryId };
  });
}

/** What payroll still owes: taxes not paid with their run, and deductions, less remittances (none void). */
async function liabilitiesIn(tx: Tx, companyId: string) {
  const [r] = await tx`select
      coalesce((select sum("withheldCents" + "employerCents") from books_payroll_runs where "companyId" = ${companyId} and "voidedAt" is null and not "taxesPaidNow"), 0)::bigint as taxes,
      coalesce((select sum("deductionsCents") from books_payroll_runs where "companyId" = ${companyId} and "voidedAt" is null), 0)::bigint as deductions,
      coalesce((select sum("taxesCents") from books_payroll_remittances where "companyId" = ${companyId} and "voidedAt" is null), 0)::bigint as "paidTaxes",
      coalesce((select sum("deductionsCents") from books_payroll_remittances where "companyId" = ${companyId} and "voidedAt" is null), 0)::bigint as "paidDeductions"`;
  return { taxesCents: Number(r.taxes) - Number(r.paidTaxes), deductionsCents: Number(r.deductions) - Number(r.paidDeductions) };
}
export const payrollLiabilities = (companyId: string) => liabilitiesIn(sql, companyId);

export async function listPayroll(companyId: string) {
  const runs = await sql`select r.id, r."payDate"::text as "payDate", r."periodStart"::text as "periodStart", r."periodEnd"::text as "periodEnd", r.reference, r.provider,
      f.name as "fundingName", r."taxesPaidNow", r.lines, r."grossCents"::bigint as gross, r."withheldCents"::bigint as withheld, r."deductionsCents"::bigint as deductions,
      r."employerCents"::bigint as employer, r."netCents"::bigint as net, r."voidedAt"
    from books_payroll_runs r join books_accounts f on f.id = r."fundingAccountId" where r."companyId" = ${companyId} order by r."payDate" desc, r."createdAt" desc limit 200`;
  const rems = await sql`select m.id, m.date::text as date, f.name as "fundingName", m."taxesCents"::bigint as taxes, m."deductionsCents"::bigint as deductions, m.memo, m."voidedAt"
    from books_payroll_remittances m join books_accounts f on f.id = m."fundingAccountId" where m."companyId" = ${companyId} order by m.date desc, m."createdAt" desc limit 200`;
  return {
    owed: await liabilitiesIn(sql, companyId),
    runs: runs.map((r: any) => ({ id: r.id, payDate: r.payDate, periodStart: r.periodStart, periodEnd: r.periodEnd, reference: r.reference, provider: r.provider || undefined,
      fundingName: r.fundingName, taxesPaidNow: r.taxesPaidNow, grossCents: Number(r.gross), withheldCents: Number(r.withheld), deductionsCents: Number(r.deductions),
      employerCents: Number(r.employer), netCents: Number(r.net), voided: !!r.voidedAt, lines: typeof r.lines === 'string' ? JSON.parse(r.lines) : r.lines })),
    remittances: rems.map((m: any) => ({ id: m.id, date: m.date, fundingName: m.fundingName, taxesCents: Number(m.taxes), deductionsCents: Number(m.deductions), memo: m.memo || undefined, voided: !!m.voidedAt })),
  };
}

export async function voidRun(companyId: string, runId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [r] = await tx`select id, "entryId", "voidedAt", "taxesPaidNow", "withheldCents" + "employerCents" as taxes, "deductionsCents" as deductions
      from books_payroll_runs where id = ${runId} and "companyId" = ${companyId} for update`;
    if (!r) throw new BooksError(404, 'Payroll run not found.');
    if (r.voidedAt) throw new BooksError(409, 'This payroll run is already void.');
    // Voiding must not leave more paid than owed.
    const owed = await liabilitiesIn(tx, companyId);
    if ((!r.taxesPaidNow && owed.taxesCents < Number(r.taxes)) || owed.deductionsCents < Number(r.deductions)) {
      throw new BooksError(409, 'Its taxes or deductions were already paid. Void that payment first.');
    }
    const voidEntryId = await reverseIn(tx, companyId, r.entryId, { actorId, today, closedThrough, via: 'payroll' });
    await tx`update books_payroll_runs set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${r.id}`;
    return { id: r.id, voidEntryId };
  });
}

export async function voidRemittance(companyId: string, remId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [m] = await tx`select id, "entryId", "voidedAt" from books_payroll_remittances where id = ${remId} and "companyId" = ${companyId} for update`;
    if (!m) throw new BooksError(404, 'Payment not found.');
    if (m.voidedAt) throw new BooksError(409, 'This payment is already void.');
    const voidEntryId = await reverseIn(tx, companyId, m.entryId, { actorId, today, closedThrough, via: 'payroll-remittance' });
    await tx`update books_payroll_remittances set "voidedAt" = now(), "voidEntryId" = ${voidEntryId} where id = ${m.id}`;
    return { id: m.id, voidEntryId };
  });
}
