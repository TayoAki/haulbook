// Billing speed: how long a delivered load takes to be billed, and what held it up. Built to measure office time
// against waiting time on clean and held loads (the pilot question), from data HaulBook already keeps:
//   delivered (loads.deliveredAt) -> paperwork complete -> submitted (invoices.sentAt, or exportedAt until the
//   upload is recorded) -> funded -> paid
// Blockers, each with how long it was open and who it waited on:
//   missing rate con (office), missing POD (driver), POD unsigned / rescan / missing page (driver, from doc_events and
//   the POD check), other paperwork asked for (driver), extras waiting for review (office), and "ready, not billed"
//   (office) from paperwork complete until it was billed.
// Only time after delivery counts, and nothing after the load was billed. The core (loadLag, summarize) is pure, so
// it can be tested with a fixed clock; loadTimelines reads the database.
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { toCsv } from './csv';
import { sql } from './db';
import * as factor from './factor-import';

export type WaitingOn = 'driver' | 'office';
export type BlockerKind = 'missing_rate_con' | 'missing_pod' | 'unsigned' | 'rescan' | 'missing_page' | 'missing_doc' | 'extras' | 'ready_not_billed';
export const BLOCKER_LABELS: Record<BlockerKind, string> = {
  missing_rate_con: 'Missing rate con', missing_pod: 'Missing POD', unsigned: 'POD not signed', rescan: 'Rescan asked',
  missing_page: 'Missing page', missing_doc: 'Other paperwork asked', extras: 'Extras waiting for review', ready_not_billed: 'Ready, not billed',
};
const WAITS: Record<BlockerKind, WaitingOn> = {
  missing_rate_con: 'office', missing_pod: 'driver', unsigned: 'driver', rescan: 'driver', missing_page: 'driver', missing_doc: 'driver', extras: 'office', ready_not_billed: 'office',
};

export interface Timeline {
  load: { id: string; loadNumber: string; brokerId: string | null; brokerName: string; driverId: string | null; driverName: string; createdAt: string; deliveredAt: string; deliveredEstimated?: boolean };
  invoice: { number: string; exportedAt: string | null; sentAt: string | null; fundedAt: string | null; paidAt: string | null } | null;
  /** uploaded / rescan / accepted / rejected, per document type. */
  docEvents: { docType: string; kind: string; at: string; note?: string | null }[];
  /** PODs on the load now, with the POD check's "signed". */
  pods: { uploadedAt: string; signed: boolean | null }[];
  extras: { type: string; reportedAt: string; decidedAt: string | null; status: string }[];
  requests: { types: string[]; createdAt: string; closedAt: string | null; note: string | null }[];
}

export interface Blocker { kind: BlockerKind; label: string; waitingOn: WaitingOn; who: string; openedAt: string; closedAt: string | null; hours: number }
export interface LoadLag {
  loadId: string; loadNumber: string; brokerId: string | null; broker: string; driverId: string | null; driver: string; invoiceNumber: string | null;
  deliveredAt: string; deliveredEstimated: boolean; paperworkCompleteAt: string | null; exportedAt: string | null; submittedAt: string | null; billedAt: string | null;
  fundedAt: string | null; paidAt: string | null;
  daysToBill: number | null; sameDay: boolean; held: boolean;
  driverHours: number; officeHours: number; blockers: Blocker[];
}

const H = 36e5;
const t = (s: string) => Date.parse(s);
const iso = (n: number) => new Date(n).toISOString();
const r1 = (n: number) => Math.round(n * 10) / 10;
export const localDay = (at: string | number, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));

const kindFromNote = (note: string | null | undefined): BlockerKind => (/sign/i.test(note ?? '') ? 'unsigned' : /page|cut off/i.test(note ?? '') ? 'missing_page' : 'rescan');

