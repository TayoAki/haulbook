// Driver settlements (plan 10). One module owns driver pay maths: load pay (team split), approved extras,
// reimbursements kept apart from pay, deductions (one-off, recurring, escrow), adjustments, approval, export.
// HaulBook calculates, shows and exports. It never moves money: "paid" is a fact the office records.
import { plainCell } from './csv';
import { statementFromTemplate } from './template-render';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { ACCESSORIAL_LABELS, buildInvoiceLines, type AccessorialType } from './billing';
import { id, json, sql } from './db';
import { notify } from './push';
import { fileUrl, putFile } from './storage';

export class SettleError extends Error {
  constructor(public status: 404 | 409 | 422, msg: string) {
    super(msg);
  }
}

// ---------------------------------------------------------------- types

export type PayType = 'employee' | 'contractor' | 'owner_operator';
/**
 * Percent pay and the fuel surcharge (part of the rate): include = percent of the whole rate (the default),
 * exclude = percent of the line haul only, all = percent of the line haul plus the whole fuel surcharge.
 */
export type FscRule = 'include' | 'exclude' | 'all';
export type PayBasis = { kind: 'per_load' | 'per_mile' | 'percent'; rate: number; fsc?: FscRule };
export type LineKind = 'load' | 'extra' | 'reimbursement' | 'deduction' | 'adjustment';
export type DeductionKind = 'advance' | 'escrow' | 'chargeback' | 'recurring' | 'adjustment';
export const DEDUCTION_KINDS: DeductionKind[] = ['advance', 'escrow', 'chargeback', 'recurring', 'adjustment'];
export const PAY_TYPES: PayType[] = ['employee', 'contractor', 'owner_operator'];
export const PAID_METHODS = ['direct_deposit', 'check', 'payroll', 'other'] as const;

/**
 * One statement line. `amount` is what the line adds to the driver's net (deductions are negative).
 * `key` ties an automatic line to its source (load:<id>:<driver role>, extra:<id>, ded:<id>) so a re-draft
 * finds it again; office-added lines have manual = true.
 */
export interface Line {
  key: string;
  kind: LineKind;
  label: string;
  detail?: string;
  amount: number;
  loadId?: string;
  loadNumber?: string;
  date?: string;
  deductionId?: string;
  refStatementId?: string;
  receipt?: unknown;
  /** Rated freight bill (owner-operators paid a percentage only): the load's invoice lines. */
  rated?: { percent: number; lines: { label: string; detail?: string; amount: number }[]; total: number };
  /** Something the office should look at (no driver pay on the load...). */
  flag?: string;
  manual?: boolean;
  edited?: boolean;
}

export interface SettleSettings {
  enabled: boolean;
  /** Only pay loads whose POD is in. */
  podRequired: boolean;
  /** 0 = Sunday, 1 = Monday. */
  weekStartsOn: number;
  /** First week drafted: loads delivered before this are never pulled into a statement. */
  since?: string;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const money = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
const dateStr = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const shortCity = (c: string) => c.split(',')[0].trim();
export const isDay = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
export function addDays(day: string, n: number) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const weekOf = (day: string, startsOn: number) => addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() - startsOn + 7) % 7));
const shortDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

// ---------------------------------------------------------------- company, settings, drivers

async function companyRow(companyId: string) {
  const [c] = await sql`select id, name, "mcNumber", settings from companies where id = ${companyId}`;
  if (!c) throw new SettleError(404, 'Company not found');
  const settings = parse(c.settings) ?? {};
  return { id: c.id as string, name: c.name as string, mcNumber: c.mcNumber as string, settings, tz: (settings.timeZone as string) || 'America/Chicago' };
}

export const settleSettings = (settings: any): SettleSettings => ({ enabled: true, podRequired: false, weekStartsOn: 1, ...(settings?.settlements ?? {}) });

export async function saveSettings(companyId: string, patch: Partial<SettleSettings>) {
  const c = await companyRow(companyId);
  const cur = settleSettings(c.settings);
  const next: SettleSettings = { ...cur };
  if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
  if (patch.podRequired !== undefined) next.podRequired = !!patch.podRequired;
  if (patch.weekStartsOn !== undefined) {
    if (![0, 1].includes(Number(patch.weekStartsOn))) throw new SettleError(422, 'The pay week starts on Sunday (0) or Monday (1).');
    next.weekStartsOn = Number(patch.weekStartsOn);
  }
  await sql`update companies set settings = ${json({ ...c.settings, settlements: next })}::jsonb where id = ${companyId}`;
  return next;
}

/** Monday (or Sunday) of this week in the company's time zone. */
export async function currentWeek(companyId: string) {
  const c = await companyRow(companyId);
  const [r] = await sql`select (now() at time zone ${c.tz})::date::text as today`;
  return weekOf(r.today, settleSettings(c.settings).weekStartsOn);
}

export function cleanBasis(v: any): PayBasis | null {
  if (v === null || v === undefined || v === '') return null;
  if (!['per_load', 'per_mile', 'percent'].includes(v.kind)) throw new SettleError(422, 'Pay basis must be per load, per mile or percent.');
  const rate = Number(v.rate);
  if (!(rate >= 0) || (v.kind === 'percent' && rate > 100)) throw new SettleError(422, v.kind === 'percent' ? 'Percent must be between 0 and 100.' : 'Enter a pay rate.');
  if (v.fsc !== undefined && v.fsc !== null && !['include', 'exclude', 'all'].includes(v.fsc)) throw new SettleError(422, 'Fuel surcharge must be include, exclude or all.');
  return v.kind === 'percent' && v.fsc && v.fsc !== 'include' ? { kind: v.kind, rate, fsc: v.fsc } : { kind: v.kind, rate };
}

/** Driver pay type and default pay basis. Any person on the company can drive (owner-operators sign in as office). */
export async function setPay(companyId: string, userId: string, b: { payType?: unknown; payBasis?: unknown }) {
  const patch: Record<string, unknown> = {};
  if (b.payType !== undefined) {
    if (b.payType !== null && !PAY_TYPES.includes(b.payType as PayType)) throw new SettleError(422, 'Pay type must be employee, contractor or owner_operator.');
    patch.payType = b.payType;
  }
  const basis = b.payBasis === undefined ? undefined : cleanBasis(b.payBasis);
  const [u] = await sql`select id from users where id = ${userId} and "companyId" = ${companyId}`;
  if (!u) throw new SettleError(404, 'Driver not found');
  if (patch.payType !== undefined) await sql`update users set "payType" = ${patch.payType as string | null} where id = ${userId}`;
  if (basis !== undefined) await sql`update users set "payBasis" = ${basis ? json(basis) : null}::text::jsonb where id = ${userId}`;
  // A rule set after loads were booked reaches the loads that are still waiting for pay.
  const filled = basis ? await fillMissingPay(companyId, { driverId: userId }) : 0;
  const [r] = await sql`select id, name, "payType", "payBasis" from users where id = ${userId}`;
  return { id: r.id, name: r.name, payType: r.payType ?? undefined, payBasis: parse(r.payBasis) ?? undefined, filled };
}

/** Driver pay on a load from the driver's default: per load, per mile (load miles) or percent of the line haul. */
export function payFromBasis(basis: PayBasis | null | undefined, load: { rate?: unknown; miles?: unknown; fuelSurcharge?: unknown }) {
  if (!basis) return null;
  if (basis.kind === 'per_load') return r2(basis.rate);
  if (basis.kind === 'per_mile') return Number(load.miles) > 0 ? r2(basis.rate * Number(load.miles)) : null;
  const rate = Number(load.rate);
  if (!(rate > 0)) return null;
  const fsc = Math.min(Math.max(Number(load.fuelSurcharge) || 0, 0), rate);
  if (basis.fsc === 'exclude') return r2((basis.rate / 100) * (rate - fsc));
  if (basis.fsc === 'all') return r2((basis.rate / 100) * (rate - fsc) + fsc);
  return r2((basis.rate / 100) * rate);
}

