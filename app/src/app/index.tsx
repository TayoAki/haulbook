import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { auth, type AuthResult } from '../api/http';
import { Body, Button, Field, H1, Icon, Label, Muted, Segmented, type IconName } from '../components/ui';
import { ApiError } from '../api/http';
import { getLang, setLang, t, useLang } from '../lib/i18n';
const setLangToggle = () => setLang(getLang() === 'es' ? 'en' : 'es');
import { useStore } from '../store/AppStore';
import { FeedbackButton, useFeedbackTab } from '../components/Feedback';
import { ft } from '../lib/feedbackCore';
import { roleForPath, safeNext } from '../lib/nextPath';
import { colors, radius } from '../theme';

type Tab = 'office' | 'driver';
type DemoAs = 'office' | 'd1' | 'd2' | 'd3';

const DEMOS: { as: DemoAs; icon: IconName; title: string; sub: string }[] = [
  { as: 'office', icon: 'desktop-outline', title: 'Office / admin', sub: 'Dispatch, document inbox, billing' },
  { as: 'd1', icon: 'person-circle-outline', title: 'Driver · Marcus Reed', sub: 'On a load to Nashville, extras to report' },
  { as: 'd2', icon: 'person-circle-outline', title: 'Driver · Luis Ortega', sub: 'POD needs a rescan, pickup tomorrow' },
  { as: 'd3', icon: 'person-circle-outline', title: 'Driver · Dana Whitfield', sub: 'Missing a POD, pickup this afternoon' },
];

// Offline demo users map to the sample data in src/data/mock.ts.
const OFFLINE_DRIVER: Record<DemoAs, string | undefined> = { office: undefined, d1: 'd1', d2: 'd2', d3: 'd3' };

