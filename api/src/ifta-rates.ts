// IFTA tax rates per quarter (plan 12). Two places, the company's upload first:
//   1. an office upload of the quarter's matrix (CSV), stored per company in ifta_rates
//   2. the rate files shipped with HaulBook in api/ifta-rates/<YEAR>Q<N>.csv (source and quarter in each file's header)
// Never typed by hand. To add a quarter's file: drop it in api/ifta-rates/ and add one line to BUNDLED below.
import q2026q3 from '../ifta-rates/2026Q3.csv' with { type: 'text' };
import { id, sql } from './db';
import { IFTA_FUELS, isMember, parseQuarter, type WsRate } from './ifta-worksheet';
import { parseCsv } from './csv';

const BUNDLED: Record<string, string> = {
  '2026Q3': q2026q3,
};

export interface RateTable { quarter: string; source: 'upload' | 'bundled' | 'none'; note: string; rates: WsRate[]; uploadedAt?: string }

/** Header comments (# ...) of a rate file: where the rates came from. */
const headerOf = (text: string) => text.split(/\r?\n/).filter((l) => l.startsWith('#')).map((l) => l.replace(/^#\s?/, '')).join('\n');

const FUEL_ALIASES: Record<string, string> = { d: 'diesel', 'special diesel': 'diesel', 'diesel': 'diesel', g: 'gasoline', gas: 'gasoline', gasoline: 'gasoline', 'motor fuel gasoline': 'gasoline', p: 'propane', lpg: 'propane', propane: 'propane', c: 'cng', cng: 'cng', 'natural gas': 'cng', l: 'lng', lng: 'lng', e: 'ethanol', ethanol: 'ethanol', m: 'methanol', methanol: 'methanol', e85: 'e85', m85: 'm85', a55: 'a55', j: 'biodiesel', biodiesel: 'biodiesel' };
const fuelOf = (h: string) => FUEL_ALIASES[h.trim().toLowerCase()] ?? ((IFTA_FUELS as readonly string[]).includes(h.trim().toLowerCase()) ? h.trim().toLowerCase() : null);

/**
 * Parse a rate matrix CSV. Two layouts:
 *   wide: jurisdiction[,kind][,quarter], then one column per fuel type (diesel, gasoline, ...)
 *   long: jurisdiction, fuel type, rate[, surcharge or kind][, quarter]
 * A jurisdiction written "KY*" or "KY surcharge", or kind "surcharge", is a surcharge line.
 * Returns the rates and plain problems (unknown jurisdiction, bad number, rows for another quarter).
 */
export function parseRates(text: string, quarter?: string) {
  const all = parseCsv(text.split(/\r?\n/).filter((l) => !l.startsWith('#')).join('\n')).filter((r) => r.some((c) => c.trim()));
  const problems: string[] = [];
  if (!all.length) return { rates: [] as WsRate[], problems: ['The file is empty.'] };
  const head = all[0].map((h) => h.trim().toLowerCase().replace(/[^a-z0-9 ]/g, '').trim());
  const col = (...names: string[]) => head.findIndex((h) => names.includes(h));
  const jCol = col('jurisdiction', 'juris', 'state', 'province', 'code', 'jurisdiction code');
  if (jCol < 0) return { rates: [], problems: ['No jurisdiction column. The first row must name the columns (jurisdiction, diesel, gasoline… or jurisdiction, fuel type, rate).'] };
  const kCol = col('kind', 'type', 'line');
  const qCol = col('quarter');
  const ftCol = col('fuel type', 'fueltype', 'fuel');
  const rCol = col('rate', 'rate per gallon', 'ratepergallon', 'us rate', 'usd per gallon');
  const sCol = col('surcharge');
  const fuelCols = head.map((h, i) => ({ i, fuel: i === jCol || i === kCol || i === qCol ? null : fuelOf(h) })).filter((x) => x.fuel) as { i: number; fuel: string }[];
  const long = ftCol >= 0 && rCol >= 0;
  if (!long && !fuelCols.length) return { rates: [], problems: ['No rate columns. Name them by fuel type (diesel, gasoline…) or use fuel type and rate columns.'] };
  const rates: WsRate[] = [];
  const num = (v: string, where: string) => {
    const s = (v ?? '').trim().replace(/^\$/, '');
    if (!s || /^n\/?a$/i.test(s) || s === '-') return null;
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0 || n > 5) { problems.push(`${where}: "${v}" is not a rate per gallon.`); return null; }
    return n;
  };
  for (const [n, r] of all.slice(1).entries()) {
    const line = n + 2;
    if (qCol >= 0 && quarter && r[qCol]?.trim() && parseQuarter(r[qCol])?.key !== quarter) { problems.push(`Row ${line}: for ${r[qCol].trim()}, not ${quarter}.`); continue; }
    let j = (r[jCol] ?? '').trim().toUpperCase();
    let kind: 'base' | 'surcharge' = 'base';
    if (/\*$|SURCHARGE/.test(j)) { kind = 'surcharge'; j = j.replace(/\*+$/, '').replace(/\s*SURCHARGE\s*/, '').trim(); }
    if (kCol >= 0 && /surcharge/i.test(r[kCol] ?? '')) kind = 'surcharge';
    if (!isMember(j)) { problems.push(`Row ${line}: "${r[jCol]}" is not an IFTA jurisdiction code.`); continue; }
    if (long) {
      const fuel = fuelOf(r[ftCol] ?? '');
      if (!fuel) { problems.push(`Row ${line}: unknown fuel type "${r[ftCol]}".`); continue; }
      const rate = num(r[rCol], `Row ${line}`);
      if (rate !== null) rates.push({ jurisdiction: j, fuelType: fuel, rate, kind });
      const s = sCol >= 0 ? num(r[sCol], `Row ${line} surcharge`) : null;
      if (s) rates.push({ jurisdiction: j, fuelType: fuel, rate: s, kind: 'surcharge' });
    } else {
      for (const fc of fuelCols) {
        const rate = num(r[fc.i], `Row ${line} ${fc.fuel}`);
        if (rate !== null) rates.push({ jurisdiction: j, fuelType: fc.fuel, rate, kind });
      }
    }
  }
  // One rate per jurisdiction, fuel and kind.
  const seen = new Set<string>();
  for (const r of rates) {
    const k = `${r.jurisdiction}|${r.fuelType}|${r.kind}`;
    if (seen.has(k)) problems.push(`${r.jurisdiction} ${r.fuelType}${r.kind === 'surcharge' ? ' surcharge' : ''} is listed twice.`);
    seen.add(k);
  }
  return { rates, problems };
}

export const bundledQuarters = () => Object.keys(BUNDLED).sort();

function bundled(quarter: string): RateTable | null {
  const text = BUNDLED[quarter];
  if (!text) return null;
  return { quarter, source: 'bundled', note: headerOf(text), rates: parseRates(text, quarter).rates };
}

export async function ratesFor(companyId: string, quarter: string): Promise<RateTable> {
  const rs = await sql`select jurisdiction, "fuelType", rate, kind, note, "uploadedAt" from ifta_rates where "companyId" = ${companyId} and quarter = ${quarter}`;
  if (rs.length)
    return {
      quarter, source: 'upload', note: rs[0].note ?? '', uploadedAt: new Date(rs[0].uploadedAt).toISOString(),
      rates: rs.map((r: any) => ({ jurisdiction: r.jurisdiction, fuelType: r.fuelType, rate: Number(r.rate), kind: r.kind })),
    };
  return bundled(quarter) ?? { quarter, source: 'none', note: '', rates: [] };
}

/** Office upload: preview (no save) or save. Replaces any earlier upload for the quarter. */
export async function uploadRates(companyId: string, quarter: string, text: string, opts: { save: boolean; note?: string }) {
  const { rates, problems } = parseRates(text, quarter);
  const fuels = [...new Set(rates.map((r) => r.fuelType))];
  const preview = {
    quarter, rates, problems,
    jurisdictions: new Set(rates.map((r) => r.jurisdiction)).size,
    fuels,
    surcharges: rates.filter((r) => r.kind === 'surcharge').map((r) => `${r.jurisdiction} ${r.fuelType}`),
    saved: false,
  };
  if (!opts.save) return preview;
  if (!rates.length) return preview;
  const note = (opts.note ?? '').slice(0, 500) || `Uploaded matrix for ${quarter}`;
  await sql.begin(async (tx) => {
    await tx`delete from ifta_rates where "companyId" = ${companyId} and quarter = ${quarter}`;
    for (const r of rates)
      await tx`insert into ifta_rates (id, "companyId", quarter, jurisdiction, "fuelType", rate, kind, note) values (${id('ir')}, ${companyId}, ${quarter}, ${r.jurisdiction}, ${r.fuelType}, ${r.rate}, ${r.kind}, ${note})`;
  });
  return { ...preview, saved: true };
}

/** Go back to HaulBook's file for the quarter (if there is one). */
export async function clearRates(companyId: string, quarter: string) {
  await sql`delete from ifta_rates where "companyId" = ${companyId} and quarter = ${quarter}`;
}
