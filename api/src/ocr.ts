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
