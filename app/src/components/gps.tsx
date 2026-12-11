// GPS arrival and departure (plan 07): the pieces several screens share.
import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Linking, Platform, Text, View } from 'react-native';
import { getApi } from '../api';
import { fmtDayTime, formatDuration } from '../lib/format';
import { t } from '../lib/i18n';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import type { DetentionEvidence, Facility, LoadStops, Settings, StopPlace, Visit } from '../types';
import { Banner, Body, Button, Card, Field, HStack, Muted, Pill, Row, Toggle } from './ui';

/** The load's stops, visits and detention offers from the server. Refreshes on demand. */
export function useLoadStops(loadId: string | undefined) {
  const [stops, setStops] = useState<LoadStops | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    if (!loadId) return;
    try {
      setStops(await getApi().loadStops(loadId));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the stops');
    }
  }, [loadId]);
  useEffect(() => {
    if (!loadId) return;
    let live = true;
    getApi().loadStops(loadId).then((r) => { if (live) { setStops(r); setError(null); } }, (e) => { if (live) setError(e instanceof Error ? e.message : 'Could not load the stops'); });
    return () => { live = false; };
  }, [loadId]);
  return { stops, error, reload, setStops };
}

export const openInMaps = (q: string, ll?: { lat?: number | null; lng?: number | null }) => {
  const at = ll?.lat != null && ll?.lng != null ? `${ll.lat},${ll.lng}` : q;
  const enc = encodeURIComponent(at);
  Linking.openURL(Platform.OS === 'ios' ? `maps://?q=${enc}` : `https://www.google.com/maps/search/?api=1&query=${enc}`);
};

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const HOW: Record<string, string> = { geofence: 'automatic', tap: 'tapped', driver_edit: 'corrected' };

/** "Arrived 08:02 · Left 12:40 · 4 h 38 min" */
export function visitText(v: Visit) {
  const parts: string[] = [];
  if (v.arrivedAt) parts.push(`${t('Arrived')} ${time(v.arrivedAt)}`);
  if (v.departedAt) parts.push(`${t('Left')} ${time(v.departedAt)}`);
  else if (v.flags.includes('no_exit')) parts.push(t('Departure unknown'));
  if (v.onSiteMinutes) parts.push(formatDuration(v.onSiteMinutes));
  return parts.join(' · ');
}

export function VisitBadges({ v, office }: { v: Visit; office?: boolean }) {
  return (
    <HStack gap={6} style={{ flexWrap: 'wrap' }}>
      {v.verified ? <Pill tone="green" icon="location" label={t('GPS-verified')} /> : <Pill tone="amber" icon="location-outline" label={t('Not verified')} />}
      {v.flags.includes('edited') ? <Pill tone="neutral" icon="create-outline" label={t('Edited')} /> : null}
      {office && v.flags.includes('far_from_facility') ? <Pill tone="red" label="Far from facility" /> : null}
      {office && v.flags.includes('clock_skew') ? <Pill tone="red" label="Phone clock off" /> : null}
      {office && v.flags.includes('no_pin') ? <Pill tone="neutral" label="No map pin" /> : null}
    </HStack>
  );
}

/** Evidence on an extra charge (office review). */
export function EvidenceCard({ e, reported }: { e: DetentionEvidence; reported: { arrivedAt?: string; departedAt?: string } }) {
  const v = e.visit;
  return (
    <Card style={{ paddingVertical: 0 }}>
      <View style={{ paddingVertical: 12, gap: 6 }}>
        <Body style={{ fontWeight: '700' }}>GPS evidence</Body>
        <VisitBadges v={v} office />
      </View>
      <Row label="Facility" value={e.stop.name || e.stop.city} sub={e.stop.address ?? undefined} />
      <Row label="Arrived" value={v.arrivedAt ? fmtDayTime(v.arrivedAt) : 'Not recorded'} sub={v.arrivedBy ? `By ${HOW[v.arrivedBy]}` : undefined} />
      <Row label="Left" value={v.departedAt ? fmtDayTime(v.departedAt) : 'Not recorded'} sub={v.departedBy ? `By ${HOW[v.departedBy]}` : undefined} />
      <Row label="Distance from facility" value={v.distanceM !== undefined ? `${v.distanceM} m` : 'Inside the geofence'} sub={`Radius ${e.stop.radiusM ?? 300} m${v.accuracyM !== undefined ? ` · GPS accuracy ${Math.round(v.accuracyM)} m` : ''}`} last={e.matchesGps && !v.editReason} />
      {v.editReason ? <Row label="Driver's reason" value={v.editReason} last={e.matchesGps} /> : null}
      {!e.matchesGps ? (
        <Row label="Times differ" sub={`The driver changed the times on the form (${reported.arrivedAt ? fmtDayTime(reported.arrivedAt) : '?'} to ${reported.departedAt ? fmtDayTime(reported.departedAt) : '?'}).`} icon="alert-circle-outline" last />
      ) : null}
    </Card>
  );
}

