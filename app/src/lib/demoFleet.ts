/**
 * Offline demo fleet for the Map (the live map needs the server and a Mapbox token). Positions follow the sample
 * company's loads in data/mock.ts: Truck 12 is on SF-48377 Houston → Nashville, Truck 7 delivered in St. Louis this
 * morning, Truck 3 last reported near Atlanta, Truck 21 is the spare. Pure, so tests can check it.
 */
import type { MapData, TruckCard, TruckOnMap, TruckState } from '../api/track';

type LngLat = [number, number];

/** A truck's trail today, oldest first (lng, lat). Roughly US-59 → I-30 for Truck 12. */
const TRAILS: Record<string, LngLat[]> = {
  'demo-t1': [[-95.37, 29.76], [-95.10, 30.33], [-94.73, 31.34], [-94.37, 32.28], [-94.05, 33.43], [-93.59, 33.67]],
  'demo-t2': [[-90.97, 38.80], [-90.55, 38.70], [-90.20, 38.63]],
  'demo-t3': [[-85.20, 33.60], [-84.80, 33.70], [-84.39, 33.75]],
};

interface Spec { id: string; unit: string; driverIdx: number | null; status: TruckState; source: 'eld' | 'phone' | null; ageMin: number; speed: number | null; heading: number | null; near: { name: string; miles: number } | null; plate: string }
const SPECS: Spec[] = [
  { id: 'demo-t1', unit: 'Truck 12', driverIdx: 0, status: 'moving', source: 'eld', ageMin: 2, speed: 63, heading: 55, near: { name: 'Texarkana, AR', miles: 31 }, plate: 'Freightliner Cascadia' },
  { id: 'demo-t2', unit: 'Truck 7', driverIdx: 1, status: 'stopped', source: 'eld', ageMin: 6, speed: 0, heading: null, near: { name: 'St. Louis, MO', miles: 1 }, plate: 'Kenworth T680' },
  { id: 'demo-t3', unit: 'Truck 3', driverIdx: 2, status: 'stale', source: 'phone', ageMin: 190, speed: null, heading: null, near: { name: 'Atlanta, GA', miles: 2 }, plate: 'Volvo VNL 760' },
  { id: 'demo-spare', unit: 'Truck 21', driverIdx: null, status: 'offline', source: null, ageMin: 0, speed: null, heading: null, near: null, plate: 'Spare · Peterbilt 579' },
];

const label = (source: 'eld' | 'phone', ageMin: number) =>
  `${source === 'eld' ? 'ELD' : 'Phone'} · ${ageMin < 60 ? `${ageMin} min ago` : `${Math.round(ageMin / 60)} h ago`}`;

export function demoMapData(drivers: { id: string; name: string }[], now = new Date()): MapData {
  const trucks: TruckOnMap[] = SPECS.map((s) => {
    const trail = TRAILS[s.id];
    const last = trail?.[trail.length - 1];
    const d = s.driverIdx != null ? drivers[s.driverIdx] : undefined;
    return {
      id: s.id, unit: s.unit, status: s.status,
      drivers: d ? [{ id: d.id, name: d.name, onDuty: s.status === 'moving' || s.status === 'stopped' }] : [],
      eld: { linked: s.source === 'eld', provider: s.source === 'eld' ? 'motive' : null },
      position: last && s.source ? {
        at: new Date(now.getTime() - s.ageMin * 60e3).toISOString(), lng: last[0], lat: last[1], source: s.source, label: label(s.source, s.ageMin),
        ageMin: s.ageMin, speedMph: s.speed, heading: s.heading, near: s.near,
      } : null,
    };
  });
  const counts = { moving: 0, stopped: 0, stale: 0, offline: 0 } as Record<TruckState, number>;
  for (const t of trucks) counts[t.status]++;
  return {
    trucks, counts, sources: { eldConnected: true, shareOnDuty: true },
    map: { publicToken: null, style: 'demo', staticUrl: null, picture: false },
    staleMinutes: 60, timeZone: 'America/Chicago', updatedAt: now.toISOString(),
  };
}

/** Miles along a trail (haversine), for the card. */
export function trailMiles(pts: { lat: number; lng: number }[]): number {
  let m = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], R = 3958.8, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    m += 2 * R * Math.asin(Math.sqrt(h));
  }
  return Math.round(m);
}

export function demoTruckCard(t: TruckOnMap, now = new Date()): TruckCard {
  const raw = TRAILS[t.id] ?? [];
  const age = t.position?.ageMin ?? 0;
  // Spread the trail's times over the hours before the last fix.
  const span = raw.length > 1 ? (t.status === 'moving' ? 5.5 : 1.2) * 3600e3 : 0;
  const points = raw.map(([lng, lat], i) => ({ lng, lat, at: new Date(now.getTime() - age * 60e3 - span * (1 - i / Math.max(1, raw.length - 1))).toISOString() }));
  const today = now.toISOString().slice(0, 10);
  const spec = SPECS.find((s) => s.id === t.id);
  return {
    ...t, vin: null, plate: spec?.plate ?? null, day: today, today, timeZone: 'America/Chicago',
    trail: { source: t.position?.source ?? null, points, miles: trailMiles(points) }, staticUrl: null, links: [],
  };
}
