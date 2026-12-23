/**
 * Reading amounts off tickets and receipts: lumper receipts, scale tickets, fuel receipts, and other receipts
 * (toll, parking, repair). Same cascade as rate cons (ai.ts):
 *   1. the document's own text (PDF text layer, or the text the phone read) + rules: free, a few ms;
 *   2. a fast vision model if the rules answer is missing something or doesn't add up;
 *   3. the strong model only if the fast answer still doesn't hold together.
 * Every field gets a confidence (0-1); fields under LOW are listed in lowConfidence for the app to highlight.
 * Without an AI key the reader is off: status "not_read" and every screen works as before (manual entry).
 */
import { aiProvider, structured } from './ai';
import { id, json, sql } from './db';
import { env, has } from './env';
import { extractFuel } from './ocr';
import { allows, recordCost } from './plans';
import * as usage from './usage';
import { getFile } from './storage';
import { pdfText } from './ratecon';

export type TicketKind = 'lumper' | 'scale' | 'fuel' | 'receipt';
export const TICKET_KINDS: TicketKind[] = ['lumper', 'scale', 'fuel', 'receipt'];

export interface TicketFields {
  /** Total paid, in dollars (the whole receipt; for fuel, diesel plus DEF). */
  amount?: number;
  /** YYYY-MM-DD and HH:mm as printed (no time zone). */
  date?: string;
  time?: string;
  /** Vendor, facility or truck stop. */
  vendor?: string;
  /** Receipt, ticket, transaction or invoice number. */
  ticketNumber?: string;
  // Scale tickets
  grossLbs?: number;
  tareLbs?: number;
  netLbs?: number;
  /** Axle groups as printed: [steer, drive, trailer] on a CAT ticket. */
  axleLbs?: number[];
  // Fuel receipts (diesel and DEF kept apart: DEF is not taxable fuel for IFTA)
  gallons?: number;
  pricePerGallon?: number;
  fuelTotal?: number;
  state?: string;
  defGallons?: number;
  defAmount?: number;
}
export type TicketField = keyof TicketFields;
const FIELDS: TicketField[] = ['amount', 'date', 'time', 'vendor', 'ticketNumber', 'grossLbs', 'tareLbs', 'netLbs', 'axleLbs', 'gallons', 'pricePerGallon', 'fuelTotal', 'state', 'defGallons', 'defAmount'];

export interface TicketReading {
  /** read: fields below; not_read: reader off, nothing to read, or not on the plan; failed: the AI calls failed. */
  status: 'read' | 'not_read' | 'failed';
  kind: TicketKind;
  fields: TicketFields;
  confidence: Partial<Record<TicketField, number>>;
  /** Fields to check by hand (confidence under 0.7, or missing but expected). */
  lowConfidence: TicketField[];
  /** "rules" (no AI), the model that read it, or "" when not read. */
  source: string;
  cost: number;
  /** Scale tickets: gross over 80,000 lb. */
  overweight?: boolean;
  note?: string;
  readAt: string;
}

export const MAX_GROSS_LBS = 80_000;
const LOW = 0.7;
const ACCEPT = 0.8;

// ---------------------------------------------------------------- rules over text

const STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY AB BC MB NB NL NS ON PE QC SK YT NT NU'.split(' '));
const MONTHS: Record<string, number> = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const pad = (n: number | string) => String(n).padStart(2, '0');
const money = (s: string) => Number(s.replace(/[$,\s]/g, ''));
const lbs = (s: string) => Number(s.replace(/[,\s]/g, ''));
const r2 = (n: number) => Math.round(n * 100) / 100;

