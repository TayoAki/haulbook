import { startingTimes } from '../../lib/reportTimes';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { ACCESSORIAL_ICONS } from '../../components/domain';
import { DateStepper } from '../../components/DateStepper';
import { Body, Button, Card, Chips, Empty, Field, H2, HStack, Icon, Muted, PaperThumb, Screen, SectionTitle } from '../../components/ui';
import { ACCESSORIAL_LABELS, billableDetentionHours } from '../../lib/billing';
import { capturePage, samplePage, samplesAllowed } from '../../lib/capture';
import { formatDuration } from '../../lib/format';
import { useLang } from '../../lib/i18n';
import { markUploaded, prefillAmount } from '../../lib/receiptCore';
import { getApi } from '../../api';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { AccessorialType, DocPage, TicketReading } from '../../types';

const TYPES: AccessorialType[] = ['detention', 'layover', 'extra_stop', 'fuel', 'lumper', 'early_late', 'tonu'];
/** Charges where the driver enters a dollar amount (paid out of pocket, or the agreed TONU fee). */
const AMOUNT: AccessorialType[] = ['fuel', 'lumper', 'tonu'];

/** Driver reports something that changes the final amount. Driver sees time, not dollars; the office prices it. */
export default function ReportExtra() {
  // Plan 07: opened from a GPS visit, detention comes filled in with the recorded times.
  const { loadId, visitId, arrivedAt: gpsIn, departedAt: gpsOut, place, type: startType } = useLocalSearchParams<{ loadId: string; visitId?: string; arrivedAt?: string; departedAt?: string; place?: string; type?: AccessorialType }>();
  const { data, load: getLoad, reportAccessorial, session } = useStore();
  const demo = samplesAllowed(session);
  const load = getLoad(loadId);
  const fromGps = !!(visitId && gpsIn && gpsOut);
  const [type, setType] = useState<AccessorialType>(startType ?? 'detention');
  // Typed by hand: checked in at the appointment for the stop the driver is at, left now (lib/reportTimes).
  const [start] = useState(() => startingTimes(load));
  const [arrivedAt, setArrivedAt] = useState(() => (fromGps ? gpsIn! : start.arrivedAt));
  const [departedAt, setDepartedAt] = useState(() => (fromGps ? gpsOut! : start.departedAt));
  // A problem with the times is only said once the driver has changed one.
  const [timesTouched, setTimesTouched] = useState(false);
  // The clock, for "Left is in the future": read when the form opens and again whenever a time is changed.
  const [now, setNow] = useState(() => Date.now());
  const setArrived = (v: string) => { setTimesTouched(true); setNow(Date.now()); setArrivedAt(v); };
  const setDeparted = (v: string) => { setTimesTouched(true); setNow(Date.now()); setDepartedAt(v); };
  const changed = fromGps && (arrivedAt !== gpsIn || departedAt !== gpsOut);
  const [days, setDays] = useState(1);
  const [stopCity, setStopCity] = useState('');
  const [amount, setAmount] = useState('');
  const [early, setEarly] = useState<'early' | 'late'>('late');
  const [mins, setMins] = useState('60');
  const [note, setNote] = useState('');
  const [receipt, setReceipt] = useState<DocPage[]>([]);
  // AI reading of the first receipt photo (lumper, fuel): fills the amount for the driver to confirm.
  const [readingId, setReadingId] = useState<string | undefined>();
  const [reading, setReading] = useState<TicketReading | null>(null);
  const [readingBusy, setReadingBusy] = useState(false);
  const [flagged, setFlagged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<false | 'sent' | 'queued'>(false);
  const [err, setErr] = useState<string | null>(null);
  const { t } = useLang();

  if (!data.settings) return null; // opened from a link: wait for the first load
  if (!load) return <Screen><Empty icon="alert-circle-outline" title="Load not found" /></Screen>;

  const free = data.settings.rules.detention.freeHours ?? 2;
  const onSite = (new Date(departedAt).getTime() - new Date(arrivedAt).getTime()) / 6e4;
  const billable = billableDetentionHours(arrivedAt, departedAt, free);

  // Five minutes of slack for the phone's clock.
  const future = Date.parse(departedAt) > now + 5 * 6e4;
  const timeProblem = type !== 'detention' ? null : future ? t('Left is in the future. Set when you actually left.') : onSite <= 0 ? t('Left must be after checked in.') : null;
  const valid =
    (type === 'detention' && onSite > 0 && !future) ||
    type === 'layover' ||
    (type === 'extra_stop' && stopCity.trim()) ||
    ((type === 'fuel' || type === 'lumper') && Number(amount) > 0) ||
    type === 'tonu' ||
    (type === 'early_late' && Number(mins) > 0);

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
    const r = await reportAccessorial({
      loadId: load!.id,
      type,
      arrivedAt: type === 'detention' ? arrivedAt : undefined,
      departedAt: type === 'detention' ? departedAt : undefined,
      visitId: type === 'detention' && fromGps ? visitId : undefined,
      days: type === 'layover' ? days : undefined,
      stopCity: type === 'extra_stop' ? stopCity.trim() : undefined,
      amountPaid: AMOUNT.includes(type) && Number(amount) > 0 ? Number(amount) : undefined,
      minutesOff: type === 'early_late' ? (early === 'early' ? -1 : 1) * Number(mins) : undefined,
      note: note.trim() || undefined,
      receipt: receipt.length ? receipt : undefined,
      readingId: (type === 'fuel' || type === 'lumper') ? readingId : undefined,
    });
    setSent(r);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not send. Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function addReceipt(p: DocPage) {
    const first = !receipt.length;
    setReceipt((r) => [...r, p]);
    if (!first || (type !== 'fuel' && type !== 'lumper') || p.uri.startsWith('sample:')) return;
    setReadingBusy(true);
    try {
      const res = await getApi().readTicket(type, [p]);
      setReading(res.reading);
      if (res.reading.status === 'read') {
        setReadingId(res.readingId);
        setReceipt((r) => markUploaded([r[0]], res).concat(r.slice(1)));
        setAmount((typed) => {
          const f = prefillAmount(res.reading, typed);
          if (f.filled) setFlagged(f.flagged);
          return f.amount;
        });
      } else if (res.readingId) {
        // Not read (AI off or unsure): the photo is stored anyway, so it still isn't uploaded twice.
        setReadingId(res.readingId);
        setReceipt((r) => markUploaded([r[0]], res).concat(r.slice(1)));
      }
    } catch {
      // No signal: the driver types the amount; the office reads the receipt when it arrives.
    } finally {
      setReadingBusy(false);
    }
  }

  if (sent) {
    return (
      <Screen scroll={false} contentStyle={{ alignItems: 'center', justifyContent: 'center' }} footer={<Button title={t('Done')} variant="dark" onPress={() => router.back()} />}>
        <View style={{ width: 72, height: 72, borderRadius: 36, backgroundColor: sent === 'queued' ? colors.amberSoft : colors.greenSoft, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name={sent === 'queued' ? 'cloud-upload-outline' : 'checkmark'} size={36} color={sent === 'queued' ? colors.amber : colors.green} />
        </View>
        <H2 style={{ textAlign: 'center', marginTop: 12 }}>{sent === 'queued' ? t('Saved on this phone') : `${t(ACCESSORIAL_LABELS[type])} ${t('sent to the office')}`}</H2>
        <Muted style={{ textAlign: 'center' }}>{sent === 'queued' ? t("No signal right now. It sends by itself when you're back in coverage.") : t("They'll review it and you'll see it on your Pay tab once approved.")}</Muted>
      </Screen>
    );
  }

  // Lumper and fuel: the receipt is the point, so it sits right under the choice (not below the fold under Send).
  const needsReceipt = type === 'fuel' || type === 'lumper';
  const receiptBlock = (
    <>
      <SectionTitle title={type === 'fuel' || type === 'lumper' ? t('Receipt') : t('Photo (optional)')} />
      <HStack gap={10}>
        {receipt.map((p, i) => <PaperThumb key={i} page={p} width={64} />)}
        <Pressable accessibilityRole="button" accessibilityLabel={t('Add a receipt photo')}
          onPress={async () => { const p = await capturePage('camera', { allowSample: demo }); if (p) await addReceipt(p); }}
          onLongPress={demo ? () => setReceipt((r) => [...r, samplePage('receipt')]) : undefined}
          style={{ width: 64, height: 82, borderRadius: 6, borderWidth: 1.5, borderStyle: 'dashed', borderColor: colors.ink3, alignItems: 'center', justifyContent: 'center' }}
        >
          <Icon name="camera-outline" color={colors.ink2} />
        </Pressable>
      </HStack>
    </>
  );

  return (
    <Screen footer={<Button title={t('Send to office')} icon="paper-plane" disabled={!valid} loading={busy} onPress={submit} />}>
      <Muted>Load #{load.loadNumber}</Muted>
      <SectionTitle title={t('What happened?')} />
      <Chips value={type} onChange={setType} options={TYPES.map((x) => ({ value: x, label: t(ACCESSORIAL_LABELS[x]), icon: ACCESSORIAL_ICONS[x] }))} />
      {needsReceipt ? receiptBlock : null}

      {type === 'detention' ? (
        <>
          <SectionTitle title={t('Time on site')} />
          {fromGps ? (
            <HStack gap={8}>
              <Icon name="location" size={16} color={changed ? colors.amber : colors.green} />
              <Body style={{ flex: 1, color: changed ? colors.amber : colors.green, fontWeight: '600' }}>
                {changed ? t('You changed the GPS times. The office will see both.') : `${t('From GPS')}${place ? ` · ${place}` : ''}`}
              </Body>
            </HStack>
          ) : null}
          <DateStepper label={t('Checked in')} value={arrivedAt} onChange={setArrived} />
          <DateStepper label={t('Left')} value={departedAt} onChange={setDeparted} />
          {timeProblem && timesTouched ? <Muted style={{ color: colors.red, fontWeight: '600' }}>{timeProblem}</Muted> : null}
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
          <SectionTitle title={t('How many days?')} />
          <HStack gap={16} style={{ justifyContent: 'center' }}>
            <Pressable accessibilityRole="button" onPress={() => setDays(Math.max(1, days - 1))} style={roundBtn}><Icon name="remove" /></Pressable>
            <H2>{days} {days === 1 ? 'day' : 'days'}</H2>
            <Pressable accessibilityRole="button" onPress={() => setDays(days + 1)} style={roundBtn}><Icon name="add" /></Pressable>
          </HStack>
        </>
      ) : null}

      {type === 'extra_stop' ? <Field label={t('Where was the extra stop?')} value={stopCity} onChangeText={setStopCity} placeholder="Jackson, TN" /> : null}

      {type === 'fuel' || type === 'lumper' ? (
        <Field label={t('Amount you paid')} prefix="$" value={amount} onChangeText={(v) => { setAmount(v); setFlagged(false); }} keyboardType="decimal-pad" placeholder="0.00" flagged={flagged}
          hint={readingBusy ? t('Reading the receipt…') : flagged ? t('Not sure about this amount. Check it against the receipt.') : reading?.status === 'read' && reading.fields.amount ? t('Read from the receipt. Fix it if it is wrong.') : reading && reading.status !== 'read' && receipt.length ? t('Could not read the receipt. Type the amount.') : t('Add the receipt below')} />
      ) : null}
      {type === 'tonu' ? <Field label={t('TONU fee on the cancellation')} prefix="$" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" placeholder={String(data.settings.rules.tonu?.customerRate ?? 250)} hint={t('Leave empty to use your company rate')} /> : null}

      {type === 'early_late' ? (
        <>
          <Chips value={early} onChange={setEarly} options={[{ value: 'early', label: 'Picked up early' }, { value: 'late', label: 'Picked up late' }]} />
 <Field label={t('By how many minutes?')} value={mins} onChangeText={setMins} keyboardType="number-pad" suffix="min" />
        </>
      ) : null}

      <Field label={t('Note for the office')} value={note} onChangeText={setNote} placeholder={t('Who asked, what you were told…')} multiline />

      {needsReceipt ? null : receiptBlock}
      {err ? <Body style={{ color: colors.red, fontWeight: '600' }}>{err}</Body> : null}
    </Screen>
  );
}

const roundBtn = { width: 48, height: 48, borderRadius: 24, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, alignItems: 'center' as const, justifyContent: 'center' as const };
