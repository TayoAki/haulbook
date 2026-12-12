// Drawn map for the offline demo (no server, no Mapbox token): a simplified lower-48 outline, main interstates,
// city labels, the trucks as coloured pins with their unit, and the selected truck's trail. Fits to the trucks.
import { useMemo, useState } from 'react';
import { Platform, Pressable, Text, View, type LayoutChangeEvent } from 'react-native';
import Svg, { Circle, G, Path, Polyline, Rect, Text as SvgText } from 'react-native-svg';
import type { TruckOnMap } from '../api/track';
import { colors } from '../theme';
import { STATE_COLOR } from './truckMap';

type LngLat = [number, number];

// Lower 48, clockwise from Cape Flattery. Simplified: about 110 points, Great Lakes shorelines straightened.
const US: LngLat[] = [
  [-124.7, 48.4], [-124.1, 46.9], [-124.0, 46.2], [-123.9, 45.5], [-124.1, 44.0], [-124.5, 42.8], [-124.2, 41.9], [-124.4, 40.4],
  [-123.8, 39.3], [-122.9, 38.0], [-122.4, 37.2], [-121.9, 36.3], [-120.6, 34.6], [-119.2, 34.1], [-118.3, 33.7], [-117.1, 32.5],
  [-114.7, 32.7], [-111.1, 31.3], [-108.2, 31.3], [-108.2, 31.8], [-106.5, 31.8], [-104.9, 30.6], [-103.3, 29.0], [-102.4, 29.8],
  [-101.4, 29.8], [-100.3, 28.3], [-99.5, 27.5], [-99.1, 26.4], [-97.4, 25.9], [-97.2, 27.6], [-96.4, 28.4], [-94.8, 29.3],
  [-93.8, 29.7], [-92.0, 29.6], [-90.9, 29.1], [-89.4, 29.0], [-89.6, 30.2], [-88.0, 30.4], [-86.5, 30.4], [-85.4, 29.7],
  [-84.3, 30.0], [-83.0, 29.1], [-82.6, 27.9], [-81.8, 26.1], [-81.1, 25.1], [-80.4, 25.2], [-80.0, 26.7], [-80.6, 28.4],
  [-81.3, 30.3], [-81.1, 31.9], [-80.0, 32.8], [-78.9, 33.7], [-77.9, 33.9], [-76.5, 34.7], [-75.5, 35.3], [-75.9, 36.6],
  [-76.0, 37.3], [-75.2, 38.0], [-75.0, 38.8], [-74.0, 39.7], [-74.0, 40.6], [-72.0, 41.0], [-71.0, 41.5], [-70.0, 41.7],
  [-70.6, 42.6], [-70.7, 43.1], [-70.0, 43.8], [-68.0, 44.4], [-67.0, 44.8], [-67.8, 45.7], [-67.8, 47.1], [-69.2, 47.4],
  [-70.0, 46.7], [-71.5, 45.0], [-74.7, 45.0], [-76.4, 44.2], [-79.0, 43.3], [-79.1, 42.8], [-82.4, 41.7], [-83.1, 42.0],
  [-82.4, 43.0], [-82.5, 45.3], [-84.5, 46.5], [-88.4, 48.3], [-89.6, 48.0], [-95.2, 49.0], [-123.0, 49.0], [-122.8, 48.9],
];

const CITIES: Record<string, LngLat> = {
  Seattle: [-122.33, 47.61], Portland: [-122.68, 45.52], 'San Francisco': [-122.42, 37.77], 'Los Angeles': [-118.24, 34.05],
  Phoenix: [-112.07, 33.45], 'El Paso': [-106.49, 31.76], Denver: [-104.99, 39.74], 'Salt Lake City': [-111.89, 40.76],
  Dallas: [-96.80, 32.78], Houston: [-95.37, 29.76], 'San Antonio': [-98.49, 29.42], Laredo: [-99.51, 27.51],
  'Oklahoma City': [-97.52, 35.47], 'Kansas City': [-94.58, 39.10], 'Little Rock': [-92.29, 34.75], Texarkana: [-94.05, 33.43],
  Shreveport: [-93.75, 32.53], 'New Orleans': [-90.07, 29.95], Jackson: [-90.18, 32.30], Memphis: [-90.05, 35.15],
  Nashville: [-86.78, 36.16], Birmingham: [-86.80, 33.52], Atlanta: [-84.39, 33.75], Mobile: [-88.04, 30.69],
  Jacksonville: [-81.66, 30.33], Charlotte: [-80.84, 35.23], 'St. Louis': [-90.20, 38.63], Chicago: [-87.63, 41.88],
  Indianapolis: [-86.16, 39.77], Columbus: [-83.00, 39.96], Cincinnati: [-84.51, 39.10], Knoxville: [-83.92, 35.96],
  Pittsburgh: [-79.99, 40.44], Minneapolis: [-93.27, 44.98], Omaha: [-95.93, 41.26], 'New York': [-74.01, 40.71],
};

