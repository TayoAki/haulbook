// In-app feedback: the provider (knows the current screen and the last 5), the Feedback button in its places,
// and the form sheet. Office, drivers (Spanish too), every plan, the offline demo and the sign-in screen.
import Constants from 'expo-constants';
import { getLocales } from 'expo-localization';
import { usePathname } from 'expo-router';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Image, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { feedbackApi } from '../api/feedback';
import { ApiError } from '../api/http';
import { capturePage } from '../lib/capture';
import {
  FEEDBACK_TYPES, IMPACTS, buildContext, createBreadcrumb, describeIncluded, ft, payloadOf, screenFor,
  type FeedbackDraft, type FeedbackImpact, type FeedbackType, type Lang,
} from '../lib/feedbackCore';
import { useLang } from '../lib/i18n';
import { enqueue, newKey } from '../lib/outbox';
import { canCaptureScreen, captureScreen } from '../lib/screenshot';
import { useStore } from '../store/AppStore';
import { WIDE, colors, radius } from '../theme';
import { Button, Icon, type IconName } from './ui';

interface Ctx {
  /** Open the form. public: from the sign-in screen (no account; email required). */
  open(opts?: { public?: boolean; tab?: string }): void;
  /** A screen tells which of its own tabs is showing ("Needs work"), so the report says "Billing › Needs work". */
  setTab(route: string, tab: string | null): void;
}
const FeedbackCtx = createContext<Ctx | null>(null);
export const useFeedback = () => useContext(FeedbackCtx);

/** Call from a screen with tabs of its own: useFeedbackTab(tab === 'missing' ? 'Needs work' : …). */
export function useFeedbackTab(label: string | null) {
  const fb = useFeedback();
  const path = usePathname();
  useEffect(() => {
    fb?.setTab(path, label);
    return () => fb?.setTab(path, null);
  }, [fb, path, label]);
}

const appVersion = Constants.expoConfig?.version ?? '0.0.0';
const build = (Platform.OS === 'ios' ? Constants.expoConfig?.ios?.buildNumber : Platform.OS === 'android' ? String(Constants.expoConfig?.android?.versionCode ?? '') : null) || null;

function device(width: number, height: number, scale: number) {
  let timeZone = 'UTC';
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { /* old engines */ }
  let language = 'en';
  try { language = getLocales()[0]?.languageTag ?? 'en'; } catch { /* no locale */ }
  const nav = Platform.OS === 'web' && typeof navigator !== 'undefined' ? navigator : null;
  return {
    appVersion, build, platform: Platform.OS === 'ios' || Platform.OS === 'android' ? Platform.OS : 'web' as const,
    userAgent: nav?.userAgent ?? `HaulBook/${appVersion} (${Platform.OS} ${String(Platform.Version ?? '')})`,
    width, height, scale, language, timeZone, online: nav ? nav.onLine : null,
  } as const;
}

/** Web: a picked image may be a blob: URL. The server takes data URLs from the web. */
async function toDataUrl(uri: string): Promise<string> {
  if (uri.startsWith('data:') || Platform.OS !== 'web') return uri;
  const blob = await (await fetch(uri)).blob();
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(blob); });
}

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const { session, data } = useStore();
  const path = usePathname();
  const { width, height, scale } = useWindowDimensions();
  const [crumbs] = useState(() => createBreadcrumb());
  const [tabs] = useState(() => new Map<string, string>());
  const [tabTick, setTabTick] = useState(0);
  const [form, setForm] = useState<{ public: boolean } | null>(null);
  const loadNumber = useCallback((id: string) => data.loads.find((l) => l.id === id)?.loadNumber, [data.loads]);
  const role = session?.role ?? null;

  const current = useCallback(() => screenFor(path, { role, tab: tabs.get(path) ?? null, loadNumber }), [path, role, loadNumber]);
  // Every screen (and tab) visited goes on the breadcrumb, in memory only.
  useEffect(() => { crumbs.visit(current()); }, [current, tabTick, crumbs]);
  // A new person on this device starts a fresh breadcrumb.
  useEffect(() => { crumbs.clear(); }, [session?.userId, session?.mode, crumbs]);

  const value = useMemo<Ctx>(() => ({
    open: (o) => setForm({ public: !!o?.public }),
    setTab: (route, tab) => {
      if ((tabs.get(route) ?? null) === tab) return;
      if (tab) tabs.set(route, tab); else tabs.delete(route);
      setTabTick((n) => n + 1);
    },
  }), [tabs]);

  const context = () => buildContext(current(), crumbs.previous(), device(width, height, scale), !!session?.demo || session?.mode === 'offline');

  return (
    <FeedbackCtx.Provider value={value}>
      {children}
      {form ? <FeedbackSheet publicForm={form.public} context={context} onClose={() => setForm(null)} /> : null}
    </FeedbackCtx.Provider>
  );
}