export async function defaultPay(companyId: string, userId: unknown, load: { rate?: unknown; miles?: unknown; fuelSurcharge?: unknown }) {
  if (!userId) return null;
  const [u] = await sql`select "payBasis" from users where id = ${String(userId)} and "companyId" = ${companyId}`;
  return payFromBasis(parse(u?.payBasis), load);
}

/**
 * Pre-fill driver pay (and co-driver pay) from each driver's default when a driver is put on a load and no
 * pay was given. Pay typed by the office always wins; changing a default never rewrites a load.
 */
export async function prefillPay(companyId: string, patch: Record<string, any>, before: Record<string, any> = {}) {
  const merged = { ...before, ...patch };
  const blank = (k: string) => !(k in patch) || patch[k] === null || patch[k] === '';
  if (patch.driverId && patch.driverId !== before.driverId && blank('driverPay')) {
    const p = await defaultPay(companyId, patch.driverId, merged);
    if (p !== null) patch.driverPay = p;
  }
  if (patch.coDriverId && patch.coDriverId !== before.coDriverId && blank('coDriverPay')) {
    const p = await defaultPay(companyId, patch.coDriverId, merged);
    if (p !== null) patch.coDriverPay = p;
  }
  return patch;
}

/**
 * Pay from the pay rule for loads that have a driver and no pay: the load just saved, or every such load of one
 * driver after their rule was set. Pay already on a load is never changed. A load on an approved or paid statement
 * is settled and left alone. A per-mile rule waits until the load has miles. Returns how many loads got pay.
 */
export async function fillMissingPay(companyId: string, on: { loadId: string } | { driverId: string }) {
  const which = 'loadId' in on ? sql`l.id = ${on.loadId}` : sql`l."driverId" = ${on.driverId}`;
  const open = await sql`select l.id, l.rate, l.miles, l."fuelSurcharge", u."payBasis"
    from loads l join users u on u.id = l."driverId" and u."companyId" = l."companyId"
    where l."companyId" = ${companyId} and ${which} and l."driverPay" is null and u."payBasis" is not null
      and not exists (select 1 from settlements s where s."companyId" = l."companyId" and s."driverId" = l."driverId" and s.status in ('approved', 'paid')
        and s.lines @> jsonb_build_array(jsonb_build_object('loadId', l.id)))`;
  let filled = 0;
  for (const l of open as any[]) {
    const pay = payFromBasis(parse(l.payBasis), l);
    if (pay === null) continue;
    filled += (await sql`update loads set "driverPay" = ${pay} where id = ${l.id} and "driverPay" is null returning id`).length;
  }
  return filled;
}

// ---------------------------------------------------------------- pay maths

const REIMBURSE = new Set(['fuel', 'lumper']);
const EXTRA_LABEL: Record<string, string> = { tonu: 'TONU', fuel: 'Fuel reimbursement', lumper: 'Lumper reimbursement' };
export const DEDUCTION_LABELS: Record<DeductionKind, string> = { advance: 'Advance', escrow: 'Escrow', chargeback: 'Charge-back', recurring: 'Recurring deduction', adjustment: 'Adjustment' };

interface Person { id: string; name: string; payType?: PayType; payBasis?: PayBasis }

/**
 * Pay lines for each driver on a set of delivered loads: load pay (a team load with no co-driver pay splits the
 * driver pay evenly), approved extras the driver is paid for (split on team loads), and fuel / lumper
 * reimbursements (to the main driver), kept apart from pay.
 */
function payLines(loads: any[], accs: any[], people: Map<string, Person>) {
  const out = new Map<string, Line[]>();
  const push = (driverId: string, l: Line) => {
    if (!out.has(driverId)) out.set(driverId, []);
    out.get(driverId)!.push(l);
  };
  for (const l of loads) {
    const team = !!l.coDriverId && l.coDriverId !== l.driverId;
    // No pay on the load: the driver's pay rule, when it can be worked out (a per-mile rule needs the load's miles).
    const pay = num(l.driverPay) ?? payFromBasis(people.get(l.driverId)?.payBasis, l), coPay = num(l.coDriverPay);
    const split = team && coPay === null;
    const date = l.deliveredDay as string;
    const detail = `#${l.loadNumber} · ${shortCity(l.pickupCity)} → ${shortCity(l.deliveryCity)} · ${shortDay(date)}`;
    const mine = accs.filter((a) => a.loadId === l.id);
    const seats: { driverId: string; role: 'main' | 'co'; amount: number | null }[] = [];
    if (l.driverId) seats.push({ driverId: l.driverId, role: 'main', amount: split ? (pay === null ? null : r2(pay / 2)) : pay });
    if (team) seats.push({ driverId: l.coDriverId, role: 'co', amount: split ? (pay === null ? null : r2(pay - r2(pay / 2))) : coPay });
    for (const seat of seats) {
      const p = people.get(seat.driverId);
      const line: Line = { key: `load:${l.id}`, kind: 'load', label: team ? 'Team load pay' : 'Load pay', detail, amount: seat.amount ?? 0, loadId: l.id, loadNumber: l.loadNumber, date };
      if (seat.amount === null) line.flag = 'No driver pay on this load';
      // Owner-operators paid a percentage get the rated freight bill (49 CFR 376.12(g)). Nobody else sees a rate.
      if (p?.payType === 'owner_operator' && p.payBasis?.kind === 'percent') {
        const inv = buildInvoiceLines(l, mine).map((x) => ({ label: x.label, detail: x.detail, amount: Number(x.amount) }));
        line.rated = { percent: p.payBasis.rate, lines: inv, total: r2(inv.reduce((t, x) => t + x.amount, 0)) };
      }
      push(seat.driverId, line);
    }
    for (const a of mine) {
      const amt = r2(Number(a.quantity) * Number(a.driverRate));
      if (!(amt > 0)) continue;
      const reimb = REIMBURSE.has(a.type);
      const label = EXTRA_LABEL[a.type] ?? ACCESSORIAL_LABELS[a.type as AccessorialType] ?? a.type;
      const base = { key: `extra:${a.id}`, kind: (reimb ? 'reimbursement' : 'extra') as LineKind, label, loadId: l.id, loadNumber: l.loadNumber, date, receipt: a.receipt ? parse(a.receipt) : undefined };
      const unit = a.unit === 'hour' ? `${Number(a.quantity)} hr` : a.unit === 'day' ? `${Number(a.quantity)} d` : '';
      const d = `#${l.loadNumber}${unit ? ` · ${unit}` : ''}`;
      if (reimb || !team) {
        if (l.driverId) push(l.driverId, { ...base, detail: d, amount: amt });
      } else {
        const half = r2(amt / 2);
        if (l.driverId) push(l.driverId, { ...base, detail: `${d} · team split`, amount: half });
        push(l.coDriverId, { ...base, detail: `${d} · team split`, amount: r2(amt - half) });
      }
    }
  }
  return out;
}

export function totals(lines: Line[]) {
  let gross = 0, reimbursements = 0, deductions = 0;
  for (const l of lines) {
    if (l.kind === 'reimbursement') reimbursements += l.amount;
    else if (l.kind === 'deduction') deductions -= l.amount;
    else gross += l.amount;
  }
  gross = r2(gross); reimbursements = r2(reimbursements); deductions = r2(deductions);
  return { gross, reimbursements, deductions, net: r2(gross + reimbursements - deductions) };
}

async function peopleFor(companyId: string) {
  const list = await sql`select id, name, "payType", "payBasis", "pushToken" from users where "companyId" = ${companyId}`;
  return new Map<string, Person & { pushToken?: string }>(list.map((u: any) => [u.id, { id: u.id, name: u.name, payType: u.payType ?? undefined, payBasis: parse(u.payBasis) ?? undefined, pushToken: u.pushToken ?? undefined }]));
}

