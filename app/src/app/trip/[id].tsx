import { Stack, router, useLocalSearchParams } from 'expo-router';
import { Linking, Platform, StyleSheet, Text, View } from 'react-native';
import { AccessorialSummary, StatusPill } from '../../components/domain';
import { Banner, Body, Button, Card, Empty, HStack, Icon, Muted, Progress, Screen, SectionTitle } from '../../components/ui';
import { DOC_LABELS } from '../../lib/billing';
import { useLang } from '../../lib/i18n';
import { fmtDayTime, shortCity } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors, radius } from '../../theme';
import type { DocType } from '../../types';

const STEPS = ['Assigned', 'Picked up', 'Delivered', 'Paperwork'];

const openMaps = (q: string) => {
  const enc = encodeURIComponent(q);
  Linking.openURL(Platform.OS === 'ios' ? `maps://?q=${enc}` : `https://www.google.com/maps/search/?api=1&query=${enc}`);
};

/** Driver's view of one load. No rate shown: the driver sees the pickup number, stops and their paperwork. */
export default function Trip() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data, load: getLoad, updateLoad } = useStore();
  const { t } = useLang();
  const load = getLoad(id);
  if (!load) return <Screen><Empty icon="alert-circle-outline" title="Load not found" /></Screen>;

  const docs = data.documents.filter((d) => d.loadId === load.id && d.uploadedBy === 'driver');
  const pod = data.documents.find((d) => d.loadId === load.id && d.type === 'pod');
  const extras = data.accessorials.filter((a) => a.loadId === load.id);
  const step = load.status === 'booked' ? 0 : load.status === 'in_transit' ? 1 : pod ? 3 : 2;
  const podBad = (pod?.check && (!pod.check.signed || !pod.check.legible)) || pod?.reviewStatus === 'rescan';
  const scan = (type: DocType) => router.push({ pathname: '/scan/[loadId]', params: { loadId: load.id, type } });

  return (
    <Screen
      footer={
        load.status === 'booked' ? (
          <Button title="I've picked up" icon="cube-outline" variant="dark" onPress={() => updateLoad(load.id, { status: 'in_transit', pickedUpAt: new Date().toISOString() })} />
        ) : load.status === 'in_transit' ? (
          <Button title="I've delivered" icon="flag-outline" onPress={() => { updateLoad(load.id, { status: 'delivered', deliveredAt: new Date().toISOString() }); scan('pod'); }} />
        ) : !pod || podBad ? (
          <Button title={podBad ? 'Rescan the POD' : 'Scan the signed POD'} icon="camera" onPress={() => scan('pod')} />
        ) : undefined
      }
    >
      <Stack.Screen options={{ title: `#${load.loadNumber}` }} />
      <HStack style={{ justifyContent: 'space-between' }}>
        <Muted>{data.brokers.find((b) => b.id === load.brokerId)?.name}</Muted>
        <StatusPill status={load.status} />
      </HStack>
      <Progress steps={STEPS} current={step} />

      {podBad ? <Banner tone="red" title="The office needs a new POD scan" body={pod?.reviewNote || pod?.check?.note || 'The page was hard to read.'} /> : null}

      <View style={st.pu}>
        <Muted>Pickup number</Muted>
        <Text style={st.puText} selectable>{load.pickupNumber || 'Ask dispatch'}</Text>
      </View>

      <Card style={{ gap: 0, paddingVertical: 4 }}>
        {[
          { kind: 'Pickup', city: load.pickupCity, at: load.pickupAt, doneAt: load.pickedUpAt, color: colors.ink, up: true },
          // Extra stops (multi-pick / multi-drop) sit between the first pickup and the final delivery.
          ...(load.stops ?? []).map((x) => ({ kind: x.type === 'pickup' ? 'Extra pickup' : 'Extra drop', city: x.city, at: x.at, doneAt: undefined as string | undefined, color: colors.ink2, up: x.type === 'pickup' })),
          { kind: 'Delivery', city: load.deliveryCity, at: load.deliveryAt, doneAt: load.deliveredAt, color: colors.accent, up: false },
        ].map((s, i, all) => (
          <View key={`${s.kind}-${i}`} style={[st.stop, i < all.length - 1 && st.line]}>
            <View style={[st.badge, { backgroundColor: s.color }]}>
              <Icon name={s.doneAt ? 'checkmark' : s.up ? 'arrow-up' : 'arrow-down'} size={14} color="#fff" />
            </View>
            <View style={{ flex: 1 }}>
              <Muted>{s.kind}</Muted>
              <Body style={{ fontWeight: '700', fontSize: 17 }}>{shortCity(s.city)}</Body>
              <Muted>{s.doneAt ? `Done ${fmtDayTime(s.doneAt)}` : s.at ? `Scheduled ${fmtDayTime(s.at)}` : 'Time from dispatch'}</Muted>
            </View>
            <Button small variant="secondary" title="Map" icon="navigate-outline" onPress={() => openMaps(s.city)} />
          </View>
        ))}
      </Card>

      {load.miles ? <Muted>Trip miles: {load.miles.toLocaleString()} mi</Muted> : null}

      {load.notes ? <Card><Muted>From dispatch</Muted><Body>{load.notes}</Body></Card> : null}

      <SectionTitle title="My paperwork" />
      <Card style={{ paddingVertical: 4 }}>
        {(['pod', 'bol', 'lumper', 'scale'] as DocType[]).map((t, i, arr) => {
          const d = docs.find((x) => x.type === t);
          return (
            <View key={t} style={[st.doc, i < arr.length - 1 && st.line]}>
              <Icon name={d ? 'checkmark-circle' : t === 'pod' ? 'alert-circle-outline' : 'ellipse-outline'} size={20} color={d ? colors.green : t === 'pod' && load.status === 'delivered' ? colors.red : colors.ink3} />
              <View style={{ flex: 1 }}>
                <Body style={{ fontWeight: '600' }}>{DOC_LABELS[t]}</Body>
                <Muted>{d ? `${d.pages.length} ${d.pages.length === 1 ? 'page' : 'pages'} sent` : t === 'pod' ? 'Needed to get paid' : 'Only if you have one'}</Muted>
              </View>
              <Button small variant={d ? 'ghost' : 'secondary'} title={d ? 'Add' : 'Scan'} icon="camera-outline" onPress={() => scan(t)} />
            </View>
          );
        })}
      </Card>

      <SectionTitle title="Extras on this load" />
      {extras.map((a) => (
        <Card key={a.id}><AccessorialSummary a={a} showMoney={false} /></Card>
      ))}
      <Button title="Report detention, layover, fuel…" icon="add-circle-outline" variant="secondary" onPress={() => router.push(`/report/${load.id}`)} />
      {data.settings?.ifta ? <Button title={t('Add fuel')} icon="water-outline" variant="secondary" onPress={() => router.push({ pathname: '/fuel', params: { loadId: load.id } })} /> : null}
    </Screen>
  );
}

const st = StyleSheet.create({
  pu: { backgroundColor: colors.navy, borderRadius: radius.lg, padding: 14 },
  puText: { fontSize: 30, fontWeight: '800', color: '#fff', letterSpacing: 1.5, fontVariant: ['tabular-nums'] },
  stop: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12 },
  line: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  badge: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  doc: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
});
