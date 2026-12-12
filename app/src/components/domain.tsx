import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ACCESSORIAL_LABELS, DOC_LABELS, REQUIRED_DOCS, customerAmount, describeAccessorial, driverAmount, unitLabel } from '../lib/billing';
import { addDays, fmtTime, formatMoney, relativeDay, sameDay, shortCity, startOfWeek } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors, radius, type Tone } from '../theme';
import type { Accessorial, AccessorialType, InvoiceLine, Load, LoadDocument, LoadStatus } from '../types';
import { t } from '../lib/i18n';
import { Body, HStack, Icon, Muted, Pill, type IconName } from './ui';

export const STATUS: Record<LoadStatus, { label: string; tone: Tone }> = {
  booked: { label: 'Booked', tone: 'blue' },
  in_transit: { label: 'In transit', tone: 'accent' },
  delivered: { label: 'Delivered', tone: 'green' },
  invoiced: { label: 'Invoiced', tone: 'neutral' },
  paid: { label: 'Paid', tone: 'green' },
};

export const ACCESSORIAL_ICONS: Record<AccessorialType, IconName> = {
  detention: 'time-outline',
  layover: 'bed-outline',
  extra_stop: 'git-branch-outline',
  fuel: 'water-outline',
  early_late: 'alarm-outline',
  lumper: 'people-outline',
  tonu: 'close-circle-outline',
};

export const StatusPill = ({ status }: { status: LoadStatus }) => (
  <Pill label={t(STATUS[status].label)} tone={STATUS[status].tone} />
);

/** Two-stop route: pickup dot, line, delivery pin. */
export function Route({ load, compact }: { load: Load; compact?: boolean }) {
  return (
    <View style={{ gap: compact ? 4 : 10 }}>
      <View style={st.stop}>
        <View style={[st.dot, { backgroundColor: colors.ink }]} />
        <View style={{ flex: 1 }}>
          <Text style={st.city} numberOfLines={1}>{shortCity(load.pickupCity)}</Text>
          {!compact ? <Muted>{relativeDay(load.pickupAt)} · {fmtTime(load.pickupAt)}</Muted> : null}
        </View>
      </View>
      <View style={[st.stem, compact && { height: 6, marginVertical: -4 }]} />
      <View style={st.stop}>
        <View style={[st.dot, { backgroundColor: colors.accent, borderRadius: 2 }]} />
        <View style={{ flex: 1 }}>
          <Text style={st.city} numberOfLines={1}>{shortCity(load.deliveryCity)}</Text>
          {!compact ? <Muted>{relativeDay(load.deliveryAt)} · {fmtTime(load.deliveryAt)}</Muted> : null}
        </View>
      </View>
    </View>
  );
}

/** Office list card: route, broker, driver, rate, status, blockers. */
export function LoadCard({ load, onPress, showBlockers = true }: { load: Load; onPress?: () => void; showBlockers?: boolean }) {
  const { data, readinessOf } = useStore();
  const broker = data.brokers.find((b) => b.id === load.brokerId);
  const driver = data.drivers.find((d) => d.id === load.driverId);
  const r = readinessOf(load);
  const showR = showBlockers && load.status === 'delivered';
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [st.card, pressed && { opacity: 0.85 }]}>
      <HStack style={{ justifyContent: 'space-between' }}>
        <HStack gap={6}>
          <Text style={st.loadNo}>#{load.loadNumber}</Text>
          <StatusPill status={load.status} />
        </HStack>
        <Text style={st.rate}>{formatMoney(load.rate)}</Text>
      </HStack>
      <View style={{ height: 10 }} />
      <Route load={load} />
      <View style={st.divider} />
      <HStack style={{ justifyContent: 'space-between' }}>
        <HStack gap={6}>
          <Icon name="business-outline" size={14} color={colors.ink3} />
          <Muted numberOfLines={1}>{broker?.name}</Muted>
        </HStack>
        <HStack gap={6}>
          <Icon name="person-outline" size={14} color={driver ? colors.ink3 : colors.red} />
          <Muted style={!driver ? { color: colors.red, fontWeight: '600' } : undefined}>{driver?.name ?? 'No driver'}</Muted>
        </HStack>
      </HStack>
      {showR ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
          {r.ready ? (
            <Pill label="Ready to invoice" tone="green" icon="checkmark-circle" />
          ) : (
            r.blockers.map((b) => <Pill key={b} label={b} tone={b.includes('review') ? 'amber' : 'red'} />)
          )}
        </View>
      ) : null}
    </Pressable>
  );
}

