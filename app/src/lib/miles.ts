// Truck miles in the app: labels, the week's summary and an offline copy of the miles report.
import type { Accessorial, Broker, Driver, Load, MilesGroup, MilesReport, Truck } from '../types';
import { fmtDay } from './format';
import { isTonu, rpm } from './rpm';

const SOURCE: Record<string, string> = { here: 'HERE truck miles', fake: 'Estimated truck miles', rate_con: 'Rate con', typed: 'Typed', pcmiler: 'PC*MILER practical miles' };

/** "HERE truck miles, 10 Dec 2026" / "Rate con" / "Typed". */
export function milesSourceLabel(l: Pick<Load, 'milesSource' | 'routedAt'>) {
  if (!l.milesSource) return '';
  const label = SOURCE[l.milesSource] ?? l.milesSource;
  return (l.milesSource === 'here' || l.milesSource === 'fake' || l.milesSource === 'pcmiler') && l.routedAt ? `${label}, ${fmtDay(l.routedAt)}` : label;
}

export const perMile = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `$${n.toFixed(2)}/mi`);
export const milesText = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${Math.round(n).toLocaleString()} mi`);

const extrasOf = (accs: Accessorial[], loadId: string) => accs.filter((a) => a.loadId === loadId);

type Totals = Omit<MilesGroup, 'key' | 'label'>;
const blank = () => ({ loads: 0, revenue: 0, extras: 0, loadedMiles: 0, emptyMiles: 0, withMiles: 0, extrasWithMiles: 0, missingMiles: 0, excluded: 0 });
type Acc = ReturnType<typeof blank>;

function add(acc: Acc, l: Load, accs: Accessorial[]) {
  const ex = extrasOf(accs, l.id);
  // TONU loads didn't move: left out. A team load is one load.
  if (isTonu(ex)) { acc.excluded++; return; }
  const r = rpm(l, ex);
  acc.loads++;
  acc.revenue += l.rate;
  acc.extras += r.billableExtras;
  if ((l.miles ?? 0) > 0) {
    acc.loadedMiles += l.miles!;
    acc.emptyMiles += l.deadheadMiles ?? 0;
    acc.withMiles += l.rate;
    acc.extrasWithMiles += r.billableExtras;
  } else acc.missingMiles++;
}

function finish(a: Acc): Totals {
  const all = a.loadedMiles + a.emptyMiles;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    loads: a.loads, revenue: r2(a.revenue), extras: r2(a.extras), loadedMiles: a.loadedMiles, emptyMiles: a.emptyMiles,
    emptyPct: all ? Math.round((a.emptyMiles / all) * 1000) / 10 : null,
    rpm: a.loadedMiles ? r2(a.withMiles / a.loadedMiles) : null,
    allInRpm: all ? r2((a.withMiles + a.extrasWithMiles) / all) : null,
    missingMiles: a.missingMiles, excluded: a.excluded,
  };
}

/** Revenue, loaded and empty miles, empty % and RPM for a set of loads (the Loads week strip). */
export function milesSummary(loads: Load[], accs: Accessorial[]): Totals {
  const acc = blank();
  for (const l of loads) add(acc, l, accs);
  return finish(acc);
}

/** Same grouping as GET /reports/miles, from the loads on the phone (offline demo). */
export function milesReportLocal(
  loads: Load[], accs: Accessorial[], refs: { drivers: Driver[]; brokers: Broker[]; trucks: Truck[] },
  from: string, to: string, group: 'truck' | 'driver' | 'broker',
): MilesReport {
  const inRange = loads.filter((l) => l.pickupAt >= from && l.pickupAt < to);
  const groups = new Map<string, { label: string; acc: Acc }>();
  for (const l of inRange) {
    const key = (group === 'truck' ? l.truckId : group === 'driver' ? l.driverId : l.brokerId) ?? '';
    const label =
      group === 'truck' ? refs.trucks.find((t) => t.id === key)?.unit ?? (refs.drivers.find((d) => d.id === l.driverId)?.truck || 'No truck')
        : group === 'driver' ? refs.drivers.find((d) => d.id === key)?.name ?? 'No driver'
        : refs.brokers.find((b) => b.id === key)?.name ?? 'No broker';
    const g = groups.get(key) ?? { label, acc: blank() };
    add(g.acc, l, accs);
    groups.set(key, g);
  }
  return {
    from, to, group,
    groups: [...groups.entries()].map(([key, g]) => ({ key, label: g.label, ...finish(g.acc) })).sort((a, b) => b.revenue - a.revenue),
    total: milesSummary(inRange, accs),
  };
}
