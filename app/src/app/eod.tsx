import { router } from 'expo-router';
import { Body, Card, H2, HStack, Muted, Row, Screen, SectionTitle } from '../components/ui';
import { DOC_LABELS } from '../lib/billing';
import { fmtTime, formatMoney, sameDay, shortCity } from '../lib/format';
import { useStore } from '../store/AppStore';

/** Preview of the automated end-of-day email. The backend sends it on a schedule. */
export default function EndOfDay() {
  const { data, readinessOf } = useStore();
  const today = new Date();
  const delivered = data.loads.filter((l) => l.deliveredAt && sameDay(l.deliveredAt, today));
  const missing = data.loads.filter((l) => l.status === 'delivered' && readinessOf(l).missingDocs.length);
  const sent = data.invoices.filter((i) => i.status !== 'void' && i.sentAt && sameDay(i.sentAt, today));
  const tomorrow = new Date(today.getTime() + 864e5);
  // Only loads still waiting to be picked up (a load moved forward early isn't tomorrow's pickup).
  const pickups = data.loads.filter((l) => l.status === 'booked' && sameDay(l.pickupAt, tomorrow));

  return (
    <Screen>
      <Muted>Sent to the office at 6:00 PM</Muted>
      <H2>{today.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}</H2>

      {data.brokerProblems?.length ? (
        <>
          <SectionTitle title={`Broker problems · ${data.brokerProblems.length}`} />
          <Card style={{ paddingVertical: 0 }}>
            {data.brokerProblems.map((p, i) => (
              <Row key={p.brokerId} label={p.line} icon="shield-outline" onPress={() => router.push(`/broker/${p.brokerId}`)} last={i === data.brokerProblems!.length - 1} />
            ))}
          </Card>
        </>
      ) : null}

      <SectionTitle title={`Delivered today · ${delivered.length}`} />
      <Card style={{ paddingVertical: 0 }}>
        {delivered.length ? delivered.map((l, i) => (
          <Row key={l.id} label={`#${l.loadNumber} · ${shortCity(l.deliveryCity)}`} sub={`${fmtTime(l.deliveredAt!)} · ${data.drivers.find((d) => d.id === l.driverId)?.name}`} value={formatMoney(l.rate)} onPress={() => router.push(`/load/${l.id}`)} last={i === delivered.length - 1} />
        )) : <Row label="No deliveries today" last />}
      </Card>

      <SectionTitle title={`Missing paperwork · ${missing.length}`} />
      <Card style={{ paddingVertical: 0 }}>
        {missing.length ? missing.map((l, i) => (
          <Row key={l.id} label={`#${l.loadNumber}`} sub={readinessOf(l).missingDocs.map((t) => DOC_LABELS[t]).join(', ')} onPress={() => router.push(`/load/${l.id}`)} last={i === missing.length - 1} />
        )) : <Row label="All paperwork in" last />}
      </Card>

      <SectionTitle title={`Invoices sent today · ${sent.length}`} />
      <Card style={{ paddingVertical: 0 }}>
        {sent.length ? sent.map((inv, i) => (
          <Row key={inv.id} label={inv.number} value={formatMoney(inv.total)} last={i === sent.length - 1} />
        )) : <Row label="None sent today" last />}
      </Card>
      {sent.length ? (
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body>Total billed today</Body>
          <Body style={{ fontWeight: '800' }}>{formatMoney(sent.reduce((s, i) => s + i.total, 0))}</Body>
        </HStack>
      ) : null}

      <SectionTitle title={`Tomorrow's pickups · ${pickups.length}`} />
      <Card style={{ paddingVertical: 0 }}>
        {pickups.length ? pickups.map((l, i) => (
          <Row key={l.id} label={`${fmtTime(l.pickupAt)} · ${shortCity(l.pickupCity)}`} sub={`#${l.loadNumber} · ${data.drivers.find((d) => d.id === l.driverId)?.name ?? 'No driver'}`} last={i === pickups.length - 1} />
        )) : <Row label="No pickups tomorrow" last />}
      </Card>
    </Screen>
  );
}
