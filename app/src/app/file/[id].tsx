// A load's file: the load, its invoice and every piece of paperwork filed on it, read from the server. The app's
// own data carries only recent loads and documents, so this is how paperwork from any day is found again.
// It only shows; changes are made on the load's own page (linked when the load is recent enough to have one).
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Linking, Pressable, View } from 'react-native';
import { getApi } from '../../api';
import { StatusPill } from '../../components/domain';
import { PagesModal } from '../../components/PdfPages';
import { Banner, Body, Button, Card, Empty, H2, HStack, Icon, Muted, PaperThumb, Pill, Screen, SectionTitle } from '../../components/ui';
import { ACCESSORIAL_LABELS, DOC_LABELS, REQUIRED_DOCS, customerAmount } from '../../lib/billing';
import { fmtDayTime, formatMoney } from '../../lib/format';
import { opensOnLoadPage } from '../../lib/reports';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { DocPage, DocType, Invoice, LoadDocument, LoadFile } from '../../types';

const ORDER: DocType[] = ['rate_con', 'bol', 'pod', 'lumper', 'scale', 'other'];
const INVOICE: Record<Invoice['status'], { label: string; tone: 'neutral' | 'green' | 'amber' | 'blue' | 'red' }> = {
  draft: { label: 'Draft', tone: 'neutral' }, exported: { label: 'Exported', tone: 'blue' }, sent: { label: 'Sent', tone: 'blue' }, paid: { label: 'Paid', tone: 'green' }, void: { label: 'Void', tone: 'red' },
};
const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const docTitle = (d: LoadDocument) => d.title || DOC_LABELS[d.type] || d.type;

