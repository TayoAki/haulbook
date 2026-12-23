import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { BillingPaperwork } from '../../components/BillingPaperwork';
import { InvoiceFollowUp } from '../../components/InvoiceFollowUp';
import { InvoiceLines } from '../../components/domain';
import { Banner, Body, Button, Card, Empty, Field, H2, HStack, Icon, Muted, PaperThumb, Pill, Screen, SectionTitle } from '../../components/ui';
import { buildInvoiceLines, sumLines } from '../../lib/billing';
import { fmtDay, formatMoney, shortCity } from '../../lib/format';
import { packetHtml, previewPacket } from '../../lib/packet';
import { packetChecks } from '../../lib/billingDocs';
import { getApi } from '../../api';
import * as WebBrowser from 'expo-web-browser';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';

export default function InvoicePacket() {
  const { loadId } = useLocalSearchParams<{ loadId: string }>();
  const { data, load: getLoad, readinessOf, markPaid, unmarkPaid } = useStore();
  const [previewing, setPreviewing] = useState(false);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [paying, setPaying] = useState<{ amount: string; note: string } | null>(null);
  const [payErr, setPayErr] = useState<string | null>(null);
  const [undoAsk, setUndoAsk] = useState(false);
  const load = getLoad(loadId);
  if (!data.settings) return null; // opened from a link: wait for the first load
  if (!load) return <Screen><Empty icon="alert-circle-outline" title="Load not found" /></Screen>;

  const existing = data.invoices.find((i) => i.loadId === load.id && i.status !== 'draft' && i.status !== 'void');
  const voided = data.invoices.filter((i) => i.loadId === load.id && i.status === 'void');
  const lines = existing?.lines ?? buildInvoiceLines(load, data.accessorials);
  const total = existing?.total ?? sumLines(lines);
  const number = existing?.number ?? 'Draft';
  const broker = data.brokers.find((b) => b.id === load.brokerId);
  const r = readinessOf(load);
  const docs = data.documents.filter((d) => d.loadId === load.id);
  const rateCon = docs.find((d) => d.type === 'rate_con');
  const pod = docs.find((d) => d.type === 'pod');

  // Checks the backend AI runs before billing; the result is shown here.
  const checks = packetChecks(load, data.documents, r.pendingExtras);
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
          existing!.status === 'sent' ? (
            paying ? (
              <Button
                title={existing!.fundedAt ? `Record it · reserve ${formatMoney(reserveOf(existing!))} released` : Number(paying.amount) < existing!.total ? `Record short pay · ${formatMoney(Number(paying.amount) || 0)}` : 'Record payment in full'}
                icon="cash-outline"
                variant="dark"
                disabled={!(Number(paying.amount) > 0)}
                onPress={async () => {
                  setPayErr(null);
                  try {
                    await markPaid(existing!.id, Number(paying.amount), paying.note.trim() || undefined);
                    setPaying(null);
                  } catch (e) {
                    setPayErr(e instanceof Error ? e.message : 'Could not record the payment');
                  }
                }}
              />
            ) : (
              <Button title={existing!.fundedAt ? `Broker paid ${data.settings.factorName || 'the factor'}` : 'Mark as paid'} icon="cash-outline" variant="dark" onPress={() => setPaying({ amount: existing!.total.toFixed(2), note: '' })} />
            )
          ) : undefined
        ) : (
          <Button
            title={
              data.settings.billingMode === 'direct' || broker?.billDirect
                ? `Email to ${broker?.name ?? 'the broker'}`
                : (data.settings.factorMethod ?? 'export') === 'export'
                  ? `Export for ${data.settings.factorName || 'your factor'}`
                  : `Send to ${data.settings.factorName}`
            }
            icon={data.settings.billingMode !== 'direct' && !broker?.billDirect && (data.settings.factorMethod ?? 'export') === 'export' ? 'download-outline' : 'paper-plane'}
            disabled={!r.ready}
            onPress={() => router.push({ pathname: '/send', params: { ids: load.id } })}
          />
        )
      }
    >
      <Stack.Screen options={{ title: sent ? number : 'Invoice packet' }} />
      {sent ? (
        <>
        <Banner
          tone={existing!.status === 'paid' ? 'green' : existing!.status === 'exported' ? 'amber' : 'blue'}
          icon={existing!.status === 'paid' ? 'checkmark-circle' : existing!.status === 'exported' ? 'download-outline' : 'paper-plane'}
          title={
            existing!.status === 'paid'
              ? existing!.amountPaid !== undefined && existing!.amountPaid < existing!.total
                ? `Short paid: ${formatMoney(existing!.amountPaid)} of ${formatMoney(existing!.total)}`
                : 'Paid'
              : existing!.status === 'exported'
                ? `Exported, not yet uploaded to ${data.settings.factorName || 'the factor'}`
                : existing!.sentVia === 'broker_email' ? `Emailed to ${broker?.name ?? 'the broker'}` : `Submitted to ${data.settings.factorName}`
          }
          body={[
            existing!.status === 'exported' && existing!.exportedAt ? `Exported ${fmtDay(existing!.exportedAt)}` : '',
            existing!.sentAt ? `${fmtDay(existing!.sentAt)} by ${existing!.sentVia === 'ftp' ? 'FTP' : existing!.sentVia === 'upload' ? 'portal upload' : 'email'}${existing!.submissionRef ? ` (#${existing!.submissionRef})` : ''}` : '',
            existing!.fundedAt ? `Funded ${formatMoney(existing!.fundedAmount ?? existing!.total)}` : '',
            existing!.quickbooks === 'synced' ? 'In QuickBooks' : data.settings.integrations.quickbooks ? 'Not in QuickBooks yet' : '',
            existing!.paymentNote ?? '',
          ].filter(Boolean).join(' · ')}
          action={existing!.status === 'exported' ? 'Record upload' : existing!.status === 'paid' ? (undoAsk ? 'Yes, undo paid' : 'Undo paid') : undefined}
          onAction={existing!.status === 'exported' ? () => router.push({ pathname: '/submitted', params: { ids: existing!.id } })
            : existing!.status === 'paid' ? async () => {
              // Asks first: the first press changes the button to "Yes, undo paid".
              if (!undoAsk) return setUndoAsk(true);
              setUndoAsk(false);
              setPayErr(null);
              try { await unmarkPaid(existing!.id); } catch (e) { setPayErr(e instanceof Error ? e.message : 'Could not undo the payment'); }
            } : undefined}
        />
        {existing!.status === 'paid' && payErr ? <Muted style={{ color: colors.red }}>{payErr}</Muted> : null}
        </>
      ) : !r.ready ? (
        <Banner tone="red" title="Not ready to send" body={r.blockers.join(' · ')} action="Fix" onAction={() => router.push(`/load/${load.id}`)} />
      ) : null}

      {voided.map((v) => <Muted key={v.id}>{`${v.number} was voided${v.voidedAt ? ` ${fmtDay(v.voidedAt)}` : ''}: ${v.voidReason ?? ''}`}</Muted>)}
      {sent && !paying ? <InvoiceFollowUp inv={existing!} broker={broker} factorName={data.settings.factorName} /> : null}
      {paying && existing!.fundedAt ? (
        <Card style={{ gap: 10 }}>
          <Body style={{ fontWeight: '700' }}>The broker paid {data.settings.factorName || 'the factor'}</Body>
          <Muted>{`${data.settings.factorName || 'The factor'} advanced ${formatMoney(existing!.fundedAmount ?? existing!.total)} already. What comes to you now is the reserve: ${formatMoney(reserveOf(existing!))}.`}</Muted>
          <Field label="Note (optional)" value={paying.note} onChangeText={(v) => setPaying({ ...paying, note: v })} placeholder="Reserve released on the Dec 20 statement" />
          {payErr ? <Muted style={{ color: colors.red }}>{payErr}</Muted> : null}
          <Button small variant="secondary" title="Cancel" style={{ alignSelf: 'flex-start' }} onPress={() => setPaying(null)} />
        </Card>
      ) : paying ? (
        <Card style={{ gap: 10 }}>
          <Body style={{ fontWeight: '700' }}>Payment received</Body>
          <Field label="Amount" prefix="$" value={paying.amount} onChangeText={(v) => setPaying({ ...paying, amount: v })} keyboardType="decimal-pad"
            hint={Number(paying.amount) < existing!.total ? `${formatMoney(existing!.total - (Number(paying.amount) || 0))} short of the invoice` : 'Paid in full'} />
          <Field label="Reason, if short" value={paying.note} onChangeText={(v) => setPaying({ ...paying, note: v })} placeholder="Late fee, disputed detention, quick-pay fee…" />
          {payErr ? <Muted style={{ color: colors.red }}>{payErr}</Muted> : null}
          <Button small variant="secondary" title="Cancel" style={{ alignSelf: 'flex-start' }} onPress={() => setPaying(null)} />
        </Card>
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
      {/* Each document with "Ask for rescan", and "Ask the driver" for missing paperwork (plan: rescan from inside Billing). */}
      {!sent || existing!.status === 'exported' ? (
        <>
          <SectionTitle title="Paperwork" />
          <BillingPaperwork load={load} title={false} />
        </>
      ) : null}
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

/** What the factor still holds: the reserve on the funding notice, or what the advance and fee leave of the total. */
function reserveOf(i: { total: number; fundedAmount?: number; fundedFee?: number; reserveAmount?: number }) {
  return i.reserveAmount ?? Math.max(0, Math.round((i.total - (i.fundedAmount ?? i.total) - (i.fundedFee ?? 0)) * 100) / 100);
}