async function deliveredLoads(companyId: string, tz: string, fromDay: string, toDay: string) {
  return (await sql`select l.*, (l."deliveredAt" at time zone ${tz})::date::text as "deliveredDay",
      (select min(d."uploadedAt") from documents d where d."loadId" = l.id and d.type = 'pod') as "podAt"
    from loads l where l."companyId" = ${companyId} and l."deliveredAt" is not null
      and (l."deliveredAt" at time zone ${tz})::date >= ${fromDay}::date and (l."deliveredAt" at time zone ${tz})::date < ${toDay}::date
      and (l."driverId" is not null or l."coDriverId" is not null)
    order by l."deliveredAt"`) as any[];
}
/**
 * Plan 12 (IFTA): fuel the driver paid for and the office confirmed, paid back as a reimbursement line (not pay).
 * Keyed by the purchase, so it lands on one live statement only; purchases from a skipped week go on the next draft.
 */
async function fuelLines(companyId: string, tz: string, fromDay: string, toDay: string) {
  const list = (await sql`select f.id, f."driverId", f."totalAmount", f.gallons, f.jurisdiction, (f."purchasedAt" at time zone ${tz})::date::text as day
    from fuel_purchases f where f."companyId" = ${companyId} and f."paidBy" = 'driver' and f.status = 'confirmed' and f."driverId" is not null
      and (f."purchasedAt" at time zone ${tz})::date >= ${fromDay}::date and (f."purchasedAt" at time zone ${tz})::date < ${toDay}::date
    order by f."purchasedAt"`) as any[];
  const out = new Map<string, Line[]>();
  for (const f of list) {
    const amount = r2(Number(f.totalAmount ?? 0));
    if (!(amount > 0)) continue;
    const gal = f.gallons != null ? `${Number(f.gallons)} gal` : '';
    const line: Line = { key: `fuel:${f.id}`, kind: 'reimbursement', label: 'Fuel paid by driver', detail: [shortDay(f.day), f.jurisdiction, gal].filter(Boolean).join(' · '), amount, date: f.day };
    if (!out.has(f.driverId)) out.set(f.driverId, []);
    out.get(f.driverId)!.push(line);
  }
  return out;
}

async function approvedExtras(loadIds: string[]) {
  return loadIds.length ? ((await sql`select * from accessorials where "loadId" in ${sql(loadIds)} and status = 'approved' and "payDriver" order by "reportedAt"`) as any[]) : [];
}

/**
 * Today's weekly pay card (GET /reports/settlements): pay per driver for loads delivered in a time range.
 * Kept for companies that don't use statements; same pay maths as the statements.
 */
export async function weekReport(companyId: string, from: string, to: string) {
  const c = await companyRow(companyId);
  const loads = (await sql`select l.*, (l."deliveredAt" at time zone ${c.tz})::date::text as "deliveredDay" from loads l
    where l."companyId" = ${companyId} and l."deliveredAt" >= ${from} and l."deliveredAt" < ${to} and (l."driverId" is not null or l."coDriverId" is not null) order by l."deliveredAt"`) as any[];
  const people = await peopleFor(companyId);
  const lines = payLines(loads, await approvedExtras(loads.map((l) => l.id)), people);
  const drivers = [];
  for (const [driverId, ls] of lines) {
    const items = ls.filter((l) => l.kind === 'load').map((l) => {
      const load = loads.find((x) => x.id === l.loadId);
      const extras = r2(ls.filter((x) => x.kind !== 'load' && x.loadId === l.loadId).reduce((t, x) => t + x.amount, 0));
      return { loadId: l.loadId!, loadNumber: l.loadNumber!, deliveredAt: new Date(load.deliveredAt).toISOString(), route: `${load.pickupCity} → ${load.deliveryCity}`, pay: l.amount, extras, miles: load.miles ?? null, emptyMiles: load.deadheadMiles ?? null };
    });
    // Plan 11: miles per driver, so per-mile pay can be checked. A team load counts its miles for both drivers.
    const loadedMiles = items.reduce((t, i) => t + (i.miles ?? 0), 0), emptyMiles = items.reduce((t, i) => t + (i.emptyMiles ?? 0), 0);
    const linePay = r2(items.reduce((t, i) => t + i.pay, 0)), extrasPay = r2(items.reduce((t, i) => t + i.extras, 0));
    drivers.push({ driverId, name: people.get(driverId)?.name ?? 'Driver', loads: items.length, linePay, extrasPay, total: r2(linePay + extrasPay), loadedMiles, emptyMiles, items, fuelBack: 0, reimbursements: [] as any[] });
  }
  // Plan 12: driver-paid fuel the office confirmed is paid back. Its own field: a reimbursement, never part of pay `total`.
  const fuel = (await sql`select f.id, f."driverId", f."purchasedAt", f."totalAmount", f.gallons, f.jurisdiction from fuel_purchases f
    where f."companyId" = ${companyId} and f."paidBy" = 'driver' and f.status = 'confirmed' and f."purchasedAt" >= ${from} and f."purchasedAt" < ${to} order by f."purchasedAt"`) as any[];
  for (const f of fuel) {
    if (!f.driverId) continue;
    let d: any = drivers.find((x) => x.driverId === f.driverId);
    if (!d) drivers.push((d = { driverId: f.driverId, name: people.get(f.driverId)?.name ?? 'Driver', loads: 0, linePay: 0, extrasPay: 0, total: 0, loadedMiles: 0, emptyMiles: 0, items: [], fuelBack: 0, reimbursements: [] }));
    const amount = r2(Number(f.totalAmount ?? 0));
    d.fuelBack = r2(d.fuelBack + amount);
    d.reimbursements.push({ fuelId: f.id, purchasedAt: new Date(f.purchasedAt).toISOString(), amount, gallons: f.gallons != null ? Number(f.gallons) : null, jurisdiction: f.jurisdiction ?? null, label: 'Fuel paid by driver' });
  }
  return { from, to, drivers };
}

// ---------------------------------------------------------------- statements

const STATEMENT_COLS = sql`s.id, s.number, s."driverId", s."periodStart"::text as "periodStart", s."periodEnd"::text as "periodEnd", s.status, s.lines, s.held,
  s.gross, s.reimbursements, s.deductions, s.net, s."approvedBy", s."approvedAt", s."paidAt", s."paidMethod", s."paidRef", s."pdfKey", s."createdAt",
  u.name as "driverName", u."payType"`;

export interface Statement {
  id: string; number: string; driverId: string; driverName: string; payType?: PayType; periodStart: string; periodEnd: string;
  status: 'draft' | 'approved' | 'paid' | 'void'; lines: Line[]; held: string[];
  gross: number; reimbursements: number; deductions: number; net: number;
  approvedBy?: string; approvedAt?: string; paidAt?: string; paidMethod?: string; paidRef?: string; createdAt?: string;
}

function statementOut(r: any): Statement {
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : undefined);
  return {
    id: r.id as string,
    number: r.number as string,
    driverId: r.driverId as string,
    driverName: r.driverName as string,
    payType: (r.payType ?? undefined) as PayType | undefined,
    periodStart: dateStr(r.periodStart),
    periodEnd: dateStr(r.periodEnd),
    status: r.status as 'draft' | 'approved' | 'paid' | 'void',
    lines: (parse(r.lines) ?? []) as Line[],
    held: (parse(r.held) ?? []) as string[],
    gross: Number(r.gross), reimbursements: Number(r.reimbursements), deductions: Number(r.deductions), net: Number(r.net),
    approvedBy: r.approvedBy ?? undefined, approvedAt: iso(r.approvedAt), paidAt: iso(r.paidAt), paidMethod: r.paidMethod ?? undefined, paidRef: r.paidRef ?? undefined,
    createdAt: iso(r.createdAt),
  };
}

/** What a driver may see: no office notes, no hold list, rates only on their own percent-paid loads (already the only place they are). */
export function driverSafe(s: Statement) {
  const { held, approvedBy, ...rest } = s;
  return { ...rest, lines: s.lines.map(({ key, manual, edited, flag, ...l }) => l) };
}

