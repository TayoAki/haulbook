// IFTA (plan 12), seams 2 and 3: the worksheet as a pure function, worked by hand, and the fuel receipt parser.
// No server needed.
import { describe, expect, test } from 'bun:test';
import { parseQuarter, reminderFor, tripSheetLegs, worksheet, type WsRate } from '../src/ifta-worksheet';
import { parseRates } from '../src/ifta-rates';
import { extractFuel } from '../src/ocr';
import q3 from '../ifta-rates/2026Q3.csv' with { type: 'text' };

const RATES: WsRate[] = [
  { jurisdiction: 'TX', fuelType: 'diesel', rate: 0.2, kind: 'base' },
  { jurisdiction: 'OK', fuelType: 'diesel', rate: 0.19, kind: 'base' },
  { jurisdiction: 'KY', fuelType: 'diesel', rate: 0.22, kind: 'base' },
  { jurisdiction: 'KY', fuelType: 'diesel', rate: 0.105, kind: 'surcharge' },
  { jurisdiction: 'TX', fuelType: 'gasoline', rate: 0.2, kind: 'base' },
];

describe('IFTA worksheet (worked by hand)', () => {
  // Diesel: 5,200 miles (200 in Mexico), 800 gallons -> 6.50 MPG.
  //   TX 3000 mi -> 461.54 -> 462 gal, bought 600 tax-paid -> net -138 x 0.20 = -27.60 (credit)
  //   OK 1200 mi -> 184.62 -> 185 gal, bought 200 -> net -15 x 0.19 = -2.85 (credit)
  //   KY  800 mi -> 123.08 -> 123 gal, bought 0 -> 123 x 0.22 = 27.06; surcharge 123 x 0.105 = 12.915 -> 12.92
  //   MX  200 mi: total miles only.
  // Gasoline pickup: TX 300 mi, 30 gal -> 10.00 MPG -> 30 taxable, 30 paid, 0 due.
  // Net: -27.60 - 2.85 + 27.06 + 12.92 = 9.53
  const ws = worksheet({
    miles: [
      { fuelType: 'diesel', jurisdiction: 'TX', totalMiles: 1800 },
      { fuelType: 'diesel', jurisdiction: 'TX', totalMiles: 1200 },
      { fuelType: 'diesel', jurisdiction: 'OK', totalMiles: 1200 },
      { fuelType: 'diesel', jurisdiction: 'KY', totalMiles: 800 },
      { fuelType: 'diesel', jurisdiction: 'MX', totalMiles: 200 },
      { fuelType: 'gasoline', jurisdiction: 'TX', totalMiles: 300 },
    ],
    fuel: [
      { fuelType: 'diesel', jurisdiction: 'TX', gallons: 350, taxPaid: true },
      { fuelType: 'diesel', jurisdiction: 'TX', gallons: 250, taxPaid: true },
      { fuelType: 'diesel', jurisdiction: 'OK', gallons: 200, taxPaid: true },
      { fuelType: 'gasoline', jurisdiction: 'TX', gallons: 30, taxPaid: true },
    ],
    rates: RATES,
  });

  test('fleet MPG per fuel type, and non-IFTA miles in total but not taxable', () => {
    const d = ws.fuelTypes.find((f) => f.fuelType === 'diesel')!;
    expect(d).toMatchObject({ totalMiles: 5200, taxableMiles: 5000, totalGallons: 800, mpg: 6.5 });
    expect(d.lines.find((l) => l.jurisdiction === 'MX')).toMatchObject({ kind: 'non_ifta', totalMiles: 200, taxableMiles: 0, tax: 0 });
    expect(ws.fuelTypes.find((f) => f.fuelType === 'gasoline')).toMatchObject({ mpg: 10, tax: 0 });
  });

  test('tax and credits per jurisdiction, to the cent, with the surcharge on its own line', () => {
    const d = ws.fuelTypes.find((f) => f.fuelType === 'diesel')!;
    const line = (j: string, kind = 'base') => d.lines.find((l) => l.jurisdiction === j && l.kind === kind)!;
    expect(line('TX')).toMatchObject({ taxableGallons: 462, taxPaidGallons: 600, netTaxableGallons: -138, rate: 0.2, tax: -27.6 });
    expect(line('OK')).toMatchObject({ taxableGallons: 185, taxPaidGallons: 200, netTaxableGallons: -15, tax: -2.85 });
    expect(line('KY')).toMatchObject({ taxableGallons: 123, netTaxableGallons: 123, tax: 27.06 });
    expect(line('KY', 'surcharge')).toMatchObject({ taxableGallons: 123, rate: 0.105, tax: 12.92 });
    expect(ws.tax).toBe(9.53);
    expect(ws.due).toBe(39.98);
    expect(ws.credit).toBe(30.45);
  });

  test('fuel without tax-paid evidence earns no credit', () => {
    const w = worksheet({ miles: [{ fuelType: 'diesel', jurisdiction: 'TX', totalMiles: 650 }], fuel: [{ fuelType: 'diesel', jurisdiction: 'TX', gallons: 100, taxPaid: false }], rates: RATES });
    expect(w.fuelTypes[0].lines[0]).toMatchObject({ taxableGallons: 100, taxPaidGallons: 0, tax: 20 });
  });

  test('a quarter with no driving is a zero worksheet', () => {
    expect(worksheet({ miles: [], fuel: [], rates: RATES })).toMatchObject({ fuelTypes: [], totalMiles: 0, totalGallons: 0, tax: 0, problems: [] });
  });

  test('miles with no fuel is a problem, not a divide by zero', () => {
    const w = worksheet({ miles: [{ fuelType: 'diesel', jurisdiction: 'TX', totalMiles: 500 }], fuel: [], rates: RATES });
    expect(w.problems[0]).toContain('no fuel');
    expect(w.fuelTypes[0].mpg).toBeNull();
  });
});

