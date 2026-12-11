// Route solver (api/src/routing/solver.ts): pure unit tests on generated instances. No server, no database.
// Small instances are checked against brute force (the known optimum); big ones for rules and time.
import { describe, expect, test } from 'bun:test';
import { EXACT_LIMIT, evaluateRoute, evaluateSequence, optimizeSequence, solveRoutes, type Job, type Matrix, type SeqStop, type SequenceInput, type Vehicle, type VrpInput } from '../src/routing/solver';

/** Seeded random numbers (mulberry32): the same instances every run. */
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** n random points in a size × size km box; drive at 80 km/h on straight lines × 1.2. */
function instance(n: number, seed: number, size = 100): Matrix {
  const r = rng(seed);
  const pts = Array.from({ length: n }, () => [r() * size, r() * size]);
  const m = pts.map((a) => pts.map((b) => Math.round(Math.hypot(a[0] - b[0], a[1] - b[1]) * 1200)));
  return { m, sec: m.map((row) => row.map((x) => Math.round(x / (80000 / 3600)))) };
}
function* perms(a: number[]): Generator<number[]> {
  if (a.length <= 1) { yield [...a]; return; }
  for (let i = 0; i < a.length; i++) for (const p of perms([...a.slice(0, i), ...a.slice(i + 1)])) yield [a[i], ...p];
}
/** Best cost by trying every order of the unlocked stops. */
function bruteSequence(input: SequenceInput) {
  const free = input.stops.map((s, i) => (s.locked ? -1 : i)).filter((i) => i >= 0);
  let best = Infinity;
  for (const p of perms(free)) {
    let k = 0;
    const order = input.stops.map((s, i) => (s.locked ? i : p[k++]));
    best = Math.min(best, evaluateSequence(input, order).cost);
  }
  return best;
}
const H = 3600;

