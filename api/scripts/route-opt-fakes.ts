// Fake HERE for the route optimization screenshots (geocode, truck routes with tolls, Matrix Routing v8).
// Same shapes as api/test/route-opt.test.ts. Port: FAKE_HERE_PORT (default 4628, what ./dev.sh api points at).
// No fake Mapbox: the map picture falls back to the route sketch.
const PLACES: Record<string, [number, number]> = {
  'dallas, tx': [32.7767, -96.797], 'houston, tx': [29.7604, -95.3698], 'austin, tx': [30.2672, -97.7431], 'san antonio, tx': [29.4241, -98.4936],
  'waco, tx': [31.5493, -97.1467], 'fort worth, tx': [32.7555, -97.3308], 'tyler, tx': [32.3513, -95.3011], 'oklahoma city, ok': [35.4676, -97.5164],
  'memphis, tn': [35.1495, -90.049], 'little rock, ar': [34.7465, -92.2896], 'atlanta, ga': [33.749, -84.388], 'denver, co': [39.7392, -104.9903],
  'el paso, tx': [31.7619, -106.485], 'phoenix, az': [33.4484, -112.074], 'chicago, il': [41.8781, -87.6298], 'nashville, tn': [36.1627, -86.7816],
  'jacksonville, fl': [30.3322, -81.6557], 'kansas city, mo': [39.0997, -94.5786], 'laredo, tx': [27.5306, -99.4803], 'columbus, oh': [39.9612, -82.9988],
  '500 yard rd, dallas, tx 75207': [32.7831, -96.8253],
  '100 elm st, dallas, tx 75201': [32.781, -96.799], '2200 ross ave, dallas, tx 75201': [32.788, -96.798], '300 n akard st, dallas, tx 75201': [32.783, -96.8],
  '4000 belt line rd, addison, tx 75001': [32.953, -96.837], '1500 marilla st, dallas, tx 75201': [32.776, -96.797], '700 n pearl st, dallas, tx 75201': [32.787, -96.797],
  '2000 e lamar blvd, arlington, tx 76006': [32.757, -97.083], '6000 legacy dr, plano, tx 75024': [33.075, -96.824], '3000 n main st, fort worth, tx 76164': [32.79, -97.348],
  '1000 w airport fwy, irving, tx 75062': [32.838, -96.963], '8000 forest ln, dallas, tx 75243': [32.909, -96.75], '400 s houston st, dallas, tx 75202': [32.777, -96.808],
  '2500 n stemmons fwy, dallas, tx 75207': [32.802, -96.832], '1200 s cockrell hill rd, dallas, tx 75211': [32.73, -96.89], '9000 n central expy, dallas, tx 75231': [32.87, -96.77],
  '1 nowhere rd, atlantis, zz 00000': [NaN, NaN],
};
const hav = (a: [number, number], b: [number, number]) => {
  const R = 6371000, r = Math.PI / 180;
  const h = Math.sin(((b[0] - a[0]) * r) / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(((b[1] - a[1]) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const road = (a: [number, number], b: [number, number]) => ({ m: Math.round(hav(a, b) * 1.25), s: Math.round((hav(a, b) * 1.25) / 24) });
const ll = (s: string) => s.split('!')[0].split(',').map(Number) as [number, number];
Bun.serve({
  port: Number(Bun.env.FAKE_HERE_PORT ?? 4628),
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/geocode') {
      const hit = PLACES[(u.searchParams.get('q') ?? '').toLowerCase()];
      return Response.json({ items: hit && Number.isFinite(hit[0]) ? [{ title: 'x', position: { lat: hit[0], lng: hit[1] }, address: { label: u.searchParams.get('q') } }] : [] });
    }
    if (u.pathname === '/matrix') {
      const b = (await req.json()) as any;
      const t: number[] = [], d: number[] = [];
      for (const o of b.origins) for (const x of b.destinations) { const r = road([o.lat, o.lng], [x.lat, x.lng]); t.push(r.s); d.push(r.m); }
      return Response.json({ matrix: { numOrigins: b.origins.length, numDestinations: b.destinations.length, travelTimes: t, distances: d } });
    }
    if (u.pathname === '/routes') {
      const pts = [u.searchParams.get('origin')!, ...u.searchParams.getAll('via'), u.searchParams.get('destination')!].map(ll);
      let L = 0;
      for (let i = 1; i < pts.length; i++) L += road(pts[i - 1], pts[i]).m;
      const D = L / 24;
      if (!(u.searchParams.get('return') ?? '').includes('tolls')) return Response.json({ routes: [{ sections: [{ summary: { length: L, duration: D } }] }] });
      const sec = (len: number, dur: number, tolls: number[]) => ({ summary: { length: Math.round(len), duration: Math.round(dur) }, tolls: tolls.map((v, k) => ({ tollSystem: k ? 'Sam Houston Tollway' : 'Dallas North Tollway', fares: [{ price: { value: v * 1.3 } }, { price: { value: v } }] })) });
      if (u.searchParams.get('avoid[features]') === 'tollRoad') return Response.json({ routes: [{ sections: [sec(L * 1.1, D * 1.12, [])] }] });
      if (u.searchParams.get('routingMode') === 'short') return Response.json({ routes: [{ sections: [sec(L * 0.96, D * 1.15, [4.1])] }] });
      return Response.json({ routes: [{ sections: [sec(L, D * 0.92, [11.5, 6.25])] }, { sections: [sec(L * 1.05, D * 0.95, [])] }] });
    }
    return new Response('?', { status: 404 });
  },
});
console.log('fake HERE on', Bun.env.FAKE_HERE_PORT ?? 4628);
