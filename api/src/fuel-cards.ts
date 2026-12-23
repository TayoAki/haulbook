// Fuel cards (plan 16). One module between card statements / card feeds and plan 12's fuel purchases:
//   cards:      listCards / addCard / patchCard     card company + last 4 -> driver (and so truck), deduct from pay yes/no
//   statements: importStatement -> confirmImport     a card statement CSV: preview first, then saved; deleteImport undoes it
//   landLines(companyId, lines, opts)                 the one way card lines get in (CSV confirm and live feeds such as AtoB):
//               driver from the card, truck from the load or the driver, then plan 12's importFuel() (dedupe, receipt
//               merge, IFTA fields), then the load the driver was on, then plan 10 deductions (source 'fuel_card',
//               sourceRef = purchase id) for drivers whose card is set to deduct.
//   purchasesFor / fuelForLoad / unlinked / stateSummary   what settlements, loads, IFTA and the office read
//   fuelCardMatches / billAsExtra                     double-count warning on a driver's fuel extra; card purchase -> broker extra
// Nothing here moves money and nothing changes a card (no limits, no locking): HaulBook only reads purchases.
import { toCsv } from './csv';
import { createHash } from 'node:crypto';
import { id, json, rows, sql, setFields } from './db';
import { IftaError, assertOpen, cleanFuel, companyTz, fuelOut, importFuel, localDay, missingFields, parseFuelCsv, type FuelInput, type FuelMapping } from './fuel';
import { isIftaFuel, parseQuarter } from './ifta-worksheet';
import { addDeduction, removeDeduction } from './settlements';
import { currentTruckId } from './trucks';

export class CardError extends Error {
  constructor(public status: 400 | 403 | 404 | 409 | 422 | 501 | 502, message: string, public detail: Record<string, unknown> = {}) {
    super(message);
  }
}

export const CARD_PROVIDERS = ['atob', 'coast', 'wex', 'efs', 'comdata', 'tcs', 'mudflap', 'other'] as const;
export type CardProvider = (typeof CARD_PROVIDERS)[number];
export const PROVIDER_LABEL: Record<CardProvider, string> = { atob: 'AtoB', coast: 'Coast', wex: 'WEX', efs: 'EFS', comdata: 'Comdata', tcs: 'TCS', mudflap: 'Mudflap', other: 'Other card' };
const isProvider = (p: unknown): p is CardProvider => typeof p === 'string' && (CARD_PROVIDERS as readonly string[]).includes(p);
const r2 = (n: number) => Math.round(n * 100) / 100;
const CARD_SOURCES = ['card_csv', 'card_feed'];

// ---------------------------------------------------------------- card numbers: last 4 only

/** A full card number (13 to 19 digits that pass the Luhn check), with or without spaces and dashes. */
const PAN = /\b(?:\d[ -]?){12,18}\d\b/g;
function luhn(digits: string) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
/** Text with any full card number cut to its last 4. Returns how many were cut. */
export function scrubPan(s: string | null | undefined): { text: string | null; cut: number } {
  if (s === null || s === undefined) return { text: s ?? null, cut: 0 };
  let cut = 0;
  const text = String(s).replace(PAN, (m) => {
    const d = m.replace(/\D/g, '');
    if (d.length < 13 || d.length > 19 || !luhn(d)) return m;
    cut++;
    return `****${d.slice(-4)}`;
  });
  return { text, cut };
}
function scrubLine(l: FuelInput) {
  let cut = 0;
  const out: FuelInput = { ...l };
  for (const k of ['seller', 'sellerAddress', 'city', 'note', 'truckUnit'] as const) {
    const r = scrubPan(out[k]);
    out[k] = r.text;
    cut += r.cut;
  }
  // A transaction id that is a card number: keep it unique (dedupe) without keeping the number.
  if (out.externalId && scrubPan(out.externalId).cut) {
    out.externalId = `x:${createHash('sha256').update(out.externalId).digest('hex').slice(0, 24)}`;
    cut++;
  }
  if (out.cardRef) out.cardRef = String(out.cardRef).replace(/\D/g, '').slice(-4) || null;
  return { line: out, cut };
}

// ---------------------------------------------------------------- cards

export interface FuelCard { id: string; provider: CardProvider; last4: string; driverId: string | null; driverName: string | null; deductFromPay: boolean; active: boolean; nickname: string | null; createdAt: string }
const cardOut = (r: any): FuelCard => ({
  id: r.id, provider: r.provider, last4: r.last4, driverId: r.driverId ?? null, driverName: r.driverName ?? null, deductFromPay: !!r.deductFromPay,
  active: !!r.active, nickname: r.nickname ?? null, createdAt: new Date(r.createdAt).toISOString(),
});

