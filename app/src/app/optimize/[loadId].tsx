// Optimize stop order: current vs optimized (miles, drive time, cost, late appointments), then Apply.
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { ApiError } from '../../api/http';
import { hm, routingApi, usd, type OrderSummary, type StopOrderPreview } from '../../api/routing';
import { Banner, Body, Button, Card, H3, HStack, Muted, Pill, Screen, useWide } from '../../components/ui';
import { fmtDayTime } from '../../lib/format';
import { CheckRow } from '../../components/routing';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';

export default function OptimizeStops() {
  const { loadId } = useLocalSearchParams<{ loadId: string }>();
  const { session, load: getLoad, refresh } = useStore();
  const wide = useWide();
  const load = getLoad(loadId);
  const [fixFirst, setFixFirst] = useState(true);
  const [p, setP] = useState<StopOrderPreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const api = routingApi(session);

  useEffect(() => {
    if (!session) return;
    api.previewStopOrder(loadId, { fixFirst }).then((x) => { setP(x); setErr(null); }).catch((e) => setErr(e instanceof Error ? e.message : 'Could not work out the order'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadId, fixFirst, session?.token]);

  async function apply(confirmed: boolean) {
    if (!p) return;
    setBusy(true); setErr(null);
    try {
      await api.applyStopOrder(loadId, p.order, confirmed);
      await refresh();
      router.back();
    } catch (e) {
      if (e instanceof ApiError && e.data?.needsConfirm) setConfirm(e.message);
      else setErr(e instanceof Error ? e.message : 'Could not apply');
    } finally {
      setBusy(false);
    }
  }

  const title = load ? `#${load.loadNumber}: stop order` : 'Stop order';
  return (
    <Screen maxWidth={wide ? 1100 : 760}>
      <Stack.Screen options={{ title }} />
      <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <CheckRow checked={fixFirst} onPress={() => { setP(null); setErr(null); setFixFirst(!fixFirst); }} label="Keep the first stop first" />
        {p ? <Muted>{p.exact ? 'Best order found (all orders checked)' : 'Good order found (search)'} · {p.source === 'here' ? 'HERE truck times' : 'Estimate'}</Muted> : null}
      </HStack>
      {err ? <Banner tone="red" title={err} /> : null}
      {p?.note ? <Banner tone="amber" title={p.note} /> : null}
      {!p && !err ? <Muted>Working out the best order…</Muted> : null}
      {p ? (
        <>
          {p.changed ? (
            <Banner tone="green" icon="trending-down-outline" title={`Saves ${p.savings.miles} mi, ${hm(Math.max(0, p.savings.driveMin))} and ${usd(p.savings.cost)}`}
              body={p.optimized.problems.length < p.current.problems.length ? `Fixes ${p.current.problems.length - p.optimized.problems.length} late appointment${p.current.problems.length - p.optimized.problems.length === 1 ? '' : 's'}.` : undefined} />
          ) : (
            <Banner tone="blue" icon="checkmark-circle-outline" title="The stops are already in the best order." />
          )}
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 12 }}>
            <OrderCard title="Now" s={p.current} style={wide ? { flex: 1 } : undefined} />
            <OrderCard title="Optimized" s={p.optimized} best style={wide ? { flex: 1 } : undefined} />
          </View>
          <Muted>
            {p.startsFrom ? `Starts from: ${p.startsFrom}. ` : ''}Cost is fuel ({p.mpg} mpg at {usd(p.fuelPrice)}/gal{p.fuelPriceSource === 'purchases' ? ', your last 30 days' : ''}) plus tolls on the cheapest route.
            {p.hoursLeftMin !== null ? ` Driver has ${hm(p.hoursLeftMin)} of driving left (${p.hosMode === 'hard' ? 'a hard limit' : 'a warning only'}).` : ''} Stops the truck has reached stay where they are.
          </Muted>
          {confirm ? (
            <Card style={{ gap: 8, borderColor: colors.amber, borderWidth: 1 }}>
              <Body style={{ fontWeight: '700' }}>{confirm}</Body>
              <HStack>
                <Button small title="Apply anyway" loading={busy} onPress={() => apply(true)} />
                <Button small variant="secondary" title="Cancel" onPress={() => setConfirm(null)} />
              </HStack>
            </Card>
          ) : (
            <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
              <Button title={p.needsConfirm ? 'Apply (load is on the road)' : 'Apply new order'} icon="checkmark" disabled={!p.changed} loading={busy} onPress={() => apply(false)} />
              <Button variant="secondary" title="Keep current order" onPress={() => router.back()} />
            </View>
          )}
        </>
      ) : null}
    </Screen>
  );
}

function OrderCard({ title, s, best, style }: { title: string; s: OrderSummary; best?: boolean; style?: object }) {
  return (
    <Card style={[{ gap: 8 }, best ? { borderColor: colors.green, borderWidth: 1 } : null, style]}>
      <HStack style={{ justifyContent: 'space-between' }}>
        <H3>{title}</H3>
        {s.problems.length ? <Pill tone="red" label={`${s.problems.length} problem${s.problems.length === 1 ? '' : 's'}`} /> : <Pill tone="green" label="On time" />}
      </HStack>
      <HStack gap={16} style={{ flexWrap: 'wrap' }}>
        <Stat label="Miles" value={s.miles.toLocaleString()} />
        <Stat label="Drive" value={hm(s.driveMin)} />
        <Stat label="Fuel + tolls" value={usd(s.cost)} />
      </HStack>
      {s.stops.map((x, i) => (
        <HStack key={x.key} gap={10} style={{ alignItems: 'flex-start' }}>
          <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: x.type === 'pickup' ? colors.blue : colors.accent, alignItems: 'center', justifyContent: 'center' }}>
            <Body style={{ color: '#fff', fontWeight: '800', fontSize: 12 }}>{i + 1}</Body>
          </View>
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '600' }}>{x.name ? `${x.name}, ` : ''}{x.city}</Body>
            <Muted>
              {x.type === 'pickup' ? 'Pickup' : 'Drop'}{x.at ? ` · appt ${fmtDayTime(x.at)}` : ''}{x.eta ? ` · arrives ${fmtDayTime(x.eta)}` : ''}{x.eta && x.at && Date.parse(x.eta) < Date.parse(x.at) - 30 * 60000 ? ' (waits for the appointment)' : ''}{x.locked ? ' · stays' : ''}
            </Muted>
            {x.lateMin ? <Muted style={{ color: colors.red }}>{hm(x.lateMin)} late</Muted> : null}
          </View>
        </HStack>
      ))}
      {s.problems.map((t) => <Muted key={t} style={{ color: colors.red }}>{t}</Muted>)}
    </Card>
  );
}

const Stat = ({ label, value }: { label: string; value: string }) => (
  <View>
    <Muted>{label}</Muted>
    <Body style={{ fontWeight: '800', fontSize: 18 }}>{value}</Body>
  </View>
);
