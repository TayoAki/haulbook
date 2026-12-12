import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { isTrackOffice } from '../api/track';
import { getPref, setPref } from '../lib/prefs';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';
import { Button, HStack, Icon } from './ui';
import { OFFICE_TOUR, TRACK_TOUR } from '../lib/tourSteps';

const tourKey = (userId?: string | null) => `tour.v1.${userId ?? 'anon'}`;

/** Shows itself once per person on this device. `force` reopens it (Settings › Show the tour again). */
export function Tour({ force, onDone }: { force?: boolean; onDone?: () => void }) {
  const { data, session } = useStore();
  // Reopened from Settings with a new key each time, so `force` only needs to set the first state.
  const [open, setOpen] = useState(!!force);
  const [i, setI] = useState(0);
  const steps = isTrackOffice(data.plan) ? TRACK_TOUR : OFFICE_TOUR;
  useEffect(() => {
    if (session?.role !== 'office' || force) return;
    let gone = false;
    getPref(tourKey(session.userId)).then((v) => { if (!gone && !v) setOpen(true); });
    return () => { gone = true; };
  }, [force, session?.role, session?.userId]);
  if (!open) return null;
  const s = steps[i], last = i === steps.length - 1;
  const close = () => { setOpen(false); setPref(tourKey(session?.userId), new Date().toISOString()); onDone?.(); };
  return (
    <Modal visible transparent animationType="fade" onRequestClose={close}>
      <View style={st.back}>
        <View style={st.card} accessibilityViewIsModal>
          <HStack style={{ justifyContent: 'space-between' }}>
            <Text style={st.count}>{`${i + 1} of ${steps.length}`}</Text>
            <Pressable accessibilityRole="button" onPress={close} hitSlop={10}><Text style={st.skip}>Skip tour</Text></Pressable>
          </HStack>
          <View style={st.icon}><Icon name={s.icon} size={28} color={colors.accent} /></View>
          <Text style={st.title} accessibilityRole="header">{s.title}</Text>
          <Text style={st.body}>{s.body}</Text>
          <View style={st.dots}>{steps.map((_, k) => <View key={k} style={[st.dot, k === i && st.dotOn]} />)}</View>
          <HStack gap={8}>
            {i > 0 ? <Button variant="secondary" title="Back" onPress={() => setI(i - 1)} style={{ flex: 1 }} /> : null}
            {s.href ? <Button variant="secondary" title={s.go ?? 'Open'} onPress={() => { close(); router.push(s.href as never); }} style={{ flex: 1 }} /> : null}
            <Button title={last ? 'Done' : 'Next'} onPress={() => (last ? close() : setI(i + 1))} style={{ flex: 1 }} />
          </HStack>
        </View>
      </View>
    </Modal>
  );
}

const st = StyleSheet.create({
  back: { flex: 1, backgroundColor: 'rgba(22,24,29,0.45)', alignItems: 'center', justifyContent: 'center', padding: 20 },
  card: { width: '100%', maxWidth: 440, backgroundColor: colors.surface, borderRadius: radius.xl, padding: 22, gap: 12 },
  count: { fontSize: 12, fontWeight: '700', color: colors.ink3 },
  skip: { fontSize: 13, fontWeight: '700', color: colors.ink2 },
  icon: { width: 52, height: 52, borderRadius: 26, backgroundColor: colors.accentSoft, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 21, fontWeight: '800', color: colors.ink },
  body: { fontSize: 15, lineHeight: 22, color: colors.ink2 },
  dots: { flexDirection: 'row', gap: 6, justifyContent: 'center', paddingVertical: 4 },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: colors.line },
  dotOn: { backgroundColor: colors.accent, width: 18 },
});
