// Brokers. Plan 01: shared by "Read rate con" (upload) and rate cons by email: match the broker, shape the reading for Book a load.
// Plan 15: broker vetting and credit: FMCSA status on each broker, the factor's credit answer, history, and the
// "Broker problems" list for Today and the end-of-day report. FMCSA lookups go through ./fmcsa (shared, public);
// credit answers are company-private and live on the company's own broker rows.
import type { Hono } from 'hono';
import { localToIso, type RateCon } from './ai';
import { officeOnly, type Env } from './auth';
import { id, json, row, rows, sql } from './db';
import { authorityFromCheck, checkBroker, fmcsaConfigured, normMc, statusLabel, type BrokerCheck } from './fmcsa';
import { termsOf } from './detention-terms';
import { stopZone } from './stop-zone';

const norm = (x: string) => (x ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** The company's broker with this MC number or name, so the office doesn't create duplicates. */
export async function matchBroker(companyId: string, r: { brokerMc?: string; brokerName?: string }) {
  const brokers = rows<any>(await sql`select id, name, mc, email from brokers where "companyId" = ${companyId}`);
  const mc = norm(r.brokerMc ?? '');
  const name = norm(r.brokerName ?? '');
  return brokers.find((b) => (mc && norm(b.mc) === mc) || (name && norm(b.name) === name)) as { id: string; name: string; mc: string; email: string } | undefined;
}

const sameText = (a?: string, b?: string) => (a ?? '').toLowerCase().replace(/[^a-z0-9]/g, '') === (b ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Stops between the first pickup and the final delivery. Readers sometimes list the pickup and the delivery again
 * as stops: one in the same city at the same address (or with no address to tell them apart) is dropped.
 */
export function extraStops(r: Pick<RateCon, 'stops' | 'pickupCity' | 'deliveryCity' | 'pickupAddress' | 'deliveryAddress'>) {
  const repeats = (x: RateCon['stops'][number], city: string, address?: string) =>
    sameText(x.city, city) && (!x.address || !address || sameText(x.address, address));
  const out = (r.stops ?? []).filter((x) => !repeats(x, r.pickupCity, r.pickupAddress) && !repeats(x, r.deliveryCity, r.deliveryAddress));
  return out.length ? out.map((x) => ({ city: x.city, type: x.type, ...(x.address ? { address: x.address } : {}), ...(x.name ? { name: x.name } : {}) })) : undefined;
}

/**
 * The reader's answer as Book a load's form fields. Appointment times on a rate con are the stop's own local time,
 * so each is read in the stop's time zone (from its state); companyTz is used when the state can't be found.
 */
export function rateConForm(r: Omit<RateCon, 'cost'>, brokerId?: string, companyTz?: string) {
  const fallback = companyTz || 'America/Chicago';
  return {
    fields: {
      loadNumber: r.loadNumber, pickupNumber: r.pickupNumber, brokerId, brokerName: r.brokerName, brokerEmail: r.brokerEmail, brokerMc: r.brokerMc,
      pickupCity: r.pickupCity, pickupAt: localToIso(r.pickupAt, stopZone(r.pickupCity, r.pickupAddress, fallback)) || undefined,
      deliveryCity: r.deliveryCity, deliveryAt: localToIso(r.deliveryAt, stopZone(r.deliveryCity, r.deliveryAddress, fallback)) || undefined,
      rate: r.rate || undefined, miles: r.miles || undefined, commodity: r.commodity || undefined, weightLbs: r.weightLbs || undefined,
      // Plan 07: facility addresses and names, when the rate con prints them.
      pickupAddress: r.pickupAddress || undefined, pickupFacilityName: r.pickupName || undefined,
      deliveryAddress: r.deliveryAddress || undefined, deliveryFacilityName: r.deliveryName || undefined,
      // For pay and the invoice (fuel surcharge is part of the rate), and for the driver.
      fuelSurcharge: Number(r.fuelSurcharge) > 0 && Number(r.fuelSurcharge) < Number(r.rate) ? Number(r.fuelSurcharge) : undefined,
      deliveryNumber: r.deliveryNumber?.trim().slice(0, 40) || undefined,
      needsEquipment: r.equipment || undefined,
      temperature: r.temperature?.trim().slice(0, 40) || undefined,
      notes: r.instructions?.trim().slice(0, 300) || undefined,
    },
    stops: extraStops(r),
    lowConfidence: r.lowConfidence,
    // "rules" = read from the PDF's own text, no AI. Otherwise the model that read it.
    source: r.source,
  };
}


export const HIGHWAY_URL = 'https://highway.com/highway-for-carriers';
export const RTS_CREDIT_URL = 'https://www.rtsinc.com/product/rts-credit';
const CREDIT = new Set(['approved', 'declined', 'call', 'unknown']);
const BAD = ['not_authorised', 'out_of_service'];

export type BrokerChecksSettings = { creditNudge: boolean; recheckDays: number; factorCreditUrl: string };

/** The "Broker checks" settings card, with defaults: nudge on for factoring fleets, recheck after 30 days. */
export function brokerChecks(settings: any): BrokerChecksSettings {
  const b = settings?.brokerChecks ?? {};
  const factoring = (settings?.billingMode ?? 'factor') !== 'direct';
  const rts = /rts/i.test(settings?.factorName ?? '');
  return {
    creditNudge: typeof b.creditNudge === 'boolean' ? b.creditNudge : factoring,
    recheckDays: Number.isFinite(Number(b.recheckDays)) && Number(b.recheckDays) > 0 ? Math.round(Number(b.recheckDays)) : 30,
    factorCreditUrl: typeof b.factorCreditUrl === 'string' ? b.factorCreditUrl : rts ? RTS_CREDIT_URL : '',
  };
}

/** Validate a PATCH /settings brokerChecks value. Returns an error message or the cleaned value. */
export function cleanBrokerChecks(v: any): string | Partial<BrokerChecksSettings> {
  if (!v || typeof v !== 'object') return 'Broker checks must be an object';
  const out: Partial<BrokerChecksSettings> = {};
  if ('creditNudge' in v) out.creditNudge = !!v.creditNudge;
  if ('recheckDays' in v) {
    const d = Number(v.recheckDays);
    if (!Number.isInteger(d) || d < 1 || d > 365) return 'Days before a credit recheck must be 1 to 365';
    out.recheckDays = d;
  }
  if ('factorCreditUrl' in v) {
    const u = String(v.factorCreditUrl ?? '').trim();
    if (u && !/^https:\/\/[^\s]+$/i.test(u)) return 'The factor credit link must start with https://';
    out.factorCreditUrl = u;
  }
  return out;
}

/** What the office needs to act on: unknown, declined, "call the factor", or an approval older than the set days. */
export function creditNudge(b: any, s: BrokerChecksSettings): null | 'unknown' | 'declined' | 'call' | 'recheck' {
  if (!s.creditNudge) return null;
  const st = b.creditStatus ?? 'unknown';
  if (st === 'unknown' || st === 'declined' || st === 'call') return st;
  if (!b.creditCheckedAt || Date.now() - new Date(b.creditCheckedAt).getTime() > s.recheckDays * 864e5) return 'recheck';
  return null;
}

/** A broker as the office sees it. FMCSA fields are left out when FMCSA isn't set up (no pill). */
export function brokerOut(r: any, settings: any) {
  const b = row<any>(r);
  const out: any = { id: b.id, name: b.name, email: b.email ?? '', mc: b.mc ?? '' };
  if (b.emailBouncedAt) out.emailBouncedAt = b.emailBouncedAt;
  // Collections (plan 09): payment terms, and authority as Collections shows it.
  out.termsDays = b.termsDays ?? 30;
  if (b.address) out.address = b.address;
  out.billDirect = !!b.billDirect;
  // E-signed POD (plan 06): this broker wants the receiver's own paper POD.
  out.needsPaperPod = !!b.needsPaperPod;
  // Tracking link (plan 08): email the broker a live tracking link when the driver picks up.
  out.autoTrackingLink = !!b.autoTrackingLink;
  // Per-broker detention terms (detention-terms.ts) and "all POD pages required" (pagecheck.ts).
  out.detentionTerms = termsOf(b.detentionTerms);
  out.podAllPages = !!b.podAllPages;
  if (b.fmcsa) out.fmcsa = typeof b.fmcsa === 'string' ? JSON.parse(b.fmcsa) : b.fmcsa;
  if (b.dot) out.dot = b.dot;
  if (b.legalName) out.legalName = b.legalName;
  if (fmcsaConfigured() && b.mc) {
    out.fmcsaStatus = b.fmcsaStatus ?? undefined;
    out.fmcsaAuthority = b.fmcsaAuthority ?? undefined;
    out.fmcsaCheckedAt = b.fmcsaCheckedAt;
    out.fmcsaChangedAt = b.fmcsaChangedAt;
  }
  out.creditStatus = b.creditStatus ?? 'unknown';
  for (const k of ['creditSource', 'creditCheckedAt', 'creditBy', 'creditNote']) if (b[k]) out[k] = b[k];
  out.creditNudge = creditNudge(b, brokerChecks(settings)) ?? undefined;
  return out;
}

async function settingsOf(companyId: string) {
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  return c ? (typeof c.settings === 'string' ? JSON.parse(c.settings) : c.settings) : {};
}

async function event(companyId: string, brokerId: string, kind: 'fmcsa' | 'credit', status: string, prevStatus: string | null, detail: unknown, by?: string) {
  await sql`insert into broker_events (id, "companyId", "brokerId", kind, status, "prevStatus", detail, "by")
    values (${id('be')}, ${companyId}, ${brokerId}, ${kind}, ${status}, ${prevStatus}, ${json(detail)}::jsonb, ${by ?? null})`;
}

/**
 * Store a check on a broker. Errors keep the last good result. A changed status writes a broker event
 * and moves fmcsaChangedAt, so running the same check twice adds one event.
 */
export async function applyCheck(companyId: string, brokerId: string, check: BrokerCheck, opts: { fillName?: boolean } = {}) {
  if (check.status === 'error') return { changed: false };
  const [cur] = await sql`select "fmcsaStatus", name, "legalName" from brokers where id = ${brokerId} and "companyId" = ${companyId}`;
  if (!cur) return { changed: false };
  const changed = cur.fmcsaStatus !== check.status;
  const fill = !!(opts.fillName && check.legalName);
  // Collections' view of the same answer (plan 09); not found clears it.
  const authority = authorityFromCheck(check);
  await sql`update brokers set
      "fmcsaStatus" = ${check.status}, "fmcsaAuthority" = ${check.brokerAuthority ?? null}, "fmcsaCheckedAt" = ${check.checkedAt},
      "fmcsaChangedAt" = case when ${changed}::boolean then now() else "fmcsaChangedAt" end,
      dot = coalesce(${check.dot ?? null}, dot), "legalName" = coalesce(${check.legalName ?? null}, "legalName"),
      name = case when ${fill}::boolean then ${check.legalName ?? ''} else name end,
      fmcsa = ${authority ? json(authority) : null}::jsonb
    where id = ${brokerId} and "companyId" = ${companyId}`;
  if (changed)
    await event(companyId, brokerId, 'fmcsa', check.status, cur.fmcsaStatus ?? null, {
      legalName: check.legalName, dot: check.dot, mc: check.mc, allowToOperate: check.allowToOperate, outOfService: check.outOfService,
      outOfServiceDate: check.outOfServiceDate, brokerAuthority: check.brokerAuthority, checkedAt: check.checkedAt,
    });
  return { changed, prev: cur.fmcsaStatus as string | null };
}

/** The check as sent to the app: plain status + label, and the last good result when this one failed. */
export function checkOut(check: BrokerCheck, lastGood?: { status: string; checkedAt: string; legalName?: string } | null) {
  return {
    status: check.status,
    label: statusLabel(check),
    legalName: check.legalName ?? (check.status === 'error' ? lastGood?.legalName : undefined),
    dbaName: check.dbaName,
    dot: check.dot,
    mc: check.mc,
    brokerAuthority: check.brokerAuthority,
    outOfServiceDate: check.outOfServiceDate,
    checkedAt: check.checkedAt,
    error: check.status === 'error' ? check.error : undefined,
    lastGood: check.status === 'error' && lastGood ? lastGood : undefined,
  };
}

async function lastGoodFor(companyId: string, brokerId?: string, mc?: string) {
  if (brokerId) {
    const [b] = await sql`select "fmcsaStatus", "fmcsaCheckedAt", "legalName" from brokers where id = ${brokerId} and "companyId" = ${companyId}`;
    if (b?.fmcsaStatus) return { status: b.fmcsaStatus, checkedAt: new Date(b.fmcsaCheckedAt).toISOString(), legalName: b.legalName ?? undefined };
  }
  const key = normMc(mc);
  if (key) {
    const [h] = await sql`select "check" from fmcsa_checks where mc = ${key}`;
    const c = h && (typeof h.check === 'string' ? JSON.parse(h.check) : h.check);
    if (c) return { status: c.status, checkedAt: c.checkedAt, legalName: c.legalName };
  }
  return null;
}

/** Check one of the company's brokers and store the result. */
export async function checkCompanyBroker(companyId: string, brokerId: string, opts: { force?: boolean; fillName?: boolean } = {}) {
  const [b] = await sql`select id, mc, dot from brokers where id = ${brokerId} and "companyId" = ${companyId}`;
  if (!b || !fmcsaConfigured() || !normMc(b.mc)) return null;
  const check = await checkBroker({ mc: b.mc }, { force: opts.force });
  const last = check.status === 'error' ? await lastGoodFor(companyId, brokerId) : null;
  await applyCheck(companyId, brokerId, check, { fillName: opts.fillName });
  return checkOut(check, last);
}

const domainOf = (email?: string) => (email ?? '').trim().toLowerCase().split('@')[1]?.replace(/^www\./, '') ?? '';

/**
 * What Book a load shows under the broker after a rate con is read: the FMCSA check for the MC it read
 * (stored on the matched broker too) and a hint when the rate con's email domain differs from the broker's saved one.
 */
export async function rateConBrokerCheck(companyId: string, read: { brokerMc?: string; brokerEmail?: string; brokerName?: string }, brokerId?: string) {
  const out: any = {};
  const mc = normMc(read.brokerMc);
  if (mc && fmcsaConfigured()) {
    const check = await checkBroker({ mc });
    const last = check.status === 'error' ? await lastGoodFor(companyId, brokerId, mc) : null;
    if (brokerId) {
      const [b] = await sql`select mc from brokers where id = ${brokerId} and "companyId" = ${companyId}`;
      if (b && normMc(b.mc) === mc) await applyCheck(companyId, brokerId, check);
    }
    out.fmcsa = checkOut(check, last);
  }
  if (brokerId) {
    const [b] = await sql`select email from brokers where id = ${brokerId} and "companyId" = ${companyId}`;
    const saved = domainOf(b?.email);
    const onRateCon = domainOf(read.brokerEmail);
    if (saved && onRateCon && saved !== onRateCon) out.emailMismatch = { rateCon: onRateCon, saved };
  }
  return Object.keys(out).length ? out : undefined;
}

/** Brokers that lost authority (or are out of service) while the company still has loads with them not paid. */
export async function brokerProblems(companyId: string) {
  if (!fmcsaConfigured()) return [];
  const r = await sql`
    select b.id, b.name, b."legalName", b."fmcsaStatus", b."fmcsaChangedAt", b."fmcsaCheckedAt",
      count(l.id)::int as "openLoads",
      coalesce(sum(case when i.id is null then l.rate when i.status = 'paid' then 0 else i.total - coalesce(i."amountPaid", 0) end), 0)::float as unpaid
    from brokers b
    join loads l on l."brokerId" = b.id and l."companyId" = b."companyId" and l.status <> 'paid'
    left join invoices i on i.id = l."invoiceId"
    where b."companyId" = ${companyId} and b."fmcsaStatus" in ${sql(BAD)} and b.mc <> ''
    group by b.id order by b."fmcsaChangedAt" desc nulls last`;
  return rows<any>(r).map((p) => ({
    brokerId: p.id, name: p.name, legalName: p.legalName, status: p.fmcsaStatus, label: statusLabel({ status: p.fmcsaStatus }),
    since: p.fmcsaChangedAt ?? p.fmcsaCheckedAt, openLoads: p.openLoads, unpaid: Number(p.unpaid),
  }));
}

/** One plain line for Today and the end-of-day email. */
export function problemLine(p: { name: string; status: string; since?: string; openLoads: number; unpaid: number }, timeZone = 'America/Chicago') {
  const what = p.status === 'out_of_service' ? 'FMCSA out of service' : 'FMCSA authority not active';
  const since = p.since ? ` since ${new Date(p.since).toLocaleDateString('en-US', { weekday: 'long', timeZone })}` : '';
  const money = `$${Math.round(p.unpaid).toLocaleString('en-US')}`;
  return `${p.name}: ${what}${since}. ${p.openLoads} ${p.openLoads === 1 ? 'load' : 'loads'} open, ${money} unpaid.`;
}

/** Weekly `brokers` cron: recheck brokers with loads not yet paid. The shared 24-hour cache absorbs repeats across fleets. */
export async function brokersJob(companyId: string) {
  if (!fmcsaConfigured()) return { skipped: 'FMCSA not set up' };
  const list = await sql`select distinct b.id from brokers b join loads l on l."brokerId" = b.id and l.status <> 'paid'
    where b."companyId" = ${companyId} and b.mc <> ''`;
  let checked = 0, changed = 0, errors = 0;
  for (const { id: bid } of list) {
    const [b] = await sql`select mc from brokers where id = ${bid}`;
    const check = await checkBroker({ mc: b.mc });
    if (check.status === 'error') { errors++; continue; }
    checked++;
    if ((await applyCheck(companyId, bid, check)).changed) changed++;
  }
  return { checked, changed, errors };
}

/** Routes: broker detail with history, "Check now", and the credit record. */
export function brokerRoutes(app: Hono<Env>) {
  app.get('/brokers/:id', officeOnly, async (c) => {
    const s = c.get('session');
    const [b] = await sql`select * from brokers where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
    if (!b) return c.json({ error: 'Not found' }, 404);
    const settings = await settingsOf(s.companyId);
    const events = rows<any>(await sql`select id, kind, status, "prevStatus", detail, "by", at from broker_events
      where "brokerId" = ${b.id} and "companyId" = ${s.companyId} and (${fmcsaConfigured()}::boolean or kind = 'credit') order by at desc limit 100`)
      .map((e) => ({ ...e, detail: typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail }));
    const checks = brokerChecks(settings);
    return c.json({ broker: brokerOut(b, settings), events, links: { factor: checks.factorCreditUrl || undefined, factorName: settings.factorName, highway: HIGHWAY_URL } });
  });

  app.post('/brokers/:id/fmcsa-check', officeOnly, async (c) => {
    const s = c.get('session');
    if (!fmcsaConfigured()) return c.json({ error: 'FMCSA checks aren\'t turned on yet.' }, 501);
    const [b] = await sql`select * from brokers where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
    if (!b) return c.json({ error: 'Not found' }, 404);
    if (!normMc(b.mc)) return c.json({ error: 'Add the broker\'s MC number first.' }, 422);
    const check = await checkCompanyBroker(s.companyId, b.id, { force: true });
    const [now] = await sql`select * from brokers where id = ${b.id}`;
    return c.json({ check, broker: brokerOut(now, await settingsOf(s.companyId)) });
  });

  app.put('/brokers/:id/credit', officeOnly, async (c) => {
    const s = c.get('session');
    const body = await c.req.json<{ status: string; source?: string; note?: string }>();
    if (!CREDIT.has(body.status)) return c.json({ error: 'Credit must be approved, declined, call or unknown' }, 422);
    const [b] = await sql`select "creditStatus" from brokers where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
    if (!b) return c.json({ error: 'Not found' }, 404);
    const settings = await settingsOf(s.companyId);
    const [u] = await sql`select name from users where id = ${s.userId}`;
    const source = String(body.source ?? settings.factorName ?? '').trim().slice(0, 60) || null;
    const note = String(body.note ?? '').trim().slice(0, 500) || null;
    const by = u?.name ?? null;
    const [r] = await sql`update brokers set "creditStatus" = ${body.status}, "creditSource" = ${source}, "creditCheckedAt" = now(), "creditBy" = ${by}, "creditNote" = ${note}
      where id = ${c.req.param('id')} and "companyId" = ${s.companyId} returning *`;
    await event(s.companyId, r.id, 'credit', body.status, b.creditStatus ?? null, { source, note }, by ?? undefined);
    return c.json(brokerOut(r, settings));
  });
}
