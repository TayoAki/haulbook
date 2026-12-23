import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { AccessorialSummary, Stat } from '../../components/domain';
import { EmailDrafts } from '../../components/EmailDrafts';
import { REVIEW } from '../../components/DocReview';
import { AdminPage, Body, Button, Card, Empty, H1, HStack, Icon, Muted, PaperThumb, Pill, Screen, SectionTitle, useWide, Banner } from '../../components/ui';
import { DOC_LABELS } from '../../lib/billing';
import { buildInvoiceLines, sumLines } from '../../lib/billing';
import { fmtTime, formatMoneyShort, sameDay, shortCity } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { TrucksOnRoad, useEldPositions } from '../../components/eld';
import { colors } from '../../theme';
import { IftaReminderBanner } from '../../components/ifta';
import { TodayDetentionAndPages } from '../../components/detention';
import { TodayBilling } from '../../components/TodayBilling';
import { SetupChecklist } from '../../components/SetupChecklist';
import { ConfirmEmailBanner } from '../../components/AccountSettings';
import { Tour } from '../../components/Tour';

export default function Today() {
  const { data, readinessOf, session } = useStore();
  const trucks = useEldPositions(session?.mode === 'live' && !!data.settings?.integrations.eld?.connected.length);
  const now = new Date();
  const delivered = data.loads.filter((l) => l.status === 'delivered');
  const ready = delivered.filter((l) => readinessOf(l).ready);
  // One number in the tile (dollars), the count in the label, so it doesn't wrap on a phone.
  const readyTotal = ready.reduce((sum, l) => sum + sumLines(buildInvoiceLines(l, data.accessorials)), 0);
  const missing = delivered.filter((l) => readinessOf(l).missingDocs.length > 0);
  const pending = data.accessorials.filter((a) => a.status === 'pending');
  const rolling = data.loads.filter((l) => l.status === 'in_transit');
  const unassigned = data.loads.filter((l) => !l.driverId && l.status === 'booked');

  const moves = data.loads
    .flatMap((l) => [
      sameDay(l.pickupAt, now) ? { l, kind: 'Pickup' as const, at: l.pickupAt, city: l.pickupCity } : null,
      sameDay(l.deliveryAt, now) ? { l, kind: 'Delivery' as const, at: l.deliveryAt, city: l.deliveryCity } : null,
    ])
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => a.at.localeCompare(b.at));

  const wide = useWide();
  const scans = data.documents.filter((d) => d.uploadedBy === 'driver' && (d.reviewStatus ?? 'new') === 'new').sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));

  const brokerProblems = (data.brokerProblems ?? []).map((p) => (
    <Card key={p.brokerId} onPress={() => router.push(`/broker/${p.brokerId}`)} style={{ backgroundColor: colors.redSoft, borderColor: colors.redSoft }}>
      <HStack>
        <Icon name="shield-outline" size={18} color={colors.red} />
        <Body style={{ flex: 1, color: colors.red, fontWeight: '700' }}>{p.line}</Body>
        <Icon name="chevron-forward" size={16} color={colors.red} />
      </HStack>
    </Card>
  ));

  const extrasList = pending.length ? (
    pending.map((a) => {
      const load = data.loads.find((l) => l.id === a.loadId);
      const driver = data.drivers.find((d) => d.id === load?.driverId);
      return (
        <Card key={a.id} onPress={() => router.push(`/extra/${a.id}`)}>
          <Muted style={{ marginBottom: 8 }}>#{load?.loadNumber} · {driver?.name}</Muted>
          <AccessorialSummary a={a} />
        </Card>
      );
    })
  ) : (
    <Card><Muted>Nothing waiting. Drivers' reports show up here.</Muted></Card>
  );

  const movesList = (
    <Card style={{ paddingVertical: 4 }}>
      {moves.length ? (
        moves.map((m, i) => {
          const driver = data.drivers.find((d) => d.id === m.l.driverId);
          return (
            <Pressable accessibilityRole="button" key={`${m.l.id}-${m.kind}`} onPress={() => router.push(`/load/${m.l.id}`)} style={[st.move, i < moves.length - 1 && st.line]}>
              <Text style={st.time}>{fmtTime(m.at)}</Text>
              <View style={[st.kind, { backgroundColor: m.kind === 'Pickup' ? colors.ink : colors.accent }]} />
              <View style={{ flex: 1 }}>
                <Body style={{ fontWeight: '700' }}>{m.kind} · {shortCity(m.city)}</Body>
                <Muted>#{m.l.loadNumber} · {driver?.name ?? 'No driver'}</Muted>
              </View>
              <Icon name="chevron-forward" size={16} color={colors.ink3} />
            </Pressable>
          );
        })
      ) : (
        <Empty icon="calendar-clear-outline" title="Nothing scheduled today" />
      )}
    </Card>
  );

  // Owner-operator statements near or past the 15-day lease pay rule.
  const payWarnings = (data.settlementWarnings ?? []).map((w) => (
    <Banner key={w.statementId} tone={w.late ? 'red' : 'amber'} icon="cash-outline" title={`Pay ${w.driverName}: ${w.late ? `${w.days} days since paperwork` : `due in ${w.dueIn} days`}`} body="Owner-operators must be paid within 15 days of their delivery paperwork." action="Open" onAction={() => router.push(`/statement/${w.statementId}`)} />
  ));

  if (wide) {
    return (
      <AdminPage
        title="Today"
        sub={now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}
        actions={<><Button small variant="secondary" title="End-of-day summary" icon="mail-unread-outline" onPress={() => router.push('/eod')} /><Button small title="Book a load" icon="add" onPress={() => router.push('/load/new')} /></>}
      >
        {payWarnings}
        <Tour />
        <SetupChecklist />
        <IftaReminderBanner />
        <View style={{ flexDirection: 'row', gap: 12 }}>
          <Stat icon="file-tray-full-outline" tone={scans.length ? 'accent' : 'neutral'} value={String(scans.length)} style={{ minWidth: 0 }} label="Scans to review" onPress={() => router.push('/inbox')} />
        <Stat icon="checkmark-done" tone="green" value={ready.length ? formatMoneyShort(readyTotal) : '0'} style={{ minWidth: 0 }} label={ready.length ? `${ready.length} ready to invoice` : 'Ready to invoice'} onPress={() => router.push('/billing')} />
          <Stat icon="document-outline" tone={missing.length ? 'red' : 'neutral'} value={String(missing.length)} style={{ minWidth: 0 }} label="Missing paperwork" onPress={() => router.push({ pathname: '/billing', params: { tab: 'missing' } })} />
          <Stat icon="time-outline" tone={pending.length ? 'amber' : 'neutral'} value={String(pending.length)} style={{ minWidth: 0 }} label="Extras to review" onPress={pending.length ? () => router.push(`/extra/${pending[0].id}`) : undefined} />
          <Stat icon="navigate-outline" tone="accent" value={String(rolling.length)} style={{ minWidth: 0 }} label="On the road" onPress={() => router.push('/schedule')} />
        </View>
        <TodayBilling />
        {brokerProblems.length ? <SectionTitle title="Broker problems" /> : null}
        {brokerProblems}
        {unassigned.length ? (
          <Card onPress={() => router.push(`/load/${unassigned[0].id}`)} style={{ backgroundColor: colors.redSoft, borderColor: colors.redSoft }}>
            <HStack>
              <Icon name="person-add-outline" size={18} color={colors.red} />
              <Body style={{ flex: 1, color: colors.red, fontWeight: '700' }}>{unassigned.length} {unassigned.length === 1 ? 'load needs' : 'loads need'} a driver</Body>
              <Icon name="chevron-forward" size={16} color={colors.red} />
            </HStack>
          </Card>
        ) : null}
        <View style={{ flexDirection: 'row', gap: 20, alignItems: 'flex-start' }}>
          <View style={{ flex: 1.2, gap: 10 }}>
            <TodayDetentionAndPages />
            <EmailDrafts max={3} />
            <SectionTitle title="Latest scans to review" action="Open inbox" onAction={() => router.push('/inbox')} />
            <Card style={{ paddingVertical: 4 }}>
              {scans.length ? scans.slice(0, 5).map((d, i) => {
                const l = data.loads.find((x) => x.id === d.loadId);
                const drv = data.drivers.find((x) => x.id === l?.driverId);
                return (
                  <Pressable accessibilityRole="button" key={d.id} onPress={() => router.push('/inbox')} style={[st.move, i < Math.min(scans.length, 5) - 1 && st.line]}>
                    <PaperThumb page={d.pages[0]} width={34} />
                    <View style={{ flex: 1 }}>
                      <Body style={{ fontWeight: '700' }}>{DOC_LABELS[d.type]}</Body>
                      <Muted>{l ? `#${l.loadNumber}` : 'No load'} · {drv?.name ?? '—'}</Muted>
                    </View>
                    {!d.loadId ? <Pill label="Pick a load" tone="amber" /> : d.pageCheck?.missing?.length ? <Pill label="Page missing" tone="red" /> : d.check && !d.check.signed ? <Pill label="Not signed" tone="red" /> : <Pill label={REVIEW.new.label} tone="amber" />}
                  </Pressable>
                );
              }) : <Empty icon="file-tray-outline" title="No scans waiting" />}
            </Card>
            <SectionTitle title="Extra charges to review" />
            {extrasList}
          </View>
          <View style={{ flex: 1, gap: 10 }}>
            <SectionTitle title="Today's pickups and deliveries" action="Week" onAction={() => router.push('/schedule')} />
            {movesList}
            {trucks.length ? <SectionTitle title="Trucks on the road" /> : null}
            <TrucksOnRoad list={trucks} />
          </View>
        </View>
      </AdminPage>
    );
  }

  return (
    <Screen safeTop>
      <HStack style={{ justifyContent: 'space-between', marginTop: 4 }}>
        <View>
          <H1>Today</H1>
          <Muted>{now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}</Muted>
        </View>
        <Pressable accessibilityRole="button" onPress={() => router.push('/load/new')} style={st.fab} accessibilityLabel="Book a load">
          <Icon name="add" size={26} color="#fff" />
        </Pressable>
      </HStack>

      <ConfirmEmailBanner />
      <Tour />
      <SetupChecklist />
      <IftaReminderBanner />
      {(data.plan?.notices ?? []).map((n) => (
        <Banner key={n.kind} tone={n.kind === 'payment' || data.plan?.status === 'expired' ? 'red' : 'amber'} title={n.text} action="See plan" onAction={() => router.push('/plan')} />
      ))}
      {payWarnings}

      <View style={st.grid}>
        {scans.length ? <Stat icon="file-tray-full-outline" tone="accent" value={String(scans.length)} label="Scans to review" onPress={() => router.push('/inbox')} /> : null}
        <Stat icon="checkmark-done" tone="green" value={ready.length ? formatMoneyShort(readyTotal) : '0'} label={ready.length ? `${ready.length} ready to invoice` : 'Ready to invoice'} onPress={() => router.push('/billing')} />
        <Stat icon="document-outline" tone={missing.length ? 'red' : 'neutral'} value={String(missing.length)} label="Missing paperwork" onPress={() => router.push({ pathname: '/billing', params: { tab: 'missing' } })} />
        <Stat icon="time-outline" tone={pending.length ? 'amber' : 'neutral'} value={String(pending.length)} label="Extras to review" onPress={pending.length ? () => router.push(`/extra/${pending[0].id}`) : undefined} />
        <Stat icon="navigate-outline" tone="accent" value={String(rolling.length)} label="On the road" onPress={() => router.push('/schedule')} />
      </View>

      <TodayBilling />

      {brokerProblems.length ? <SectionTitle title="Broker problems" /> : null}
      {brokerProblems}

      {unassigned.length ? (
        <Card onPress={() => router.push(`/load/${unassigned[0].id}`)} style={{ backgroundColor: colors.redSoft, borderColor: colors.redSoft }}>
          <HStack>
            <Icon name="person-add-outline" size={18} color={colors.red} />
            <Body style={{ flex: 1, color: colors.red, fontWeight: '700' }}>
              {unassigned.length} {unassigned.length === 1 ? 'load needs' : 'loads need'} a driver
            </Body>
            <Icon name="chevron-forward" size={16} color={colors.red} />
          </HStack>
        </Card>
      ) : null}

      <TodayDetentionAndPages />
      <EmailDrafts max={3} />

      <SectionTitle title="Extra charges to review" />
      {extrasList}

      <SectionTitle title="Today's pickups and deliveries" action="Week" onAction={() => router.push('/schedule')} />
      {movesList}

      {trucks.length ? <SectionTitle title="Trucks on the road" /> : null}
      <TrucksOnRoad list={trucks} />

      <Button title="End-of-day summary" variant="secondary" icon="mail-unread-outline" onPress={() => router.push('/eod')} style={{ marginTop: 8 }} />
    </Screen>
  );
}

const st = StyleSheet.create({
  fab: { width: 48, height: 48, borderRadius: 24, backgroundColor: colors.accentStrong, alignItems: 'center', justifyContent: 'center' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 4 },
  move: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12 },
  line: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  time: { width: 64, fontSize: 13, fontWeight: '700', color: colors.ink2, fontVariant: ['tabular-nums'] },
  kind: { width: 4, height: 32, borderRadius: 2 },
});
