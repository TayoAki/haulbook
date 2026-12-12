// Billing › Billing speed: delivered → paperwork complete → submitted → funded → paid per load, what held each load
// up and who it waited on (driver or office), this month against last, and a CSV for the pilot write-up.
import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, Share, StyleSheet, View } from 'react-native';
import { billingSpeedApi, type BillingSpeed as Report, type SpeedLoad, type SpeedPeriod } from '../api/http';
import { download } from '../lib/editors';
import { fmtDayTime } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';
import { Table } from './Table';
import { Banner, Body, Button, Card, Chips, Empty, HStack, Muted, Pill, SectionTitle, useWide } from './ui';

const PERIODS: { value: SpeedPeriod; label: string }[] = [
  { value: 'this_month', label: 'This month' }, { value: 'last_month', label: 'Last month' }, { value: '30d', label: '30 days' }, { value: '90d', label: '90 days' },
];
const days = (n: number | null) => (n === null ? '—' : `${n} day${n === 1 ? '' : 's'}`);
const pct = (n: number | null) => (n === null ? '—' : `${n}%`);
const hrs = (n: number | null) => (n === null ? '—' : n >= 48 ? `${Math.round(n / 2.4) / 10} d` : `${n} h`);
const stamp = (v: string | null) => (v ? fmtDayTime(v) : '—');
/** Short date and time for table cells: "Dec 10, 1:00 PM". */
const short = (v: string | null) => (v ? new Date(v).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');

export function BillingSpeed() {
  const wide = useWide();
  const { session } = useStore();
  const token = session?.mode === 'live' ? session.token ?? null : null;
  const [period, setPeriod] = useState<SpeedPeriod>('this_month');
  const [r, setR] = useState<Report | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!token) return;
    billingSpeedApi.report(token, period).then((x) => { setR(x); setErr(null); }, (e) => setErr(e instanceof Error ? e.message : 'Could not load'));
  }, [token, period]);
  useEffect(load, [load]);

  const exportCsv = async (rows: 'loads' | 'blockers') => {
    try {
      const csv = await billingSpeedApi.csv(token!, period, rows);
      const name = `billing-speed-${period}-${rows}.csv`;
      if (!download(new TextEncoder().encode(csv), name, 'text/csv')) await Share.share({ message: csv, title: name });
    } catch (e) { setErr(e instanceof Error ? e.message : 'Export failed'); }
  };

  if (!token) return <Banner tone="amber" title="Needs the live server" body="Billing speed is worked out on the HaulBook server from your loads, scans and invoices." />;
  if (!r) return err ? <Banner tone="red" title="Billing speed didn't load" body={err} action="Try again" onAction={load} /> : <Muted>Loading…</Muted>;

  const tile = (label: string, value: string, sub?: string, tone?: string) => (
    <View style={[st.tile, { flexBasis: wide ? 0 : '45%' }]}>
      <Muted>{label}</Muted>
      <Body style={{ fontWeight: '800', fontSize: 20, color: tone ?? colors.ink }}>{value}</Body>
      {sub ? <Muted>{sub}</Muted> : null}
    </View>
  );
  const delta = r.thisMonth.medianDays !== null && r.lastMonth.medianDays !== null ? Math.round((r.thisMonth.medianDays - r.lastMonth.medianDays) * 10) / 10 : null;
  const maxH = Math.max(1, ...r.topBlockers.map((b) => b.hours));

  return (
    <View style={{ gap: 12 }}>
      {err ? <Banner tone="red" title="Not done" body={err} /> : null}
      <Muted>From delivery to the invoice going out, and what held each load up. Waiting on the driver and waiting on the office are counted apart.</Muted>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {tile('Median days to bill', days(r.thisMonth.medianDays), `Last month ${days(r.lastMonth.medianDays)}${delta !== null && delta !== 0 ? ` (${delta > 0 ? '+' : ''}${delta})` : ''}`, delta !== null && delta > 0 ? colors.red : undefined)}
        {tile('Billed same day', pct(r.thisMonth.sameDayPct), `Last month ${pct(r.lastMonth.sameDayPct)}`)}
        {tile('Clean load', days(r.clean.medianDays), `${r.clean.loads} loads · office ${hrs(r.clean.officeHours)}`)}
        {tile('Held load', days(r.held.medianDays), `${r.held.loads} loads · driver ${hrs(r.held.driverHours)} · office ${hrs(r.held.officeHours)}`)}
      </View>

      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10, justifyContent: 'space-between', alignItems: wide ? 'center' : 'stretch' }}>
        <Chips<SpeedPeriod> value={period} onChange={setPeriod} options={PERIODS} />
        <HStack gap={8}>
          <Button small variant="secondary" icon="download-outline" title="CSV: loads" onPress={() => exportCsv('loads')} />
          <Button small variant="secondary" icon="download-outline" title="CSV: blockers" onPress={() => exportCsv('blockers')} />
        </HStack>
      </View>

      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 12, alignItems: 'flex-start' }}>
        <View style={{ flex: 1, gap: 8, width: wide ? undefined : '100%' }}>
          <SectionTitle title="Top blockers by hours" />
          <Card style={{ gap: 10 }}>
            {r.topBlockers.length ? r.topBlockers.map((b) => (
              <View key={b.kind} style={{ gap: 4 }}>
                <HStack style={{ justifyContent: 'space-between' }}>
                  <Body style={{ fontWeight: '600', flex: 1 }}>{b.label}</Body>
                  <Muted>{hrs(b.hours)} · {b.loads} load{b.loads === 1 ? '' : 's'}{b.open ? ` · ${b.open} open` : ''}</Muted>
                </HStack>
                <View style={st.track}><View style={[st.bar, { width: `${Math.max(3, (b.hours / maxH) * 100)}%`, backgroundColor: b.waitingOn === 'driver' ? colors.amber : colors.accent }]} /></View>
                <Muted style={{ fontSize: 12 }}>Waiting on {b.waitingOn}</Muted>
              </View>
            )) : <Muted>Nothing held a load up in this period.</Muted>}
            {r.readyNotBilled ? <Muted>Ready, not billed yet: {hrs(r.readyNotBilled.hours)} across {r.readyNotBilled.loads} loads (office).</Muted> : null}
          </Card>
        </View>
        <View style={{ flex: 1, gap: 8, width: wide ? undefined : '100%' }}>
          <SectionTitle title="By broker" />
          <GroupList list={r.byBroker} />
          <SectionTitle title="By driver" />
          <GroupList list={r.byDriver} driver />
        </View>
      </View>

      <SectionTitle title={`Loads · ${r.current.loads}`} />
      {!r.loads.length ? <Empty icon="speedometer-outline" title="No delivered loads in this period" /> : wide ? (
        <Table<SpeedLoad>
          rows={r.loads}
          keyOf={(l) => l.loadId}
          onPress={(l) => setOpen(open === l.loadId ? null : l.loadId)}
          columns={[
            { key: 'load', title: 'Load', width: 92, render: (l) => `#${l.loadNumber}` },
            { key: 'broker', title: 'Broker · driver', flex: 1, render: (l) => <View><Body numberOfLines={1}>{l.broker || '—'}</Body><Muted numberOfLines={1}>{l.driver || 'No driver'}</Muted></View> },
            { key: 'del', title: 'Delivered', width: 112, render: (l) => short(l.deliveredAt) },
            { key: 'billed', title: 'Billed', width: 112, render: (l) => short(l.billedAt) },
            { key: 'days', title: 'Days', width: 56, align: 'right', render: (l) => (l.daysToBill === null ? 'open' : String(l.daysToBill)) },
            { key: 'held', title: 'Held up by', flex: 1.6, render: (l) => <Blockers l={l} expanded={open === l.loadId} /> },
          ]}
        />
      ) : (
        r.loads.map((l) => (
          <Card key={l.loadId} style={{ gap: 6 }} onPress={() => setOpen(open === l.loadId ? null : l.loadId)}>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Body style={{ fontWeight: '700' }}>#{l.loadNumber}</Body>
              {l.daysToBill === null ? <Pill label="Not billed" tone="amber" /> : <Pill label={l.sameDay ? 'Same day' : days(l.daysToBill)} tone={l.sameDay ? 'green' : l.held ? 'amber' : 'neutral'} />}
            </HStack>
            <Muted numberOfLines={1}>{[l.broker, l.driver].filter(Boolean).join(' · ')}</Muted>
            <Muted>Delivered {stamp(l.deliveredAt)}{l.billedAt ? ` · billed ${stamp(l.billedAt)}` : ''}</Muted>
            <Blockers l={l} expanded={open === l.loadId} />
          </Card>
        ))
      )}
    </View>
  );
}

