// Settings → ELD (plan 13): connect Samsara, Motive or Geotab, match their vehicles and drivers, auto detention.
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../api';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row, Screen, SectionTitle, Toggle, useWide } from '../components/ui';
import { fmtDayTime } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import type { EldOverview, EldProvider } from '../types';

export default function Eld() {
  const { data, session, updateSettings, refresh } = useStore();
  const wide = useWide();
  const live = session?.mode === 'live';
  const [o, setO] = useState<EldOverview | null>(null);
  const [msg, setMsg] = useState<{ tone: 'green' | 'red'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [geo, setGeo] = useState({ database: '', userName: '', password: '', server: '' });

  const load = useCallback(() => getApi().eldOverview().then(setO).catch((e) => setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Could not load ELD settings' })), []);
  useEffect(() => { load(); }, [load]);

  async function run(key: string, fn: () => Promise<unknown>, ok?: string) {
    setBusy(key);
    setMsg(null);
    try {
      await fn();
      if (ok) setMsg({ tone: 'green', text: ok });
    } catch (e) {
      setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Something went wrong' });
    } finally {
      setBusy(null);
    }
  }

  const connect = (p: EldProvider, label: string) =>
    run(p, async () => {
      const url = await getApi().eldConnectUrl(p);
      await WebBrowser.openBrowserAsync(url);
      await load();
      await refresh();
    }, `If you approved HaulBook in ${label}, it is now connected.`);

  const truckName = (id: string | null) => data.trucks?.find((t) => t.id === id)?.unit;
  const driverName = (id: string | null) => data.drivers.find((d) => d.id === id)?.name;
  const anyConnected = !!o?.providers.some((p) => p.connected);
  const suggestions = (o?.vehicles ?? []).filter((v) => !v.truckId && v.suggestedTruckId).length + (o?.drivers ?? []).filter((d) => !d.driverId && d.suggestedDriverId).length;

  return (
    <Screen>
      {msg ? <Banner tone={msg.tone} icon={msg.tone === 'green' ? 'checkmark-circle' : 'alert-circle'} title={msg.text} /> : null}
      {!live ? <Banner tone="blue" icon="information-circle" title="Connecting an ELD needs the live server." /> : null}
      <Muted>Connect the ELD your trucks already have. HaulBook reads truck location, stop arrival and departure, drivers' hours and IFTA miles. Nothing is sent to the ELD.</Muted>

      <SectionTitle title="Connections" />
      <Card style={{ paddingVertical: 0 }}>
        {(o?.providers ?? []).map((p, i, all) => (
          <View key={p.provider}>
            <Row
              label={p.label}
              icon="hardware-chip-outline"
              sub={p.status === 'broken' ? p.lastError ?? `Reconnect ${p.label}` : p.connected ? (p.lastSyncAt ? `Last sync ${fmtDayTime(p.lastSyncAt)}` : 'Connected. First sync within 5 minutes') : p.available ? (p.kind === 'oauth' ? `Sign in with ${p.label} to approve HaulBook` : 'Needs an API user from your Geotab admin') : 'Not set up on this server yet'}
              right={p.status === 'broken' ? (
                <Button small title={`Reconnect`} loading={busy === p.provider} onPress={() => (p.kind === 'oauth' ? connect(p.provider, p.label) : setMsg({ tone: 'red', text: 'Enter the Geotab API user again below.' }))} />
              ) : p.connected ? (
                <Button small variant="secondary" title="Disconnect" loading={busy === `d-${p.provider}`} onPress={() => run(`d-${p.provider}`, async () => { setO(await getApi().eldDisconnect(p.provider)); await refresh(); }, `${p.label} disconnected. HaulBook stopped syncing.`)} />
              ) : p.kind === 'oauth' ? (
                <Button small variant="secondary" title="Connect" disabled={!live || !p.available} loading={busy === p.provider} onPress={() => connect(p.provider, p.label)} />
              ) : <Pill label={p.available ? 'Off' : 'Not available'} tone="neutral" />}
              last={i === all.length - 1}
            />
            {p.status === 'broken' && p.lastError ? null : p.connected && p.lastError ? <Muted style={{ color: colors.amber, paddingBottom: 8 }}>{p.lastError}</Muted> : null}
          </View>
        ))}
      </Card>

      {o?.providers.find((p) => p.provider === 'geotab' && p.available && p.status !== 'connected') ? (
        <Card style={{ gap: 10 }}>
          <Body style={{ fontWeight: '700' }}>Geotab API user</Body>
          <Muted>Ask your Geotab admin to create a user just for HaulBook (a service account with read access at the root group). A staff password change then won't break the link.</Muted>
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
            <Field style={wide ? { flex: 1 } : undefined} label="Database" value={geo.database} onChangeText={(v) => setGeo({ ...geo, database: v })} autoCapitalize="none" />
            <Field style={wide ? { flex: 1 } : undefined} label="Server" value={geo.server} onChangeText={(v) => setGeo({ ...geo, server: v })} autoCapitalize="none" placeholder="my.geotab.com" />
          </View>
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
            <Field style={wide ? { flex: 1 } : undefined} label="User name" value={geo.userName} onChangeText={(v) => setGeo({ ...geo, userName: v })} autoCapitalize="none" />
            <Field style={wide ? { flex: 1 } : undefined} label="Password" value={geo.password} onChangeText={(v) => setGeo({ ...geo, password: v })} secureTextEntry />
          </View>
          <Button small title="Connect Geotab" style={{ alignSelf: 'flex-start' }} disabled={!live || !geo.database || !geo.userName || !geo.password} loading={busy === 'geotab'}
            onPress={() => run('geotab', async () => { setO(await getApi().eldConnectGeotab(geo)); setGeo({ database: '', userName: '', password: '', server: '' }); await refresh(); }, 'Geotab connected. The password is stored sealed on the server and never shown again.')} />
        </Card>
      ) : null}

      {anyConnected ? (
        <>
          <SectionTitle title="Trucks" action={suggestions ? 'Accept suggestions' : 'Sync now'} onAction={() => suggestions
            ? run('accept', async () => setO(await getApi().eldMatch({
                vehicles: o!.vehicles.filter((v) => !v.truckId && v.suggestedTruckId).map((v) => ({ provider: v.provider, externalId: v.externalId, truckId: v.suggestedTruckId })),
                drivers: o!.drivers.filter((d) => !d.driverId && d.suggestedDriverId).map((d) => ({ provider: d.provider, externalId: d.externalId, driverId: d.suggestedDriverId })),
              })), 'Matches saved.')
            : run('sync', async () => { await getApi().eldSync(); await load(); }, 'Synced.')} />
          <Muted>Match each ELD vehicle to a HaulBook truck. Unmatched vehicles are ignored.</Muted>
          {(o?.vehicles ?? []).map((v) => (
            <Card key={`${v.provider}:${v.externalId}`} style={{ gap: 8 }}>
              <HStack style={{ justifyContent: 'space-between' }}>
                <View style={{ flex: 1 }}>
                  <Body style={{ fontWeight: '700' }}>{v.name || v.externalId}</Body>
                  <Muted>{v.provider === 'samsara' ? 'Samsara' : v.provider === 'motive' ? 'Motive' : 'Geotab'}{v.vin ? ` · VIN ${v.vin}` : ''}</Muted>
                </View>
                {v.truckId ? <Pill label={truckName(v.truckId) ?? 'Matched'} tone="green" icon="checkmark" /> : v.suggestedTruckId ? <Pill label={`${truckName(v.suggestedTruckId)}? (${v.suggestedBy === 'vin' ? 'VIN' : 'unit'})`} tone="amber" /> : <Pill label="Not matched" tone="neutral" />}
              </HStack>
              <Chips<string>
                value={v.truckId ?? ''}
                onChange={(truckId) => run('m', async () => setO(await getApi().eldMatch({ vehicles: [{ provider: v.provider, externalId: v.externalId, truckId: truckId || null }] })))}
                options={[{ value: '', label: 'None' }, ...(data.trucks ?? []).filter((t) => t.active !== false).map((t) => ({ value: t.id, label: t.unit }))]}
              />
            </Card>
          ))}

          <SectionTitle title="Drivers" />
          <Muted>Matched drivers show hours left when you assign a load.</Muted>
          {(o?.drivers ?? []).map((d) => (
            <Card key={`${d.provider}:${d.externalId}`} style={{ gap: 8 }}>
              <HStack style={{ justifyContent: 'space-between' }}>
                <Body style={{ fontWeight: '700', flex: 1 }}>{d.name || d.externalId}</Body>
                {d.driverId ? <Pill label={driverName(d.driverId) ?? 'Matched'} tone="green" icon="checkmark" /> : d.suggestedDriverId ? <Pill label={`${driverName(d.suggestedDriverId)}?`} tone="amber" /> : <Pill label="Not matched" tone="neutral" />}
              </HStack>
              <Chips<string>
                value={d.driverId ?? ''}
                onChange={(driverId) => run('m', async () => setO(await getApi().eldMatch({ drivers: [{ provider: d.provider, externalId: d.externalId, driverId: driverId || null }] })))}
                options={[{ value: '', label: 'None' }, ...data.drivers.filter((x) => x.active !== false).map((x) => ({ value: x.id, label: x.name }))]}
              />
            </Card>
          ))}

          <SectionTitle title="Detention" />
          <Card style={{ paddingVertical: 0 }}>
            <Row label="Draft detention from ELD times" sub="When a truck stays past the free time. You still approve each one." icon="time-outline"
              right={<Toggle value={o?.settings.autoDetentionFromEld !== false} onChange={(v) => run('auto', async () => { await updateSettings({ autoDetentionFromEld: v }); await load(); })} />} last />
          </Card>
          <Muted>Drivers are told in their app that the ELD shares the truck's location with the office. Personal conveyance is never used.</Muted>
        </>
      ) : null}
    </Screen>
  );
}
