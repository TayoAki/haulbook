import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { Linking, View } from 'react-native';
import { getApi } from '../api';
import { Banner, Body, Button, Card, HStack, Muted, Row, Screen, Segmented, SectionTitle, useWide } from '../components/ui';
import { addDays, fmtDay, formatMoneyShort, startOfWeek } from '../lib/format';
import { perMile } from '../lib/miles';
import type { MilesGroup, MilesReport } from '../types';

type Group = 'truck' | 'driver' | 'broker';
type Range = 'week' | '90d';

/** Revenue, loaded and empty miles and RPM by truck, driver or broker, with a CSV for the accountant. */
export default function Miles() {
  const params = useLocalSearchParams<{ from?: string }>();
  const wide = useWide();
  const [group, setGroup] = useState<Group>('truck');
  const [range, setRange] = useState<Range>('week');
  const [monday, setMonday] = useState(() => startOfWeek(params.from ? new Date(params.from) : new Date()));
  const [rep, setRep] = useState<MilesReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [csvBusy, setCsvBusy] = useState(false);

  const from = range === 'week' ? monday : addDays(new Date(), -90);
  const to = range === 'week' ? addDays(monday, 7) : addDays(new Date(), 1);
  const key = `${group}|${from.toISOString().slice(0, 10)}|${to.toISOString().slice(0, 10)}`;
  useEffect(() => {
    getApi().milesReport(from.toISOString(), to.toISOString(), group).then((r) => { setRep(r); setErr(null); }).catch((e) => setErr(e instanceof Error ? e.message : 'Could not load the report'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  async function csv() {
    setCsvBusy(true);
    try {
      await Linking.openURL((await getApi().milesCsv(from.toISOString(), to.toISOString(), group)).url);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not build the CSV');
    } finally {
      setCsvBusy(false);
    }
  }

  const line = (g: Omit<MilesGroup, 'key' | 'label'>) =>
    `${g.loadedMiles.toLocaleString()} loaded · ${g.emptyMiles.toLocaleString()} empty${g.emptyPct !== null ? ` (${g.emptyPct}%)` : ''} · ${perMile(g.rpm)} · ${perMile(g.allInRpm)} all-in`;

  return (
    <Screen>
      <Segmented<Range> value={range} onChange={setRange} options={[{ value: 'week', label: 'Week' }, { value: '90d', label: 'Last 90 days' }]} />
      {range === 'week' ? (
        <HStack style={{ justifyContent: 'space-between' }}>
          <Button small variant="ghost" title="Last week" icon="chevron-back" onPress={() => setMonday(addDays(monday, -7))} />
          <Body style={{ fontWeight: '700' }}>{fmtDay(monday)} – {fmtDay(addDays(monday, 6))}</Body>
          <Button small variant="ghost" title="Next" onPress={() => setMonday(addDays(monday, 7))} />
        </HStack>
      ) : null}
      <Segmented<Group> value={group} onChange={setGroup} options={[{ value: 'truck', label: 'By truck' }, { value: 'driver', label: 'By driver' }, { value: 'broker', label: 'By broker' }]} />
      {err ? <Banner tone="red" title={err} /> : null}

      {rep ? (
        <>
          <Card style={{ gap: 4 }}>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Body style={{ fontWeight: '800' }}>{formatMoneyShort(rep.total.revenue)}</Body>
              <Muted>{rep.total.loads} loads</Muted>
            </HStack>
            <Muted>{line(rep.total)}</Muted>
            {rep.total.missingMiles ? <Muted>{rep.total.missingMiles} without miles: left out of RPM.</Muted> : null}
            {rep.total.excluded ? <Muted>{rep.total.excluded} TONU left out.</Muted> : null}
          </Card>
          <SectionTitle title={group === 'truck' ? 'Trucks' : group === 'driver' ? 'Drivers' : 'Brokers'} />
          <Card style={{ paddingVertical: 0 }}>
            {rep.groups.length ? rep.groups.map((g, i) => (
              <Row key={g.key || 'none'} label={g.label} sub={line(g)} value={wide ? formatMoneyShort(g.revenue) : undefined} last={i === rep.groups.length - 1} />
            )) : <Row label="No loads picked up in this range" last />}
          </Card>
          {!wide && rep.groups.length ? <Muted>Revenue per row: {rep.groups.map((g) => `${g.label} ${formatMoneyShort(g.revenue)}`).join(' · ')}</Muted> : null}
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
            <Button small variant="secondary" title="Download CSV" icon="download-outline" loading={csvBusy} onPress={csv} />
            <Button small variant="ghost" title="Back to loads" onPress={() => router.back()} />
          </View>
          <Muted>Loads by pickup date. RPM is the rate over loaded miles; all-in adds approved extras (not fuel or lumper) and counts empty miles.</Muted>
        </>
      ) : !err ? <Muted>Loading…</Muted> : null}
    </Screen>
  );
}