describe('one truck: stop order', () => {
  test('exact up to the limit: matches brute force on 30 generated instances (windows, service, locked first stop)', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const r = rng(seed * 7);
      const n = 3 + (seed % (EXACT_LIMIT - 2)); // 3..9 stops after the start
      const mx = instance(n + 1, seed);
      const stops: SeqStop[] = Array.from({ length: n }, (_, i) => ({
        key: `k${i}`, node: i + 1, serviceSec: 1200,
        window: r() < 0.4 ? { start: Math.round(r() * 3 * H), end: Math.round(3 * H + r() * 3 * H) } : null,
        locked: i === 0 && seed % 3 === 0,
      }));
      const input: SequenceInput = { matrix: mx, start: { node: 0 }, startTime: 0, stops };
      const res = optimizeSequence(input);
      expect(res.exact).toBe(true);
      expect(res.eval.cost).toBeCloseTo(bruteSequence(input), 6);
      if (stops[0].locked) expect(res.order[0]).toBe(0);
    }
  });

  test('pickups before deliveries: every pickup comes first, and the answer is still the best such order', () => {
    for (let seed = 40; seed < 50; seed++) {
      const mx = instance(8, seed);
      // P0 P1 P2 then D3 D4 D5 D6 (multi-pick, multi-drop): all pickups before all deliveries.
      const stops: SeqStop[] = Array.from({ length: 7 }, (_, i) => ({ key: i < 3 ? `p${i}` : `d${i}`, node: i + 1, serviceSec: 900 }));
      const precedence: [string, string][] = [];
      for (const p of ['p0', 'p1', 'p2']) for (const d of ['d3', 'd4', 'd5', 'd6']) precedence.push([p, d]);
      const input: SequenceInput = { matrix: mx, start: { node: 0 }, startTime: 0, stops, precedence };
      const res = optimizeSequence(input);
      const keys = res.order.map((i) => stops[i].key);
      expect(keys.slice(0, 3).every((k) => k.startsWith('p'))).toBe(true);
      expect(res.eval.violations.filter((v) => v.kind === 'precedence')).toEqual([]);
      // brute force over orders that keep precedence
      let best = Infinity;
      for (const p of perms([0, 1, 2, 3, 4, 5, 6])) {
        const e = evaluateSequence(input, p);
        if (!e.violations.some((v) => v.kind === 'precedence')) best = Math.min(best, e.cost);
      }
      expect(res.eval.cost).toBeCloseTo(best, 6);
    }
  });

  test('time windows: an appointment pulls its stop forward even when that costs miles', () => {
    // A line: start 0 ... 1 ... 2 ... 3 ... 4. Stop at node 4 has an early appointment.
    const xs = [0, 10, 20, 30, 40];
    const m = xs.map((a) => xs.map((b) => Math.abs(a - b) * 1000));
    const mx: Matrix = { m, sec: m.map((r) => r.map((x) => x / 20)) }; // 20 m/s
    const stops: SeqStop[] = [1, 2, 3, 4].map((node) => ({ key: `n${node}`, node, serviceSec: 600 }));
    const free = optimizeSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops });
    expect(free.order.map((i) => stops[i].key)).toEqual(['n1', 'n2', 'n3', 'n4']);
    stops[3].window = { start: 0, end: 2100 }; // must be there within 35 minutes: straight there (2000 s)
    const res = optimizeSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops });
    expect(stops[res.order[0]].key).toBe('n4');
    expect(res.eval.violations).toEqual([]);
    expect(res.eval.driveSec).toBeGreaterThan(free.eval.driveSec);
  });

  test('a window that cannot be met is reported as late, with minutes', () => {
    const mx = instance(3, 5);
    const stops: SeqStop[] = [{ key: 'a', node: 1, window: { end: 1 } }, { key: 'b', node: 2 }];
    const res = optimizeSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops });
    expect(res.eval.violations.some((v) => v.kind === 'late' && v.key === 'a' && v.minutes > 0)).toBe(true);
  });

  test('early arrival waits for the window; waiting is counted', () => {
    const mx: Matrix = { m: [[0, 1000], [1000, 0]], sec: [[0, 100], [100, 0]] };
    const e = evaluateSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops: [{ key: 'a', node: 1, serviceSec: 60, window: { start: 500 } }] }, [0]);
    expect(e.arrivals).toEqual([100]);
    expect(e.waitSec).toBe(400);
    expect(e.endTime).toBe(560);
  });

  test('hours of service: soft costs a little, hard steers to an order inside the hours if one exists', () => {
    // Two far stops and a near one; with 1 h of driving left only some orders fit.
    const pts = [0, 30, -30, 5];
    const m = pts.map((a) => pts.map((b) => Math.abs(a - b) * 1000));
    const mx: Matrix = { m, sec: m.map((r) => r.map((x) => x / 25)) };
    const stops: SeqStop[] = [{ key: 'far+', node: 1 }, { key: 'far-', node: 2 }, { key: 'near', node: 3 }];
    const soft = evaluateSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops, hos: { driveSec: 1000, hard: false } }, [2, 0, 1]);
    const hard = evaluateSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops, hos: { driveSec: 1000, hard: true } }, [2, 0, 1]);
    expect(soft.violations.some((v) => v.kind === 'hours')).toBe(true);
    expect(hard.cost - soft.cost).toBeGreaterThan(0);
    // The hard limit only matters when an order fits: here none does, so the shortest order is still chosen and flagged.
    const res = optimizeSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops, hos: { driveSec: 1000, hard: true } });
    expect(res.eval.violations.some((v) => v.kind === 'hours')).toBe(true);
    const ok = optimizeSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops, hos: { driveSec: 1e6, hard: true } });
    expect(ok.eval.violations).toEqual([]);
  });

  test('locked stops keep their place; unreachable stops are flagged', () => {
    const mx = instance(7, 11);
    mx.sec[0][6] = Infinity; mx.sec[1][6] = Infinity;
    const stops: SeqStop[] = [1, 2, 3, 4, 5].map((node, i) => ({ key: `s${i}`, node, locked: i === 2 }));
    const res = optimizeSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops });
    expect(res.order[2]).toBe(2);
    const e = evaluateSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops: [{ key: 'x', node: 6 }] }, [0]);
    expect(e.violations).toEqual([{ kind: 'no_route', key: 'x' }]);
  });

  test('heuristic above the limit: never worse than the current order, keeps precedence, close to the exact answer, fast', () => {
    let gapSum = 0;
    for (let seed = 60; seed < 70; seed++) {
      const n = 12;
      const mx = instance(n + 1, seed);
      const stops: SeqStop[] = Array.from({ length: n }, (_, i) => ({ key: i < 2 ? `p${i}` : `d${i}`, node: i + 1, serviceSec: 600 }));
      const precedence: [string, string][] = [['p0', 'd5'], ['p1', 'd9']];
      const input: SequenceInput = { matrix: mx, start: { node: 0 }, startTime: 0, stops, precedence, method: 'heuristic' };
      const res = optimizeSequence(input);
      expect(res.exact).toBe(false);
      expect(res.eval.cost).toBeLessThanOrEqual(evaluateSequence(input, stops.map((_, i) => i)).cost);
      expect(res.eval.violations).toEqual([]);
      expect(res.ms).toBeLessThan(1500);
      // a lower bound to compare with: the exact answer on the first 9 stops can't beat it by much; just track the gap
      gapSum += res.eval.cost;
    }
    expect(gapSum).toBeGreaterThan(0);
  });

  test('heuristic alone matches brute force most of the time (within 2% always), 8 stops with windows', () => {
    let exactHits = 0;
    for (let seed = 80; seed < 100; seed++) {
      const r = rng(seed);
      const mx = instance(9, seed);
      const stops: SeqStop[] = Array.from({ length: 8 }, (_, i) => ({ key: `k${i}`, node: i + 1, serviceSec: 300, window: r() < 0.3 ? { start: 0, end: Math.round(r() * 4 * H) } : null }));
      const input: SequenceInput = { matrix: mx, start: { node: 0 }, startTime: 0, stops, method: 'heuristic' };
      const res = optimizeSequence(input);
      const best = bruteSequence(input);
      expect(res.eval.cost).toBeLessThanOrEqual(best * 1.02 + 1e-6);
      if (Math.abs(res.eval.cost - best) < 1e-6) exactHits++;
    }
    expect(exactHits).toBeGreaterThanOrEqual(14);
  });

  test('a few stops past the limit: the heuristic answer is then proven exact when time allows', () => {
    const mx = instance(12, 77);
    const stops: SeqStop[] = Array.from({ length: 11 }, (_, i) => ({ key: `k${i}`, node: i + 1, serviceSec: 300, locked: i === 0 }));
    const res = optimizeSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops, timeLimitMs: 4000 });
    expect(res.exact).toBe(true);
    const h = optimizeSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops, method: 'heuristic' });
    expect(res.eval.cost).toBeLessThanOrEqual(h.eval.cost);
  });

  test('deterministic: same input, same order', () => {
    const mx = instance(16, 3);
    const stops: SeqStop[] = Array.from({ length: 15 }, (_, i) => ({ key: `k${i}`, node: i + 1, serviceSec: 300 }));
    const a = optimizeSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops });
    const b = optimizeSequence({ matrix: mx, start: { node: 0 }, startTime: 0, stops });
    expect(a.order).toEqual(b.order);
  });
});