export async function getStatement(companyId: string, statementId: string) {
  const [r] = await sql`select ${STATEMENT_COLS} from settlements s join users u on u.id = s."driverId" where s.id = ${statementId} and s."companyId" = ${companyId}`;
  if (!r) throw new SettleError(404, 'Statement not found');
  return statementOut(r);
}

export async function weekStatements(companyId: string, weekStart: string): Promise<Statement[]> {
  const list = await sql`select ${STATEMENT_COLS} from settlements s join users u on u.id = s."driverId"
    where s."companyId" = ${companyId} and s."periodStart" = ${weekStart}::date and s.status <> 'void' order by u.name`;
  return list.map(statementOut);
}

async function checkWeek(companyId: string, weekStart: unknown) {
  const c = await companyRow(companyId);
  const st = settleSettings(c.settings);
  if (!st.enabled) throw new SettleError(409, 'Settlements are turned off in Settings.');
  if (!isDay(weekStart)) throw new SettleError(422, 'Pick a week (YYYY-MM-DD).');
  if (weekOf(weekStart as string, st.weekStartsOn) !== weekStart) throw new SettleError(422, `A pay week starts on ${st.weekStartsOn === 1 ? 'Monday' : 'Sunday'}.`);
  const [r] = await sql`select (now() at time zone ${c.tz})::date::text as today`;
  const now = weekOf(r.today, st.weekStartsOn);
  if ((weekStart as string) > addDays(now, 7) || (weekStart as string) < addDays(now, -7 * 26)) throw new SettleError(422, 'Pick a week in the last six months.');
  return { c, st };
}

/**
 * Draft one statement per driver for a week. Idempotent: re-running rebuilds drafts (keeping the office's edits
 * and removals) and never touches approved or paid statements. A load, extra or deduction is on at most one live
 * statement per driver; anything not yet on one (a skipped week, a voided statement, a POD that came late) goes
 * on the next draft.
 */
export async function draftWeek(companyId: string, weekStart: string) {
  const { c, st } = await checkWeek(companyId, weekStart);
  const end = addDays(weekStart, 7);
  if (!st.since || st.since > weekStart)
    await sql`update companies set settings = ${json({ ...c.settings, settlements: { ...st, since: weekStart } })}::jsonb where id = ${companyId}`;
  const since = st.since && st.since < weekStart ? st.since : weekStart;
  const people = await peopleFor(companyId);
  const waiting: { driverId: string; loadId: string; loadNumber: string; reason: string }[] = [];

  await sql.begin(async (tx) => {
    // One draft run per company at a time.
    await tx`select pg_advisory_xact_lock(hashtext(${'settle:' + companyId}))`;
    const loads = await deliveredLoads(companyId, c.tz, since, end);
    const ready = st.podRequired ? loads.filter((l) => l.podAt) : loads;
    if (st.podRequired) for (const l of loads.filter((x) => !x.podAt)) for (const d of [l.driverId, l.coDriverId].filter(Boolean)) waiting.push({ driverId: d, loadId: l.id, loadNumber: l.loadNumber, reason: 'No POD yet' });
    const lines = payLines(ready, await approvedExtras(ready.map((l) => l.id)), people);
    for (const [driverId, fl] of await fuelLines(companyId, c.tz, since, end)) lines.set(driverId, [...(lines.get(driverId) ?? []), ...fl]);

    // Lines already on a live statement (other than this week's drafts, which are rebuilt).
    const existing = (await tx`select ${STATEMENT_COLS} from settlements s join users u on u.id = s."driverId" where s."companyId" = ${companyId} and s."periodStart" = ${weekStart}::date and s.status <> 'void'`).map(statementOut) as Statement[];
    const taken = new Map<string, number>();
    const usedRows = await tx`select s."driverId", e->>'key' as key, (e->>'amount')::numeric as amount from settlements s, jsonb_array_elements(s.lines) e
      where s."companyId" = ${companyId} and s.status <> 'void' and not (s.status = 'draft' and s."periodStart" = ${weekStart}::date)`;
    for (const u of usedRows) { const k = `${u.driverId}|${u.key}`; taken.set(k, (taken.get(k) ?? 0) + Number(u.amount)); }

    const oneOff = await tx`select * from deductions where "companyId" = ${companyId} and recurring is null and active
      and ("settlementId" is null or "settlementId" in (select id from settlements where "companyId" = ${companyId} and "periodStart" = ${weekStart}::date and status = 'draft'))
      order by "createdAt"`;
    const recurring = await tx`select * from deductions where "companyId" = ${companyId} and recurring is not null and active order by "createdAt"`;

    const drivers = new Set<string>([...lines.keys(), ...oneOff.map((d: any) => d.driverId), ...existing.map((s) => s.driverId)]);
    for (const driverId of drivers) {
      const cur = existing.find((s) => s.driverId === driverId);
      if (cur && cur.status !== 'draft') continue; // approved or paid: locked; leftovers go to next week
      const held = new Set(cur?.held ?? []);
      const fresh: Line[] = (lines.get(driverId) ?? []).filter((l) => !taken.has(`${driverId}|${l.key}`) && !held.has(l.key));
      const mineOneOff = oneOff.filter((d: any) => d.driverId === driverId && !held.has(`ded:${d.id}`) && !(d.settlementId && d.settlementId !== cur?.id));
      for (const d of mineOneOff) fresh.push(deductionLine(d));
      // A statement needs pay on it (or an office line): deductions alone wait for the driver's next pay.
      const hasPay = fresh.some((l) => l.kind !== 'deduction') || (cur?.lines ?? []).some((l) => l.manual);
      if (!hasPay) {
        if (cur) {
          await tx`update deductions set "settlementId" = null where "settlementId" = ${cur.id}`;
          await tx`delete from settlements where id = ${cur.id}`;
        }
        continue;
      }
      for (const d of recurring.filter((x: any) => x.driverId === driverId && !held.has(`ded:${x.id}`))) {
        const rec = parse(d.recurring) as { perWeek: number; target?: number };
        const soFar = -(taken.get(`${driverId}|ded:${d.id}`) ?? 0);
        const amount = rec.target ? Math.min(rec.perWeek, r2(rec.target - soFar)) : rec.perWeek;
        if (amount > 0) fresh.push({ ...deductionLine(d), amount: -r2(amount), detail: [d.note, rec.target ? `${money(r2(soFar + amount))} of ${money(rec.target)}` : ''].filter(Boolean).join(' · ') || undefined });
      }
      // Keep the office's own lines and edits.
      const merged: Line[] = fresh.map((l) => cur?.lines.find((x) => x.key === l.key && x.edited) ?? l);
      for (const m of cur?.lines ?? []) if (m.manual) merged.push(m);
      const t = totals(merged);
      let sid = cur?.id;
      if (cur) {
        await tx`update settlements set lines = ${json(merged)}::text::jsonb, gross = ${t.gross}, reimbursements = ${t.reimbursements}, deductions = ${t.deductions}, net = ${t.net} where id = ${cur.id}`;
      } else {
        sid = id('st');
        const [{ n }] = await tx`select count(*)::int + 1001 as n from settlements where "companyId" = ${companyId}`;
        await tx`insert into settlements (id, "companyId", "driverId", number, "periodStart", "periodEnd", status, lines, held, gross, reimbursements, deductions, net)
          values (${sid}, ${companyId}, ${driverId}, ${String(n)}, ${weekStart}::date, ${end}::date, 'draft', ${json(merged)}::text::jsonb, '[]'::jsonb, ${t.gross}, ${t.reimbursements}, ${t.deductions}, ${t.net})`;
      }
      const linked = mineOneOff.map((d: any) => d.id);
      await tx`update deductions set "settlementId" = null where "settlementId" = ${sid!} ${linked.length ? tx`and id not in ${tx(linked)}` : tx``}`;
      if (linked.length) await tx`update deductions set "settlementId" = ${sid!} where id in ${tx(linked)}`;
    }
  });
  return { weekStart, weekEnd: end, statements: await weekStatements(companyId, weekStart), waiting };
}

