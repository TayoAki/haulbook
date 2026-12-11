import { rows, sql } from './db';

/**
 * Works with the text the phone read from a scan (Apple Vision on iOS, ML Kit on Android).
 * Pulls out reference numbers and matches the scan to a load, so a driver can scan any paper
 * and it lands on the right load in the office inbox.
 */
export interface OcrFields {
  textChars: number;
  bol?: string;
  pro?: string;
  po?: string;
  pickup?: string;
  load?: string;
  dates: string[];
  hasSignatureLine: boolean;
  mentionsLoad?: boolean; // the text contains this load's number or pickup number
}

const ref = (label: string, min = 4) =>
  new RegExp(`\\b(?:${label})\\s*(?:NO\\.?|NUMBER|NUM|#)?\\s*[:#.]?\\s*([A-Z0-9][A-Z0-9-]{${min - 1},})`, 'i');

const PATTERNS = {
  bol: ref('B\\/?L|BOL|BILL OF LADING'),
  pro: ref('PRO'),
  po: ref('P\\.?\\s?O\\.?|PURCHASE ORDER', 3),
  pickup: ref('PU|PICK\\s?UP', 3),
  load: ref('LOAD|ORDER|SHIPMENT|REF(?:ERENCE)?', 3),
};

export function extractFields(text: string): OcrFields {
  const t = text ?? '';
  const out: OcrFields = {
    textChars: t.replace(/\s/g, '').length,
    dates: [...t.matchAll(/\b(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4})\b/g)].slice(0, 3).map((m) => m[1]),
    hasSignatureLine: /RECEIVED BY|RECEIVER|CONSIGNEE SIGNATURE|SIGNATURE|SIGNED BY/i.test(t),
  };
  for (const [k, re] of Object.entries(PATTERNS)) {
    const m = t.match(re);
    // Skip label words caught as values (e.g. "PO BOX").
    if (m && !/^(BOX|NUMBER|DATE)$/i.test(m[1])) (out as any)[k] = m[1].toUpperCase();
  }
  return out;
}

