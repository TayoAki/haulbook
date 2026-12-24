// Telling the broker about detention. Brokers often pay detention only if they were told in time ("notify us within
// 30 minutes of arrival", "before free time ends"). For each stop the truck reached, HaulBook keeps one notice:
// when it arrived (GPS visit, ELD stop event or the driver's report), when free time ends under the broker's terms
// (detention-terms.ts) and when the broker's notice is due. The cron (free-time-alerts) raises the office alert as the
// free time or the notice deadline comes up; the office opens "Notify broker", reviews a pre-written email and sends
// it with mail.send. Nothing is ever sent automatically. Who sent it and when stays on the notice (shown on the load,
// and as "Broker notified at ..." on the detention record page of the packet).
//   PUT  /brokers/:id/detention-terms     the broker's terms (null clears them) and "all POD pages required"
//   GET  /loads/:id/detention             the rule in force for the load, and its notices with the draft email
//   GET  /detention-notices               open office alerts (Today)
//   POST /detention-notices/:id/send      send the reviewed email (office)
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { id, json, row, rows, sql } from './db';
import { has } from './env';
import { escapeHtml } from './outbound';
import * as mail from './mail';
import { notify } from './push';
import { gpsState, visitsOfLoad } from './gps';
import { DOC_REQ_LABELS, TermsError, cleanTerms, ruleForLoad, termsLine, type DetentionRule } from './detention-terms';

const H = 36e5, M = 6e4;
type From = 'gps' | 'eld' | 'driver';
interface Arrival { stopKey: string; place: string; city: string; arrivedAt: string; departedAt: string | null; from: From }

async function settingsOf(companyId: string) {
  const [c] = await sql`select settings from companies where id = ${companyId}`;
  return ((typeof c?.settings === 'string' ? JSON.parse(c.settings) : c?.settings) ?? {}) as any;
}

/** Stop keys as plan 07 names them: pickup, s0, s1, ..., delivery. */
function stopsOf(load: any) {
  const extra: any[] = Array.isArray(load.stops) ? load.stops : [];
  return [
    { stopKey: 'pickup', city: String(load.pickupCity ?? ''), at: load.pickupAt as string | undefined, label: 'Pickup' },
    ...extra.map((s, i) => ({ stopKey: `s${i}`, city: String(s.city ?? ''), at: s.at as string | undefined, label: s.type === 'delivery' ? 'Extra drop' : 'Extra pickup' })),
    { stopKey: 'delivery', city: String(load.deliveryCity ?? ''), at: load.deliveryAt as string | undefined, label: 'Delivery' },
  ];
}
const keyForIndex = (load: any, i: number) => { const s = stopsOf(load); return i <= 0 ? 'pickup' : i >= s.length - 1 ? 'delivery' : `s${i - 1}`; };

/** Every stop the truck reached, best source first: GPS visit, then ELD, then the driver's detention report. */
export async function arrivals(companyId: string, load: any, settings: any): Promise<Arrival[]> {
  const out = new Map<string, Arrival>();
  const stops = stopsOf(load);
  const cityOf = (k: string) => stops.find((s) => s.stopKey === k)?.city ?? '';
  try {
    const { stops: places, visits } = await visitsOfLoad(companyId, load, settings);
    for (const v of visits) {
      if (!v.arrivedAt || out.has(v.stopKey)) continue;
      const p = places.find((x) => x.stopKey === v.stopKey);
      out.set(v.stopKey, { stopKey: v.stopKey, place: p?.name || p?.city || cityOf(v.stopKey), city: p?.city ?? cityOf(v.stopKey), arrivedAt: v.arrivedAt, departedAt: v.departedAt ?? null, from: 'gps' });
    }
  } catch (e) {
    console.error('detention notices: GPS visits failed', e);
  }
  const eld = rows<any>(await sql`select "stopIndex", kind, at from stop_events where "loadId" = ${load.id} and source = 'eld' order by at`);
  for (const e of eld.filter((x) => x.kind === 'arrive')) {
    const k = keyForIndex(load, Number(e.stopIndex));
    if (out.has(k)) continue;
    const dep = eld.find((x) => x.kind === 'depart' && Number(x.stopIndex) === Number(e.stopIndex));
    out.set(k, { stopKey: k, place: cityOf(k), city: cityOf(k), arrivedAt: e.at, departedAt: dep?.at ?? null, from: 'eld' });
  }
  const reported = rows<any>(await sql`select "arrivedAt", "departedAt", "stopCity" from accessorials where "loadId" = ${load.id} and type = 'detention'
    and coalesce(source, '') <> 'eld' and "arrivedAt" is not null order by "reportedAt"`);
  for (const a of reported) {
    const k = a.stopCity ? stops.find((s) => s.city.toLowerCase() === String(a.stopCity).toLowerCase())?.stopKey ?? 'delivery' : 'delivery';
    if (out.has(k)) continue;
    out.set(k, { stopKey: k, place: cityOf(k), city: cityOf(k), arrivedAt: a.arrivedAt, departedAt: a.departedAt ?? null, from: 'driver' });
  }
  return [...out.values()];
}

