import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Route, StatusPill } from '../../components/domain';
import { Body, Button, Card, Empty, H1, HStack, Icon, Muted, Pill, Screen, SectionTitle } from '../../components/ui';
import { fmtTime, relativeDay, shortCity } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors, radius } from '../../theme';
import type { Load } from '../../types';

export default function MyLoads() {
  const { data, session, readinessOf, updateLoad } = useStore();
  const me = data.drivers.find((d) => d.id === session?.driverId);
  const mine = data.loads.filter((l) => l.driverId === session?.driverId);
  const needsPod = (l: Load) => l.status === 'delivered' && readinessOf(l).missingDocs.includes('pod');

  const active = mine.filter((l) => l.status === 'in_transit').sort((a, b) => a.deliveryAt.localeCompare(b.deliveryAt));
  const upcoming = mine.filter((l) => l.status === 'booked').sort((a, b) => a.pickupAt.localeCompare(b.pickupAt));
  const paperwork = mine.filter(needsPod);
  const podBad = (l: Load) => data.documents.some((d) => d.loadId === l.id && d.type === 'pod' && (d.reviewStatus === 'rescan' || (d.check && !d.check.signed && d.reviewStatus !== 'accepted')));
  const done = mine.filter((l) => !needsPod(l) && !podBad(l) && (l.status === 'delivered' || l.status === 'invoiced' || l.status === 'paid'))
    .sort((a, b) => b.deliveryAt.localeCompare(a.deliveryAt)).slice(0, 5);
  const current = active[0] ?? upcoming[0];

  return (
    <Screen safeTop>
      <Muted style={{ marginTop: 4 }}>{me?.truck}</Muted>
      <H1>Hi, {me?.name.split(' ')[0]}</H1>

      {data.documents.filter((d) => (d.reviewStatus === 'rescan' || (d.type === 'pod' && d.check && !d.check.signed && d.reviewStatus !== 'accepted')) && (!d.loadId || mine.some((l) => l.id === d.loadId))).map((d) => {
        const l = mine.find((x) => x.id === d.loadId);
        return (
          <Pressable key={d.id} onPress={() => router.push({ pathname: '/scan/[loadId]', params: { loadId: d.loadId ?? 'any', type: d.type } })} style={st.alert}>
            <Icon name="camera-reverse" size={20} color="#fff" />
            <View style={{ flex: 1 }}>
              <Text style={st.alertTitle}>Rescan needed{l ? ` · #${l.loadNumber}` : ''}</Text>
              <Text style={st.alertBody}>{d.reviewNote || d.check?.note || 'The office needs a clearer copy.'}</Text>
            </View>
            <Icon name="chevron-forward" size={18} color="#fff" />
          </Pressable>
        );
      })}

      {paperwork.map((l) => (
        <Pressable key={l.id} onPress={() => router.push({ pathname: '/scan/[loadId]', params: { loadId: l.id, type: 'pod' } })} style={st.alert}>
          <Icon name="camera" size={20} color="#fff" />
          <View style={{ flex: 1 }}>
            <Text style={st.alertTitle}>Scan the signed POD</Text>
            <Text style={st.alertBody}>#{l.loadNumber} · delivered {relativeDay(l.deliveredAt ?? l.deliveryAt).toLowerCase()} in {shortCity(l.deliveryCity)}</Text>
          </View>
          <Icon name="chevron-forward" size={18} color="#fff" />
        </Pressable>
      ))}

      {current ? (
        <>
          <SectionTitle title={current.status === 'in_transit' ? 'On this load' : 'Next load'} />
          <Card style={{ gap: 14 }} onPress={() => router.push(`/trip/${current.id}`)}>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Body style={{ fontWeight: '700', color: colors.ink2 }}>#{current.loadNumber}</Body>
              <StatusPill status={current.status} />
            </HStack>
            <View style={st.pu}>
              <Muted>Pickup number</Muted>
              <Text style={st.puText} selectable>{current.pickupNumber || 'Ask dispatch'}</Text>
            </View>
            <Route load={current} />
            {current.status === 'booked' ? (
              <Button title="I've picked up" icon="cube-outline" variant="dark" onPress={() => updateLoad(current.id, { status: 'in_transit', pickedUpAt: new Date().toISOString() })} />
            ) : (
              <Button title="I've delivered" icon="flag-outline" onPress={() => { updateLoad(current.id, { status: 'delivered', deliveredAt: new Date().toISOString() }); router.push({ pathname: '/scan/[loadId]', params: { loadId: current.id, type: 'pod' } }); }} />
            )}
          </Card>
        </>
      ) : (
        <Empty icon="bus-outline" title="No loads assigned" body="Dispatch will assign your next load here." />
      )}

      <Button title="Scan any paperwork" icon="scan-outline" variant="secondary" onPress={() => router.push({ pathname: '/scan/[loadId]', params: { loadId: 'any' } })} />
      <Muted style={{ textAlign: 'center', marginTop: -4 }}>Receipts, BOLs, scale tickets. We match it to your load from the text.</Muted>

      {upcoming.filter((l) => l.id !== current?.id).length ? <SectionTitle title="Coming up" /> : null}
      {upcoming.filter((l) => l.id !== current?.id).map((l) => (
        <Card key={l.id} onPress={() => router.push(`/trip/${l.id}`)} style={st.small}>
          <View style={st.when}>
            <Text style={st.whenDay}>{relativeDay(l.pickupAt)}</Text>
            <Text style={st.whenTime}>{fmtTime(l.pickupAt)}</Text>
          </View>
          <View style={{ flex: 1 }}>
            <Route load={l} compact />
          </View>
          <Icon name="chevron-forward" size={16} color={colors.ink3} />
        </Card>
      ))}

      {done.length ? <SectionTitle title="Recently delivered" /> : null}
      {done.map((l) => (
        <Card key={l.id} onPress={() => router.push(`/trip/${l.id}`)} style={st.small}>
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '600' }}>{shortCity(l.pickupCity)} → {shortCity(l.deliveryCity)}</Body>
            <Muted>#{l.loadNumber} · {relativeDay(l.deliveredAt ?? l.deliveryAt)}</Muted>
          </View>
          <Pill label="Paperwork in" tone="green" icon="checkmark" />
        </Card>
      ))}
    </Screen>
  );
}

const st = StyleSheet.create({
  alert: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: colors.red, borderRadius: radius.lg, padding: 14 },
  alertTitle: { color: '#fff', fontSize: 16, fontWeight: '800' },
  alertBody: { color: 'rgba(255,255,255,0.85)', fontSize: 13, marginTop: 2 },
  pu: { backgroundColor: colors.surfaceAlt, borderRadius: radius.md, padding: 12 },
  puText: { fontSize: 26, fontWeight: '800', color: colors.ink, letterSpacing: 1, fontVariant: ['tabular-nums'] },
  small: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  when: { width: 70 },
  whenDay: { fontSize: 13, fontWeight: '800', color: colors.ink },
  whenTime: { fontSize: 12, color: colors.ink3 },
});