// Main interstates as city-to-city lines (enough to read the map, not a road atlas).
const ROADS: string[][] = [
  ['Los Angeles', 'Phoenix', 'El Paso', 'San Antonio', 'Houston', 'New Orleans', 'Mobile', 'Jacksonville'], // I-10
  ['Dallas', 'Shreveport', 'Jackson', 'Birmingham', 'Atlanta'], // I-20
  ['Dallas', 'Texarkana', 'Little Rock'], // I-30
  ['Oklahoma City', 'Little Rock', 'Memphis', 'Nashville', 'Knoxville'], // I-40
  ['Laredo', 'San Antonio', 'Dallas', 'Oklahoma City', 'Kansas City', 'Omaha', 'Minneapolis'], // I-35/29
  ['Houston', 'Dallas'], // I-45
  ['New Orleans', 'Jackson', 'Memphis', 'St. Louis', 'Chicago'], // I-55
  ['Mobile', 'Birmingham', 'Nashville', 'Indianapolis', 'Chicago'], // I-65
  ['Atlanta', 'Knoxville', 'Cincinnati', 'Columbus'], // I-75
  ['Denver', 'Kansas City', 'St. Louis', 'Indianapolis', 'Columbus', 'Pittsburgh'], // I-70
  ['Atlanta', 'Charlotte'], ['Jacksonville', 'Charlotte', 'New York'], ['Salt Lake City', 'Denver'], ['Seattle', 'Portland', 'San Francisco', 'Los Angeles'],
  ['Houston', 'Texarkana'], // US-59
];

// Rivers people navigate by in the middle of the country (simplified).
const RIVERS: LngLat[][] = [
  // Mississippi: Minneapolis → St. Louis → Memphis → Vicksburg → Baton Rouge → New Orleans → the Gulf
  [[-93.27, 44.98], [-91.95, 44.30], [-91.25, 43.60], [-91.10, 42.70], [-90.65, 42.50], [-90.50, 41.52], [-91.05, 40.80], [-91.40, 40.20], [-90.95, 39.30], [-90.18, 38.63], [-89.70, 37.80], [-89.18, 37.00], [-89.55, 36.50], [-90.05, 35.15], [-90.60, 34.40], [-91.05, 33.40], [-90.88, 32.35], [-91.40, 31.55], [-91.19, 30.45], [-90.07, 29.95], [-89.25, 29.15]],
  // Ohio: Pittsburgh → Cincinnati → Louisville → Cairo
  [[-80.00, 40.44], [-80.70, 40.10], [-81.65, 39.30], [-82.60, 38.60], [-83.70, 38.65], [-84.51, 39.10], [-85.40, 38.75], [-85.76, 38.25], [-86.60, 37.90], [-87.60, 37.95], [-88.15, 37.45], [-89.18, 37.00]],
  // Missouri: Omaha → Kansas City → St. Louis
  [[-95.93, 41.26], [-95.40, 40.00], [-94.58, 39.10], [-93.20, 39.20], [-92.20, 38.70], [-91.20, 38.70], [-90.18, 38.80]],
  // Arkansas: Tulsa → Little Rock → the Mississippi
  [[-95.99, 36.15], [-94.40, 35.40], [-93.10, 35.20], [-92.29, 34.75], [-91.60, 34.20], [-91.15, 33.80]],
];

const FONT = Platform.OS === 'web' ? 'Inter, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif' : undefined;

interface View_ { minLng: number; maxLng: number; minLat: number; maxLat: number }

/** Bounding box around the points, padded, at least `minSpan` degrees of longitude, matching the box's shape. */
export function fitView(pts: LngLat[], w: number, h: number, minSpan = 9): View_ {
  const lngs = pts.map((p) => p[0]), lats = pts.map((p) => p[1]);
  let minLng = Math.min(...lngs), maxLng = Math.max(...lngs), minLat = Math.min(...lats), maxLat = Math.max(...lats);
  const cx = (minLng + maxLng) / 2, cy = (minLat + maxLat) / 2;
  const k = Math.cos((cy * Math.PI) / 180);
  let spanLng = Math.max(minSpan, (maxLng - minLng) * 1.5), spanLat = Math.max(minSpan * 0.6, (maxLat - minLat) * 1.5);
  // Match the drawing box's aspect ratio (x is scaled by cos(lat)).
  if ((spanLng * k) / spanLat < w / h) spanLng = (spanLat * w) / h / k; else spanLat = (spanLng * k * h) / w;
  minLng = cx - spanLng / 2; maxLng = cx + spanLng / 2; minLat = cy - spanLat / 2; maxLat = cy + spanLat / 2;
  return { minLng, maxLng, minLat, maxLat };
}