/** When free time ends and when the broker wants the notice, under the rule in force. */
export function timing(arrivedAt: string, rule: DetentionRule) {
  const arrived = Date.parse(arrivedAt);
  const freeEnds = arrived + rule.freeHours * H;
  const t = rule.terms;
  const due = t && t.noticeMinutes !== null ? (t.noticeFrom === 'arrival' ? arrived + t.noticeMinutes * M : freeEnds - t.noticeMinutes * M) : null;
  // The office hears 30 minutes before free time ends, or 30 minutes before the broker's deadline if that is sooner.
  const alertAt = Math.min(freeEnds - 30 * M, due !== null ? due - 30 * M : Infinity);
  return { freeEndsAt: new Date(freeEnds).toISOString(), dueAt: due !== null ? new Date(due).toISOString() : null, alertAt };
}

/** Keep one notice row per stop reached. Times follow the best source until the notice is sent. */
export async function syncLoad(companyId: string, load: any, settings?: any) {
  const s = settings ?? (await settingsOf(companyId));
  const rule = await ruleForLoad(load, s);
  for (const a of await arrivals(companyId, load, s)) {
    const t = timing(a.arrivedAt, rule);
    await sql`insert into detention_notices (id, "companyId", "loadId", "stopKey", place, "arrivedAt", "arrivedFrom", "freeEndsAt", "dueAt")
      values (${id('dn')}, ${companyId}, ${load.id}, ${a.stopKey}, ${a.place}, ${a.arrivedAt}, ${a.from}, ${t.freeEndsAt}, ${t.dueAt})
      on conflict ("loadId", "stopKey") do update set place = excluded.place, "arrivedAt" = excluded."arrivedAt", "arrivedFrom" = excluded."arrivedFrom",
        "freeEndsAt" = excluded."freeEndsAt", "dueAt" = excluded."dueAt"
      where detention_notices."sentAt" is null`;
  }
  return { rule, arrivals: await arrivals(companyId, load, s) };
}

// ---------------------------------------------------------------- the email

function when(iso: string | null | undefined, tz: string) {
  if (!iso) return 'not set';
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: tz, timeZoneName: 'short' });
}
/** "In and out times" -> "in and out times", but "GPS or ELD" stays. */
const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const FROM: Record<From, string> = { gps: "GPS on the driver's phone", eld: "the truck's ELD", driver: "the driver's report" };

export interface Draft { to: string[]; subject: string; text: string }
/** A notice goes to a few people at the broker, and is a short message. */
const MAX_TO = 5, MAX_BODY = 5000;

