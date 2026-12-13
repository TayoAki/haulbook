import Ionicons from '@expo/vector-icons/Ionicons';
import { createContext, useContext, useState, type ComponentProps, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { WIDE, colors, radius, toneColors, type Tone } from '../theme';
import type { DocPage } from '../types';

export type IconName = ComponentProps<typeof Ionicons>['name'];
export const Icon = ({ name, size = 20, color = colors.ink }: { name: IconName; size?: number; color?: string }) => (
  <Ionicons name={name} size={size} color={color} />
);

// ---------------------------------------------------------------- layout

/**
 * Something a phone layout wants at the top of every tab's content (the Feedback link), in the page flow so it
 * scrolls with the page and never covers a button. Wide screens and pushed screens don't provide it.
 */
export const ScreenTopContext = createContext<ReactNode>(null);

export function Screen({
  children,
  footer,
  scroll = true,
  safeTop = false,
  contentStyle,
  maxWidth = 760,
}: {
  children: ReactNode;
  footer?: ReactNode;
  scroll?: boolean;
  safeTop?: boolean;
  contentStyle?: StyleProp<ViewStyle>;
  /** Keeps phone layouts readable on big screens. */
  maxWidth?: number;
}) {
  const cap = { maxWidth, width: '100%' as const, alignSelf: 'center' as const };
  const top = useContext(ScreenTopContext);
  const topRow = top ? <View style={s.topRow}>{top}</View> : null;
  const body = scroll ? (
    <ScrollView contentContainerStyle={[s.content, cap, contentStyle]} keyboardShouldPersistTaps="handled">
      {topRow}
      {children}
    </ScrollView>
  ) : (
    <View style={[s.content, cap, { flex: 1 }, contentStyle]}>{topRow}{children}</View>
  );
  return (
    <SafeAreaView style={s.screen} edges={safeTop ? ['top'] : []}>
      {body}
      {footer ? <SafeAreaView edges={['bottom']} style={s.footer}><View style={[cap, { gap: 8 }]}>{footer}</View></SafeAreaView> : null}
    </SafeAreaView>
  );
}

export const Gap = ({ h = 12 }: { h?: number }) => <View style={{ height: h }} />;

export function HStack({ children, gap = 8, style }: { children: ReactNode; gap?: number; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ flexDirection: 'row', alignItems: 'center', gap }, style]}>{children}</View>;
}

// ---------------------------------------------------------------- text

type TProps = { children: ReactNode; style?: StyleProp<TextStyle>; numberOfLines?: number };
export const H1 = (p: TProps) => <Text {...p} style={[s.h1, p.style]} />;
export const H2 = (p: TProps) => <Text {...p} style={[s.h2, p.style]} />;
export const H3 = (p: TProps) => <Text {...p} style={[s.h3, p.style]} />;
export const Body = (p: TProps) => <Text {...p} style={[s.body, p.style]} />;
export const Muted = (p: TProps) => <Text {...p} style={[s.muted, p.style]} />;
export const Label = (p: TProps) => <Text {...p} style={[s.label, p.style]} />;

