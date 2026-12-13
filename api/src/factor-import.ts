// Factor statement import. Factors (RTS and most others) have no public API: they send funding notices and
// purchase / remittance reports as CSV or Excel downloads. The office uploads one here (or it arrives by email
// from the factor's address), sees a preview with the columns guessed and each row matched to an invoice, and
// confirms. Then each row marks its invoice funded (advance, date, fee, reserve), paid (amount, short pay,
// reserve released) or flags a chargeback / recourse as a problem on the invoice and Today.
//
//   preview(table) -> applyImport -> undoImport
//
// Idempotent: each statement row gets a key (invoice + what happened + amount + date + schedule); a key is applied
// once, so the same file or the same rows in next week's report never apply twice. An import can be undone: each
// invoice goes back to how it was, unless someone changed it since. Who uploaded, applied and undid it, when, and
// the file itself are kept.
//
// QuickBooks: paid from a statement works like "Mark paid": HaulBook's own status only. Nothing is pushed to
// QuickBooks, and the QuickBooks payment sync only looks at invoices that are not paid yet, so the two never fight.
import { createHash } from 'node:crypto';
import { parseCsv } from './csv';
import { id, json, sql } from './db';
import { markSent } from './collections';
import { fileUrl, putFile } from './storage';
import { isXlsx, readXlsx, serialToDay, XlsxError } from './xlsx';

export class FactorError extends Error {
  constructor(public status: 404 | 409 | 422, msg: string) {
    super(msg);
  }
}
export const factorErrorOf = (e: unknown) => (e instanceof FactorError ? { status: e.status, body: { error: e.message } } : e instanceof XlsxError ? { status: 422 as const, body: { error: e.message } } : null);

// ---------------------------------------------------------------- columns

export const FIELDS = ['invoiceNumber', 'loadNumber', 'scheduleNumber', 'debtor', 'status', 'invoiceAmount', 'advance', 'reserve', 'fees', 'paidAmount', 'fundedDate', 'paidDate', 'date'] as const;
export type FactorField = (typeof FIELDS)[number];
export type FactorMapping = Partial<Record<FactorField, string>>;
export const FIELD_LABELS: Record<FactorField, string> = {
  invoiceNumber: 'Invoice #', loadNumber: 'Load / PO #', scheduleNumber: 'Schedule #', debtor: 'Broker (debtor)', status: 'Status',
  invoiceAmount: 'Invoice amount', advance: 'Advance', reserve: 'Reserve', fees: 'Fees', paidAmount: 'Paid amount',
  fundedDate: 'Funded date', paidDate: 'Paid date', date: 'Date',
};

