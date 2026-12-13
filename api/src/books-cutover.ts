// Books QuickBooks cutover (plan 17, phase 4): bring a company's books over from QuickBooks Online at a cutover day.
// Books already holds everything HaulBook did before that day (invoices, factoring, settlements, fuel), so the
// cutover does not copy QuickBooks' balances: it matches each QuickBooks account to a Books account and posts the
// DIFFERENCE between QuickBooks' balance and Books' balance at the cutover day (income and expense: the year to
// date). What is left over goes to Opening balance equity. Control accounts (receivables, payables, equipment,
// loans, driver advances, escrow, payroll payables) are never posted here: the preview shows both sides, open
// QuickBooks bills come over as bills, trucks and loans go in through Assets.
// Amounts are in cents, + = debit balance.
import { BooksError, CONTROL, isDay, lockBooks, postIn, reverseIn, closeThrough, ensureBooks, type AccountType } from './books';
import { openingBillIn } from './books-payables';
import { sweep } from './books-sync';
import { parseCsv } from './csv';
import { id, json, sql } from './db';
import { money as parseMoney } from './factor-import';
import * as qbo from './qbo';
import { isXlsx, readXlsx } from './xlsx';

type Tx = any;
const PL = new Set<AccountType>(['income', 'expense']);

export interface TbRow { key: string; name: string; qboType: string | null; qboCents: number }

/** QuickBooks' Trial Balance export (Excel or CSV): the account column, then Debit and Credit. */
export function parseTrialBalance(bytes: Uint8Array): TbRow[] {
  if (bytes.length > 5_000_000) throw new BooksError(422, 'The file is over 5 MB.');
  const table: string[][] = isXlsx(bytes) ? readXlsx(bytes) : parseCsv(new TextDecoder().decode(bytes));
  const at = table.findIndex((r) => r.some((c) => /^\s*debit\s*$/i.test(c)) && r.some((c) => /^\s*credit\s*$/i.test(c)));
  if (at < 0) throw new BooksError(422, 'This doesn’t look like a QuickBooks Trial Balance. Export it from Reports › Trial Balance (Excel or CSV).');
  const head = table[at].map((c) => c.trim().toLowerCase());
  const di = head.indexOf('debit'), ci = head.indexOf('credit');
  const ni = head.findIndex((c, i) => i !== di && i !== ci && (c === '' || c === 'account'));
  const out: TbRow[] = [];
  for (const r of table.slice(at + 1)) {
    const name = (r[ni < 0 ? 0 : ni] ?? '').trim();
    if (!name || /^total\b/i.test(name)) continue;
    const debit = parseMoney(r[di] ?? '') ?? 0, credit = parseMoney(r[ci] ?? '') ?? 0;
    const cents = Math.round(debit * 100) - Math.round(credit * 100);
    if (!cents) continue;
    out.push({ key: `file:${name.toLowerCase()}`, name, qboType: null, qboCents: cents });
  }
  if (!out.length) throw new BooksError(422, 'No account balances were found in this file.');
  return out;
}

interface BooksAcct { id: string; code: string; name: string; type: AccountType; purpose: string | null; register: string | null }

const has = (n: string, ...words: (string | RegExp)[]) => words.some((w) => (typeof w === 'string' ? n.includes(w) : w.test(n)));

/**
 * Where a QuickBooks account most likely goes: a Books account id, 'earnings-before' (Retained Earnings), or
 * nothing ('') for the office to pick. Control accounts are suggested too, so the preview can compare them.
 */
