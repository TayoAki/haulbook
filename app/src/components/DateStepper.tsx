import { Pressable, StyleSheet, Text, View } from 'react-native';
import { fmtDay, fmtTime } from '../lib/format';
import { colors, radius } from '../theme';
import { HStack, Icon, Pill } from './ui';

/** Dependency-free date + time picker: step the day and the time in 30-minute steps. */
export function DateStepper({ label, value, onChange, flagged }: { label: string; value: string; onChange: (iso: string) => void; flagged?: boolean }) {
  const bump = (ms: number) => onChange(new Date(new Date(value).getTime() + ms).toISOString());
  return (
    <View style={{ gap: 6 }}>
      <HStack gap={6}>
        <Text style={st.label}>{label}</Text>
        {flagged ? <Pill label="Check this" tone="amber" icon="sparkles" /> : null}
      </HStack>
      <View style={[st.box, flagged && { borderColor: colors.amber, backgroundColor: colors.amberSoft }]}>
        <Step onMinus={() => bump(-864e5)} onPlus={() => bump(864e5)} text={fmtDay(value)} />
        <View style={st.sep} />
        <Step onMinus={() => bump(-18e5)} onPlus={() => bump(18e5)} text={fmtTime(value)} />
      </View>
    </View>
  );
}

function Step({ text, onMinus, onPlus }: { text: string; onMinus: () => void; onPlus: () => void }) {
  return (
    <View style={st.step}>
      <Pressable accessibilityRole="button" onPress={onMinus} hitSlop={6} style={st.btn} accessibilityLabel="Earlier">
        <Icon name="remove" size={16} color={colors.ink2} />
      </Pressable>
      <Text style={st.text} numberOfLines={1}>{text}</Text>
      <Pressable accessibilityRole="button" onPress={onPlus} hitSlop={6} style={st.btn} accessibilityLabel="Later">
        <Icon name="add" size={16} color={colors.ink2} />
      </Pressable>
    </View>
  );
}

const st = StyleSheet.create({
  label: { fontSize: 13, fontWeight: '600', color: colors.ink2 },
  box: { flexDirection: 'row', borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, backgroundColor: colors.surface, minHeight: 48 },
  sep: { width: 1, backgroundColor: colors.line },
  step: { flex: 1, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 6 },
  btn: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceAlt },
  text: { flex: 1, textAlign: 'center', fontSize: 15, fontWeight: '600', color: colors.ink },
});