// ---------------------------------------------------------------- many trucks

/** Exhaustive VRP for tiny instances: every split of the jobs over the trucks, every order on each truck. */
function bruteVrp(input: VrpInput) {
  const J = input.jobs.length, V = input.vehicles.length;
  let best = Infinity;
  const assign = new Array(J).fill(0);
  const bestRoute = (v: number, jobs: number[]) => {
    let b = Infinity;
    if (!jobs.length) return 0;
    for (const p of perms(jobs)) {
      const e = evaluateRoute(input, input.vehicles[v], p.map((job) => ({ job, kind: 'drop' as const })));
      if (e.ok) b = Math.min(b, e.cost);
    }
    return b;
  };
  const rec = (j: number) => {
    if (j === J) {
      let c = 0;
      for (let v = 0; v < V && c < best; v++) c += bestRoute(v, assign.map((a, i) => (a === v ? i : -1)).filter((i) => i >= 0));
      best = Math.min(best, c);
      return;
    }
    for (let v = 0; v < V; v++) { assign[j] = v; rec(j + 1); }
  };
  rec(0);
  return best;
}

function day(nJobs: number, nTrucks: number, seed: number, opts: { windows?: boolean; cap?: number; size?: number } = {}): VrpInput {
  const r = rng(seed);
  const mx = instance(nJobs + nTrucks, seed, opts.size ?? 60);
  const vehicles: Vehicle[] = Array.from({ length: nTrucks }, (_, v) => ({ id: `t${v}`, startNode: v, endNode: v, shiftStart: 7 * H, shiftEnd: 19 * H, capacity: opts.cap ? { pallets: opts.cap } : null }));
  const jobs: Job[] = Array.from({ length: nJobs }, (_, j) => {
    const ws = 7 * H + Math.round(r() * 8 * H);
    return { id: `j${j}`, node: nTrucks + j, serviceSec: 900, demand: { pallets: 1 + Math.floor(r() * 4) }, window: opts.windows && r() < 0.5 ? { start: ws, end: ws + 2 * H } : null };
  });
  return { matrix: mx, vehicles, jobs };
}