/** What kind of paper this is, from its text. */
export function detectKind(text: string): TicketKind {
  const t = text.toUpperCase();
  if (/\bCAT SCALE|\bSCALE\b|WEIGH(?:T|MASTER)? TICKET|\bGROSS\b[\s\S]{0,80}\bTARE\b|STEER\s*AXLE|DRIVE\s*AXLE/.test(t)) return 'scale';
  if (/\bLUMPER|UNLOAD(?:ING)?\b|LUMPING|CAPSTONE|\bPALLETS?\b.*\b(?:UNLOAD|RESTACK)|RESTACK/.test(t)) return 'lumper';
  if (/\b(?:DIESEL|ULSD|DSL)\b|\bPUMP\s*#?\s*\d|\bGALLONS\b|PRICE\s*\/\s*GAL/.test(t)) return 'fuel';
  return 'receipt';
}

function findDate(t: string): string | undefined {
  const iso = t.match(/\b(20\d\d)-(\d{2})-(\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = t.match(/\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})\b/);
  if (us) {
    const y = us[3].length === 2 ? `20${us[3]}` : us[3];
    if (Number(us[1]) <= 12 && Number(us[2]) <= 31) return `${y}-${pad(us[1])}-${pad(us[2])}`;
  }
  const mon = t.match(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*\.?\s+(\d{1,2}),?\s+(20\d\d)\b/);
  if (mon) return `${mon[3]}-${pad(MONTHS[mon[1]])}-${pad(mon[2])}`;
  return undefined;
}

function findTime(t: string): string | undefined {
  const m = t.match(/\b([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\s*(AM|PM)?\b/);
  if (!m) return undefined;
  let h = Number(m[1]);
  if (m[3] === 'PM' && h < 12) h += 12;
  if (m[3] === 'AM' && h === 12) h = 0;
  return `${pad(h)}:${m[2]}`;
}

/**
 * Read a receipt or ticket from its text. Confidence: 0.9 for a labelled value, 0.6 for a guess; values that
 * cross-check (gallons x price = total, axles add up to gross, gross - tare = net) go up, values that conflict go down.
 */
export function parseTicket(text: string, kindHint?: TicketKind): { kind: TicketKind; fields: TicketFields; confidence: Partial<Record<TicketField, number>> } {
  const t = (text ?? '').toUpperCase().replace(/[ \t]+/g, ' ');
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const kind = kindHint ?? detectKind(t);
  const f: TicketFields = {};
  const c: Partial<Record<TicketField, number>> = {};
  const set = <K extends TicketField>(k: K, v: TicketFields[K] | undefined, conf: number) => { if (v !== undefined && v !== null && !(typeof v === 'number' && !Number.isFinite(v))) { f[k] = v; c[k] = conf; } };

  // Amount: the last labelled total that isn't a subtotal, tax or a count of gallons / pallets.
  const totals = [...t.matchAll(/(?<!SUB )\b(GRAND TOTAL|TOTAL (?:DUE|PAID|SALE|CHARGES?|AMOUNT)|AMOUNT (?:DUE|PAID|CHARGED)|TOTAL|BALANCE (?:DUE|PAID)|AMOUNT|FEE)\b\s*(?:USD)?\s*[:=]?\s*\$?\s*(\d{1,5}(?:,\d{3})*\.\d{2})\b/g)];
  // A labelled total wins over a fee line; among totals, the last one printed.
  const labelled = totals.filter((m) => m[1] !== 'FEE');
  const pick = (labelled.length ? labelled : totals).at(-1);
  if (pick) set('amount', money(pick[2]), labelled.length ? 0.9 : 0.8);
  else {
    const dollars = [...t.matchAll(/\$\s?(\d{1,5}(?:,\d{3})*\.\d{2})\b/g)].map((m) => money(m[1]));
    if (dollars.length) set('amount', Math.max(...dollars), dollars.length === 1 ? 0.65 : 0.5);
  }
  set('date', findDate(t), 0.9);
  set('time', findTime(t), 0.85);
  const num = t.match(/\b(?:RECEIPT|TICKET|TRANS(?:ACTION)?|INVOICE|INV|REF(?:ERENCE)?|WEIGH)\s*(?:NO\.?|NUMBER|NUM|ID|#)\s*[:#]?\s*([A-Z0-9][A-Z0-9-]{2,})/);
  if (num) set('ticketNumber', num[1], 0.85);
  const head = lines.find((l) => /[A-Z]{3}/.test(l) && !/^(?:RECEIPT|CUSTOMER COPY|WELCOME|ORIGINAL|DUPLICATE)\b/.test(l) && !/\d{1,2}[\/-]\d{1,2}[\/-]\d{2}/.test(l));
  if (head) set('vendor', head.replace(/\s*#\s*\d+$/, '').slice(0, 80), 0.6);

  if (kind === 'scale') {
    const w = (label: string) => t.match(new RegExp(`\\b${label}\\b(?:\\s*WE?I?GHT)?\\s*[:=]?\\s*(\\d{1,3}(?:,\\d{3})|\\d{4,6})\\s*(?:LBS?|#)?`));
    const gross = w('GROSS'), tare = w('TARE'), net = w('NET');
    if (gross) set('grossLbs', lbs(gross[1]), 0.9);
    if (tare) set('tareLbs', lbs(tare[1]), 0.9);
    if (net) set('netLbs', lbs(net[1]), 0.9);
    const axles = ['STEER', 'DRIVE', 'TRAILER'].map((a) => t.match(new RegExp(`\\b${a}(?:\\s*AXLES?)?\\s*[:=]?\\s*(\\d{1,3}(?:,\\d{3})|\\d{4,5})\\s*(?:LBS?|#)?`))).map((m) => (m ? lbs(m[1]) : undefined));
    if (axles.some((a) => a !== undefined)) {
      set('axleLbs', axles.map((a) => a ?? 0), 0.85);
      const sum = axles.reduce((s: number, a) => s + (a ?? 0), 0);
      if (f.grossLbs === undefined && axles.every((a) => a !== undefined)) set('grossLbs', sum, 0.8);
      else if (f.grossLbs !== undefined && axles.every((a) => a !== undefined)) {
        const ok = Math.abs(sum - f.grossLbs) <= 40;
        c.grossLbs = ok ? 0.97 : 0.5;
        c.axleLbs = ok ? 0.95 : 0.5;
      }
    }
    if (f.grossLbs !== undefined && f.tareLbs !== undefined) {
      if (f.netLbs === undefined) set('netLbs', f.grossLbs - f.tareLbs, 0.8);
      else if (Math.abs(f.grossLbs - f.tareLbs - f.netLbs) > 20) { c.grossLbs = Math.min(c.grossLbs!, 0.5); c.netLbs = 0.5; c.tareLbs = 0.5; }
      else { c.grossLbs = Math.max(c.grossLbs!, 0.95); c.netLbs = 0.95; c.tareLbs = 0.95; }
    }
    if (f.grossLbs !== undefined && !(f.grossLbs > 1000 && f.grossLbs < 200_000)) c.grossLbs = 0.3;
  }

  if (kind === 'fuel') {
    // DEF lines: "DEF 10.000 GAL @ 3.299 32.99". Kept apart, then the rest is read like a fuel receipt.
    const defLine = lines.find((l) => /\bDEF\b|DIESEL EXHAUST/.test(l) && /\d+\.\d{1,3}\s*(?:GAL|G)\b/.test(l));
    if (defLine) {
      const g = defLine.match(/(\d+\.\d{1,3})\s*(?:GAL|G)\b/);
      const amts = [...defLine.matchAll(/\$?(\d{1,4}\.\d{2})(?!\d)/g)].map((m) => Number(m[1]));
      if (g) set('defGallons', Number(g[1]), 0.85);
      if (amts.length) set('defAmount', amts[amts.length - 1], 0.85);
    }
    const rest = lines.filter((l) => l !== defLine).join('\n');
    const fu = extractFuel(rest);
    set('gallons', fu.gallons, 0.9);
    set('pricePerGallon', fu.pricePerGallon, 0.9);
    set('state', fu.jurisdiction, 0.85);
    const fuelLine = rest.match(/\b(?:FUEL TOTAL|DIESEL TOTAL|FUEL SALE|DIESEL)\b[^\n$\d]*\$?\s*(\d{1,5}(?:,\d{3})*\.\d{2})\s*$/m);
    if (fuelLine) set('fuelTotal', money(fuelLine[1]), 0.9);
    else if (f.gallons && f.pricePerGallon) set('fuelTotal', r2(f.gallons * f.pricePerGallon), 0.75);
    else if (f.amount && f.defAmount === undefined) set('fuelTotal', f.amount, 0.7);
    if (f.gallons && f.pricePerGallon && f.fuelTotal) {
      const ok = Math.abs(f.gallons * f.pricePerGallon - f.fuelTotal) <= f.fuelTotal * 0.01 + 0.05;
      for (const k of ['gallons', 'pricePerGallon', 'fuelTotal'] as const) c[k] = ok ? Math.max(c[k]!, 0.95) : 0.5;
    }
    if (f.amount !== undefined && f.fuelTotal !== undefined) {
      const ok = Math.abs(f.fuelTotal + (f.defAmount ?? 0) - f.amount) <= 0.05;
      c.amount = ok ? Math.max(c.amount!, 0.95) : Math.min(c.amount!, 0.6);
    }
    if (f.amount === undefined && f.fuelTotal !== undefined) set('amount', r2(f.fuelTotal + (f.defAmount ?? 0)), 0.75);
  }
  if (f.amount !== undefined && !(f.amount > 0 && f.amount < 20_000)) c.amount = 0.3;
  return { kind, fields: f, confidence: c };
}

/** Fields each kind needs before it's worth showing. */
const REQUIRED: Record<TicketKind, TicketField[]> = {
  lumper: ['amount'],
  receipt: ['amount'],
  scale: ['grossLbs'],
  fuel: ['gallons', 'amount', 'state'],
};

/** Fields to check by hand: needed but missing, or under the confidence bar. */
export function lowFields(kind: TicketKind, fields: TicketFields, confidence: Partial<Record<TicketField, number>>, bar = LOW): TicketField[] {
  const out = new Set<TicketField>();
  for (const k of REQUIRED[kind]) if (fields[k] === undefined || (confidence[k] ?? 0) < bar) out.add(k);
  for (const k of Object.keys(fields) as TicketField[]) if ((confidence[k] ?? 0) < LOW) out.add(k);
  return [...out];
}

function build(kind: TicketKind, fields: TicketFields, confidence: Partial<Record<TicketField, number>>, source: string, cost: number): TicketReading {
  const out: TicketReading = { status: 'read', kind, fields, confidence, lowConfidence: lowFields(kind, fields, confidence), source, cost, readAt: new Date().toISOString() };
  if (fields.grossLbs !== undefined) out.overweight = fields.grossLbs > MAX_GROSS_LBS;
  return out;
}

const notRead = (kind: TicketKind, note: string, cost = 0): TicketReading => ({ status: 'not_read', kind, fields: {}, confidence: {}, lowConfidence: [], source: '', cost, note, readAt: new Date().toISOString() });

/** Good enough to stop: every needed field there, at the bar. */
const good = (r: TicketReading) => r.status === 'read' && REQUIRED[r.kind].every((k) => r.fields[k] !== undefined && (r.confidence[k] ?? 0) >= ACCEPT);
const score = (r: TicketReading) => REQUIRED[r.kind].filter((k) => r.fields[k] !== undefined).length * 10 - r.lowConfidence.length;

// ---------------------------------------------------------------- vision models

const str = { type: 'string' }, num = { type: 'number' };
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: TICKET_KINDS },
    amount: num, date: str, time: str, vendor: str, ticketNumber: str,
    grossLbs: num, tareLbs: num, netLbs: num, axleLbs: { type: 'array', items: num },
    gallons: num, pricePerGallon: num, fuelTotal: num, state: str, defGallons: num, defAmount: num,
    confidence: { type: 'object', additionalProperties: false, properties: Object.fromEntries(FIELDS.map((k) => [k, num])), required: FIELDS },
  },
  required: ['kind', ...FIELDS, 'confidence'],
};

const prompt = (kind?: TicketKind) => `This is a receipt or ticket a truck driver got on the road${kind ? ` (probably a ${kind === 'receipt' ? 'toll, parking or repair receipt' : kind === 'scale' ? 'scale / weight ticket' : `${kind} receipt`})` : ''}. Read it.
- kind: lumper (unloading / lumper receipt), scale (scale or weight ticket), fuel (fuel receipt), receipt (anything else: toll, parking, repair, wash).
- amount: the total paid in US dollars (the whole receipt; for fuel, diesel plus DEF). 0 if none.
- date "YYYY-MM-DD" and time "HH:mm" (24 h) as printed. vendor: the business, facility or truck stop. ticketNumber: receipt / ticket / transaction number.
- Scale tickets: grossLbs, tareLbs, netLbs in pounds; axleLbs: the axle group weights in order (steer, drive, trailer), [] if not shown.
- Fuel: gallons and pricePerGallon of truck diesel only; fuelTotal the diesel dollars; state the 2-letter state or province of the station; defGallons / defAmount for DEF (diesel exhaust fluid) bought on the same receipt, 0 if none.
- Use 0, "" or [] for anything not printed. Never guess a number that isn't on the page.
- confidence: for every field, 0 to 1: how sure you are you read it right (1 = clearly printed; 0 when not on the page).`;

type ModelAnswer = Record<TicketField, any> & { kind: TicketKind; confidence: Record<TicketField, number> };

function fromModel(a: ModelAnswer, hint: TicketKind | undefined) {
  const kind: TicketKind = hint ?? (TICKET_KINDS.includes(a.kind) ? a.kind : 'receipt');
  const fields: TicketFields = {};
  const conf: Partial<Record<TicketField, number>> = {};
  for (const k of FIELDS) {
    const v = a[k];
    const empty = v === undefined || v === null || v === '' || v === 0 || (Array.isArray(v) && !v.length);
    if (empty) continue;
    (fields as any)[k] = k === 'state' ? String(v).toUpperCase().slice(0, 2) : v;
    conf[k] = Math.max(0, Math.min(1, Number(a.confidence?.[k] ?? 0.5)));
  }
  if (fields.state && !STATES.has(fields.state)) conf.state = 0.3;
  return { kind, fields, conf };
}

// ---------------------------------------------------------------- the cascade

type Page = { data: Uint8Array; contentType: string };

/** Read a ticket: text + rules, then the fast model, then the strong one. Off (not_read) without an AI key. */
export async function readTicket(pages: Page[], opts: { kind?: TicketKind; ocrText?: string } = {}): Promise<TicketReading> {
  const hint = opts.kind && TICKET_KINDS.includes(opts.kind) ? opts.kind : undefined;
  if (!aiProvider()) return notRead(hint ?? 'receipt', 'AI reading is off.');
  // 1. Text: a PDF's own text layer, else what the phone read.
  const pdf = pages.find((p) => p.contentType.includes('pdf'));
  const text = (pdf ? await pdfText(pdf.data) : '') || opts.ocrText || '';
  let rules: TicketReading | null = null;
  if (text.replace(/\s/g, '').length >= 30) {
    const p = parseTicket(text, hint);
    rules = build(p.kind, p.fields, p.confidence, 'rules', 0);
    if (good(rules)) return rules;
  }
  const images = pages.filter((p) => /^image\/|pdf/.test(p.contentType));
  if (!images.length) return rules ?? notRead(hint ?? 'receipt', 'Nothing to read.');

  // 2. Fast model, 3. strong model if the fast answer doesn't hold together.
  let best: TicketReading | null = null;
  let spent = 0, failed = 0;
  for (const tier of ['fast', 'strong'] as const) {
    try {
      const r = await structured<ModelAnswer>(tier, images, prompt(hint ?? rules?.kind), SCHEMA, 3000);
      spent += r.cost;
      const m = fromModel(r.data, hint);
      // Cross-check the model's numbers with the same rules (scale math, fuel math).
      const out = build(m.kind, m.fields, checkMath(m.kind, m.fields, m.conf), r.model, spent);
      if (good(out)) return { ...out, cost: spent };
      if (!best || score(out) > score(best)) best = out;
    } catch (e) {
      failed++;
      console.error(`ticket ${tier} model failed`, e);
    }
  }
  if (best) return { ...best, cost: spent };
  if (rules) return { ...rules, cost: spent };
  return failed ? { ...notRead(hint ?? 'receipt', 'Could not read it. Type the amount.', spent), status: 'failed' } : notRead(hint ?? 'receipt', 'Nothing read.', spent);
}

/** The model's own confidence, lowered where its numbers don't add up. */
function checkMath(kind: TicketKind, f: TicketFields, conf: Partial<Record<TicketField, number>>) {
  const c = { ...conf };
  if (kind === 'scale' && f.grossLbs !== undefined) {
    if (f.axleLbs?.length === 3 && Math.abs(f.axleLbs.reduce((s, a) => s + a, 0) - f.grossLbs) > 40) c.grossLbs = Math.min(c.grossLbs ?? 0, 0.5);
    if (f.tareLbs !== undefined && f.netLbs !== undefined && Math.abs(f.grossLbs - f.tareLbs - f.netLbs) > 20) c.grossLbs = Math.min(c.grossLbs ?? 0, 0.5);
  }
  if (kind === 'fuel' && f.gallons && f.pricePerGallon && f.fuelTotal && Math.abs(f.gallons * f.pricePerGallon - f.fuelTotal) > f.fuelTotal * 0.01 + 0.05) {
    c.gallons = Math.min(c.gallons ?? 0, 0.5);
    c.fuelTotal = Math.min(c.fuelTotal ?? 0, 0.5);
  }
  return c;
}

// ---------------------------------------------------------------- wiring

export const ticketsStatus = () => ({ reading: has.ai(), provider: aiProvider() });

/** The plan includes AI reading (always true while billing isn't enforced). */
async function onPlan(companyId: string) {
  return !env.billingEnforce || (await allows(companyId, 'ai_reading'));
}

const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v ?? null) as TicketReading | null;

async function filesOf(pages: { key: string; contentType: string; sample?: string }[]) {
  const real = pages.filter((p) => !p.sample && p.key);
  return (await Promise.all(real.map(async (p) => { const f = await getFile(p.key); return f ? { data: f.data, contentType: p.contentType } : null; }))).filter(Boolean) as Page[];
}

/** Read stored pages for a company: plan check, read, record the cost. */
export async function readForCompany(companyId: string, pages: { key: string; contentType: string; sample?: string }[], opts: { kind?: TicketKind; ocrText?: string } = {}) {
  const kind = opts.kind ?? 'receipt';
  if (!has.ai()) return notRead(kind, 'AI reading is off.');
  if (!(await onPlan(companyId))) return notRead(kind, 'AI reading is not on your plan.');
  const files = await filesOf(pages);
  if (!files.length && !opts.ocrText) return notRead(kind, 'Nothing to read.');
  // One of today's document reads (usage.ts), given back when the rules read it without a model.
  try {
    await usage.spend(companyId, 'ai');
  } catch (e) {
    if (e instanceof usage.UsageStop) return notRead(kind, e.message);
    throw e;
  }
  const r = await readTicket(files, opts);
  if (!(r.cost > 0)) await usage.refund(companyId, 'ai');
  await recordCost(companyId, 'ai_ticket', r.cost);
  return r;
}

/** A reading saved for a later report (the driver confirms the amount, then sends the extra with readingId). */
export async function saveReading(companyId: string, userId: string, kind: TicketKind, pages: unknown[], reading: TicketReading) {
  const rid = id('tr');
  await sql`insert into ticket_readings (id, "companyId", "userId", kind, pages, reading) values (${rid}, ${companyId}, ${userId}, ${kind}, ${json(pages)}::jsonb, ${json(reading)}::jsonb)`;
  return rid;
}

export async function getReading(companyId: string, readingId: string) {
  const [r] = await sql`select * from ticket_readings where id = ${readingId} and "companyId" = ${companyId}`;
  if (!r) return null;
  return { pages: (typeof r.pages === 'string' ? JSON.parse(r.pages) : r.pages) as { key: string; contentType: string; sample?: string }[], reading: parse(r.reading)! };
}

/** In-flight background readings (tests and shutdown can wait on them). */
export const pendingReadings = new Set<Promise<unknown>>();
function background(work: () => Promise<unknown>) {
  const p = work().catch((e) => console.error('ticket reading failed', e));
  pendingReadings.add(p);
  p.finally(() => pendingReadings.delete(p));
}

/** A lumper or scale document was uploaded (or sorted as one): read it and keep the reading on the document. */
export async function readDocument(companyId: string, docId: string, type: string, pages: { key: string; contentType: string; sample?: string }[], ocrText: string) {
  if (type !== 'lumper' && type !== 'scale') return;
  const r = await readForCompany(companyId, pages, { kind: type, ocrText });
  if (r.status === 'not_read' && r.note === 'AI reading is off.') return;
  await sql`update documents set reading = ${json(r)}::jsonb where id = ${docId}`;
}

/** Extras the driver pays and keeps a receipt for. */
export const READ_EXTRAS = new Set(['lumper', 'fuel']);

/** After an extra is saved: a receipt sent without a reading (offline, older app) is read in the background. */
export function afterExtraSaved(companyId: string, accId: string, type: string, receipt: { key: string; contentType: string; sample?: string }[], hasReading: boolean) {
  if (hasReading || !READ_EXTRAS.has(type) || !has.ai() || !receipt.some((p) => !p.sample)) return;
  background(async () => {
    const r = await readForCompany(companyId, receipt, { kind: type === 'fuel' ? 'fuel' : 'lumper' });
    await sql`update accessorials set reading = ${json(r)}::jsonb where id = ${accId}`;
  });
}

/** Fuel purchase saved with a receipt but the phone's text left gaps: read the photo and fill only the blanks. */
export function afterFuelSaved(companyId: string, fuelId: string) {
  if (!has.ai()) return;
  background(async () => {
    const [fp] = await sql`select * from fuel_purchases where id = ${fuelId}`;
    if (!fp) return;
    const receipt = (typeof fp.receipt === 'string' ? JSON.parse(fp.receipt) : fp.receipt) ?? [];
    if (!receipt.some((p: any) => !p.sample && p.key)) return;
    if (fp.gallons != null && fp.jurisdiction && fp.totalAmount != null) return;
    const r = await readForCompany(companyId, receipt, { kind: 'fuel', ocrText: fp.ocrText ?? '' });
    if (r.status !== 'read') return;
    const f = r.fields;
    await sql`update fuel_purchases set
      gallons = coalesce(gallons, ${f.gallons ?? null}), "pricePerGallon" = coalesce("pricePerGallon", ${f.pricePerGallon ?? null}),
      "totalAmount" = coalesce("totalAmount", ${f.fuelTotal ?? f.amount ?? null}), jurisdiction = coalesce(jurisdiction, ${f.state ?? null}),
      seller = coalesce(seller, ${f.vendor ?? null}), reading = ${json(r)}::jsonb
      where id = ${fuelId}`;
  });
}

/**
 * Fill what the phone's OCR missed on a fuel receipt from an AI reading. Returns the merged fields and which came
 * from the AI, for the driver to confirm.
 */
export function fillFuel<T extends { gallons?: number; pricePerGallon?: number; totalAmount?: number; jurisdiction?: string; date?: string; time?: string; seller?: string }>(ocr: T, r: TicketReading) {
  const out: T & { defGallons?: number; defAmount?: number } = { ...ocr };
  const filled: string[] = [];
  const low = new Set(r.lowConfidence);
  const lowOut: string[] = [];
  const put = (k: keyof T & string, v: unknown, from: TicketField) => {
    if (v === undefined || (out as any)[k] !== undefined) return;
    (out as any)[k] = v;
    filled.push(k);
    if (low.has(from)) lowOut.push(k);
  };
  if (r.status === 'read') {
    const f = r.fields;
    put('gallons', f.gallons, 'gallons');
    put('pricePerGallon', f.pricePerGallon, 'pricePerGallon');
    put('totalAmount', f.fuelTotal ?? f.amount, f.fuelTotal !== undefined ? 'fuelTotal' : 'amount');
    put('jurisdiction', f.state, 'state');
    put('date', f.date, 'date');
    put('time', f.time, 'time');
    put('seller', f.vendor, 'vendor');
    if (f.defGallons) { out.defGallons = f.defGallons; out.defAmount = f.defAmount; }
  }
  return { fields: out, filled, lowConfidence: lowOut };
}

/** Phone OCR left a fuel receipt short of what the driver confirms. */
export const fuelMissing = (f: { gallons?: number; jurisdiction?: string; totalAmount?: number }) => f.gallons === undefined || !f.jurisdiction || f.totalAmount === undefined;

/** Reading as shown to the office, with the driver's amount compared. A difference of $1 or more is a mismatch. */
export function readingOut(v: unknown, amountPaid?: unknown) {
  const r = parse(v);
  if (!r) return undefined;
  const read = r.status === 'read' ? r.fields.amount : undefined;
  const paid = amountPaid === undefined || amountPaid === null ? undefined : Number(amountPaid);
  const mismatch = read !== undefined && paid !== undefined && Math.abs(read - paid) >= 1;
  return { ...r, ...(paid !== undefined ? { mismatch } : {}) };
}