export function SectionTitle({ title, action, onAction }: { title: string; action?: string; onAction?: () => void }) {
  return (
    <View style={s.sectionTitle}>
      <Label>{title}</Label>
      {action ? (
        <Pressable accessibilityRole="button" onPress={onAction} hitSlop={8}>
          <Text style={s.link}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------- surfaces

export function Card({
  children,
  style,
  onPress,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  onPress?: () => void;
}) {
  if (onPress) {
    return (
      <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [s.card, pressed && { opacity: 0.85 }, style]}>
        {children}
      </Pressable>
    );
  }
  return <View style={[s.card, style]}>{children}</View>;
}

export function Row({
  label,
  value,
  icon,
  onPress,
  right,
  last,
  sub,
}: {
  label: string;
  value?: string;
  icon?: IconName;
  onPress?: () => void;
  right?: ReactNode;
  last?: boolean;
  sub?: string;
}) {
  const inner = (
    <>
      {icon ? <Icon name={icon} size={18} color={colors.ink2} /> : null}
      <View style={{ flex: 1 }}>
        <Body>{label}</Body>
        {sub ? <Muted style={{ marginTop: 2 }}>{sub}</Muted> : null}
      </View>
      {value ? <Body style={{ color: colors.ink2 }}>{value}</Body> : null}
      {right}
      {onPress ? <Icon name="chevron-forward" size={16} color={colors.ink3} /> : null}
    </>
  );
  // A row without an action is a plain container: on web a disabled Pressable swallows mouse
  // presses on the switches and buttons inside it (Settings toggles did nothing on click).
  if (!onPress) return <View style={[s.row, !last && s.rowLine]}>{inner}</View>;
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [s.row, !last && s.rowLine, pressed && { opacity: 0.6 }]}>
      {inner}
    </Pressable>
  );
}

export function Pill({ label, tone = 'neutral', icon }: { label: string; tone?: Tone; icon?: IconName }) {
  const c = toneColors[tone];
  return (
    <View style={[s.pill, { backgroundColor: c.bg }]}>
      {icon ? <Icon name={icon} size={12} color={c.fg} /> : null}
      <Text style={[s.pillText, { color: c.fg }]}>{label}</Text>
    </View>
  );
}

export function Banner({ tone = 'amber', icon = 'alert-circle', title, body, action, onAction }: {
  tone?: Tone; icon?: IconName; title: string; body?: string; action?: string; onAction?: () => void;
}) {
  const c = toneColors[tone];
  return (
    <View style={[s.banner, { backgroundColor: c.bg }]}>
      <Icon name={icon} size={18} color={c.fg} />
      <View style={{ flex: 1 }}>
        <Text style={[s.bannerTitle, { color: c.fg }]}>{title}</Text>
        {body ? <Text style={[s.small, { color: colors.ink2, marginTop: 2 }]}>{body}</Text> : null}
      </View>
      {action ? (
        <Pressable accessibilityRole="button" onPress={onAction} hitSlop={8}>
          <Text style={[s.link, { color: c.fg }]}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function Empty({ icon, title, body }: { icon: IconName; title: string; body?: string }) {
  return (
    <View style={s.empty}>
      <View style={s.emptyIcon}>
        <Icon name={icon} size={24} color={colors.ink3} />
      </View>
      <H3 style={{ textAlign: 'center' }}>{title}</H3>
      {body ? <Muted style={{ textAlign: 'center', marginTop: 4 }}>{body}</Muted> : null}
    </View>
  );
}

// ---------------------------------------------------------------- controls

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'dark';
export function Button({
  title,
  onPress,
  variant = 'primary',
  icon,
  loading,
  disabled,
  style,
  small,
}: {
  title: string;
  onPress?: () => void;
  variant?: ButtonVariant;
  icon?: IconName;
  loading?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  small?: boolean;
}) {
  const v = buttonVariants[variant];
  const off = disabled || loading;
  return (
    <Pressable
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      style={({ pressed }) => [
        s.btn,
        small && s.btnSmall,
        { backgroundColor: v.bg, borderColor: v.border },
        pressed && { opacity: 0.85 },
        off && { opacity: 0.45 },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={v.fg} />
      ) : (
        <>
          {icon ? <Icon name={icon} size={small ? 16 : 18} color={v.fg} /> : null}
          <Text style={[s.btnText, small && { fontSize: 14 }, { color: v.fg }]}>{title}</Text>
        </>
      )}
    </Pressable>
  );
}

const buttonVariants: Record<ButtonVariant, { bg: string; fg: string; border: string }> = {
  primary: { bg: colors.accentStrong, fg: '#fff', border: colors.accentStrong },
  dark: { bg: colors.navy, fg: '#fff', border: colors.navy },
  secondary: { bg: colors.surface, fg: colors.ink, border: colors.line },
  ghost: { bg: 'transparent', fg: colors.accentInk, border: 'transparent' },
  danger: { bg: colors.surface, fg: colors.red, border: colors.line },
};

export function Segmented<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string; count?: number }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <View style={s.seg}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable accessibilityRole="button" key={o.value} onPress={() => onChange(o.value)} style={[s.segItem, on && s.segOn]}>
            <Text style={[s.segText, on && { color: colors.ink }]} numberOfLines={1}>
              {o.label}
              {o.count != null ? ` ${o.count}` : ''}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Chips<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string; icon?: IconName }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable accessibilityRole="button" key={o.value} onPress={() => onChange(o.value)} style={[s.chip, on && s.chipOn]}>
            {o.icon ? <Icon name={o.icon} size={16} color={on ? '#fff' : colors.ink2} /> : null}
            <Text style={[s.chipText, on && { color: '#fff' }]}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Checkbox({ checked, onPress, label }: { checked: boolean; onPress?: () => void; label?: string }) {
  return (
    <Pressable onPress={onPress} hitSlop={10} style={[s.check, checked && s.checkOn]} accessibilityRole="checkbox" accessibilityState={{ checked }} accessibilityLabel={label}>
      {checked ? <Icon name="checkmark" size={16} color="#fff" /> : null}
    </Pressable>
  );
}

export function Toggle({ value, onChange, label }: { value: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <Pressable accessibilityRole="switch" accessibilityState={{ checked: value }} accessibilityLabel={label} onPress={() => onChange(!value)} style={[s.toggle, value && { backgroundColor: colors.green }]} hitSlop={8}>
      <View style={[s.knob, value && { transform: [{ translateX: 18 }] }]} />
    </Pressable>
  );
}

export function Field({
  label,
  prefix,
  suffix,
  hint,
  flagged,
  style,
  ...input
}: TextInputProps & { label: string; prefix?: string; suffix?: string; hint?: string; flagged?: boolean; style?: StyleProp<ViewStyle> }) {
  return (
    <View style={[{ gap: 6 }, style]}>
      <HStack gap={6}>
        <Text style={s.fieldLabel}>{label}</Text>
        {flagged ? <Pill label="Check this" tone="amber" icon="sparkles" /> : null}
      </HStack>
      <View style={[s.input, flagged && { borderColor: colors.amber, backgroundColor: colors.amberSoft }]}>
        {prefix ? <Text style={s.affix}>{prefix}</Text> : null}
        <TextInput placeholderTextColor={colors.ink3} style={s.inputText} {...input} />
        {suffix ? <Text style={s.affix}>{suffix}</Text> : null}
      </View>
      {hint ? <Muted>{hint}</Muted> : null}
    </View>
  );
}

/** Thin step progress bar, e.g. Booked → Picked up → Delivered → Paperwork. */
/** Step bar. `dates` (Mobbin MD §8, ZARA order tracker) puts the date under each finished step. */
export function Progress({ steps, current, dates }: { steps: string[]; current: number; dates?: (string | null)[] }) {
  return (
    <View>
      <View style={{ flexDirection: 'row', gap: 4 }}>
        {steps.map((st, i) => (
          <View key={st} style={[s.progSeg, i <= current && { backgroundColor: colors.ink }]} />
        ))}
      </View>
      <View style={{ flexDirection: 'row', marginTop: 6 }}>
        {steps.map((st, i) => (
          <View key={st} style={{ flex: 1 }}>
            <Text style={[s.progLabelIn, i <= current && { color: colors.ink }]} numberOfLines={1}>
              {st}
            </Text>
            {dates?.[i] && i <= current ? <Text style={[s.progLabelIn, { fontWeight: '400' }]} numberOfLines={1}>{dates[i]}</Text> : null}
          </View>
        ))}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- documents

/** Shows a scanned page. Sample pages (uri "sample:*") draw a stand-in sheet of paper. */
export function PaperThumb({ page, width = 72, label }: { page: DocPage; width?: number; label?: string }) {
  const height = Math.round(width * 1.29);
  if (page.uri.startsWith('sample:')) {
    const kind = page.uri.slice(7);
    const title = kind === 'pod' ? 'BILL OF LADING' : kind === 'receipt' ? 'RECEIPT' : kind === 'ratecon' ? 'RATE CONFIRMATION' : 'DOCUMENT';
    return (
      <View style={[s.paper, { width, height }]}>
        <Text style={[s.paperTitle, { fontSize: Math.max(5, width / 14) }]} numberOfLines={1}>{title}</Text>
        {Array.from({ length: Math.max(3, Math.floor(height / 14)) }).map((_, i) => (
          <View key={i} style={[s.paperLine, { width: `${55 + ((i * 37) % 40)}%` }]} />
        ))}
        {kind === 'pod' ? <Text style={[s.paperSig, { fontSize: Math.max(8, width / 7) }]}>J. Ruiz</Text> : null}
        {label ? <Text style={s.paperLabel}>{label}</Text> : null}
      </View>
    );
  }
  // A PDF can't be drawn as an image: show a document sheet instead of a broken picture.
  if (page.pdf || /\.pdf($|\?)/i.test(page.key ?? '') || /\.pdf($|\?)/i.test(page.uri)) {
    return (
      <View style={[s.paper, { width, height, alignItems: 'center', justifyContent: 'center', gap: 2 }]}>
        <Icon name="document-text-outline" size={Math.max(16, width / 2.5)} color={colors.ink2} />
        <Text style={[s.paperTitle, { fontSize: Math.max(7, width / 7) }]}>PDF</Text>
        {label ? <Text style={s.paperLabel}>{label}</Text> : null}
      </View>
    );
  }
  return (
    <View style={[s.paper, { width, height, padding: 0, overflow: 'hidden' }]}>
      <Image source={{ uri: page.uri }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
      {label ? <Text style={[s.paperLabel, { backgroundColor: 'rgba(0,0,0,0.55)', color: '#fff' }]}>{label}</Text> : null}
    </View>
  );
}

// ---------------------------------------------------------------- styles

export const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 40, gap: 12 },
  footer: { backgroundColor: colors.surface, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 12, gap: 8 },
  h1: { fontSize: 30, fontWeight: '800', color: colors.ink, letterSpacing: -0.6 },
  h2: { fontSize: 22, fontWeight: '700', color: colors.ink, letterSpacing: -0.3 },
  h3: { fontSize: 17, fontWeight: '700', color: colors.ink },
  body: { fontSize: 15, color: colors.ink, lineHeight: 21 },
  muted: { fontSize: 13, color: colors.ink3, lineHeight: 18 },
  small: { fontSize: 13, lineHeight: 18 },
  label: { fontSize: 12, fontWeight: '700', color: colors.ink3, textTransform: 'uppercase', letterSpacing: 0.8 },
  link: { fontSize: 14, fontWeight: '600', color: colors.accentInk },
  sectionTitle: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 12, marginBottom: -2 },
  card: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: 14, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13 },
  rowLine: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, alignSelf: 'flex-start' },
  pillText: { fontSize: 12, fontWeight: '700' },
  banner: { flexDirection: 'row', gap: 10, padding: 12, borderRadius: radius.md, alignItems: 'flex-start' },
  bannerTitle: { fontSize: 14, fontWeight: '700' },
  empty: { alignItems: 'center', paddingVertical: 40, paddingHorizontal: 24 },
  emptyIcon: { width: 52, height: 52, borderRadius: 26, backgroundColor: colors.surfaceAlt, alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  btn: { minHeight: 50, borderRadius: radius.md, borderWidth: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 18 },
  btnSmall: { minHeight: 38, paddingHorizontal: 12, borderRadius: 10 },
  btnText: { fontSize: 16, fontWeight: '700' },
  seg: { flexDirection: 'row', backgroundColor: colors.surfaceAlt, borderRadius: 10, padding: 3 },
  segItem: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 8 },
  segOn: { backgroundColor: colors.surface, shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 3, shadowOffset: { width: 0, height: 1 }, elevation: 1 },
  segText: { fontSize: 13, fontWeight: '700', color: colors.ink3 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 999, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line },
  chipOn: { backgroundColor: colors.navy, borderColor: colors.navy },
  chipText: { fontSize: 14, fontWeight: '600', color: colors.ink2 },
  check: { width: 24, height: 24, borderRadius: 7, borderWidth: 1.5, borderColor: colors.ink3, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface },
  checkOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  toggle: { width: 46, height: 28, borderRadius: 14, backgroundColor: '#8C877D', padding: 3 },
  knob: { width: 22, height: 22, borderRadius: 11, backgroundColor: '#fff', shadowColor: '#000', shadowOpacity: 0.18, shadowRadius: 2, shadowOffset: { width: 0, height: 1 } },
  fieldLabel: { fontSize: 13, fontWeight: '600', color: colors.ink2 },
  input: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface, borderRadius: radius.md, paddingHorizontal: 12, minHeight: 48 },
  inputText: { flex: 1, fontSize: 16, color: colors.ink, paddingVertical: 12 },
  affix: { fontSize: 16, color: colors.ink3, marginHorizontal: 2 },
  progSeg: { flex: 1, height: 4, borderRadius: 2, backgroundColor: colors.line },
  topRow: { alignItems: 'flex-end', marginBottom: -6 },
  progLabel: { flex: 1, fontSize: 11, fontWeight: '600', color: colors.ink3 },
  progLabelIn: { fontSize: 11, fontWeight: '600', color: colors.ink3 },
  paper: { backgroundColor: '#FCFCFA', borderRadius: 4, borderWidth: 1, borderColor: colors.line, padding: 6, gap: 4, shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 4, shadowOffset: { width: 0, height: 2 } },
  paperTitle: { fontWeight: '800', color: colors.ink, marginBottom: 2 },
  paperLine: { height: 2, backgroundColor: '#D9D6CF', borderRadius: 1 },
  paperSig: { position: 'absolute', bottom: 10, right: 8, color: colors.blue, fontStyle: 'italic', fontWeight: '600', transform: [{ rotate: '-8deg' }] },
  paperLabel: { position: 'absolute', bottom: 0, left: 0, right: 0, fontSize: 10, fontWeight: '700', textAlign: 'center', paddingVertical: 2, color: colors.ink2, backgroundColor: 'rgba(255,255,255,0.85)' },
});