export default function LoadFileScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data, session } = useStore();
  const [file, setFile] = useState<LoadFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [show, setShow] = useState<{ title: string; pages: DocPage[] } | null>(null);
  const [packet, setPacket] = useState<'busy' | string | null>(null);

  const office = session?.role === 'office';
  useEffect(() => {
    if (!office) return;
    let gone = false;
    getApi().loadFile(id).then((f) => { if (!gone) setFile(f); }).catch((e) => { if (!gone) setError(e instanceof Error ? e.message : 'This load could not be opened.'); });
    return () => { gone = true; };
  }, [id, office]);

  if (!office) return <Screen><Empty icon="lock-closed-outline" title="Office only" /></Screen>;
  if (error) return <Screen><Empty icon="alert-circle-outline" title="This load could not be opened" body={error} /></Screen>;
  if (!file) return <Screen><ActivityIndicator color={colors.accent} style={{ marginTop: 40 }} /></Screen>;

  const { load, broker, driver, coDriver, invoices, accessorials } = file;
  const documents = [...file.documents].sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type) || a.uploadedAt.localeCompare(b.uploadedAt));
  const billed = invoices.find((i) => i.status !== 'draft' && i.status !== 'void');
  const live = session.mode === 'live';
  const onPage = opensOnLoadPage(data.loads, load.id);
  const missing = REQUIRED_DOCS.filter((t) => !documents.some((d) => d.type === t));

  async function openPacket() {
    setPacket('busy');
    try {
      const url = await getApi().packetUrl(load.id);
      if (!url) throw new Error('The packet could not be built here.');
      setPacket(null);
      await Linking.openURL(url);
    } catch (e) {
      setPacket(e instanceof Error ? e.message : 'The packet could not be built.');
    }
  }

  return (
    <Screen>
      <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }} gap={10}>
        <HStack gap={10} style={{ flexShrink: 1 }}>
          <H2>#{load.loadNumber}</H2>
          <StatusPill status={load.status} />
        </HStack>
        {onPage ? <Button small variant="secondary" title="Open the load" icon="open-outline" onPress={() => router.push(`/load/${load.id}`)} /> : null}
      </HStack>
      {onPage ? null : <Muted>This load is from a while back, so it opens as a file to look through. Nothing here can be changed.</Muted>}

      <Card style={{ gap: 10 }}>
        <Fact label="Broker" value={broker?.name ?? 'No broker'} />
        <Fact label="Pickup" value={load.pickupCity} sub={`${fmtDayTime(load.pickupAt)}${load.pickupNumber ? ` · Pickup # ${load.pickupNumber}` : ''}`} />
        {(load.stops ?? []).map((s, i) => <Fact key={i} label={`Stop ${i + 1}`} value={s.city} sub={s.type === 'pickup' ? 'Pickup' : 'Drop'} />)}
        <Fact label="Delivery" value={load.deliveryCity} sub={`${fmtDayTime(load.deliveredAt ?? load.deliveryAt)}${load.deliveredAt ? ' (delivered)' : ' (scheduled)'}${load.deliveryNumber ? ` · Delivery # ${load.deliveryNumber}` : ''}`} />
        <Fact label="Driver" value={[driver?.name, coDriver?.name].filter(Boolean).join(' + ') || 'No driver'} sub={driver?.truck || undefined} />
        {load.commodity || load.weightLbs ? <Fact label="Freight" value={[load.commodity, load.weightLbs ? `${load.weightLbs.toLocaleString()} lbs` : null].filter(Boolean).join(' · ')} /> : null}
        <Fact label="Rate" value={formatMoney(load.rate)} sub={load.miles ? `${load.miles.toLocaleString()} miles` : undefined} />
      </Card>

      <SectionTitle title="Invoice" />
      <Card style={{ gap: 10 }}>
        {invoices.length ? invoices.map((inv) => (
          <View key={inv.id} style={{ gap: 2 }}>
            <HStack style={{ justifyContent: 'space-between' }}>
              <HStack gap={8} style={{ flexShrink: 1 }}>
                <Body style={{ fontWeight: '800' }}>{inv.number}</Body>
                <Pill label={INVOICE[inv.status]?.label ?? inv.status} tone={INVOICE[inv.status]?.tone ?? 'neutral'} />
              </HStack>
              <Body style={{ fontWeight: '700', textDecorationLine: inv.status === 'void' ? 'line-through' : 'none' }}>{formatMoney(inv.total)}</Body>
            </HStack>
            <Muted>
              {[inv.sentAt ? `Sent ${day(inv.sentAt)}` : inv.exportedAt ? `Exported ${day(inv.exportedAt)}` : null, inv.paidAt ? `Paid ${day(inv.paidAt)}${inv.amountPaid != null && inv.amountPaid !== inv.total ? ` (${formatMoney(inv.amountPaid)} received)` : ''}` : null,
                inv.status === 'void' ? `Voided${inv.voidedAt ? ` ${day(inv.voidedAt)}` : ''}${inv.voidReason ? `: ${inv.voidReason}` : ''}` : null].filter(Boolean).join(' · ') || 'Not sent yet'}
            </Muted>
          </View>
        )) : <Muted>Not invoiced yet.</Muted>}
        {billed && live ? <Button small variant="secondary" title="Open the invoice packet (PDF)" icon="documents-outline" loading={packet === 'busy'} onPress={openPacket} style={{ alignSelf: 'flex-start' }} /> : null}
        {packet && packet !== 'busy' ? <Banner tone="red" title={packet} /> : null}
      </Card>

      <SectionTitle title={`Paperwork · ${documents.length}`} />
      {missing.length && ['delivered', 'invoiced', 'paid'].includes(load.status) ? <Banner tone="amber" title={`Not on file: ${missing.map((t) => DOC_LABELS[t]).join(', ')}`} /> : null}
      {documents.length ? documents.map((d) => (
        <Card key={d.id} style={{ gap: 8 }}>
          <HStack style={{ justifyContent: 'space-between' }}>
            <View style={{ flex: 1 }}>
              <Body style={{ fontWeight: '700' }}>{docTitle(d)}</Body>
              <Muted>{d.pages.length} {d.pages.length === 1 ? 'page' : 'pages'} · {d.uploadedBy === 'driver' ? 'from the driver' : 'from the office'} · {fmtDayTime(d.uploadedAt)}{d.esign ? ' · e-signed' : ''}</Muted>
            </View>
            <Button small variant="ghost" title="Open" icon="eye-outline" onPress={() => setShow({ title: `${docTitle(d)} · #${load.loadNumber}`, pages: d.pages })} />
          </HStack>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {d.pages.map((p, i) => (
              <Pressable key={i} accessibilityRole="button" accessibilityLabel={`Open ${docTitle(d)}, page ${i + 1}`} onPress={() => setShow({ title: `${docTitle(d)} · #${load.loadNumber}`, pages: d.pages })}>
                <PaperThumb page={p} width={84} />
              </Pressable>
            ))}
          </View>
        </Card>
      )) : <Card><Muted>No paperwork is filed on this load.</Muted></Card>}

      {accessorials.length ? (
        <>
          <SectionTitle title="Extra charges" />
          <Card style={{ gap: 8 }}>
            {accessorials.map((a) => (
              <HStack key={a.id} style={{ justifyContent: 'space-between' }}>
                <HStack gap={8} style={{ flexShrink: 1 }}>
                  <Icon name="pricetag-outline" size={16} color={colors.ink2} />
                  <Body>{ACCESSORIAL_LABELS[a.type] ?? a.type}</Body>
                  <Pill label={a.status === 'approved' ? 'Approved' : a.status === 'rejected' ? 'Not approved' : 'Waiting'} tone={a.status === 'approved' ? 'green' : a.status === 'rejected' ? 'neutral' : 'amber'} />
                </HStack>
                <Body style={{ fontWeight: '700' }}>{a.status === 'approved' && customerAmount(a) ? formatMoney(customerAmount(a)) : '—'}</Body>
              </HStack>
            ))}
          </Card>
        </>
      ) : null}

      <PagesModal visible={!!show} title={show?.title ?? ''} pages={show?.pages ?? []} onClose={() => setShow(null)} />
    </Screen>
  );
}

function Fact({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <View style={{ flexDirection: 'row', gap: 12 }}>
      <Muted style={{ width: 76 }}>{label}</Muted>
      <View style={{ flex: 1 }}>
        <Body style={{ fontWeight: '600' }}>{value}</Body>
        {sub ? <Muted>{sub}</Muted> : null}
      </View>
    </View>
  );
}