/** The pre-written email: load #, facility, arrival (and its source), appointment, free time end, the rate per terms. */
export function draftEmail(n: any, ctx: { load: any; broker: any; rule: DetentionRule; company: { name: string; mcNumber?: string }; senderName?: string; tz: string; departedAt?: string | null }): Draft {
  const { load, broker, rule, company, tz } = ctx;
  const stop = stopsOf(load).find((s) => s.stopKey === n.stopKey);
  const t = rule.terms;
  const to = [t?.noticeEmail || broker?.email || ''].filter(Boolean);
  const rate = `${money(rule.customerRate)}/hour after ${rule.freeHours} ${rule.freeHours === 1 ? 'hour' : 'hours'} free${rule.incrementMinutes !== 15 ? `, billed in ${rule.incrementMinutes}-minute steps` : ''}${rule.maxAmount ? `, up to ${money(rule.maxAmount)}` : ''}`;
  const lines = [
    `Hello ${t?.noticeTo || broker?.name || 'team'},`,
    '',
    `${company.name}${company.mcNumber ? ` (${company.mcNumber})` : ''} here with a detention notice for load #${load.loadNumber}.`,
    '',
    `Facility: ${n.place}${stop && stop.city && stop.city !== n.place ? `, ${stop.city}` : ''} (${stop?.label ?? 'Stop'})`,
    `Arrived: ${when(n.arrivedAt, tz)} (from ${FROM[n.arrivedFrom as From] ?? 'the driver'})`,
    `Appointment: ${when(stop?.at, tz)}`,
    `Free time ends: ${when(n.freeEndsAt, tz)}`,
    `Detention rate${rule.source === 'broker' ? ' per your terms' : ''}: ${rate}`,
    ctx.departedAt ? `Departed: ${when(ctx.departedAt, tz)}` : 'The truck is still on site.',
    '',
    `Please confirm detention is approved for this stop.${t?.docs?.length ? ` We will send ${t.docs.map((d) => lowerFirst(DOC_REQ_LABELS[d] ?? '')).filter(Boolean).join(', ')} with the invoice.` : ''}`,
    '',
    'Thank you,',
    ctx.senderName || company.name,
    company.name,
  ];
  return { to, subject: `Detention notice: load #${load.loadNumber} at ${n.place}`, text: lines.join('\n') };
}

const textToHtml = (t: string) => `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${t.split('\n').map((l) => (l ? escapeHtml(l) : '&nbsp;')).join('<br>')}</div>`;

async function context(companyId: string, loadId: string, userId?: string) {
  const [l] = await sql`select * from loads where id = ${loadId} and "companyId" = ${companyId}`;
  if (!l) return null;
  const load = row<any>(l);
  const [co] = await sql`select name, "mcNumber", settings from companies where id = ${companyId}`;
  const settings = (typeof co.settings === 'string' ? JSON.parse(co.settings) : co.settings) ?? {};
  const [b] = load.brokerId ? await sql`select * from brokers where id = ${load.brokerId}` : [];
  const [u] = userId ? await sql`select name from users where id = ${userId}` : [];
  return { load, settings, broker: b ? row<any>(b) : null, company: { name: co.name as string, mcNumber: co.mcNumber as string }, senderName: u?.name as string | undefined, tz: settings.timeZone || 'America/Chicago' };
}

function noticeOut(n: any, draft?: Draft, extra: Record<string, unknown> = {}) {
  const o = row<any>(n);
  return {
    id: o.id, loadId: o.loadId, stopKey: o.stopKey, place: o.place, arrivedAt: o.arrivedAt, arrivedFrom: o.arrivedFrom, freeEndsAt: o.freeEndsAt, dueAt: o.dueAt ?? null,
    alertedAt: o.alertedAt ?? null, sentAt: o.sentAt ?? null, sentByName: o.sentByName ?? null, sentTo: o.sentTo ?? null, subject: o.subject ?? null, message: o.message ?? null,
    ...(draft ? { draft } : {}), ...extra,
  };
}

/** For the packet: the notice for a stop (by stop key, or by city for a driver's report). */
export async function noticeForStop(loadId: string, stopKey?: string | null) {
  if (!stopKey) return null;
  const [n] = await sql`select "sentAt", "sentTo", "sentByName" from detention_notices where "loadId" = ${loadId} and "stopKey" = ${stopKey} and "sentAt" is not null`;
  return n ? row<{ sentAt: string; sentTo: string[]; sentByName?: string }>(n) : null;
}

// ---------------------------------------------------------------- cron: the office alert

