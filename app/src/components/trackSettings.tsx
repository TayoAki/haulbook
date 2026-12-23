// Track plan: the trimmed Settings screen (company, plan, location sources, account). The full office's settings
// (invoicing, factoring, email, brokers…) come back after "Upgrade to Fleet".
import { router } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { DeleteCompany, SignOutEverywhere } from './AccountSettings';
import { AdminPage, Banner, Body, Button, Card, Field, H1, Muted, Row, Screen, SectionTitle, Toggle, useWide } from './ui';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';

export function TrackOfficeSettings() {
  const { data, updateSettings, signOut, session } = useStore();
  const wide = useWide();
  const s = data.settings!;
  const plan = data.plan;
  const [company, setCompany] = useState({ name: s.companyName, mc: s.mcNumber });
  const [msg, setMsg] = useState<{ tone: 'green' | 'red'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  async function run(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    setMsg(null);
    try {
      await fn();
      setMsg({ tone: 'green', text: ok });
    } catch (e) {
      setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Something went wrong' });
    } finally {
      setBusy(null);
    }
  }
  const trucks = plan?.usage.trucks ?? 0;
  const per = plan?.limits.trucks?.extraCents ?? 900;
  const eld = s.integrations.eld?.connected ?? [];

  const body = (
    <View style={{ gap: 12 }}>
      {msg ? <Banner tone={msg.tone} icon={msg.tone === 'green' ? 'checkmark-circle' : 'alert-circle'} title={msg.text} /> : null}
      {plan ? (
        <Card style={{ gap: 8 }}>
          <Row
            label={`${plan.name} plan`}
            sub={`${trucks} ${trucks === 1 ? 'truck' : 'trucks'} × $${(per / 100).toFixed(0)} a month${plan.status === 'trialing' && plan.trialEndsAt ? ` · free trial until ${new Date(plan.trialEndsAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : ''}`}
            icon="ribbon-outline"
            right={<Button small variant="secondary" title="Plan" onPress={() => router.push('/plan')} />}
            last
          />
        </Card>
      ) : null}
      <Card style={{ gap: 6, backgroundColor: colors.surfaceAlt }}>
        <Body style={{ fontWeight: '700' }}>Want to book loads and bill too?</Body>
        <Muted>Upgrade to Fleet for loads, dispatch, invoices, factoring and driver pay. Your trucks, drivers and map stay as they are.</Muted>
        <Button small title="Upgrade to Fleet" icon="arrow-up-circle-outline" onPress={() => router.push('/plan')} style={{ alignSelf: 'flex-start' }} />
      </Card>

      <SectionTitle title="Where positions come from" />
      <Card style={{ paddingVertical: 0 }}>
        <Row label="ELD (Samsara, Motive, Geotab)" icon="hardware-chip-outline" onPress={() => router.push('/eld')}
          sub={eld.length ? `Connected: ${eld.map((p) => p[0].toUpperCase() + p.slice(1)).join(', ')}. Used first for matched trucks.` : 'Best source. Connect it and match vehicles to your trucks.'} />
        <Row label="Share location while on duty" icon="phone-portrait-outline"
          sub="Trucks without an ELD use the driver's phone. Drivers see “Sharing location with your company” and share only while they are on duty."
          right={<Toggle value={!!s.shareOnDuty} onChange={(v) => run('duty', () => updateSettings({ shareOnDuty: v }), v ? 'Drivers can go on duty in the app now.' : 'Phone location sharing is off. Every driver went off duty.')} />} last />
      </Card>
      <Muted>Phone points are deleted after {s.gps?.retentionDays ?? 30} days.</Muted>

      <SectionTitle title="Company" />
      <Card style={{ gap: 10 }}>
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
          <Field style={wide ? { flex: 2 } : undefined} label="Company name" value={company.name} onChangeText={(v) => setCompany({ ...company, name: v })} />
          <Field style={wide ? { flex: 1 } : undefined} label="MC number" value={company.mc} onChangeText={(v) => setCompany({ ...company, mc: v })} />
        </View>
        <Button small variant="secondary" title="Save company" style={{ alignSelf: 'flex-start' }} loading={busy === 'co'}
          onPress={() => run('co', () => updateSettings({ companyName: company.name, mcNumber: company.mc }), 'Company saved.')} />
      </Card>

      <SectionTitle title="Account" />
      <Card style={{ paddingVertical: 0 }}>
        <Row label={session?.name ?? 'Office'} sub="Signed in to the HaulBook server" icon="person-circle-outline" />
        <Row label="Feedback you've sent" sub="What you asked for and where it stands" icon="chatbubble-ellipses-outline" onPress={() => router.push('/feedback')} />
        <Row label="Sign out" icon="log-out-outline" onPress={async () => { await signOut(); router.replace('/'); }} last />
      </Card>
      <SignOutEverywhere />
      <DeleteCompany />
    </View>
  );
  if (wide) return <AdminPage title="Settings">{body}</AdminPage>;
  return (
    <Screen safeTop>
      <H1 style={{ marginTop: 4 }}>Settings</H1>
      <Body style={{ color: colors.ink2 }}>{s.companyName}</Body>
      {body}
    </Screen>
  );
}
