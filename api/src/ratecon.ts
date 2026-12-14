/**
 * Reading rate confirmations without AI: rules over the PDF's own text (or the text the phone read).
 * Benchmarked on 40 test rate cons in 5 broker layouts: emailed PDFs came out fully right 97.5% of the time
 * in about 7 ms. Every answer goes through validate(); anything that fails goes on to a vision model.
 */
import { extractText, getDocumentProxy } from 'unpdf';

export interface RateConFields {
  loadNumber: string;
  pickupNumber: string;
  brokerName: string;
  brokerEmail: string;
  brokerMc: string;
  pickupCity: string;
  /** Local "YYYY-MM-DDTHH:mm" */
  pickupAt: string;
  deliveryCity: string;
  deliveryAt: string;
  rate: number;
  miles: number;
  commodity: string;
  weightLbs: number;
  /** Stops between the first pickup and the final delivery. */
  stops: { city: string; type: 'pickup' | 'delivery'; address?: string; name?: string }[];
  /** Plan 07: street addresses ("4606 Commerce Dr, Nashville, TN 39256") and facility names, when the rate con has them. */
  pickupAddress?: string;
  pickupName?: string;
  deliveryAddress?: string;
  deliveryName?: string;
  /** Fuel surcharge included in rate (dollars), 0 when the rate con doesn't split it out. */
  fuelSurcharge?: number;
  /** For the driver: the consignee's delivery / appointment number, trailer type, reefer setting and special instructions. */
  deliveryNumber?: string;
  equipment?: Equipment | '';
  temperature?: string;
  instructions?: string;
}

export const EQUIPMENT_TYPES = ['van', 'reefer', 'flatbed', 'step_deck', 'tanker', 'power_only', 'other'] as const;
export type Equipment = (typeof EQUIPMENT_TYPES)[number];

/** "Reefer 53'", "53' Dry Van", "Step deck" as one of the equipment types (truck match uses the same list). */
export function equipmentFrom(text: string): Equipment | '' {
  const t = text.toLowerCase();
  if (/reefer|refrigerat|temp(?:erature)?[- ]controlled/.test(t)) return 'reefer';
  if (/step\s*-?\s*deck|drop\s*deck/.test(t)) return 'step_deck';
  if (/flat\s*-?\s*bed/.test(t)) return 'flatbed';
  if (/tanker/.test(t)) return 'tanker';
  if (/power\s*-?\s*only/.test(t)) return 'power_only';
  if (/\bvan\b|dry\s*van/.test(t)) return 'van';
  return '';
}