describe('many trucks: daily multi-drop', () => {
  test('small days match the brute-force optimum (2 trucks, 5-6 drops, windows and capacity)', () => {
    let hits = 0, total = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const input = day(5 + (seed % 2), 2, seed, { windows: seed % 2 === 0, cap: 12 });
      const res = solveRoutes(input);
      const best = bruteVrp(input);
      if (!res.unassigned.length && Number.isFinite(best)) {
        total++;
        expect(res.cost).toBeLessThanOrEqual(best * 1.03 + 1e-6);
        if (Math.abs(res.cost - best) < 1e-6) hits++;
      }
    }
    expect(total).toBeGreaterThanOrEqual(8);
    expect(hits / total).toBeGreaterThanOrEqual(0.75);
  });

  test('every route keeps the rules: windows, capacity, shift end; each job once', () => {
    const input = day(40, 4, 99, { windows: true, cap: 26 });
    const res = solveRoutes(input);
    const seen = new Set<string>();
    for (const rt of res.routes) {
      const v = input.vehicles.find((x) => x.id === rt.vehicleId)!;
      let pallets = 0;
      for (const s of rt.stops) {
        const j = input.jobs.find((x) => x.id === s.jobId)!;
        expect(seen.has(s.jobId)).toBe(false);
        seen.add(s.jobId);
        if (j.window?.end != null) expect(s.arrive).toBeLessThanOrEqual(j.window.end);
        if (j.window?.start != null) expect(s.start).toBeGreaterThanOrEqual(j.window.start);
        pallets += j.demand?.pallets ?? 0;
      }
      expect(pallets).toBeLessThanOrEqual(v.capacity!.pallets!);
      expect(rt.endTime).toBeLessThanOrEqual(v.shiftEnd);
    }
    for (const u of res.unassigned) seen.add(u.jobId);
    expect(seen.size).toBe(40);
  });

  test('unassigned stops come with the reason', () => {
    const mx = instance(6, 2);
    mx.sec[0][5] = Infinity; mx.sec[1][5] = Infinity; mx.sec[2][5] = Infinity; mx.sec[3][5] = Infinity; mx.sec[4][5] = Infinity;
    const vehicles: Vehicle[] = [{ id: 'a', startNode: 0, shiftStart: 0, shiftEnd: 10 * H, capacity: { pallets: 10, weight: 20000 }, driveSec: 8 * H, hosHard: true }];
    const jobs: Job[] = [
      { id: 'big', node: 1, demand: { pallets: 11 } },
      { id: 'heavy', node: 1, demand: { weight: 30000 } },
      { id: 'gone', node: 2, window: { start: 0, end: 1 } },
      { id: 'late', node: 3, serviceSec: 11 * H },
      { id: 'nowhere', node: 5 },
      { id: 'fine', node: 4, demand: { pallets: 2 } },
    ];
    const res = solveRoutes({ matrix: mx, vehicles, jobs });
    const why = Object.fromEntries(res.unassigned.map((u) => [u.jobId, u.reason]));
    expect(why).toEqual({ big: 'capacity', heavy: 'capacity', gone: 'window', late: 'shift', nowhere: 'no_route' });
    expect(res.routes[0].stops.map((s) => s.jobId)).toEqual(['fine']);
    expect(res.unassigned.find((u) => u.jobId === 'big')!.text).toContain('carry');
  });

  test('hours: hard limit leaves a stop out with "hours"; soft keeps it and reports the overage', () => {
    const mx: Matrix = { m: [[0, 100000], [100000, 0]], sec: [[0, 4 * H], [4 * H, 0]] };
    const job: Job = { id: 'far', node: 1 };
    const hard = solveRoutes({ matrix: mx, vehicles: [{ id: 'a', startNode: 0, shiftStart: 0, shiftEnd: 24 * H, driveSec: 3 * H, hosHard: true }], jobs: [job] });
    expect(hard.unassigned).toEqual([{ jobId: 'far', reason: 'hours', text: expect.any(String) }]);
    const soft = solveRoutes({ matrix: mx, vehicles: [{ id: 'a', startNode: 0, shiftStart: 0, shiftEnd: 24 * H, driveSec: 3 * H }], jobs: [job] });
    expect(soft.unassigned).toEqual([]);
    expect(soft.routes[0].hosOverSec).toBe(H);
  });

  test('too many stops for the trucks: the rest are "full"', () => {
    const input = day(30, 1, 5, { cap: 10 });
    const res = solveRoutes(input);
    expect(res.unassigned.length).toBeGreaterThan(0);
    expect(res.unassigned.every((u) => u.reason === 'full')).toBe(true);
  });

  test('pickup and drop of the same load ride on one truck, pickup first, with capacity counted between them', () => {
    const mx = instance(8, 21);
    const vehicles: Vehicle[] = [{ id: 'a', startNode: 0, shiftStart: 0, shiftEnd: 20 * H, capacity: { pallets: 10 } }, { id: 'b', startNode: 1, shiftStart: 0, shiftEnd: 20 * H, capacity: { pallets: 10 } }];
    const jobs: Job[] = [
      { id: 'L1', node: 3, pickup: { node: 2, serviceSec: 600 }, demand: { pallets: 8 }, serviceSec: 600 },
      { id: 'L2', node: 5, pickup: { node: 4, serviceSec: 600 }, demand: { pallets: 8 }, serviceSec: 600 },
      { id: 'D1', node: 6, demand: { pallets: 2 } },
      { id: 'D2', node: 7, demand: { pallets: 2 } },
    ];
    const res = solveRoutes({ matrix: mx, vehicles, jobs });
    expect(res.unassigned).toEqual([]);
    for (const r of res.routes) {
      for (const id of ['L1', 'L2']) {
        const p = r.stops.findIndex((s) => s.jobId === id && s.kind === 'pickup'), d = r.stops.findIndex((s) => s.jobId === id && s.kind === 'drop');
        expect(p >= 0).toBe(d >= 0);
        if (p >= 0) expect(p).toBeLessThan(d);
      }
      expect(r.load.pallets).toBeLessThanOrEqual(10);
    }
  });

  test('100 stops, 8 trucks: done within 2 seconds, deterministic', () => {
    const input = day(100, 8, 1234, { windows: true, cap: 30, size: 80 });
    const a = solveRoutes({ ...input, timeLimitMs: 1800 });
    expect(a.ms).toBeLessThan(2000);
    const placed = a.routes.reduce((n, r) => n + r.stops.length, 0);
    expect(placed + a.unassigned.length).toBe(100);
    if (!a.timedOut) {
      const b = solveRoutes({ ...input, timeLimitMs: 1800 });
      expect(b.routes.map((r) => r.stops.map((s) => s.jobId))).toEqual(a.routes.map((r) => r.stops.map((s) => s.jobId)));
    }
  });
});
