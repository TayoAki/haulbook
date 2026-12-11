// IFTA worksheet (plan 12): pure functions only, no database. Quarters, jurisdictions and the tax arithmetic.
//   parseQuarter('2026Q3')           dates, label and due date of a quarter
//   worksheet({ miles, fuel, rates }) per fuel type: fleet MPG, then per jurisdiction taxable gallons,
//                                     tax-paid gallons, net gallons, rate and tax or credit, with surcharge lines
// HaulBook prepares the worksheet; the carrier files with their base jurisdiction. Nothing here files anything.

/** IFTA member jurisdictions: the 48 contiguous US states (not DC) and the 10 Canadian provinces. */
export const IFTA_MEMBERS: Record<string, string> = {
  AL: 'Alabama', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida',
  GA: 'Georgia', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine',
  MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska',
  NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota',
  OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota',
  TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick', NL: 'Newfoundland and Labrador', NS: 'Nova Scotia',
  ON: 'Ontario', PE: 'Prince Edward Island', QC: 'Quebec', SK: 'Saskatchewan',
};
/** Places a truck can drive that are not IFTA members: miles count in total distance, never in taxable distance. */
export const NON_MEMBERS: Record<string, string> = {
  AK: 'Alaska', HI: 'Hawaii', DC: 'District of Columbia', YT: 'Yukon', NT: 'Northwest Territories', NU: 'Nunavut', MX: 'Mexico',
};
export const isMember = (j: string) => j in IFTA_MEMBERS;
export const isJurisdiction = (j: string) => j in IFTA_MEMBERS || j in NON_MEMBERS;
export const jurisdictionName = (j: string) => IFTA_MEMBERS[j] ?? NON_MEMBERS[j] ?? j;

/** Fuel types on the IFTA return (codes as on the IFTA-105: D diesel, G gasoline, P propane, C CNG...). */
export const IFTA_FUELS = ['diesel', 'gasoline', 'propane', 'lng', 'cng', 'ethanol', 'methanol', 'e85', 'm85', 'a55', 'biodiesel'] as const;
export const isIftaFuel = (f: string) => (IFTA_FUELS as readonly string[]).includes(f);

// ---------------------------------------------------------------- quarters

export interface Quarter {
  key: string; // 2026Q3
  year: number;
  q: 1 | 2 | 3 | 4;
  from: string; // first day, YYYY-MM-DD
  to: string; // first day of the next quarter (exclusive)
  label: string; // Q3 2026
  /** Last day of the month after the quarter (IFTA R960.100). */
  due: string;
  /** Reminders start on the 1st of the month after the quarter. */
  remindFrom: string;
}

const ymd = (y: number, m0: number, d: number) => new Date(Date.UTC(y, m0, d)).toISOString().slice(0, 10);

export function parseQuarter(key: string): Quarter | null {
  const m = /^(\d{4})-?Q([1-4])$/i.exec(String(key ?? '').trim());
  if (!m) return null;
  const year = Number(m[1]), q = Number(m[2]) as Quarter['q'];
  if (year < 2000 || year > 2100) return null;
  const m0 = (q - 1) * 3;
  return {
    key: `${year}Q${q}`, year, q,
    from: ymd(year, m0, 1), to: ymd(year, m0 + 3, 1),
    label: `Q${q} ${year}`,
    due: ymd(year, m0 + 4, 0),
    remindFrom: ymd(year, m0 + 3, 1),
  };
}

export const quarterOf = (day: string | Date) => {
  const d = typeof day === 'string' ? new Date(`${day.slice(0, 10)}T12:00:00Z`) : day;
  return parseQuarter(`${d.getUTCFullYear()}Q${Math.floor(d.getUTCMonth() / 3) + 1}`)!;
};
export const previousQuarter = (q: Quarter) => (q.q === 1 ? parseQuarter(`${q.year - 1}Q4`)! : parseQuarter(`${q.year}Q${q.q - 1}`)!);

/**
 * The reminder for a day: the last quarter is due from the 1st of the month after it ends until it's filed.
 * Returns null when nothing is due.
 */
