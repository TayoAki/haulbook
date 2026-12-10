import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { InvoiceLines } from '../../components/domain';
import { Banner, Body, Button, Card, Empty, H2, HStack, Icon, Muted, PaperThumb, Pill, Screen, SectionTitle } from '../../components/ui';
import { buildInvoiceLines, sumLines } from '../../lib/billing';
import { fmtDay, shortCity } from '../../lib/format';
import { packetHtml, previewPacket } from '../../lib/packet';
import { getApi } from '../../api';
import * as WebBrowser from 'expo-web-browser';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';

export default function InvoicePacket() {
  const { loadId } = useLocalSearchParams<{ loadId: string }>();
  const { data, load: getLoad, readinessOf, markPaid } = useStore();
  const [previewing, setPreviewing] = useState(false);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const load = getLoad(loadId);
  if (!data.settings) return null; // opened from a link: wait for the first load
  if (!load) return <Screen><Empty icon="alert-circle-outline" title="Load not found" /></Screen>;

  const existing = data.invoices.find((i) => i.loadId === load.id && i.status !== 'draft');
  const lines = existing?.lines ?? buildInvoiceLines(load, data.accessorials);
  const total = existing?.total ?? sumLines(lines);
  const number = existing?.number ?? 'Draft';
  const broker = data.brokers.find((b) => b.id === load.brokerId);
  const r = readinessOf(load);
  const docs = data.documents.filter((d) => d.loadId === load.id);
  const rateCon = docs.find((d) => d.type === 'rate_con');
  const pod = docs.find((d) => d.type === 'pod');

  // Checks the backend AI runs before billing; the result is shown here.
  const checks = [
    { ok: !!rateCon, label: 'Rate confirmation attached' },
    { ok: !!pod, label: 'Proof of delivery attached' },
    { ok: !!pod?.check?.legible, label: 'POD is readable', pending: pod && !pod.check },
    { ok: !!pod?.check?.signed, label: 'POD is signed by the receiver', pending: pod && !pod.check, note: pod?.check?.note },
    { ok: !!load.pickupNumber, label: 'Pickup number on file' },
    { ok: r.pendingExtras === 0, label: 'Extra charges reviewed' },
  ];
  const sent = !!existing;

  async function preview() {
    setPreviewing(true);
    try {
      // Live: the server builds the real PDF from the stored scans. Offline: build a preview on the phone.
      const url = await getApi().packetUrl(load!.id);
      if (url) await WebBrowser.openBrowserAsync(url);
      else await previewPacket(packetHtml(load!, { number, lines, total }, data));
    } catch (e) {
      setPreviewErr(e instanceof Error ? e.message : 'Could not build the PDF');
    } finally {
      setPreviewing(false);
    }
  }

  return (
    <Screen
      footer={
        sent ? (
          existing!.status === 'sent' ? <Button title="Mark as paid" icon="cash-outline" variant="dark" onPress={() => markPaid(existing!.id)} /> : undefined
        ) : (
          <Button
            title={`Send to ${data.settings.factorName}`}
            icon="paper-plane"
            disabled={!r.ready}
            onPress={() => router.push({ pathname: '/send', params: { ids: load.id } })}
          />
        )
      }
    >
      <Stack.Screen options={{ title: sent ? number : 'Invoice packet' }} />
      {sent ? (
        <Banner
          tone={existing!.status === 'paid' ? 'green' : 'blue'}
          icon={existing!.status === 'paid' ? 'checkmark-circle' : 'paper-plane'}
          title={existing!.status === 'paid' ? 'Paid' : `Sent to ${data.settings.factorName}`}
          body={`${existing!.sentAt ? fmtDay(existing!.sentAt) : ''} by ${existing!.sentVia === 'ftp' ? 'FTP' : 'email'} · ${existing!.quickbooks === 'synced' ? 'In QuickBooks' : 'Not in QuickBooks yet'}`}
        />
      ) : !r.ready ? (
        <Banner tone="red" title="Not ready to send" body={r.blockers.join(' · ')} action="Fix" onAction={() => router.push(`/load/${load.id}`)} />
      ) : null}

      <Card style={{ gap: 4 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Muted>Invoice</Muted>
          <Pill label={number} tone={sent ? 'neutral' : 'amber'} />
        </HStack>
        <H2>{broker?.name}</H2>
        <Muted>{broker?.email}</Muted>
        <Muted>Load #{load.loadNumber} · {shortCity(load.pickupCity)} → {shortCity(load.deliveryCity)}</Muted>
        <View style={{ height: 6 }} />
        <InvoiceLines lines={lines} />
      </Card>

      <SectionTitle title="In the packet · one PDF" action={previewing ? 'Opening…' : 'Preview PDF'} onAction={preview} />
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10, paddingVertical: 4 }}>
        <View style={{ width: 96, height: 124, backgroundColor: colors.navy, borderRadius: 4, padding: 8, justifyContent: 'space-between' }}>
          <Body style={{ color: '#fff', fontWeight: '800', fontSize: 11 }}>INVOICE</Body>
          <Body style={{ color: '#fff', fontWeight: '800', fontSize: 13 }}>${Math.round(total).toLocaleString()}</Body>
        </View>
        {rateCon?.pages.map((p, i) => <PaperThumb key={`rc${i}`} page={p} width={96} label="Rate con" />)}
        {pod?.pages.map((p, i) => <PaperThumb key={`pod${i}`} page={p} width={96} label={`POD ${pod.pages.length > 1 ? i + 1 : ''}`} />)}
        {!rateCon || !pod ? (
          <View style={{ width: 96, height: 124, borderRadius: 4, borderWidth: 1.5, borderStyle: 'dashed', borderColor: colors.red, alignItems: 'center', justifyContent: 'center', padding: 6 }}>
            <Icon name="add" color={colors.red} />
            <Muted style={{ color: colors.red, textAlign: 'center', fontSize: 11 }}>{!rateCon ? 'Rate con missing' : 'POD missing'}</Muted>
          </View>
        ) : null}
      </ScrollView>

      {previewErr ? <Banner tone="red" title={previewErr} /> : null}
      <SectionTitle title="Checks before billing" />
      <Card style={{ gap: 10 }}>
        {checks.map((c) => (
          <HStack key={c.label} gap={10} style={{ alignItems: 'flex-start' }}>
            <Icon name={c.pending ? 'ellipse-outline' : c.ok ? 'checkmark-circle' : 'close-circle'} size={18} color={c.pending ? colors.ink3 : c.ok ? colors.green : colors.red} />
            <View style={{ flex: 1 }}>
              <Body>{c.label}</Body>
              {!c.ok && c.note ? <Muted style={{ color: colors.red }}>{c.note}</Muted> : null}
            </View>
          </HStack>
        ))}
      </Card>
      <Muted>Readable and signed checks come from the AI review of the POD scan.</Muted>
    </Screen>
  );
}