/** Run with the "free-time-alerts" cron (every 5 minutes): raise the office alert for stops coming up on free time or notice. */
export async function job(now = new Date()) {
  const loads = rows<any>(await sql`select l.* from loads l where l.status in ('booked', 'in_transit', 'delivered') and (
      exists (select 1 from location_events e where e."loadId" = l.id and e.kind <> 'fix' and e.at > now() - interval '24 hours')
      or exists (select 1 from stop_events s where s."loadId" = l.id and s.source = 'eld' and s.kind = 'arrive' and s.at > now() - interval '24 hours'))`);
  let alerted = 0;
  for (const load of loads) {
    const settings = await settingsOf(load.companyId);
    const gpsOn = (await gpsState(load.companyId, settings)).on;
    const rule = await ruleForLoad(load, settings);
    for (const a of await arrivals(load.companyId, load, settings)) {
      if (a.departedAt || a.from === 'driver' || (a.from === 'gps' && !gpsOn)) continue;
      const t = timing(a.arrivedAt, rule);
      const last = Math.max(Date.parse(t.freeEndsAt), t.dueAt ? Date.parse(t.dueAt) : 0);
      if (now.getTime() < t.alertAt || now.getTime() > last + 2 * H) continue;
      await syncLoad(load.companyId, load, settings);
      const [n] = await sql`update detention_notices set "alertedAt" = ${now.toISOString()} where "loadId" = ${load.id} and "stopKey" = ${a.stopKey} and "alertedAt" is null and "sentAt" is null returning id`;
      if (!n) continue;
      alerted++;
      const tz = settings.timeZone || 'America/Chicago';
      const clock = (iso: string) => new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
      // GPS visits get their "free time ends in 30 min" push from gps.freeTimeAlerts; ELD arrivals get it here.
      if (a.from === 'eld' && now.getTime() >= Date.parse(t.freeEndsAt) - 30 * M && now.getTime() < Date.parse(t.freeEndsAt)) {
        const [claimed] = await sql`insert into visit_alerts ("visitKey", kind, "companyId") values (${`eld:${load.id}:${a.stopKey}`}, 'free_time_ending', ${load.companyId}) on conflict do nothing returning kind`;
        if (claimed) notify(load.companyId, { kind: 'free_time_ending', loadId: load.id, place: a.place, time: clock(t.freeEndsAt) });
      }
      // The broker's deadline comes before the free-time warning: say so.
      if (t.dueAt && Date.parse(t.dueAt) < Date.parse(t.freeEndsAt) - 30 * M) notify(load.companyId, { kind: 'detention_notice_due', loadId: load.id, place: a.place, time: clock(t.dueAt) });
    }
  }
  return { checked: loads.length, alerted };
}