/** Office load page: each stop's facility, with "Open in Maps", address edit and pin. */
export function FacilityStops({ loadId, onChanged }: { loadId: string; onChanged: () => void }) {
  const { data, updateLoad } = useStore();
  const { stops, reload } = useLoadStops(loadId);
  const [editing, setEditing] = useState<string | null>(null);
  const [addr, setAddr] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!stops) return null;
  const facility = (s: StopPlace): Facility | undefined => (data.facilities ?? []).find((f) => f.id === s.facilityId);

  async function save(s: StopPlace) {
    setBusy(true);
    setErr(null);
    try {
      const f = facility(s);
      const ll = pin.split(',').map((x) => Number(x.trim()));
      if (pin.trim() && f) await getApi().updateFacility(f.id, { lat: ll[0], lng: ll[1] });
      if (addr.trim() && addr.trim() !== s.address) {
        const load = data.loads.find((l) => l.id === loadId)!;
        if (s.stopKey === 'pickup') await updateLoad(loadId, { pickupAddress: addr.trim() });
        else if (s.stopKey === 'delivery') await updateLoad(loadId, { deliveryAddress: addr.trim() });
        else {
          const i = Number(s.stopKey.slice(1));
          await updateLoad(loadId, { stops: (load.stops ?? []).map((x, j) => (j === i ? { ...x, address: addr.trim() } : x)) });
        }
      }
      setEditing(null);
      await reload();
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card style={{ paddingVertical: 0 }}>
      {stops.stops.map((s, i) => {
        const f = facility(s);
        const v = stops.visits.filter((x) => x.stopKey === s.stopKey).pop();
        const pinNote = s.lat == null ? (f?.geocodeError ?? (stops.gps.on ? 'No map pin yet' : 'Pin is set when GPS arrival times are on')) : f?.source === 'office_pin' ? 'Pin set by the office' : f?.source === 'driver_fix' ? "Pin from the driver's phone" : 'Pin from the map';
        return (
          <View key={s.stopKey} style={{ paddingVertical: 12, gap: 6, borderBottomWidth: i < stops.stops.length - 1 ? 1 : 0, borderBottomColor: colors.line }}>
            <HStack style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <View style={{ flex: 1 }}>
                <Muted>{s.label}</Muted>
                <Body style={{ fontWeight: '700' }}>{s.name || s.city}</Body>
                <Muted>{s.address ?? 'No street address'}</Muted>
                <Muted style={{ color: s.lat == null && stops.gps.on ? colors.amber : colors.ink3 }}>{pinNote}</Muted>
              </View>
              <HStack gap={6}>
                <Button small variant="secondary" title="Maps" icon="navigate-outline" onPress={() => openInMaps(s.address ?? s.city, s)} />
                <Button small variant="ghost" title="Edit" onPress={() => { setEditing(editing === s.stopKey ? null : s.stopKey); setAddr(s.address ?? ''); setPin(''); }} />
              </HStack>
            </HStack>
            {v ? <View style={{ gap: 4 }}><Body>{visitText(v)}</Body><VisitBadges v={v} office /></View> : null}
            {editing === s.stopKey ? (
              <View style={{ gap: 8 }}>
                <Field label="Street address" value={addr} onChangeText={setAddr} placeholder="4606 Commerce Dr, Nashville, TN 37211" />
                {f ? <Field label="Pin (latitude, longitude)" value={pin} onChangeText={setPin} placeholder={s.lat != null ? `${s.lat}, ${s.lng}` : '36.0901, -86.7406'} hint="Optional. Put the pin on the dock, not the street. Every load at this facility uses it." /> : null}
                {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
                <Button small title="Save" loading={busy} onPress={() => save(s)} style={{ alignSelf: 'flex-start' }} />
              </View>
            ) : null}
          </View>
        );
      })}
    </Card>
  );
}

/** Office settings: the company switch, with what it means. */
export function GpsSettingsCard({ s, save }: { s: Settings; save: (p: Partial<Settings>) => Promise<void> }) {
  const [err, setErr] = useState<string | null>(null);
  return (
    <Card style={{ paddingVertical: 0 }}>
      <Row label="GPS arrival times" sub="Drivers' phones record arrival and departure at pickups and deliveries, only while a load is active. Detention reports fill in from GPS."
        icon="location-outline"
        right={<Toggle value={!!s.gpsArrival} onChange={async (v) => { try { setErr(null); await save({ gpsArrival: v }); } catch (e) { setErr(e instanceof Error ? e.message : 'Could not save'); } }} />}
        last={!s.gpsArrival && !err} />
      {s.gpsArrival && s.gps ? (
        <Row label="How it works" sub={`One visit if a truck leaves and returns within ${s.gps.mergeMinutes} min · departure unknown after ${s.gps.noExitHours} h · raw GPS points deleted after ${s.gps.retentionDays} days${s.gps.geocoder ? '' : ' · map service not set up: pins come from drivers and the office'}`} icon="information-circle-outline" last={!err} />
      ) : null}
      {err ? <View style={{ paddingVertical: 10 }}><Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text></View> : null}
    </Card>
  );
}

/** Driver: "Report detention" filled in from GPS. */
export function DetentionOffers({ loadId, stops }: { loadId: string; stops: LoadStops | null }) {
  if (!stops?.detention.length) return null;
  return (
    <>
      {stops.detention.map((d) => (
        <Banner key={d.visitId} tone="blue" icon="time-outline" title={`${t('Detention at')} ${d.place}`}
          body={`${formatDuration(d.onSiteMinutes)} ${t('on site, from GPS. Check the times and send it.')}`}
          action={t('Report detention')}
          onAction={() => router.push({ pathname: '/report/[loadId]', params: { loadId, visitId: d.visitId, arrivedAt: d.arrivedAt, departedAt: d.departedAt, place: d.place } })} />
      ))}
    </>
  );
}
