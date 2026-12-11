import { router } from 'expo-router';
import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Linking, Pressable, StyleSheet, View } from 'react-native';
import { datUrl, rateConSourceLabel } from '../../lib/format';
import { getApi, type NewLoad, type RateConExtraction } from '../../api';
import { creditNudgeText, fmcsaLabel } from '../../lib/brokers';
import { DateStepper } from '../../components/DateStepper';
import { Banner, Body, Button, Card, Chips, Field, HStack, Icon, Label, Muted, PaperThumb, Screen, SectionTitle } from '../../components/ui';
import { capturePage, samplePage } from '../../lib/capture';
import { useStore } from '../../store/AppStore';
import { colors, radius } from '../../theme';
import { ApiError } from '../../api/http';
import type { DocPage, LoadSource, LoadStop } from '../../types';

const at = (days: number, h: number) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(h, 0, 0, 0);
  return d.toISOString();
};

export default function NewLoad() {
  const { data, createLoad, session } = useStore();
  const [stops, setStops] = useState<LoadStop[]>([]);
  const [coDriverId, setCoDriverId] = useState('');
  const [dup, setDup] = useState<string | null>(null);
  const [f, setF] = useState({
    loadNumber: '', pickupNumber: '', brokerId: data.brokers[0]?.id ?? '', driverId: '' as string,
    pickupCity: '', pickupAt: at(1, 8), deliveryCity: '', deliveryAt: at(2, 10),
    rate: '', driverPay: '', miles: '', commodity: '', weightLbs: '', notes: '',
  });
  const [flags, setFlags] = useState<Set<string>>(new Set());
  const [rateCon, setRateCon] = useState<DocPage[]>([]);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);

  const set = (k: keyof typeof f) => (v: string) => {
    setF((p) => ({ ...p, [k]: v }));
    setFlags((p) => {
      const n = new Set(p);
      n.delete(k);
      return n;
    });
  };

  const [aiMsg, setAiMsg] = useState<string | null>(null);
  const [readBy, setReadBy] = useState('');
  // FMCSA check of the MC on the rate con, and the email-domain hint (warnings only, never a block).
  const [vet, setVet] = useState<(RateConExtraction['brokerCheck'] & { brokerId?: string; brokerName?: string }) | null>(null);
  const [bookedFrom, setBookedFrom] = useState<LoadSource>('broker');
  const [sourceRef, setSourceRef] = useState('');
  async function readRateCon(source: 'camera' | 'library' | 'sample') {
    const page = source === 'sample' ? samplePage('ratecon') : await capturePage(source);
    if (!page) return;
    setRateCon([page]);
    setAiMsg(null);
    setReading(true);
    try {
      const { fields, lowConfidence, pages, stops: readStops, source: by, brokerCheck } = await getApi().extractRateCon([page]);
      setVet(brokerCheck ? { ...brokerCheck, brokerId: fields.brokerId, brokerName: fields.brokerName } : null);
      setReadBy(rateConSourceLabel(by));
      if (readStops?.length) setStops(readStops.map((x) => ({ city: x.city, type: x.type })));
      // The server keeps the uploaded page; the new load reuses it as its rate confirmation.
      if (pages?.length) setRateCon(pages);
      setF((p) => ({
        ...p,
        loadNumber: fields.loadNumber || p.loadNumber,
        pickupNumber: fields.pickupNumber || p.pickupNumber,
        brokerId: fields.brokerId ?? p.brokerId,
        pickupCity: fields.pickupCity || p.pickupCity,
        pickupAt: fields.pickupAt ?? p.pickupAt,
        deliveryCity: fields.deliveryCity || p.deliveryCity,
        deliveryAt: fields.deliveryAt ?? p.deliveryAt,
        rate: fields.rate != null ? String(fields.rate) : p.rate,
        miles: fields.miles != null ? String(fields.miles) : p.miles,
        commodity: fields.commodity ?? p.commodity,
        weightLbs: fields.weightLbs != null ? String(fields.weightLbs) : p.weightLbs,
      }));
      setFlags(new Set(lowConfidence as string[]));
      if (!fields.brokerId && fields.brokerName) setAiMsg(`Broker on the rate con: ${fields.brokerName}. Pick it below or add it under Brokers.`);
    } catch (e) {
      setAiMsg(`${e instanceof Error ? e.message : 'Could not read it'} The page is still attached; fill in the details by hand.`);
    } finally {
      setReading(false);
    }
  }

  const num = (s: string) => (s.trim() ? Number(s.replace(/[^0-9.]/g, '')) : undefined);
  const errors = {
    loadNumber: !f.loadNumber.trim(),
    pickupCity: !f.pickupCity.trim(),
    deliveryCity: !f.deliveryCity.trim(),
    rate: !num(f.rate),
    dates: new Date(f.deliveryAt) < new Date(f.pickupAt),
    stops: stops.some((x) => !x.city.trim()),
  };
  const invalid = Object.values(errors).some(Boolean);

  async function save(allowDuplicate = false) {
    setTried(true);
    if (invalid) return;
    setSaving(true);
    setDup(null);
    const input: NewLoad = {
      loadNumber: f.loadNumber.trim(), pickupNumber: f.pickupNumber.trim(), brokerId: f.brokerId,
      driverId: f.driverId || undefined, pickupCity: f.pickupCity.trim(), pickupAt: f.pickupAt,
      deliveryCity: f.deliveryCity.trim(), deliveryAt: f.deliveryAt, rate: num(f.rate)!,
      driverPay: num(f.driverPay), miles: num(f.miles), commodity: f.commodity || undefined,
      weightLbs: num(f.weightLbs), notes: f.notes || undefined,
      coDriverId: f.driverId && coDriverId && coDriverId !== f.driverId ? coDriverId : undefined,
      stops: stops.length ? stops.map((x) => ({ ...x, city: x.city.trim() })) : undefined,
      allowDuplicate: allowDuplicate || undefined,
      source: bookedFrom,
      sourceRef: sourceRef.trim() || undefined,
    };
    try {
      const load = await createLoad(input, rateCon);
      router.replace(`/load/${load.id}`);
    } catch (e) {
      // Same load number already booked: ask before booking it twice.
      if ((e instanceof ApiError && e.status === 409 && e.data?.duplicate) || (e as { status?: number })?.status === 409) setDup(e instanceof Error ? e.message : 'Already booked');
      else setAiMsg(e instanceof Error ? e.message : 'Could not book the load');
    } finally {
      setSaving(false);
    }
  }

  /** One line under the broker: FMCSA status (from the rate con, else the last check), email hint, credit nudge. */
  function brokerLines() {
    const b = data.brokers.find((x) => x.id === f.brokerId);
    const fromRateCon = vet && (!vet.brokerId || vet.brokerId === f.brokerId) ? vet : null;
    const out: ReactNode[] = [];
    const c = fromRateCon?.fmcsa;
    if (c) {
      const bad = c.status === 'not_authorised' || c.status === 'out_of_service';
      const name = c.legalName ? ` · FMCSA name: ${c.legalName}${fromRateCon?.brokerName ? ` (rate con: ${fromRateCon.brokerName})` : ''}` : '';
      if (c.status === 'error')
        out.push(<Banner key="f" tone="amber" icon="shield-outline" title="Couldn't check FMCSA (try again)" body={c.lastGood ? `Last good check: ${fmcsaLabel(c.lastGood.status)} on ${new Date(c.lastGood.checkedAt).toLocaleDateString()}.` : undefined} />);
      else out.push(<Banner key="f" tone={bad ? 'red' : c.status === 'authorised' ? 'green' : 'amber'} icon="shield-checkmark-outline" title={`FMCSA: ${fmcsaLabel(c.status, c.brokerAuthority)}${name}`} body={c.status === 'not_found' ? 'This MC is not in FMCSA data. Ask the broker before booking.' : bad ? 'You can still book. Check with the broker first.' : undefined} />);
    } else if (b?.fmcsaStatus && b.fmcsaStatus !== 'authorised') {
      out.push(<Banner key="f" tone={b.fmcsaStatus === 'not_found' ? 'amber' : 'red'} icon="shield-outline" title={`FMCSA: ${fmcsaLabel(b.fmcsaStatus)}${b.fmcsaCheckedAt ? ` (checked ${new Date(b.fmcsaCheckedAt).toLocaleDateString()})` : ''}`} />);
    }
    if (fromRateCon?.emailMismatch)
      out.push(<Banner key="e" tone="amber" icon="mail-unread-outline" title={`Rate con email is @${fromRateCon.emailMismatch.rateCon}, but this broker bills from @${fromRateCon.emailMismatch.saved}.`} body="Could be someone posing as the broker. Call the number on FMCSA's record to check." />);
    const nudge = b ? creditNudgeText(b) : null;
    if (nudge) out.push(<Banner key="c" tone={b?.creditNudge === 'declined' ? 'red' : 'neutral'} icon="card-outline" title={nudge} action="Open broker" onAction={() => router.push(`/broker/${b!.id}`)} />);
    return out;
  }

  return (
    <Screen
      footer={
        <>
          {tried && invalid ? (
            <Muted style={{ color: colors.red, textAlign: 'center' }}>
              {errors.dates ? 'Delivery is before pickup. Check the dates.' : errors.stops ? 'Every extra stop needs a city.' : 'Fill in the load number, both cities and the rate.'}
            </Muted>
          ) : null}
          <Button title="Book load" icon="checkmark" onPress={() => save()} loading={saving} />
        </>
      }
    >
      {/* AI prefill — read the rate con and fill the form for the dispatcher to check */}
      <Card style={st.ai}>
        {reading ? (
          <HStack gap={12}>
            <ActivityIndicator color={colors.accent} />
            <View style={{ flex: 1 }}>
              <Body style={{ fontWeight: '700' }}>Reading the rate confirmation…</Body>
              <Muted>Load number, pickup number, stops, dates and rate</Muted>
            </View>
          </HStack>
        ) : rateCon.length ? (
          <HStack gap={12}>
            <PaperThumb page={rateCon[0]} width={48} />
            <View style={{ flex: 1 }}>
              <Body style={{ fontWeight: '700' }}>Filled from the rate con</Body>
              <Muted>{flags.size ? `Check the ${flags.size} highlighted fields before booking.` : 'Check the details before booking.'}</Muted>
              {readBy ? <Muted style={{ fontSize: 12 }}>{readBy}</Muted> : null}
            </View>
            <Pressable accessibilityRole="button" onPress={() => { setRateCon([]); setFlags(new Set()); }} hitSlop={8}>
              <Icon name="close" color={colors.ink3} />
            </Pressable>
          </HStack>
        ) : (
          <>
            <HStack gap={8}>
              <Icon name="sparkles" size={18} color={colors.accent} />
              <Body style={{ fontWeight: '700', flex: 1 }}>Start from the rate confirmation</Body>
            </HStack>
            <Muted>Scan or upload it and the form fills itself. You check it, then book.</Muted>
            <HStack gap={8} style={{ marginTop: 4 }}>
              <Button small title="Scan" icon="scan-outline" variant="dark" onPress={() => readRateCon('camera')} style={{ flex: 1 }} />
              <Button small title="Upload" icon="image-outline" variant="secondary" onPress={() => readRateCon('library')} style={{ flex: 1 }} />
            </HStack>
            <Pressable accessibilityRole="button" onPress={() => readRateCon('sample')} hitSlop={6}>
              <Muted style={{ textAlign: 'center', textDecorationLine: 'underline' }}>Try with a sample rate con</Muted>
            </Pressable>
          </>
        )}
      </Card>

      {aiMsg ? <Banner tone="amber" title={aiMsg} /> : null}
      {dup ? <Banner tone="red" icon="copy-outline" title={dup} action="Book anyway" onAction={() => save(true)} /> : null}

      <SectionTitle title="Booked from" />
      <Chips<LoadSource>
        value={bookedFrom}
        onChange={setBookedFrom}
        options={[
          { value: 'broker', label: 'Broker direct', icon: 'call-outline' },
          { value: 'dat', label: 'DAT', icon: 'cloud-outline' },
          { value: 'other', label: 'Other' },
        ]}
      />
      {bookedFrom === 'dat' ? (
        <HStack gap={10} style={{ alignItems: 'flex-end' }}>
          <Field style={{ flex: 1 }} label="DAT reference (optional)" value={sourceRef} onChangeText={setSourceRef} autoCapitalize="characters" placeholder="Posting or reference #" />
          <Button small variant="secondary" title="Open DAT" icon="open-outline" onPress={() => Linking.openURL(datUrl(data.settings))} style={{ marginBottom: 4 }} />
        </HStack>
      ) : null}
      {bookedFrom === 'dat' ? <Muted>Book the load on DAT, then scan the broker's rate con above to fill this form.</Muted> : null}

      <SectionTitle title="Load" />
      <HStack gap={10} style={{ alignItems: 'flex-start' }}>
        <Field style={{ flex: 1 }} label="Load number" value={f.loadNumber} onChangeText={set('loadNumber')} autoCapitalize="characters" placeholder="SF-48213" flagged={flags.has('loadNumber')} hint={tried && errors.loadNumber ? 'Required' : undefined} />
        <Field style={{ flex: 1 }} label="Pickup number" value={f.pickupNumber} onChangeText={set('pickupNumber')} autoCapitalize="characters" placeholder="PU 77120" flagged={flags.has('pickupNumber')} />
      </HStack>
      <Label style={{ marginTop: 4 }}>Broker</Label>
      <Chips value={f.brokerId} onChange={set('brokerId')} options={data.brokers.map((b) => ({ value: b.id, label: b.name }))} />
      {brokerLines()}

      <SectionTitle title="Pickup" />
      <Field label="City" value={f.pickupCity} onChangeText={set('pickupCity')} placeholder="Dallas, TX" flagged={flags.has('pickupCity')} hint={tried && errors.pickupCity ? 'Required' : undefined} />
      <DateStepper label="Scheduled" value={f.pickupAt} onChange={set('pickupAt')} flagged={flags.has('pickupAt')} />

      <SectionTitle title="Extra stops" action="Add a stop" onAction={() => setStops((s) => [...s, { city: '', type: 'delivery' }])} />
      {stops.length ? null : <Muted>Multi-pick or multi-drop? Add the stops between the first pickup and the final delivery.</Muted>}
      {stops.map((x, i) => (
        <Card key={i} style={{ gap: 8 }}>
          <HStack gap={10} style={{ alignItems: 'flex-start' }}>
            <Field style={{ flex: 1 }} label={`Stop ${i + 1} city`} value={x.city} onChangeText={(v) => setStops((s) => s.map((y, j) => (j === i ? { ...y, city: v } : y)))} placeholder="Jackson, TN" />
            <Pressable accessibilityRole="button" onPress={() => setStops((s) => s.filter((_, j) => j !== i))} hitSlop={8} style={{ marginTop: 30 }} accessibilityLabel="Remove stop">
              <Icon name="trash-outline" color={colors.ink3} />
            </Pressable>
          </HStack>
          <Chips<'pickup' | 'delivery'> value={x.type} onChange={(v) => setStops((s) => s.map((y, j) => (j === i ? { ...y, type: v } : y)))} options={[{ value: 'pickup', label: 'Pickup' }, { value: 'delivery', label: 'Drop' }]} />
        </Card>
      ))}

      <SectionTitle title="Delivery" />
      <Field label="City" value={f.deliveryCity} onChangeText={set('deliveryCity')} placeholder="Atlanta, GA" flagged={flags.has('deliveryCity')} hint={tried && errors.deliveryCity ? 'Required' : undefined} />
      <DateStepper label="Scheduled" value={f.deliveryAt} onChange={set('deliveryAt')} flagged={flags.has('deliveryAt')} />

      <SectionTitle title="Money" />
      <HStack gap={10} style={{ alignItems: 'flex-start' }}>
        <Field style={{ flex: 1 }} label="Agreed rate" prefix="$" value={f.rate} onChangeText={set('rate')} keyboardType="decimal-pad" placeholder="3,500" flagged={flags.has('rate')} hint={tried && errors.rate ? 'Required' : 'Carries to the invoice'} />
        <Field style={{ flex: 1 }} label="Driver pay" prefix="$" value={f.driverPay} onChangeText={set('driverPay')} keyboardType="decimal-pad" placeholder="Optional" hint="Hidden from customer" />
      </HStack>

      <SectionTitle title="Driver" />
      <Chips
        value={f.driverId}
        onChange={set('driverId')}
        options={[
          { value: '', label: 'Assign later' },
          // Owner-operators book and drive: they can put themselves on the load.
          ...(session?.userId ? [{ value: session.userId, label: 'Me (I drive)' }] : []),
          ...data.drivers.map((d) => ({ value: d.id, label: d.name })),
        ]}
      />
      {f.driverId && data.drivers.length > 1 ? (
        <>
          <Label style={{ marginTop: 4 }}>Team co-driver (optional)</Label>
          <Chips value={coDriverId} onChange={setCoDriverId} options={[{ value: '', label: 'None' }, ...data.drivers.filter((d) => d.id !== f.driverId).map((d) => ({ value: d.id, label: d.name }))]} />
        </>
      ) : null}

      <SectionTitle title="Freight (optional)" />
      <HStack gap={10}>
        <Field style={{ flex: 1 }} label="Miles" value={f.miles} onChangeText={set('miles')} keyboardType="number-pad" />
        <Field style={{ flex: 1 }} label="Weight" suffix="lbs" value={f.weightLbs} onChangeText={set('weightLbs')} keyboardType="number-pad" />
      </HStack>
      <Field label="Commodity" value={f.commodity} onChangeText={set('commodity')} />
      <Field label="Notes for the driver" value={f.notes} onChangeText={set('notes')} multiline />

      {!rateCon.length ? (
        <Banner tone="neutral" icon="document-attach-outline" title="No rate confirmation attached" body="You can add it later from the load. It's needed before invoicing." />
      ) : null}
    </Screen>
  );
}

const st = StyleSheet.create({
  ai: { gap: 8, borderColor: colors.accentSoft, borderWidth: 1, backgroundColor: '#FFF8F3', borderRadius: radius.lg },
});