/** True on web/tablet widths where the admin layout applies. */
export function useWide() {
  const { width } = useWindowDimensions();
  return width >= WIDE;
}

/** Page wrapper for admin screens: comfortable max width on big monitors. */
export function AdminPage({ children, title, actions, sub }: { children: ReactNode; title: string; sub?: string; actions?: ReactNode }) {
  return (
    <ScrollView contentContainerStyle={{ padding: 28, paddingBottom: 60, gap: 16, maxWidth: 1280, width: '100%', alignSelf: 'center' }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <View>
          <H1>{title}</H1>
          {sub ? <Muted style={{ marginTop: 4 }}>{sub}</Muted> : null}
        </View>
        {actions ? <View style={{ flexDirection: 'row', gap: 8 }}>{actions}</View> : null}
      </View>
      {children}
    </ScrollView>
  );
}

/**
 * A value with a copy button (Mobbin MD §8: ZARA and H&M copy the order number).
 * Web copies to the clipboard; phones show selectable text (long-press to copy) so no native module is needed.
 */
export function CopyValue({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const canCopy = Platform.OS === 'web' && typeof navigator !== 'undefined' && !!navigator.clipboard;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      <Text style={{ color: colors.ink3, fontSize: 13 }}>{label}</Text>
      <Text selectable style={{ color: colors.ink, fontSize: 14, fontWeight: '700', fontVariant: ['tabular-nums'] }}>{value}</Text>
      {canCopy ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`Copy ${label}`} hitSlop={8}
          onPress={() => navigator.clipboard.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => undefined)}>
          <Icon name={copied ? 'checkmark' : 'copy-outline'} size={15} color={copied ? colors.green : colors.ink3} />
        </Pressable>
      ) : null}
    </View>
  );
}
