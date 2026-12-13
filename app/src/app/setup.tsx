import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import * as WebBrowser from 'expo-web-browser';
import { Platform, Pressable, Text, View } from 'react-native';
import { auth, webBase } from '../api/http';
import { Banner, Body, Button, Card, Field, H1, HStack, Icon, Muted, Screen, SectionTitle, Toggle, type IconName } from '../components/ui';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';

type Use = 'track' | 'full';
const USES: { value: Use; icon: IconName; title: string; body: string; price: string }[] = [
  { value: 'track', icon: 'map-outline', title: 'Track my trucks', body: 'See every truck on a map, from your ELD or your drivers’ phones. Share a truck’s location with a link.', price: '$27/month for up to 3 trucks, then $9 per truck · 14-day free trial' },
  { value: 'full', icon: 'receipt-outline', title: 'Run loads and billing', body: 'Book loads, dispatch, driver paperwork, invoices and factoring, driver pay. The truck map is included.', price: 'Fleet plan, $99 a month · 14-day free trial' },
];

/** First-run: create the carrier and the first office login. Needs the server's SETUP_KEY. */
export default function Setup() {
  const { signInLive } = useStore();
  const [f, setF] = useState({ setupKey: '', companyName: '', mcNumber: '', name: '', email: '', password: '' });
  const [sample, setSample] = useState(false);
  // "What do you want HaulBook for?": the Track plan or the full office. Upgrading later keeps everything.
  const [use, setUse] = useState<Use | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [drivers, setDrivers] = useState<{ name: string; phone: string; pin: string }[] | null>(null);
  const set = (k: keyof typeof f) => (v: string) => setF((p) => ({ ...p, [k]: v }));
  // When the server allows sign-up, new carriers don't need a setup key.
  const [open, setOpen] = useState(false);
  // Plan prices show only once billing is enforced on the server (BILLING_ENFORCE); hidden during the beta.
  const [showPrices, setShowPrices] = useState(false);
  useEffect(() => { auth.health().then((h) => { setOpen(!!h.signup); setShowPrices(!!h.billingEnforced); }).catch(() => {}); }, []);

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      const r = await auth.setup({ ...f, setupKey: f.setupKey || undefined, sampleData: use === 'full' && sample, use: use ?? 'full' });
      await signInLive(r);
      if (r.sample?.drivers?.length) setDrivers(r.sample.drivers);
      else router.replace(use === 'track' ? '/trucks?add=1' : '/home');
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
        <Button title="Open sign-up page" icon="open-outline" onPress={() => WebBrowser.openBrowserAsync(`${webBase()}/setup`)} />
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

  if (!use) {
    return (
      <Screen>
        <H1>What do you want HaulBook for?</H1>
        <Muted>You can switch later. Your trucks and drivers come with you.</Muted>
        {USES.map((u) => (
          <Pressable key={u.value} accessibilityRole="button" accessibilityLabel={u.title} onPress={() => setUse(u.value)}
            style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [{ backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: hovered ? colors.accent : colors.line, padding: 18, gap: 8 }, pressed && { opacity: 0.85 }]}>
            <HStack gap={12}>
              <View style={{ width: 44, height: 44, borderRadius: 12, backgroundColor: colors.accentSoft, alignItems: 'center', justifyContent: 'center' }}>
                <Icon name={u.icon} size={24} color={colors.accent} />
              </View>
              <Text style={{ fontSize: 19, fontWeight: '800', color: colors.ink, flex: 1 }}>{u.title}</Text>
              <Icon name="chevron-forward" size={20} color={colors.ink3} />
            </HStack>
            <Body>{u.body}</Body>
            {showPrices ? <Muted>{u.price}</Muted> : null}
          </Pressable>
        ))}
        <Button title="Back to sign in" variant="ghost" onPress={() => router.back()} />
      </Screen>
    );
  }

  const chosen = USES.find((u) => u.value === use)!;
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
      <HStack gap={10} style={{ backgroundColor: colors.surfaceAlt, borderRadius: radius.md, padding: 12 }}>
        <Icon name={chosen.icon} size={20} color={colors.accent} />
        <View style={{ flex: 1 }}>
          <Body style={{ fontWeight: '700' }}>{chosen.title}</Body>
          {showPrices ? <Muted>{chosen.price}</Muted> : null}
        </View>
        <Button small variant="ghost" title="Change" onPress={() => setUse(null)} />
      </HStack>
      <SectionTitle title="Company" />
      <Field label="Company name" value={f.companyName} onChangeText={set('companyName')} placeholder="Reed Transport LLC" />
      <Field label="MC number" value={f.mcNumber} onChangeText={set('mcNumber')} placeholder="MC 1048837" />
      <SectionTitle title="Your office login" />
      <Field label="Your name" value={f.name} onChangeText={set('name')} />
      <Field label="Email" value={f.email} onChangeText={set('email')} autoCapitalize="none" keyboardType="email-address" />
      <Field label="Password" value={f.password} onChangeText={set('password')} secureTextEntry hint="At least 8 characters" />
      {use === 'full' ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
          <Body>Add sample loads and drivers</Body>
          <Toggle value={sample} onChange={setSample} />
        </View>
      ) : null}
      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
    </Screen>
  );
}