export default function SignIn() {
  const { ready, session, signInLive, signInOffline } = useStore();
  // Opened a page link while signed out: sign in, then open that page (lib/nextPath).
  const { next: nextParam } = useLocalSearchParams<{ next?: string }>();
  const next = typeof nextParam === 'string' && nextParam ? nextParam : null;
  const homeFor = (role: Tab) => safeNext(next, role) ?? (role === 'office' ? '/home' : '/trips');
  const { width } = useWindowDimensions();
  const wide = width >= 900;
  const [tab, setTab] = useState<Tab>(() => (next ? roleForPath(next) : 'office'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [phone, setPhone] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [demoOn, setDemoOn] = useState<boolean | null>(null);
  const [choices, setChoices] = useState<{ companyId: string; companyName: string }[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // A driver whose PIN is shorter than 6 digits chooses a new one before going on.
  const [shortPin, setShortPin] = useState<AuthResult | null>(null);
  const [newPin, setNewPin] = useState('');
  const [newPin2, setNewPin2] = useState('');
  const { lang } = useLang();
  useFeedbackTab(tab === 'driver' ? 'Driver' : 'Office');

  useEffect(() => {
    auth.health().then((h) => setDemoOn(!!h.demo)).catch(() => setDemoOn(false));
  }, []);

  if (!ready) {
    return (
      <View style={[st.wrap, { alignItems: 'center', justifyContent: 'center' }]}>
        <ActivityIndicator color={colors.accent} />
      </View>
    );
  }
  if (session) return <Redirect href={homeFor(session.role)} />;

  async function go(key: string, fn: () => Promise<AuthResult>, demo = false) {
    setBusy(key);
    setErr(null);
    try {
      const r = await fn();
      if (r.pinTooShort) {
        setShortPin(r);
        return;
      }
      await signInLive(r, { demo });
      // The sample company has none of your pages: the demo always starts at home.
      router.replace(demo ? (r.user.role === 'office' ? '/home' : '/trips') : homeFor(r.user.role));
    } catch (e) {
      // Lease driver at two carriers: pick which one.
      if (e instanceof ApiError && e.status === 409 && Array.isArray(e.data?.choices)) {
        setChoices(e.data.choices);
        return;
      }
      setErr(e instanceof Error ? e.message : 'Sign-in failed');
    } finally {
      setBusy(null);
    }
  }

  async function saveNewPin() {
    if (!shortPin) return;
    setBusy('pin');
    setErr(null);
    try {
      const { token } = await auth.changePin(shortPin.token, pin, newPin);
      await signInLive({ ...shortPin, token, pinTooShort: undefined });
      router.replace(homeFor('driver'));
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('Could not save the PIN'));
    } finally {
      setBusy(null);
    }
  }

  const pinForm = (
    <View style={{ gap: 12 }}>
      <Body style={{ fontWeight: '700' }}>{t('Choose a new PIN')}</Body>
      <Muted>{t('PINs are now 6 to 8 digits. Choose a new one to keep going. You will use it from now on.')}</Muted>
      <Field label={t('New PIN (6–8 digits)')} value={newPin} onChangeText={(v) => setNewPin(v.replace(/\D/g, ''))} keyboardType="number-pad" secureTextEntry maxLength={8} />
      <Field label={t('New PIN again')} value={newPin2} onChangeText={(v) => setNewPin2(v.replace(/\D/g, ''))} keyboardType="number-pad" secureTextEntry maxLength={8} onSubmitEditing={() => { if (newPin.length >= 6 && newPin === newPin2) saveNewPin(); }} />
      {newPin2.length >= newPin.length && newPin2 !== newPin ? <Text style={st.err}>{t('The two PINs are not the same.')}</Text> : null}
      <Button title={t('Save PIN and continue')} loading={busy === 'pin'} disabled={newPin.length < 6 || newPin !== newPin2 || newPin === pin} onPress={saveNewPin} />
      {err ? <Text style={st.err}>{err}</Text> : null}
      <Pressable accessibilityRole="button" hitSlop={6} onPress={() => { setShortPin(null); setNewPin(''); setNewPin2(''); setErr(null); }}><Muted style={{ textAlign: 'center' }}>{t('Back to sign in')}</Muted></Pressable>
    </View>
  );

  const form = shortPin ? pinForm : (
    <View style={{ gap: 12 }}>
      {next ? <Muted style={{ textAlign: 'center' }}>{tab === 'driver' ? t('Sign in to open that page.') : 'Sign in to open that page.'}</Muted> : null}
      <Segmented<Tab> value={tab} onChange={(t) => { setTab(t); setErr(null); }} options={[{ value: 'office', label: 'Office' }, { value: 'driver', label: 'Driver' }]} />
      {tab === 'office' ? (
        <>
          <Field label="Email" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" textContentType="username" />
          <Field label="Password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password" textContentType="password" onSubmitEditing={() => go('office', () => auth.office(email, password))} />
          <Button title="Sign in" loading={busy === 'office'} disabled={!email || !password} onPress={() => go('office', () => auth.office(email, password))} />
          <Pressable accessibilityRole="button"
            hitSlop={6}
            onPress={async () => {
              setErr(null);
              if (!email.includes('@')) return setErr('Type your email above first.');
              try {
                await auth.forgotPassword(email);
                setNote(`If ${email} has an account, a reset link is on its way.`);
              } catch (e) {
                setErr(e instanceof Error ? e.message : 'Could not send the reset email');
              }
            }}
          >
            <Muted style={{ textAlign: 'center' }}>Forgot password?</Muted>
          </Pressable>
          {note ? <Muted style={{ textAlign: 'center', color: colors.green }}>{note}</Muted> : null}
        </>
      ) : (
        <>
          <Field label={t('Phone number')} value={phone} onChangeText={(v) => { setPhone(v); setChoices(null); }} keyboardType="phone-pad" placeholder="(214) 555-0142" autoComplete="tel" />
          <Field label="PIN" value={pin} onChangeText={(v) => { setPin(v); setChoices(null); }} keyboardType="number-pad" secureTextEntry maxLength={8} hint={t('Your office gives you a 6–8 digit PIN')} onSubmitEditing={() => go('driver', () => auth.driver(phone, pin))} />
          {choices ? (
            <View style={{ gap: 8 }}>
              <Body style={{ fontWeight: '700' }}>{t('You drive for more than one carrier. Pick one.')}</Body>
              {choices.map((c) => (
                <Button key={c.companyId} title={c.companyName} variant="secondary" loading={busy === c.companyId} onPress={() => go(c.companyId, () => auth.driver(phone, pin, c.companyId))} />
              ))}
            </View>
          ) : (
            <Button title={t('Sign in')} loading={busy === 'driver'} disabled={!phone || pin.length < 4} onPress={() => go('driver', () => auth.driver(phone, pin))} />
          )}
          <Pressable accessibilityRole="button" onPress={() => setLangToggle()} hitSlop={6}><Muted style={{ textAlign: 'center' }}>English · Español</Muted></Pressable>
        </>
      )}
      {err ? <Text style={st.err}>{err}</Text> : null}
      <Pressable accessibilityRole="button" onPress={() => router.push('/setup')} hitSlop={6}>
        <Muted style={{ textAlign: 'center', marginTop: 4 }}>New carrier? <Text style={{ color: colors.accentInk, fontWeight: '700' }}>Set up your company</Text></Muted>
      </Pressable>
      {/* No account needed: email required, rate-limited on the server. */}
      <FeedbackButton variant="link" publicForm label={ft("Can't sign in? Tell us", tab === 'driver' ? lang : 'en')} />
    </View>
  );

  const demo = (
    <View style={{ gap: 8 }}>
      <Label>Try the demo</Label>
      <Muted>{demoOn === false ? 'Sample company. Pick who to be. No password needed.' : 'Sample company on the live server. Pick who to be. No password needed.'}</Muted>
      {demoOn === false ? (
        <>
          <Muted style={{ color: colors.amber }}>Can't reach the live server from here, so the demo runs offline: same screens, sample data kept in this browser tab.</Muted>
          {DEMOS.map((d) => (
            <Pressable accessibilityRole="button" key={d.as} onPress={() => signInOffline(d.as === 'office' ? 'office' : 'driver', OFFLINE_DRIVER[d.as]).then(() => router.replace(d.as === 'office' ? '/home' : '/trips'))} style={({ pressed }) => [st.choice, pressed && { opacity: 0.8 }]}>
              <Icon name={d.icon} size={24} color={d.as === 'office' ? colors.accent : colors.ink} />
              <View style={{ flex: 1 }}>
                <Text style={st.choiceTitle}>{d.title}</Text>
                <Muted>{d.sub}</Muted>
              </View>
              <Icon name="arrow-forward" size={18} color={colors.ink3} />
            </Pressable>
          ))}
        </>
      ) : (
        DEMOS.map((d) => (
          <Pressable key={d.as} accessibilityRole="button" accessibilityLabel={`${d.title}. ${d.sub}`} disabled={!!busy} onPress={() => go(d.as, () => auth.demo(d.as), true)} style={({ pressed }) => [st.choice, pressed && { opacity: 0.8 }]}>
            <Icon name={d.icon} size={24} color={d.as === 'office' ? colors.accent : colors.ink} />
            <View style={{ flex: 1 }}>
              <Text style={st.choiceTitle}>{d.title}</Text>
              <Muted>{d.sub}</Muted>
            </View>
            {busy === d.as ? <ActivityIndicator color={colors.accent} /> : <Icon name="arrow-forward" size={18} color={colors.ink3} />}
          </Pressable>
        ))
      )}
      {demoOn ? (
        <Pressable accessibilityRole="button" onPress={() => setDemoOn(false)} hitSlop={6} style={{ marginTop: 4 }}>
          <Muted style={{ textAlign: 'center', textDecorationLine: 'underline' }}>Use the offline demo instead (no server, data resets)</Muted>
        </Pressable>
      ) : null}
    </View>
  );

  return (
    <SafeAreaView style={st.wrap}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={[st.scroll, wide && { maxWidth: 980, alignSelf: 'center', width: '100%' }]} keyboardShouldPersistTaps="handled">
          <View style={st.brand}>
            <View style={st.logo}>
              <Icon name="bus" size={26} color="#fff" />
            </View>
            <H1>HaulBook</H1>
            <Body style={{ color: colors.ink2, marginTop: 6 }}>Booking to billing for small fleets.</Body>
          </View>
          {wide ? (
            <View style={{ flexDirection: 'row', gap: 32, alignItems: 'flex-start' }}>
              <View style={[st.panel, { flex: 1 }]}>{form}</View>
              <View style={[st.panel, { flex: 1 }]}>{demo}</View>
            </View>
          ) : (
            <View style={{ gap: 28 }}>
              {form}
              {demo}
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const st = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: colors.bg },
  scroll: { padding: 20, paddingBottom: 40 },
  brand: { marginTop: 24, marginBottom: 28 },
  logo: { width: 52, height: 52, borderRadius: 14, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center', marginBottom: 16 },
  panel: { backgroundColor: colors.surface, borderRadius: radius.xl, padding: 20, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  choice: { flexDirection: 'row', alignItems: 'center', gap: 14, backgroundColor: colors.surface, borderRadius: radius.lg, padding: 14, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  choiceTitle: { fontSize: 16, fontWeight: '700', color: colors.ink },
  err: { color: colors.red, fontWeight: '600', textAlign: 'center' },
});
