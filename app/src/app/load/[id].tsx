import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { AccessorialSummary, DocChecklist, Route, StatusPill, StopsList } from '../../components/domain';
import { LoadMilesCard } from '../../components/miles';
import { LoadNeedsCard, LoadSuggestedTrucks } from '../../components/truckMatch';
import { OptimizeStopsButton } from '../../components/routing';
import { HoursLine, LoadEldCard, useEldHours } from '../../components/eld';
import { FacilityStops } from '../../components/gps';
import { WhereCard } from '../../components/tracking';
import { LoadFuelCard } from '../../components/fuelCards';
import { LoadEditorsCard } from '../../components/editors';
import { ScaleWeight } from '../../components/tickets';
import { DetentionTermsLine, LoadDetentionCard } from '../../components/detention';
import { Banner, Body, Button, Card, Chips, CopyValue, Empty, H2, HStack, Muted, Progress, Row, Screen, SectionTitle, s as uiStyles, useWide } from '../../components/ui';
import { basisLabel } from '../../lib/settlements';
import { loadStages } from '../../lib/summaries';
import { DOC_LABELS, buildInvoiceLines, driverAmount, sumLines } from '../../lib/billing';
import { capturePage } from '../../lib/capture';
import { bookedFromLabel, fmtDay, fmtDayTime, formatMoney } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';


