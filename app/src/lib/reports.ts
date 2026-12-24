// Reports (finished loads in folders) and search: labels and small helpers for the screens, and the same answers the
// server gives worked out from the data the app already holds, for the offline demo. No React Native here.
import type { Accessorial, Broker, DocType, Driver, Invoice, Load, LoadDocument, LoadFile, WorkFilter, WorkGroup, WorkGroupBy, WorkGroups, WorkRow } from '../types';

export interface WorkData { loads: Load[]; invoices: Invoice[]; documents: LoadDocument[]; drivers: Driver[]; brokers: Broker[]; accessorials?: Accessorial[] }

const FINISHED = new Set(['delivered', 'invoiced', 'paid']);
export const isFinished = (status: string) => FINISHED.has(status);

/** What was typed, tidied: no leading "#", at most 60 characters. Fewer than two characters searches nothing. */
export function cleanQuery(raw: unknown) {
  const q = String(raw ?? '').trim().replace(/^#+\s*/, '').slice(0, 60).trim();
  return q.length >= 2 ? q : '';
}
/** Letters and digits only, lower case: "BW-10984", "bw 10984" and "bw10984" are the same number. */
export const numberKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

const pad = (n: number) => String(n).padStart(2, '0');
/** The month a moment falls in, here: 2026-12. */
export const monthKey = (iso: string | Date) => { const d = new Date(iso); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
/** The Monday of the week a moment falls in, here: 2026-12-21. */
export function weekKey(iso: string | Date) {
  const d = new Date(iso);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** What a folder is called: "December 2026", "Dec 21 – Dec 27, 2026", a driver's or a broker's name. */
export function groupLabel(by: WorkGroupBy, g: Pick<WorkGroup, 'key' | 'label'>) {
  if (by === 'driver') return g.label || (g.key ? 'Driver' : 'No driver');
  if (by === 'broker') return g.label || (g.key ? 'Broker' : 'No broker');
  const [y, m, d] = g.key.split('-').map(Number);
  if (by === 'month') return new Date(y, (m || 1) - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const start = new Date(y, (m || 1) - 1, d || 1);
  const end = new Date(y, (m || 1) - 1, (d || 1) + 6);
  const day = (x: Date) => x.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${day(start)} – ${day(end)}, ${end.getFullYear()}`;
}

/** What the load brings in: its invoice once there is one, its rate until then. */
export const rowAmount = (r: Pick<WorkRow, 'rate' | 'invoice'>) => r.invoice?.total ?? r.rate;

/** The three papers every finished load should have, for the row's chips. */
export const KEY_PAPERS: { type: DocType; label: string }[] = [{ type: 'rate_con', label: 'Rate con' }, { type: 'bol', label: 'BOL' }, { type: 'pod', label: 'POD' }];
export const otherPapers = (docs: WorkRow['docs']) => (docs.lumper ?? 0) + (docs.scale ?? 0) + (docs.other ?? 0);

/**
 * Where a load opens from a search result or a report: its normal page when the app holds it with its paperwork
 * (the app keeps the latest 500 loads, and documents of loads picked up in the last 120 days), otherwise its file,
 * which is read from the server.
 */
export function opensOnLoadPage(loads: Pick<Load, 'id' | 'pickupAt'>[], id: string, now = Date.now()) {
  const l = loads.find((x) => x.id === id);
  return !!l && now - Date.parse(l.pickupAt) < 110 * 864e5;
}

// ---------------------------------------------------------------- the same answers without the server

export function workRow(d: WorkData, l: Load): WorkRow {
  const inv = d.invoices.filter((i) => i.loadId === l.id && i.status !== 'void').at(-1);
  const docs: WorkRow['docs'] = {};
  for (const x of d.documents) if (x.loadId === l.id) docs[x.type] = (docs[x.type] ?? 0) + 1;
  return {
    id: l.id, loadNumber: l.loadNumber, pickupNumber: l.pickupNumber, status: l.status, pickupAt: l.pickupAt, deliveryAt: l.deliveryAt, deliveredAt: l.deliveredAt,
    pickupCity: l.pickupCity, deliveryCity: l.deliveryCity, rate: l.rate,
    brokerId: l.brokerId || undefined, brokerName: d.brokers.find((b) => b.id === l.brokerId)?.name,
    driverId: l.driverId, driverName: d.drivers.find((x) => x.id === l.driverId)?.name,
    coDriverId: l.coDriverId, coDriverName: d.drivers.find((x) => x.id === l.coDriverId)?.name,
    ...(inv ? { invoice: { id: inv.id, number: inv.number, status: inv.status, total: inv.total, sentAt: inv.sentAt, paidAt: inv.paidAt } } : {}),
    docs,
  };
}

/** 0 = the number itself, 1 = starts (load number) or ends (invoice number) with it, 2 = found some other way, -1 = no match. */
function matchRank(d: WorkData, l: Load, q: string) {
  const key = numberKey(q), text = q.toLowerCase();
  const loadNo = numberKey(l.loadNumber);
  const invoices = d.invoices.filter((i) => i.loadId === l.id).map((i) => numberKey(i.number));
  if (key && (loadNo === key || invoices.includes(key))) return 0;
  if (key && (loadNo.startsWith(key) || invoices.some((n) => n.endsWith(key)))) return 1;
  const numbers = [loadNo, numberKey(l.pickupNumber ?? ''), numberKey(l.deliveryNumber ?? ''), numberKey(l.sourceRef ?? ''), ...invoices];
  if (key && numbers.some((n) => n.includes(key))) return 2;
  const words = [l.pickupCity, l.deliveryCity, d.brokers.find((b) => b.id === l.brokerId)?.name ?? ''];
  return words.some((w) => w.toLowerCase().includes(text)) ? 2 : -1;
}

function filtered(d: WorkData, f: WorkFilter, scope: 'finished' | 'all') {
  const q = cleanQuery(f.q);
  return d.loads.filter((l) => {
    if (scope === 'finished' && !isFinished(l.status)) return false;
    if (f.driverId === 'none' ? !!(l.driverId || l.coDriverId) : f.driverId ? l.driverId !== f.driverId && l.coDriverId !== f.driverId : false) return false;
    if (f.brokerId === 'none' ? !!l.brokerId : f.brokerId ? l.brokerId !== f.brokerId : false) return false;
    if (f.month && monthKey(l.pickupAt) !== f.month) return false;
    if (f.week && weekKey(l.pickupAt) !== f.week) return false;
    return !q || matchRank(d, l, q) >= 0;
  });
}
const newestFirst = (a: Load, b: Load) => b.pickupAt.localeCompare(a.pickupAt) || a.id.localeCompare(b.id);

export function searchLocal(d: WorkData, raw: string, limit = 20) {
  const q = cleanQuery(raw);
  if (!q) return { q: '', total: 0, loads: [] as WorkRow[] };
  const found = d.loads.map((l) => ({ l, rank: matchRank(d, l, q) })).filter((x) => x.rank >= 0).sort((a, b) => a.rank - b.rank || newestFirst(a.l, b.l));
  return { q, total: found.length, loads: found.slice(0, limit).map((x) => workRow(d, x.l)) };
}

export function finishedRowsLocal(d: WorkData, f: WorkFilter, offset = 0, limit = 100) {
  const all = filtered(d, f, 'finished').sort(newestFirst);
  return { total: all.length, rows: all.slice(offset, offset + limit).map((l) => workRow(d, l)) };
}

export function finishedGroupsLocal(d: WorkData, by: WorkGroupBy, f: WorkFilter = {}): WorkGroups {
  const loads = filtered(d, f, 'finished');
  const rows = loads.map((l) => ({ l, amount: rowAmount(workRow(d, l)) }));
  const groups = new Map<string, WorkGroup>();
  const add = (key: string, label: string | undefined, x: { l: Load; amount: number }, active?: boolean) => {
    const g = groups.get(key) ?? { key, label, loads: 0, amount: 0, ...(active === undefined ? {} : { active }) };
    g.loads += 1;
    g.amount = Math.round((g.amount + x.amount) * 100) / 100;
    if (!g.lastPickupAt || x.l.pickupAt > g.lastPickupAt) g.lastPickupAt = x.l.pickupAt;
    groups.set(key, g);
  };
  for (const x of rows) {
    if (by === 'driver') {
      const ids = [...new Set([x.l.driverId, x.l.coDriverId].filter(Boolean) as string[])];
      if (!ids.length) add('', undefined, x);
      for (const id of ids) { const who = d.drivers.find((p) => p.id === id); add(id, who?.name, x, who?.active !== false); }
    } else if (by === 'broker') add(x.l.brokerId || '', d.brokers.find((b) => b.id === x.l.brokerId)?.name, x);
    else add(by === 'month' ? monthKey(x.l.pickupAt) : weekKey(x.l.pickupAt), undefined, x);
  }
  // Every driver who can still be put on loads has a folder, even an empty one (unless a search or filter is on).
  if (by === 'driver' && !cleanQuery(f.q) && !f.driverId && !f.brokerId && !f.month && !f.week)
    for (const p of d.drivers) if (p.active !== false && !groups.has(p.id)) groups.set(p.id, { key: p.id, label: p.name, loads: 0, amount: 0, active: true });
  const list = [...groups.values()];
  if (by === 'driver' || by === 'broker') list.sort((a, b) => (a.key === '' ? 1 : 0) - (b.key === '' ? 1 : 0) || (a.label ?? '').localeCompare(b.label ?? '', 'en', { sensitivity: 'base' }));
  else list.sort((a, b) => b.key.localeCompare(a.key));
  return { by, total: loads.length, amount: Math.round(rows.reduce((t, x) => t + x.amount, 0) * 100) / 100, groups: list };
}

export function loadFileLocal(d: WorkData, id: string): LoadFile | null {
  const load = d.loads.find((l) => l.id === id);
  if (!load) return null;
  const person = (pid?: string) => { const p = d.drivers.find((x) => x.id === pid); return p ? { id: p.id, name: p.name, phone: p.phone, truck: p.truck } : undefined; };
  const b = d.brokers.find((x) => x.id === load.brokerId);
  return {
    load,
    broker: b ? { id: b.id, name: b.name, email: b.email, mc: b.mc } : undefined,
    driver: person(load.driverId),
    coDriver: person(load.coDriverId),
    invoices: d.invoices.filter((i) => i.loadId === id).slice().reverse(),
    documents: d.documents.filter((x) => x.loadId === id),
    accessorials: (d.accessorials ?? []).filter((a) => a.loadId === id),
  };
}
