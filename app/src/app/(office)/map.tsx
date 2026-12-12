// Map (Track plan, and Fleet and up): every truck, where it is, from which source and how fresh. Click a truck for
// its card: driver, last position, speed, today's trail (or another day's), and a tracking link to share.
// Web with MAPBOX_PUBLIC_TOKEN: live Mapbox GL map. Otherwise (native, or no token): the API's map picture + the list.
import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Image, Linking, Platform, Pressable, ScrollView, Share, Text, View } from 'react-native';
import { trackApi, type MapData, type TruckCard as Card_, type TruckOnMap, type TruckState } from '../../api/track';
import { LiveMap, STATE_COLOR } from '../../components/truckMap';
import { DemoMap } from '../../components/demoMap';
import { demoMapData, demoTruckCard } from '../../lib/demoFleet';
import { Banner, Body, Button, Card, Chips, Empty, Field, H1, H2, HStack, Icon, Muted, Pill, ScreenTopContext, useWide } from '../../components/ui';
import { useStore } from '../../store/AppStore';
import { isTrackOffice } from '../../api/track';
import { SetupChecklist } from '../../components/SetupChecklist';
import { Tour } from '../../components/Tour';
import { colors, radius } from '../../theme';

type Filter = 'all' | TruckState;
const STATE_LABEL: Record<TruckState, string> = { moving: 'Moving', stopped: 'Stopped', stale: 'Not updating', offline: 'Offline' };
const STATE_TONE: Record<TruckState, 'green' | 'blue' | 'amber' | 'neutral'> = { moving: 'green', stopped: 'blue', stale: 'amber', offline: 'neutral' };
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const compass = (deg: number) => COMPASS[Math.round(deg / 45) % 8];
const shiftDay = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const dayLabel = (day: string, today: string) => (day === today ? 'Today' : day === shiftDay(today, -1) ? 'Yesterday' : new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }));
const LINK_HOURS: { value: string; label: string }[] = [{ value: '4', label: '4 hours' }, { value: '24', label: '1 day' }, { value: '72', label: '3 days' }, { value: '168', label: '7 days' }];

function nearText(p: TruckOnMap['position']) {
  if (!p?.near) return p ? `${p.lat.toFixed(3)}, ${p.lng.toFixed(3)}` : '';
  return p.near.miles <= 2 ? `In ${p.near.name}` : `${p.near.miles} mi from ${p.near.name}`;
}

