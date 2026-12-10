import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { ACCESSORIAL_ICONS } from '../../components/domain';
import { DateStepper } from '../../components/DateStepper';
import { Body, Button, Card, Chips, Empty, Field, H2, HStack, Icon, Muted, PaperThumb, Screen, SectionTitle } from '../../components/ui';
import { ACCESSORIAL_LABELS, billableDetentionHours } from '../../lib/billing';
import { capturePage, samplePage } from '../../lib/capture';
import { formatDuration } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { AccessorialType, DocPage } from '../../types';

const TYPES: AccessorialType[] = ['detention', 'layover', 'extra_stop', 'fuel', 'early_late'];

/** Driver reports something that changes the final amount. Driver sees time, not dollars; the office prices it. */
export default function ReportExtra() {
  const { loadId } = useLocalSearchParams<{ loadId: string }>();
  const { data, load: getLoad, reportAccessorial } = useStore();
  const load = getLoad(loadId);
  const [type, setType] = useState<AccessorialType>('detention');
  const [arrivedAt, setArrived] = useState(load?.deliveryAt ?? new Date().toISOString());
  const [departedAt, setDeparted] = useState(() => {
    const base = new Date(load?.deliveryAt ?? Date.now());
    return new Date(base.getTime() + 4 * 36e5).toISOString();
  });
  const [days, setDays] = useState(1);
  const [stopCity, setStopCity] = useState('');
  const [amount, setAmount] = useState('');
  const [early, setEarly] = useState<'early' | 'late'>('late');
  const [mins, setMins] = useState('60');
  const [note, setNote] = useState('');
  const [receipt, setReceipt] = useState<DocPage[]>([]);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  if (!data.settings) return null; // opened from a link: wait for the first load
  if (!load) return <Screen><Empty icon="alert-circle-outline" title="Load not found" /></Screen>;

  const free = data.settings.rules.detention.freeHours ?? 2;
  const onSite = (new Date(departedAt).getTime() - new Date(arrivedAt).getTime()) / 6e4;
  const billable = billableDetentionHours(arrivedAt, departedAt, free);

  const valid =
    (type === 'detention' && onSite > 0) ||
    type === 'layover' ||
    (type === 'extra_stop' && stopCity.trim()) ||
    (type === 'fuel' && Number(amount) > 0) ||
    (type === 'early_late' && Number(mins) > 0);

  async function submit() {
    setBusy(true);
    await reportAccessorial({
      loadId: load!.id,
      type,
      arrivedAt: type === 'detention' ? arrivedAt : undefined,
      departedAt: type === 'detention' ? departedAt : undefined,
      days: type === 'layover' ? days : undefined,
      stopCity: type === 'extra_stop' ? stopCity.trim() : undefined,
      amountPaid: type === 'fuel' ? Number(amount) : undefined,
      minutesOff: type === 'early_late' ? (early === 'early' ? -1 : 1) * Number(mins) : undefined,
      note: note.trim() || undefined,
      receipt: receipt.length ? receipt : undefined,
    });
    setBusy(false);
    setSent(true);
  }

  if (sent) {
    return (
      <Screen scroll={false} contentStyle={{ alignItems: 'center', justifyContent: 'center' }} footer={<Button title="Done" variant="dark" onPress={() => router.back()} />}>
        <View style={{ width: 72, height: 72, borderRadius: 36, backgroundColor: colors.greenSoft, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="checkmark" size={36} color={colors.green} />
        </View>
        <H2 style={{ textAlign: 'center', marginTop: 12 }}>{ACCESSORIAL_LABELS[type]} sent to the office</H2>
        <Muted style={{ textAlign: 'center' }}>They'll review it and you'll see it on your Pay tab once approved.</Muted>
      </Screen>
    );
  }

  return (
    <Screen footer={<Button title="Send to office" icon="paper-plane" disabled={!valid} loading={busy} onPress={submit} />}>
      <Muted>Load #{load.loadNumber}</Muted>
      <SectionTitle title="What happened?" />
      <Chips value={type} onChange={setType} options={TYPES.map((t) => ({ value: t, label: ACCESSORIAL_LABELS[t], icon: ACCESSORIAL_ICONS[t] }))} />

      {type === 'detention' ? (
        <>
          <SectionTitle title="Time on site" />
          <DateStepper label="Checked in" value={arrivedAt} onChange={setArrived} />
          <DateStepper label="Left" value={departedAt} onChange={setDeparted} />
          <Card style={{ backgroundColor: colors.navy, borderColor: colors.navy }}>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Body style={{ color: '#fff' }}>On site</Body>
              <Body style={{ color: '#fff', fontWeight: '800' }}>{onSite > 0 ? formatDuration(onSite) : '—'}</Body>
            </HStack>
            <HStack style={{ justifyContent: 'space-between', marginTop: 4 }}>
              <Body style={{ color: 'rgba(255,255,255,0.7)' }}>After {free} free hours</Body>
              <Body style={{ color: '#fff', fontWeight: '800' }}>{billable} hr detention</Body>
            </HStack>
          </Card>
          <Muted>Add a photo of the in/out times on the BOL if you have it.</Muted>
        </>
      ) : null}

      {type === 'layover' ? (
        <>
          <SectionTitle title="How many days?" />
          <HStack gap={16} style={{ justifyContent: 'center' }}>
            <Pressable onPress={() => setDays(Math.max(1, days - 1))} style={roundBtn}><Icon name="remove" /></Pressable>
            <H2>{days} {days === 1 ? 'day' : 'days'}</H2>
            <Pressable onPress={() => setDays(days + 1)} style={roundBtn}><Icon name="add" /></Pressable>
          </HStack>
        </>
      ) : null}

      {type === 'extra_stop' ? <Field label="Where was the extra stop?" value={stopCity} onChangeText={setStopCity} placeholder="Jackson, TN" /> : null}

      {type === 'fuel' ? <Field label="Amount you paid" prefix="$" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" placeholder="0.00" hint="Add the receipt below" /> : null}

      {type === 'early_late' ? (
        <>
          <Chips value={early} onChange={setEarly} options={[{ value: 'early', label: 'Picked up early' }, { value: 'late', label: 'Picked up late' }]} />
          <Field label="By how many minutes?" value={mins} onChangeText={setMins} keyboardType="number-pad" suffix="min" />
        </>
      ) : null}

      <Field label="Note for the office" value={note} onChangeText={setNote} placeholder="Who asked, what you were told…" multiline />

      <SectionTitle title={type === 'fuel' ? 'Receipt' : 'Photo (optional)'} />
      <HStack gap={10}>
        {receipt.map((p, i) => <PaperThumb key={i} page={p} width={64} />)}
        <Pressable
          onPress={async () => { const p = await capturePage('camera'); if (p) setReceipt((r) => [...r, p]); }}
          onLongPress={() => setReceipt((r) => [...r, samplePage('receipt')])}
          style={{ width: 64, height: 82, borderRadius: 6, borderWidth: 1.5, borderStyle: 'dashed', borderColor: colors.ink3, alignItems: 'center', justifyContent: 'center' }}
        >
          <Icon name="camera-outline" color={colors.ink2} />
        </Pressable>
      </HStack>
    </Screen>
  );
}

const roundBtn = { width: 48, height: 48, borderRadius: 24, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, alignItems: 'center' as const, justifyContent: 'center' as const };