// ---------------------------------------------------------------- HTTP

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function registerDetention(app: Hono<Env>) {
  app.put('/brokers/:id/detention-terms', officeOnly, async (c) => {
    const s = c.get('session');
    const b = await c.req.json<any>().catch(() => ({}));
    const [cur] = await sql`select id from brokers where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
    if (!cur) return c.json({ error: 'Not found' }, 404);
    const patch: Record<string, unknown> = {};
    if ('terms' in b) {
      try { patch.detentionTerms = cleanTerms(b.terms); } catch (e) { if (e instanceof TermsError) return c.json({ error: e.message }, 422); throw e; }
    }
    if ('podAllPages' in b) patch.podAllPages = b.podAllPages === true;
    if (!Object.keys(patch).length) return c.json({ error: 'Nothing to change' }, 422);
    if ('detentionTerms' in patch) await sql`update brokers set "detentionTerms" = ${patch.detentionTerms ? json(patch.detentionTerms) : null}::jsonb where id = ${cur.id}`;
    if ('podAllPages' in patch) {
      await sql`update brokers set "podAllPages" = ${patch.podAllPages as boolean} where id = ${cur.id}`;
      // Open loads' POD checks follow the new rule.
      const { refreshRequirement } = await import('./pagecheck');
      for (const l of await sql`select id from loads where "brokerId" = ${cur.id} and status in ('booked', 'in_transit', 'delivered')`) await refreshRequirement(l.id);
    }
    const [saved] = await sql`select * from brokers where id = ${cur.id}`;
    const { brokerOut } = await import('./brokers');
    const [co] = await sql`select settings from companies where id = ${s.companyId}`;
    return c.json(brokerOut(saved, typeof co.settings === 'string' ? JSON.parse(co.settings) : co.settings));
  });

  app.get('/loads/:id/detention', officeOnly, async (c) => {
    const s = c.get('session');
    const ctx = await context(s.companyId, c.req.param('id')!, s.userId);
    if (!ctx) return c.json({ error: 'Load not found' }, 404);
    const { rule, arrivals: arr } = await syncLoad(s.companyId, ctx.load, ctx.settings);
    const list = await sql`select * from detention_notices where "loadId" = ${ctx.load.id} order by "arrivedAt"`;
    return c.json({
      rule: { source: rule.source, freeHours: rule.freeHours, rate: rule.customerRate, driverRate: rule.driverRate, incrementMinutes: rule.incrementMinutes, maxAmount: rule.maxAmount, brokerName: rule.brokerName ?? null },
      terms: rule.terms, termsLine: rule.terms ? termsLine(rule.terms) : null,
      email: has.email(),
      notices: list.map((n: any) => {
        const dep = arr.find((a) => a.stopKey === n.stopKey)?.departedAt ?? null;
        return noticeOut(n, n.sentAt ? undefined : draftEmail(row(n), { ...ctx, rule, departedAt: dep }), { departedAt: dep });
      }),
    });
  });

  /** Today: alerts raised by the cron and not sent yet (last 2 days). */
  app.get('/detention-notices', officeOnly, async (c) => {
    const s = c.get('session');
    const list = await sql`select n.*, l."loadNumber" from detention_notices n join loads l on l.id = n."loadId"
      where n."companyId" = ${s.companyId} and n."alertedAt" is not null and n."sentAt" is null and n."alertedAt" > now() - interval '2 days' order by coalesce(n."dueAt", n."freeEndsAt")`;
    return c.json(list.map((n: any) => noticeOut(n, undefined, { loadNumber: n.loadNumber })));
  });

  app.post('/detention-notices/:id/send', officeOnly, async (c) => {
    const s = c.get('session');
    const b = await c.req.json<{ to?: string[] | string; subject?: string; body?: string; again?: boolean }>().catch(() => ({}) as any);
    const [n] = await sql`select * from detention_notices where id = ${c.req.param('id')} and "companyId" = ${s.companyId}`;
    if (!n) return c.json({ error: 'Not found' }, 404);
    if (n.sentAt && !b.again) return c.json({ error: `The broker was already notified (${new Date(n.sentAt).toISOString()}).` }, 409);
    if (!has.email()) return c.json({ error: 'Email sending isn\'t turned on yet. Copy the message and send it from your own email.' }, 501);
    const ctx = (await context(s.companyId, n.loadId, s.userId))!;
    const rule = await ruleForLoad(ctx.load, ctx.settings);
    const draft = draftEmail(row(n), { ...ctx, rule });
    const to = (b.to === undefined ? draft.to : Array.isArray(b.to) ? b.to : String(b.to).split(/[,;\s]+/)).map((x: unknown) => String(x).trim()).filter(Boolean);
    if (!to.length) return c.json({ error: "Add the broker's notice email (Brokers > Detention terms) or type one." }, 422);
    const badTo = to.find((x: string) => !EMAIL_RE.test(x));
    if (badTo) return c.json({ error: `${badTo} is not an email address.` }, 422);
    if (to.length > MAX_TO) return c.json({ error: `Send the notice to at most ${MAX_TO} addresses.` }, 422);
    // The subject is always HaulBook's own ("Detention notice: load #… at …"). The office edits the message, not the
    // subject line: with a free subject this route was a way to send any email to anyone from HaulBook's address.
    const subject = draft.subject;
    const text = (b.body ?? '').trim() || draft.text;
    if (text.length > MAX_BODY) return c.json({ error: `Keep the message under ${MAX_BODY} characters.` }, 422);
    const officeEmails: string[] = ctx.settings.officeEmails?.length ? ctx.settings.officeEmails : [];
    const [u] = await sql`select email from users where id = ${s.userId}`;
    const replyTo = officeEmails.length ? officeEmails : u?.email ? [u.email] : [];
    let sent: { id: string };
    try {
      sent = await mail.send({ to, subject, html: textToHtml(text), kind: 'notice', fromName: ctx.company.name, replyTo, companyId: s.companyId, idempotencyKey: mail.mailKey('detention-notice', n.id, to, subject, text) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
    const [done] = await sql`update detention_notices set "sentAt" = now(), "sentById" = ${s.userId}, "sentByName" = ${ctx.senderName ?? null}, "sentTo" = ${json(to)}::jsonb,
 subject = ${subject}, message = ${text}, "emailId" = ${sent.id} where id = ${n.id} returning *`;
    return c.json(noticeOut(done));
  });
}