export default function MapScreen() {
  const { session, data } = useStore();
  const wide = useWide();
  const topLink = useContext(ScreenTopContext);
  const token = session?.mode === 'live' ? session.token ?? null : null;
  const [liveD, setD] = useState<MapData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [liveCard, setCard] = useState<Card_ | null>(null);
  const [glFailed, setGlFailed] = useState(false);

  const load = useCallback(() => {
    if (!token) return;
    trackApi.map(token).then((x) => { setD(x); setErr(null); }, (e) => setErr(e instanceof Error ? e.message : 'Could not load the map'));
  }, [token]);
  useEffect(() => { load(); const id = setInterval(load, 60e3); return () => clearInterval(id); }, [load]);
  const loadCard = useCallback(() => {
    if (!token || !sel) return;
    trackApi.truck(token, sel, day ?? undefined).then(setCard, () => setCard(null));
  }, [token, sel, day]);
  useEffect(() => { loadCard(); }, [loadCard, liveD?.updatedAt]);

  // Offline demo: the sample fleet on a drawn map instead of a dead end (the live map needs the server).
  const demo = !token;
  const demoD = useMemo(() => (demo ? demoMapData(data.drivers) : null), [demo, data.drivers]);
  const d = demo ? demoD : liveD;
  const card = demo ? (sel && d ? (() => { const t = d.trucks.find((x) => x.id === sel); return t ? demoTruckCard(t) : null; })() : null) : liveCard;
  const list = useMemo(() => (d?.trucks ?? []).filter((t) => (filter === 'all' || t.status === filter)
    && (!q.trim() || `${t.unit} ${t.drivers.map((x) => x.name).join(' ')}`.toLowerCase().includes(q.trim().toLowerCase()))), [d, filter, q]);

  const live = Platform.OS === 'web' && !!d?.map.publicToken && !glFailed;
  const picture = card?.staticUrl ?? d?.map.staticUrl ?? null;
  const mapH = wide ? 560 : 260;
  const select = (id: string | null) => { setSel(id); setDay(null); if (!id) setCard(null); };

  const header = (
    <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
      <View style={{ gap: 2 }}>
        <H1>Map</H1>
        <Muted>{d ? `${d.trucks.length} trucks · ${d.counts.moving} moving · ${d.counts.stopped} stopped · ${d.counts.stale} not updating · ${d.counts.offline} offline` : 'Loading…'}</Muted>
      </View>
      <Button small variant="secondary" title="Refresh" icon="refresh" onPress={load} />
    </HStack>
  );

  const mapBox = demo && d ? (
    <DemoMap trucks={d.trucks} selected={sel} trail={card?.trail.points ?? []} onSelect={select} height={mapH} />
  ) : live ? (
    <LiveMap token={d!.map.publicToken!} style={d!.map.style} trucks={d!.trucks} selected={sel} trail={card?.trail.points ?? []} onSelect={select} onFail={() => setGlFailed(true)} height={mapH} />
  ) : picture ? (
    <View style={{ gap: 4 }}>
      <Image source={{ uri: picture }} style={{ width: '100%', height: mapH, borderRadius: 14, backgroundColor: colors.surfaceAlt }} resizeMode="contain" accessibilityLabel={card ? `Map: truck ${card.unit} and its trail` : 'Map: your trucks'} />
      {d && !d.map.publicToken && Platform.OS === 'web' ? <Muted style={{ fontSize: 12 }}>Map picture, refreshed every few minutes. Pick a truck in the list for its card.</Muted> : null}
    </View>
  ) : (
    <View style={{ height: mapH, borderRadius: 14, backgroundColor: colors.surfaceAlt, alignItems: 'center', justifyContent: 'center', padding: 20 }}>
      <Icon name="map-outline" size={32} color={colors.ink3} />
      <Muted style={{ textAlign: 'center', marginTop: 6 }}>No positions yet. Connect your ELD, or have drivers go on duty in the HaulBook app.</Muted>
    </View>
  );

  const filters = (
    <View style={{ gap: 8 }}>
      <Chips<Filter> value={filter} onChange={setFilter} options={[
        { value: 'all', label: `All ${d?.trucks.length ?? ''}`.trim() },
        { value: 'moving', label: `Moving ${d?.counts.moving ?? ''}`.trim() },
        { value: 'stopped', label: `Stopped ${d?.counts.stopped ?? ''}`.trim() },
        { value: 'stale', label: `Not updating ${d?.counts.stale ?? ''}`.trim() },
        { value: 'offline', label: `Offline ${d?.counts.offline ?? ''}`.trim() },
      ]} />
      <Field label="" value={q} onChangeText={setQ} placeholder="Find a truck or driver" />
    </View>
  );

  const rows = (
    <View style={{ gap: 8 }}>
      {list.map((t) => (
        <Pressable key={t.id} accessibilityRole="button" onPress={() => select(sel === t.id ? null : t.id)}
          style={({ pressed }) => [{ backgroundColor: colors.surface, borderRadius: radius.md, borderWidth: sel === t.id ? 2 : 1, borderColor: sel === t.id ? colors.accent : colors.line, padding: 12, gap: 4 }, pressed && { opacity: 0.85 }]}>
          <HStack gap={10}>
            <View style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: STATE_COLOR[t.status] }} />
            <Body style={{ fontWeight: '800', flex: 1 }}>{t.unit}</Body>
            <Pill label={STATE_LABEL[t.status]} tone={STATE_TONE[t.status]} />
          </HStack>
          <Muted numberOfLines={1}>{t.drivers.length ? t.drivers.map((x) => `${x.name}${x.onDuty ? ' (on duty)' : ''}`).join(', ') : 'No driver'}</Muted>
          {t.position ? (
            <Muted numberOfLines={1}>{t.position.label} · {nearText(t.position)}{t.status === 'moving' && t.position.speedMph != null ? ` · ${t.position.speedMph} mph` : ''}</Muted>
          ) : <Muted>No position yet</Muted>}
        </Pressable>
      ))}
      {d && !list.length ? <Empty icon="bus-outline" title={d.trucks.length ? 'No trucks match' : 'No trucks yet'} body={d.trucks.length ? undefined : 'Add your trucks on the Trucks screen.'} /> : null}
    </View>
  );

  const notes = d ? (
    <>
      {isTrackOffice(data.plan) ? <><Tour /><SetupChecklist /></> : null}
      {demo ? <Banner tone="blue" icon="flask-outline" title="Sample fleet" body="This is the offline demo, so the trucks and positions are made up. Signed in to your company, trucks show here from your ELD or drivers' phones, updated every minute." /> : null}
      {!d.sources.eldConnected && !d.sources.shareOnDuty ? <Banner tone="amber" title="No location source yet" body="Connect your ELD in Settings, or turn on “Share location while on duty” so drivers' phones send their location." /> : null}
      {err ? <Banner tone="red" title="Map not updated" body={err} /> : null}
    </>
  ) : err ? <Banner tone="red" title="Map not available" body={err} /> : null;

  const cardView = card && sel === card.id ? demo ? <DemoTruckCardView c={card} onClose={() => select(null)} /> : <TruckCardView c={card} token={token!} company={data.settings?.companyName ?? ''} onDay={setDay} onClose={() => select(null)} reload={loadCard} /> : null;

  if (wide) {
    return (
      <View style={{ flex: 1, flexDirection: 'row' }}>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 24, gap: 14 }}>
          {header}
          {notes}
          {mapBox}
          {cardView}
        </ScrollView>
        <ScrollView style={{ width: 360, flexGrow: 0, borderLeftWidth: 1, borderLeftColor: colors.line, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, gap: 12 }}>
          {filters}
          {rows}
        </ScrollView>
      </View>
    );
  }
  return (
    <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
      {topLink ? <View style={{ alignItems: 'flex-end', marginBottom: -6 }}>{topLink}</View> : null}
      {header}
      {notes}
      {mapBox}
      {cardView}
      {filters}
      {rows}
    </ScrollView>
  );
}

