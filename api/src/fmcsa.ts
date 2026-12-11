// FMCSA QCMobile adapter: is this broker (or carrier) allowed to operate? Public registration data only.
//
//   checkBroker({ mc?, dot? }, { maxAgeMs?, force? }) -> BrokerCheck
//
// Callers never see FMCSA field names. Answers are cached in the shared fmcsa_checks table (keyed by MC docket
// number, no company id: it is public data) so two fleets checking the same broker cost one call. Calls are
// throttled (FMCSA publishes no limit; a third party reports 429s above about 5 a second) and retried with backoff
// on 429/503. A failed call returns status 'error', never 'not_authorised', and is not cached.
//
// Off when FMCSA_WEBKEY is unset: fmcsaConfigured() is false and checkBroker returns 'error' without a call.
// Reused by plan 09 (collections).
import { sql } from './db';
import type { BrokerAuthority, BrokerAuthorityLookup } from './brokerAuthority';

const e = (k: string, d = '') => (Bun.env[k] ?? d).trim();
const cfg = () => ({
  webKey: e('FMCSA_WEBKEY'),
  base: e('FMCSA_API_BASE', 'https://mobile.fmcsa.dot.gov/qc/services').replace(/\/$/, ''),
  minIntervalMs: Number(e('FMCSA_MIN_INTERVAL_MS', '500')),
  backoffMs: Number(e('FMCSA_BACKOFF_MS', '1000')),
  timeoutMs: Number(e('FMCSA_TIMEOUT_MS', '8000')),
});

export const fmcsaConfigured = () => !!cfg().webKey;

export type FmcsaStatus = 'authorised' | 'not_authorised' | 'out_of_service' | 'not_found' | 'error';
export type BrokerCheck = {
  status: FmcsaStatus;
  legalName?: string;
  dbaName?: string;
  dot?: string;
  mc: string;
  allowToOperate?: 'Y' | 'N';
  outOfService?: 'Y' | 'N';
  outOfServiceDate?: string;
  /** 'unknown' = the answer had no broker authority field: show "Allowed to operate (authority not confirmed)". */
  brokerAuthority?: 'active' | 'inactive' | 'none' | 'unknown';
  checkedAt: string;
  /** Set when status is 'error'. */
  error?: string;
  /** true when the answer came from the shared cache. */
  cached?: boolean;
  raw: unknown;
};

const DAY = 24 * 3600 * 1000;