export function suggest(row: { name: string; qboType: string | null }, accts: BooksAcct[]): string {
  const n = row.name.toLowerCase(), t = (row.qboType ?? '').toLowerCase();
  const by = (purpose: string) => accts.find((a) => a.purpose === purpose)?.id ?? '';
  // Accounts with one meaning whatever their type.
  if (has(n, 'retained earnings')) return 'earnings-before';
  if (has(n, 'opening balance', 'opening bal')) return by('opening');
  if (t === 'accounts receivable' || has(n, 'accounts receivable', /\ba\/r\b/)) return by('ar');
  if (t === 'accounts payable' || has(n, 'accounts payable', /\ba\/p\b/)) return by('ap');
  if (has(n, 'accumulated depreciation')) return by('accumulated-depreciation');
  if (has(n, 'factor reserve', 'reserve receivable')) return by('factor-reserve');
  if (has(n, 'escrow')) return by('escrow');
  if (has(n, 'driver advance', 'advances to driver')) return by('driver-advances');
  if (has(n, 'payroll tax') && (t.includes('liabil') || has(n, 'payable'))) return by('payroll-taxes-payable');
  // QuickBooks' account type, when the connection gives it.
  if (t === 'bank') return accts.find((a) => a.register === 'bank')?.id ?? by('bank');
  if (t === 'credit card') return has(n, 'fuel', 'comdata', 'efs', 'wex') ? by('fuel-card') : accts.find((a) => a.register === 'card')?.id ?? by('fuel-card');
  if (t === 'fixed asset') return by('equipment');
  if (t === 'long term liability') return by('equipment-loans');
  if (t === 'equity') return by('equity');
  if (t === 'other income') return by('other-income');
  if (t === 'income') return has(n, 'fuel surcharge', 'detention', 'accessorial', 'lumper') ? by('accessorial') : by('linehaul');
  // Income and expense by name (an expense like "Truck repairs" before the truck asset below).
  if (has(n, 'fuel surcharge', 'detention', 'lumper revenue', 'accessorial')) return by('accessorial');
  if (has(n, 'freight', 'linehaul', 'line haul', 'revenue', 'sales')) return by('linehaul');
  if (has(n, 'factoring')) return by('factoring-fees');
  if (has(n, 'fuel card', 'comdata', 'efs', 'wex')) return by('fuel-card');
  if (has(n, 'fuel')) return by('fuel');
  if (has(n, 'lumper')) return by('lumper');
  if (has(n, 'toll', 'scale')) return by('tolls');
  if (has(n, 'repair', 'maintenance', 'tire')) return by('repairs');
  if (has(n, 'insurance')) return by('insurance');
  if (has(n, 'ifta')) return by('ifta');
  if (has(n, 'permit', 'license', 'hvut', '2290', 'registration')) return by('permits');
  if (has(n, 'depreciation')) return by('depreciation');
  if (has(n, 'interest')) return by('interest');
  if (has(n, 'payroll tax')) return by('payroll-taxes');
  if (has(n, 'wage', 'salar', 'payroll')) return by('office-wages');
  if (has(n, 'driver pay', 'contract labor', 'owner operator', 'owner-operator', 'subcontract')) return by('driver-pay-contractor');
  if (has(n, 'bad debt')) return by('bad-debt');
  if (has(n, 'lease', 'truck payment')) return by('equipment-payments');
  if (has(n, 'office', 'software', 'phone', 'internet', 'supplies')) return by('office');
  // Balance sheet accounts by name.
  if (has(n, 'checking', 'savings', 'operating account', 'bank')) return accts.find((a) => a.register === 'bank')?.id ?? by('bank');
  if (has(n, 'loan', 'note payable', 'notes payable')) return by('equipment-loans');
  if (has(n, 'truck', 'trailer', 'tractor', 'equipment', 'vehicle')) return by('equipment');
  if (has(n, 'owner', 'capital', 'draw', 'distribution', 'equity')) return by('equity');
  return '';
}

/** What kind of balance a QuickBooks account carries in its trial balance. */
const kindOf = (r: { name: string; qboType: string | null }, target?: BooksAcct) => {
  const t = (r.qboType ?? '').toLowerCase();
  if (/retained earnings/i.test(r.name)) return 'retained' as const;
  if (['income', 'other income', 'expense', 'other expense', 'cost of goods sold'].includes(t)) return 'pl' as const;
  if (!t && target && PL.has(target.type)) return 'pl' as const;
  return 'balance' as const;
};

