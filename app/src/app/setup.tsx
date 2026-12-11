import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import * as WebBrowser from 'expo-web-browser';
import { Platform, Text, View } from 'react-native';
import { apiBase, auth } from '../api/http';
import { Banner, Body, Button, Card, Field, Muted, Screen, SectionTitle, Toggle } from '../components/ui';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';

/** First-run: create the carrier and the first office login. Needs the server's SETUP_KEY. */
export default function Setup() {
  const { signInLive } = useStore();
  const [f, setF] = useState({ setupKey: '', companyName: '', mcNumber: '', name: '', email: '', password: '' });
  const [sample, setSample] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [drivers, setDrivers] = useState<{ name: string; phone: string; pin: string }[] | null>(null);
  const set = (k: keyof typeof f) => (v: string) => setF((p) => ({ ...p, [k]: v }));
  // When the server allows sign-up, new carriers don't need a setup key.
  const [open, setOpen] = useState(false);
  useEffect(() => { auth.health().then((h) => setOpen(!!h.signup)).catch(() => {}); }, []);

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      const r = await auth.setup({ ...f, setupKey: f.setupKey || undefined, sampleData: sample });
      await signInLive(r);
      if (r.sample?.drivers?.length) setDrivers(r.sample.drivers);
      else router.replace('/home');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Setup failed');
    } finally {
      setBusy(false);
    }
  }

  // The phone app keeps account creation small: new companies sign up on the web, then sign in here.
  if (Platform.OS !== 'web') {
    return (
      <Screen>
        <Banner tone="neutral" icon="globe-outline" title="Create your company on the web" body="Sign up in your browser, add your drivers, then sign in here with your email and password." />
        <Button title="Open sign-up page" icon="open-outline" onPress={() => WebBrowser.openBrowserAsync(`${apiBase()}/setup`)} />
        <Button title="Back to sign in" variant="ghost" onPress={() => router.back()} />
      </Screen>
    );
  }

  if (drivers) {
    return (
      <Screen footer={<Button title="Go to the office" onPress={() => router.replace('/home')} />}>
        <Banner tone="green" icon="checkmark-circle" title="Company created" body="Sample driver logins for trying the driver app. Write these down; the PIN isn't shown again." />
        {drivers.map((d) => (
          <Card key={d.phone}>
            <Body style={{ fontWeight: '700' }}>{d.name}</Body>
            <Muted>Phone {d.phone} · PIN {d.pin}</Muted>
          </Card>
        ))}
      </Screen>
    );
  }

  return (
    <Screen footer={<Button title="Create company" loading={busy} onPress={submit} disabled={(!open && !f.setupKey) || !f.companyName || !f.email || f.password.length < 8} />}>
      {open ? (
        <Muted>Create your company. It takes a minute, and you can add drivers right after.</Muted>
      ) : (
        <>
          <Muted>You'll get the setup key from whoever runs your HaulBook server (it's the SETUP_KEY variable on Railway).</Muted>
          <Field label="Setup key" value={f.setupKey} onChangeText={set('setupKey')} autoCapitalize="none" secureTextEntry />
        </>
      )}
      <SectionTitle title="Company" />
      <Field label="Company name" value={f.companyName} onChangeText={set('companyName')} placeholder="Reed Transport LLC" />
      <Field label="MC number" value={f.mcNumber} onChangeText={set('mcNumber')} placeholder="MC 1048837" />
      <SectionTitle title="Your office login" />
      <Field label="Your name" value={f.name} onChangeText={set('name')} />
      <Field label="Email" value={f.email} onChangeText={set('email')} autoCapitalize="none" keyboardType="email-address" />
      <Field label="Password" value={f.password} onChangeText={set('password')} secureTextEntry hint="At least 8 characters" />
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
        <Body>Add sample loads and drivers</Body>
        <Toggle value={sample} onChange={setSample} />
      </View>
      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
    </Screen>
  );
}
