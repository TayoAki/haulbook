// Manual smoke test (not in CI): five known lanes against the real HERE APIs, printed next to rate con miles
// for a person to eyeball. Needs HERE_API_KEY. Costs about 15 HERE transactions per run.
//   HERE_API_KEY=... bun scripts/mileage-smoke.ts
const key = Bun.env.HERE_API_KEY;
if (!key) {
  console.log('Set HERE_API_KEY to run this smoke test.');
  process.exit(0);
}
const GEO = (Bun.env.HERE_GEOCODE_URL ?? 'https://geocode.search.hereapi.com/v1').replace(/\/$/, '');
const ROUTER = (Bun.env.HERE_ROUTER_URL ?? 'https://router.hereapi.com/v8').replace(/\/$/, '');

// Lanes with the miles a rate con gave (from the demo data; replace with real rate cons when you have them).
const LANES: [string, string, number][] = [
  ['Dallas, TX', 'Atlanta, GA', 781],
  ['Memphis, TN', 'Chicago, IL', 532],
  ['Laredo, TX', 'Columbus, OH', 1342],
  ['Kansas City, MO', 'Denver, CO', 605],
  ['Little Rock, AR', 'Louisville, KY', 512],
];

async function geocode(q: string) {
  const r = await fetch(`${GEO}/geocode?q=${encodeURIComponent(q)}&in=countryCode:USA,CAN,MEX&limit=1&apiKey=${key}`);
  const j: any = await r.json();
  const p = j.items?.[0]?.position;
  if (!p) throw new Error(`not found: ${q}`);
  return `${p.lat},${p.lng}`;
}

for (const [from, to, rc] of LANES) {
  try {
    const q = new URLSearchParams({ transportMode: 'truck', routingMode: 'fast', origin: await geocode(from), destination: await geocode(to), return: 'summary', apiKey: key });
    q.set('vehicle[height]', '411');
    q.set('vehicle[grossWeight]', '36287');
    q.set('vehicle[axleCount]', '5');
    const j: any = await (await fetch(`${ROUTER}/routes?${q}`)).json();
    const m = (j.routes?.[0]?.sections ?? []).reduce((t: number, s: any) => t + s.summary.length, 0);
    const mi = Math.round(m / 1609.344);
    const pct = Math.round(((mi - rc) / rc) * 100);
    console.log(`${from.padEnd(18)} → ${to.padEnd(18)} HERE ${String(mi).padStart(5)} mi   rate con ${String(rc).padStart(5)} mi   ${pct >= 0 ? '+' : ''}${pct}%`);
  } catch (e) {
    console.log(`${from} → ${to}: ${(e as Error).message}`);
  }
}
export {};
