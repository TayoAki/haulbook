// Route solver (own code, no paid optimizer). Pure functions: no database, no network, no clock except the time box.
//
//   evaluateSequence(input, order)   one truck, stops in a given order: drive, waits, late minutes, hours, cost
//   optimizeSequence(input)          one truck: best stop order. Exact (branch and bound) up to EXACT_LIMIT free
//                                    stops, otherwise cheapest insertion + 2-opt / or-opt / swap, all with window checks
//   solveRoutes(input)               many trucks, one day (VRP with time windows, capacity, shift end, hours):
//                                    regret insertion + relocate / exchange / 2-opt* / 2-opt, unassigned with reasons
//
// Times are seconds on any common clock (the API uses epoch seconds). The travel matrix is seconds and metres between
// nodes; Infinity (or a negative number) = no truck route. Deterministic: same input, same answer (unless the time box
// is hit first, which `timedOut` reports).

export interface Matrix {
  /** sec[i][j]: drive seconds from node i to node j. */
  sec: number[][];
  /** m[i][j]: metres from node i to node j. */
  m: number[][];
}
export interface TimeWindow {
  /** Earliest start of service (arriving earlier means waiting). */
  start?: number | null;
  /** Latest arrival. */
  end?: number | null;
}

// ---------------------------------------------------------------- one truck

export interface SeqStop {
  key: string;
  node: number;
  serviceSec?: number;
  window?: TimeWindow | null;
  /** Stays at its position in the given order (visited, locked by the office, or the fixed first stop). */
  locked?: boolean;
}
export interface SequenceInput {
  matrix: Matrix;
  /** Where and when the truck starts. Without it the route starts at the first stop, at `startTime`. */
  start?: { node: number } | null;
  startTime: number;
  /** Stops in their current order. */
  stops: SeqStop[];
  /** [a, b]: stop key a must come before stop key b (pickup before delivery). */
  precedence?: [string, string][];
  /** Driving time the driver has left (ELD). Soft: a cost per second over. Hard: a route over it is only used when nothing fits. */
  hos?: { driveSec: number; hard: boolean } | null;
  /** Wall-clock budget for the search. Default 1500 ms. */
  timeLimitMs?: number;
  /** auto (default): exact up to EXACT_LIMIT free stops, heuristic above (then exact if time allows). */
  method?: 'auto' | 'exact' | 'heuristic';
}
export type Violation =
  | { kind: 'late'; key: string; minutes: number }
  | { kind: 'hours'; minutes: number }
  | { kind: 'precedence'; key: string; before: string }
  | { kind: 'no_route'; key: string };
export interface SequenceEval {
  driveSec: number;
  meters: number;
  waitSec: number;
  lateSec: number;
  hosOverSec: number;
  /** Arrival time at each stop, in the order evaluated. */
  arrivals: number[];
  /** Time the last stop's service ends. */
  endTime: number;
  violations: Violation[];
  cost: number;
}

/** Weights of the one-truck objective: drive seconds + these. */
export const WEIGHTS = { wait: 0.2, late: 20, hosSoft: 3, hosHard: 1000, noRoute: 1e9 };
export const EXACT_LIMIT = 9;