/** Books' own numbers at a day: each account's balance (income and expense: year to date) and earnings before the year. */
async function booksAt(companyId: string, day: string) {
  const yearStart = `${day.slice(0, 4)}-01-01`;
  const accts: BooksAcct[] = (await sql`select id, code, name, type, purpose, register from books_accounts where "companyId" = ${companyId} order by code`)
    .map((a: any) => ({ id: a.id, code: a.code, name: a.name, type: a.type, purpose: a.purpose ?? null, register: a.register ?? null }));
  const rows = await sql`select l."accountId", sum(l."amountCents") filter (where e.date <= ${day}::date)::bigint as cum,
      sum(l."amountCents") filter (where e.date between ${yearStart}::date and ${day}::date)::bigint as ytd
    from books_lines l join books_entries e on e.id = l."entryId" where l."companyId" = ${companyId} group by 1`;
  const cum = new Map<string, number>(rows.map((r: any) => [r.accountId, Number(r.cum ?? 0)]));
  const ytd = new Map<string, number>(rows.map((r: any) => [r.accountId, Number(r.ytd ?? 0)]));
  const balance = (a: BooksAcct) => (PL.has(a.type) ? ytd.get(a.id) ?? 0 : cum.get(a.id) ?? 0);
  const earningsBefore = accts.filter((a) => PL.has(a.type)).reduce((s, a) => s + (cum.get(a.id) ?? 0) - (ytd.get(a.id) ?? 0), 0);
  return { yearStart, accts, balance, earningsBefore };
}

async function sourceRows(companyId: string, b: { source?: string; date: string; file?: string; text?: string }): Promise<TbRow[]> {
  if (b.source === 'quickbooks') {
    try {
      const tb = await qbo.trialBalance(companyId, `${b.date.slice(0, 4)}-01-01`, b.date);
      return tb.map((r) => ({ key: `qbo:${r.id}`, name: r.name, qboType: r.type, qboCents: r.debitCents - r.creditCents })).filter((r) => r.qboCents !== 0);
    } catch (e: any) {
      throw new BooksError(409, e?.message?.includes('Connect QuickBooks') || e?.name === 'QboDisconnected' ? 'Connect QuickBooks in Settings first, or upload its Trial Balance export.' : `QuickBooks didn’t answer: ${e?.message ?? e}`);
    }
  }
  const bytes = b.file ? Uint8Array.from(Buffer.from(b.file, 'base64')) : b.text ? new TextEncoder().encode(b.text) : null;
  if (!bytes) throw new BooksError(400, 'Upload QuickBooks’ Trial Balance export, or use the QuickBooks connection.');
  return parseTrialBalance(bytes);
}

export interface CutoverIn { source?: string; date?: string; file?: string; text?: string }

/** The cutover preview: each QuickBooks account with its suggested Books account, both balances and the difference. */
export async function previewCutover(companyId: string, b: CutoverIn, today: string) {
  if (!isDay(b.date) || b.date > today) throw new BooksError(400, 'Pick the cutover day (today or earlier).');
  await ensureBooks(companyId);
  await sweep(companyId);
  const rows = await sourceRows(companyId, { ...b, date: b.date });
  const at = await booksAt(companyId, b.date);
  const byId = new Map(at.accts.map((a) => [a.id, a]));
  let bills: Awaited<ReturnType<typeof qbo.openBills>> = [];
  if (b.source === 'quickbooks') bills = await qbo.openBills(companyId).catch(() => []);
  return {
    date: b.date, source: b.source === 'quickbooks' ? 'quickbooks' : 'file', yearStart: at.yearStart, earningsBeforeCents: at.earningsBefore,
    rows: rows.map((r) => {
      const target = suggest(r, at.accts);
      const a = byId.get(target);
      return { ...r, kind: kindOf(r, a), suggestion: target, control: !!a?.purpose && CONTROL.has(a.purpose) };
    }),
    // Books' balance per account at the day (income and expense: year to date), for the office to re-map.
    accounts: at.accts.map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type, control: !!a.purpose && CONTROL.has(a.purpose), booksCents: at.balance(a) })),
    bills,
    active: await activeCutover(sql, companyId),
  };
}

