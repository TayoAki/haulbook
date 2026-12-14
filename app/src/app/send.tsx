import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Linking, View } from 'react-native';
import type { PacketExport } from '../api';
import { Banner, Body, Button, Card, Checkbox, Field, H1, H2, HStack, Icon, Muted, Screen, SectionTitle } from '../components/ui';
import { buildInvoiceLines, sumLines } from '../lib/billing';
import { formatMoney, shortCity } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';

/**
 * Hand one or more invoice packets to the factor (or the broker, when billing direct).
 *  - export (RTS Pro and most factors): download one PDF + CSV, upload in their portal, then record the schedule number.
 *  - email / ftp: HaulBook sends them.
 */
export default function SendPackets() {
  const { ids = '' } = useLocalSearchParams<{ ids: string }>();
  const { data, sendPackets, exportPackets, markSubmitted } = useStore();
  const s = data.settings;
  const loads = ids.split(',').map((id) => data.loads.find((l) => l.id === id)).filter((l): l is NonNullable<typeof l> => !!l);
  const [reviewed, setReviewed] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ count: number; total: number } | null>(null);
  const [exported, setExported] = useState<PacketExport | null>(null);
  const [reference, setReference] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  if (!s) return null; // opened from a link: wait for the first load
  // A factoring carrier can bill some brokers directly (the broker's "Bill this broker directly"): those go by email first.
  const billsDirect = (l: (typeof loads)[number]) => s.billingMode === 'direct' || !!data.brokers.find((b) => b.id === l.brokerId)?.billDirect;
  const directLoads = loads.filter(billsDirect);
  const factorLoads = loads.filter((l) => !billsDirect(l));
  const direct = factorLoads.length === 0;
  const mixed = directLoads.length > 0 && factorLoads.length > 0;
  const method = direct ? 'email' : s.factorMethod ?? 'export';
  const to = direct ? 'the brokers' : s.factorName || 'your factor';
  const totals = loads.map((l) => sumLines(buildInvoiceLines(l, data.accessorials)));
  const total = totals.reduce((a, b) => a + b, 0);
  const allReviewed = !s.requireApproval || loads.every((l) => reviewed.has(l.id));
  const qbLine = s.integrations.quickbooks
    ? s.quickbooksAutoSync === false ? 'QuickBooks auto-sync is off. Sync each invoice from Billing.' : 'Invoices are syncing to QuickBooks.'
    : 'QuickBooks is optional. Connect it in Settings to sync invoices automatically.';

  async function go() {
    setBusy(true);
    setErr(null);
    try {
      if (mixed) await sendPackets(directLoads.map((l) => l.id), 'email');
      const rest = mixed ? factorLoads : loads;
      if (method === 'export') setExported(await exportPackets(rest.map((l) => l.id)));
      else {
        await sendPackets(rest.map((l) => l.id), method);
        setDone({ count: loads.length, total });
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  async function recordSubmitted() {
    if (!exported) return;
    setBusy(true);
    setErr(null);
    try {
      await markSubmitted(exported.invoices.map((i) => i.id), reference.trim() || undefined);
      setSubmitted(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not record it');
    } finally {
      setBusy(false);
    }
  }

  if (exported) {
    return (
      <Screen footer={<Button title={submitted ? 'Done' : 'Upload later'} variant={submitted ? 'dark' : 'secondary'} onPress={() => router.dismissTo('/billing')} />}>
        <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: colors.greenSoft, alignItems: 'center', justifyContent: 'center', alignSelf: 'center' }}>
          <Icon name="download" size={32} color={colors.green} />
        </View>
        <H1 style={{ textAlign: 'center' }}>{exported.count} {exported.count === 1 ? 'packet' : 'packets'} exported · {formatMoney(exported.total)}</H1>
        <Muted style={{ textAlign: 'center' }}>{qbLine}</Muted>

        <SectionTitle title={`1. Download`} />
        {exported.pdfUrl ? (
          <HStack gap={8}>
            <Button small title="Packets PDF" icon="document-text-outline" onPress={() => Linking.openURL(exported.pdfUrl)} />
            <Button small variant="secondary" title="Schedule CSV" icon="list-outline" onPress={() => Linking.openURL(exported.csvUrl)} />
          </HStack>
        ) : (
          <Muted>The offline demo has no server to build the files. In the live app the PDF and CSV download here.</Muted>
        )}

        <SectionTitle title={`2. Upload in ${to}'s portal`} />
        <Muted>Each load's pages are in order: invoice, rate confirmation, signed POD, then receipts.</Muted>

        <SectionTitle title="3. Record the submission" />
        {submitted ? (
          <Banner tone="green" icon="checkmark-circle" title="Submitted" body={`Billing now shows these as submitted to ${to}. Mark them funded when the advance lands.`} />
        ) : (
          <Card style={{ gap: 10 }}>
            <Field label={`${to} schedule or batch number (optional)`} value={reference} onChangeText={setReference} placeholder="e.g. 4471" />
            <Button title="I uploaded them" icon="checkmark" loading={busy} onPress={recordSubmitted} />
          </Card>
        )}
        {err ? <Banner tone="red" title="Not saved" body={err} /> : null}
      </Screen>
    );
  }

  if (done) {
    return (
      <Screen scroll={false} contentStyle={{ alignItems: 'center', justifyContent: 'center' }} footer={<Button title="Done" variant="dark" onPress={() => router.dismissTo('/billing')} />}>
        <View style={{ width: 72, height: 72, borderRadius: 36, backgroundColor: colors.greenSoft, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="checkmark" size={38} color={colors.green} />
        </View>
        <H1 style={{ textAlign: 'center', marginTop: 12 }}>{formatMoney(done.total)} sent</H1>
        <Body style={{ textAlign: 'center', color: colors.ink2 }}>
          {mixed
            ? `${directLoads.length} emailed to the ${directLoads.length === 1 ? 'broker' : 'brokers'} you bill directly, ${factorLoads.length} sent to ${to} by ${method === 'ftp' ? 'FTP' : 'email'}.`
            : `${done.count} ${done.count === 1 ? 'packet' : 'packets'} sent to ${to} by ${method === 'ftp' ? 'FTP' : 'email'}.`}
        </Body>
        <Muted style={{ textAlign: 'center' }}>{qbLine}</Muted>
      </Screen>
    );
  }

  return (
    <Screen
      footer={
        <>
          {!allReviewed ? <Muted style={{ textAlign: 'center' }}>Tick each packet once you've checked it.</Muted> : null}
          <Button
            title={`${method === 'export' ? 'Export' : 'Send'} ${loads.length} · ${formatMoney(total)}`}
            icon={method === 'export' ? 'download-outline' : 'paper-plane'}
            disabled={!allReviewed || !loads.length}
            loading={busy}
            onPress={go}
          />
        </>
      }
    >
      <H2>{mixed ? `${loads.length} packets: ${directLoads.length} to brokers, ${factorLoads.length} to ${to}` : `${loads.length} ${loads.length === 1 ? 'packet' : 'packets'} for ${to}`}</H2>
      <Muted>
        Each packet is one PDF: invoice, rate confirmation and signed POD.
        {method === 'export'
          ? ` You'll get one PDF for the batch and a CSV schedule to upload in ${to}'s portal.`
          : method === 'email'
            ? direct ? ' Each broker gets an email with their invoices.' : ` Emailed to ${s.factorEmail || '(no address set)'}.`
            : ` Uploaded to ${to} by FTP, with a CSV schedule.`}
      </Muted>
      {mixed ? <Muted style={{ fontWeight: '600' }}>{`${directLoads.length} of these ${directLoads.length === 1 ? 'goes' : 'go'} straight to the broker by email, because you bill ${[...new Set(directLoads.map((l) => data.brokers.find((b) => b.id === l.brokerId)?.name).filter(Boolean))].join(' and ')} directly. The other ${factorLoads.length} ${factorLoads.length === 1 ? 'goes' : 'go'} to ${s.factorName || 'your factor'}.`}</Muted> : null}

      <SectionTitle title={s.requireApproval ? 'Review each one' : 'Packets'} />
      {loads.map((l, i) => {
        const broker = data.brokers.find((b) => b.id === l.brokerId);
        const on = reviewed.has(l.id);
        return (
          <Card key={l.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            {s.requireApproval ? (
              <Checkbox label={`Reviewed #${l.loadNumber}`} checked={on} onPress={() => setReviewed((p) => { const n = new Set(p); on ? n.delete(l.id) : n.add(l.id); return n; })} />
            ) : null}
            <View style={{ flex: 1 }}>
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

      {!direct && method === 'ftp' && !s.integrations.factorFtp ? (
        <Banner tone="amber" title="FTP details missing" body="Add the FTP login your factor gave you in Settings." />
      ) : null}
      {!direct && method === 'email' && !s.factorEmail ? <Banner tone="amber" title="No factor email set" body="Add it in Settings before sending." /> : null}
      {err ? <Banner tone="red" title="Not done" body={err} /> : null}
    </Screen>
  );
}
