import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { Banner, Body, Button, Card, Checkbox, H1, H2, HStack, Icon, Muted, Screen, SectionTitle } from '../components/ui';
import { buildInvoiceLines, sumLines } from '../lib/billing';
import { formatMoney, shortCity } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';

/** Confirm and submit one or more invoice packets to the factoring company. */
export default function SendPackets() {
  const { ids = '' } = useLocalSearchParams<{ ids: string }>();
  const { data, sendPackets } = useStore();
  const s = data.settings;
  const loads = ids.split(',').map((id) => data.loads.find((l) => l.id === id)).filter((l): l is NonNullable<typeof l> => !!l);
  const [reviewed, setReviewed] = useState<Set<string>>(new Set());
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState<{ count: number; total: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  if (!s) return null; // opened from a link: wait for the first load
  const totals = loads.map((l) => sumLines(buildInvoiceLines(l, data.accessorials)));
  const total = totals.reduce((a, b) => a + b, 0);
  const allReviewed = !s.requireApproval || loads.every((l) => reviewed.has(l.id));

  async function send() {
    setSending(true);
    setErr(null);
    try {
      await sendPackets(loads.map((l) => l.id), s.factorMethod);
      setDone({ count: loads.length, total });
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Sending failed');
    } finally {
      setSending(false);
    }
  }

  if (done) {
    return (
      <Screen scroll={false} contentStyle={{ alignItems: 'center', justifyContent: 'center' }} footer={<Button title="Done" variant="dark" onPress={() => router.dismissTo('/billing')} />}>
        <View style={{ width: 72, height: 72, borderRadius: 36, backgroundColor: colors.greenSoft, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="checkmark" size={38} color={colors.green} />
        </View>
        <H1 style={{ textAlign: 'center', marginTop: 12 }}>{formatMoney(done.total)} sent</H1>
        <Body style={{ textAlign: 'center', color: colors.ink2 }}>
          {done.count} {done.count === 1 ? 'packet' : 'packets'} sent to {s.factorName} by {s.factorMethod === 'ftp' ? 'FTP' : 'email'}.
        </Body>
        <Muted style={{ textAlign: 'center' }}>
          {s.integrations.quickbooks ? 'Invoices are syncing to QuickBooks.' : 'Connect QuickBooks in Settings to sync these automatically.'}
        </Muted>
      </Screen>
    );
  }

  return (
    <Screen
      footer={
        <>
          {!allReviewed ? <Muted style={{ textAlign: 'center' }}>Tick each packet once you've checked it.</Muted> : null}
          <Button title={`Send ${loads.length} · ${formatMoney(total)}`} icon="paper-plane" disabled={!allReviewed || !loads.length} loading={sending} onPress={send} />
        </>
      }
    >
      <H2>{loads.length} {loads.length === 1 ? 'packet' : 'packets'} to {s.factorName}</H2>
      <Muted>
        Each packet is one PDF: invoice, rate confirmation and signed POD.
        {s.factorMethod === 'email' ? ` Emailed to ${s.factorEmail || '(no address set)'}.` : ' Uploaded to the factor by FTP, with a CSV schedule.'}
      </Muted>

      <SectionTitle title={s.requireApproval ? 'Review each one' : 'Packets'} />
      {loads.map((l, i) => {
        const broker = data.brokers.find((b) => b.id === l.brokerId);
        const on = reviewed.has(l.id);
        return (
          <Card key={l.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            {s.requireApproval ? (
              <Checkbox label={`Reviewed #${l.loadNumber}`} checked={on} onPress={() => setReviewed((p) => { const n = new Set(p); on ? n.delete(l.id) : n.add(l.id); return n; })} />
            ) : null}
            <View style={{ flex: 1 }} >
              <HStack style={{ justifyContent: 'space-between' }}>
                <Body style={{ fontWeight: '700' }}>#{l.loadNumber}</Body>
                <Body style={{ fontWeight: '800' }}>{formatMoney(totals[i])}</Body>
              </HStack>
              <Muted>{broker?.name} · {shortCity(l.pickupCity)} → {shortCity(l.deliveryCity)}</Muted>
            </View>
            <Button small variant="secondary" title="Open" onPress={() => router.push(`/invoice/${l.id}`)} />
          </Card>
        );
      })}

      {s.factorMethod === 'ftp' && !s.integrations.factorFtp ? (
        <Banner tone="amber" title="FTP details missing" body="Add the FTP login your factor gave you in Settings." />
      ) : null}
      {s.factorMethod === 'email' && !s.factorEmail ? <Banner tone="amber" title="No factor email set" body="Add it in Settings before sending." /> : null}
      {err ? <Banner tone="red" title="Not sent" body={err} /> : null}
    </Screen>
  );
}