/** Mon–Sun strip with dots for days that have pickups or deliveries. */
export function WeekStrip({
  anchor,
  selected,
  onSelect,
  loads,
}: {
  anchor: Date;
  selected: Date;
  onSelect: (d: Date) => void;
  loads: Load[];
}) {
  const monday = startOfWeek(anchor);
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const today = new Date();
  return (
    <View style={st.week}>
      {days.map((d) => {
        const on = sameDay(d, selected);
        const count = loads.filter((l) => sameDay(l.pickupAt, d) || sameDay(l.deliveryAt, d)).length;
        const isToday = sameDay(d, today);
        return (
          <Pressable accessibilityRole="button" key={d.toISOString()} onPress={() => onSelect(d)} style={[st.day, on && st.dayOn]}>
            <Text style={[st.dow, on && { color: '#fff' }]}>
              {d.toLocaleDateString('en-US', { weekday: 'narrow' })}
            </Text>
            <Text style={[st.dnum, on && { color: '#fff' }, isToday && !on && { color: colors.accentInk }]}>{d.getDate()}</Text>
            <View style={{ flexDirection: 'row', gap: 2, height: 5 }}>
              {Array.from({ length: Math.min(count, 3) }).map((_, i) => (
                <View key={i} style={[st.dotSm, { backgroundColor: on ? '#fff' : colors.accent }]} />
              ))}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Required + optional paperwork with status. */
export function DocChecklist({ load, docs, onOpen }: { load: Load; docs: LoadDocument[]; onOpen?: (d: LoadDocument) => void }) {
  const mine = docs.filter((d) => d.loadId === load.id);
  const extra = mine.filter((d) => !REQUIRED_DOCS.includes(d.type));
  const rows = [...REQUIRED_DOCS.map((t) => ({ type: t, doc: mine.find((d) => d.type === t) })), ...extra.map((d) => ({ type: d.type, doc: d }))];
  return (
    <View>
      {rows.map(({ type, doc }, i) => {
        const warn = doc?.check && (!doc.check.legible || !doc.check.signed);
        return (
          <Pressable accessibilityRole="button"
            key={doc?.id ?? type}
            disabled={!doc}
            onPress={() => doc && onOpen?.(doc)}
            style={[st.docRow, i < rows.length - 1 && st.docLine]}
          >
            <View style={[st.docIcon, { backgroundColor: doc ? (warn ? colors.amberSoft : colors.greenSoft) : colors.redSoft }]}>
              <Icon
                name={doc ? (warn ? 'warning-outline' : 'document-text-outline') : 'close'}
                size={16}
                color={doc ? (warn ? colors.amber : colors.green) : colors.red}
              />
            </View>
            <View style={{ flex: 1 }}>
              <Body style={{ fontWeight: '600' }}>{DOC_LABELS[type]}</Body>
              <Muted>
                {doc
                  ? warn
                    ? doc.check?.note ?? 'Check this page'
                    : `${doc.pages.length} ${doc.pages.length === 1 ? 'page' : 'pages'} · ${doc.uploadedBy === 'driver' ? 'from driver' : 'from office'}`
                  : type === 'pod' && (load.status === 'booked' || load.status === 'in_transit')
                    ? 'Driver scans it after delivery'
                    : REQUIRED_DOCS.includes(type)
                    ? 'Missing, needed to bill'
                    : 'Not uploaded'}
              </Muted>
            </View>
            {doc ? <Icon name="chevron-forward" size={16} color={colors.ink3} /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export function AccessorialSummary({ a, showMoney = true }: { a: Accessorial; showMoney?: boolean }) {
  const tone: Tone = a.status === 'approved' ? 'green' : a.status === 'rejected' ? 'neutral' : 'amber';
  return (
    <View style={{ flexDirection: 'row', gap: 12, alignItems: 'flex-start' }}>
      <View style={st.accIcon}>
        <Icon name={ACCESSORIAL_ICONS[a.type]} size={18} color={colors.ink} />
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ fontWeight: '700' }}>{ACCESSORIAL_LABELS[a.type]}</Body>
          <Pill label={a.status === 'pending' ? 'To review' : a.status === 'approved' ? 'Approved' : 'Rejected'} tone={tone} />
        </HStack>
        <Muted>{describeAccessorial(a)}</Muted>
        {showMoney ? (
          <HStack gap={14} style={{ marginTop: 4 }}>
            <Muted>Bill {a.billCustomer ? formatMoney(customerAmount(a)) : '—'}</Muted>
            <Muted>Pay driver {a.payDriver ? formatMoney(driverAmount(a)) : '—'}</Muted>
            {a.unit !== 'flat' ? <Muted>{unitLabel(a)}</Muted> : null}
          </HStack>
        ) : null}
      </View>
    </View>
  );
}

export function InvoiceLines({ lines }: { lines: InvoiceLine[] }) {
  const total = lines.reduce((s, l) => s + l.amount, 0);
  return (
    <View>
      {lines.map((l, i) => (
        <View key={i} style={[st.line, st.docLine]}>
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '600' }}>{l.label}</Body>
            {l.detail ? <Muted>{l.detail}</Muted> : null}
          </View>
          <Body style={{ fontVariant: ['tabular-nums'] }}>{formatMoney(l.amount)}</Body>
        </View>
      ))}
      <View style={[st.line, { paddingTop: 14 }]}>
        <Text style={{ flex: 1, fontSize: 17, fontWeight: '800', color: colors.ink }}>Total</Text>
        <Text style={{ fontSize: 20, fontWeight: '800', color: colors.ink, fontVariant: ['tabular-nums'] }}>{formatMoney(total)}</Text>
      </View>
    </View>
  );
}

export function Stat({ value, label, tone = 'neutral', icon, onPress, style }: { value: string; label: string; tone?: Tone; icon: IconName; onPress?: () => void; style?: object }) {
  const fg = tone === 'neutral' ? colors.ink : tone === 'green' ? colors.green : tone === 'amber' ? colors.amber : tone === 'red' ? colors.red : tone === 'blue' ? colors.blue : colors.accent;
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityLabel={`${value} ${label}`}
      style={({ pressed }) => [st.stat, style, pressed && { opacity: 0.85 }]}
    >
      <View style={[st.statIcon, { backgroundColor: value === '0' ? colors.surfaceAlt : `${fg}1A` }]}>
        <Icon name={icon} size={18} color={value === '0' ? colors.ink3 : fg} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[st.statValue, { color: value === '0' ? colors.ink3 : colors.ink }]}>{value}</Text>
        <Muted numberOfLines={2}>{label}</Muted>
      </View>
      {onPress ? <View style={{ alignSelf: 'center' }}><Icon name="chevron-forward" size={16} color={colors.ink3} /></View> : null}
    </Pressable>
  );
}

const st = StyleSheet.create({
  card: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: 14, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  loadNo: { fontSize: 14, fontWeight: '700', color: colors.ink2 },
  rate: { fontSize: 17, fontWeight: '800', color: colors.ink, fontVariant: ['tabular-nums'] },
  stop: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  dot: { width: 10, height: 10, borderRadius: 5, marginTop: 5 },
  stem: { width: 2, height: 12, backgroundColor: colors.line, marginLeft: 4, marginVertical: -8 },
  city: { fontSize: 16, fontWeight: '700', color: colors.ink },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.line, marginVertical: 12 },
  week: { flexDirection: 'row', gap: 6 },
  day: { flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: radius.md, gap: 4, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  dayOn: { backgroundColor: colors.navy, borderColor: colors.navy },
  dow: { fontSize: 11, fontWeight: '700', color: colors.ink3 },
  dnum: { fontSize: 17, fontWeight: '800', color: colors.ink },
  dotSm: { width: 4, height: 4, borderRadius: 2 },
  docRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 11 },
  docLine: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  docIcon: { width: 32, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  accIcon: { width: 36, height: 36, borderRadius: 10, backgroundColor: colors.surfaceAlt, alignItems: 'center', justifyContent: 'center' },
  line: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  stat: { flex: 1, flexDirection: 'row', alignItems: 'flex-start', gap: 10, backgroundColor: colors.surface, borderRadius: radius.lg, paddingVertical: 10, paddingHorizontal: 12, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, minWidth: '45%' },
  statIcon: { width: 34, height: 34, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  statValue: { fontSize: 18, fontWeight: '800', lineHeight: 22, fontVariant: ['tabular-nums'] },
});

/** Extra stops between the first pickup and the final delivery. */
export function StopsList({ load }: { load: Load }) {
  if (!load.stops?.length) return null;
  return (
    <View style={{ gap: 4 }}>
      {load.stops.map((x, i) => (
        <HStack key={i} gap={8}>
          <Icon name={x.type === 'pickup' ? 'arrow-up-circle-outline' : 'arrow-down-circle-outline'} size={16} color={colors.ink2} />
          <Body>{x.type === 'pickup' ? 'Extra pickup' : 'Extra drop'} · {x.city}</Body>
        </HStack>
      ))}
    </View>
  );
}
