// StopEvents: positions in, arrive/depart events out, against a load's placed stops.
// Pure: no database, no clock. Any position source can feed it (ELD here, the driver's phone in plan 07).
//
// Rules
//  - Arrive: the first position within radiusMi of the stop.
//  - Depart: the first position beyond exitMi after an arrive. exitMi is larger than radiusMi so that GPS
//    jitter at the edge of the circle doesn't make a truck "leave" and "arrive" again.
//  - A visit shorter than minDwellMin (a truck passing by on the highway) doesn't count.
//  - One visit per stop per load: the first real one.
//  - Personal conveyance / off-duty positions are dropped before anything else.
//  - A gap in the data longer than maxGapMin inside the visit is noted on the event (weaker proof).

export interface Pt { at: string; lat: number; lng: number; personal?: boolean }
export interface StopPoint { index: number; lat: number; lng: number }
export interface StopEvent {
  stopIndex: number;
  kind: 'arrive' | 'depart';
  at: string;
  evidence: { lat: number; lng: number; distMi: number; points: number; gapMin?: number };
}
export interface StopOptions { radiusMi?: number; exitMi?: number; minDwellMin?: number; maxGapMin?: number }

const R_MI = 3958.8;
export function distMi(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R_MI * Math.asin(Math.min(1, Math.sqrt(h)));
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export function detectStopEvents(points: Pt[], stops: StopPoint[], opts: StopOptions = {}): StopEvent[] {
  const radius = opts.radiusMi ?? 0.5;
  const exit = opts.exitMi ?? radius + Math.max(0.25, radius * 0.5);
  const minDwell = (opts.minDwellMin ?? 10) * 60_000;
  const maxGap = (opts.maxGapMin ?? 60) * 60_000;
  const pts = points.filter((p) => !p.personal && Number.isFinite(p.lat) && Number.isFinite(p.lng)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const out: StopEvent[] = [];
  for (const stop of stops) {
    let arrive: { p: Pt; d: number } | null = null;
    let inside = 0, gap = 0, last: Pt | null = null;
    for (const p of pts) {
      const d = distMi(p, stop);
      if (!arrive) {
        if (d <= radius) { arrive = { p, d }; inside = 1; gap = 0; last = p; }
        continue;
      }
      if (d <= exit) {
        inside++;
        gap = Math.max(gap, Date.parse(p.at) - Date.parse(last!.at));
        last = p;
        continue;
      }
      // Left the circle.
      gap = Math.max(gap, Date.parse(p.at) - Date.parse(last!.at));
      if (Date.parse(p.at) - Date.parse(arrive.p.at) < minDwell) { arrive = null; continue; }
      const gapMin = gap > maxGap ? Math.round(gap / 60_000) : undefined;
      out.push({ stopIndex: stop.index, kind: 'arrive', at: arrive.p.at, evidence: { lat: arrive.p.lat, lng: arrive.p.lng, distMi: round(arrive.d), points: inside } });
      out.push({ stopIndex: stop.index, kind: 'depart', at: p.at, evidence: { lat: p.lat, lng: p.lng, distMi: round(d), points: inside, ...(gapMin ? { gapMin } : {}) } });
      arrive = null;
      break;
    }
    // Still there at the last position: an arrive, no depart yet.
    if (arrive && last && Date.parse(last.at) - Date.parse(arrive.p.at) >= 0 && !out.some((e) => e.stopIndex === stop.index))
      out.push({ stopIndex: stop.index, kind: 'arrive', at: arrive.p.at, evidence: { lat: arrive.p.lat, lng: arrive.p.lng, distMi: round(arrive.d), points: inside } });
  }
  return out;
}