export function DemoMap({ trucks, selected, trail, onSelect, height }: {
  trucks: TruckOnMap[]; selected: string | null; trail: { lat: number; lng: number }[]; onSelect: (id: string | null) => void; height: number;
}) {
  const [w, setW] = useState(0);
  const onLayout = (e: LayoutChangeEvent) => setW(Math.round(e.nativeEvent.layout.width));
  const placed = trucks.filter((t) => t.position);
  const [zoomAll, setZoomAll] = useState(0);
  const view = useMemo(() => {
    const sel = placed.find((t) => t.id === selected);
    const pts: LngLat[] = sel && trail.length ? trail.map((p) => [p.lng, p.lat]) : placed.map((t) => [t.position!.lng, t.position!.lat]);
    return w ? fitView(pts.length ? pts : [[-98, 38]], w, height, sel ? 6 : 9) : null;
    // zoomAll re-runs the fit after "Zoom to all trucks".
  }, [placed, selected, trail, w, height, zoomAll]); // eslint-disable-line react-hooks/exhaustive-deps

  const proj = (p: LngLat) => {
    const v = view!;
    return [((p[0] - v.minLng) / (v.maxLng - v.minLng)) * w, ((v.maxLat - p[1]) / (v.maxLat - v.minLat)) * height] as const;
  };
  const pins = view ? placed.map((t) => proj([t.position!.lng, t.position!.lat])) : [];
  const line = (pts: LngLat[]) => pts.map((p) => proj(p).map((n) => n.toFixed(1)).join(',')).join(' ');
  const inView = (p: LngLat) => !!view && p[0] > view.minLng && p[0] < view.maxLng && p[1] > view.minLat && p[1] < view.maxLat;

  return (
    <View onLayout={onLayout} style={{ height, borderRadius: 14, overflow: 'hidden', backgroundColor: '#DCE7EE' }} accessibilityLabel="Sample map of your trucks">
      {view ? (
        <Svg width={w} height={height}>
          <Rect x={0} y={0} width={w} height={height} fill="#DCE7EE" onPress={() => onSelect(null)} />
          <Path d={`M ${line(US).replace(/ /g, ' L ')} Z`} fill="#F4F1EA" stroke="#C9C2B4" strokeWidth={1.2} />
          {RIVERS.map((r, i) => <Polyline key={`r${i}`} points={line(r)} fill="none" stroke="#9DBFD3" strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" />)}
          {ROADS.map((r, i) => <Polyline key={i} points={line(r.map((c) => CITIES[c]))} fill="none" stroke="#E2B97A" strokeWidth={1.6} strokeOpacity={0.75} />)}
          {Object.entries(CITIES).filter(([, p]) => inView(p)).map(([name, p]) => {
            const [x, y] = proj(p);
            // A truck pin on (or right next to) the city takes its place; the truck's row already names the city.
            const covered = pins.some(([px, py]) => Math.abs(px - x) < 70 && Math.abs(py - y) < 28);
            return (
              <G key={name}>
                <Circle cx={x} cy={y} r={2.4} fill="#8A8273" />
                {covered ? null : <SvgText x={x + 5} y={y - 4} fontSize={11} fill="#6B6458" fontWeight="600" fontFamily={FONT}>{name}</SvgText>}
              </G>
            );
          })}
          {trail.length > 1 ? (
            <>
              <Polyline points={line(trail.map((p) => [p.lng, p.lat]))} fill="none" stroke={colors.accent} strokeWidth={4} strokeOpacity={0.35} strokeLinecap="round" strokeLinejoin="round" />
              <Polyline points={line(trail.map((p) => [p.lng, p.lat]))} fill="none" stroke={colors.accent} strokeWidth={2} strokeDasharray="5,4" strokeLinecap="round" />
            </>
          ) : null}
          {placed.map((t) => {
            const [x, y] = proj([t.position!.lng, t.position!.lat]);
            const on = t.id === selected;
            const tw = t.unit.length * 6.6 + 14;
            return (
              <G key={t.id} onPress={() => onSelect(on ? null : t.id)}>
                <Circle cx={x} cy={y} r={on ? 10 : 8} fill={STATE_COLOR[t.status]} stroke="#fff" strokeWidth={3} />
                <Rect x={x + 12} y={y - 11} width={tw} height={20} rx={10} fill="#fff" stroke={on ? colors.accent : '#D9D4CA'} strokeWidth={on ? 2 : 1} />
                <SvgText x={x + 12 + tw / 2} y={y + 3.5} fontSize={11.5} fontWeight="800" fill="#16181D" textAnchor="middle" fontFamily={FONT}>{t.unit}</SvgText>
              </G>
            );
          })}
        </Svg>
      ) : null}
      <Pressable accessibilityRole="button" accessibilityLabel="Zoom to all trucks" onPress={() => { onSelect(null); setZoomAll((n) => n + 1); }}
        style={{ position: 'absolute', left: 10, top: 10, backgroundColor: '#fff', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderColor: '#E2DED6' }}>
        <Text style={{ fontWeight: '700', fontSize: 13, color: '#16181D' }}>Zoom to all trucks</Text>
      </Pressable>
      <View style={{ position: 'absolute', right: 8, bottom: 6, backgroundColor: 'rgba(255,255,255,0.85)', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
        <Text style={{ fontSize: 10.5, color: '#6B6458', fontWeight: '600' }}>Sample map · demo positions</Text>
      </View>
    </View>
  );
}