function TruckCardView({ c, token, company, onDay, onClose, reload }: { c: Card_; token: string; company: string; onDay: (d: string) => void; onClose: () => void; reload: () => void }) {
  const [hours, setHours] = useState('24');
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const p = c.position;
  async function share() {
    setBusy(true);
    setErr(null);
    try {
      const r = await trackApi.createLink(token, c.id, Number(hours));
      setMade(r.url);
      if (Platform.OS === 'web') await (globalThis as any).navigator?.clipboard?.writeText(r.url).catch(() => undefined);
      else await Share.share({ message: `Track truck ${c.unit} (${company}): ${r.url}` });
      reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not make the link');
    } finally {
      setBusy(false);
    }
  }
  const active = c.links.filter((l) => l.state === 'active');
  return (
    <Card style={{ gap: 12 }}>
      <HStack style={{ justifyContent: 'space-between' }}>
        <HStack gap={8}>
          <H2>Truck {c.unit}</H2>
          <Pill label={STATE_LABEL[c.status]} tone={STATE_TONE[c.status]} />
        </HStack>
        <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} hitSlop={8}><Icon name="close" size={22} color={colors.ink2} /></Pressable>
      </HStack>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 16 }}>
        <Fact label="Driver" value={c.drivers.length ? c.drivers.map((x) => `${x.name}${x.onDuty ? ' · on duty' : ''}`).join(', ') : 'No driver'} />
        <Fact label="Source" value={p ? p.label : c.eld.linked ? 'ELD · nothing yet' : 'No position yet'} />
        {p ? <Fact label="Last position" value={nearText(p)} /> : null}
        {p && p.speedMph != null ? <Fact label="Speed" value={`${p.speedMph} mph${p.heading != null && p.speedMph >= 5 ? ` ${compass(p.heading)}` : ''}`} /> : null}
      </View>
      {p ? <Pressable accessibilityRole="link" onPress={() => Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${p.lat.toFixed(5)},${p.lng.toFixed(5)}`)}><Text style={{ color: colors.accentInk, fontWeight: '600' }}>Open in Maps</Text></Pressable> : null}

      <View style={{ gap: 6 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ fontWeight: '700' }}>Trail · {dayLabel(c.day, c.today)}</Body>
          <HStack gap={4}>
            <Button small variant="ghost" title="Earlier" icon="chevron-back" onPress={() => onDay(shiftDay(c.day, -1))} />
            <Button small variant="ghost" title="Later" disabled={c.day >= c.today} onPress={() => onDay(shiftDay(c.day, 1))} />
          </HStack>
        </HStack>
        <Muted>{c.trail.points.length ? `${c.trail.points.length} points · about ${c.trail.miles} mi · from the ${c.trail.source === 'eld' ? 'ELD' : "driver's phone"}` : 'No trail this day.'}</Muted>
      </View>

      <View style={{ gap: 8, borderTopWidth: 1, borderTopColor: colors.line, paddingTop: 10 }}>
        <Body style={{ fontWeight: '700' }}>Share this truck's location</Body>
        <Muted>Anyone with the link sees the truck's position until it expires. Never the driver's name or phone.</Muted>
        <Chips value={hours} onChange={setHours} options={LINK_HOURS} />
        <Button small title={busy ? 'Making link…' : 'Make tracking link'} icon="link-outline" loading={busy} onPress={share} style={{ alignSelf: 'flex-start' }} />
        {made ? <Banner tone="green" icon="checkmark-circle" title={Platform.OS === 'web' ? 'Link copied' : 'Link ready'} body={made} /> : null}
        {err ? <Banner tone="red" title="Not done" body={err} /> : null}
        {active.map((l) => (
          <HStack key={l.id} style={{ justifyContent: 'space-between' }}>
            <Muted style={{ flex: 1 }}>Link until {new Date(l.expiresAt).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })} · {l.views} views</Muted>
            <Button small variant="ghost" title="Turn off" onPress={() => trackApi.revokeLink(token, l.id).then(reload)} />
          </HStack>
        ))}
      </View>
    </Card>
  );
}

const Fact = ({ label, value }: { label: string; value: string }) => (
  <View style={{ gap: 2, minWidth: 140 }}>
    <Muted style={{ fontSize: 12 }}>{label}</Muted>
    <Body style={{ fontWeight: '600' }}>{value}</Body>
  </View>
);

/** Offline demo: what the truck card shows, without the parts that need the server (other days, share links). */
function DemoTruckCardView({ c, onClose }: { c: Card_; onClose: () => void }) {
  const p = c.position;
  return (
    <Card style={{ gap: 8 }}>
      <HStack style={{ justifyContent: 'space-between' }}>
        <HStack gap={8}><H2>{c.unit}</H2><Pill label={STATE_LABEL[c.status]} tone={STATE_TONE[c.status]} /></HStack>
        <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} hitSlop={8}><Icon name="close" size={20} color={colors.ink2} /></Pressable>
      </HStack>
      <Muted>{c.drivers.length ? c.drivers.map((x) => `${x.name}${x.onDuty ? ' (on duty)' : ''}`).join(', ') : 'No driver'}{c.plate ? ` · ${c.plate}` : ''}</Muted>
      {p ? <Body>{`${nearText(p)}${c.status === 'moving' && p.speedMph != null ? ` · ${p.speedMph} mph ${p.heading != null ? compass(p.heading) : ''}` : ''}`}</Body> : <Muted>No position yet</Muted>}
      {p ? <Muted>{p.label}</Muted> : null}
      {c.trail.points.length > 1 ? <Muted>{`Today: ${c.trail.miles} mi driven (dashed line on the map)`}</Muted> : null}
      <Banner tone="blue" icon="link-outline" title="Share a tracking link" body="Signed in to your company, you can send a broker a link to this truck that expires on its own." />
    </Card>
  );
}