/** One load's timeline and blockers. `now` closes nothing: open blockers run to now (or to billing). */
export function loadLag(tl: Timeline, now: number): LoadLag {
  const D = t(tl.load.deliveredAt);
  const billedAt = tl.invoice ? tl.invoice.sentAt ?? tl.invoice.exportedAt : null;
  const end = billedAt ? t(billedAt) : now;
  const raw: { kind: BlockerKind; open: number; close: number | null }[] = [];
  const uploads = (type: string) => tl.docEvents.filter((e) => e.docType === type && e.kind === 'uploaded').map((e) => t(e.at)).sort((a, b) => a - b);
  const firstAfter = (list: number[], at: number) => list.find((x) => x > at) ?? null;

  // Required paperwork: the rate con (the office gets it from the broker) and the POD (the driver scans it).
  const rc = uploads('rate_con');
  raw.push({ kind: 'missing_rate_con', open: t(tl.load.createdAt), close: rc[0] ?? null });
  const pod = uploads('pod');
  raw.push({ kind: 'missing_pod', open: D, close: pod[0] ?? null });

  // Rescans asked by the office: open until the next scan of that type (or the scan was accepted after all).
  for (const e of tl.docEvents.filter((x) => x.kind === 'rescan')) {
    const at = t(e.at);
    const accepted = tl.docEvents.filter((x) => x.docType === e.docType && x.kind === 'accepted' && t(x.at) > at).map((x) => t(x.at));
    const next = firstAfter(uploads(e.docType), at);
    const close = [next, accepted.length ? Math.min(...accepted) : null].filter((x): x is number => x !== null);
    raw.push({ kind: kindFromNote(e.note), open: at, close: close.length ? Math.min(...close) : null });
  }
  // The POD check found no signature: open until a new POD, the office accepting it, or a rescan (which takes over).
  for (const p of tl.pods.filter((x) => x.signed === false)) {
    const at = t(p.uploadedAt);
    const later = tl.docEvents.filter((x) => x.docType === 'pod' && t(x.at) > at && (x.kind === 'uploaded' || x.kind === 'accepted' || x.kind === 'rescan')).map((x) => t(x.at));
    raw.push({ kind: 'unsigned', open: at, close: later.length ? Math.min(...later) : null });
  }
  // Paperwork the office asked the driver for. A rate con or POD request before the first one came is "missing";
  // after it, the office wanted another page or a better copy.
  for (const r of tl.requests) {
    const at = t(r.createdAt);
    const close = r.closedAt ? t(r.closedAt) : null;
    for (const type of r.types) {
      if (type === 'rate_con' || type === 'pod') {
        const first = (type === 'pod' ? pod : rc)[0];
        if (first === undefined || first > at) continue;
        raw.push({ kind: /page|cut off/i.test(r.note ?? '') ? 'missing_page' : 'rescan', open: at, close });
      } else raw.push({ kind: 'missing_doc', open: at, close });
    }
  }
  // Extra charges the driver reported, waiting for the office to approve or reject.
  for (const x of tl.extras) {
    if (!x.decidedAt && x.status !== 'pending') continue; // decided before HaulBook kept the time
    raw.push({ kind: 'extras', open: t(x.reportedAt), close: x.decidedAt ? t(x.decidedAt) : null });
  }

  const who = (k: BlockerKind) => (WAITS[k] === 'driver' ? tl.load.driverName || 'Driver' : 'Office');
  const blockers: Blocker[] = [];
  let completeAt = D;
  let stillOpen = false;
  for (const b of raw) {
    const open = Math.max(b.open, D);
    const close = b.close === null ? end : Math.min(b.close, end);
    if (b.close === null && !billedAt) stillOpen = true;
    if (close <= open) continue;
    completeAt = Math.max(completeAt, close);
    blockers.push({ kind: b.kind, label: BLOCKER_LABELS[b.kind], waitingOn: WAITS[b.kind], who: who(b.kind), openedAt: iso(open), closedAt: b.close === null && !billedAt ? null : iso(close), hours: r1((close - open) / H) });
  }
  const paperworkCompleteAt = stillOpen ? null : iso(completeAt);
  if (paperworkCompleteAt) {
    const close = billedAt ? t(billedAt) : now;
    if (close > completeAt) blockers.push({ kind: 'ready_not_billed', label: BLOCKER_LABELS.ready_not_billed, waitingOn: 'office', who: 'Office', openedAt: paperworkCompleteAt, closedAt: billedAt, hours: r1((close - completeAt) / H) });
  }
  blockers.sort((a, b) => a.openedAt.localeCompare(b.openedAt));
  const sum = (w: WaitingOn) => r1(blockers.filter((b) => b.waitingOn === w).reduce((s, b) => s + b.hours, 0));
  return {
    loadId: tl.load.id, loadNumber: tl.load.loadNumber, brokerId: tl.load.brokerId, broker: tl.load.brokerName, driverId: tl.load.driverId, driver: tl.load.driverName,
    invoiceNumber: tl.invoice?.number ?? null,
    deliveredAt: tl.load.deliveredAt, deliveredEstimated: !!tl.load.deliveredEstimated, paperworkCompleteAt,
    exportedAt: tl.invoice?.exportedAt ?? null, submittedAt: tl.invoice?.sentAt ?? null, billedAt,
    fundedAt: tl.invoice?.fundedAt ?? null, paidAt: tl.invoice?.paidAt ?? null,
    daysToBill: billedAt ? r1(Math.max(0, t(billedAt) - D) / 864e5) : null,
    sameDay: false, // set by summarize (needs the company's time zone)
    // Held: something beyond the normal POD scan held it up, or the POD itself took over a day.
    held: blockers.some((b) => (b.kind !== 'ready_not_billed' && b.kind !== 'missing_pod') || (b.kind === 'missing_pod' && b.hours > 24)),
    driverHours: sum('driver'), officeHours: sum('office'), blockers,
  };
}

