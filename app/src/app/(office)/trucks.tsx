// Trucks: add, take out of service, see who drives each and whether the ELD is matched. On the Track plan 3 trucks are
// in the $27 base and each one after that is $9 a month, so a paying company confirms a 4th and later (like extra drivers).
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { ApiError } from '../../api/http';
import { isTrackOffice, trackApi } from '../../api/track';
import { AdminPage, Banner, Body, Button, Card, Empty, Field, HStack, Muted, Pill, Screen, useWide } from '../../components/ui';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';

type Truck = Awaited<ReturnType<typeof trackApi.trucks>>['trucks'][number];
const money = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;

export default function Trucks() {
  const { session, data, refresh } = useStore();
  const wide = useWide();
  const params = useLocalSearchParams<{ add?: string }>();
  const token = session?.mode === 'live' ? session.token ?? null : null;
  const [list, setList] = useState<Truck[] | null>(null);
  const [adding, setAdding] = useState(params.add === '1');
  const [f, setF] = useState({ unit: '', vin: '', plate: '' });
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ text: string; run: () => Promise<void> } | null>(null);
  const perTruck = data.plan?.limits.trucks?.extraCents ?? null;
  const track = isTrackOffice(data.plan);

  const load = useCallback(() => { if (token) trackApi.trucks(token).then((r) => setList(r.trucks), (e) => setErr(e instanceof Error ? e.message : 'Could not load trucks')); }, [token]);
  useEffect(() => { load(); }, [load]);

  /** Run; a 402 "confirm" (a paid extra truck) asks first, then runs again with the confirmation. */
  async function run(key: string, fn: (confirmed: boolean) => Promise<unknown>, done?: () => void) {
    setBusy(key);
    setErr(null);
    try {
      await fn(false);
      done?.();
      load();
      refresh();
    } catch (e) {
      if (e instanceof ApiError && e.data?.confirm) setConfirm({ text: e.message, run: async () => { await fn(true); done?.(); load(); refresh(); } });
      else setErr(e instanceof Error ? e.message : 'Not saved');
    } finally {
      setBusy(null);
    }
  }
  const add = () => run('add', (c) => trackApi.addTruck(token!, { unit: f.unit, vin: f.vin || undefined, plate: f.plate || undefined, confirmExtraTruck: c }), () => { setAdding(false); setF({ unit: '', vin: '', plate: '' }); });
  const nameOf = (id: string) => data.drivers.find((d) => d.id === id)?.name ?? 'Driver';
  const active = (list ?? []).filter((t) => t.active);

  if (!token) return <Screen><Banner tone="blue" title="Trucks need the live server." /></Screen>;
  const body = (
    <>
      {perTruck ? <Muted>{active.length} active {active.length === 1 ? 'truck' : 'trucks'} × {money(perTruck)} a month = {money(active.length * perTruck)} a month. Trucks out of service aren't billed.</Muted> : null}
      {confirm ? (
        <Banner tone="amber" icon="card-outline" title={confirm.text} body="It's added to your subscription now, prorated." action="Add the truck" onAction={async () => { const c = confirm; setConfirm(null); setBusy('add'); try { await c.run(); } catch (e) { setErr(e instanceof Error ? e.message : 'Not saved'); } finally { setBusy(null); } }} />
      ) : null}
      {err ? <Banner tone="red" title="Not done" body={err} /> : null}
      {adding ? (
        <Card style={{ gap: 10 }}>
          <Body style={{ fontWeight: '700' }}>Add a truck</Body>
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
            <View style={{ flex: 1 }}><Field label="Unit number" value={f.unit} onChangeText={(v) => setF({ ...f, unit: v })} placeholder="Truck 12" /></View>
            <View style={{ flex: 2 }}><Field label="VIN (optional)" value={f.vin} onChangeText={(v) => setF({ ...f, vin: v })} autoCapitalize="characters" /></View>
            <View style={{ flex: 1 }}><Field label="Plate (optional)" value={f.plate} onChangeText={(v) => setF({ ...f, plate: v })} autoCapitalize="characters" /></View>
          </View>
          <HStack>
            <Button small title="Save truck" loading={busy === 'add'} disabled={!f.unit.trim()} onPress={add} />
            <Button small variant="ghost" title="Cancel" onPress={() => setAdding(false)} />
          </HStack>
          <Muted>Assign drivers to a truck on the Drivers screen (their truck). Matching to your ELD is in Settings → ELD.</Muted>
        </Card>
      ) : null}
      {list === null ? <Muted>Loading…</Muted> : list.length === 0 ? <Empty icon="bus-outline" title="No trucks yet" body="Add your first truck to see it on the map." /> : (
        <Card style={{ paddingVertical: 4 }}>
          {list.map((t, i) => (
            <View key={t.id} style={{ flexDirection: wide ? 'row' : 'column', alignItems: wide ? 'center' : 'flex-start', gap: 8, paddingVertical: 12, borderTopWidth: i ? 1 : 0, borderTopColor: colors.line }}>
              <View style={{ flex: 1, gap: 2 }}>
                <HStack gap={8}>
                  <Body style={{ fontWeight: '800' }}>{t.unit}</Body>
                  {!t.active ? <Pill label="Out of service" /> : t.eldProvider ? <Pill label="ELD matched" tone="green" icon="hardware-chip-outline" /> : null}
                </HStack>
                <Muted>{t.driverIds.length ? t.driverIds.map(nameOf).join(', ') : 'No driver'}{t.vin ? ` · VIN ${t.vin}` : ''}{t.plate ? ` · ${t.plate}` : ''}</Muted>
              </View>
              <HStack gap={6}>
                {t.active ? <Button small variant="ghost" title="On the map" icon="map-outline" onPress={() => router.push('/map')} /> : null}
                <Button small variant="secondary" title={t.active ? 'Take out of service' : 'Back in service'} loading={busy === t.id}
                  onPress={() => run(t.id, (c) => trackApi.setTruckActive(token, t.id, !t.active, c))} />
              </HStack>
            </View>
          ))}
        </Card>
      )}
      {track ? <Button small variant="ghost" title="Connect your ELD" icon="hardware-chip-outline" onPress={() => router.push('/eld')} style={{ alignSelf: 'flex-start' }} /> : null}
    </>
  );
  const addBtn = <Button small title="Add truck" icon="add" onPress={() => setAdding(true)} />;
  if (wide) return <AdminPage title="Trucks" sub={`${active.length} active`} actions={addBtn}>{body}</AdminPage>;
  return (
    <Screen safeTop>
      <HStack style={{ justifyContent: 'space-between' }}><Body style={{ fontSize: 26, fontWeight: '800' }}>Trucks</Body>{addBtn}</HStack>
      {body}
    </Screen>
  );
}