export async function listCards(companyId: string) {
  const list = await sql`select c.*, u.name as "driverName" from fuel_cards c left join users u on u.id = c."driverId"
    where c."companyId" = ${companyId} order by c.active desc, u.name nulls last, c.last4`;
  return list.map(cardOut);
}

async function getCard(companyId: string, cardId: string) {
  const [r] = await sql`select c.*, u.name as "driverName" from fuel_cards c left join users u on u.id = c."driverId" where c.id = ${cardId} and c."companyId" = ${companyId}`;
  if (!r) throw new CardError(404, 'Fuel card not found.');
  return cardOut(r);
}

function cleanLast4(v: unknown) {
  const s = String(v ?? '').trim();
  if (!/^\d{4}$/.test(s)) throw new CardError(422, 'Enter the last 4 digits of the card only.');
  return s;
}
async function driverOk(companyId: string, driverId: unknown) {
  if (driverId === null || driverId === undefined || driverId === '') return null;
  const [u] = await sql`select id, "payType" from users where id = ${String(driverId)} and "companyId" = ${companyId}`;
  if (!u) throw new CardError(422, 'Driver not found.');
  return u as { id: string; payType: string | null };
}

/** Add a card. Deduct from pay defaults to on for owner-operators and contractors, off for employees. */
export async function addCard(companyId: string, b: any) {
  if (!isProvider(b.provider)) throw new CardError(422, 'Pick the card company.');
  const last4 = cleanLast4(b.last4);
  const driver = await driverOk(companyId, b.driverId);
  const deduct = b.deductFromPay === undefined ? !!driver && ['owner_operator', 'contractor'].includes(driver.payType ?? '') : !!b.deductFromPay;
  const cid = id('fc');
  try {
    await sql`insert into fuel_cards (id, "companyId", provider, last4, "driverId", "deductFromPay", nickname)
      values (${cid}, ${companyId}, ${b.provider}, ${last4}, ${driver?.id ?? null}, ${deduct}, ${String(b.nickname ?? '').trim().slice(0, 60) || null})`;
  } catch (e) {
    if (/unique|duplicate/i.test(String((e as Error).message))) throw new CardError(409, `${PROVIDER_LABEL[b.provider as CardProvider]} card ending ${last4} is already linked. Edit it instead.`);
    throw e;
  }
  const card = await getCard(companyId, cid);
  const rematched = card.driverId ? await rematchCard(companyId, card) : 0;
  return { ...card, rematched };
}

/** Edit: driver, deduct from pay, nickname, or deactivate (active: false). A new driver re-matches the card's unmatched purchases. */
export async function patchCard(companyId: string, cardId: string, b: any) {
  const cur = await getCard(companyId, cardId);
  const patch: Record<string, unknown> = {};
  if ('driverId' in b) patch.driverId = (await driverOk(companyId, b.driverId))?.id ?? null;
  if ('deductFromPay' in b) patch.deductFromPay = !!b.deductFromPay;
  if ('nickname' in b) patch.nickname = String(b.nickname ?? '').trim().slice(0, 60) || null;
  if ('active' in b) patch.active = !!b.active;
  if ('last4' in b || 'provider' in b) throw new CardError(422, 'To change the card number, deactivate this card and add the new one.');
  if (Object.keys(patch).length) {
    try {
      await sql`update fuel_cards set ${setFields(patch)} where id = ${cardId}`;
    } catch (e) {
      if (/unique|duplicate/i.test(String((e as Error).message))) throw new CardError(409, `Another active ${PROVIDER_LABEL[cur.provider]} card ends in ${cur.last4}. Deactivate it first.`);
      throw e;
    }
  }
  const card = await getCard(companyId, cardId);
  const rematched = card.active && card.driverId && card.driverId !== cur.driverId ? await rematchCard(companyId, card) : 0;
  return { ...card, rematched };
}

// ---------------------------------------------------------------- matching

/** The load a driver (or co-driver) was on at a time: picked up / delivered when set, scheduled times otherwise. */
async function loadAt(companyId: string, driverId: string, at: string) {
  const [l] = await sql`select id, "truckId" from loads where "companyId" = ${companyId} and ("driverId" = ${driverId} or "coDriverId" = ${driverId})
      and ${at}::timestamptz >= coalesce("pickedUpAt", "pickupAt") and ${at}::timestamptz <= coalesce("deliveredAt", "deliveryAt")
    order by coalesce("pickedUpAt", "pickupAt") desc limit 1`;
  return (l as { id: string; truckId: string | null } | undefined) ?? null;
}
/** The truck a driver had at a time (assignment history), else today's truck. */
async function truckAt(companyId: string, driverId: string, at: string) {
  const [a] = await sql`select "truckId" from truck_assignments where "companyId" = ${companyId} and "driverId" = ${driverId}
    and "startsAt" <= ${at}::timestamptz and ("endsAt" is null or "endsAt" > ${at}::timestamptz) order by "startsAt" desc limit 1`;
  return (a?.truckId as string | undefined) ?? (await currentTruckId(companyId, driverId));
}