function deductionLine(d: any): Line {
  const kind = d.kind as DeductionKind;
  if (kind === 'adjustment')
    return { key: `ded:${d.id}`, kind: 'adjustment', label: 'Adjustment', detail: d.note ?? undefined, amount: r2(Number(d.amount)), deductionId: d.id, refStatementId: d.refStatementId ?? undefined };
  return { key: `ded:${d.id}`, kind: 'deduction', label: d.source === 'fuel_card' ? 'Fuel card' : DEDUCTION_LABELS[kind] ?? 'Deduction', detail: d.note ?? undefined, amount: -r2(Math.abs(Number(d.amount))), deductionId: d.id, receipt: d.receipt ? parse(d.receipt) : undefined };
}

async function lockedDraft(companyId: string, statementId: string) {
  const s = await getStatement(companyId, statementId);
  if (s.status !== 'draft') throw new SettleError(409, s.status === 'void' ? 'This statement was voided.' : 'Approved statements are locked. Add an adjustment instead; it goes on the next statement.');
  return s;
}

/**
 * The office edits a draft: send the whole list of lines. Changed lines are kept as edited, removed lines move
 * to the next week, and new lines (no key) are the office's own: an extra, a reimbursement, a deduction or an
 * adjustment. Load lines can be changed or removed, not added.
 */
export async function edit(companyId: string, statementId: string, incoming: unknown) {
  const s = await lockedDraft(companyId, statementId);
  if (!Array.isArray(incoming)) throw new SettleError(422, 'Send the statement lines.');
  const oo = s.payType === 'owner_operator';
  const out: Line[] = [];
  const seen = new Set<string>();
  for (const raw of incoming as any[]) {
    const amount = Number(raw?.amount);
    if (!Number.isFinite(amount) || Math.abs(amount) > 1e6) throw new SettleError(422, 'Each line needs an amount.');
    const label = String(raw?.label ?? '').trim().slice(0, 80);
    const detail = raw?.detail === undefined || raw?.detail === null ? undefined : String(raw.detail).trim().slice(0, 200) || undefined;
    const prev = raw?.key ? s.lines.find((l) => l.key === raw.key) : undefined;
    if (prev) {
      seen.add(prev.key);
      const amt = prev.kind === 'deduction' ? -Math.abs(amount) : amount;
      const changed = r2(amt) !== prev.amount || (label && label !== prev.label) || detail !== prev.detail;
      if (oo && prev.kind === 'deduction' && !detail) throw new SettleError(422, 'Owner-operator deductions need a note (what it is for).');
      out.push(changed ? { ...prev, amount: r2(amt), label: label || prev.label, detail, edited: true } : prev);
      continue;
    }
    const kind = raw?.kind as LineKind;
    if (!['extra', 'reimbursement', 'deduction', 'adjustment'].includes(kind)) throw new SettleError(422, 'Added lines are an extra, a reimbursement, a deduction or an adjustment.');
    if (!label) throw new SettleError(422, 'Each added line needs a label.');
    if (kind === 'deduction' && oo && !detail) throw new SettleError(422, 'Owner-operator charge-backs need a note (what it is for).');
    const amt = kind === 'deduction' ? -Math.abs(amount) : kind === 'adjustment' ? amount : Math.abs(amount);
    out.push({ key: raw?.key && String(raw.key).startsWith('manual:') ? String(raw.key) : `manual:${id('ln')}`, kind, label, detail, amount: r2(amt), manual: true });
  }
  const removed = s.lines.filter((l) => !seen.has(l.key) && !l.manual).map((l) => l.key);
  const held = [...new Set([...s.held, ...removed])];
  const releasedDeductions = s.lines.filter((l) => removed.includes(l.key) && l.deductionId && !l.key.startsWith('manual:')).map((l) => l.deductionId!);
  const t = totals(out);
  await sql`update settlements set lines = ${json(out)}::text::jsonb, held = ${json(held)}::text::jsonb, gross = ${t.gross}, reimbursements = ${t.reimbursements}, deductions = ${t.deductions}, net = ${t.net}
    where id = ${s.id} and status = 'draft'`;
  if (releasedDeductions.length) await sql`update deductions set "settlementId" = null where id in ${sql(releasedDeductions)} and "settlementId" = ${s.id}`;
  return getStatement(companyId, s.id);
}

// Pushes carry no amounts (plan 02): the driver opens the statement to see pay.
function notifyDriver(companyId: string, driverId: string, kind: 'statement_ready' | 'statement_paid', statementId: string) {
  notify(companyId, { kind, statementId, driverId });
}

/** Approve: the statement is locked, escrow deductions go into the driver's escrow ledger, the driver can see it. */
export async function approve(companyId: string, statementId: string, userId: string) {
  const s = await lockedDraft(companyId, statementId);
  await sql.begin(async (tx) => {
    const [ok] = await tx`update settlements set status = 'approved', "approvedBy" = ${userId}, "approvedAt" = now() where id = ${s.id} and status = 'draft' returning id`;
    if (!ok) throw new SettleError(409, 'This statement changed. Open it again.');
    const escrowIds = s.lines.filter((l) => l.deductionId).map((l) => l.deductionId!);
    const kinds = escrowIds.length ? await tx`select id, kind from deductions where id in ${tx(escrowIds)}` : [];
    for (const l of s.lines) {
      if (!l.deductionId || kinds.find((k: any) => k.id === l.deductionId)?.kind !== 'escrow' || l.amount >= 0) continue;
      await tx`insert into escrow_ledger (id, "companyId", "driverId", amount, kind, "settlementId", note) values (${id('esc')}, ${companyId}, ${s.driverId}, ${Math.abs(l.amount)}, 'deposit', ${s.id}, ${`Statement #${s.number}`})`;
    }
  });
  notifyDriver(companyId, s.driverId, 'statement_ready', s.id);
  return getStatement(companyId, s.id);
}

/** Void a draft or an approved statement that isn't paid. Its loads, extras and deductions go on the next draft. */
export async function voidStatement(companyId: string, statementId: string) {
  const s = await getStatement(companyId, statementId);
  if (s.status === 'paid') throw new SettleError(409, 'Paid statements cannot be voided. Add an adjustment; it goes on the next statement.');
  if (s.status === 'void') return s;
  await sql.begin(async (tx) => {
    await tx`update settlements set status = 'void' where id = ${s.id}`;
    await tx`update deductions set "settlementId" = null where "settlementId" = ${s.id}`;
    const [dep] = await tx`select coalesce(sum(amount), 0) as total from escrow_ledger where "settlementId" = ${s.id} and kind = 'deposit'`;
    if (Number(dep.total) > 0)
      await tx`insert into escrow_ledger (id, "companyId", "driverId", amount, kind, "settlementId", note) values (${id('esc')}, ${companyId}, ${s.driverId}, ${-Number(dep.total)}, 'withdrawal', ${s.id}, ${`Statement #${s.number} voided`})`;
  });
  return getStatement(companyId, s.id);
}

/** A correction to an approved or paid statement: an adjustment line on the driver's next statement. */
export async function adjust(companyId: string, statementId: string, amount: unknown, note: unknown) {
  const s = await getStatement(companyId, statementId);
  if (s.status !== 'approved' && s.status !== 'paid') throw new SettleError(409, 'Change a draft directly. Adjustments are for approved or paid statements.');
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt === 0) throw new SettleError(422, 'Enter the amount to add (or a minus amount to take off).');
  const text = String(note ?? '').trim();
  if (!text) throw new SettleError(422, 'Say what the correction is for.');
  return addDeduction(companyId, s.driverId, { kind: 'adjustment', amount: r2(amt), note: `${text} (statement #${s.number})`, refStatementId: s.id });
}