describe('quarters and reminders', () => {
  test('due the last day of the month after the quarter', () => {
    expect(parseQuarter('2026Q4')).toMatchObject({ from: '2026-10-01', to: '2027-01-01', due: '2027-01-31', label: 'Q4 2026' });
    expect(parseQuarter('2026Q1')!.due).toBe('2026-04-30');
    expect(parseQuarter('2026Q5')).toBeNull();
  });
  test('an unfiled quarter keeps reminding after its due date', () => {
    expect(reminderFor('2026-12-31', () => false)).toMatchObject({ quarter: '2026Q3', due: '2026-10-31', late: true });
  });
  test('reminder text, late warning, and none once filed', () => {
    const r = reminderFor('2027-01-02', () => false)!;
    expect(r).toMatchObject({ quarter: '2026Q4', due: '2027-01-31', late: false });
    expect(r.text).toContain('Q4 2026 IFTA is due 31 Jan');
    expect(reminderFor('2027-02-03', () => false)!.late).toBe(true);
    expect(reminderFor('2027-01-02', (k) => k === '2026Q4')).toBeNull();
  });
});

describe('trip sheets', () => {
  test('state-line odometers split the miles', () => {
    expect(tripSheetLegs({ startOdometer: 100000, startJurisdiction: 'TX', crossings: [{ odometer: 100310, into: 'OK' }, { odometer: 100540, into: 'MO' }], endOdometer: 100700 }))
      .toEqual([{ jurisdiction: 'TX', miles: 310 }, { jurisdiction: 'OK', miles: 230 }, { jurisdiction: 'MO', miles: 160 }]);
  });
});