const normHeader = (h: string) => h.toLowerCase().replace(/[_.]+/g, ' ').replace(/\s+/g, ' ').trim();
const AMOUNTISH = /amount|amt|total|\$|fee|reserve|advance|paid|balance/;
/** Header patterns, tried in this order for each column (first free field wins). */
const GUESS: [FactorField, (h: string) => boolean][] = [
  ['status', (h) => /^(status|type|trans(action)? type|item status|invoice status|action|activity)$/.test(h) || (/status/.test(h) && !/date/.test(h))],
  ['fundedDate', (h) => /(fund|purchase|advance|buy)(ed|d)? ?date|date (funded|purchased|advanced)/.test(h)],
  ['paidDate', (h) => /(paid|payment|pmt|collect(ed|ion)?|settle(d|ment)?|deposit|remit(tance)?|closed?|receipt|received) ?date|date (paid|collected|closed|received)/.test(h)],
  ['date', (h) => /date/.test(h)],
  ['scheduleNumber', (h) => /schedule|batch|sched|assignment/.test(h)],
  ['reserve', (h) => /reserve|rebate/.test(h)],
  ['fees', (h) => /fee|discount|factoring charge|^charges?$/.test(h)],
  ['advance', (h) => /advance|funded amount|amount funded|purchase(d)? amount|amount purchased|net funds|funds (sent|wired)|net funded/.test(h)],
  ['paidAmount', (h) => /paid amount|amount paid|^paid$|collected|collection amount|payment amount|pmt amount|amount received|received amount|settled amount|remit(tance)? amount|check amount/.test(h)],
  ['invoiceAmount', (h) => /invoice amount|invoice amt|invoice total|inv amt|inv amount|face|gross|original amount|^amount$|^total$|invoice value/.test(h)],
  ['invoiceNumber', (h) => !AMOUNTISH.test(h) && /^(invoice|inv)( ?(#|no|num|number|id))?$|invoice ?(#|no\b|num|number)|^inv ?#|carrier invoice/.test(h)],
  ['loadNumber', (h) => !AMOUNTISH.test(h) && /load|^po\b|p ?o ?(#|no|number)|purchase order|reference|^ref\b|ref ?#|pro ?(#|no|number)|bol|order (#|no|number)/.test(h)],
  ['debtor', (h) => !/#|number|\bno\b/.test(h) && /debtor|customer|broker|payor|payer|client|account name|bill ?to/.test(h)],
];

export function guessMapping(headers: string[]): FactorMapping {
  const out: FactorMapping = {};
  for (const raw of headers) {
    const h = normHeader(raw);
    if (!h) continue;
    for (const [field, test] of GUESS) if (!out[field] && test(h)) { out[field] = raw; break; }
  }
  return out;
}

/** The header row: the first of the top 15 rows whose cells look most like column names (reports often start with a title). */
export function findHeader(table: string[][]) {
  let best = 0, score = -1;
  for (let i = 0; i < Math.min(15, table.length); i++) {
    const cells = table[i].filter((c) => c.trim());
    if (cells.length < 2) continue;
    const s = Object.keys(guessMapping(table[i])).length * 2 + (cells.every((c) => !/^[\d$.,()\-/ ]+$/.test(c)) ? 1 : 0);
    if (s > score) { score = s; best = i; }
  }
  return best;
}

// ---------------------------------------------------------------- values

export function money(v: string | undefined): number | null {
  if (v === undefined) return null;
  const s = v.trim();
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s.replace(/^\$/, '')) || /-$/.test(s);
  const n = Number(s.replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n) || !/\d/.test(s)) return null;
  return Math.round((neg ? -n : n) * 100) / 100;
}

/** A statement date -> YYYY-MM-DD. Takes 2026-12-03, 12/03/2026, 12/3/26, Excel serial numbers and "Dec 3, 2026". */
export function day(v: string | undefined): string | null {
  const s = (v ?? '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})\b/);
  if (m) {
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  if (/^\d{5}(\.\d+)?$/.test(s)) return serialToDay(Number(s));
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}

export type Kind = 'funded' | 'paid' | 'chargeback';
/** Purchased / Funded / Paid / Chargeback / Recourse, in the words factors use. Falls back to which amounts are there. */
export function kindOf(status: string | undefined, r: { advance: number | null; paidAmount: number | null }): Kind | null {
  const s = (status ?? '').toLowerCase();
  if (/charge ?back|recourse|repurchase|non.?payment|return(ed)? to (you|client)|reversal/.test(s)) return 'chargeback';
  if (/\bunpaid\b|outstanding|\bopen\b|pending|rejected|declined|on hold/.test(s) && !/purchas|fund|advance/.test(s)) return null;
  if (/\bpaid\b|closed|collected|settled|remit|short ?pa(y|id)|reserve released|complete/.test(s)) return 'paid';
  if (/purchas|fund|advance|bought|approved/.test(s)) return 'funded';
  if (s) return null;
  if (r.paidAmount !== null && r.paidAmount > 0) return 'paid';
  if (r.advance !== null && r.advance > 0) return 'funded';
  return null;
}

export interface StatementRow {
  line: number;
  invoiceNumber: string; loadNumber: string; scheduleNumber: string; debtor: string; status: string;
  invoiceAmount: number | null; advance: number | null; reserve: number | null; fees: number | null; paidAmount: number | null;
  fundedDate: string | null; paidDate: string | null; date: string | null;
  kind: Kind | null;
}

/** Rows of the statement under a column map. Blank and total lines are dropped. */
export function readRows(table: string[][], headerAt: number, mapping: FactorMapping): StatementRow[] {
  const headers = table[headerAt] ?? [];
  const col = (f: FactorField) => (mapping[f] ? headers.indexOf(mapping[f]!) : -1);
  const idx = Object.fromEntries(FIELDS.map((f) => [f, col(f)])) as Record<FactorField, number>;
  const out: StatementRow[] = [];
  for (let i = headerAt + 1; i < table.length; i++) {
    const cells = table[i];
    if (!cells.some((c) => c.trim())) continue;
    const g = (f: FactorField) => (idx[f] >= 0 ? (cells[idx[f]] ?? '').trim() : '');
    const r = {
      line: i + 1,
      invoiceNumber: g('invoiceNumber'), loadNumber: g('loadNumber'), scheduleNumber: g('scheduleNumber'), debtor: g('debtor'), status: g('status'),
      invoiceAmount: money(g('invoiceAmount')), advance: money(g('advance')), reserve: money(g('reserve')), fees: money(g('fees')), paidAmount: money(g('paidAmount')),
      fundedDate: day(g('fundedDate')), paidDate: day(g('paidDate')), date: day(g('date')),
    };
    // "Total" / "Grand total" lines at the bottom of a report.
    const total = /^(grand |sub ?)?totals?:?$/i;
    if (total.test(r.invoiceNumber) || total.test(r.loadNumber) || (!r.invoiceNumber && !r.loadNumber && cells.some((c) => total.test(c.trim())))) continue;
    if (!r.invoiceNumber && !r.loadNumber && r.invoiceAmount === null && r.advance === null && r.paidAmount === null) continue;
    out.push({ ...r, kind: kindOf(r.status, r) });
  }
  return out;
}

// ---------------------------------------------------------------- matching

export interface Candidate {
  id: string; number: string; qboDocNumber: string | null; loadNumber: string; pickupNumber: string; brokerName: string;
  total: number; status: string; sentAt: string | null; exportedAt: string | null; createdAt: string;
  fundedAt: string | null; paidAt: string | null; factorProblem: string | null;
}
export type Tier = 'invoice' | 'load' | 'amount';

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const digits = (s: string) => s.replace(/\D/g, '').replace(/^0+/, '');
const NAME_NOISE = /\b(llc|inc|co|corp|corporation|ltd|logistics|transportation|transport|freight|brokerage|services|group|the|of|and)\b/g;
const nameKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(NAME_NOISE, ' ').replace(/\s+/g, ' ').trim();
export function sameBroker(a: string, b: string) {
  const x = nameKey(a), y = nameKey(b);
  if (!x || !y) return false;
  return x === y || (x.length >= 4 && y.includes(x)) || (y.length >= 4 && x.includes(y)) || (x.split(' ')[0].length >= 4 && x.split(' ')[0] === y.split(' ')[0]);
}
const DAY = 864e5;

/** Invoice number, then load / PO number, then amount + broker + date window. Only a single match counts. */
export function matchRow(r: StatementRow, list: Candidate[]): { tier: Tier; invoice: Candidate } | { ambiguous: Candidate[] } | null {
  if (r.invoiceNumber) {
    const v = norm(r.invoiceNumber), dv = digits(r.invoiceNumber);
    let hit = list.filter((c) => norm(c.number) === v || (c.qboDocNumber && norm(c.qboDocNumber) === v));
    // "1042" for INV-1042: digits only, or with an INV prefix.
    if (!hit.length && dv && /^(INV)?\d+$/.test(v)) hit = list.filter((c) => digits(c.number) === dv && /^(INV)?\d+$/.test(norm(c.number)));
    if (hit.length === 1) return { tier: 'invoice', invoice: hit[0] };
  }
  if (r.loadNumber) {
    const v = norm(r.loadNumber);
    const hit = v ? list.filter((c) => norm(c.loadNumber) === v || (c.pickupNumber && norm(c.pickupNumber) === v)) : [];
    // A load billed twice (re-billed after a correction): the newest invoice.
    if (hit.length && new Set(hit.map((c) => c.loadNumber)).size === 1) return { tier: 'load', invoice: [...hit].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] };
  }
  const amount = r.invoiceAmount ?? (r.advance !== null && (r.fees !== null || r.reserve !== null) ? Math.round(((r.advance ?? 0) + (r.fees ?? 0) + (r.reserve ?? 0)) * 100) / 100 : null)
    ?? (r.kind === 'paid' ? r.paidAmount : null);
  const when = r.fundedDate ?? r.paidDate ?? r.date;
  if (amount !== null && (r.debtor || when)) {
    const hit = list.filter((c) => {
      if (Math.abs(c.total - amount) > 0.01) return false;
      if (r.debtor && !sameBroker(r.debtor, c.brokerName)) return false;
      if (when) {
        // Funding comes within days of the submission; payment can take months.
        const after = r.kind === 'funded' ? 30 : 150;
        const anchor = Date.parse(c.sentAt ?? c.exportedAt ?? c.createdAt);
        const t = Date.parse(`${when}T12:00:00Z`);
        if (t < anchor - 3 * DAY || t > anchor + after * DAY) return false;
      }
      return true;
    });
    if (hit.length === 1) return { tier: 'amount', invoice: hit[0] };
    if (hit.length > 1) return { ambiguous: hit };
  }
  return null;
}

// ---------------------------------------------------------------- the plan for each row

export type Action = 'fund' | 'pay' | 'chargeback' | 'none';
export interface PlannedRow extends StatementRow {
  match: { invoiceId: string; number: string; loadNumber: string; broker: string; total: number; status: string; tier: Tier | 'picked' } | null;
  candidates: { invoiceId: string; number: string; loadNumber: string; total: number }[];
  action: Action;
  note: string;
  rowKey: string | null;
}

const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const rowKey = (companyId: string, invoiceId: string, r: StatementRow) =>
  createHash('sha256').update(JSON.stringify([companyId, invoiceId, r.kind, r.advance, r.paidAmount, r.invoiceAmount, r.fundedDate ?? r.paidDate ?? r.date, norm(r.scheduleNumber)])).digest('hex').slice(0, 32);

export function planRows(companyId: string, rows: StatementRow[], list: Candidate[], applied: Set<string>, pick: Record<number, string> = {}, skip: Set<number> = new Set()): PlannedRow[] {
  const byId = new Map(list.map((c) => [c.id, c]));
  const seen = new Set<string>();
  return rows.map((r) => {
    let m = matchRow(r, list);
    let picked = false;
    if (pick[r.line] && byId.has(pick[r.line])) { m = { tier: 'amount', invoice: byId.get(pick[r.line])! }; picked = true; }
    const base = { ...r, match: null, candidates: [], action: 'none' as Action, rowKey: null };
    if (m && 'ambiguous' in m) return { ...base, candidates: m.ambiguous.map((c) => ({ invoiceId: c.id, number: c.number, loadNumber: c.loadNumber, total: c.total })), note: `${m.ambiguous.length} invoices match this amount and broker. Pick one.` };
    if (!m) return { ...base, note: 'No matching invoice' };
    const c = m.invoice;
    const match = { invoiceId: c.id, number: c.number, loadNumber: c.loadNumber, broker: c.brokerName, total: c.total, status: c.status, tier: picked ? ('picked' as const) : m.tier };
    const out = (action: Action, note: string, key: string | null = null): PlannedRow => ({ ...base, match, action, note, rowKey: key });
    if (skip.has(r.line)) return out('none', 'Skipped');
    if (!r.kind) return out('none', r.status ? `Status "${r.status}" is not funded, paid or a chargeback` : 'No status or amount to go by');
    const key = rowKey(companyId, c.id, r);
    if (applied.has(key) || seen.has(key)) return out('none', 'Already imported');
    const when = r.kind === 'funded' ? r.fundedDate ?? r.date : r.paidDate ?? r.date;
    if (when && Date.parse(`${when}T00:00:00Z`) > Date.now() + DAY) return out('none', `Date ${when} is in the future`);
    seen.add(key);
    if (r.kind === 'funded') {
      if (c.fundedAt) return out('none', 'Already funded');
      const adv = r.advance ?? (r.invoiceAmount ?? c.total) - (r.fees ?? 0) - (r.reserve ?? 0);
      return out('fund', [`Funded ${usd(adv)}`, r.fees ? `fee ${usd(r.fees)}` : '', r.reserve ? `reserve ${usd(r.reserve)}` : '', c.status === 'exported' ? 'also marks it submitted' : ''].filter(Boolean).join(', '), key);
    }
    if (r.kind === 'paid') {
      if (c.status === 'paid') return out('none', 'Already paid');
      const amt = r.paidAmount ?? r.invoiceAmount ?? c.total;
      const short = Math.round((c.total - amt) * 100) / 100;
      return out('pay', [`Paid ${usd(amt)}`, short > 0.009 ? `short ${usd(short)}` : '', r.reserve ? `reserve released ${usd(r.reserve)}` : ''].filter(Boolean).join(', '), key);
    }
    if (c.factorProblem) return out('none', 'Already flagged');
    return out('chargeback', `${/recourse/i.test(r.status) ? 'Recourse' : 'Chargeback'}: flag on the invoice and Today`, key);
  });
}

// ---------------------------------------------------------------- reading the file

export function tableFrom(b: { file?: unknown; csv?: unknown }): { table: string[][]; bytes: Uint8Array; ext: 'csv' | 'xlsx' } {
  let bytes: Uint8Array;
  if (typeof b.file === 'string' && b.file) bytes = new Uint8Array(Buffer.from(b.file.replace(/^data:[^,]*,/, ''), 'base64'));
  else if (typeof b.csv === 'string' && b.csv.trim()) bytes = new TextEncoder().encode(b.csv);
  else throw new FactorError(422, 'Choose the statement file (CSV or Excel).');
  return tableFromBytes(bytes);
}

export function tableFromBytes(bytes: Uint8Array) {
  if (bytes.length > 5_000_000) throw new FactorError(422, 'The file is over 5 MB. Split it by month.');
  if (bytes.length > 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new FactorError(422, 'This is an old Excel file (.xls). Save it as .xlsx or CSV and upload that.');
  if (bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)
    throw new FactorError(422, "This is a PDF. Download the report as CSV or Excel from the factor's portal.");
  const ext = isXlsx(bytes) ? ('xlsx' as const) : ('csv' as const);
  const table = (ext === 'xlsx' ? readXlsx(bytes) : parseCsv(new TextDecoder().decode(bytes))).map((r) => r.map((c) => (c ?? '').trim()));
  while (table.length && !table[table.length - 1].some((c) => c)) table.pop();
  if (table.length < 2) throw new FactorError(422, 'The file has no rows.');
  if (table.length > 5001) throw new FactorError(422, 'The file has over 5,000 rows. Split it by month.');
  return { table, bytes, ext };
}

// ---------------------------------------------------------------- database

async function candidates(companyId: string): Promise<Candidate[]> {
  const r = await sql`select i.id, i.number, i."qboDocNumber", i.total::float as total, i.status, i."sentAt", i."exportedAt", i."createdAt", i."fundedAt", i."paidAt", i."factorProblem",
      l."loadNumber", l."pickupNumber", coalesce(b.name, '') as "brokerName"
    from invoices i join loads l on l.id = i."loadId" left join brokers b on b.id = l."brokerId"
    where i."companyId" = ${companyId} and i.status not in ('draft', 'void') and i."createdAt" > now() - interval '540 days'`;
  const iso = (v: any) => (v ? new Date(v).toISOString() : null);
  return r.map((x: any) => ({ ...x, total: Number(x.total), sentAt: iso(x.sentAt), exportedAt: iso(x.exportedAt), createdAt: iso(x.createdAt)!, fundedAt: iso(x.fundedAt), paidAt: iso(x.paidAt) }));
}
async function appliedKeys(companyId: string) {
  return new Set<string>((await sql`select "rowKey" from factor_applied where "companyId" = ${companyId} and "undoneAt" is null`).map((r: any) => r.rowKey));
}
const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
/** companies.settings can be a JSON string inside jsonb (older rows): unwrap until it is an object. */
const settingsOf = (v: unknown): any => { let s = v; for (let i = 0; i < 3 && typeof s === 'string'; i++) s = JSON.parse(s); return s ?? {}; };

async function factorName(companyId: string, given?: unknown) {
  const g = typeof given === 'string' ? given.trim().slice(0, 80) : '';
  if (g) return g;
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  const s = settingsOf(c?.settings);
  return String(s.factorName || 'Factor').slice(0, 80);
}

async function layoutFor(companyId: string, factor: string, headers: string[], given?: FactorMapping) {
  const clean = (m: FactorMapping) => Object.fromEntries(Object.entries(m).filter(([k, v]) => (FIELDS as readonly string[]).includes(k) && typeof v === 'string' && headers.includes(v))) as FactorMapping;
  if (given && Object.keys(given).length) return { mapping: clean(given), layout: 'given' as const };
  const [saved] = await sql`select mapping from factor_maps where "companyId" = ${companyId} and lower(factor) = lower(${factor})`;
  const m = saved ? (parse(saved.mapping) as FactorMapping) : null;
  if (m && Object.keys(m).length && Object.values(m).every((v) => !v || headers.includes(v))) return { mapping: m, layout: 'saved' as const };
  return { mapping: guessMapping(headers), layout: 'guessed' as const };
}

const names = async (companyId: string) => new Map<string, string>((await sql`select id, name from users where "companyId" = ${companyId}`).map((u: any) => [u.id, u.name]));

function importOut(r: any, who: Map<string, string>) {
  const iso = (v: any) => (v ? new Date(v).toISOString() : null);
  return {
    id: r.id as string, factor: r.factor as string, filename: r.filename as string, source: r.source as 'upload' | 'email', fromAddr: r.fromAddr ?? null,
    status: r.status as 'preview' | 'applied' | 'undone', summary: parse(r.summary) ?? null,
    fileUrl: r.fileKey ? fileUrl(r.fileKey, 3600) : null,
    createdAt: iso(r.createdAt), createdBy: r.createdBy ? who.get(r.createdBy) ?? 'Office' : r.source === 'email' ? `Email from ${r.fromAddr ?? 'the factor'}` : null,
    appliedAt: iso(r.appliedAt), appliedBy: r.appliedBy ? who.get(r.appliedBy) ?? 'Office' : null,
    undoneAt: iso(r.undoneAt), undoneBy: r.undoneBy ? who.get(r.undoneBy) ?? 'Office' : null,
  };
}

/** Store a statement and return its preview. Nothing changes on any invoice until applyImport. */
export async function createImport(companyId: string, b: { file?: unknown; csv?: unknown; filename?: unknown; factor?: unknown; mapping?: FactorMapping },
  by: { userId?: string; source?: 'upload' | 'email'; fromAddr?: string } = {}) {
  const { table, bytes, ext } = tableFrom(b);
  const factor = await factorName(companyId, b.factor);
  const filename = String(b.filename ?? '').trim().slice(0, 120) || `statement.${ext}`;
  const fileHash = createHash('sha256').update(bytes).digest('hex');
  const importId = id('fim');
  const fileKey = `${companyId}/factor-statements/${importId}.${ext}`;
  await putFile(fileKey, bytes, ext === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv');
  const headerAt = findHeader(table);
  const lay = await layoutFor(companyId, factor, table[headerAt] ?? [], b.mapping);
  await sql`insert into factor_imports (id, "companyId", factor, filename, "fileKey", "fileHash", source, "fromAddr", "table", mapping, "createdBy")
    values (${importId}, ${companyId}, ${factor}, ${filename}, ${fileKey}, ${fileHash}, ${by.source ?? 'upload'}, ${by.fromAddr ?? null}, ${json(table)}::jsonb, ${json(lay.mapping)}::jsonb, ${by.userId ?? null})`;
  return previewImport(companyId, importId, undefined, lay.layout);
}

/** The preview: columns, the map in use, each row matched and what applying it would do. Re-run with a new map. */
export async function previewImport(companyId: string, importId: string, opts?: { mapping?: FactorMapping; factor?: string; pick?: Record<number, string>; skip?: number[] }, layout?: 'given' | 'saved' | 'guessed') {
  const [imp] = await sql`select * from factor_imports where id = ${importId} and "companyId" = ${companyId}`;
  if (!imp) throw new FactorError(404, 'Import not found. Upload the file again.');
  const table = parse(imp.table) as string[][];
  const headerAt = findHeader(table);
  const headers = table[headerAt] ?? [];
  let mapping = (parse(imp.mapping) ?? {}) as FactorMapping;
  let factor = imp.factor as string;
  if (imp.status === 'preview' && (opts?.mapping || opts?.factor)) {
    if (opts.factor?.trim()) factor = opts.factor.trim().slice(0, 80);
    const lay = await layoutFor(companyId, factor, headers, opts.mapping);
    mapping = lay.mapping;
    layout = lay.layout;
    await sql`update factor_imports set mapping = ${json(mapping)}::jsonb, factor = ${factor} where id = ${importId}`;
  }
  const rows = readRows(table, headerAt, mapping);
  const planned = planRows(companyId, rows, await candidates(companyId), imp.status === 'preview' ? await appliedKeys(companyId) : new Set(), opts?.pick, new Set(opts?.skip ?? []));
  const problems: string[] = [];
  if (!mapping.invoiceNumber && !mapping.loadNumber && !mapping.invoiceAmount && !mapping.advance && !mapping.paidAmount)
    problems.push('Pick the invoice # or load # column (or the amount column).');
  if (!mapping.status && !mapping.advance && !mapping.paidAmount) problems.push('Pick the status column, or the advance or paid amount column.');
  const [same] = await sql`select id, "appliedAt" from factor_imports where "companyId" = ${companyId} and "fileHash" = ${imp.fileHash} and status = 'applied' and id <> ${importId} order by "appliedAt" desc limit 1`;
  const count = (a: Action) => planned.filter((p) => p.action === a).length;
  return {
    ...importOut(imp, await names(companyId)),
    factor,
    headers, mapping, layout: layout ?? (imp.source === 'email' ? 'saved' : 'given'),
    sameFileAppliedAt: same ? new Date(same.appliedAt).toISOString() : null,
    problems,
    counts: { rows: planned.length, fund: count('fund'), pay: count('pay'), chargeback: count('chargeback'), none: count('none'), unmatched: planned.filter((p) => !p.match).length },
    rows: planned,
  };
}

const SNAP = ['status', 'sentAt', 'sentVia', 'submissionRef', 'billedTo', 'dueAt', 'fundedAt', 'fundedAmount', 'fundedFee', 'reserveAmount', 'paidAt', 'amountPaid', 'paymentNote', 'factorProblem', 'factorProblemAt'] as const;
const NUM = new Set(['fundedAmount', 'fundedFee', 'reserveAmount', 'amountPaid']);
async function snapshot(tx: typeof sql, invoiceId: string) {
  const [r] = await tx`select i.*, l.status as "loadStatus" from invoices i join loads l on l.id = i."loadId" where i.id = ${invoiceId}`;
  const out: Record<string, unknown> = {};
  for (const k of [...SNAP, 'loadStatus']) {
    const v = r[k];
    out[k] = v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : NUM.has(k) ? Number(v) : v;
  }
  return { snap: out, loadId: r.loadId as string };
}
const noon = (d: string | null) => (d ? `${d}T12:00:00.000Z` : new Date().toISOString());

/** Apply a previewed import. A second apply (a retried tap) returns the first result. The column map is remembered. */
export async function applyImport(companyId: string, importId: string, userId: string, opts: { pick?: Record<number, string>; skip?: number[] } = {}) {
  const [claim] = await sql`update factor_imports set status = 'applying' where id = ${importId} and "companyId" = ${companyId} and status = 'preview' returning *`;
  if (!claim) {
    const [cur] = await sql`select * from factor_imports where id = ${importId} and "companyId" = ${companyId}`;
    if (!cur) throw new FactorError(404, 'Import not found. Upload the file again.');
    if (cur.status === 'applied') return importOut(cur, await names(companyId));
    if (cur.status === 'applying') throw new FactorError(409, 'This import is being applied. Wait a moment.');
    throw new FactorError(409, 'This import was undone. Upload the file again to apply it.');
  }
  try {
    const table = parse(claim.table) as string[][];
    const headerAt = findHeader(table);
    const mapping = (parse(claim.mapping) ?? {}) as FactorMapping;
    const planned = planRows(companyId, readRows(table, headerAt, mapping), await candidates(companyId), await appliedKeys(companyId), opts.pick, new Set(opts.skip ?? []));
    const done = { funded: 0, paid: 0, chargebacks: 0, skipped: 0, submitted: [] as string[] };
    const tag = `${claim.factor} statement ${claim.filename}`;
    await sql.begin(async (tx) => {
      for (const p of planned) {
        if (p.action === 'none' || !p.match || !p.rowKey) { done.skipped++; continue; }
        const invId = p.match.invoiceId;
        const { snap: before, loadId } = await snapshot(tx, invId);
        const set: Record<string, unknown> = {};
        let loadStatus: string | null = null;
        if (p.action === 'fund') {
          if (before.fundedAt) { done.skipped++; continue; }
          const at = noon(p.fundedDate ?? p.date);
          set.fundedAt = at;
          set.fundedAmount = p.advance ?? Math.round(((p.invoiceAmount ?? p.match.total) - (p.fees ?? 0) - (p.reserve ?? 0)) * 100) / 100;
          if (p.fees !== null) set.fundedFee = Math.abs(p.fees);
          if (p.reserve !== null) set.reserveAmount = Math.abs(p.reserve);
          if (before.status === 'exported') Object.assign(set, { status: 'sent', sentAt: before.sentAt ?? at, sentVia: 'upload', submissionRef: before.submissionRef ?? (p.scheduleNumber || null) });
        } else if (p.action === 'pay') {
          if (before.status === 'paid') { done.skipped++; continue; }
          const at = noon(p.paidDate ?? p.date);
          const amt = p.paidAmount ?? p.invoiceAmount ?? p.match.total;
          Object.assign(set, {
            status: 'paid', paidAt: at, amountPaid: amt,
            paymentNote: [tag, p.reserve ? `reserve released ${usd(Math.abs(p.reserve))}` : '', p.fees ? `fees ${usd(Math.abs(p.fees))}` : ''].filter(Boolean).join(', '),
          });
          if (before.status === 'exported') Object.assign(set, { sentAt: before.sentAt ?? at, sentVia: 'upload', submissionRef: before.submissionRef ?? (p.scheduleNumber || null) });
          loadStatus = 'paid';
        } else {
          if (before.factorProblem) { done.skipped++; continue; }
          const what = /recourse/i.test(p.status) ? 'Recourse' : 'Chargeback';
          const amt = p.paidAmount ?? p.advance ?? p.invoiceAmount;
          set.factorProblem = `${what} from ${claim.factor}${amt ? ` ${usd(Math.abs(amt))}` : ''}${p.date || p.paidDate ? ` on ${p.paidDate ?? p.date}` : ''}`;
          set.factorProblemAt = new Date().toISOString();
        }
        // Claim the row key first: a key already applied (another import, a double tap) is skipped, never applied twice.
        const appliedId = id('fap');
        const after = { ...before, ...set, ...(loadStatus ? { loadStatus } : {}) };
        const [ok] = await tx`insert into factor_applied (id, "companyId", "importId", "invoiceId", "rowKey", line, action, fields, before, after)
          values (${appliedId}, ${companyId}, ${importId}, ${invId}, ${p.rowKey}, ${p.line}, ${p.action}, ${json(Object.keys(set).concat(loadStatus ? ['loadStatus'] : []))}::jsonb, ${json(before)}::jsonb, ${json(after)}::jsonb)
          on conflict ("companyId", "rowKey") where "undoneAt" is null do nothing returning id`;
        if (!ok) { done.skipped++; continue; }
        await tx`update invoices set ${tx(set)} where id = ${invId}`;
        if (loadStatus) await tx`update loads set status = ${loadStatus} where id = ${loadId}`;
        if (set.status === 'sent') done.submitted.push(invId);
        if (p.action === 'fund') done.funded++;
        else if (p.action === 'pay') done.paid++;
        else done.chargebacks++;
      }
      const summary = { rows: planned.length, funded: done.funded, paid: done.paid, chargebacks: done.chargebacks, skipped: done.skipped };
      await tx`update factor_imports set status = 'applied', summary = ${json(summary)}::jsonb, "appliedBy" = ${userId}, "appliedAt" = now() where id = ${importId}`;
      if (Object.keys(mapping).length)
        await tx`insert into factor_maps ("companyId", factor, mapping) values (${companyId}, ${claim.factor}, ${json(mapping)}::jsonb)
          on conflict ("companyId", factor) do update set mapping = excluded.mapping, "updatedAt" = now()`;
    });
    // Submitted through the statement: due dates like "Mark submitted".
    if (done.submitted.length) await markSent(companyId, done.submitted, 'factor');
    const [r] = await sql`select * from factor_imports where id = ${importId}`;
    return importOut(r, await names(companyId));
  } catch (e) {
    await sql`update factor_imports set status = 'preview' where id = ${importId} and status = 'applying'`;
    throw e;
  }
}

/**
 * Undo an applied import: each invoice it changed goes back to how it was before. An invoice changed since (paid by
 * hand, funded again, problem cleared) is left as it is and listed. Undone rows can be imported again.
 */
export async function undoImport(companyId: string, importId: string, userId: string) {
  const [imp] = await sql`select * from factor_imports where id = ${importId} and "companyId" = ${companyId}`;
  if (!imp) throw new FactorError(404, 'Import not found.');
  if (imp.status === 'preview') {
    await sql`delete from factor_imports where id = ${importId}`;
    return { undone: 0, keptAsIs: [] as string[], status: 'deleted' as const };
  }
  if (imp.status === 'undone') return { undone: 0, keptAsIs: [] as string[], status: 'undone' as const };
  if (imp.status !== 'applied') throw new FactorError(409, 'This import is being applied. Wait a moment.');
  let undone = 0;
  const keptAsIs: string[] = [];
  await sql.begin(async (tx) => {
    const list = await tx`select a.*, i.number from factor_applied a join invoices i on i.id = a."invoiceId" where a."importId" = ${importId} and a."undoneAt" is null order by a.line desc`;
    for (const a of list) {
      const fields = parse(a.fields) as string[];
      const before = parse(a.before) as Record<string, unknown>, after = parse(a.after) as Record<string, unknown>;
      const { snap: now, loadId } = await snapshot(tx, a.invoiceId);
      const same = (k: string) => (k.endsWith('At') && now[k] && after[k] ? Date.parse(String(now[k])) === Date.parse(String(after[k])) : JSON.stringify(now[k] ?? null) === JSON.stringify(after[k] ?? null));
      if (!fields.every(same)) { keptAsIs.push(a.number); continue; }
      const set: Record<string, unknown> = {};
      for (const k of fields) if (k !== 'loadStatus') set[k] = before[k] ?? null;
      // Marked submitted by the statement: the due date set with it goes too.
      if (fields.includes('sentAt') && !before.sentAt) Object.assign(set, { dueAt: before.dueAt ?? null, billedTo: before.billedTo ?? null });
      if (Object.keys(set).length) await tx`update invoices set ${tx(set)} where id = ${a.invoiceId}`;
      if (fields.includes('loadStatus')) await tx`update loads set status = ${before.loadStatus as string} where id = ${loadId} and status = ${after.loadStatus as string}`;
      await tx`update factor_applied set "undoneAt" = now() where id = ${a.id}`;
      undone++;
    }
    const summary = { ...(parse(imp.summary) ?? {}), undone, keptAsIs };
    await tx`update factor_imports set status = 'undone', "undoneBy" = ${userId}, "undoneAt" = now(), summary = ${json(summary)}::jsonb where id = ${importId}`;
  });
  return { undone, keptAsIs, status: 'undone' as const };
}

export async function listImports(companyId: string) {
  // Previews nobody applied go after two weeks (the file with them).
  await sql`delete from factor_imports where "companyId" = ${companyId} and status = 'preview' and "createdAt" < now() - interval '14 days'`;
  const who = await names(companyId);
  return (await sql`select id, "companyId", factor, filename, "fileKey", source, "fromAddr", status, summary, "createdBy", "createdAt", "appliedBy", "appliedAt", "undoneBy", "undoneAt"
    from factor_imports where "companyId" = ${companyId} order by "createdAt" desc limit 50`).map((r: any) => importOut(r, who));
}

/** Chargebacks and recourse on invoices, for Billing and Today. */
export async function problems(companyId: string) {
  const r = await sql`select i.id, i.number, i."loadId", l."loadNumber", i."factorProblem", i."factorProblemAt", i.total::float as total
    from invoices i join loads l on l.id = i."loadId" where i."companyId" = ${companyId} and i."factorProblem" is not null order by i."factorProblemAt" desc limit 50`;
  return r.map((x: any) => ({ invoiceId: x.id, number: x.number, loadId: x.loadId, loadNumber: x.loadNumber, problem: x.factorProblem, at: new Date(x.factorProblemAt).toISOString(), total: Number(x.total) }));
}

export async function clearProblem(companyId: string, invoiceId: string) {
  const r = await sql`update invoices set "factorProblem" = null, "factorProblemAt" = null where id = ${invoiceId} and "companyId" = ${companyId} returning id`;
  if (!r.length) throw new FactorError(404, 'Invoice not found.');
  return { ok: true };
}

export async function pendingCount(companyId: string) {
  const [r] = await sql`select count(*)::int as n from factor_imports where "companyId" = ${companyId} and status = 'preview' and source = 'email'`;
  return r.n as number;
}

/**
 * A CSV or Excel attachment from the factor's email address (rate cons by email, intake.ts): kept as a pending import
 * for the office to review and apply. Nothing is applied by itself. The same file twice is kept once.
 */
export async function queueFromEmail(companyId: string, a: { filename: string; data: Uint8Array; fromAddr: string }) {
  const hash = createHash('sha256').update(a.data).digest('hex');
  const [dup] = await sql`select id from factor_imports where "companyId" = ${companyId} and "fileHash" = ${hash} and source = 'email' and status <> 'undone'`;
  if (dup) return dup.id as string;
  const r = await createImport(companyId, { file: Buffer.from(a.data).toString('base64'), filename: a.filename }, { source: 'email', fromAddr: a.fromAddr });
  return r.id;
}

const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'live.com', 'aol.com', 'icloud.com', 'me.com', 'msn.com', 'comcast.net']);

/** Is this attachment from the company's factor and a statement file? */
export async function isFactorStatement(companyId: string, fromAddr: string, filename: string, contentType: string) {
  if (!/\.(csv|xlsx)$/i.test(filename) && !/csv|spreadsheetml/.test(contentType.toLowerCase())) return false;
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  const s = settingsOf(c?.settings);
  const from = fromAddr.trim().toLowerCase();
  const factorAddrs = [s.factorEmail, ...(Array.isArray(s.factorStatementFrom) ? s.factorStatementFrom : [])].filter(Boolean).map((x: string) => String(x).trim().toLowerCase());
  // The factor's address, or another address at the factor's domain (statements often come from a reports@ box).
  const domain = (x: string) => x.split('@')[1] ?? '';
  return factorAddrs.some((x) => x === from || (!!domain(x) && !FREE_MAIL.has(domain(x)) && domain(x) === domain(from)));
}