function Blockers({ l, expanded }: { l: SpeedLoad; expanded: boolean }) {
  const list = l.blockers.filter((b) => b.hours > 0);
  if (!list.length) return <Muted>Nothing</Muted>;
  if (!expanded) return <Muted numberOfLines={2}>{list.map((b) => `${b.label} ${hrs(b.hours)}`).join(' · ')}</Muted>;
  return (
    <View style={{ gap: 4 }}>
      {list.map((b, i) => (
        <Muted key={i}>{b.label}: {hrs(b.hours)}, waiting on {b.waitingOn === 'driver' ? b.who : 'the office'} ({stamp(b.openedAt)} to {b.closedAt ? stamp(b.closedAt) : 'now'})</Muted>
      ))}
      <Muted>Paperwork in {stamp(l.paperworkCompleteAt)} · submitted {stamp(l.submittedAt)} · funded {stamp(l.fundedAt)} · paid {stamp(l.paidAt)}</Muted>
      <Pressable accessibilityRole="button" hitSlop={8} onPress={() => router.push(`/load/${l.loadId}`)}><Body style={{ color: colors.accentInk, fontWeight: '700' }}>Open load</Body></Pressable>
    </View>
  );
}

function GroupList({ list, driver }: { list: Report['byBroker']; driver?: boolean }) {
  if (!list.length) return <Card><Muted>None</Muted></Card>;
  return (
    <Card style={{ paddingVertical: 4 }}>
      {list.slice(0, 8).map((g, i) => (
        <View key={g.id} style={[{ paddingVertical: 8, gap: 2 }, i < Math.min(list.length, 8) - 1 && st.line]}>
          <HStack style={{ justifyContent: 'space-between' }}>
            <Body style={{ fontWeight: '600', flex: 1 }} numberOfLines={1}>{g.name}</Body>
            <Muted>{g.loads} load{g.loads === 1 ? '' : 's'}</Muted>
          </HStack>
          <Muted>Median {days(g.medianDays)} · {pct(g.sameDayPct)} same day</Muted>
          <Muted style={{ fontSize: 12 }}>{driver ? `Waiting on driver ${hrs(g.driverHours)}` : `Office ${hrs(g.officeHours)} · driver ${hrs(g.driverHours)}`}{g.topBlocker ? ` · most: ${g.topBlocker.label.toLowerCase()}` : ''}</Muted>
        </View>
      ))}
    </Card>
  );
}

const st = StyleSheet.create({
  tile: { flexGrow: 1, minWidth: 140, gap: 2, padding: 12, borderRadius: radius.md, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  track: { height: 8, borderRadius: 4, backgroundColor: colors.surfaceAlt, overflow: 'hidden' },
  bar: { height: 8, borderRadius: 4 },
  line: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
});