describe('rate matrix files', () => {
  test('the shipped Q3 2026 file parses into every member jurisdiction, with surcharges kept apart', () => {
    const { rates, problems } = parseRates(q3, '2026Q3');
    expect(problems).toEqual([]);
    expect(new Set(rates.filter((r) => r.kind === 'base').map((r) => r.jurisdiction)).size).toBe(57); // 58 members; Oregon has no rate
    expect(rates.filter((r) => r.kind === 'surcharge').map((r) => `${r.jurisdiction} ${r.fuelType}`).sort()).toEqual(['KY diesel', 'KY gasoline', 'VA diesel', 'VA gasoline']);
    expect(rates.find((r) => r.jurisdiction === 'TX' && r.fuelType === 'diesel')!.rate).toBe(0.2);
  });
  test('a long-layout upload with a surcharge column and a bad row', () => {
    const { rates, problems } = parseRates('Jurisdiction,Fuel Type,Rate,Surcharge\nIN,D,0.63,0.00\nVA,Diesel,0.336,0.143\nZZ,D,0.1,\nTX,D,abc,\n');
    expect(rates).toEqual([
      { jurisdiction: 'IN', fuelType: 'diesel', rate: 0.63, kind: 'base' },
      { jurisdiction: 'VA', fuelType: 'diesel', rate: 0.336, kind: 'base' },
      { jurisdiction: 'VA', fuelType: 'diesel', rate: 0.143, kind: 'surcharge' },
    ]);
    expect(problems.join(' ')).toContain('"ZZ" is not an IFTA jurisdiction');
    expect(problems.join(' ')).toContain('"abc" is not a rate');
  });
});

// Receipt layouts typed to look like the big chains' receipts (no customer data). Real photos are a human step.
describe('fuel receipt parser', () => {
  test('Pilot / Flying J style', () => {
    const f = extractFuel(`PILOT TRAVEL CENTER #123\n1200 N MAIN ST\nOKLAHOMA CITY, OK 73102\nDATE: 09/14/2026 TIME: 14:32\nPUMP 07\nDIESEL #2\nGALLONS 120.456\nPRICE/GAL $3.899\nFUEL TOTAL $469.66\nTRUCK # 12`);
    expect(f).toMatchObject({ gallons: 120.456, pricePerGallon: 3.899, totalAmount: 469.66, date: '2026-09-14', time: '14:32', jurisdiction: 'OK', fuelType: 'diesel', unit: '12', seller: 'PILOT TRAVEL CENTER #123' });
    expect(f.sellerAddress).toContain('1200 N MAIN ST');
  });
  test("Love's style: quantity @ price", () => {
    const f = extractFuel(`LOVE'S TRAVEL STOP #456\nEL RENO OK\n09/15/26 08:11 AM\nPRODUCT: ULSD\nQTY 98.200 GAL @ 3.799\nSUBTOTAL 373.06\nTOTAL 373.06\nUNIT 12`);
    expect(f).toMatchObject({ gallons: 98.2, pricePerGallon: 3.799, totalAmount: 373.06, date: '2026-09-15', jurisdiction: 'OK', fuelType: 'diesel', unit: '12' });
  });
  test('TA / Petro style: one product line', () => {
    const f = extractFuel(`TA TRAVEL CENTER\n9101 E I-40\nAMARILLO, TX 79118\n2026-09-16 19:05\nDSL1 110.000 G 3.759/G 413.49\nTOTAL $413.49`);
    expect(f).toMatchObject({ gallons: 110, pricePerGallon: 3.759, totalAmount: 413.49, date: '2026-09-16', jurisdiction: 'TX', fuelType: 'diesel' });
  });
  test('independent: no gallons printed, worked out from total and price; reefer kept apart', () => {
    const f = extractFuel(`JOE'S FUEL\nJOPLIN, MO 64801\n9/17/2026\nREEFER DIESEL\nPRICE PER GALLON 3.50\nTOTAL 70.00`);
    expect(f).toMatchObject({ gallons: 20, pricePerGallon: 3.5, totalAmount: 70, jurisdiction: 'MO', fuelType: 'reefer' });
  });
  test('nothing useful: empty fields, never a guess of 0', () => {
    expect(extractFuel('THANK YOU COME AGAIN')).toEqual({ seller: 'THANK YOU COME AGAIN' });
  });
});