async function activeCutover(tx: Tx, companyId: string) {
  const [c] = await tx`select id, date::text as date from books_cutovers where "companyId" = ${companyId} and "undoneAt" is null limit 1`;
  return c ? { id: c.id as string, date: c.date as string } : null;
}

export interface CommitIn {
  source?: string; date?: string; closeBooks?: boolean;
  rows?: { key?: string; name?: string; qboCents?: number; target?: string; newType?: string }[];
  bills?: { vendor?: string; number?: string; date?: string; dueDate?: string; balanceCents?: number }[];
}

const NEW_RANGE: Record<AccountType, number> = { asset: 1600, liability: 2500, equity: 3100, income: 4800, expense: 6600 };

/** Post the cutover: the differences, plugged to Opening balance equity; open bills; optionally close the books. */
export async function commitCutover(companyId: string, b: CommitIn, actorId: string, today: string) {
  if (!isDay(b.date) || b.date > today) throw new BooksError(400, 'Pick the cutover day (today or earlier).');
  if (!Array.isArray(b.rows) || b.rows.length > 2000) throw new BooksError(400, 'Send the accounts to bring over.');
  await ensureBooks(companyId);
  await sweep(companyId);
  const day = b.date;
  const out = await sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    if (await activeCutover(tx, companyId)) throw new BooksError(409, 'Balances were already brought over from QuickBooks. Undo that cutover first.');
    const at = await booksAt(companyId, day);
    const byId = new Map(at.accts.map((a) => [a.id, a]));
    // QuickBooks' total per Books account (several QuickBooks accounts can land on one).
    const want = new Map<string, number>();
    const created: { name: string; code: string }[] = [];
    const lines: { name: string; target: string; qboCents: number }[] = [];
    for (const r of b.rows!) {
      const qboCents = Number(r.qboCents);
      if (!Number.isSafeInteger(qboCents)) throw new BooksError(400, 'An amount is not in whole cents.');
      const name = String(r.name ?? '').slice(0, 200);
      let target = String(r.target ?? '');
      lines.push({ name, target, qboCents });
      if (!target || target === 'skip' || target === 'earnings-before') continue;
      if (target === 'new') {
        const type = r.newType as AccountType;
        if (!['asset', 'liability', 'equity', 'income', 'expense'].includes(type)) throw new BooksError(400, `Pick the kind of account to add for ${name}.`);
        let code = NEW_RANGE[type];
        const taken = new Set((await tx`select code from books_accounts where "companyId" = ${companyId}`).map((x: any) => x.code));
        while (taken.has(String(code))) code++;
        const aid = id('ba');
        await tx`insert into books_accounts (id, "companyId", code, name, type) values (${aid}, ${companyId}, ${String(code)}, ${name.slice(0, 80) || 'From QuickBooks'}, ${type})`;
        byId.set(aid, { id: aid, code: String(code), name, type, purpose: null, register: null });
        created.push({ name, code: String(code) });
        target = aid;
        lines[lines.length - 1].target = aid;
      }
      const a = byId.get(target);
      if (!a) throw new BooksError(400, `The account picked for ${name} is not in Books.`);
      if (a.purpose && CONTROL.has(a.purpose)) continue; // compared in the preview, never posted
      want.set(a.id, (want.get(a.id) ?? 0) + qboCents);
    }
    const posts = [...want].map(([aid, qboCents]) => {
      const a = byId.get(aid)!;
      return { accountId: aid, amountCents: qboCents - (created.some((c) => c.code === a.code) ? 0 : at.balance(a)), memo: 'QuickBooks balance at cutover' };
    }).filter((l) => l.amountCents !== 0);
    const opening = at.accts.find((a) => a.purpose === 'opening')!;
    const plug = -posts.reduce((s, l) => s + l.amountCents, 0);
    const cid = id('bco');
    let entryId: string | null = null;
    if (posts.length) {
      entryId = await postIn(tx, companyId, {
        date: day, description: `Opening balances from QuickBooks (${day})`, source: 'opening', sourceKey: `cutover:${cid}`, actorId,
        lines: [...posts, { accountId: opening.id, amountCents: plug, memo: 'What QuickBooks had that Books did not' }],
      }, { closedThrough, allowControl: false });
    }
    const billIds: string[] = [];
    for (const bill of b.bills ?? []) {
      billIds.push(await openingBillIn(tx, companyId, closedThrough, { vendor: String(bill.vendor ?? 'Vendor'), number: bill.number, date: bill.date, dueDate: bill.dueDate, cents: Number(bill.balanceCents) }, day, actorId));
    }
    await tx`insert into books_cutovers (id, "companyId", date, source, lines, "billIds", "entryId", "createdBy")
      values (${cid}, ${companyId}, ${day}, ${b.source === 'quickbooks' ? 'quickbooks' : 'file'}, ${json(lines)}::jsonb, ${json(billIds)}::jsonb, ${entryId}, ${actorId})`;
    return { id: cid, entryId, posted: posts.length, plugCents: plug, bills: billIds.length, accountsAdded: created };
  });
  if (b.closeBooks) await closeThrough(companyId, day, today);
  return { ...out, closedThrough: b.closeBooks ? day : undefined };
}

