import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { getApi } from '../../api';
import { auth } from '../../api/http';
import { AdminPage, Banner, Body, Button, Card, Chips, Field, H1, HStack, Muted, Pill, Row, Screen, SectionTitle, Toggle, useWide } from '../../components/ui';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { SubmitMethod } from '../../types';

export default function Settings() {
  const { data, updateSettings, saveFactorFtp, signOut, session, refresh } = useStore();
  const wide = useWide();
  const s = data.settings;
  const [company, setCompany] = useState({ name: s?.companyName ?? '', mc: s?.mcNumber ?? '' });
  const [factorEmail, setFactorEmail] = useState(s?.factorEmail ?? '');
  const [ftp, setFtp] = useState({ host: '', user: '', password: '', folder: '' });
  const [msg, setMsg] = useState<{ tone: 'green' | 'red'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    if (s) {
      setCompany({ name: s.companyName, mc: s.mcNumber });
      setFactorEmail(s.factorEmail);
    }
  }, [s?.companyName, s?.mcNumber, s?.factorEmail]);
  if (!s) return null;
  const live = session?.mode === 'live';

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

  async function connectQuickBooks() {
    await run('qbo', async () => {
      const url = await getApi().quickBooksConnectUrl();
      await WebBrowser.openBrowserAsync(url);
      await refresh();
    }, 'If you approved the connection, QuickBooks is now linked.');
  }

  const body = (
    <View style={{ gap: 12 }}>
      {msg ? <Banner tone={msg.tone} icon={msg.tone === 'green' ? 'checkmark-circle' : 'alert-circle'} title={msg.text} /> : null}

      <SectionTitle title="Company" />
      <Card style={{ gap: 10 }}>
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
          <Field style={{ flex: 2 }} label="Carrier name (on invoices)" value={company.name} onChangeText={(v) => setCompany({ ...company, name: v })} />
          <Field style={{ flex: 1 }} label="MC number" value={company.mc} onChangeText={(v) => setCompany({ ...company, mc: v })} />
        </View>
        <Button small variant="secondary" title="Save company" style={{ alignSelf: 'flex-start' }} loading={busy === 'co'}
          onPress={() => run('co', () => updateSettings({ companyName: company.name, mcNumber: company.mc }), 'Company saved.')} />
      </Card>

      <SectionTitle title="Invoicing" />
      <Card style={{ paddingVertical: 0 }}>
        <Row label="Extra charge rates" sub="Detention, layover, stops, fuel, early/late — and who pays" icon="pricetags-outline" onPress={() => router.push('/rates')} />
        <Row label="Review before sending" sub="Tick each packet before it goes to the factor" icon="eye-outline" right={<Toggle value={s.requireApproval} onChange={(v) => updateSettings({ requireApproval: v })} />} last />
      </Card>

      <SectionTitle title="Factoring" />
      <Card style={{ gap: 12 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Muted>Factoring company</Muted>
          <Pill label={s.factorName || 'Not set'} tone="blue" />
        </HStack>
        <Muted>How packets reach them</Muted>
        <Chips<SubmitMethod>
          value={s.factorMethod}
          onChange={(v) => run('method', () => updateSettings({ factorMethod: v }), v === 'ftp' ? 'Packets will go by FTP.' : 'Packets will go by email.')}
          options={[
            { value: 'email', label: 'Email', icon: 'mail-outline' },
            { value: 'ftp', label: 'FTP (RTS)', icon: 'server-outline' },
          ]}
        />
        {s.factorMethod === 'email' ? (
          <>
            <Field label="Factor's submission email" value={factorEmail} onChangeText={setFactorEmail} autoCapitalize="none" keyboardType="email-address" placeholder="schedules@yourfactor.com" />
            <Button small variant="secondary" title="Save email" style={{ alignSelf: 'flex-start' }} loading={busy === 'fe'} onPress={() => run('fe', () => updateSettings({ factorEmail }), 'Factor email saved.')} />
            {live && s.integrations.email === false ? <Muted style={{ color: colors.amber }}>The server can't send email yet (RESEND_API_KEY isn't set on Railway).</Muted> : null}
          </>
        ) : (
          <>
            <Muted>RTS Pro takes invoice batches by FTP. Ask your RTS rep to open an FTP integration ticket for your MC number; they send the host, user and password.</Muted>
            {s.integrations.factorFtp ? <Pill label="FTP login saved" tone="green" icon="checkmark" /> : null}
            <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
              <Field style={{ flex: 2 }} label="Host" value={ftp.host} onChangeText={(v) => setFtp({ ...ftp, host: v })} autoCapitalize="none" placeholder="ftp.example.com" />
              <Field style={{ flex: 1 }} label="Folder" value={ftp.folder} onChangeText={(v) => setFtp({ ...ftp, folder: v })} autoCapitalize="none" placeholder="optional" />
            </View>
            <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
              <Field style={{ flex: 1 }} label="User" value={ftp.user} onChangeText={(v) => setFtp({ ...ftp, user: v })} autoCapitalize="none" />
              <Field style={{ flex: 1 }} label="Password" value={ftp.password} onChangeText={(v) => setFtp({ ...ftp, password: v })} secureTextEntry />
            </View>
            <Button small variant="secondary" title="Save FTP login" style={{ alignSelf: 'flex-start' }} loading={busy === 'ftp'} disabled={!ftp.host || !ftp.user || !ftp.password}
              onPress={() => run('ftp', async () => { await saveFactorFtp(ftp); setFtp({ host: '', user: '', password: '', folder: '' }); }, 'FTP login saved. The password is stored on the server and never shown again.')} />
          </>
        )}
      </Card>

      <SectionTitle title="Connections" />
      <Card style={{ paddingVertical: 0 }}>
        <Row
          label="QuickBooks Online"
          sub={s.integrations.quickbooks ? 'Invoices and customers sync when packets are sent' : s.integrations.quickbooksAvailable ? 'Push invoices and customers, pull payment status' : 'Needs QBO_CLIENT_ID / SECRET on the server'}
          icon="calculator-outline"
          right={s.integrations.quickbooks ? <Pill label="Connected" tone="green" /> : <Button small variant="secondary" title="Connect" loading={busy === 'qbo'} disabled={!live || !s.integrations.quickbooksAvailable} onPress={connectQuickBooks} />}
        />
        <Row label="AI document reading" sub="Rate confirmation fill-in and POD checks" icon="sparkles-outline" right={<Pill label={s.integrations.ai ? 'On' : 'Off'} tone={s.integrations.ai ? 'green' : 'neutral'} />} />
        <Row label="DAT load board" sub="Needs a DAT One plan with API access" icon="cloud-download-outline" right={<Pill label="Not connected" />} />
        <Row label="End-of-day email" sub="Delivered, missing paperwork, invoices sent" icon="mail-unread-outline" onPress={() => router.push('/eod')} last />
      </Card>

      {!wide ? (
        <>
          <SectionTitle title="Team" />
          <Card style={{ paddingVertical: 0 }}>
            <Row label="Drivers" sub={`${data.drivers.length} drivers`} icon="people-outline" onPress={() => router.push('/drivers')} />
            <Row label="Brokers" sub={`${data.brokers.length} brokers`} icon="business-outline" onPress={() => router.push('/brokers')} last />
          </Card>
        </>
      ) : null}

      <SectionTitle title="Account" />
      <Card style={{ paddingVertical: 0 }}>
        <Row label={session?.name ?? 'Office'} sub={live ? 'Signed in to the HaulBook server' : 'Offline demo'} icon="person-circle-outline" />
        {session?.demo && live ? (
          <Row label="Reset the demo" sub="Puts the demo company back to its starting data" icon="refresh-outline" onPress={() => run('reset', async () => { await auth.resetDemo(); await refresh(); }, 'Demo data reset.')} />
        ) : null}
        <Row label="Sign out" icon="log-out-outline" onPress={async () => { await signOut(); router.replace('/'); }} last />
      </Card>
      {session?.demo ? <Text style={{ color: colors.ink3, fontSize: 12 }}>The demo company is shared by everyone trying the demo.</Text> : null}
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