export function median(xs: number[]) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return r1(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
}

export interface Stats { loads: number; billed: number; medianDays: number | null; sameDayPct: number | null; driverHours: number; officeHours: number }
/** Billed same day: billed on the delivery's calendar day. Loads delivered today and not billed yet don't count either way. */
export function stats(list: LoadLag[], tz: string, now: number): Stats {
  const today = localDay(now, tz);
  const billed = list.filter((l) => l.billedAt);
  const counted = list.filter((l) => l.billedAt || localDay(l.deliveredAt, tz) < today);
  return {
    loads: list.length,
    billed: billed.length,
    medianDays: median(billed.map((l) => l.daysToBill!)),
    sameDayPct: counted.length ? Math.round((counted.filter((l) => l.sameDay).length / counted.length) * 100) : null,
    driverHours: r1(list.reduce((s, l) => s + l.driverHours, 0)),
    officeHours: r1(list.reduce((s, l) => s + l.officeHours, 0)),
  };
}

export type Period = 'this_month' | 'last_month' | '30d' | '90d';
export const monthOf = (at: string | number, tz: string) => localDay(at, tz).slice(0, 7);
export const prevMonth = (ym: string) => { const [y, m] = ym.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };
export function inPeriod(l: LoadLag, p: Period, tz: string, now: number) {
  if (p === 'this_month') return monthOf(l.deliveredAt, tz) === monthOf(now, tz);
  if (p === 'last_month') return monthOf(l.deliveredAt, tz) === prevMonth(monthOf(now, tz));
  return t(l.deliveredAt) > now - (p === '30d' ? 30 : 90) * 864e5;
}

export function summarize(all: LoadLag[], tz: string, now: number, period: Period = 'this_month') {
  for (const l of all) l.sameDay = !!l.billedAt && localDay(l.billedAt, tz) === localDay(l.deliveredAt, tz);
  const list = all.filter((l) => inPeriod(l, period, tz, now)).sort((a, b) => b.deliveredAt.localeCompare(a.deliveredAt));
  const thisMonth = stats(all.filter((l) => inPeriod(l, 'this_month', tz, now)), tz, now);
  const lastMonth = stats(all.filter((l) => inPeriod(l, 'last_month', tz, now)), tz, now);
  const byKind = new Map<BlockerKind, { kind: BlockerKind; label: string; waitingOn: WaitingOn; loads: number; open: number; hours: number }>();
  const seen = new Set<string>();
  for (const l of list) for (const b of l.blockers) {
    const k = byKind.get(b.kind) ?? { kind: b.kind, label: b.label, waitingOn: b.waitingOn, loads: 0, open: 0, hours: 0 };
    if (!seen.has(`${b.kind}|${l.loadId}`)) { seen.add(`${b.kind}|${l.loadId}`); k.loads++; }
    if (!b.closedAt) k.open++;
    k.hours = r1(k.hours + b.hours);
    byKind.set(b.kind, k);
  }
  const group = (key: (l: LoadLag) => string, name: (l: LoadLag) => string) => {
    const g = new Map<string, LoadLag[]>();
    for (const l of list) g.set(key(l), [...(g.get(key(l)) ?? []), l]);
    return [...g.entries()].map(([k, ls]) => {
      const s = stats(ls, tz, now);
      const hours = new Map<BlockerKind, number>();
      for (const l of ls) for (const b of l.blockers) if (b.kind !== 'ready_not_billed') hours.set(b.kind, (hours.get(b.kind) ?? 0) + b.hours);
      // Under a tenth of an hour is not a blocker worth naming ("most: missing POD, 0 h" read as a contradiction).
      const top = [...hours.entries()].filter(([, h]) => h >= 0.1).sort((a, b) => b[1] - a[1])[0];
      return { id: k, name: name(ls[0]), ...s, topBlocker: top ? { kind: top[0], label: BLOCKER_LABELS[top[0]], hours: r1(top[1]) } : null };
    }).sort((a, b) => b.loads - a.loads || a.name.localeCompare(b.name));
  };
  const clean = list.filter((l) => l.billedAt && !l.held), held = list.filter((l) => l.billedAt && l.held);
  const avg = (ls: LoadLag[], f: (l: LoadLag) => number) => (ls.length ? r1(ls.reduce((s, l) => s + f(l), 0) / ls.length) : null);
  return {
    period,
    current: stats(list, tz, now),
    thisMonth, lastMonth,
    /** The pilot question: a clean load vs a held load, office time vs waiting time (averages per billed load). */
    clean: { loads: clean.length, medianDays: median(clean.map((l) => l.daysToBill!)), officeHours: avg(clean, (l) => l.officeHours), driverHours: avg(clean, (l) => l.driverHours) },
    held: { loads: held.length, medianDays: median(held.map((l) => l.daysToBill!)), officeHours: avg(held, (l) => l.officeHours), driverHours: avg(held, (l) => l.driverHours) },
    topBlockers: [...byKind.values()].filter((b) => b.kind !== 'ready_not_billed' && b.hours >= 0.1).sort((a, b) => b.hours - a.hours),
    readyNotBilled: byKind.get('ready_not_billed') ?? null,
    byBroker: group((l) => l.brokerId ?? '-', (l) => l.broker || 'No broker'),
    byDriver: group((l) => l.driverId ?? '-', (l) => l.driver || 'No driver'),
    loads: list,
  };
}

