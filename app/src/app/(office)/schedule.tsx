import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { getApi } from '../../api';
import { Pressable, View } from 'react-native';
import { LoadCard, StatusPill, WeekStrip } from '../../components/domain';
import { Table } from '../../components/Table';
import { AdminPage, Body, Button, Empty, H1, HStack, Icon, Muted, Pill, Screen, Segmented, SectionTitle, useWide } from '../../components/ui';
import { addDays, fmtDay, fmtDayTime, formatMoney, formatMoneyShort, sameDay, shortCity, startOfWeek } from '../../lib/format';
import { milesSummary, perMile } from '../../lib/miles';
import type { Load } from '../../types';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';

type View_ = 'day' | 'week' | 'all';

export default function Schedule() {
  const { data, readinessOf } = useStore();
  const wide = useWide();
  const [anchor, setAnchor] = useState(new Date());
  const [selected, setSelected] = useState(new Date());
  const [mode, setMode] = useState<View_>('day');
  const [older, setOlder] = useState<Load[]>([]);
  const [olderTotal, setOlderTotal] = useState<number | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);

  const monday = startOfWeek(anchor);
  const sunday = addDays(monday, 6);
  const inWeek = useMemo(
    () =>
      data.loads.filter((l) => {
        const p = new Date(l.pickupAt);
        const d = new Date(l.deliveryAt);
        return d >= monday && p <= addDays(sunday, 1);
      }),
    [data.loads, anchor],
  );
  const booked = inWeek.reduce((s, l) => s + l.rate, 0);
  // The week's miles and rate per mile (pickups this week; TONU left out).
  const week = milesSummary(inWeek.filter((l) => new Date(l.pickupAt) >= monday && new Date(l.pickupAt) < addDays(sunday, 1)), data.accessorials);
  const onDay = inWeek.filter((l) => sameDay(l.pickupAt, selected) || sameDay(l.deliveryAt, selected));

  const shift = (n: number) => {
    const a = addDays(anchor, n * 7);
    setAnchor(a);
    setSelected(startOfWeek(a));
  };

  const grid = (items: Load[]) =>
    wide ? (
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
        {items.map((l) => <View key={l.id} style={{ width: '49%', minWidth: 320, flexGrow: 1 }}><LoadCard load={l} onPress={() => router.push(`/load/${l.id}`)} /></View>)}
      </View>
    ) : (
      items.map((l) => <LoadCard key={l.id} load={l} onPress={() => router.push(`/load/${l.id}`)} />)
    );

  const table = (
    <Table<Load>
      rows={[...data.loads].sort((a, b) => b.pickupAt.localeCompare(a.pickupAt))}
      keyOf={(l) => l.id}
      onPress={(l) => router.push(`/load/${l.id}`)}
      columns={[
        { key: 'no', title: 'Load', width: 120, render: (l) => <Body style={{ fontWeight: '700' }}>#{l.loadNumber}</Body> },
        { key: 'status', title: 'Status', width: 120, render: (l) => <StatusPill status={l.status} /> },
        { key: 'route', title: 'Route', flex: 1.7, render: (l) => `${shortCity(l.pickupCity)} → ${shortCity(l.deliveryCity)}` },
        { key: 'pu', title: 'Pickup', flex: 1.3, render: (l) => fmtDayTime(l.pickupAt) },
        { key: 'driver', title: 'Driver', flex: 1.2, render: (l) => data.drivers.find((d) => d.id === l.driverId)?.name ?? <Pill label="No driver" tone="red" /> },
        { key: 'broker', title: 'Broker', flex: 1.2, render: (l) => data.brokers.find((b) => b.id === l.brokerId)?.name ?? '—' },
        { key: 'paper', title: 'Billing', flex: 1.3, render: (l) => (l.status === 'delivered' ? (readinessOf(l).ready ? <Pill label="Ready" tone="green" /> : <Pill label={readinessOf(l).blockers[0] ?? 'Needs work'} tone="red" />) : <Muted>—</Muted>) },
        { key: 'rate', title: 'Rate', width: 110, align: 'right', render: (l) => formatMoney(l.rate) },
      ]}
    />
  );

  const Wrap = ({ children }: { children: React.ReactNode }) =>
    wide ? (
      <AdminPage title="Loads" sub={`${inWeek.length} loads this week · ${formatMoneyShort(booked)} booked`} actions={<><Button small variant="secondary" title="Dispatch board" icon="grid-outline" onPress={() => router.push('/dispatch')} /><Button small title="Book a load" icon="add" onPress={() => router.push('/load/new')} /></>}>{children}</AdminPage>
    ) : (
      <Screen safeTop>
        <HStack style={{ justifyContent: 'space-between', marginTop: 4 }}>
          <H1>Loads</H1>
          <Pressable accessibilityRole="button" onPress={() => router.push('/load/new')} hitSlop={8}>
            <HStack gap={4}>
              <Icon name="add-circle" size={22} color={colors.accent} />
              <Body style={{ color: colors.accentInk, fontWeight: '700' }}>Book</Body>
            </HStack>
          </Pressable>
        </HStack>
        <Button small variant="secondary" title="Dispatch board" icon="grid-outline" onPress={() => router.push('/dispatch')} style={{ alignSelf: 'flex-start' }} />
        {children}
      </Screen>
    );

  // The app keeps the latest 500 loads; older ones load from the server a page at a time.
  const showOlder = async () => {
    setOlderBusy(true);
    try {
      const r = await getApi().loadHistory(data.loads.length + older.length, 100);
      setOlder((o) => [...o, ...r.loads]);
      setOlderTotal(r.total);
    } finally {
      setOlderBusy(false);
    }
  };
  const moreOnServer = olderTotal === null ? data.loads.length >= 500 : data.loads.length + older.length < olderTotal;

  return (
    // eslint-disable-next-line react-hooks/static-components -- the page frame depends on the screen width; hoisting it is a follow-up
    <Wrap>

      <HStack style={{ justifyContent: 'space-between' }}>
        <Pressable accessibilityRole="button" onPress={() => shift(-1)} hitSlop={10}><Icon name="chevron-back" color={colors.ink2} /></Pressable>
        <View style={{ alignItems: 'center' }}>
          <Body style={{ fontWeight: '700' }}>{fmtDay(monday)} – {fmtDay(sunday)}</Body>
          <Muted>{inWeek.length} loads booked · {formatMoneyShort(booked)}</Muted>
        </View>
        <Pressable accessibilityRole="button" onPress={() => shift(1)} hitSlop={10}><Icon name="chevron-forward" color={colors.ink2} /></Pressable>
      </HStack>

      {week.loadedMiles ? (
        <Pressable accessibilityRole="button" onPress={() => router.push({ pathname: '/miles', params: { from: monday.toISOString() } })} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          {[
            formatMoneyShort(week.revenue),
            `${week.loadedMiles.toLocaleString()} loaded mi`,
            `${week.emptyMiles.toLocaleString()} empty`,
            week.emptyPct !== null ? `${week.emptyPct}% empty` : null,
            `${perMile(week.rpm)}`,
          ].filter(Boolean).map((t) => <Pill key={t as string} label={t as string} />)}
          <Muted style={{ color: colors.accentInk, fontWeight: '700' }}>By truck and driver</Muted>
        </Pressable>
      ) : null}

      <Segmented<View_>
        value={mode}
        onChange={setMode}
        options={[
          { value: 'day', label: 'By day' },
          { value: 'week', label: 'Whole week' },
          { value: 'all', label: 'All loads' },
        ]}
      />

      {mode === 'day' ? (
        <>
          <WeekStrip anchor={anchor} selected={selected} onSelect={setSelected} loads={inWeek} />
          <SectionTitle title={selected.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })} />
          {onDay.length ? (
            grid(onDay)
          ) : (
            <Empty icon="calendar-clear-outline" title="No pickups or deliveries" body="Pick another day or book a load." />
          )}
        </>
      ) : null}

      {mode === 'week'
        ? Array.from({ length: 7 }, (_, i) => addDays(monday, i)).map((d) => {
            const list = inWeek.filter((l) => sameDay(l.pickupAt, d));
            return (
              <View key={d.toISOString()} style={{ gap: 10 }}>
                <SectionTitle title={`${d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })} · ${list.length} pickups`} />
                {grid(list)}
              </View>
            );
          })
        : null}

      {mode === 'all'
        ? wide
          ? table
          : [...data.loads]
              .sort((a, b) => b.pickupAt.localeCompare(a.pickupAt))
              .map((l) => <LoadCard key={l.id} load={l} onPress={() => router.push(`/load/${l.id}`)} />)
        : null}
      {mode === 'all' && older.length ? (
        <>
          <SectionTitle title={`Older loads · ${older.length}`} />
          {older.map((l) => (
            <HStack key={l.id} style={{ justifyContent: 'space-between', paddingVertical: 6 }}>
              <View><Body style={{ fontWeight: '600' }}>#{l.loadNumber} · {shortCity(l.pickupCity)} → {shortCity(l.deliveryCity)}</Body><Muted>{fmtDay(l.pickupAt)} · {formatMoney(l.rate)}</Muted></View>
              <StatusPill status={l.status} />
            </HStack>
          ))}
        </>
      ) : null}
      {mode === 'all' && moreOnServer ? <Button small variant="secondary" title="Show older loads" loading={olderBusy} onPress={showOlder} style={{ alignSelf: 'flex-start' }} /> : null}
    </Wrap>
  );
}
