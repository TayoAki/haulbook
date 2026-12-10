import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { LoadCard } from '../../components/domain';
import { Body, Button, Card, Checkbox, Empty, H1, HStack, Muted, Pill, Screen, Segmented, SectionTitle } from '../../components/ui';
import { buildInvoiceLines, sumLines } from '../../lib/billing';
import { fmtDay, formatMoney, shortCity } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';

type Tab = 'ready' | 'missing' | 'sent';

export default function Billing() {
  const params = useLocalSearchParams<{ tab?: Tab }>();
  const { data, readinessOf, markPaid } = useStore();
  const [tab, setTab] = useState<Tab>(params.tab ?? 'ready');
  useEffect(() => {
    if (params.tab) setTab(params.tab);
  }, [params.tab]);

  const delivered = data.loads.filter((l) => l.status === 'delivered');
  const ready = delivered.filter((l) => readinessOf(l).ready);
  const notReady = delivered.filter((l) => !readinessOf(l).ready);
  const sent = data.invoices.filter((i) => i.status !== 'draft').sort((a, b) => (b.sentAt ?? '').localeCompare(a.sentAt ?? ''));

  const totals = useMemo(
    () => Object.fromEntries(ready.map((l) => [l.id, sumLines(buildInvoiceLines(l, data.accessorials))])),
    [ready, data.accessorials],
  );
  const [picked, setPicked] = useState<Set<string>>(new Set());
  useEffect(() => setPicked(new Set(ready.map((l) => l.id))), [ready.length]);
  const pickedTotal = [...picked].reduce((s, id) => s + (totals[id] ?? 0), 0);
  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });

  const footer =
    tab === 'ready' && ready.length ? (
      <Button
        title={picked.size ? `Send ${picked.size} ${picked.size === 1 ? 'packet' : 'packets'} · ${formatMoney(pickedTotal)}` : 'Select packets to send'}
        icon="paper-plane"
        disabled={!picked.size}
        onPress={() => router.push({ pathname: '/send', params: { ids: [...picked].join(',') } })}
      />
    ) : undefined;

  return (
    <Screen safeTop footer={footer}>
      <H1 style={{ marginTop: 4 }}>Billing</H1>
      <Segmented<Tab>
        value={tab}
        onChange={setTab}
        options={[
          { value: 'ready', label: 'Ready', count: ready.length },
          { value: 'missing', label: 'Needs work', count: notReady.length },
          { value: 'sent', label: 'Sent', count: sent.length },
        ]}
      />

      {tab === 'ready' ? (
        ready.length ? (
          <>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Muted>Rate con, signed POD and extras are all in.</Muted>
              <Pressable onPress={() => setPicked(picked.size === ready.length ? new Set() : new Set(ready.map((l) => l.id)))} hitSlop={8}>
                <Body style={{ color: colors.accent, fontWeight: '700' }}>{picked.size === ready.length ? 'Clear' : 'Select all'}</Body>
              </Pressable>
            </HStack>
            {ready.map((l) => {
              const broker = data.brokers.find((b) => b.id === l.brokerId);
              const extras = totals[l.id] - l.rate;
              return (
                <Card key={l.id} style={st.readyCard}>
                  <Checkbox checked={picked.has(l.id)} onPress={() => toggle(l.id)} />
                  <Pressable style={{ flex: 1 }} onPress={() => router.push(`/invoice/${l.id}`)}>
                    <HStack style={{ justifyContent: 'space-between' }}>
                      <Body style={{ fontWeight: '700' }}>#{l.loadNumber}</Body>
                      <Body style={{ fontWeight: '800' }}>{formatMoney(totals[l.id])}</Body>
                    </HStack>
                    <Muted>{shortCity(l.pickupCity)} → {shortCity(l.deliveryCity)}</Muted>
                    <HStack style={{ justifyContent: 'space-between', marginTop: 4 }}>
                      <Muted>{broker?.name}</Muted>
                      {extras > 0 ? <Pill label={`+${formatMoney(extras)} extras`} tone="blue" /> : null}
                    </HStack>
                  </Pressable>
                </Card>
              );
            })}
          </>
        ) : (
          <Empty icon="checkmark-done-outline" title="Nothing ready yet" body="Loads land here once they're delivered with a rate con, a signed POD and no extras left to review." />
        )
      ) : null}

      {tab === 'missing' ? (
        notReady.length ? (
          notReady.map((l) => <LoadCard key={l.id} load={l} onPress={() => router.push(`/load/${l.id}`)} />)
        ) : (
          <Empty icon="sparkles-outline" title="No gaps" body="Every delivered load has its paperwork." />
        )
      ) : null}

      {tab === 'sent' ? (
        <>
          <SectionTitle title={`Sent to ${data.settings.factorName}`} />
          {sent.length ? (
            sent.map((inv) => {
              const load = data.loads.find((l) => l.id === inv.loadId);
              return (
                <Card key={inv.id} onPress={() => load && router.push(`/invoice/${load.id}`)}>
                  <HStack style={{ justifyContent: 'space-between' }}>
                    <Body style={{ fontWeight: '700' }}>{inv.number} · #{load?.loadNumber}</Body>
                    <Body style={{ fontWeight: '800' }}>{formatMoney(inv.total)}</Body>
                  </HStack>
                  <Muted>Sent {inv.sentAt ? fmtDay(inv.sentAt) : ''} by {inv.sentVia === 'ftp' ? 'FTP' : 'email'}</Muted>
                  <HStack gap={6} style={{ marginTop: 8, flexWrap: 'wrap' }}>
                    <Pill label={inv.status === 'paid' ? 'Paid' : 'Awaiting payment'} tone={inv.status === 'paid' ? 'green' : 'amber'} />
                    <Pill label={inv.quickbooks === 'synced' ? 'In QuickBooks' : inv.quickbooks === 'pending' ? 'QuickBooks syncing' : 'Not in QuickBooks'} tone="neutral" />
                    {inv.status === 'sent' ? (
                      <Pressable onPress={() => markPaid(inv.id)} hitSlop={8} style={{ marginLeft: 'auto' }}>
                        <Body style={{ color: colors.accent, fontWeight: '700' }}>Mark paid</Body>
                      </Pressable>
                    ) : null}
                  </HStack>
                </Card>
              );
            })
          ) : (
            <Empty icon="paper-plane-outline" title="Nothing sent yet" />
          )}
        </>
      ) : null}
    </Screen>
  );
}

const st = StyleSheet.create({
  readyCard: { flexDirection: 'row', alignItems: 'center', gap: 14 },
});