// ---------------------------------------------------------------- database

const isoOf = (v: any) => (v ? new Date(v).toISOString() : null);

/** Delivered loads since `since`, with everything loadLag needs. Loads marked delivered without a time use the delivery appointment. */
export async function loadTimelines(companyId: string, since: number, until: number): Promise<Timeline[]> {
  const loads = await sql`select l.id, l."loadNumber", l."brokerId", coalesce(b.name, '') as "brokerName", l."driverId", coalesce(u.name, '') as "driverName",
      l."createdAt", coalesce(l."deliveredAt", l."deliveryAt") as "deliveredAt", l."deliveredAt" is null as "deliveredEstimated"
    from loads l left join brokers b on b.id = l."brokerId" left join users u on u.id = l."driverId"
    where l."companyId" = ${companyId} and l.status in ('delivered', 'invoiced', 'paid')
      and coalesce(l."deliveredAt", l."deliveryAt") >= ${iso(since)} and coalesce(l."deliveredAt", l."deliveryAt") <= ${iso(until)}`;
  if (!loads.length) return [];
  const ids = loads.map((l: any) => l.id as string);
  const [invoices, events, pods, extras, requests] = await Promise.all([
    sql`select distinct on ("loadId") "loadId", number, "exportedAt", "sentAt", "fundedAt", "paidAt" from invoices
      where "loadId" in ${sql(ids)} and status not in ('draft', 'void') order by "loadId", "createdAt" desc`,
    sql`select "loadId", "docType", kind, at, note from doc_events where "loadId" in ${sql(ids)} order by at`,
    sql`select "loadId", "uploadedAt", "check" from documents where "loadId" in ${sql(ids)} and type = 'pod'`,
    sql`select "loadId", type, "reportedAt", "decidedAt", status from accessorials where "loadId" in ${sql(ids)}`,
    sql`select "loadId", types, "createdAt", "closedAt", note from paperwork_requests where "loadId" in ${sql(ids)}`,
  ]);
  const by = <T>(list: any[], f: (x: any) => T) => {
    const m = new Map<string, T[]>();
    for (const x of list) m.set(x.loadId, [...(m.get(x.loadId) ?? []), f(x)]);
    return m;
  };
  const inv = new Map(invoices.map((i: any) => [i.loadId, { number: i.number, exportedAt: isoOf(i.exportedAt), sentAt: isoOf(i.sentAt), fundedAt: isoOf(i.fundedAt), paidAt: isoOf(i.paidAt) }]));
  const ev = by(events, (e) => ({ docType: e.docType, kind: e.kind, at: isoOf(e.at)!, note: e.note }));
  const pd = by(pods, (p) => {
    const c = typeof p.check === 'string' ? JSON.parse(p.check) : p.check;
    return { uploadedAt: isoOf(p.uploadedAt)!, signed: c && typeof c.signed === 'boolean' ? c.signed : null };
  });
  const ex = by(extras, (x) => ({ type: x.type, reportedAt: isoOf(x.reportedAt)!, decidedAt: isoOf(x.decidedAt), status: x.status }));
  const rq = by(requests, (r) => ({ types: (typeof r.types === 'string' ? JSON.parse(r.types) : r.types) ?? [], createdAt: isoOf(r.createdAt)!, closedAt: isoOf(r.closedAt), note: r.note }));
  return loads.map((l: any) => ({
    load: { id: l.id, loadNumber: l.loadNumber, brokerId: l.brokerId, brokerName: l.brokerName, driverId: l.driverId, driverName: l.driverName, createdAt: isoOf(l.createdAt)!, deliveredAt: isoOf(l.deliveredAt)!, deliveredEstimated: l.deliveredEstimated },
    invoice: inv.get(l.id) ?? null,
    docEvents: ev.get(l.id) ?? [], pods: pd.get(l.id) ?? [], extras: ex.get(l.id) ?? [], requests: rq.get(l.id) ?? [],
  }));
}

