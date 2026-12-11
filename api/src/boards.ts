// Load boards (plan 14, tickets 01 and 02).
// Today every board is link-out only: "Open board" opens the board, the load is booked there (or by phone), and
// the office keeps the postings it is calling on as saved postings. "Book it" pre-fills Book a load; the load is
// written only when the office saves that form (POST /loads with postingId), which links the posting to it.
// In-app search (api mode) waits on each board's partner terms and is not built here.
// Board data rules (DAT's terms): saved postings are company-private, typed or picked by a user, and expire.
// Never reuse them for rate analytics, broker scoring or anything beyond this workflow.
import type { Context, Hono } from 'hono';
import { officeOnly, type Env } from './auth';
import { id, row, rows, sql } from './db';
import { env } from './env';
import * as plans from './plans';

export const BOARD_KEYS = ['dat', 'truckstop', '123loadboard'] as const;
export type Board = (typeof BOARD_KEYS)[number];
const BOARD_SET = new Set<string>(BOARD_KEYS);
export const isBoard = (v: unknown): v is Board => typeof v === 'string' && BOARD_SET.has(v);

const BOARD_NAMES: Record<Board, string> = { dat: 'DAT', truckstop: 'Truckstop', '123loadboard': '123Loadboard' };
const boardUrl = (b: Board) => (b === 'dat' ? env.datUrl : b === 'truckstop' ? env.truckstopUrl : env.lb123Url);

/** Every board the app can link to. mode 'api' needs partner access and is not built yet. */
export const boardLinks = () => BOARD_KEYS.map((board) => ({ board, name: BOARD_NAMES[board], url: boardUrl(board), mode: 'link' as const, api: false }));

/** Where a load was booked: one of the boards, the broker directly, or elsewhere. */
export const LOAD_SOURCES = new Set<string>([...BOARD_KEYS, 'broker', 'other']);
export const SOURCE_ERROR = 'Booked from must be DAT, Truckstop, 123Loadboard, broker or other.';

/** Settings: the boards the fleet uses, in a fixed order, no repeats. Throws a plain message for unknown ones. */
export function cleanBoards(v: unknown): Board[] {
  if (!Array.isArray(v)) throw new BoardError('Load boards must be a list.');
  const badOne = v.find((x) => !isBoard(x));
  if (badOne !== undefined) throw new BoardError(`Unknown load board: ${String(badOne)}. Use DAT, Truckstop or 123Loadboard.`);
  return BOARD_KEYS.filter((b) => v.includes(b));
}

export class BoardError extends Error {
  constructor(msg: string, public status: 404 | 422 = 422) {
    super(msg);
  }
}

/** Unbooked postings drop off the list after this many days. */
const KEEP_DAYS = 5;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const text = (v: unknown, max: number) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');

const postingOut = (p: any) => {
  const r = row<any>(p);
  if (r.postedRate !== undefined) r.postedRate = Number(r.postedRate);
  return r;
};

async function postingFor(companyId: string, postingId: string) {
  const [p] = await sql`select * from saved_postings where id = ${postingId} and "companyId" = ${companyId}`;
  if (!p) throw new BoardError('Saved posting not found', 404);
  return postingOut(p);
}

/** POST /loads with a postingId: the posting must be this company's. Checked before the load is written. */
export async function checkPosting(companyId: string, postingId: unknown) {
  if (postingId === undefined || postingId === null || postingId === '') return null;
  const [p] = await sql`select id from saved_postings where id = ${String(postingId)} and "companyId" = ${companyId}`;
  if (!p) throw new BoardError('Saved posting not found', 422);
  return p.id as string;
}

/** The load from this posting was saved: it leaves the list and remembers its load. */
export async function linkPosting(companyId: string, postingId: string, loadId: string, tx: typeof sql = sql) {
  await tx`update saved_postings set "loadId" = ${loadId} where id = ${postingId} and "companyId" = ${companyId}`;
}

async function matchBroker(companyId: string, name?: string, mc?: string) {
  const brokers = rows<any>(await sql`select id, name, mc from brokers where "companyId" = ${companyId}`);
  const mcd = digits(mc);
  const byMc = mcd.length >= 4 ? brokers.find((b) => digits(b.mc) === mcd) : undefined;
  if (byMc) return byMc.id as string;
  const n = (name ?? '').trim().toLowerCase();
  return n ? (brokers.find((b) => String(b.name ?? '').trim().toLowerCase() === n)?.id as string | undefined) : undefined;
}

/** Plain-message errors from this module become their HTTP answer; anything else goes to the main error handler. */
const h = (fn: (c: Context<Env>) => Promise<Response>) => async (c: Context<Env>) => {
  try {
    return await fn(c);
  } catch (e) {
    if (e instanceof BoardError) return c.json({ error: e.message }, e.status);
    throw e;
  }
};