export async function markPaid(companyId: string, ids: unknown, b: { paidAt?: unknown; method?: unknown; reference?: unknown }) {
  if (!Array.isArray(ids) || !ids.length) throw new SettleError(422, 'Pick the statements that were paid.');
  if (!PAID_METHODS.includes(b.method as any)) throw new SettleError(422, 'Paid by direct deposit, check, payroll or other.');
  const paidAt = b.paidAt === undefined || b.paidAt === null || b.paidAt === '' ? new Date().toISOString() : String(b.paidAt);
  if (Number.isNaN(Date.parse(paidAt))) throw new SettleError(422, 'Paid date is not a date.');
  const list = await Promise.all((ids as string[]).map((x) => getStatement(companyId, String(x))));
  const bad = list.filter((s) => s.status !== 'approved' && s.status !== 'paid');
  if (bad.length) throw new SettleError(409, `Approve first: statement ${bad.map((s) => `#${s.number}`).join(', ')}.`);
  const ref = String(b.reference ?? '').trim().slice(0, 80) || null;
  const out = [];
  for (const s of list) {
    if (s.status === 'paid') { out.push(s); continue; } // already recorded: unchanged
    await sql`update settlements set status = 'paid', "paidAt" = ${paidAt}, "paidMethod" = ${b.method as string}, "paidRef" = ${ref} where id = ${s.id} and status = 'approved'`;
    const done = await getStatement(companyId, s.id);
    notifyDriver(companyId, s.driverId, 'statement_paid', s.id);
    out.push(done);
  }
  return out;
}

// ---------------------------------------------------------------- deductions and escrow

/**
 * Add a deduction for a driver. Generic on purpose: the office types one in, and other features (fuel card
 * imports, plan 16) can call this with their own source and reference (a re-import with the same reference is
 * ignored).
 *  - advance / chargeback / escrow / adjustment: once, on the next draft
 *  - recurring (or escrow with recurring): every week, perWeek, until target (if any) is reached
 */
export async function addDeduction(companyId: string, driverId: string, b: {
  kind: unknown; amount?: unknown; note?: unknown; receipt?: unknown; recurring?: { perWeek?: unknown; target?: unknown } | null;
  refStatementId?: string; source?: string; sourceRef?: string;
}) {
  const kind = b.kind as DeductionKind;
  if (!DEDUCTION_KINDS.includes(kind)) throw new SettleError(422, 'Deduction must be an advance, escrow, charge-back, recurring or adjustment.');
  const [u] = await sql`select id, "payType" from users where id = ${driverId} and "companyId" = ${companyId}`;
  if (!u) throw new SettleError(404, 'Driver not found');
  const note = String(b.note ?? '').trim().slice(0, 200) || null;
  if ((kind === 'chargeback' || kind === 'recurring' || (u.payType === 'owner_operator' && kind !== 'adjustment')) && !note)
    throw new SettleError(422, kind === 'recurring' ? 'Name the deduction (insurance, truck lease...).' : 'Charge-backs need a note saying what they are for.');
  let recurring: { perWeek: number; target?: number } | null = null;
  let amount = Number(b.amount);
  if (kind === 'recurring' || (kind === 'escrow' && b.recurring)) {
    const perWeek = Number(b.recurring?.perWeek ?? b.amount);
    const target = b.recurring?.target === undefined || b.recurring?.target === null || b.recurring?.target === '' ? undefined : Number(b.recurring.target);
    if (!(perWeek > 0)) throw new SettleError(422, 'Enter the amount taken each week.');
    if (target !== undefined && !(target > 0)) throw new SettleError(422, 'The target must be more than 0.');
    recurring = { perWeek: r2(perWeek), ...(target ? { target: r2(target) } : {}) };
    amount = recurring.perWeek;
  } else if (kind === 'adjustment') {
    if (!Number.isFinite(amount) || amount === 0) throw new SettleError(422, 'Enter the adjustment amount.');
  } else if (!(amount > 0)) throw new SettleError(422, 'Enter the amount.');
  const did = id('ded');
  const [row] = await sql`insert into deductions (id, "companyId", "driverId", kind, amount, note, receipt, recurring, "refStatementId", source, "sourceRef")
    values (${did}, ${companyId}, ${driverId}, ${kind}, ${r2(amount)}, ${note}, ${b.receipt ? json(b.receipt) : null}::text::jsonb, ${recurring ? json(recurring) : null}::text::jsonb,
      ${b.refStatementId ?? null}, ${b.source ?? 'office'}, ${b.sourceRef ?? null})
    on conflict ("companyId", source, "sourceRef") where "sourceRef" is not null do nothing returning *`;
  if (!row) {
    const [dup] = await sql`select * from deductions where "companyId" = ${companyId} and source = ${b.source ?? 'office'} and "sourceRef" = ${b.sourceRef ?? null}`;
    return deductionOut(dup);
  }
  return deductionOut(row);
}

function deductionOut(d: any) {
  return {
    id: d.id as string, driverId: d.driverId as string, kind: d.kind as DeductionKind, amount: Number(d.amount), note: d.note ?? undefined,
    receipt: parse(d.receipt) ?? undefined, recurring: parse(d.recurring) ?? undefined, active: d.active !== false,
    settlementId: d.settlementId ?? undefined, refStatementId: d.refStatementId ?? undefined, source: d.source ?? undefined, sourceRef: d.sourceRef ?? undefined,
    createdAt: new Date(d.createdAt).toISOString(),
  };
}

/** Stop a recurring deduction, or take back a one-off that isn't on an approved statement yet. */
export async function removeDeduction(companyId: string, deductionId: string) {
  const [d] = await sql`select * from deductions where id = ${deductionId} and "companyId" = ${companyId}`;
  if (!d) throw new SettleError(404, 'Deduction not found');
  if (!d.recurring && d.settlementId) {
    const [s] = await sql`select status from settlements where id = ${d.settlementId}`;
    if (s && s.status !== 'draft' && s.status !== 'void') throw new SettleError(409, 'It is on an approved statement. Add an adjustment instead.');
  }
  await sql`update deductions set active = false where id = ${deductionId}`;
  if (d.settlementId) {
    // Take its line off the draft it is on.
    const [s] = await sql`select id, lines from settlements where id = ${d.settlementId} and status = 'draft'`;
    if (s) {
      const lines = (parse(s.lines) as Line[]).filter((l) => l.deductionId !== deductionId);
      const t = totals(lines);
      await sql`update settlements set lines = ${json(lines)}::text::jsonb, gross = ${t.gross}, reimbursements = ${t.reimbursements}, deductions = ${t.deductions}, net = ${t.net} where id = ${s.id}`;
    }
    await sql`update deductions set "settlementId" = null where id = ${deductionId}`;
  }
  return deductionOut({ ...d, active: false, settlementId: null });
}

export async function deductionsFor(companyId: string, driverId: string) {
  const list = await sql`select * from deductions where "companyId" = ${companyId} and "driverId" = ${driverId} order by "createdAt" desc limit 200`;
  return list.map(deductionOut);
}

export async function escrowFor(companyId: string, driverId: string) {
  const entries = (await sql`select e.id, e.amount, e.kind, e."settlementId", e.note, e."createdAt" from escrow_ledger e where e."companyId" = ${companyId} and e."driverId" = ${driverId} order by e."createdAt", e.id`)
    .map((e: any) => ({ id: e.id as string, amount: Number(e.amount), kind: e.kind as string, settlementId: e.settlementId ?? undefined, note: e.note ?? undefined, createdAt: new Date(e.createdAt).toISOString() }));
  return { balance: r2(entries.reduce((t: number, e: any) => t + e.amount, 0)), entries };
}

/**
 * Escrow out of the ledger. return: the balance (or part of it) goes back to the driver on the next statement
 * (when they leave); withdrawal: the carrier applies escrow to an itemized charge, with a note.
 * HaulBook only records it: the carrier holds the escrow money and pays it.
 */
export async function escrowOut(companyId: string, driverId: string, b: { kind?: unknown; amount?: unknown; note?: unknown }) {
  const { balance } = await escrowFor(companyId, driverId);
  const kind = b.kind === 'withdrawal' ? 'withdrawal' : 'return';
  const amount = b.amount === undefined || b.amount === null || b.amount === '' ? balance : r2(Number(b.amount));
  if (!(amount > 0)) throw new SettleError(422, 'There is no escrow to take out.');
  if (amount > balance) throw new SettleError(422, `Escrow balance is only ${money(balance)}.`);
  const note = String(b.note ?? '').trim().slice(0, 200);
  if (kind === 'withdrawal' && !note) throw new SettleError(422, 'Say what the escrow is applied to.');
  const escrowId = id('esc');
  await sql`insert into escrow_ledger (id, "companyId", "driverId", amount, kind, note) values (${escrowId}, ${companyId}, ${driverId}, ${-amount}, ${kind}, ${note || 'Escrow returned'})`;
  // source 'escrow': Books posts the returned money against escrow held, not as driver pay (plan 17).
  if (kind === 'return') await addDeduction(companyId, driverId, { kind: 'adjustment', amount, note: note ? `Escrow returned: ${note}` : 'Escrow returned', source: 'escrow', sourceRef: escrowId });
  // Stop taking escrow from a driver whose escrow was returned.
  if (kind === 'return') await sql`update deductions set active = false where "companyId" = ${companyId} and "driverId" = ${driverId} and kind = 'escrow' and recurring is not null`;
  return escrowFor(companyId, driverId);
}

// ---------------------------------------------------------------- driver view

/** Approved and paid statements of one driver at one company (a lease driver at two carriers signs in to each). */
export async function forDriver(companyId: string, driverId: string) {
  const list = await sql`select ${STATEMENT_COLS} from settlements s join users u on u.id = s."driverId"
    where s."companyId" = ${companyId} and s."driverId" = ${driverId} and s.status in ('approved', 'paid') order by s."periodStart" desc limit 52`;
  const statements = list.map(statementOut).map(driverSafe);
  const escrow = await escrowFor(companyId, driverId);
  return { statements, escrow: escrow.entries.length ? escrow : undefined };
}

// ---------------------------------------------------------------- owner-operator 15-day check

/**
 * Owner-operator leases must pay within 15 days of getting the delivery paperwork. Statements of owner-operators
 * not yet paid whose oldest POD came in 12+ days ago (due soon) or 15+ days ago (late).
 */
export async function warnings(companyId: string) {
  const open = (await sql`select ${STATEMENT_COLS} from settlements s join users u on u.id = s."driverId"
    where s."companyId" = ${companyId} and s.status in ('draft', 'approved') and u."payType" = 'owner_operator'`).map(statementOut) as Statement[];
  const out = [];
  for (const s of open) {
    const loadIds = [...new Set(s.lines.filter((l) => l.kind === 'load' && l.loadId).map((l) => l.loadId!))];
    if (!loadIds.length) continue;
    const [r] = await sql`select min("uploadedAt") as at from documents where "loadId" in ${sql(loadIds)} and type = 'pod'`;
    if (!r?.at) continue;
    const days = Math.floor((Date.now() - new Date(r.at).getTime()) / 864e5);
    if (days < 12) continue;
    out.push({ statementId: s.id, number: s.number, driverId: s.driverId, driverName: s.driverName, status: s.status, net: s.net, paperworkAt: new Date(r.at).toISOString(), days, dueIn: 15 - days, late: days >= 15 });
  }
  return out.sort((a, b) => b.days - a.days);
}

// ---------------------------------------------------------------- export and year-end

const csvCell = (v: unknown) => `"${plainCell(v).replace(/"/g, '""')}"`;
export const EXPORT_COLUMNS = ['statement_number', 'driver_name', 'pay_type', 'period_start', 'period_end', 'gross_pay', 'reimbursements', 'deductions', 'net_pay', 'status', 'paid_date', 'paid_method', 'paid_reference'];
export const YEAR_COLUMNS = ['driver_name', 'pay_type', 'statements', 'gross_pay', 'reimbursements', 'deductions', 'net_pay'];

/**
 * The week's approved and paid statements for the carrier's payroll: a CSV (columns in EXPORT_COLUMNS; gross pay is
 * wages / contract pay, reimbursements are not pay) and one merged PDF of the statements.
 */
export async function exportWeek(companyId: string, weekStart: unknown) {
  const { c } = await checkWeek(companyId, weekStart);
  const list = (await weekStatements(companyId, weekStart as string)).filter((s) => s.status === 'approved' || s.status === 'paid');
  if (!list.length) throw new SettleError(422, 'No approved statements this week. Approve them first.');
  const csv = [EXPORT_COLUMNS.join(',')];
  const merged = await PDFDocument.create();
  for (const s of list) {
    csv.push([s.number, s.driverName, s.payType ?? '', s.periodStart, addDays(s.periodEnd, -1), s.gross.toFixed(2), s.reimbursements.toFixed(2), s.deductions.toFixed(2), s.net.toFixed(2), s.status, s.paidAt?.slice(0, 10) ?? '', s.paidMethod ?? '', s.paidRef ?? ''].map(csvCell).join(','));
    const src = await PDFDocument.load(await statementPdf(c, s, 'en'));
    for (const p of await merged.copyPages(src, src.getPageIndices())) merged.addPage(p);
  }
  const stamp = id('sx');
  const csvKey = `${companyId}/settlements/week_${weekStart}_${stamp}.csv`;
  const pdfKey = `${companyId}/settlements/week_${weekStart}_${stamp}.pdf`;
  await putFile(csvKey, new TextEncoder().encode(csv.join('\n')), 'text/csv');
  await putFile(pdfKey, await merged.save(), 'application/pdf');
  const sum = (k: 'gross' | 'reimbursements' | 'deductions' | 'net') => r2(list.reduce((t, s) => t + s[k], 0));
  return { weekStart, count: list.length, totals: { gross: sum('gross'), reimbursements: sum('reimbursements'), deductions: sum('deductions'), net: sum('net') }, columns: EXPORT_COLUMNS, csvKey, pdfKey, csvUrl: fileUrl(csvKey), pdfUrl: fileUrl(pdfKey) };
}

/** Year-end totals per driver from statements paid in that year (company time zone), for 1099-NEC prep. */
export async function yearTotals(companyId: string, year: number) {
  if (!(year >= 2000 && year <= 2100)) throw new SettleError(422, 'Pick a year.');
  const c = await companyRow(companyId);
  const list = await sql`select u.name, u."payType", count(*)::int as statements, sum(s.gross) as gross, sum(s.reimbursements) as reimbursements, sum(s.deductions) as deductions, sum(s.net) as net
    from settlements s join users u on u.id = s."driverId"
    where s."companyId" = ${companyId} and s.status = 'paid' and extract(year from (s."paidAt" at time zone ${c.tz})) = ${year}
    group by u.id, u.name, u."payType" order by u.name`;
  const rows: { driverName: string; payType?: PayType; statements: number; gross: number; reimbursements: number; deductions: number; net: number }[] = list.map((r: any) => ({ driverName: r.name as string, payType: (r.payType ?? undefined) as PayType | undefined, statements: r.statements as number, gross: r2(Number(r.gross)), reimbursements: r2(Number(r.reimbursements)), deductions: r2(Number(r.deductions)), net: r2(Number(r.net)) }));
  const csv = [YEAR_COLUMNS.join(','), ...rows.map((r) => [r.driverName, r.payType ?? '', r.statements, r.gross.toFixed(2), r.reimbursements.toFixed(2), r.deductions.toFixed(2), r.net.toFixed(2)].map(csvCell).join(','))];
  const csvKey = `${companyId}/settlements/year_${year}_${id('sy')}.csv`;
  await putFile(csvKey, new TextEncoder().encode(csv.join('\n')), 'text/csv');
  return { year, rows, columns: YEAR_COLUMNS, csvUrl: fileUrl(csvKey) };
}

// ---------------------------------------------------------------- statement PDF

const ES: Record<string, string> = {
  'Driver pay statement': 'Estado de pago del chofer',
  'Statement': 'Estado',
  'Driver': 'Chofer',
  'Pay week': 'Semana de pago',
  'Pay': 'Pago',
  'Reimbursements (not pay)': 'Reembolsos (no es pago)',
  'Deductions': 'Deducciones',
  'Adjustments': 'Ajustes',
  'Gross pay': 'Pago bruto',
  'Net pay': 'Pago neto',
  'Load pay': 'Pago por carga',
  'Team load pay': 'Pago por carga en equipo',
  'Detention': 'Detención',
  'Layover': 'Espera de un día (layover)',
  'Extra stop': 'Parada extra',
  'Early / late pickup': 'Recogida temprana / tarde',
  'TONU': 'TONU (camión pedido, no usado)',
  'Fuel reimbursement': 'Reembolso de combustible',
  'Lumper reimbursement': 'Reembolso de lumper',
  'Advance': 'Adelanto',
  'Escrow': 'Fondo de garantía (escrow)',
  'Charge-back': 'Cargo descontado',
  'Recurring deduction': 'Deducción semanal',
  'Adjustment': 'Ajuste',
  'Approved': 'Aprobado',
  'Paid': 'Pagado',
  'Not paid yet': 'Todavía no pagado',
  'direct_deposit': 'depósito directo',
  'check': 'cheque',
  'payroll': 'nómina',
  'other': 'otro',
  'Rated freight bill': 'Factura de flete con tarifa',
  'of': 'de',
  'employee': 'empleado',
  'contractor': 'contratista',
  'owner_operator': 'propietario-operador',
  'HaulBook calculates this statement. Your carrier pays it.': 'HaulBook calcula este estado. Su transportista lo paga.',
};
const EN: Record<string, string> = { direct_deposit: 'direct deposit', owner_operator: 'owner-operator' };

const ink = rgb(0.086, 0.094, 0.114);
const grey = rgb(0.54, 0.56, 0.6);
const rule = rgb(0.886, 0.871, 0.839);
const safe = (s: string) => s.replace(/→/g, '->').replace(/×/g, 'x').replace(/[–—]/g, '-').replace(/·/g, '-').replace(/[^\x20-\x7E\xA0-\xFF]/g, '');

/** One statement as a PDF (English or Spanish). */
export async function statementPdf(c: { name: string; mcNumber: string }, s: Statement, lang: 'en' | 'es') {
  const t = (k: string) => (lang === 'es' ? ES[k] ?? k : EN[k] ?? k);
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${t('Statement')} #${s.number}`);
  pdf.setProducer('HaulBook');
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 612, H = 792, M = 48;
  let page: PDFPage = pdf.addPage([W, H]);
  let y = H - M;
  const need = (h: number) => { if (y - h < M) { page = pdf.addPage([W, H]); y = H - M; } };
  const text = (str: string, x: number, size = 10, f: PDFFont = font, color = ink) => page.drawText(safe(str), { x, y, size, font: f, color });
  const right = (str: string, xr: number, size = 10, f: PDFFont = font, color = ink) => page.drawText(safe(str), { x: xr - f.widthOfTextAtSize(safe(str), size), y, size, font: f, color });
  const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

  text(c.name, M, 16, bold); right(`${t('Statement')} #${s.number}`, W - M, 12, bold); y -= 16;
  if (c.mcNumber) text(c.mcNumber, M, 9, font, grey);
  y -= 22;
  text(t('Driver pay statement'), M, 13, bold); y -= 18;
  text(`${t('Driver')}: ${s.driverName}${s.payType ? ` (${t(s.payType)})` : ''}`, M); y -= 14;
  text(`${t('Pay week')}: ${fmtDay(s.periodStart)} - ${fmtDay(addDays(s.periodEnd, -1))}`, M); y -= 14;
  const status = s.status === 'paid'
    ? `${t('Paid')} ${s.paidAt ? new Date(s.paidAt).toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) : ''}${s.paidMethod ? `, ${t(s.paidMethod)}` : ''}${s.paidRef ? ` (${s.paidRef})` : ''}`
    : s.status === 'approved' ? `${t('Approved')} - ${t('Not paid yet')}` : s.status;
  text(status, M, 10, bold); y -= 24;

  const section = (title: string, lines: Line[]) => {
    if (!lines.length) return;
    need(40);
    text(title, M, 11, bold); y -= 6;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.7, color: rule }); y -= 14;
    for (const l of lines) {
      need(l.rated ? 30 + l.rated.lines.length * 12 : 26);
      text(t(l.label), M); right(money(l.amount), W - M); y -= 12;
      if (l.detail) { text(l.detail, M + 10, 8.5, font, grey); y -= 12; }
      if (l.rated) {
        text(`${t('Rated freight bill')} (${l.rated.percent}%)`, M + 10, 8.5, bold, grey); y -= 11;
        for (const r of l.rated.lines) { text(`${r.label}${r.detail ? ` - ${r.detail}` : ''}`, M + 20, 8.5, font, grey); right(money(r.amount), W - M - 80, 8.5, font, grey); y -= 11; }
      }
      y -= 4;
    }
    y -= 8;
  };
  section(t('Pay'), s.lines.filter((l) => l.kind === 'load' || l.kind === 'extra'));
  section(t('Reimbursements (not pay)'), s.lines.filter((l) => l.kind === 'reimbursement'));
  section(t('Deductions'), s.lines.filter((l) => l.kind === 'deduction'));
  section(t('Adjustments'), s.lines.filter((l) => l.kind === 'adjustment'));

  need(90);
  page.drawLine({ start: { x: W / 2, y: y + 4 }, end: { x: W - M, y: y + 4 }, thickness: 0.7, color: rule }); y -= 10;
  const total = (label: string, v: number, b = false) => { text(label, W / 2, b ? 12 : 10, b ? bold : font); right(money(v), W - M, b ? 12 : 10, b ? bold : font); y -= b ? 18 : 14; };
  total(t('Gross pay'), s.gross);
  total(t('Reimbursements (not pay)'), s.reimbursements);
  total(t('Deductions'), -s.deductions);
  total(t('Net pay'), s.net, true);
  y -= 10;
  text(t('HaulBook calculates this statement. Your carrier pays it.'), M, 8, font, grey);
  return pdf.save();
}