async function tzOf(companyId: string) {
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  let s = c?.settings;
  for (let i = 0; i < 3 && typeof s === 'string'; i++) s = JSON.parse(s);
  return (s?.timeZone as string) || 'America/Chicago';
}

const PERIODS = new Set<Period>(['this_month', 'last_month', '30d', '90d']);
/** asOf: report as of another moment (a past month, or a fixed clock in tests). */
export async function report(companyId: string, q: { period?: string; asOf?: string }) {
  const now = q.asOf && !Number.isNaN(Date.parse(q.asOf)) ? Date.parse(q.asOf) : Date.now();
  const period = PERIODS.has(q.period as Period) ? (q.period as Period) : 'this_month';
  const tz = await tzOf(companyId);
  const all = (await loadTimelines(companyId, now - 100 * 864e5, now)).map((tl) => loadLag(tl, now));
  return { asOf: iso(now), timeZone: tz, ...summarize(all, tz, now, period) };
}

/** Today: "Billed same day: 64% · median 0.8 days" over the last 30 days, plus factor problems and emailed statements. */
export async function today(companyId: string, asOf?: string) {
  const r = await report(companyId, { period: '30d', asOf });
  return {
    billing: { ...r.current, line: r.current.billed ? `Billed same day: ${r.current.sameDayPct ?? 0}% · median ${r.current.medianDays} day${r.current.medianDays === 1 ? '' : 's'}` : null },
    factorProblems: await factor.problems(companyId),
    pendingStatements: await factor.pendingCount(companyId),
  };
}

const day = (v: string | null, tz: string) => (v ? `${localDay(v, tz)} ${new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date(v))}` : '');

export function reportCsv(r: Awaited<ReturnType<typeof report>>, kind: 'loads' | 'blockers') {
  const tz = r.timeZone;
  if (kind === 'blockers')
    return toCsv([
      ['load', 'broker', 'driver', 'blocker', 'waiting_on', 'who', 'opened', 'closed', 'hours'],
      ...r.loads.flatMap((l) => l.blockers.map((b) => [l.loadNumber, l.broker, l.driver, b.label, b.waitingOn, b.who, day(b.openedAt, tz), b.closedAt ? day(b.closedAt, tz) : 'open', b.hours])),
    ]);
  return toCsv([
    ['load', 'invoice', 'broker', 'driver', 'delivered', 'paperwork_complete', 'exported', 'submitted', 'funded', 'paid', 'days_to_bill', 'billed_same_day', 'held', 'driver_hours', 'office_hours', 'blockers'],
    ...r.loads.map((l) => [
      l.loadNumber, l.invoiceNumber ?? '', l.broker, l.driver, day(l.deliveredAt, tz) + (l.deliveredEstimated ? ' (appointment)' : ''), day(l.paperworkCompleteAt, tz), day(l.exportedAt, tz), day(l.submittedAt, tz),
      day(l.fundedAt, tz), day(l.paidAt, tz), l.daysToBill ?? '', l.billedAt ? (l.sameDay ? 'yes' : 'no') : '', l.held ? 'yes' : 'no', l.driverHours, l.officeHours,
      l.blockers.map((b) => `${b.label} ${b.hours}h (${b.waitingOn})`).join('; '),
    ]),
  ]);
}

export function registerBillingLag(app: Hono<Env>) {
  app.get('/reports/billing-speed', officeOnly, async (c) => c.json(await report(c.get('session').companyId, { period: c.req.query('period'), asOf: c.req.query('asOf') })));
  app.get('/reports/billing-speed.csv', officeOnly, async (c) => {
    const r = await report(c.get('session').companyId, { period: c.req.query('period'), asOf: c.req.query('asOf') });
    const kind = c.req.query('rows') === 'blockers' ? 'blockers' : 'loads';
    return new Response(reportCsv(r, kind), {
      headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="billing-speed-${r.period}-${kind}.csv"` },
    });
  });
  app.get('/reports/billing-speed/today', officeOnly, async (c) => c.json(await today(c.get('session').companyId, c.req.query('asOf'))));
}