export function registerBoardRoutes(app: Hono<Env>) {
  /** Saved postings the office is still calling on, newest first. Every office user in the company sees them. */
  app.get('/postings', officeOnly, h(async (c) => {
    const s = c.get('session');
    await plans.requireFeature(s.companyId, 'load_board_links');
    const r = await sql`select p.*, u.name as "savedByName" from saved_postings p left join users u on u.id = p."savedBy"
      where p."companyId" = ${s.companyId} and p."dismissedAt" is null and p."loadId" is null and p."savedAt" > now() - make_interval(days => ${KEEP_DAYS})
      order by p."savedAt" desc, p.id desc limit 100`;
    return c.json(r.map(postingOut));
  }));

  /** Save a posting. The same board + reference again updates the one saved posting (and brings it back if dismissed). */
  app.post('/postings', officeOnly, h(async (c) => {
    const s = c.get('session');
    await plans.requireFeature(s.companyId, 'load_board_links');
    const b = await c.req.json<any>().catch(() => ({}));
    if (!isBoard(b.board)) return c.json({ error: 'Pick the board: DAT, Truckstop or 123Loadboard.' }, 422);
    const ref = text(b.ref, 60), origin = text(b.origin, 80), destination = text(b.destination, 80);
    if (!ref || !origin || !destination) return c.json({ error: 'The posting reference and both cities are required.' }, 422);
    const pickupDate = text(b.pickupDate, 10) || null;
    if (pickupDate && (!DATE_RE.test(pickupDate) || Number.isNaN(Date.parse(pickupDate)))) return c.json({ error: 'Pickup date must be a date like 2026-12-14.' }, 422);
    let postedRate: number | null = null;
    if (b.postedRate !== undefined && b.postedRate !== null && b.postedRate !== '') {
      postedRate = Number(b.postedRate);
      if (!Number.isFinite(postedRate) || postedRate <= 0 || postedRate > 1e6) return c.json({ error: 'Posted rate must be a dollar amount above 0.' }, 422);
    }
    const f = {
      pickupDate, postedRate,
      equipment: text(b.equipment, 40) || null,
      brokerName: text(b.brokerName, 120) || null,
      brokerMc: text(b.brokerMc, 20) || null,
      contact: text(b.contact, 120) || null,
    };
    const newId = id('pst');
    const [r] = await sql`insert into saved_postings (id, "companyId", board, ref, origin, destination, "pickupDate", equipment, "brokerName", "brokerMc", contact, "postedRate", "savedBy")
      values (${newId}, ${s.companyId}, ${b.board}, ${ref}, ${origin}, ${destination}, ${f.pickupDate}, ${f.equipment}, ${f.brokerName}, ${f.brokerMc}, ${f.contact}, ${f.postedRate}, ${s.userId})
      on conflict ("companyId", board, ref) do update set
        origin = excluded.origin, destination = excluded.destination,
        "pickupDate" = coalesce(excluded."pickupDate", saved_postings."pickupDate"),
        equipment = coalesce(excluded.equipment, saved_postings.equipment),
        "brokerName" = coalesce(excluded."brokerName", saved_postings."brokerName"),
        "brokerMc" = coalesce(excluded."brokerMc", saved_postings."brokerMc"),
        contact = coalesce(excluded.contact, saved_postings.contact),
        "postedRate" = coalesce(excluded."postedRate", saved_postings."postedRate"),
        "savedBy" = excluded."savedBy", "savedAt" = now(), "dismissedAt" = null
      returning *`;
    return c.json(postingOut(r), r.id === newId ? 201 : 200);
  }));

  app.post('/postings/:id/dismiss', officeOnly, h(async (c) => {
    const s = c.get('session');
    await postingFor(s.companyId, c.req.param('id')!);
    const [r] = await sql`update saved_postings set "dismissedAt" = coalesce("dismissedAt", now()) where id = ${c.req.param('id')!} and "companyId" = ${s.companyId} returning *`;
    return c.json(postingOut(r));
  }));

  /** "Book it": a Book a load draft from the posting. Nothing is written; POST /loads with postingId books it. */
  app.post('/postings/:id/book', officeOnly, h(async (c) => {
    const s = c.get('session');
    const p = await postingFor(s.companyId, c.req.param('id')!);
    const brokerId = await matchBroker(s.companyId, p.brokerName, p.brokerMc);
    return c.json({
      postingId: p.id,
      source: p.board as Board,
      sourceRef: p.ref,
      pickupCity: p.origin,
      deliveryCity: p.destination,
      pickupDate: p.pickupDate,
      brokerId,
      brokerName: p.brokerName,
      brokerMc: p.brokerMc,
      postedRate: p.postedRate,
      loadId: p.loadId,
    });
  }));
}