const norm = (s: string) => (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const digits = (s: string) => (s ?? '').replace(/\D/g, '');

export function mentionsLoad(text: string, load: { loadNumber: string; pickupNumber?: string }) {
  const t = norm(text);
  const ln = norm(load.loadNumber);
  const pu = digits(load.pickupNumber ?? '');
  return (ln.length >= 4 && t.includes(ln)) || (pu.length >= 4 && t.includes(pu));
}

/** Best open load for an unattached scan. The driver's own loads win ties. */
export async function matchLoad(companyId: string, text: string, driverId?: string) {
  if (!text || text.length < 8) return null;
  const candidates = rows<any>(await sql`
    select id, "loadNumber", "pickupNumber", "driverId", status from loads
    where "companyId" = ${companyId} and status <> 'paid'
      and "pickupAt" > now() - interval '45 days' and "pickupAt" < now() + interval '10 days'`);
  const t = norm(text);
  let best: { id: string; score: number } | null = null;
  for (const l of candidates) {
    let score = 0;
    const ln = norm(l.loadNumber);
    const pu = digits(l.pickupNumber);
    if (ln.length >= 4 && t.includes(ln)) score += 3;
    if (pu.length >= 4 && t.includes(pu)) score += 3;
    if (!score) continue;
    if (driverId && l.driverId === driverId) score += 1;
    if (l.status === 'delivered' || l.status === 'in_transit') score += 1;
    if (!best || score > best.score) best = { id: l.id, score };
  }
  return best;
}

// ---------------------------------------------------------------- fuel receipts (plan 12)

export interface FuelFields {
  gallons?: number;
  pricePerGallon?: number;
  totalAmount?: number;
  /** YYYY-MM-DD as printed (no time zone). */
  date?: string;
  time?: string;
  jurisdiction?: string;
  fuelType?: 'diesel' | 'gasoline' | 'reefer' | 'def' | 'propane';
  seller?: string;
  sellerAddress?: string;
  unit?: string;
}

const STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY AB BC MB NB NL NS ON PE QC SK YT NT NU'.split(' '));
const money = (s: string) => Number(s.replace(/[$,\s]/g, ''));

/**
 * Read gallons, price, total, date, state and fuel type from the text the phone read off a fuel receipt
 * (Pilot/Flying J, Love's, TA/Petro and independents print these in different orders). Everything is a guess
 * for the driver to confirm: nothing is saved as confirmed from OCR alone.
 */
export function extractFuel(text: string): FuelFields {
  const t = (text ?? '').toUpperCase().replace(/[ \t]+/g, ' ');
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out: FuelFields = {};
  const num = '(\\d{1,4}(?:[.,]\\d{1,3})?)';

  // Gallons: "GALLONS 120.456", "QTY 98.200 GAL", "110.000 G", "VOLUME: 85.3"
  const gal = t.match(new RegExp(`(?:GALLONS|GALS?|VOLUME|QTY|QUANTITY)\\s*[:=]?\\s*${num}(?!\\s*\\/)`)) ?? t.match(new RegExp(`${num}\\s*(?:GALLONS|GALS?|G)\\b(?!\\s*\\/)`));
  if (gal) out.gallons = Number(gal[1].replace(',', '.'));
  // Price per gallon: "PRICE/GAL $3.899", "@ 3.799", "3.759/G", "PPG 3.85"
  const ppg = t.match(/(?:PRICE\s*\/\s*GAL(?:LON)?|PRICE PER GAL(?:LON)?|PPG|UNIT PRICE)\s*[:=]?\s*\$?\s*(\d{1,2}\.\d{2,4})/) ?? t.match(/@\s*\$?\s*(\d{1,2}\.\d{2,4})/) ?? t.match(/\$?(\d{1,2}\.\d{2,4})\s*\/\s*G(?:AL)?\b/);
  if (ppg) out.pricePerGallon = Number(ppg[1]);
  // Total: the last "TOTAL" amount that isn't a subtotal or a total of gallons.
  const totals = [...t.matchAll(/(?<!SUB)(?:FUEL TOTAL|TOTAL SALE|TOTAL|AMOUNT|SALE)\s*(?:DUE|USD)?\s*[:=]?\s*\$?\s*(\d{1,5}(?:,\d{3})*\.\d{2})\b/g)];
  if (totals.length) out.totalAmount = money(totals[totals.length - 1][1]);
  if (out.gallons === undefined && out.totalAmount && out.pricePerGallon) out.gallons = Math.round((out.totalAmount / out.pricePerGallon) * 1000) / 1000;
  if (out.pricePerGallon === undefined && out.totalAmount && out.gallons) out.pricePerGallon = Math.round((out.totalAmount / out.gallons) * 10000) / 10000;

  // Date: 09/14/2026, 09/14/26, 2026-09-14
  const d = t.match(/\b(\d{4})-(\d{2})-(\d{2})\b/) ?? null;
  const us = d ? null : t.match(/\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})\b/);
  if (d) out.date = `${d[1]}-${d[2]}-${d[3]}`;
  else if (us) {
    const y = us[3].length === 2 ? `20${us[3]}` : us[3];
    const mm = us[1].padStart(2, '0'), dd = us[2].padStart(2, '0');
    if (Number(mm) <= 12 && Number(dd) <= 31) out.date = `${y}-${mm}-${dd}`;
  }
  const tm = t.match(/\b([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\s*(AM|PM)?\b/);
  if (tm) {
    let h = Number(tm[1]);
    if (tm[3] === 'PM' && h < 12) h += 12;
    if (tm[3] === 'AM' && h === 12) h = 0;
    out.time = `${String(h).padStart(2, '0')}:${tm[2]}`;
  }

  // State: "CITY, ST 12345", "CITY ST 12345", "CITY, ST" or a line "CITY ST" near the top.
  for (const [i, l] of lines.entries()) {
    const m = l.match(/^(.*?[A-Z])[ ,]+([A-Z]{2})\s+(\d{5}(?:-\d{4})?|[A-Z]\d[A-Z] ?\d[A-Z]\d)\b/) ?? (i < 6 ? l.match(/^([A-Z .'-]*[A-Z]),? ([A-Z]{2})$/) : null);
    if (m && STATES.has(m[2])) {
      out.jurisdiction = m[2];
      out.sellerAddress = [i > 0 && /\d/.test(lines[i - 1]) ? lines[i - 1] : '', l].filter(Boolean).join(', ');
      break;
    }
  }
  // Fuel type: reefer and DEF first (they can also say "diesel").
  if (/REEFER|RFR\b/.test(t)) out.fuelType = 'reefer';
  else if (/\bDEF\b|DIESEL EXHAUST/.test(t) && !/\b(ULSD|DSL|DIESEL #?2|#2 DIESEL)\b/.test(t)) out.fuelType = 'def';
  else if (/DIESEL|\bDSL|\bULSD|#2\b|\bD2\b/.test(t)) out.fuelType = 'diesel';
  else if (/UNLEADED|\bUNL\b|GASOLINE|\bREG(ULAR)?\b|\bSUPER\b|\bPREMIUM\b/.test(t)) out.fuelType = 'gasoline';
  else if (/PROPANE|\bLPG\b/.test(t)) out.fuelType = 'propane';
  const unit = t.match(/\b(?:TRUCK|UNIT|TRACTOR|VEH(?:ICLE)?)\s*(?:NO\.?|NUMBER|#)?\s*[:#]?\s*([A-Z0-9-]{1,10})\b/);
  if (unit && !/^(STOP|CENTER|PLAZA|WASH)$/.test(unit[1])) out.unit = unit[1];
  if (lines[0] && !/\d{2}[\/-]\d{2}/.test(lines[0])) out.seller = lines[0].slice(0, 80);
  return out;
}