const STREET = /^\s*(\d{1,6}[A-Z]?\s+(?:[NSEW]\.?\s+)?[A-Za-z0-9.' -]{2,40}?\b(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Hwy|Highway|Pkwy|Parkway|Ln|Lane|Way|Ct|Court|Pl|Place|Cir|Circle|Trl|Trail|Fwy|Freeway|Loop|Pike|Row|Sq)\b\.?(?:\s+(?:N|S|E|W|NE|NW|SE|SW))?(?:,?\s*(?:Suite|Ste|Unit|Bldg|Dock|#)\s*[A-Za-z0-9-]+)?)\s*,?\s*$/i;
const HEADING = /^(?:shipper|consignee|pick\s?up|delivery|drop|stop|origin|destination|receiver|ship from|ship to)\b[:\s]*$/i;

/** The street (and facility name) above or before a "City, ST 12345" match. */
function addressAt(lines: string[], i: number, cityAt: number, city: string, zip: string) {
  const before = lines[i].slice(0, cityAt).replace(/[,\s]+$/, '');
  let street = '', nameLine = '';
  // Same line: "[Name, ]4606 Commerce Dr, Nashville, TN": the street starts at a house number.
  for (const m of before.matchAll(/(?:^|[\s,:])(\d{1,6}[A-Z]?\s)/g)) {
    const at = m.index! + m[0].indexOf(m[1]);
    if (!STREET.test(before.slice(at))) continue;
    street = before.slice(at).trim();
    nameLine = before.slice(0, at).replace(/[,:\s]+$/, '') || (lines[i - 1] ?? '');
    break;
  }
  if (street) { /* found on this line */ }
  else if (i > 0 && STREET.test(lines[i - 1])) { street = lines[i - 1].trim().replace(/,$/, ''); nameLine = lines[i - 2] ?? ''; }
  if (!street) return { address: undefined, name: undefined };
  const name = nameLine.replace(/^\s*\d+\s*[-.)]\s*(?:pick\s?up|delivery|drop|stop)\s*/i, '').replace(/^\s*(?:shipper|consignee|pick\s?up|delivery|drop|stop)\s*[:-]\s*/i, '').trim();
  return { address: `${street}, ${city}${zip ? ` ${zip}` : ''}`, name: name && !HEADING.test(name) && !/\d{1,2}\/\d{1,2}|\$|#/.test(name) && name.length <= 60 ? name : undefined };
}

const STATES = 'AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' ');
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n: number) => String(n).padStart(2, '0');

/** Text layer of a PDF (most broker rate cons are emailed PDFs with real text). Empty for scanned PDFs. */
export async function pdfText(data: Uint8Array) {
  try {
    const pdf = await getDocumentProxy(new Uint8Array(data));
    const { text } = await extractText(pdf, { mergePages: true });
    return (Array.isArray(text) ? text.join('\n') : text) ?? '';
  } catch {
    return '';
  }
}

type FoundDate = { pos: number; end: number; date: string };
function datesIn(line: string): FoundDate[] {
  const out: FoundDate[] = [];
  for (const m of line.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/g)) {
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    const mo = Number(m[1]), d = Number(m[2]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) out.push({ pos: m.index!, end: m.index! + m[0].length, date: `${y}-${pad(mo)}-${pad(d)}` });
  }
  for (const m of line.matchAll(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/gi)) {
    out.push({ pos: m.index!, end: m.index! + m[0].length, date: `${m[3]}-${pad(MONTHS[m[1].slice(0, 3).toLowerCase()])}-${pad(Number(m[2]))}` });
  }
  return out;
}

/** "07:00", "7:00 AM", "0800" right after a date, or on an "Hours:" / "Appt" line just below it. */
function timeNear(after: string, nextLine: string) {
  const m = after.slice(0, 30).match(/\b(?:at|by|@)?\s*(\d{1,2}):(\d{2})\s*(am|pm)?/i) ?? nextLine.match(/^\s*(?:hours|appt|appointment|time)[^:]*:\s*(\d{1,2}):?(\d{2})\s*(am|pm)?/i);
  if (!m) return '08:00';
  let h = Number(m[1]);
  if (m[3]?.toLowerCase() === 'pm' && h < 12) h += 12;
  if (m[3]?.toLowerCase() === 'am' && h === 12) h = 0;
  return h <= 23 && Number(m[2]) <= 59 ? `${pad(h)}:${m[2]}` : '08:00';
}