// ---------------------------------------------------------------- the button

/**
 * sidebar: the office sidebar footer (wide screens). icon: a small header button (phones, driver app).
 * link: text link (sign-in screen, "Can't sign in? Tell us").
 */
export function FeedbackButton({ variant = 'icon', publicForm, label }: { variant?: 'sidebar' | 'icon' | 'link'; publicForm?: boolean; label?: string }) {
  const fb = useFeedback();
  const { lang } = useLang();
  const { session } = useStore();
  const L: Lang = session?.role === 'office' ? 'en' : lang;
  const text = label ?? ft('Feedback', L);
  if (!fb) return null;
  const open = () => fb.open({ public: publicForm });
  if (variant === 'link') {
    return (
      <Pressable accessibilityRole="button" accessibilityLabel={text} onPress={open} hitSlop={6} style={({ pressed }) => [st.link, pressed && { opacity: 0.7 }]}>
        <Icon name="chatbubble-ellipses-outline" size={15} color={colors.ink2} />
        <Text style={st.linkText}>{text}</Text>
      </Pressable>
    );
  }
  if (variant === 'sidebar') {
    return (
      <Pressable accessibilityRole="button" accessibilityLabel={ft('Send feedback', L)} onPress={open}
        style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [st.side, (hovered || pressed) && { backgroundColor: 'rgba(255,255,255,0.1)' }]}>
        <Icon name="chatbubble-ellipses-outline" size={18} color="rgba(255,255,255,0.75)" />
        <Text style={st.sideText}>{text}</Text>
      </Pressable>
    );
  }
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={ft('Send feedback', L)} onPress={open} hitSlop={8} style={({ pressed }) => [st.icon, pressed && { opacity: 0.7 }]}>
      <Icon name="chatbubble-ellipses-outline" size={16} color={colors.ink2} />
      <Text style={st.iconText}>{text}</Text>
    </Pressable>
  );
}

// ---------------------------------------------------------------- the form

function Choice<T extends string>({ options, value, onChange, label, L }: { options: { value: T; label: string }[]; value: T | null; onChange: (v: T | null) => void; label: string; L: Lang }) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable key={o.value} accessibilityRole="radio" accessibilityState={{ checked: on }} onPress={() => onChange(on ? null : o.value)} style={[st.chip, on && st.chipOn]}>
            <Text style={[st.chipText, on && { color: '#fff' }]}>{ft(o.label, L)}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

type Done = { text: string; tone: 'green' | 'amber' };

