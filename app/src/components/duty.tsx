// Track plan, driver app: the on-duty switch and the notice shown while location is shared.
// Shown only when the company shares location while on duty. Off duty, nothing is recorded or sent.
import { useEffect, useSyncExternalStore } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { trackApi, type DutyState } from '../api/track';
import { useLang } from '../lib/i18n';
import { TripLocation } from '../lib/tripLocation';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import { Body, Button, Card, HStack, Icon, Muted } from './ui';

// One copy of the state for the card and the notice bar.
let state: { duty: DutyState | null; busy: boolean; err: string | null; level: string | null } = { duty: null, busy: false, err: null, level: null };
const subs = new Set<() => void>();
const set = (p: Partial<typeof state>) => { state = { ...state, ...p }; subs.forEach((f) => f()); };
const useDutyState = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => state);

function useDuty() {
  const { session } = useStore();
  const token = session?.mode === 'live' && session.role === 'driver' ? session.token ?? null : null;
  const st = useDutyState();
  useEffect(() => {
    if (!token) return;
    let alive = true;
    const load = () => trackApi.duty(token).then((d) => alive && set({ duty: d })).catch(() => undefined);
    load();
    TripLocation.status().then((s) => alive && set({ level: s.level })).catch(() => undefined);
    const id = setInterval(load, 5 * 60e3);
    return () => { alive = false; clearInterval(id); };
  }, [token]);
  async function toggle(on: boolean) {
    if (!token) return;
    set({ busy: true, err: null });
    try {
      set({ duty: await trackApi.setDuty(token, on) });
      // Start or stop the phone's updates now (the server's answer is the truth).
      await TripLocation.watchStops(true).catch(() => undefined);
    } catch (e) {
      set({ err: e instanceof Error ? e.message : 'x' });
    } finally {
      set({ busy: false });
    }
  }
  return { ...st, toggle };
}

/** Big, plain switch at the top of "My loads". */
export function DutyCard() {
  const { t } = useLang();
  const { duty, busy, err, level, toggle } = useDuty();
  if (!duty?.available) return null;
  const on = duty.onDuty;
  // A browser can't send location in the background: say so before the driver goes on duty, not after.
  if (Platform.OS === 'web' && !on) {
    return (
      <Card style={{ gap: 6 }}>
        <Body style={{ fontWeight: '800' }}>{t('Location sharing')}</Body>
        <Muted>{t('Your company shares truck location while drivers are on duty. Install the HaulBook phone app to go on duty; a browser can\'t send your location.')}</Muted>
      </Card>
    );
  }
  const since = duty.since ? new Date(duty.since).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  return (
    <Card style={[{ gap: 10 }, on && { borderColor: colors.green, borderWidth: 2 }]}>
      <HStack gap={10}>
        <View style={[st.dot, { backgroundColor: on ? colors.green : colors.ink3 }]} />
        <View style={{ flex: 1 }}>
          <Body style={{ fontWeight: '800', fontSize: 18 }}>{on ? t('On duty') : t('Off duty')}</Body>
          <Muted>{on ? `${t('Sharing location with')} ${duty.company}${since ? ` · ${t('Since')} ${since}` : ''}` : t('Location is not shared while you are off duty.')}</Muted>
        </View>
      </HStack>
      <Button title={on ? t('Go off duty') : t('Go on duty')} variant={on ? 'secondary' : 'primary'} icon={on ? 'pause-circle-outline' : 'play-circle-outline'} loading={busy} onPress={() => toggle(!on)} />
      <Muted style={{ fontSize: 13 }}>{t('Your location is shared with your company only while you are on duty. Go off duty when you stop working.')} {t('On duty ends by itself after')} {duty.maxHours} {t('hours')}.</Muted>
      {on && Platform.OS === 'web' ? <Muted style={{ color: colors.amber }}>{t('Location sharing needs the HaulBook phone app.')}</Muted> : null}
      {on && Platform.OS !== 'web' && level && level !== 'always' ? <Muted style={{ color: colors.amber }}>{t('Allow location "Always" so your truck shows on the map when the app is closed.')}</Muted> : null}
      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{t('Could not change. Try again.')} {err}</Text> : null}
    </Card>
  );
}

/** The notice on every driver screen while on duty: "Sharing location with <company>". */
export function DutyNotice() {
  const { t } = useLang();
  const { duty } = useDuty();
  const insets = useSafeAreaInsets();
  if (!duty?.available || !duty.onDuty) return null;
  return (
    <View style={[st.bar, { paddingTop: insets.top + 6 }]} accessibilityRole="summary">
      <Icon name="navigate" size={14} color="#fff" />
      <Text style={st.barText} numberOfLines={1}>{t('Sharing location with')} {duty.company}</Text>
    </View>
  );
}

const st = StyleSheet.create({
  dot: { width: 14, height: 14, borderRadius: 7 },
  bar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: colors.green, paddingBottom: 6, paddingHorizontal: 12 },
  barText: { color: '#fff', fontWeight: '700', fontSize: 13 },
});