/** Rules for the usual broker layouts: tables, shipper/consignee columns, emails, multi-stop sheets. */
export function parseRateCon(text: string, carrierMc = '', carrierCompany = ''): RateConFields {
  const carrierName = carrierCompany.toLowerCase().replace(/\s+(llc|inc|co)\.?$/, '').trim();
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
  const flat = lines.join(' ');
  const carrierDigits = carrierMc.replace(/\D/g, '');
  const f: RateConFields = { loadNumber: '', pickupNumber: '', brokerName: '', brokerEmail: '', brokerMc: '', pickupCity: '', pickupAt: '', deliveryCity: '', deliveryAt: '', rate: 0, miles: 0, commodity: '', weightLbs: 0, stops: [] };

  const load = flat.match(/\b(?:Load|Order|Shipment(?:\s*ID)?)\s*(?:#|No\.?|Number|ID)?\s*[:#]?\s*([A-Z]{1,4}-?\d{4,}|\d{6,})/i) ?? flat.match(/\bconfirms load\s+([A-Z0-9-]{5,})/i);
  if (load) f.loadNumber = load[1].toUpperCase();
  const pu = flat.match(/\b(?:Pick\s?up\s*(?:#|No\.?|number)|PU\s*#|Confirmation)\s*[:#]?\s*((?:PU|PO-?)?\s?\d{4,})/i);
  if (pu) f.pickupNumber = pu[1].replace(/\s/g, '').toUpperCase();

  for (const l of lines.slice(0, 12)) {
    const m = l.match(/([A-Z][A-Za-z&.' ]*(?:Logistics|Brokerage|Brokers|Freight Partners|Freight|Transportation Services))\b/i);
    if (m && !/^\s*(?:carrier|remit|bill to)\b/i.test(l) && !(carrierName && m[1].toLowerCase().includes(carrierName))) {
      const name = m[1].trim();
      f.brokerName = name === name.toUpperCase() ? name.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : name;
      break;
    }
  }
  for (const m of flat.matchAll(/\bMC\s*#?\s*(\d{5,7})\b/gi)) {
    if (m[1] !== carrierDigits) { f.brokerMc = `MC ${m[1]}`; break; }
  }
  const email = flat.match(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/);
  if (email) f.brokerEmail = email[0].toLowerCase();

  // Cities in reading order: "City, ST 12345", or "City, ST" mid-sentence. The first is the pickup, the last the final delivery.
  const cities: string[] = [];
  const places: { address?: string; name?: string }[] = [];
  const cityRe = new RegExp(`([A-Z][A-Za-z.' ]{2,24}),\\s*(${STATES.join('|')})\\b(?=\\s*\\d{5}|\\s+on\\b|\\s*[.;]|\\s*$)(\\s*\\d{5}(?:-\\d{4})?)?`, 'g');
  lines.forEach((l, i) => {
    if (/remit|headquarters|\bhq\b|mailing/i.test(l)) return;
    for (const m of l.matchAll(cityRe)) {
      const city = `${m[1].trim().replace(/^(?:\d+\s+)?/, '')}, ${m[2]}`;
      cities.push(city);
      places.push(addressAt(lines, i, m.index! + m[0].indexOf(m[1].trim()), city, (m[3] ?? '').trim()));
    }
  });
  // The broker's own address in the letterhead: a top line that also carries its MC, phone, fax or email.
  const letterhead = lines.slice(0, 4).filter((l) => /\bMC\b|USDOT|\bPh\b|Phone|Fax|@/i.test(l)).join(' ');
  const pickupIdx = cities.findIndex((c) => !letterhead.includes(c.split(',')[0]));
  if (pickupIdx >= 0) {
    f.pickupCity = cities[pickupIdx];
    f.deliveryCity = cities[cities.length - 1];
    const mid = cities.slice(pickupIdx + 1, -1);
    f.stops = mid.map((city, k) => ({ city, type: 'delivery' as const, ...defined(places[pickupIdx + 1 + k]) }));
    const pu = places[pickupIdx], de = places[places.length - 1];
    if (pu.address) { f.pickupAddress = pu.address; if (pu.name) f.pickupName = pu.name; }
    if (de.address && cities.length - 1 !== pickupIdx) { f.deliveryAddress = de.address; if (de.name) f.deliveryName = de.name; }
  }

  // Dates: skip printed / agreement / booking dates; pickup is the earliest, delivery the latest.
  const found: { date: string; time: string }[] = [];
  lines.forEach((l, i) => {
    for (const d of datesIn(l)) {
      const before = l.slice(Math.max(0, d.pos - 25), d.pos).toLowerCase();
      const bareDate = /(?:^|[^a-z])date:\s*$/.test(before) && !/(ship|delivery|pick ?up|pickup|appt|appointment)\s+date:\s*$/.test(before);
      if (/printed|dated|agreement|booked|issued/.test(before) || bareDate) continue;
      found.push({ date: d.date, time: timeNear(l.slice(d.end), lines[i + 1] ?? '') });
    }
  });
  if (found.length) {
    const sorted = [...found].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    f.pickupAt = `${sorted[0].date}T${sorted[0].time}`;
    const last = sorted[sorted.length - 1];
    f.deliveryAt = `${last.date}T${last.time}`;
  }

  const amt = (s: string) => Number(s.replace(/[$,]/g, ''));
  const rate = flat.match(/(?:Total Carrier Pay|Total (?:due|pay|to) carrier|Carrier Total|Total Rate|TOTAL)\s*:?\s*(\$\s?[\d,]+(?:\.\d{2})?)/i)
    ?? flat.match(/(\$[\d,]+(?:\.\d{2})?)\s*(?:USD\s*)?all[- ]in/i)
    ?? flat.match(/(?:Agreed rate|rate is|Rate:)\s*(?:is\s*)?(\$[\d,]+(?:\.\d{2})?)/i);
  if (rate) f.rate = amt(rate[1]);

  const miles = flat.match(/\bMiles?\s*:?\s*([\d,]{2,6})\b/i) ?? flat.match(/\b([\d,]{2,6})\s*miles\b/i);
  if (miles) f.miles = amt(miles[1]);
  const weight = flat.match(/\b([\d,]{4,6})\s*(?:lbs?|pounds)\b/i);
  if (weight) f.weightLbs = amt(weight[1]);
  const commodity = flat.match(/\bCommodity\s*:?\s*([A-Za-z][A-Za-z ]{2,30}?)(?=\s*(?:[·,;]|Weight|\d|$))/i);
  if (commodity) f.commodity = commodity[1].trim();

  // Fuel surcharge printed as its own line under the total: part of the rate, kept apart for pay and the invoice.
  const fsc = flat.match(/\b(?:Fuel\s*(?:Surcharge|SC)|FSC)\b\s*:?\s*\$\s?([\d,]+(?:\.\d{2})?)/i);
  if (fsc && f.rate && amt(fsc[1]) > 0 && amt(fsc[1]) < f.rate) f.fuelSurcharge = amt(fsc[1]);
  const del = flat.match(/\b(?:Delivery|Del|Consignee|Appt|Appointment)\s*(?:#|No\.?|Number)\s*:?\s*([A-Z0-9][A-Z0-9-]{2,20})\b/i);
  if (del) f.deliveryNumber = del[1].toUpperCase();
  const equip = flat.match(/\b(?:Equipment|Trailer(?:\s*type)?)\s*:\s*(.{2,30})/);
  if (equip) f.equipment = equipmentFrom(equip[1]);
  const temp = flat.match(/\b(?:set at|temp(?:erature)?\s*:?|maintain)\s*(-?\d{1,2})\s*°?\s*F\b/i);
  if (temp) { f.temperature = `${temp[1]}°F`; if (!f.equipment) f.equipment = 'reefer'; }
  return f;
}

const defined = (o: { address?: string; name?: string }) => Object.fromEntries(Object.entries(o).filter(([, v]) => v)) as { address?: string; name?: string };

/** Fields that don't hold together. Empty = safe to fill the form without AI. */
export function validate(f: Partial<RateConFields>, today = new Date()): string[] {
  const bad: string[] = [];
  if (!f.loadNumber || f.loadNumber.replace(/[^A-Z0-9]/gi, '').length < 4) bad.push('loadNumber');
  const city = /^[A-Za-z .'-]{2,}, [A-Z]{2}$/;
  if (!f.pickupCity || !city.test(f.pickupCity)) bad.push('pickupCity');
  if (!f.deliveryCity || !city.test(f.deliveryCity) || f.deliveryCity === f.pickupCity) bad.push('deliveryCity');
  const p = Date.parse(f.pickupAt ?? ''), d = Date.parse(f.deliveryAt ?? '');
  const day = 864e5;
  if (Number.isNaN(p) || p < today.getTime() - 90 * day || p > today.getTime() + 365 * day) bad.push('pickupAt');
  if (Number.isNaN(d) || (!Number.isNaN(p) && (d < p || d - p > 21 * day))) bad.push('deliveryAt');
  if (!(Number(f.rate) >= 100 && Number(f.rate) <= 50000)) bad.push('rate');
  return bad;
}
