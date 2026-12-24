// Finished work (the Reports tab), search on every office screen, and one load's whole file with its paperwork
// however old it is (the app's own data only carries recent loads and documents).
// Registered from routes.ts with registerReports(app). Office only; every query is scoped to the caller's company.
import type { Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { accOut, docOut } from './data';
import { row, rows, sql } from './db';

const FALLBACK_TZ = 'America/Chicago';
const tzOk = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** What was typed, tidied: no leading "#", at most 60 characters. Fewer than two characters searches nothing. */
export function cleanQuery(raw: unknown) {
  const q = String(raw ?? '').trim().replace(/^#+\s*/, '').slice(0, 60).trim();
  return q.length >= 2 ? q : '';
}
/** Letters and digits only, lower case: "BW-10984", "bw 10984" and "bw10984" are the same number. */
export const numberKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
/** A LIKE pattern that finds the text anywhere, with LIKE's own wildcards (% and _) taken as plain characters. */
export const likeAnywhere = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export type GroupBy = 'driver' | 'month' | 'week' | 'broker';
const GROUPS: GroupBy[] = ['driver', 'month', 'week', 'broker'];

interface Filter {
  /** finished = delivered, invoiced or paid. all = every load (search). */
  scope: 'finished' | 'all';
  /** A driver's id, or "none" for loads nobody is on. Team loads count for both drivers. */
  driverId?: string;
  /** A broker's id, or "none". */
  brokerId?: string;
  /** YYYY-MM, in `tz`. */
  month?: string;
  /** YYYY-MM-DD of the week's Monday, in `tz`. */
  week?: string;
  q?: string;
  tz: string;
}

/** The pieces of a number a dispatcher might type: load number, pickup and delivery numbers, board reference, invoice number. Also broker name and cities. */
function matches(q: string) {
  const like = likeAnywhere(q);
  const key = numberKey(q);
  const n = key ? `%${key}%` : null;
  return sql`(l."pickupCity" ilike ${like} or l."deliveryCity" ilike ${like}
    or exists (select 1 from brokers mb where mb.id = l."brokerId" and mb.name ilike ${like})
    ${n ? sql`or regexp_replace(lower(l."loadNumber"), '[^a-z0-9]+', '', 'g') like ${n}
    or regexp_replace(lower(l."pickupNumber"), '[^a-z0-9]+', '', 'g') like ${n}
    or regexp_replace(lower(coalesce(l."deliveryNumber", '')), '[^a-z0-9]+', '', 'g') like ${n}
    or regexp_replace(lower(coalesce(l."sourceRef", '')), '[^a-z0-9]+', '', 'g') like ${n}
    or exists (select 1 from invoices mi where mi."loadId" = l.id and regexp_replace(lower(mi.number), '[^a-z0-9]+', '', 'g') like ${n})` : sql``})`;
}

/** Everything after "where" for the loads table as `l`. Always starts with the company. */
function where(companyId: string, f: Filter) {
  return sql`l."companyId" = ${companyId}
    ${f.scope === 'finished' ? sql`and l.status in ('delivered', 'invoiced', 'paid')` : sql``}
    ${f.driverId === 'none' ? sql`and l."driverId" is null and l."coDriverId" is null` : f.driverId ? sql`and (l."driverId" = ${f.driverId} or l."coDriverId" = ${f.driverId})` : sql``}
    ${f.brokerId === 'none' ? sql`and l."brokerId" is null` : f.brokerId ? sql`and l."brokerId" = ${f.brokerId}` : sql``}
    ${f.month ? sql`and date_trunc('month', l."pickupAt" at time zone ${f.tz}) = ${`${f.month}-01`}::timestamp` : sql``}
    ${f.week ? sql`and date_trunc('week', l."pickupAt" at time zone ${f.tz}) = ${f.week}::timestamp` : sql``}
    ${f.q ? sql`and ${matches(f.q)}` : sql``}`;
}

/** The load's invoice as it stands: the newest one that was not voided. */
const invoiceJoin = () => sql`left join lateral (select i.id, i.number, i.status, i.total, i."sentAt", i."paidAt" from invoices i
  where i."loadId" = l.id and i."companyId" = l."companyId" and i.status <> 'void' order by i."createdAt" desc limit 1) inv on true`;

const rowColumns = () => sql`l.id, l."loadNumber", l."pickupNumber", l.status, l."pickupAt", l."deliveryAt", l."deliveredAt", l."pickupCity", l."deliveryCity", l.rate::float8 as rate,
  l."brokerId", b.name as "brokerName", l."driverId", d.name as "driverName", l."coDriverId", cd.name as "coDriverName",
  inv.id as "invoiceId", inv.number as "invoiceNumber", inv.status as "invoiceStatus", inv.total::float8 as "invoiceTotal", inv."sentAt" as "invoiceSentAt", inv."paidAt" as "invoicePaidAt",
  (select coalesce(jsonb_object_agg(t.type, t.n), '{}'::jsonb) from (select dd.type, count(*)::int as n from documents dd where dd."loadId" = l.id and dd."companyId" = l."companyId" group by dd.type) t) as docs`;

const rowJoins = () => sql`left join brokers b on b.id = l."brokerId" left join users d on d.id = l."driverId" left join users cd on cd.id = l."coDriverId" ${invoiceJoin()}`;

/** One line of the list: the load, who hauled it and for whom, its invoice, and how many pages of each paper it has. */
function rowOut(r: Record<string, unknown>) {
  const { invoiceId, invoiceNumber, invoiceStatus, invoiceTotal, invoiceSentAt, invoicePaidAt, docs, ...rest } = row<any>(r);
  return {
    ...rest,
    docs: (typeof docs === 'string' ? JSON.parse(docs) : docs) ?? {},
    ...(invoiceId ? { invoice: { id: invoiceId, number: invoiceNumber, status: invoiceStatus, total: invoiceTotal, sentAt: invoiceSentAt, paidAt: invoicePaidAt } } : {}),
  };
}

const int = (v: unknown, fallback: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
};

/** Filters from the query string. A value that isn't what it should be is an error message, never a guess. */
async function filterOf(c: any, companyId: string, scope: Filter['scope']): Promise<Filter | string> {
  const get = (k: string) => (c.req.query(k) ?? '').trim();
  const idOk = (v: string) => v.length <= 80;
  const f: Filter = { scope, tz: FALLBACK_TZ };
  const tz = get('tz');
  if (tz && tz.length <= 64 && tzOk(tz)) f.tz = tz;
  else {
    const [co] = await sql`select settings->>'timeZone' as tz from companies where id = ${companyId}`;
    if (co?.tz && tzOk(co.tz)) f.tz = co.tz;
  }
  const driverId = get('driverId'), brokerId = get('brokerId'), month = get('month'), week = get('week');
  if (driverId) { if (!idOk(driverId)) return 'Unknown driver.'; f.driverId = driverId; }
  if (brokerId) { if (!idOk(brokerId)) return 'Unknown broker.'; f.brokerId = brokerId; }
  if (month) { if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return 'A month looks like 2026-12.'; f.month = month; }
  if (week) { if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || Number.isNaN(Date.parse(`${week}T00:00:00Z`))) return 'A week is the date of its Monday, like 2026-12-21.'; f.week = week; }
  const q = cleanQuery(c.req.query('q'));
  if (q) f.q = q;
  return f;
}

export function registerReports(app: Hono<Env>) {
  /** Search from any office screen: loads by load number, invoice number, pickup or delivery number, broker or city. Best match first. */
  app.get('/search', officeOnly, async (c) => {
    const s = c.get('session');
    const q = cleanQuery(c.req.query('q'));
    const limit = int(c.req.query('limit'), 20, 1, 50);
    if (!q) return c.json({ q: '', total: 0, loads: [] });
    const f: Filter = { scope: 'all', q, tz: FALLBACK_TZ };
    const key = numberKey(q);
    const [{ n }] = await sql`select count(*)::int as n from loads l where ${where(s.companyId, f)}`;
    // The number itself first (a load number or an invoice number), then numbers that start or end with it, then the rest; newest first within each.
    const rank = key
      ? sql`case
          when regexp_replace(lower(l."loadNumber"), '[^a-z0-9]+', '', 'g') = ${key} then 0
          when exists (select 1 from invoices ri where ri."loadId" = l.id and regexp_replace(lower(ri.number), '[^a-z0-9]+', '', 'g') = ${key}) then 0
          when regexp_replace(lower(l."loadNumber"), '[^a-z0-9]+', '', 'g') like ${`${key}%`} then 1
          when exists (select 1 from invoices ri where ri."loadId" = l.id and regexp_replace(lower(ri.number), '[^a-z0-9]+', '', 'g') like ${`%${key}`}) then 1
          else 2 end`
      : sql`2`;
    const list = await sql`select ${rowColumns()} from loads l ${rowJoins()} where ${where(s.companyId, f)} order by ${rank}, l."pickupAt" desc, l.id limit ${limit}`;
    return c.json({ q, total: n, loads: list.map(rowOut) });
  });

  /** Finished loads in folders: by driver, month, week or broker, each with its count and amount. */
  app.get('/reports/finished/groups', officeOnly, async (c) => {
    const s = c.get('session');
    const by = (c.req.query('by') ?? 'driver') as GroupBy;
    if (!GROUPS.includes(by)) return c.json({ error: 'Group by driver, month, week or broker.' }, 422);
    const f = await filterOf(c, s.companyId, 'finished');
    if (typeof f === 'string') return c.json({ error: f }, 422);
    const [sum] = await sql`select count(*)::int as total, coalesce(sum(coalesce(inv.total, l.rate)), 0)::float8 as amount from loads l ${invoiceJoin()} where ${where(s.companyId, f)}`;
    let groups: Record<string, unknown>[];
    if (by === 'driver') {
      // A team load is in both drivers' folders. A load with nobody on it goes under "" (No driver).
      const found = await sql`select k.id as key, max(u.name) as label, bool_or(u.active) as active, count(*)::int as loads, sum(coalesce(inv.total, l.rate))::float8 as amount, max(l."pickupAt") as "lastPickupAt"
        from loads l
        cross join lateral (select distinct x as id from unnest(case when l."driverId" is null and l."coDriverId" is null then array['']::text[] else array_remove(array[l."driverId", l."coDriverId"]::text[], null) end) as x) k
        left join users u on u.id = k.id and u."companyId" = l."companyId"
        ${invoiceJoin()}
        where ${where(s.companyId, f)}
        group by k.id`;
      groups = rows(found);
      // Every driver who can still be put on loads has a folder, even an empty one (unless a search or filter is on).
      if (!f.q && !f.driverId && !f.brokerId && !f.month && !f.week) {
        const have = new Set(groups.map((g) => g.key));
        const active = await sql`select id, name from users where "companyId" = ${s.companyId} and role = 'driver' and active`;
        for (const u of active) if (!have.has(u.id)) groups.push({ key: u.id, label: u.name, active: true, loads: 0, amount: 0 });
      }
      groups.sort((a, b) => (a.key === '' ? 1 : 0) - (b.key === '' ? 1 : 0) || String(a.label ?? '').localeCompare(String(b.label ?? ''), 'en', { sensitivity: 'base' }));
    } else if (by === 'broker') {
      const found = await sql`select coalesce(l."brokerId", '') as key, max(b.name) as label, count(*)::int as loads, sum(coalesce(inv.total, l.rate))::float8 as amount, max(l."pickupAt") as "lastPickupAt"
        from loads l left join brokers b on b.id = l."brokerId" ${invoiceJoin()}
        where ${where(s.companyId, f)} group by 1`;
      groups = rows(found).sort((a, b) => (a.key === '' ? 1 : 0) - (b.key === '' ? 1 : 0) || String(a.label ?? '').localeCompare(String(b.label ?? ''), 'en', { sensitivity: 'base' }));
    } else {
      const unit = by === 'month' ? 'month' : 'week';
      const format = by === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD';
      const found = await sql`select to_char(date_trunc(${unit}, l."pickupAt" at time zone ${f.tz}), ${format}) as key, count(*)::int as loads, sum(coalesce(inv.total, l.rate))::float8 as amount, max(l."pickupAt") as "lastPickupAt"
        from loads l ${invoiceJoin()}
        where ${where(s.companyId, f)} group by 1 order by 1 desc`;
      groups = rows(found);
    }
    return c.json({ by, total: sum.total, amount: sum.amount, groups });
  });

  /** Finished loads, newest pickup first: one driver's, one month's, one broker's, or whatever matches a search. */
  app.get('/reports/finished', officeOnly, async (c) => {
    const s = c.get('session');
    const f = await filterOf(c, s.companyId, 'finished');
    if (typeof f === 'string') return c.json({ error: f }, 422);
    const limit = int(c.req.query('limit'), 100, 1, 200);
    const offset = int(c.req.query('offset'), 0, 0, 1_000_000);
    const [{ n }] = await sql`select count(*)::int as n from loads l where ${where(s.companyId, f)}`;
    const list = await sql`select ${rowColumns()} from loads l ${rowJoins()} where ${where(s.companyId, f)} order by l."pickupAt" desc, l.id limit ${limit} offset ${offset}`;
    return c.json({ total: n, offset, limit, rows: list.map(rowOut) });
  });

  /** One load with everything filed on it: its invoices (voided ones too), every document with its pages, and its extra charges. */
  app.get('/loads/:id/file', officeOnly, async (c) => {
    const s = c.get('session');
    const id = c.req.param('id')!;
    const [l] = await sql`select * from loads where id = ${id} and "companyId" = ${s.companyId}`;
    if (!l) return c.json({ error: 'Load not found' }, 404);
    const load = row<any>(l);
    const who = [load.driverId, load.coDriverId].filter(Boolean) as string[];
    const [broker, people, invoices, documents, accessorials] = await Promise.all([
      load.brokerId ? sql`select id, name, email, mc from brokers where id = ${load.brokerId} and "companyId" = ${s.companyId}` : [],
      who.length ? sql`select id, name, phone, truck from users where "companyId" = ${s.companyId} and id in ${sql(who)}` : [],
      sql`select id, number, "loadId", lines, total, status, "voidedAt", "voidReason", "exportedAt", "sentAt", "sentVia", "submissionRef", "fundedAt", "fundedAmount", quickbooks, "paidAt", "amountPaid", "dueAt", "billedTo", "createdAt"
        from invoices where "loadId" = ${id} and "companyId" = ${s.companyId} order by "createdAt" desc`,
      sql`select * from documents where "loadId" = ${id} and "companyId" = ${s.companyId} order by "uploadedAt"`,
      sql`select * from accessorials where "loadId" = ${id} and "companyId" = ${s.companyId} order by "reportedAt"`,
    ]);
    const person = (uid?: string) => { const u = (people as any[]).find((x) => x.id === uid); return u ? row(u) : undefined; };
    return c.json({
      load,
      broker: (broker as any[])[0] ? row((broker as any[])[0]) : undefined,
      driver: person(load.driverId),
      coDriver: person(load.coDriverId),
      invoices: rows(invoices as any[]),
      documents: rows(documents as any[]).map(docOut),
      accessorials: rows(accessorials as any[]).map(accOut),
    });
  });
}