export function reminderFor(today: string, filed: (key: string) => boolean) {
  const prev = previousQuarter(quarterOf(today));
  if (today < prev.remindFrom || filed(prev.key)) return null;
  const late = today > prev.due;
  return {
    quarter: prev.key, label: prev.label, due: prev.due, late,
    text: late
      ? `${prev.label} IFTA was due ${fmtDue(prev.due)}. File now: the penalty is $50 or 10% of the tax, whichever is more, plus interest.`
      : `${prev.label} IFTA is due ${fmtDue(prev.due)}. Late returns cost $50 or 10% of the tax, whichever is more, plus interest.`,
  };
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const fmtDue = (d: string) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`;

// ---------------------------------------------------------------- the worksheet

/**
 * Rounding, kept in one place. NOT CONFIRMED: base jurisdictions publish their own instructions (see plan 12,
 * human step 2). Today: fleet MPG to 2 decimals (and the rounded MPG is used), gallons to whole gallons,
 * money to the cent, halves away from zero. Surcharge is worked on taxable gallons, with no credit for fuel bought.
 */
export const ROUNDING = { mpgDecimals: 2, gallonsDecimals: 0, surchargeBase: 'taxableGallons' as const, confirmed: false };

const roundTo = (x: number, dp: number) => {
  const f = 10 ** dp;
  return (Math.sign(x) * Math.round(Math.abs(x) * f + 1e-9)) / f;
};
/** gallons × rate in cents, with integer arithmetic (rates have up to 4 decimals). */
const taxCents = (gallons: number, rate: number) => {
  const g = Math.round(gallons * 10 ** ROUNDING.gallonsDecimals);
  const t = g * Math.round(rate * 10000); // in 1/10000 dollars × 10^gallonsDecimals
  const div = 100 * 10 ** ROUNDING.gallonsDecimals;
  return Math.sign(t) * Math.round(Math.abs(t) / div);
};

export interface WsMiles { fuelType: string; jurisdiction: string; totalMiles: number; taxableMiles?: number | null }
export interface WsFuel { fuelType: string; jurisdiction: string; gallons: number; taxPaid: boolean }
export interface WsRate { jurisdiction: string; fuelType: string; rate: number; kind: 'base' | 'surcharge' }

export interface WsLine {
  jurisdiction: string;
  name: string;
  kind: 'base' | 'surcharge' | 'non_ifta';
  totalMiles: number;
  taxableMiles: number;
  taxableGallons: number;
  taxPaidGallons: number;
  netTaxableGallons: number;
  rate: number | null;
  /** Positive = tax due, negative = credit. Cents as dollars (2 dp). */
  tax: number;
  note?: string;
}
export interface WsFuelType {
  fuelType: string;
  totalMiles: number;
  taxableMiles: number;
  totalGallons: number;
  taxPaidGallons: number;
  mpg: number | null;
  lines: WsLine[];
  tax: number;
}
export interface Worksheet { fuelTypes: WsFuelType[]; totalMiles: number; totalGallons: number; tax: number; due: number; credit: number; problems: string[] }

/**
 * The worksheet from miles, fuel and rates. Miles and fuel must already be for qualified trucks only.
 * problems: reasons the numbers can't be worked (e.g. miles but no fuel, so no MPG).
 */
export function worksheet(input: { miles: WsMiles[]; fuel: WsFuel[]; rates: WsRate[] }): Worksheet {
  const types = [...new Set([...input.miles.map((m) => m.fuelType), ...input.fuel.map((f) => f.fuelType)])].sort();
  const problems: string[] = [];
  const out: WsFuelType[] = [];
  for (const ft of types) {
    const miles = input.miles.filter((m) => m.fuelType === ft);
    const fuel = input.fuel.filter((f) => f.fuelType === ft);
    const js = [...new Set([...miles.map((m) => m.jurisdiction), ...fuel.map((f) => f.jurisdiction)])].sort();
    const totalMiles = roundTo(miles.reduce((t, m) => t + m.totalMiles, 0), 0);
    const totalGallons = roundTo(fuel.reduce((t, f) => t + f.gallons, 0), 3);
    const mpg = totalGallons > 0 && totalMiles > 0 ? roundTo(totalMiles / totalGallons, ROUNDING.mpgDecimals) : null;
    if (totalMiles > 0 && !(totalGallons > 0)) problems.push(`${ft}: ${totalMiles.toLocaleString('en-US')} miles but no fuel, so fleet MPG can't be worked out.`);
    if (totalGallons > 0 && !(totalMiles > 0)) problems.push(`${ft}: ${totalGallons.toLocaleString('en-US')} gallons but no miles.`);
    const lines: WsLine[] = [];
    let taxableAll = 0, paidAll = 0;
    for (const j of js) {
      const jm = miles.filter((m) => m.jurisdiction === j);
      const total = roundTo(jm.reduce((t, m) => t + m.totalMiles, 0), 0);
      const member = isMember(j);
      const taxable = member ? roundTo(jm.reduce((t, m) => t + (m.taxableMiles ?? m.totalMiles), 0), 0) : 0;
      const paid = roundTo(fuel.filter((f) => f.jurisdiction === j && f.taxPaid).reduce((t, f) => t + f.gallons, 0), ROUNDING.gallonsDecimals);
      taxableAll += taxable;
      if (!member) {
        lines.push({ jurisdiction: j, name: jurisdictionName(j), kind: 'non_ifta', totalMiles: total, taxableMiles: 0, taxableGallons: 0, taxPaidGallons: 0, netTaxableGallons: 0, rate: null, tax: 0, note: 'Not an IFTA jurisdiction: counts in total miles only.' });
        continue;
      }
      paidAll += paid;
      const taxableGallons = mpg ? roundTo(taxable / mpg, ROUNDING.gallonsDecimals) : 0;
      const net = roundTo(taxableGallons - paid, ROUNDING.gallonsDecimals);
      const base = input.rates.find((r) => r.jurisdiction === j && r.fuelType === ft && r.kind === 'base');
      const rate = base ? base.rate : null;
      lines.push({
        jurisdiction: j, name: jurisdictionName(j), kind: 'base', totalMiles: total, taxableMiles: taxable, taxableGallons, taxPaidGallons: paid,
        netTaxableGallons: net, rate, tax: rate === null ? 0 : taxCents(net, rate) / 100,
        note: rate === null ? `No ${ft} rate for ${j} this quarter (for example Oregon diesel, taxed by weight-mile): worked at 0.` : undefined,
      });
      const sur = input.rates.find((r) => r.jurisdiction === j && r.fuelType === ft && r.kind === 'surcharge');
      if (sur && sur.rate > 0)
        lines.push({
          jurisdiction: j, name: `${jurisdictionName(j)} surcharge`, kind: 'surcharge', totalMiles: total, taxableMiles: taxable, taxableGallons, taxPaidGallons: 0,
          netTaxableGallons: taxableGallons, rate: sur.rate, tax: taxCents(taxableGallons, sur.rate) / 100,
          note: 'Surcharge on taxable gallons; fuel bought there earns no surcharge credit.',
        });
    }
    out.push({ fuelType: ft, totalMiles, taxableMiles: taxableAll, totalGallons, taxPaidGallons: paidAll, mpg, lines, tax: roundTo(lines.reduce((t, l) => t + l.tax, 0), 2) });
  }
  const all = out.flatMap((f) => f.lines);
  return {
    fuelTypes: out,
    totalMiles: out.reduce((t, f) => t + f.totalMiles, 0),
    totalGallons: roundTo(out.reduce((t, f) => t + f.totalGallons, 0), 3),
    tax: roundTo(all.reduce((t, l) => t + l.tax, 0), 2),
    due: roundTo(all.filter((l) => l.tax > 0).reduce((t, l) => t + l.tax, 0), 2),
    credit: roundTo(-all.filter((l) => l.tax < 0).reduce((t, l) => t + l.tax, 0), 2),
    problems,
  };
}

/** Trip sheet: start odometer, the odometer at each state line, end odometer -> miles per jurisdiction. */
export function tripSheetLegs(t: { startOdometer: number; startJurisdiction: string; crossings: { odometer: number; into: string }[]; endOdometer: number }) {
  const pts = [{ odometer: t.startOdometer, into: t.startJurisdiction }, ...t.crossings];
  const legs: { jurisdiction: string; miles: number }[] = [];
  for (let i = 0; i < pts.length; i++) {
    const end = i + 1 < pts.length ? pts[i + 1].odometer : t.endOdometer;
    legs.push({ jurisdiction: pts[i].into, miles: roundTo(end - pts[i].odometer, 1) });
  }
  return legs;
}