/** Purchases that have a driver but no load: match each to the load the driver was on at that time. */
async function matchLoads(companyId: string, ids: string[]) {
  if (!ids.length) return 0;
  const list = await sql`select id, "driverId", "purchasedAt" from fuel_purchases where id in ${sql(ids)} and "companyId" = ${companyId} and "loadId" is null and "driverId" is not null`;
  let n = 0;
  for (const f of list) {
    const l = await loadAt(companyId, f.driverId, new Date(f.purchasedAt).toISOString());
    if (!l) continue;
    await sql`update fuel_purchases set "loadId" = ${l.id} where id = ${f.id}`;
    n++;
  }
  return n;
}

/** Plan 10 deductions for purchases on cards set to deduct (company-paid card fuel, the card's own driver). Re-runs add nothing. */
async function deductFor(companyId: string, ids: string[]) {
  if (!ids.length) return 0;
  const tz = await companyTz(companyId);
  const list = await sql`select f.id, f."driverId", f."totalAmount", f.gallons, f.city, f.jurisdiction, f."fuelType", f."cardRef", f.provider,
      (f."purchasedAt" at time zone ${tz})::date::text as day
    from fuel_purchases f join fuel_cards c on c."companyId" = f."companyId" and c.provider = f.provider and c.last4 = f."cardRef" and c.active and c."driverId" = f."driverId"
    where f.id in ${sql(ids)} and f."companyId" = ${companyId} and c."deductFromPay" and f."paidBy" = 'company' and f.status <> 'rejected' and f."totalAmount" > 0
      and not exists (select 1 from deductions d where d."companyId" = ${companyId} and d.source = 'fuel_card' and d."sourceRef" = f.id)`;
  let n = 0;
  for (const f of list) {
    const day = new Date(`${f.day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    const place = [f.city ? titleCase(String(f.city)) : null, f.jurisdiction].filter(Boolean).join(', ');
    const what = f.fuelType && f.fuelType !== 'diesel' ? String(f.fuelType).toUpperCase() === 'DEF' ? 'DEF' : f.fuelType : null;
    const note = [day, place || null, f.gallons != null ? `${Number(f.gallons)} gal` : null, what, `card ${f.cardRef}`].filter(Boolean).join(' · ');
    await addDeduction(companyId, f.driverId, { kind: 'chargeback', amount: r2(Number(f.totalAmount)), note, source: 'fuel_card', sourceRef: f.id });
    n++;
  }
  return n;
}
const titleCase = (s: string) => (s === s.toUpperCase() ? s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : s);

/** A card got a driver: its purchases with no driver get the driver, a truck, a load and (if set) deductions. */
async function rematchCard(companyId: string, card: FuelCard) {
  if (!card.driverId) return 0;
  const list = await sql`select * from fuel_purchases where "companyId" = ${companyId} and provider = ${card.provider} and "cardRef" = ${card.last4}
    and "driverId" is null and source in ${sql(CARD_SOURCES)}`;
  const tz = await companyTz(companyId);
  for (const f of list) {
    const at = new Date(f.purchasedAt).toISOString();
    const load = await loadAt(companyId, card.driverId, at);
    const truckId = f.truckId ?? load?.truckId ?? (await truckAt(companyId, card.driverId, at));
    const patch: Record<string, unknown> = { driverId: card.driverId, truckId, loadId: f.loadId ?? load?.id ?? null };
    // A card line that waited only for its truck is complete now (unless its IFTA quarter is closed).
    if (f.status === 'new' && !missingFields({ ...fuelOut(f), truckId }).length) {
      const open = await assertOpen(companyId, localDay(at, tz)).then(() => true, () => false);
      if (open) Object.assign(patch, { status: 'confirmed', reviewedAt: new Date().toISOString() });
    }
    await sql`update fuel_purchases set ${setFields(patch)} where id = ${f.id}`;
  }
  await deductFor(companyId, list.map((f: any) => f.id));
  return list.length;
}

// ---------------------------------------------------------------- landing card lines (CSV confirm and live feeds)

export interface LandOpts { provider: CardProvider; source: 'card_csv' | 'card_feed'; userId?: string; batchId?: string; dryRun?: boolean }

/** Attach driver and truck from the card (and the load at that time), without saving. */
async function attach(companyId: string, provider: CardProvider, input: FuelInput[]) {
  const tz = await companyTz(companyId);
  const cards = new Map<string, { driverId: string | null }>();
  for (const c of await sql`select last4, "driverId" from fuel_cards where "companyId" = ${companyId} and provider = ${provider} and active`) cards.set(c.last4, { driverId: c.driverId });
  const unknownCards = new Set<string>();
  let noCard = 0, cardNumbersRemoved = 0;
  const lines: (FuelInput & { driverName?: string | null; linked: boolean })[] = [];
  for (const raw of input) {
    const { line, cut } = scrubLine(raw);
    cardNumbersRemoved += cut;
    const card = line.cardRef ? cards.get(line.cardRef) : undefined;
    if (!line.cardRef) noCard++;
    else if (!card?.driverId) unknownCards.add(line.cardRef);
    let driverId = line.driverId ?? card?.driverId ?? null;
    if (driverId && !line.truckId && !line.truckUnit) {
      let at: string | null = null;
      try { at = cleanFuel({ purchasedAt: line.purchasedAt }, tz).purchasedAt as string; } catch { /* importFuel reports the bad date */ }
      if (at) line.truckId = (await loadAt(companyId, driverId, at))?.truckId ?? (await truckAt(companyId, driverId, at));
    }
    lines.push({ ...line, driverId, linked: !!card?.driverId });
  }
  return { lines, unknownCards: [...unknownCards].sort(), noCard, cardNumbersRemoved };
}

/** Save card lines through plan 12's importFuel, then loads and deductions. Used by the CSV confirm and the AtoB feed. */
export async function landLines(companyId: string, input: FuelInput[], opts: LandOpts) {
  const a = await attach(companyId, opts.provider, input);
  const clean = a.lines.map(({ linked, driverName, ...l }) => l);
  const r = await importFuel(companyId, clean, { provider: opts.provider, source: opts.source, userId: opts.userId, dryRun: opts.dryRun });
  if (opts.dryRun) return { ...r, unknownCards: a.unknownCards, noCard: a.noCard, cardNumbersRemoved: a.cardNumbersRemoved, loads: 0, deductions: 0, lines: a.lines };
  if (opts.batchId && r.ids.length) await sql`update fuel_purchases set "batchId" = ${opts.batchId} where id in ${sql(r.ids)} and source = ${opts.source} and "batchId" is null`;
  const loads = await matchLoads(companyId, r.ids);
  const deductions = await deductFor(companyId, r.ids);
  return { ...r, unknownCards: a.unknownCards, noCard: a.noCard, cardNumbersRemoved: a.cardNumbersRemoved, loads, deductions, lines: a.lines };
}

// ---------------------------------------------------------------- statement import

/**
 * Layout presets for card companies, detected from the header row. Empty on purpose until real statement exports
 * are collected (plan 16, human step 1): a guessed preset would map columns wrongly without anyone noticing.
 * Shape: { provider, headers: columns that must all be present, mapping }.
 */
export const PRESETS: { provider: CardProvider; headers: string[]; mapping: FuelMapping }[] = [];

const hasAll = (headers: string[], cols: (string | undefined)[]) => cols.every((c) => !c || headers.includes(c));

async function layoutFor(companyId: string, provider: CardProvider, headers: string[], given?: FuelMapping) {
  if (given && Object.keys(given).length) return { mapping: given, layout: 'given' as const };
  const [saved] = await sql`select mapping from fuel_card_maps where "companyId" = ${companyId} and provider = ${provider}`;
  const m = saved ? ((typeof saved.mapping === 'string' ? JSON.parse(saved.mapping) : saved.mapping) as FuelMapping) : null;
  if (m && hasAll(headers, Object.values(m))) return { mapping: m, layout: 'saved' as const };
  const preset = PRESETS.find((p) => p.provider === provider && hasAll(headers, p.headers));
  if (preset) return { mapping: preset.mapping, layout: 'preset' as const };
  return { mapping: {} as FuelMapping, layout: 'guessed' as const };
}

/**
 * Read a statement and show what would happen; nothing is saved but the parsed lines (card numbers cut to last 4)
 * waiting for confirmImport. The file itself is never kept.
 */
export async function importStatement(companyId: string, b: { csv?: unknown; provider?: unknown; filename?: unknown; mapping?: FuelMapping }, userId: string) {
  if (!isProvider(b.provider)) throw new CardError(422, 'Pick the card company.');
  if (typeof b.csv !== 'string' || !b.csv.trim()) throw new CardError(422, 'Upload the statement CSV.');
  if (b.csv.length > 5_000_000) throw new CardError(422, 'The file is over 5 MB. Split it by month.');
  const provider = b.provider;
  // Counted on the whole file: the card column itself is cut to last 4 while it is read.
  const cardNumbersRemoved = scrubPan(b.csv).cut;
  const head = parseFuelCsv(b.csv.split(/\r?\n/, 2).join('\n') + '\n', {}).headers;
  const lay = await layoutFor(companyId, provider, head, b.mapping);
  const parsed = parseFuelCsv(b.csv, lay.mapping);
  const filename = scrubPan(String(b.filename ?? '').trim().slice(0, 120) || 'statement.csv').text;
  const base = { provider, filename, headers: parsed.headers, mapping: parsed.mapping, layout: lay.layout, rows: parsed.lines.length };
  if (!parsed.lines.length) return { ...base, batchId: null, newRows: 0, duplicates: 0, locked: 0, unknownCards: [] as string[], noCard: 0, cardNumbersRemoved, problems: parsed.problems, preview: [] };
  const dry = await landLines(companyId, parsed.lines, { provider, source: 'card_csv', dryRun: true });
  const batchId = id('fi');
  const drivers = new Map<string, string>((await sql`select id, name from users where "companyId" = ${companyId}`).map((u: any) => [u.id, u.name]));
  const lines = dry.lines.map(({ linked, driverName, ...l }) => l);
  await sql`insert into fuel_imports (id, "companyId", provider, filename, status, rows, duplicates, "unknownCards", mapping, lines, "createdBy")
    values (${batchId}, ${companyId}, ${provider}, ${filename}, 'preview', ${parsed.lines.length}, ${dry.duplicates}, ${json(dry.unknownCards)}::jsonb,
      ${json(parsed.mapping)}::jsonb, ${json(lines)}::jsonb, ${userId})`;
  return {
    ...base, batchId, newRows: dry.added, duplicates: dry.duplicates, locked: dry.locked, unknownCards: dry.unknownCards, noCard: dry.noCard,
    cardNumbersRemoved, problems: [...parsed.problems, ...dry.problems],
    preview: dry.lines.slice(0, 50).map((l) => ({
      purchasedAt: l.purchasedAt, card: l.cardRef ?? null, driver: l.driverId ? drivers.get(l.driverId) ?? null : null, linked: l.linked,
      city: l.city ?? null, state: l.jurisdiction ?? null, product: l.fuelType ?? null, gallons: l.gallons ?? null, amount: l.totalAmount ?? null,
    })),
  };
}

/** Save a previewed import. A second confirm (a retried tap) returns the first result. The column map is remembered. */
export async function confirmImport(companyId: string, batchId: string, userId: string) {
  const [claim] = await sql`update fuel_imports set status = 'saving' where id = ${batchId} and "companyId" = ${companyId} and status = 'preview' returning *`;
  if (!claim) {
    const [cur] = await sql`select * from fuel_imports where id = ${batchId} and "companyId" = ${companyId}`;
    if (!cur) throw new CardError(404, 'Import not found. Upload the file again.');
    if (cur.status === 'saved') return importOut(cur);
    if (cur.status === 'saving') throw new CardError(409, 'This import is being saved. Wait a moment.');
    throw new CardError(409, 'This import was deleted. Upload the file again.');
  }
  try {
    const lines = (typeof claim.lines === 'string' ? JSON.parse(claim.lines) : claim.lines) as FuelInput[];
    const r = await landLines(companyId, lines, { provider: claim.provider, source: 'card_csv', userId, batchId });
    const mapping = typeof claim.mapping === 'string' ? JSON.parse(claim.mapping) : claim.mapping;
    if (mapping && Object.keys(mapping).length)
      await sql`insert into fuel_card_maps ("companyId", provider, mapping) values (${companyId}, ${claim.provider}, ${json(mapping)}::jsonb)
        on conflict ("companyId", provider) do update set mapping = excluded.mapping, "updatedAt" = now()`;
    const [done] = await sql`update fuel_imports set status = 'saved', saved = ${r.added}, merged = ${r.merged}, duplicates = ${r.duplicates}, deductions = ${r.deductions},
        "unknownCards" = ${json(r.unknownCards)}::jsonb, problems = ${json(r.problems)}::jsonb, lines = null, "confirmedAt" = now() where id = ${batchId} returning *`;
    return importOut(done);
  } catch (e) {
    await sql`update fuel_imports set status = 'preview' where id = ${batchId} and status = 'saving'`;
    throw e;
  }
}

function importOut(r: any) {
  const p = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
  return {
    id: r.id as string, provider: r.provider as CardProvider, filename: r.filename as string, status: r.status as string, rows: Number(r.rows ?? 0),
    saved: Number(r.saved ?? 0), merged: Number(r.merged ?? 0), duplicates: Number(r.duplicates ?? 0), deductions: Number(r.deductions ?? 0),
    unknownCards: (p(r.unknownCards) ?? []) as string[], problems: (p(r.problems) ?? []) as string[],
    createdAt: new Date(r.createdAt).toISOString(), confirmedAt: r.confirmedAt ? new Date(r.confirmedAt).toISOString() : null,
  };
}

export async function listImports(companyId: string) {
  // Previews nobody confirmed are dropped after a week.
  await sql`delete from fuel_imports where "companyId" = ${companyId} and status = 'preview' and "createdAt" < now() - interval '7 days'`;
  return (await sql`select * from fuel_imports where "companyId" = ${companyId} and status in ('saved', 'deleted') order by "createdAt" desc limit 50`).map(importOut);
}

/**
 * Undo an import: its purchases and their fuel deductions go. Refused when one of its purchases is on an approved
 * statement, billed as an extra, or in a locked IFTA quarter. Receipts it was merged into stay (they are the driver's).
 */
export async function deleteImport(companyId: string, batchId: string) {
  const [cur] = await sql`select * from fuel_imports where id = ${batchId} and "companyId" = ${companyId}`;
  if (!cur) throw new CardError(404, 'Import not found.');
  if (cur.status === 'preview') {
    await sql`delete from fuel_imports where id = ${batchId}`;
    return { deleted: 0 };
  }
  if (cur.status === 'deleted') return { deleted: 0 };
  const list = await sql`select id, "purchasedAt", "extraChargeId" from fuel_purchases where "companyId" = ${companyId} and "batchId" = ${batchId} and source = 'card_csv'`;
  const ids = list.map((f: any) => f.id as string);
  if (list.some((f: any) => f.extraChargeId)) throw new CardError(409, 'A purchase from this import is billed to a broker as an extra. Remove that extra first.');
  const tz = await companyTz(companyId);
  for (const f of list) await assertOpen(companyId, localDay(f.purchasedAt, tz));
  const deds = ids.length ? await sql`select d.id, s.status from deductions d left join settlements s on s.id = d."settlementId"
    where d."companyId" = ${companyId} and d.source = 'fuel_card' and d."sourceRef" in ${sql(ids)} and d.active` : [];
  if (deds.some((d: any) => d.status === 'approved' || d.status === 'paid'))
    throw new CardError(409, 'Fuel from this import is on an approved driver statement. Add an adjustment on the statement instead.');
  for (const d of deds) await removeDeduction(companyId, d.id);
  if (ids.length) await sql`delete from fuel_purchases where id in ${sql(ids)}`;
  await sql`update fuel_imports set status = 'deleted' where id = ${batchId}`;
  return { deleted: ids.length };
}

// ---------------------------------------------------------------- reading purchases

export async function purchasesFor(companyId: string, o: { driverId?: string; loadId?: string; from?: string; to?: string; cardOnly?: boolean }) {
  for (const d of [o.from, o.to]) if (d && Number.isNaN(Date.parse(d))) throw new CardError(422, 'From and to must be dates.');
  const list = await sql`select f.*, (select d.id from deductions d where d."companyId" = f."companyId" and d.source = 'fuel_card' and d."sourceRef" = f.id and d.active) as "deductionId"
    from fuel_purchases f where f."companyId" = ${companyId}
    ${o.driverId ? sql`and f."driverId" = ${o.driverId}` : sql``} ${o.loadId ? sql`and f."loadId" = ${o.loadId}` : sql``}
    ${o.from ? sql`and f."purchasedAt" >= ${o.from}::timestamptz` : sql``} ${o.to ? sql`and f."purchasedAt" < ${o.to}::timestamptz` : sql``}
    ${o.cardOnly ? sql`and f."cardRef" is not null and f.provider is not null and f.provider <> 'app'` : sql``}
    order by f."purchasedAt" desc limit 1000`;
  return rows<any>(list).map((f) => ({ ...fuelOut(f), deducted: !!f.deductionId }));
}

/** Fuel on a load (all purchases matched to it, card or receipt), with totals for "fuel per load next to the rate". */
export async function fuelForLoad(companyId: string, loadId: string) {
  const [l] = await sql`select id, rate from loads where id = ${loadId} and "companyId" = ${companyId}`;
  if (!l) throw new CardError(404, 'Load not found.');
  const purchases = (await purchasesFor(companyId, { loadId })).filter((f) => f.status !== 'rejected');
  const gallons = Math.round(purchases.reduce((t, f) => t + (f.gallons ?? 0), 0) * 1000) / 1000;
  const amount = r2(purchases.reduce((t, f) => t + (f.totalAmount ?? 0), 0));
  return { loadId, rate: Number(l.rate ?? 0), gallons, amount, afterFuel: r2(Number(l.rate ?? 0) - amount), purchases };
}

/** Card purchases nobody could match to a driver, grouped by card: "Card not linked". */
export async function unlinked(companyId: string) {
  const list = await sql`select provider, "cardRef" as last4, count(*)::int as purchases, coalesce(sum("totalAmount"), 0)::float as amount, max("purchasedAt") as "lastAt"
    from fuel_purchases where "companyId" = ${companyId} and "driverId" is null and source in ${sql(CARD_SOURCES)} and "cardRef" is not null and "cardRef" <> 'card'
    group by provider, "cardRef" order by max("purchasedAt") desc`;
  return list.map((r: any) => ({ provider: r.provider, last4: r.last4, purchases: r.purchases, amount: r2(r.amount), lastAt: new Date(r.lastAt).toISOString() }));
}

/** Driver's own card fuel that is taken off pay (company drivers see none). */
export async function myCardFuel(companyId: string, driverId: string) {
  const list = await sql`select f.id, f."purchasedAt", f.city, f.jurisdiction, f.gallons, f."totalAmount", f."fuelType", d."settlementId", s.status as "statementStatus"
    from fuel_purchases f join deductions d on d."companyId" = f."companyId" and d.source = 'fuel_card' and d."sourceRef" = f.id and d.active
    left join settlements s on s.id = d."settlementId"
    where f."companyId" = ${companyId} and f."driverId" = ${driverId} and f."purchasedAt" > now() - interval '60 days' order by f."purchasedAt" desc`;
  return list.map((f: any) => ({
    id: f.id, purchasedAt: new Date(f.purchasedAt).toISOString(), city: f.city ?? null, state: f.jurisdiction ?? null, gallons: f.gallons != null ? Number(f.gallons) : null,
    amount: Number(f.totalAmount ?? 0), product: f.fuelType ?? null, onStatement: f.statementStatus === 'approved' || f.statementStatus === 'paid',
  }));
}

// ---------------------------------------------------------------- IFTA: taxable fuel per state

/** Card purchases of one quarter: taxable gallons and dollars per state (IFTA fuels only), and lines that need a state. */
export async function stateSummary(companyId: string, quarter: string) {
  const q = parseQuarter(quarter);
  if (!q) throw new CardError(422, 'Quarter must look like 2026Q3.');
  const tz = await companyTz(companyId);
  const list = rows<any>(await sql`select * from fuel_purchases where "companyId" = ${companyId} and status <> 'rejected' and source in ${sql(CARD_SOURCES)}
    and "purchasedAt" >= (${q.from}::timestamp at time zone ${tz}) and "purchasedAt" < (${q.to}::timestamp at time zone ${tz}) order by "purchasedAt"`).map(fuelOut);
  const by = new Map<string, { state: string; gallons: number; amount: number; purchases: number }>();
  const needsFix: { id: string; purchasedAt: string; cardRef: string | null; gallons: number | null; amount: number | null; problem: string }[] = [];
  let left = 0;
  for (const f of list) {
    if (!isIftaFuel(f.fuelType)) { left++; continue; }
    if (!f.jurisdiction) { needsFix.push({ id: f.id, purchasedAt: f.purchasedAt, cardRef: f.cardRef ?? null, gallons: f.gallons ?? null, amount: f.totalAmount ?? null, problem: 'No state on the statement line' }); continue; }
    const s = by.get(f.jurisdiction) ?? { state: f.jurisdiction, gallons: 0, amount: 0, purchases: 0 };
    s.gallons += f.gallons ?? 0;
    s.amount += f.totalAmount ?? 0;
    s.purchases++;
    by.set(f.jurisdiction, s);
  }
  const states = [...by.values()].map((s) => ({ ...s, gallons: Math.round(s.gallons * 1000) / 1000, amount: r2(s.amount) })).sort((a, b) => a.state.localeCompare(b.state));
  return { quarter: q.key, label: q.label, states, totalGallons: Math.round(states.reduce((t, s) => t + s.gallons, 0) * 1000) / 1000, totalAmount: r2(states.reduce((t, s) => t + s.amount, 0)), leftOut: left, needsFix };
}
export function stateSummaryCsv(s: Awaited<ReturnType<typeof stateSummary>>) {
  // State codes and card references come from statement files: every cell goes through the shared writer (csv.ts).
  const line = (...cells: unknown[]) => toCsv([cells]).trimEnd();
  const out = ['State,Taxable gallons,Amount,Purchases', ...s.states.map((r) => line(r.state, r.gallons, r.amount.toFixed(2), r.purchases)), line('Total', s.totalGallons, s.totalAmount.toFixed(2), '')];
  if (s.needsFix.length) out.push('', 'Needs a fix,,,', ...s.needsFix.map((n) => line(`${n.purchasedAt.slice(0, 10)} card ${n.cardRef ?? '?'}`, n.gallons ?? '', n.amount ?? '', n.problem)));
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------- extras: double-count warning and "bill as extra"

/** Card purchases that look like the same fill as a driver's fuel extra: same driver, within 2 hours, amount within $1. */
export async function fuelCardMatches(companyId: string, accessorialId: string) {
  const [a] = await sql`select a.*, l."driverId", l."coDriverId" from accessorials a join loads l on l.id = a."loadId" where a.id = ${accessorialId} and a."companyId" = ${companyId}`;
  if (!a) throw new CardError(404, 'Extra charge not found.');
  if (a.type !== 'fuel' || !(Number(a.amountPaid) > 0)) return { matches: [] };
  const drivers = [a.driverId, a.coDriverId].filter(Boolean) as string[];
  if (!drivers.length) return { matches: [] };
  const at = new Date(a.arrivedAt ?? a.reportedAt).toISOString();
  const list = await sql`select * from fuel_purchases where "companyId" = ${companyId} and "driverId" in ${sql(drivers)} and status <> 'rejected'
      and "cardRef" is not null and provider is not null and provider <> 'app' and "extraChargeId" is distinct from ${a.id}
      and abs(extract(epoch from ("purchasedAt" - ${at}::timestamptz))) <= 7200 and abs("totalAmount" - ${Number(a.amountPaid)}) <= 1
    order by abs(extract(epoch from ("purchasedAt" - ${at}::timestamptz)))`;
  return { matches: rows<any>(list).map(fuelOut), warning: list.length ? 'Already on the fuel card' : undefined };
}

/** Turn a card purchase into an approved fuel extra billed to the broker and not paid to the driver. One extra per purchase. */
export async function billAsExtra(companyId: string, purchaseId: string, b: { loadId?: unknown }) {
  return sql.begin(async (tx) => {
    const [f] = await tx`select * from fuel_purchases where id = ${purchaseId} and "companyId" = ${companyId} for update`;
    if (!f) throw new CardError(404, 'Fuel purchase not found.');
    if (f.extraChargeId) throw new CardError(409, 'This purchase is already billed as an extra.');
    if (!(Number(f.totalAmount) > 0)) throw new CardError(422, 'This purchase has no amount.');
    const loadId = String(b.loadId ?? f.loadId ?? '');
    if (!loadId) throw new CardError(422, 'Pick the load to bill it on.');
    const [l] = await tx`select id, "loadNumber" from loads where id = ${loadId} and "companyId" = ${companyId}`;
    if (!l) throw new CardError(422, 'Load not found.');
    const amount = r2(Number(f.totalAmount));
    const accId = id('a');
    const note = `From fuel card ${f.cardRef ?? ''}${f.gallons != null ? `, ${Number(f.gallons)} gal` : ''}${f.fuelType ? ` ${f.fuelType}` : ''}`.trim();
    await tx`insert into accessorials (id, "companyId", "loadId", type, "amountPaid", "stopCity", note, status, unit, quantity, "customerRate", "driverRate", "billCustomer", "payDriver", source, "reportedAt")
      values (${accId}, ${companyId}, ${l.id}, 'fuel', ${amount}, ${f.city ?? null}, ${note}, 'approved', 'flat', 1, ${amount}, 0, true, false, 'fuel_card', ${f.purchasedAt})`;
    await tx`update fuel_purchases set "extraChargeId" = ${accId}, "loadId" = coalesce("loadId", ${l.id}) where id = ${f.id}`;
    const [acc] = await tx`select * from accessorials where id = ${accId}`;
    return acc;
  });
}

export const cardErrorOf = (err: unknown) => (err instanceof CardError ? { status: err.status, body: { error: err.message, ...err.detail } } : err instanceof IftaError ? { status: err.status, body: { error: err.message, ...err.detail } } : null);