/** Seeded random numbers (mulberry32), for deterministic search. */
export function seeded(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ok = (x: number) => Number.isFinite(x) && x >= 0;
const ms = () => performance.now();

/** Evaluate stops in this order (indices into input.stops). Never throws; problems are violations with a cost. */
export function evaluateSequence(input: SequenceInput, order: number[]): SequenceEval {
  const { sec, m } = input.matrix;
  let t = input.startTime, at = input.start ? input.start.node : -1;
  let drive = 0, meters = 0, wait = 0, late = 0, cost = 0;
  const arrivals: number[] = [];
  const violations: Violation[] = [];
  for (const i of order) {
    const s = input.stops[i];
    if (at >= 0) {
      const d = sec[at][s.node];
      if (!ok(d)) { violations.push({ kind: 'no_route', key: s.key }); cost += WEIGHTS.noRoute; }
      else { drive += d; meters += ok(m[at][s.node]) ? m[at][s.node] : 0; t += d; }
    }
    arrivals.push(t);
    const w = s.window;
    if (w?.end != null && t > w.end) { late += t - w.end; violations.push({ kind: 'late', key: s.key, minutes: Math.ceil((t - w.end) / 60) }); }
    if (w?.start != null && t < w.start) { wait += w.start - t; t = w.start; }
    t += s.serviceSec ?? 0;
    at = s.node;
  }
  let hosOver = 0;
  if (input.hos && drive > input.hos.driveSec) {
    hosOver = drive - input.hos.driveSec;
    violations.push({ kind: 'hours', minutes: Math.ceil(hosOver / 60) });
  }
  if (input.precedence?.length) {
    const pos = new Map(order.map((i, p) => [input.stops[i].key, p]));
    for (const [a, b] of input.precedence) {
      const pa = pos.get(a), pb = pos.get(b);
      if (pa !== undefined && pb !== undefined && pa > pb) { violations.push({ kind: 'precedence', key: b, before: a }); cost += WEIGHTS.noRoute; }
    }
  }
  cost += drive + WEIGHTS.wait * wait + WEIGHTS.late * late + (input.hos ? (input.hos.hard ? WEIGHTS.hosHard : WEIGHTS.hosSoft) * hosOver : 0);
  return { driveSec: drive, meters, waitSec: wait, lateSec: late, hosOverSec: hosOver, arrivals, endTime: t, violations, cost };
}

/** Precedence as a "must come after" list per stop index. */
function precedenceIndex(input: SequenceInput) {
  const byKey = new Map(input.stops.map((s, i) => [s.key, i]));
  const after: number[][] = input.stops.map(() => []); // after[b] = stops that must come before b
  for (const [a, b] of input.precedence ?? []) {
    const ia = byKey.get(a), ib = byKey.get(b);
    if (ia !== undefined && ib !== undefined && ia !== ib) after[ib].push(ia);
  }
  return after;
}

const precedenceOk = (order: number[], after: number[][]) => {
  const pos = new Array<number>(after.length).fill(-1);
  order.forEach((i, p) => (pos[i] = p));
  for (let b = 0; b < after.length; b++) for (const a of after[b]) if (pos[a] > pos[b]) return false;
  return true;
};

/** Put the free stops (in this order) into the slots that aren't locked. */
const merge = (slots: (number | null)[], free: number[]) => {
  let k = 0;
  return slots.map((s) => (s === null ? free[k++] : s));
};

export interface SequenceResult {
  order: number[];
  eval: SequenceEval;
  /** Proven best (branch and bound finished). */
  exact: boolean;
  timedOut: boolean;
  /** Orders looked at (for tests and logs). */
  evaluated: number;
  ms: number;
}

/** Best order for one truck. Locked stops keep their positions; the rest are searched. */
export function optimizeSequence(input: SequenceInput): SequenceResult {
  const t0 = ms();
  const deadline = t0 + (input.timeLimitMs ?? 1500);
  const n = input.stops.length;
  const slots = input.stops.map((s, i) => (s.locked ? i : null));
  const freeIdx = slots.map((s, i) => (s === null ? i : -1)).filter((i) => i >= 0);
  const after = precedenceIndex(input);
  const current = input.stops.map((_, i) => i);
  let best = { order: current, eval: evaluateSequence(input, current) };
  let evaluated = 1;
  const consider = (order: number[]) => {
    evaluated++;
    const e = evaluateSequence(input, order);
    if (e.cost < best.eval.cost - 1e-6) { best = { order, eval: e }; return true; }
    return false;
  };
  if (freeIdx.length <= 1) return { ...best, exact: true, timedOut: false, evaluated, ms: ms() - t0 };

  const method = input.method ?? 'auto';
  if (method === 'exact' || (method === 'auto' && freeIdx.length <= EXACT_LIMIT)) {
    const r = branchAndBound(input, slots, after, best.eval.cost, deadline);
    evaluated += r.nodes;
    if (r.order) consider(r.order);
    return { ...best, exact: !r.timedOut, timedOut: r.timedOut, evaluated, ms: ms() - t0 };
  }

  // Heuristic: three starts (current order, cheapest insertion by earliest deadline, nearest neighbour), each improved
  // by 2-opt, or-opt (runs of 1-3, either way round) and swaps, all checked against windows and precedence.
  const starts: number[][] = [freeIdx];
  const byDeadline = [...freeIdx].sort((a, b) => (input.stops[a].window?.end ?? Infinity) - (input.stops[b].window?.end ?? Infinity) || a - b);
  let built: number[] = [];
  for (const s of byDeadline) {
    let bestPos = -1, bestCost = Infinity;
    for (let p = 0; p <= built.length; p++) {
      const trial = [...built.slice(0, p), s, ...built.slice(p)];
      const full = mergePartial(slots, trial);
      if (!precedenceOk(full, afterRestricted(after, new Set(full)))) continue;
      const c = evaluateSequence(input, full).cost;
      evaluated++;
      if (c < bestCost - 1e-6) { bestCost = c; bestPos = p; }
    }
    built = bestPos < 0 ? [...built, s] : [...built.slice(0, bestPos), s, ...built.slice(bestPos)];
  }
  starts.push(built);
  {
    const { sec } = input.matrix;
    const left = new Set(freeIdx), nn: number[] = [];
    let at = input.start ? input.start.node : input.stops[freeIdx[0]].node;
    while (left.size) {
      let pick = -1, d = Infinity;
      for (const i of left) {
        if (after[i].some((a) => left.has(a))) continue;
        const x = ok(sec[at][input.stops[i].node]) ? sec[at][input.stops[i].node] : 1e12;
        if (x < d) { d = x; pick = i; }
      }
      if (pick < 0) pick = Math.min(...left);
      nn.push(pick); left.delete(pick); at = input.stops[pick].node;
    }
    starts.push(nn);
  }
  let timedOut = false;
  for (const start of starts) {
    let free = [...start];
    let cur = precedenceOk(merge(slots, free), after) ? evaluateSequence(input, merge(slots, free)).cost : Infinity;
    consider(merge(slots, free));
    const tryFree = (cand: number[]) => {
      const full = merge(slots, cand);
      if (!precedenceOk(full, after)) return false;
      evaluated++;
      const c = evaluateSequence(input, full).cost;
      if (c < cur - 1e-6) { cur = c; free = cand; consider(full); return true; }
      return false;
    };
    let improved = true;
    while (improved) {
      improved = false;
      if (ms() > deadline) { timedOut = true; break; }
      const k = free.length;
      for (let i = 0; i < k - 1 && !improved; i++)
        for (let j = i + 1; j < k && !improved; j++)
          improved = tryFree([...free.slice(0, i), ...free.slice(i, j + 1).reverse(), ...free.slice(j + 1)]);
      for (let len = 1; len <= 3 && !improved; len++)
        for (let i = 0; i + len <= k && !improved; i++) {
          const seg = free.slice(i, i + len), rest = [...free.slice(0, i), ...free.slice(i + len)];
          for (let p = 0; p <= rest.length && !improved; p++) {
            if (p !== i) improved = tryFree([...rest.slice(0, p), ...seg, ...rest.slice(p)]);
            if (!improved && len > 1) improved = tryFree([...rest.slice(0, p), ...[...seg].reverse(), ...rest.slice(p)]);
          }
        }
      for (let i = 0; i < k - 1 && !improved; i++)
        for (let j = i + 1; j < k && !improved; j++) {
          const c = [...free];
          [c[i], c[j]] = [c[j], c[i]];
          improved = tryFree(c);
        }
    }
    if (timedOut) break;
  }
  // A few stops past the exact limit: try to prove the answer with the time left, starting from the heuristic's cost.
  let exact = false;
  if (method === 'auto' && !timedOut && freeIdx.length <= EXACT_LIMIT + 4) {
    const r = branchAndBound(input, slots, after, best.eval.cost, deadline);
    evaluated += r.nodes;
    if (r.order) consider(r.order);
    exact = !r.timedOut;
    timedOut = r.timedOut;
  }
  return { ...best, exact, timedOut, evaluated, ms: ms() - t0 };
}

/** For insertion: locked stops plus the free stops placed so far, in slot order. */
function mergePartial(slots: (number | null)[], placed: number[]) {
  const out: number[] = [];
  let k = 0;
  for (const s of slots) {
    if (s !== null) out.push(s);
    else if (k < placed.length) out.push(placed[k++]);
  }
  while (k < placed.length) out.push(placed[k++]);
  return out;
}
const afterRestricted = (after: number[][], present: Set<number>) => after.map((list, b) => (present.has(b) ? list.filter((a) => present.has(a)) : []));

/** Exact search over the free slots, pruned by the cost so far plus the cheapest way into each stop left. */
function branchAndBound(input: SequenceInput, slots: (number | null)[], after: number[][], upper: number, deadline: number) {
  const { sec, m } = input.matrix;
  const n = slots.length;
  const stops = input.stops;
  const free = slots.map((s, i) => (s === null ? i : -1)).filter((i) => i >= 0);
  const isFree = new Array<boolean>(n).fill(false);
  for (const i of free) isFree[i] = true;
  // Cheapest drive into each stop from anywhere it could come from (a lower bound on what it adds).
  const minIn = stops.map((s, j) => {
    let best = Infinity;
    if (input.start && ok(sec[input.start.node][s.node])) best = sec[input.start.node][s.node];
    for (let i = 0; i < n; i++) if (i !== j && ok(sec[stops[i].node][s.node])) best = Math.min(best, sec[stops[i].node][s.node]);
    return Number.isFinite(best) ? best : 0;
  });
  const hosW = input.hos ? (input.hos.hard ? WEIGHTS.hosHard : WEIGHTS.hosSoft) : 0;
  const used = new Array<boolean>(n).fill(false);
  const order: number[] = [];
  let bestCost = upper - 1e-6, bestOrder: number[] | null = null, nodes = 0, timedOut = false;
  let freeLeftBound = free.reduce((a, i) => a + minIn[i], 0);

  const rec = (pos: number, at: number, t: number, drive: number, partial: number) => {
    if (timedOut) return;
    if ((++nodes & 4095) === 0 && ms() > deadline) { timedOut = true; return; }
    if (pos === n) {
      const hosOver = input.hos ? Math.max(0, drive - input.hos.driveSec) : 0;
      const total = partial + hosW * hosOver;
      if (total < bestCost) { bestCost = total; bestOrder = [...order]; }
      return;
    }
    const fixed = slots[pos];
    const cands = fixed !== null ? [fixed] : free;
    for (const i of cands) {
      if (used[i]) continue;
      let pre = true;
      for (const a of after[i]) if (!used[a]) { pre = false; break; }
      if (!pre) continue;
      const s = stops[i];
      let tt = t, dd = drive, c = partial;
      if (at >= 0) {
        const d = sec[at][s.node];
        if (!ok(d)) c += WEIGHTS.noRoute; else { dd += d; tt += d; c += d; }
      }
      const w = s.window;
      if (w?.end != null && tt > w.end) c += WEIGHTS.late * (tt - w.end);
      if (w?.start != null && tt < w.start) { c += WEIGHTS.wait * (w.start - tt); tt = w.start; }
      tt += s.serviceSec ?? 0;
      const hosNow = input.hos ? hosW * Math.max(0, dd - input.hos.driveSec) : 0;
      const leftBound = isFree[i] ? freeLeftBound - minIn[i] : freeLeftBound;
      if (c + hosNow + leftBound >= bestCost) continue;
      used[i] = true; order.push(i);
      if (isFree[i]) freeLeftBound -= minIn[i];
      rec(pos + 1, s.node, tt, dd, c);
      if (isFree[i]) freeLeftBound += minIn[i];
      used[i] = false; order.pop();
    }
  };
  void m;
  rec(0, input.start ? input.start.node : -1, input.startTime, 0, 0);
  return { order: bestOrder as number[] | null, nodes, timedOut };
}

// ---------------------------------------------------------------- many trucks, one day

export interface Capacity { pallets?: number | null; weight?: number | null }
export interface Vehicle {
  id: string;
  startNode: number;
  /** Come back here at the end of the day (the yard). Null = the day ends at the last stop. */
  endNode?: number | null;
  shiftStart: number;
  shiftEnd: number;
  capacity?: Capacity | null;
  /** Driving seconds the driver has left (ELD). */
  driveSec?: number | null;
  /** Over the hours: hard = not allowed; soft = allowed at a cost. */
  hosHard?: boolean;
}
export interface Job {
  id: string;
  /** Where the freight goes. */
  node: number;
  serviceSec?: number;
  window?: TimeWindow | null;
  demand?: Capacity | null;
  /** Picked up somewhere first (a load's pickup), on the same truck, before the drop. Without it the freight is on the truck at the start. */
  pickup?: { node: number; serviceSec?: number; window?: TimeWindow | null } | null;
}
export interface VrpInput {
  matrix: Matrix;
  vehicles: Vehicle[];
  jobs: Job[];
  timeLimitMs?: number;
  /** Ruin-and-recreate rounds after the local search (default 400, fewer on big days). */
  lnsRounds?: number;
}
export interface Visit { job: number; kind: 'pickup' | 'drop' }
export interface RouteStop { jobId: string; kind: 'pickup' | 'drop'; node: number; arrive: number; start: number; depart: number }
export interface VrpRoute {
  vehicleId: string;
  stops: RouteStop[];
  driveSec: number;
  meters: number;
  waitSec: number;
  /** End of the day (back at the yard when the truck returns there). */
  endTime: number;
  hosOverSec: number;
  load: { pallets: number; weight: number };
}
export type UnassignedReason = 'capacity' | 'window' | 'shift' | 'hours' | 'no_route' | 'full';
export const REASON_TEXT: Record<UnassignedReason, string> = {
  capacity: 'Bigger than any truck can carry.',
  window: 'No truck can get there inside its time window.',
  shift: "Can't be done before any truck's shift ends.",
  hours: 'Not enough driving hours left on any truck.',
  no_route: 'No truck route to this address.',
  full: 'Every truck is full for the day. Add a truck or move it to another day.',
};
export interface VrpResult {
  routes: VrpRoute[];
  unassigned: { jobId: string; reason: UnassignedReason; text: string }[];
  cost: number;
  timedOut: boolean;
  ms: number;
}

interface RouteEval {
  ok: boolean;
  reason?: UnassignedReason;
  cost: number;
  drive: number;
  meters: number;
  wait: number;
  end: number;
  hosOver: number;
  peak: { pallets: number; weight: number };
}
const VRP_W = { wait: 0.2, hosSoft: 3 };
const UNASSIGNED_COST = 1e7;

/** Check one truck's day and cost it. Hard: windows, capacity, shift end, pairs on the same truck in order, hard hours. */
export function evaluateRoute(input: VrpInput, v: Vehicle, visits: Visit[], out?: RouteStop[]): RouteEval {
  const { sec, m } = input.matrix;
  const jobs = input.jobs;
  // Freight that rides from the start: drops without a pickup.
  let pal = 0, wt = 0;
  for (const x of visits) if (x.kind === 'drop' && !jobs[x.job].pickup) { pal += jobs[x.job].demand?.pallets ?? 0; wt += jobs[x.job].demand?.weight ?? 0; }
  const capP = v.capacity?.pallets ?? Infinity, capW = v.capacity?.weight ?? Infinity;
  const fail = (reason: UnassignedReason): RouteEval => ({ ok: false, reason, cost: Infinity, drive: 0, meters: 0, wait: 0, end: 0, hosOver: 0, peak: { pallets: 0, weight: 0 } });
  if (pal > capP || wt > capW) return fail('capacity');
  let peakP = pal, peakW = wt;
  let t = v.shiftStart, at = v.startNode, drive = 0, meters = 0, wait = 0;
  const picked = new Set<number>();
  for (const x of visits) {
    const j = jobs[x.job];
    const node = x.kind === 'pickup' ? j.pickup!.node : j.node;
    const w = x.kind === 'pickup' ? j.pickup!.window : j.window;
    const svc = (x.kind === 'pickup' ? j.pickup!.serviceSec : j.serviceSec) ?? 0;
    const d = sec[at][node];
    if (!ok(d)) return fail('no_route');
    drive += d; meters += ok(m[at][node]) ? m[at][node] : 0; t += d;
    if (w?.end != null && t > w.end) return fail('window');
    const arrive = t;
    if (w?.start != null && t < w.start) { wait += w.start - t; t = w.start; }
    const start = t;
    t += svc;
    if (x.kind === 'pickup') {
      picked.add(x.job);
      pal += j.demand?.pallets ?? 0; wt += j.demand?.weight ?? 0;
      if (pal > capP || wt > capW) return fail('capacity');
      peakP = Math.max(peakP, pal); peakW = Math.max(peakW, wt);
    } else {
      if (j.pickup && !picked.has(x.job)) return fail('no_route');
      pal -= j.demand?.pallets ?? 0; wt -= j.demand?.weight ?? 0;
    }
    out?.push({ jobId: j.id, kind: x.kind, node, arrive, start, depart: t });
    at = node;
  }
  if (v.endNode != null && visits.length) {
    const d = sec[at][v.endNode];
    if (!ok(d)) return fail('no_route');
    drive += d; meters += ok(m[at][v.endNode]) ? m[at][v.endNode] : 0; t += d;
  }
  if (t > v.shiftEnd) return fail('shift');
  let hosOver = 0;
  if (v.driveSec != null && drive > v.driveSec) {
    if (v.hosHard) return fail('hours');
    hosOver = drive - v.driveSec;
  }
  // Pickups must be dropped on the same truck.
  for (const x of visits) if (x.kind === 'pickup' && !visits.some((y) => y.kind === 'drop' && y.job === x.job)) return fail('no_route');
  return { ok: true, cost: visits.length ? drive + VRP_W.wait * wait + VRP_W.hosSoft * hosOver : 0, drive, meters, wait, end: t, hosOver, peak: { pallets: peakP, weight: peakW } };
}

/** Many trucks, one day. Every job ends up on a route or in `unassigned` with a reason. */
export function solveRoutes(input: VrpInput): VrpResult {
  const t0 = ms();
  const deadline = t0 + (input.timeLimitMs ?? 1800);
  const V = input.vehicles.length;
  const routes: Visit[][] = input.vehicles.map(() => []);
  const costs: number[] = new Array(V).fill(0);
  const evalR = (r: number, visits: Visit[]) => evaluateRoute(input, input.vehicles[r], visits);
  const jobVisits = (j: number): Visit[] => (input.jobs[j].pickup ? [{ job: j, kind: 'pickup' }, { job: j, kind: 'drop' }] : [{ job: j, kind: 'drop' }]);

  /** Cheapest way to put job j into route r: { delta, visits } or null. */
  const bestInsert = (r: number, j: number): { delta: number; visits: Visit[] } | null => {
    const cur = routes[r], base = costs[r];
    let best: { delta: number; visits: Visit[] } | null = null;
    if (input.jobs[j].pickup) {
      for (let p = 0; p <= cur.length; p++)
        for (let q = p; q <= cur.length; q++) {
          const vis = [...cur.slice(0, p), { job: j, kind: 'pickup' as const }, ...cur.slice(p, q), { job: j, kind: 'drop' as const }, ...cur.slice(q)];
          const e = evalR(r, vis);
          if (e.ok && (!best || e.cost - base < best.delta - 1e-9)) best = { delta: e.cost - base, visits: vis };
        }
    } else {
      for (let p = 0; p <= cur.length; p++) {
        const vis = [...cur.slice(0, p), { job: j, kind: 'drop' as const }, ...cur.slice(p)];
        const e = evalR(r, vis);
        if (e.ok && (!best || e.cost - base < best.delta - 1e-9)) best = { delta: e.cost - base, visits: vis };
      }
    }
    return best;
  };

  // ---- construction: regret-2 insertion, with a cache per (job, route) refreshed for the route that changed
  let unassigned = input.jobs.map((_, j) => j);
  let timedOut = false;
  const insertAll = () => {
    const cache = new Map<number, ({ delta: number; visits: Visit[] } | null)[]>();
    for (const j of unassigned) cache.set(j, routes.map((_, r) => bestInsert(r, j)));
    const left = new Set(unassigned);
    const stuck: number[] = [];
    while (left.size) {
      if (ms() > deadline) { timedOut = true; break; }
      let pick = -1, pickR = -1, pickRegret = -Infinity, pickDelta = Infinity;
      for (const j of left) {
        const opts = cache.get(j)!;
        let b1 = Infinity, b2 = Infinity, r1 = -1;
        opts.forEach((o, r) => {
          if (!o) return;
          if (o.delta < b1) { b2 = b1; b1 = o.delta; r1 = r; } else if (o.delta < b2) b2 = o.delta;
        });
        if (r1 < 0) continue;
        const regret = (Number.isFinite(b2) ? b2 : 1e9) - b1;
        if (regret > pickRegret + 1e-9 || (Math.abs(regret - pickRegret) <= 1e-9 && b1 < pickDelta)) { pick = j; pickR = r1; pickRegret = regret; pickDelta = b1; }
      }
      if (pick < 0) { stuck.push(...left); break; }
      const ins = cache.get(pick)![pickR]!;
      routes[pickR] = ins.visits;
      costs[pickR] = evalR(pickR, ins.visits).cost;
      left.delete(pick);
      for (const j of left) cache.get(j)![pickR] = bestInsert(pickR, j);
    }
    unassigned = [...stuck, ...(timedOut ? [...left].filter((j) => !stuck.includes(j)) : [])];
  };
  insertAll();

  // ---- local search
  const total = () => costs.reduce((a, b) => a + b, 0);
  const setRoute = (r: number, vis: Visit[], c: number) => { routes[r] = vis; costs[r] = c; };
  const without = (vis: Visit[], j: number) => vis.filter((x) => x.job !== j);
  const localSearch = () => {
  let improved = true;
  while (improved && !timedOut) {
    improved = false;
    // relocate: take a job out and put it at its best place on any truck (pairs move together)
    for (let r = 0; r < V && !timedOut; r++) {
      for (const j of [...new Set(routes[r].map((x) => x.job))]) {
        if (ms() > deadline) { timedOut = true; break; }
        if (!routes[r].some((x) => x.job === j)) continue;
        const rest = without(routes[r], j);
        const eRest = evalR(r, rest);
        if (!eRest.ok) continue;
        const saved = costs[r] - eRest.cost;
        const keep = { vis: routes[r], c: costs[r] };
        setRoute(r, rest, eRest.cost);
        let best: { r: number; delta: number; visits: Visit[] } | null = null;
        for (let r2 = 0; r2 < V; r2++) {
          const b = bestInsert(r2, j);
          if (b && (!best || b.delta < best.delta - 1e-9)) best = { r: r2, delta: b.delta, visits: b.visits };
        }
        if (best && best.delta < saved - 1e-6) {
          setRoute(best.r, best.visits, evalR(best.r, best.visits).cost);
          improved = true;
        } else setRoute(r, keep.vis, keep.c);
      }
    }
    if (improved || timedOut) continue;
    // exchange: swap two single-stop jobs between trucks
    outer: for (let a = 0; a < V; a++)
      for (let b = a + 1; b < V; b++)
        for (let i = 0; i < routes[a].length; i++) {
          if (input.jobs[routes[a][i].job].pickup) continue;
          for (let k = 0; k < routes[b].length; k++) {
            if (input.jobs[routes[b][k].job].pickup) continue;
            if (ms() > deadline) { timedOut = true; break outer; }
            const na = [...routes[a]], nb = [...routes[b]];
            [na[i], nb[k]] = [nb[k], na[i]];
            const ea = evalR(a, na);
            if (!ea.ok) continue;
            const eb = evalR(b, nb);
            if (!eb.ok) continue;
            if (ea.cost + eb.cost < costs[a] + costs[b] - 1e-6) { setRoute(a, na, ea.cost); setRoute(b, nb, eb.cost); improved = true; break outer; }
          }
        }
    if (improved || timedOut) continue;
    // 2-opt*: swap the tails of two trucks' days
    outer2: for (let a = 0; a < V; a++)
      for (let b = a + 1; b < V; b++)
        for (let i = 0; i <= routes[a].length; i++)
          for (let k = 0; k <= routes[b].length; k++) {
            if (i === routes[a].length && k === routes[b].length) continue;
            if (ms() > deadline) { timedOut = true; break outer2; }
            const na = [...routes[a].slice(0, i), ...routes[b].slice(k)], nb = [...routes[b].slice(0, k), ...routes[a].slice(i)];
            const ea = evalR(a, na);
            if (!ea.ok) continue;
            const eb = evalR(b, nb);
            if (!eb.ok) continue;
            if (ea.cost + eb.cost < costs[a] + costs[b] - 1e-6) { setRoute(a, na, ea.cost); setRoute(b, nb, eb.cost); improved = true; break outer2; }
          }
    if (improved || timedOut) continue;
    // 2-opt within one truck's day
    outer3: for (let r = 0; r < V; r++) {
      const vis = routes[r];
      for (let i = 0; i < vis.length - 1; i++)
        for (let k = i + 1; k < vis.length; k++) {
          if (ms() > deadline) { timedOut = true; break outer3; }
          const nv = [...vis.slice(0, i), ...vis.slice(i, k + 1).reverse(), ...vis.slice(k + 1)];
          const e = evalR(r, nv);
          if (e.ok && e.cost < costs[r] - 1e-6) { setRoute(r, nv, e.cost); improved = true; break outer3; }
        }
    }
    // a better day may make room for jobs left out
    if (!improved && unassigned.length && !timedOut) {
      const before = unassigned.length;
      insertAll();
      improved = unassigned.length < before;
    }
  }

  };
  localSearch();

  // ---- ruin and recreate (large neighbourhood search): take out a few related jobs, put them back by regret,
  // keep the day if it got cheaper. A fixed seed and a fixed number of rounds keep it deterministic.
  const objective = () => total() + UNASSIGNED_COST * unassigned.length;
  const rand = seeded(0x5eed + input.jobs.length);
  const J = input.jobs.length;
  const rounds = J <= 1 ? 0 : Math.min(input.lnsRounds ?? 400, Math.ceil(40000 / J));
  const nodeOf = (j: number) => input.jobs[j].node;
  for (let it = 0; it < rounds && !timedOut; it++) {
    if (ms() > deadline) { timedOut = true; break; }
    const placed = routes.flatMap((vis) => vis.filter((x) => x.kind === 'drop').map((x) => x.job));
    if (!placed.length) break;
    const k = Math.max(2, Math.min(placed.length, 2 + Math.floor(rand() * Math.min(10, Math.ceil(placed.length * 0.3)))));
    let take: number[];
    if (it % 2 === 0) {
      // related: a job and its nearest neighbours
      const seed = placed[Math.floor(rand() * placed.length)];
      take = [...placed].sort((a, b) => input.matrix.sec[nodeOf(seed)][nodeOf(a)] - input.matrix.sec[nodeOf(seed)][nodeOf(b)] || a - b).slice(0, k);
    } else {
      const pool = [...placed];
      take = [];
      while (take.length < k && pool.length) take.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
    }
    const snap = { routes: routes.map((r) => r), costs: [...costs], unassigned: [...unassigned], obj: objective() };
    const gone = new Set(take);
    for (let r = 0; r < V; r++) {
      if (!routes[r].some((x) => gone.has(x.job))) continue;
      const vis = routes[r].filter((x) => !gone.has(x.job));
      routes[r] = vis;
      costs[r] = evalR(r, vis).cost;
    }
    unassigned = [...unassigned, ...take];
    insertAll();
    if (objective() < snap.obj - 1e-6) continue;
    for (let r = 0; r < V; r++) { routes[r] = snap.routes[r]; costs[r] = snap.costs[r]; }
    unassigned = snap.unassigned;
  }
  localSearch();

  // ---- report
  const out: VrpRoute[] = routes.map((vis, r) => {
    const stops: RouteStop[] = [];
    const e = evaluateRoute(input, input.vehicles[r], vis, stops);
    return { vehicleId: input.vehicles[r].id, stops, driveSec: e.drive, meters: e.meters, waitSec: e.wait, endTime: vis.length ? e.end : input.vehicles[r].shiftStart, hosOverSec: e.hosOver, load: e.peak };
  });
  const un = unassigned.sort((a, b) => a - b).map((j) => {
    const reason = whyUnassigned(input, j, jobVisits(j));
    return { jobId: input.jobs[j].id, reason, text: REASON_TEXT[reason] };
  });
  return { routes: out, unassigned: un, cost: total() + UNASSIGNED_COST * un.length, timedOut, ms: ms() - t0 };
}

/** Why a job is left out: what stops it on its own on every truck, else the trucks are full. */
function whyUnassigned(input: VrpInput, j: number, visits: Visit[]): UnassignedReason {
  const seen = new Map<UnassignedReason, number>();
  for (const v of input.vehicles) {
    const e = evaluateRoute(input, v, visits);
    if (e.ok) return 'full';
    seen.set(e.reason!, (seen.get(e.reason!) ?? 0) + 1);
  }
  if (!input.vehicles.length) return 'full';
  // The most common reason; ties go to the more specific one.
  const order: UnassignedReason[] = ['capacity', 'no_route', 'window', 'hours', 'shift', 'full'];
  return [...seen.entries()].sort((a, b) => b[1] - a[1] || order.indexOf(a[0]) - order.indexOf(b[0]))[0][0];
}