export default function LoadDetail() {
  const { id, notify } = useLocalSearchParams<{ id: string; notify?: string }>();
  const { data, load: getLoad, readinessOf, updateLoad, addDocument , session, refresh } = useStore();
  const [uploading, setUploading] = useState(false);
  const wide = useWide();
  const load = getLoad(id);
  if (!load) return <Screen><Empty icon="alert-circle-outline" title="Load not found" /></Screen>;

  const broker = data.brokers.find((b) => b.id === load.brokerId);
  const driver = data.drivers.find((d) => d.id === load.driverId);
  const coDriver = data.drivers.find((d) => d.id === load.coDriverId);
  const extras = data.accessorials.filter((a) => a.loadId === load.id);
  const r = readinessOf(load);
  const asked = (data.paperworkRequests ?? []).find((x) => x.loadId === load.id);
  const lines = buildInvoiceLines(load, data.accessorials);
  const driverExtras = extras.filter((a) => a.status === 'approved').reduce((s, a) => s + driverAmount(a), 0);
  // "Line haul $1,650.00 + fuel surcharge $150.00 + 1 approved extra": a fuel surcharge is part of the rate, not an extra.
  const billedExtras = lines.filter((l) => l.kind === 'accessorial').length;
  const billedText = [
    ...lines.filter((l) => l.kind === 'linehaul').map((l, i) => `${i ? l.label.toLowerCase() : l.label} ${formatMoney(l.amount)}`),
    ...(billedExtras ? [`${billedExtras} approved ${billedExtras === 1 ? 'extra' : 'extras'}`] : []),
  ].join(' + ');
  const hasRateCon = data.documents.some((d) => d.loadId === load.id && d.type === 'rate_con');
  const eldOn = session?.mode === 'live' && session?.role === 'office' && !!data.settings?.integrations.eld?.connected.length;

  // Mobbin MD §8 (ZARA stage tracker): every stage from booked to paid, dated where we know it.
  const inv = data.invoices.find((i) => i.loadId === load.id && i.status !== 'draft' && i.status !== 'void');
  const podDoc = data.documents.find((d) => d.loadId === load.id && d.type === 'pod');
  const stages = loadStages(load, { paperworkAt: r.ready || inv ? podDoc?.uploadedAt ?? null : null, invoicedAt: inv?.sentAt ?? inv?.exportedAt ?? null, paidAt: inv?.paidAt ?? null });
  const current = stages.reduce((n, s, i) => (s.done ? i : n), 0);

  async function uploadRateCon() {
    const page = await capturePage('library', { pdf: true });
    if (!page) return;
    setUploading(true);
    await addDocument(load!.id, 'rate_con', [page]);
    setUploading(false);
  }

  return (
    <Screen>
      <Stack.Screen options={{ title: `#${load.loadNumber}` }} />
      <HStack style={{ justifyContent: 'space-between' }}>
        <H2>{formatMoney(load.rate)}</H2>
        <StatusPill status={load.status} />
      </HStack>
      <Progress steps={stages.map((s) => s.label)} current={current} dates={stages.map((s) => (s.at ? fmtDay(s.at) : null))} />
      <HStack gap={16} style={{ flexWrap: 'wrap' }}>
        <CopyValue label="Load" value={load.loadNumber} />
        {load.pickupNumber ? <CopyValue label="Pickup #" value={load.pickupNumber} /> : null}
        {load.sourceRef ? <CopyValue label="Ref" value={load.sourceRef} /> : null}
        {inv ? <CopyValue label="Invoice" value={inv.number} /> : null}
      </HStack>

      {load.status === 'delivered' ? (
        r.ready ? (
          <Banner tone="green" icon="checkmark-circle" title="Ready to invoice" body="Rate con, signed POD and extras are all in." action="Invoice" onAction={() => router.push(`/invoice/${load.id}`)} />
        ) : (
          <Banner tone="red" icon="alert-circle" title="Can't invoice yet" body={r.blockers.join(' · ')} />
        )
      ) : null}

      {asked ? (
        <Banner tone="blue" icon="time-outline" title={`Asked the driver for ${asked.types.map((t) => DOC_LABELS[t] ?? t).join(', ').toLowerCase()}`} body={`${asked.note ? `"${asked.note}" · ` : ''}${fmtDayTime(asked.createdAt)}.${asked.emailedAt ? ' Emailed to driver.' : ''} Closes by itself when they scan or email it.`} action="Ask again" onAction={() => router.push(`/request/${load.id}`)} />
      ) : load.driverId && load.status !== 'booked' && load.status !== 'paid' && (r.missingDocs.length || r.blockers.some((b) => b.startsWith('POD'))) ? (
        <Button title="Ask driver for paperwork" icon="chatbubble-ellipses-outline" variant="secondary" onPress={() => router.push(`/request/${load.id}`)} />
      ) : null}
      {load.source ? <Muted>Booked {bookedFromLabel(load.source)}{load.sourceRef ? ` · ref ${load.sourceRef}` : ''}</Muted> : null}

      <Card>
        <Route load={load} />
        <StopsList load={load} />
      </Card>
      <OptimizeStopsButton load={load} />

      {load.status === 'in_transit' ? <SectionTitle title="Where's my truck" /> : null}
      <WhereCard load={load} broker={broker} />

      <SectionTitle title="Stops and facilities" />
      <FacilityStops loadId={load.id} onChanged={refresh} />

      <Card style={{ paddingVertical: 0 }}>
        <Row label="Broker" value={broker?.name} />
        <Row label="Pickup number" value={load.pickupNumber || 'Missing'} />
        {load.commodity ? <Row label="Freight" value={`${load.commodity}${load.weightLbs ? ` · ${load.weightLbs.toLocaleString()} lbs` : ''}`} /> : null}
        {load.pickedUpAt ? <Row label="Picked up" value={fmtDayTime(load.pickedUpAt)} /> : null}
        {load.deliveredAt ? <Row label="Delivered" value={fmtDayTime(load.deliveredAt)} last /> : null}
      </Card>
      <DetentionTermsLine broker={broker} />
      <LoadDetentionCard loadId={load.id} openNotice={notify} />

      {eldOn ? <SectionTitle title="Truck location" /> : null}
      <LoadEldCard loadId={load.id} enabled={eldOn} />

      <SectionTitle title="Miles" />
      <LoadMilesCard load={load} extras={extras} autoMiles={!!data.settings?.autoMiles} onChanged={refresh} />
      {session?.mode === 'live' && session?.role === 'office' ? <LoadFuelCard loadId={load.id} /> : null}

      <SectionTitle title="Driver" />
      {driver ? (
        <Card style={{ paddingVertical: 0 }}>
          <Row label={driver.name} sub={`${driver.truck} · ${driver.phone}`} icon="person-outline" last={!coDriver && !eldOn} />
          {coDriver ? <Row label={coDriver.name} sub="Team co-driver" icon="people-outline" last={!eldOn} /> : null}
          {eldOn ? <DriverHours ids={[driver.id, ...(coDriver ? [coDriver.id] : [])]} names={[driver.name, coDriver?.name ?? '']} /> : null}
        </Card>
      ) : load.driverId && load.driverId === session?.userId ? (
        <Card style={{ paddingVertical: 0 }}>
          <Row label="You" sub={"You're driving this load. Update it and add paperwork from this page."} icon="person-outline" last />
        </Card>
      ) : (
        <Card style={{ gap: 10 }}>
          <Muted style={{ color: colors.red }}>No driver yet. Pick one and they'll see this load in their app.</Muted>
          <Chips value="" onChange={(v) => v && updateLoad(load.id, { driverId: v })} options={data.drivers.map((d) => ({ value: d.id, label: d.name }))} />
          {eldOn ? <DriverHours ids={data.drivers.map((d) => d.id)} names={data.drivers.map((d) => d.name)} /> : null}
        </Card>
      )}

      {session?.role === 'office' ? (
        <>
          <SectionTitle title="Needs" />
          <LoadNeedsCard load={load} wide={wide} onChanged={refresh} editable={!['delivered', 'invoiced', 'paid'].includes(load.status)} />
        </>
      ) : null}
      {session?.mode === 'live' && session?.role === 'office' && load.status === 'booked' ? (
        <>
          {!load.driverId ? <SectionTitle title="Suggested trucks" /> : null}
          <LoadSuggestedTrucks key={load.id} loadId={load.id} hasDriver={!!load.driverId} onChanged={refresh} />
        </>
      ) : null}

      <SectionTitle title="Paperwork" />
      <Card style={{ paddingVertical: 2 }}>
        <DocChecklist load={load} docs={data.documents} onOpen={(d) => router.push(`/doc/${d.id}`)} />
      </Card>
      <ScaleWeight docs={data.documents.filter((d) => d.loadId === load.id)} />
      {!hasRateCon ? <Button title="Attach rate confirmation" icon="attach" variant="secondary" onPress={uploadRateCon} loading={uploading} /> : null}
      {session?.role === 'office' ? <LoadEditorsCard load={load} /> : null}

      <SectionTitle title="Extra charges" />
      {extras.length ? (
        extras.map((a) => (
          <Card key={a.id} onPress={() => router.push(`/extra/${a.id}`)}>
            <AccessorialSummary a={a} />
          </Card>
        ))
      ) : (
        <Card><Muted>None reported. Drivers add detention, layover, extra stops, fuel and early or late pickups from their app.</Muted></Card>
      )}

      <SectionTitle title="Money" />
      <Card style={{ gap: 6 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body>Bill the customer</Body>
          <Body style={{ fontWeight: '800' }}>{formatMoney(sumLines(lines))}</Body>
        </HStack>
        <Muted>{billedText}</Muted>
        {/* Driver pay comes from the driver's pay rule (Settings). With nothing to pay yet there is no $0.00 row, only where the rule is set. */}
        {(load.driverPay ?? 0) + driverExtras > 0 ? (
          <>
            <View style={{ height: 8 }} />
            <HStack style={{ justifyContent: 'space-between' }}>
              <Body>Pay the driver</Body>
              <Body style={{ fontWeight: '800' }}>{formatMoney((load.driverPay ?? 0) + driverExtras)}</Body>
            </HStack>
            <Muted>{load.driverPay ? `Load pay ${formatMoney(load.driverPay)}` : 'No load pay yet'}{driverExtras ? ` + extras ${formatMoney(driverExtras)}` : ''}</Muted>
          </>
        ) : driver && session?.role === 'office' ? (
          <HStack gap={8} style={{ flexWrap: 'wrap', marginTop: 6 }}>
            <Muted style={{ flexShrink: 1 }}>{driver.payBasis ? `Driver pay follows ${driver.name}'s pay rule: ${basisLabel(driver.payBasis)}.` : `${driver.name} has no pay rule yet.`}</Muted>
            <Pressable accessibilityRole="button" onPress={() => router.push(`/driver-pay/${driver.id}`)} hitSlop={6}>
              <Text style={uiStyles.link}>{driver.payBasis ? 'Pay setup' : 'Set pay rule'}</Text>
            </Pressable>
          </HStack>
        ) : null}
      </Card>

      {load.status === 'delivered' || load.status === 'invoiced' || load.status === 'paid' ? (
        <Button title={load.status === 'delivered' ? 'Build invoice packet' : 'View invoice packet'} icon="documents-outline" variant={r.ready ? 'primary' : 'secondary'} onPress={() => router.push(`/invoice/${load.id}`)} style={{ marginTop: 8 }} />
      ) : null}
    </Screen>
  );
}

/** Hours left from the ELD for the drivers shown. Nothing for unmatched drivers; nothing on an ELD error. */
function DriverHours({ ids, names }: { ids: string[]; names: string[] }) {
  const hours = useEldHours(ids, true);
  if (!hours.length) return null;
  return (
    <View style={{ paddingVertical: 8, gap: 2 }}>
      {ids.map((id, i) => <HoursLine key={id} h={hours.find((h) => h.driverId === id)} name={names[i]} />)}
    </View>
  );
}