function FeedbackSheet({ publicForm, context, onClose }: { publicForm: boolean; context: () => ReturnType<typeof buildContext>; onClose: () => void }) {
  const { session } = useStore();
  const { lang } = useLang();
  const { width } = useWindowDimensions();
  const wide = width >= WIDE;
  const L: Lang = session?.role === 'office' ? 'en' : lang;
  const [cx, setCx] = useState(context);
  const [type, setType] = useState<FeedbackType | null>(publicForm ? 'bug' : null);
  const [message, setMessage] = useState('');
  const [trying, setTrying] = useState('');
  const [impact, setImpact] = useState<FeedbackImpact | null>(null);
  const [contactOk, setContactOk] = useState(true);
  const [email, setEmail] = useState('');
  const [shot, setShot] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);

  async function capture() {
    // Hide the sheet, let the page paint, take the picture, bring the sheet back.
    setHidden(true);
    await new Promise((r) => setTimeout(r, 250));
    const url = await captureScreen();
    setHidden(false);
    if (url) setShot(url); else setErr('Could not capture this screen. Attach a picture instead.');
  }
  async function attach(source: 'library' | 'camera') {
    const p = await capturePage(source);
    if (p && !p.uri.startsWith('sample:')) setShot(await toDataUrl(p.uri));
  }

  async function submit() {
    setErr(null);
    if (!message.trim()) return setErr(ft('Tell us what you would like to see or change.', L));
    if (publicForm && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setErr(ft('Add your email so we can get back to you.', L));
    const fresh = context();
    setCx(fresh);
    const draft: FeedbackDraft = { type: type ?? 'idea', message, trying, impact, contactOk, ...(publicForm ? { email } : {}) };
    const key = newKey();
    const payload = payloadOf(draft, fresh, publicForm ? undefined : key);
    setBusy(true);
    try {
      if (publicForm) await feedbackApi.sendPublic(payload, shot);
      else if (session) {
        const r = await feedbackApi.send(session, payload, shot);
        if (r.demo) return setDone({ text: ft('Sent (demo)', L), tone: 'green' });
      }
      // Mobbin MD §11 (Klaviyo, Dropbox Dash): say what happens next.
      setDone({ text: session?.role === 'office' && !publicForm ? ft("Thanks! We got it. We read every one, and replies show in Settings › Feedback you've sent.", L) : ft('Thanks! We got it. We read every one.', L), tone: 'green' });
    } catch (e) {
      // No signal: the phone keeps it in the outbox and sends it later (same key, so no duplicates).
      if (e instanceof ApiError && e.status === 0 && session?.mode === 'live' && !publicForm) {
        await enqueue({ id: key, kind: 'feedback', payload, pages: shot ? [{ uri: shot }] : [] } as Parameters<typeof enqueue>[0]);
        setDone({ text: ft('Saved on this phone. It sends by itself when you have signal.', L), tone: 'amber' });
      } else setErr(e instanceof Error ? e.message : ft('Could not send. Try again.', L));
    } finally {
      setBusy(false);
    }
  }

  const included = describeIncluded(cx, { lang: L, screenshot: !!shot, signedIn: !!session && !publicForm });

  return (
    <Modal visible={!hidden} transparent animationType={wide ? 'fade' : 'slide'} onRequestClose={onClose}>
      <View style={[st.backdrop, wide ? { justifyContent: 'center', alignItems: 'center' } : { justifyContent: 'flex-end' }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel={ft('Close', L)} accessibilityRole="button" />
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={[st.sheet, wide ? st.sheetWide : st.sheetPhone]}>
          <SafeAreaView edges={wide ? [] : ['bottom']} style={{ flexShrink: 1 }}>
            <View style={st.head}>
              <Text style={st.title} accessibilityRole="header">{publicForm ? ft("Can't sign in? Tell us", L) : ft('Send feedback', L)}</Text>
              <Pressable onPress={onClose} hitSlop={10} accessibilityRole="button" accessibilityLabel={ft('Close', L)}><Icon name="close" size={22} color={colors.ink2} /></Pressable>
            </View>
            {done ? (
              <View style={{ padding: 20, gap: 14, alignItems: 'center' }}>
                <Icon name={done.tone === 'green' ? 'checkmark-circle' : 'cloud-upload-outline'} size={40} color={done.tone === 'green' ? colors.green : colors.amber} />
                <Text style={[st.body, { textAlign: 'center', fontWeight: '700' }]} accessibilityLiveRegion="polite">{done.text}</Text>
                <Button title={ft('Close', L)} variant="secondary" onPress={onClose} style={{ alignSelf: 'stretch' }} />
              </View>
            ) : (
              <ScrollView contentContainerStyle={{ padding: 18, paddingTop: 4, gap: 14 }} keyboardShouldPersistTaps="handled">
                <View style={{ gap: 6 }}>
                  <Text style={st.label}>{ft('Type', L)}</Text>
                  <Choice options={FEEDBACK_TYPES} value={type} onChange={setType} label={ft('Type', L)} L={L} />
                </View>
                <View style={{ gap: 6 }}>
                  <Text style={st.label} nativeID="fb-msg">{ft('What would you like to see or change?', L)}</Text>
                  <TextInput accessibilityLabel={ft('What would you like to see or change?', L)} value={message} onChangeText={setMessage} multiline maxLength={4000} style={[st.input, { minHeight: 96 }]} textAlignVertical="top" autoFocus={wide} />
                </View>
                <View style={{ gap: 6 }}>
                  <Text style={st.label}>{ft('What were you trying to do? (optional)', L)}</Text>
                  <TextInput accessibilityLabel={ft('What were you trying to do? (optional)', L)} value={trying} onChangeText={setTrying} multiline maxLength={2000} style={[st.input, { minHeight: 56 }]} textAlignVertical="top" />
                </View>
                <View style={{ gap: 6 }}>
                  <Text style={st.label}>{ft('How much does it matter?', L)}</Text>
                  <Choice options={IMPACTS} value={impact} onChange={setImpact} label={ft('How much does it matter?', L)} L={L} />
                </View>
                {publicForm ? (
                  <View style={{ gap: 6 }}>
                    <Text style={st.label}>{ft('Your email', L)}</Text>
                    <TextInput accessibilityLabel={ft('Your email', L)} value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" style={st.input} />
                  </View>
                ) : null}
                <View style={{ gap: 8 }}>
                  <Text style={st.label}>{ft('Screenshot (optional)', L)}</Text>
                  {shot ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <Image source={{ uri: shot }} style={st.thumb} resizeMode="cover" accessibilityLabel={ft('your screenshot', L)} />
                      <Button small variant="ghost" title={ft('Remove', L)} icon="trash-outline" onPress={() => setShot(null)} />
                    </View>
                  ) : (
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                      {canCaptureScreen && !publicForm ? <Button small variant="secondary" icon="scan-outline" title={ft('Capture this screen', L)} onPress={capture} /> : null}
                      <Button small variant="secondary" icon="image-outline" title={ft('Attach a picture', L)} onPress={() => attach('library')} />
                      {Platform.OS !== 'web' ? <Button small variant="secondary" icon="camera-outline" title={ft('Take a photo', L)} onPress={() => attach('camera')} /> : null}
                    </View>
                  )}
                </View>
                {!publicForm ? (
                  <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: contactOk }} onPress={() => setContactOk(!contactOk)} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <View style={[st.check, contactOk && st.checkOn]}>{contactOk ? <Icon name="checkmark" size={15} color="#fff" /> : null}</View>
                    <Text style={st.body}>{ft('OK to contact me about this', L)}</Text>
                  </Pressable>
                ) : null}
                <View style={st.included}>
                  <Icon name={'information-circle-outline' as IconName} size={16} color={colors.ink3} />
                  <Text style={st.includedText}>{included}</Text>
                </View>
                {err ? <Text style={st.err} accessibilityLiveRegion="assertive">{err}</Text> : null}
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <Button title={ft('Cancel', L)} variant="secondary" onPress={onClose} style={{ flex: 1 }} />
                  <Button title={ft('Send', L)} icon="paper-plane" loading={busy} disabled={!message.trim()} onPress={submit} style={{ flex: 2 }} />
                </View>
              </ScrollView>
            )}
          </SafeAreaView>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const st = StyleSheet.create({
  side: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 10, height: 38, borderRadius: 9, marginBottom: 8 },
  sideText: { color: 'rgba(255,255,255,0.85)', fontSize: 14, fontWeight: '600' },
  icon: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, height: 32, borderRadius: 16, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  iconText: { color: colors.ink2, fontSize: 13, fontWeight: '700' },
  link: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 4 },
  linkText: { color: colors.ink2, fontSize: 14, fontWeight: '600' },
  backdrop: { flex: 1, backgroundColor: 'rgba(22,24,29,0.45)' },
  sheet: { backgroundColor: colors.bg, overflow: 'hidden' },
  sheetWide: { width: 560, maxWidth: '94%', maxHeight: '90%', borderRadius: radius.xl },
  sheetPhone: { width: '100%', maxHeight: '92%', borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, paddingTop: 16, paddingBottom: 10 },
  title: { fontSize: 20, fontWeight: '800', color: colors.ink },
  label: { fontSize: 13, fontWeight: '700', color: colors.ink2 },
  body: { fontSize: 15, color: colors.ink },
  input: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16, color: colors.ink, minHeight: 44 },
  chip: { paddingHorizontal: 12, height: 34, borderRadius: 17, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface, justifyContent: 'center' },
  chipOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 14, fontWeight: '600', color: colors.ink2 },
  thumb: { width: 120, height: 76, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surfaceAlt },
  check: { width: 22, height: 22, borderRadius: 6, borderWidth: 1.5, borderColor: colors.ink3, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface },
  checkOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  included: { flexDirection: 'row', gap: 8, backgroundColor: colors.surfaceAlt, borderRadius: radius.md, padding: 10 },
  includedText: { flex: 1, color: colors.ink2, fontSize: 13, lineHeight: 18 },
  err: { color: colors.red, fontWeight: '600' },
});