/** "MC 712455", "MC-712455", "712455" -> "712455". */
export const normMc = (v: unknown) => String(v ?? '').toUpperCase().replace(/^\s*(MC|FF|MX)[\s#:-]*/, '').replace(/\D/g, '').replace(/^0+/, '');
export const normDot = (v: unknown) => String(v ?? '').replace(/\D/g, '').replace(/^0+/, '');

// ---- throttle: one call at a time, at least minIntervalMs apart (process-wide)
let chain: Promise<unknown> = Promise.resolve();
let last = 0;
function throttled<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    const wait = last + cfg().minIntervalMs - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    last = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

class Upstream extends Error {}

async function get(path: string): Promise<{ status: number; body: any }> {
  const c = cfg();
  const url = `${c.base}${path}${path.includes('?') ? '&' : '?'}webKey=${encodeURIComponent(c.webKey)}`;
  for (let attempt = 0; ; attempt++) {
    const res = await throttled(() => fetch(url, { signal: AbortSignal.timeout(c.timeoutMs) }).catch((err) => { throw new Upstream(`FMCSA unreachable: ${(err as Error).message}`); }));
    if ((res.status === 429 || res.status === 503) && attempt < 2) {
      const after = Number(res.headers.get('retry-after'));
      await Bun.sleep(after > 0 ? Math.min(after * 1000, 10_000) : c.backoffMs * 2 ** attempt);
      continue;
    }
    const text = await res.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body };
  }
}

/** The carrier record from either response shape: { content: { carrier } } (by DOT) or { content: [{ carrier }] } (by docket). */
function carrierOf(body: any): any | null {
  const c = body?.content;
  if (!c) return null;
  if (Array.isArray(c)) return c.find((x) => x?.carrier)?.carrier ?? null;
  return c.carrier ?? null;
}

const yn = (v: unknown): 'Y' | 'N' | undefined => (v === 'Y' || v === 'N' ? v : v === true ? 'Y' : v === false ? 'N' : undefined);

/**
 * FMCSA's element list names allowToOperate / outOfService / outOfServiceDate; live answers are reported with
 * allowedToOperate / oosDate / brokerAuthorityStatus (A active, I inactive, N none). Both are read.
 * Ticket 01's live check must confirm which one QCMobile sends today.
 */
export function normalise(mc: string, carrier: any, checkedAt: string): BrokerCheck {
  const allow = yn(carrier.allowToOperate ?? carrier.allowedToOperate);
  const oosDate = carrier.outOfServiceDate ?? carrier.oosDate ?? undefined;
  const oos = yn(carrier.outOfService) ?? (oosDate ? 'Y' : undefined);
  const ba = String(carrier.brokerAuthorityStatus ?? '').toUpperCase();
  const brokerAuthority = ba === 'A' ? 'active' : ba === 'I' ? 'inactive' : ba === 'N' ? 'none' : 'unknown';
  const status: FmcsaStatus = oos === 'Y' ? 'out_of_service'
    : allow === 'N' || brokerAuthority === 'inactive' || brokerAuthority === 'none' ? 'not_authorised'
    : allow === 'Y' ? 'authorised'
    : 'not_authorised';
  return {
    status,
    legalName: carrier.legalName || undefined,
    dbaName: carrier.dbaName || undefined,
    dot: carrier.dotNumber != null ? String(carrier.dotNumber) : undefined,
    mc,
    allowToOperate: allow,
    outOfService: oos,
    outOfServiceDate: oosDate || undefined,
    brokerAuthority,
    checkedAt,
    raw: carrier,
  };
}

async function fetchCheck(mc: string, dot: string): Promise<BrokerCheck> {
  const now = new Date().toISOString();
  const fail = (error: string): BrokerCheck => ({ status: 'error', mc, dot: dot || undefined, checkedAt: now, error, raw: null });
  try {
    const r = mc ? await get(`/carriers/docket-number/${mc}/`) : await get(`/carriers/${dot}`);
    if (r.status === 404) return { status: 'not_found', mc, dot: dot || undefined, checkedAt: now, raw: r.body };
    if (r.status !== 200) return fail(`FMCSA answered ${r.status}`);
    const carrier = carrierOf(r.body);
    if (!carrier) return { status: 'not_found', mc, dot: dot || undefined, checkedAt: now, raw: r.body };
    return normalise(mc, carrier, now);
  } catch (err) {
    return fail(err instanceof Upstream ? err.message : `FMCSA check failed: ${(err as Error).message}`);
  }
}

/**
 * Check a broker by MC (preferred) or DOT. Uses the shared cache when the answer is younger than maxAgeMs
 * (default 24 hours) unless force is set. Errors are never cached and never thrown.
 */
export async function checkBroker(id: { mc?: string; dot?: string }, opts: { maxAgeMs?: number; force?: boolean } = {}): Promise<BrokerCheck> {
  const mc = normMc(id.mc);
  const dot = normDot(id.dot);
  const now = new Date().toISOString();
  if (!mc && !dot) return { status: 'error', mc: '', checkedAt: now, error: 'No MC or DOT number', raw: null };
  if (!fmcsaConfigured()) return { status: 'error', mc, checkedAt: now, error: 'FMCSA checks are not set up', raw: null };
  const key = mc || `DOT${dot}`;
  if (!opts.force) {
    const [hit] = await sql`select "check", "checkedAt" from fmcsa_checks where mc = ${key}`;
    if (hit && Date.now() - new Date(hit.checkedAt).getTime() < (opts.maxAgeMs ?? DAY)) {
      const c = typeof hit.check === 'string' ? JSON.parse(hit.check) : hit.check;
      return { ...c, cached: true };
    }
  }
  const check = await fetchCheck(mc, dot);
  if (check.status !== 'error') {
    await sql`insert into fmcsa_checks (mc, dot, "check", "checkedAt") values (${key}, ${check.dot ?? null}, ${JSON.stringify(check)}::jsonb, ${check.checkedAt})
      on conflict (mc) do update set dot = excluded.dot, "check" = excluded."check", "checkedAt" = excluded."checkedAt"`;
  }
  return check;
}

/** Plain-words label for a status (the app has its own copy). */
export function statusLabel(c: Pick<BrokerCheck, 'status' | 'brokerAuthority'>) {
  switch (c.status) {
    case 'authorised': return c.brokerAuthority === 'active' ? 'Authorised' : 'Allowed to operate (authority not confirmed)';
    case 'not_authorised': return 'Not authorised';
    case 'out_of_service': return 'Out of service';
    case 'not_found': return 'Not found';
    default: return "Couldn't check FMCSA";
  }
}

// ---------------------------------------------------------------- Collections (plan 09) authority lookup

/** A check in Collections' terms (legal name, broker authority). null when FMCSA has no answer. */
export function authorityFromCheck(c: BrokerCheck): BrokerAuthority | null {
  if (c.status === 'error' || c.status === 'not_found') return null;
  const brokerAuthority = c.status === 'not_authorised' || c.status === 'out_of_service' || c.brokerAuthority === 'inactive' || c.brokerAuthority === 'none'
    ? 'inactive' : c.brokerAuthority === 'active' ? 'active' : 'unknown';
  return { legalName: c.legalName ?? '', dotNumber: c.dot, brokerAuthority, checkedAt: c.checkedAt };
}

/** Plugged into ./brokerAuthority at boot: Collections' lookups go through checkBroker and its shared cache. */
export const fmcsaAuthorityLookup: BrokerAuthorityLookup = {
  configured: fmcsaConfigured,
  async lookup(mcOrDot: string) {
    const dot = /^\s*(US)?DOT/i.test(mcOrDot);
    return authorityFromCheck(await checkBroker(dot ? { dot: mcOrDot } : { mc: mcOrDot }));
  },
};
