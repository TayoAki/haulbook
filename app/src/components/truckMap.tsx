// Track plan: the live map on the web (Mapbox GL JS from Mapbox's CDN, with the public token MAPBOX_PUBLIC_TOKEN
// that the API hands out; it is URL-restricted to HaulBook's domains in production). Native and "no token" use the
// static map picture from the API instead (see the Map screen).
import { useEffect, useRef } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import type { TruckOnMap, TruckState } from '../api/track';

const GL_VERSION = '3.9.4';
export const STATE_COLOR: Record<TruckState, string> = { moving: '#1C7C54', stopped: '#2563EB', stale: '#9AA0A6', offline: '#9AA0A6' };

let loading: Promise<any> | null = null;
/** Load mapbox-gl once (script + stylesheet). Resolves to window.mapboxgl. */
function loadGl(): Promise<any> {
  const w = globalThis as any;
  if (w.mapboxgl) return Promise.resolve(w.mapboxgl);
  loading ??= new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = `https://api.mapbox.com/mapbox-gl-js/v${GL_VERSION}/mapbox-gl.css`;
    document.head.appendChild(css);
    const js = document.createElement('script');
    js.src = `https://api.mapbox.com/mapbox-gl-js/v${GL_VERSION}/mapbox-gl.js`;
    js.onload = () => resolve(w.mapboxgl);
    js.onerror = () => { loading = null; reject(new Error('Map could not load')); };
    document.head.appendChild(js);
  });
  return loading;
}

const truckFeatures = (trucks: TruckOnMap[], selected: string | null) => ({
  type: 'FeatureCollection',
  features: trucks.filter((t) => t.position).map((t) => ({
    type: 'Feature',
    properties: { id: t.id, unit: t.unit, color: STATE_COLOR[t.status], selected: t.id === selected ? 1 : 0 },
    geometry: { type: 'Point', coordinates: [t.position!.lng, t.position!.lat] },
  })),
});
const trailFeature = (trail: { lat: number; lng: number }[]) => ({
  type: 'FeatureCollection',
  features: trail.length > 1 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: trail.map((p) => [p.lng, p.lat]) } }] : [],
});

/** Zoom to show every truck. False when there's nothing to show yet. */
function fit(gl: any, m: any, t: TruckOnMap[], duration = 0) {
  const pts = t.filter((x) => x.position).map((x) => [x.position!.lng, x.position!.lat]);
  if (!pts.length) return false;
  const b = pts.reduce((acc, p) => acc.extend(p), new gl.LngLatBounds(pts[0], pts[0]));
  m.fitBounds(b, { padding: 60, maxZoom: 10, duration });
  return true;
}

/** Web only. Calls onFail when the library or the token doesn't work, so the screen can show the picture instead. */
export function LiveMap({ token, style, trucks, selected, trail, onSelect, onFail, height }: {
  token: string; style: string; trucks: TruckOnMap[]; selected: string | null; trail: { lat: number; lng: number }[];
  onSelect: (id: string) => void; onFail: () => void; height: number;
}) {
  const box = useRef<any>(null);
  const map = useRef<any>(null);
  const fitted = useRef(false);
  const latest = useRef({ trucks, selected, trail, onSelect });
  useEffect(() => { latest.current = { trucks, selected, trail, onSelect }; });

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let gone = false;
    loadGl().then((gl) => {
      if (gone || !box.current) return;
      gl.accessToken = token;
      const m = new gl.Map({ container: box.current as unknown as HTMLElement, style: `mapbox://styles/${style}`, center: [-95, 37], zoom: 3.3 });
      map.current = m;
      m.addControl(new gl.NavigationControl({ showCompass: false }), 'top-right');
      m.on('error', (e: any) => { if (/token|401|403/i.test(String(e?.error?.message ?? ''))) onFail(); });
      m.on('load', () => {
        const { trucks: t, selected: s, trail: tr } = latest.current;
        m.addSource('trail', { type: 'geojson', data: trailFeature(tr) });
        m.addLayer({ id: 'trail', type: 'line', source: 'trail', paint: { 'line-color': '#E8590C', 'line-width': 4, 'line-opacity': 0.85 } });
        m.addSource('trucks', { type: 'geojson', data: truckFeatures(t, s) });
        m.addLayer({ id: 'trucks', type: 'circle', source: 'trucks', paint: { 'circle-radius': ['case', ['==', ['get', 'selected'], 1], 11, 8], 'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
        m.addLayer({ id: 'units', type: 'symbol', source: 'trucks', layout: { 'text-field': ['get', 'unit'], 'text-offset': [0, -1.6], 'text-size': 12, 'text-font': ['DIN Pro Bold', 'Arial Unicode MS Bold'] }, paint: { 'text-halo-color': '#fff', 'text-halo-width': 1.5 } });
        m.on('click', 'trucks', (e: any) => { const id = e.features?.[0]?.properties?.id; if (id) latest.current.onSelect(id); });
        m.on('mouseenter', 'trucks', () => { m.getCanvas().style.cursor = 'pointer'; });
        m.on('mouseleave', 'trucks', () => { m.getCanvas().style.cursor = ''; });
        fitted.current = fit(gl, m, t);
      });
    }).catch(() => onFail());
    return () => { gone = true; map.current?.remove(); map.current = null; };
    // The map is made once; data changes go through the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, style]);

  useEffect(() => {
    const m = map.current;
    if (!m || !m.isStyleLoaded?.()) return;
    m.getSource('trucks')?.setData(truckFeatures(trucks, selected));
    m.getSource('trail')?.setData(trailFeature(trail));
    const gl = (globalThis as any).mapboxgl;
    if (!fitted.current && gl) fitted.current = fit(gl, m, trucks);
    const t = trucks.find((x) => x.id === selected);
    if (t?.position) m.easeTo({ center: [t.position.lng, t.position.lat], zoom: Math.max(m.getZoom(), 8) });
  }, [trucks, selected, trail]);

  // Mobbin MD §3 (Felt "Zoom to all drivers"): one tap back to the whole fleet after zooming into one truck.
  const zoomAll = () => { const gl = (globalThis as any).mapboxgl; if (gl && map.current) fit(gl, map.current, latest.current.trucks, 600); };
  return (
    <View style={{ height }}>
      <View ref={box} style={{ height, borderRadius: 14, overflow: 'hidden' }} />
      {trucks.some((t) => t.position) ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Zoom to all trucks" onPress={zoomAll}
          style={{ position: 'absolute', left: 10, top: 10, backgroundColor: '#fff', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderColor: '#E2DED6' }}>
          <Text style={{ fontWeight: '700', fontSize: 13, color: '#16181D' }}>Zoom to all trucks</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