/** Undo the cutover: reverse its entry and void the bills it brought over (refused once any is paid). */
export async function undoCutover(companyId: string, cutoverId: string, actorId: string, today: string) {
  return sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const [c] = await tx`select id, "entryId", "billIds", "undoneAt" from books_cutovers where id = ${cutoverId} and "companyId" = ${companyId} for update`;
    if (!c) throw new BooksError(404, 'Cutover not found.');
    if (c.undoneAt) throw new BooksError(409, 'This cutover is already undone.');
    const billIds = (typeof c.billIds === 'string' ? JSON.parse(c.billIds) : c.billIds) as string[];
    if (billIds.length) {
      const [paid] = await tx`select 1 from books_bill_applications a join books_bill_payments p on p.id = a."paymentId" where a."billId" in ${tx(billIds)} and p."voidedAt" is null limit 1`;
      if (paid) throw new BooksError(409, 'A bill it brought over has been paid. Void that payment first.');
      for (const bid of billIds) {
        const [bill] = await tx`select id, "entryId", "voidedAt" from books_bills where id = ${bid}`;
        if (!bill || bill.voidedAt) continue;
        const v = await reverseIn(tx, companyId, bill.entryId, { actorId, today, closedThrough, via: 'bill' });
        await tx`update books_bills set "voidedAt" = now(), "voidEntryId" = ${v} where id = ${bill.id}`;
      }
    }
    const undoEntryId = c.entryId ? await reverseIn(tx, companyId, c.entryId, { actorId, today, closedThrough, via: 'opening' }) : null;
    await tx`update books_cutovers set "undoneAt" = now(), "undoEntryId" = ${undoEntryId} where id = ${c.id}`;
    return { id: c.id, undoEntryId };
  });
}

export async function listCutovers(companyId: string) {
  const rs = await sql`select id, date::text as date, source, lines, "billIds", "entryId", "undoneAt", "createdAt" from books_cutovers where "companyId" = ${companyId} order by "createdAt" desc`;
  return rs.map((c: any) => ({ id: c.id, date: c.date, source: c.source, accounts: (typeof c.lines === 'string' ? JSON.parse(c.lines) : c.lines).length,
    bills: (typeof c.billIds === 'string' ? JSON.parse(c.billIds) : c.billIds).length, entryId: c.entryId ?? undefined, undone: !!c.undoneAt }));
}