/** Build the statement PDF, store it, return a signed link. */
export async function pdfLink(companyId: string, s: Statement, lang: 'en' | 'es') {
  const c = await companyRow(companyId);
  const key = `${companyId}/settlements/${s.id}_${lang}.pdf`;
  // English copies use the company's statement template when it has one (Templates); Spanish keeps the built-in layout.
  const custom = lang === 'en' ? await statementFromTemplate(companyId, c, s) : null;
  await putFile(key, custom ?? (await statementPdf(c, s, lang)), 'application/pdf');
  if (lang === 'en') await sql`update settlements set "pdfKey" = ${key} where id = ${s.id}`;
  return fileUrl(key);
}

// ---------------------------------------------------------------- snapshot add-ons

/** Added to the app's snapshot: a driver's own statements and escrow; the office's owner-operator pay warnings. */
export async function snapshotPart(companyId: string, role: 'office' | 'driver', userId: string) {
  try {
    if (role === 'driver') return await forDriver(companyId, userId);
    return { settlementWarnings: await warnings(companyId) };
  } catch (e) {
    console.error('settlements snapshot', e);
    return {};
  }
}

/** Cron: draft last week's statements for every company that has settlements on. */
export async function cronDraft(companyId: string) {
  const c = await companyRow(companyId);
  if (!settleSettings(c.settings).enabled) return 'off';
  const last = addDays(await currentWeek(companyId), -7);
  const r = await draftWeek(companyId, last);
  return { weekStart: last, statements: r.statements.length };
}
