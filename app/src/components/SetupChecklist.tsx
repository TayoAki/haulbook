import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { getPref, setPref } from '../lib/prefs';
import { Pressable, View } from 'react-native';
import { setupChecklist } from '../lib/summaries';
import { isTrackOffice } from '../api/track';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import { Body, Card, HStack, Icon, Muted, useWide } from './ui';

/**
 * Mobbin MD §7 (Revolut "Activate your account", HubSpot "Tailor your experience — about 3 minutes"):
 * a setup checklist with progress that stays on the first screen until every step is done.
 */
export function SetupChecklist() {
  const { data, session } = useStore();
  const [hidden, setHidden] = useState(false);
  const wide = useWide();
  // Phones list only what's left, so the day's work stays above the fold; finished steps are one tap away.
  const [showDone, setShowDone] = useState(false);
  // "Hide for now" lasts a week on this device, then the list comes back until setup is done.
  const key = `setup.hidden.${session?.userId ?? 'anon'}`;
  useEffect(() => {
    getPref(key).then((v) => { if (v && Date.now() - Date.parse(v) < 7 * 864e5) setHidden(true); });
  }, [key]);
  if (session?.role !== 'office' || hidden) return null;
  const track = isTrackOffice(data.plan);
  const st = setupChecklist({
    trucks: (data.trucks ?? []).length,
    drivers: data.drivers.length,
    locationSource: !!data.settings?.integrations.eld?.connected.length || !!data.settings?.shareOnDuty,
    brokers: data.brokers.length,
    factor: data.settings?.billingMode === 'direct' ? null : !!data.settings?.factorName?.trim(),
    loads: data.loads.length,
  }, track ? 'tracking' : 'full');
  if (st.done === st.total) return null;
  const pct = Math.round((st.done / st.total) * 100);
  return (
    <Card style={{ gap: 10 }}>
      <HStack style={{ justifyContent: 'space-between' }}>
        <View style={{ flex: 1 }}>
          <Body style={{ fontWeight: '800', fontSize: 17 }}>Finish setting up HaulBook</Body>
          <Muted>{wide ? `${st.done} of ${st.total} done · about ${Math.max(2, (st.total - st.done) * 2)} minutes left` : `${st.total - st.done} left · about ${Math.max(2, (st.total - st.done) * 2)} min`}</Muted>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Hide setup for a week" hitSlop={8} onPress={() => { setHidden(true); setPref(key, new Date().toISOString()); }}>
          <Muted>Hide for a week</Muted>
        </Pressable>
      </HStack>
      <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.surfaceAlt, overflow: 'hidden' }}>
        <View style={{ width: `${pct}%`, height: 6, backgroundColor: colors.green }} />
      </View>
      {st.items.filter((it) => wide || showDone || !it.done).map((it) => (
        <Pressable key={it.key} accessibilityRole="button" onPress={() => !it.done && router.push(it.href as never)} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 4 }}>
          <Icon name={it.done ? 'checkmark-circle' : 'ellipse-outline'} size={20} color={it.done ? colors.green : colors.ink3} />
          <Body style={{ flex: 1, color: it.done ? colors.ink3 : colors.ink, textDecorationLine: it.done ? 'line-through' : 'none' }}>{it.label}</Body>
          {it.done ? <Muted>Done</Muted> : <Muted style={{ color: colors.amber, fontWeight: '700' }}>Needs you</Muted>}
          {!it.done ? <Icon name="chevron-forward" size={16} color={colors.ink3} /> : null}
        </Pressable>
      ))}
      {!wide && st.done ? (
        <Pressable accessibilityRole="button" onPress={() => setShowDone(!showDone)} hitSlop={6}>
          <Muted style={{ fontWeight: '700' }}>{showDone ? 'Hide finished steps' : `Show ${st.done} finished ${st.done === 1 ? 'step' : 'steps'}`}</Muted>
        </Pressable>
      ) : null}
    </Card>
  );
}
