// The plain company settings an office can change, checked before they are saved: switches, email addresses, the
// extra-charge rules, the company name and MC number. Each used to be saved as it arrived, so a wrong type (text where
// a switch belongs, one address where a list belongs) sat in the settings and broke the screens that read it later.
import { defaultSettings } from './billing';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SWITCHES = { requireApproval: 'Approve extras before billing', quickbooksAutoSync: 'QuickBooks auto sync', quickbooksAttachPacket: 'Attach the packet in QuickBooks' } as const;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const money = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e6;

export interface PlainSettings { settings: Record<string, unknown>; companyName?: string; mcNumber?: string }

/** The checked fields to save, or a message for the office saying what is wrong. Fields not in `b` are left alone. */
export function plainSettings(b: Record<string, unknown>, current: Record<string, any> = {}): PlainSettings | string {
  const out: Record<string, unknown> = {};
  for (const [k, label] of Object.entries(SWITCHES)) {
    if (!(k in b)) continue;
    if (typeof b[k] !== 'boolean') return `"${label}" must be on or off.`;
    out[k] = b[k];
  }
  if ('factorEmail' in b) {
    if (typeof b.factorEmail !== 'string') return "The factor's email must be an email address.";
    const v = b.factorEmail.trim();
    if (v && (!EMAIL.test(v) || v.length > 200)) return "The factor's email must be an email address.";
    out.factorEmail = v;
  }
  if ('officeEmails' in b) {
    if (!Array.isArray(b.officeEmails)) return 'Office emails must be a list of email addresses.';
    const list = b.officeEmails.map((x) => (typeof x === 'string' ? x.trim().toLowerCase() : ''));
    if (list.some((x) => !EMAIL.test(x) || x.length > 200)) return 'Office emails must be a list of email addresses.';
    if (list.length > 10) return 'Up to 10 office emails.';
    out.officeEmails = [...new Set(list)];
  }
  if ('rules' in b) {
    const rules = cleanRules(b.rules, current.rules);
    if (typeof rules === 'string') return rules;
    out.rules = rules;
  }
  const res: PlainSettings = { settings: out };
  if ('companyName' in b && b.companyName !== undefined && b.companyName !== null) {
    if (typeof b.companyName !== 'string' || !b.companyName.trim() || b.companyName.trim().length > 120) return 'The company name must be text, up to 120 characters.';
    res.companyName = b.companyName.trim();
  }
  if ('mcNumber' in b && b.mcNumber !== undefined && b.mcNumber !== null) {
    if (typeof b.mcNumber !== 'string' || b.mcNumber.trim().length > 20) return 'The MC number must be text, up to 20 characters.';
    res.mcNumber = b.mcNumber.trim();
  }
  return res;
}

/** Extra-charge rules (detention, layover and the rest): known kinds only, rates as numbers, switches as switches. */
function cleanRules(input: unknown, current: unknown): Record<string, unknown> | string {
  if (!isObject(input)) return 'Extra-charge rules were not readable.';
  const base: Record<string, any> = { ...defaultSettings().rules, ...(isObject(current) ? current : {}) };
  const out: Record<string, unknown> = { ...base };
  for (const [kind, raw] of Object.entries(input)) {
    // The kind's own name only: "constructor" and "toString" are on every object, and are not kinds of charge.
    if (!Object.prototype.hasOwnProperty.call(base, kind)) return `"${kind}" is not a kind of extra charge.`;
    if (!isObject(raw)) return 'Extra-charge rules were not readable.';
    const rule: Record<string, unknown> = { ...base[kind] };
    for (const k of ['customerRate', 'driverRate', 'freeHours']) {
      if (!(k in raw) || (k === 'freeHours' && (raw[k] === undefined || raw[k] === null))) continue;
      if (!money(raw[k]) || (k === 'freeHours' && (raw[k] as number) > 168)) return 'Rates and free hours must be numbers, zero or more.';
      rule[k] = raw[k];
    }
    // Detention only: the driver's share of what the broker pays, in percent. Empty (null) means "use the driver rate".
    if ('driverSharePct' in raw) {
      const v = raw.driverSharePct;
      if (v === null || v === undefined) rule.driverSharePct = null;
      else if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100) rule.driverSharePct = v;
      else return "The driver's share must be a percent from 0 to 100.";
    }
    for (const k of ['billCustomer', 'payDriver']) {
      if (!(k in raw)) continue;
      if (typeof raw[k] !== 'boolean') return 'Bill customer and pay driver must be on or off.';
      rule[k] = raw[k];
    }
    if ('label' in raw) {
      if (typeof raw.label !== 'string' || !raw.label.trim() || raw.label.trim().length > 40) return 'A rule label must be text, up to 40 characters.';
      rule.label = raw.label.trim();
    }
    out[kind] = rule;
  }
  return out;
}
