import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { ACCESSORIAL_ICONS } from '../../components/domain';
import { EvidenceCard } from '../../components/gps';
import { Body, Button, Card, Empty, Field, H2, HStack, Icon, Muted, PaperThumb, Row, Screen, SectionTitle, Toggle } from '../../components/ui';
import { ACCESSORIAL_LABELS, describeAccessorial } from '../../lib/billing';
import { fmtDayTime, formatMoney } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import { FuelCardWarning } from '../../components/fuelCards';
import { ReadAmountNote } from '../../components/tickets';

/** Office review: confirm the quantity and rate, decide who is billed and who is paid. */
export default function ReviewExtra() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data, reviewAccessorial } = useStore();
  const a = data.accessorials.find((x) => x.id === id);
  const [qty, setQty] = useState(String(a?.quantity ?? 1));
  const [cRate, setCRate] = useState(String(a?.customerRate ?? 0));
  const [dRate, setDRate] = useState(String(a?.driverRate ?? 0));
  const [bill, setBill] = useState(a?.billCustomer ?? true);
  const [pay, setPay] = useState(a?.payDriver ?? true);
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  // Opened from a link, the data can arrive after the first render: fill the form once it does.
  useEffect(() => {
    if (!a) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fills the form when the extra charge arrives (opened from a link)
    setQty(String(a.quantity));
    setCRate(String(a.customerRate));
    setDRate(String(a.driverRate));
    setBill(a.billCustomer);
    setPay(a.payDriver);
  }, [a?.id]);
  if (!data.settings) return null; // opened from a link: wait for the first load
  if (!a) return <Screen><Empty icon="alert-circle-outline" title="Not found" /></Screen>;

  const load = data.loads.find((l) => l.id === a.loadId);
  const driver = data.drivers.find((d) => d.id === load?.driverId);
  const rule = data.settings.rules[a.type];
  const q = Number(qty) || 0;
  const billAmt = bill ? q * (Number(cRate) || 0) : 0;
  const payAmt = pay ? q * (Number(dRate) || 0) : 0;
  const unitWord = a.unit === 'hour' ? 'Hours' : a.unit === 'day' ? 'Days' : 'Quantity';

  async function decide(status: 'approved' | 'rejected') {
    setBusy(status === 'approved' ? 'approve' : 'reject');
    await reviewAccessorial(a!.id, { status, quantity: q, customerRate: Number(cRate) || 0, driverRate: Number(dRate) || 0, billCustomer: bill, payDriver: pay });
    setBusy(null);
    router.back();
  }

  return (
    <Screen
      footer={
        <HStack gap={10}>
          <Button title="Reject" variant="danger" onPress={() => decide('rejected')} loading={busy === 'reject'} style={{ flex: 1 }} />
          <Button title={a.status === 'approved' ? 'Save' : 'Approve'} icon="checkmark" onPress={() => decide('approved')} loading={busy === 'approve'} style={{ flex: 2 }} />
        </HStack>
      }
    >
      <HStack gap={12}>
        <View style={{ width: 44, height: 44, borderRadius: 12, backgroundColor: colors.surfaceAlt, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name={ACCESSORIAL_ICONS[a.type]} size={22} />
        </View>
        <View style={{ flex: 1 }}>
          <H2>{ACCESSORIAL_LABELS[a.type]}</H2>
          <Muted>#{load?.loadNumber} · reported by {driver?.name ?? 'driver'}</Muted>
        </View>
      </HStack>

      {a.type === 'fuel' ? <FuelCardWarning accessorialId={a.id} /> : null}
      <SectionTitle title="What the driver reported" />
      <Card style={{ paddingVertical: 0 }}>
        <Row label="Summary" value={describeAccessorial(a)} />
        {a.arrivedAt ? <Row label="Arrived" value={fmtDayTime(a.arrivedAt)} /> : null}
        {a.departedAt ? <Row label="Left" value={fmtDayTime(a.departedAt)} /> : null}
        {a.stopCity ? <Row label="Stop" value={a.stopCity} /> : null}
        <Row label="Reported" value={fmtDayTime(a.reportedAt)} last={!a.note} />
        {a.note ? <View style={{ paddingVertical: 12 }}><Muted>Note</Muted><Body>{a.note}</Body></View> : null}
      </Card>
      {a.evidence ? <EvidenceCard e={a.evidence} reported={a} /> : a.type === 'detention' && data.settings.gpsArrival ? <Muted>Typed by the driver: no GPS times on this report.</Muted> : null}
      {a.receipt?.length ? (
        <HStack>{a.receipt.map((p, i) => <PaperThumb key={i} page={p} width={80} label="Receipt" />)}</HStack>
      ) : null}
      <ReadAmountNote a={a} />

      {a.type === 'detention' ? (
        <Card style={{ backgroundColor: colors.blueSoft, borderColor: colors.blueSoft }}>
          <HStack gap={8} style={{ alignItems: 'flex-start' }}>
            <Icon name="sparkles" size={16} color={colors.blue} />
            <Body style={{ flex: 1, color: colors.blue }}>
              Suggested from the timestamps: {a.quantity} billable {a.quantity === 1 ? 'hour' : 'hours'} after {rule.freeHours ?? 2} free hours.
            </Body>
          </HStack>
        </Card>
      ) : null}

      <SectionTitle title="Charge" />
      <Field label={unitWord} value={qty} onChangeText={setQty} keyboardType="decimal-pad" editable={a.unit !== 'flat'} hint={a.unit === 'flat' ? 'Flat charge' : undefined} />

      <Card style={{ gap: 12 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <View><Body style={{ fontWeight: '700' }}>Bill the customer</Body><Muted>Adds a line to the invoice</Muted></View>
          <Toggle value={bill} onChange={setBill} />
        </HStack>
        {bill ? <Field label={a.unit === 'flat' ? 'Amount' : `Rate per ${a.unit}`} prefix="$" value={cRate} onChangeText={setCRate} keyboardType="decimal-pad" /> : null}
      </Card>

      <Card style={{ gap: 12 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <View><Body style={{ fontWeight: '700' }}>Pay the driver</Body><Muted>Goes on the driver's settlement</Muted></View>
          <Toggle value={pay} onChange={setPay} />
        </HStack>
        {pay ? <Field label={a.unit === 'flat' ? 'Amount' : `Rate per ${a.unit}`} prefix="$" value={dRate} onChangeText={setDRate} keyboardType="decimal-pad" /> : null}
      </Card>

      <Card style={{ gap: 6, backgroundColor: colors.navy, borderColor: colors.navy }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ color: '#fff' }}>Invoice line</Body>
          <Body style={{ color: '#fff', fontWeight: '800' }}>{bill ? formatMoney(billAmt) : 'None'}</Body>
        </HStack>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ color: '#fff' }}>Driver gets</Body>
          <Body style={{ color: '#fff', fontWeight: '800' }}>{pay ? formatMoney(payAmt) : 'None'}</Body>
        </HStack>
      </Card>
    </Screen>
  );
}
