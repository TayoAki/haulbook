import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { BOARD_NAMES, isBoard, rateConSourceLabel } from '../../lib/format';
import { getApi, type NewLoad, type RateConExtraction } from '../../api';
import { creditNudgeText, fmcsaLabel } from '../../lib/brokers';
import { DetentionTermsLine } from '../../components/detention';
import { DateStepper } from '../../components/DateStepper';
import { DocPageView, PagesModal } from '../../components/PdfPages';
import { daysAfterPickup, deliveryOnDay } from '../../lib/bookingDates';
import { basisLabel } from '../../lib/settlements';
import { OpenBoards, PostingBanner, SavedPostings } from '../../components/SavedPostings';
import { BookMilesPanel, useMilesQuote } from '../../components/miles';
import { perMile } from '../../lib/miles';
import { rpm } from '../../lib/rpm';
import { HoursLine, useEldHours } from '../../components/eld';
import { Banner, Body, Button, Card, Chips, Field, HStack, Icon, Label, Muted, PaperThumb, Screen, SectionTitle, s as uiStyles, useWide } from '../../components/ui';
import { LoadNeedsFields, QuoteSuggestedTrucks, emptyNeeds, needsBody, type NeedsForm } from '../../components/truckMatch';
import { equipmentFromText } from '../../lib/equipment';
import { capturePage, samplePage, samplesAllowed } from '../../lib/capture';
import { useStore } from '../../store/AppStore';
import { colors, radius } from '../../theme';
import { ApiError } from '../../api/http';
import type { DaysToPay, DocPage, LoadSource, LoadStop, SavedPosting } from '../../types';
import { daysToPayLines } from '../../lib/collections';

const at = (days: number, h: number) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(h, 0, 0, 0);
  return d.toISOString();
};

export default function NewLoad() {
  const { data, createLoad, session, attachRateConDraft, addBroker } = useStore();
  // Opened from "Rate cons by email": the draft fills the form, and booking closes it.
  const { draft: draftId } = useLocalSearchParams<{ draft?: string }>();
  const draft = draftId ? data.rateConDrafts?.find((d) => d.id === draftId) : undefined;
  const [stops, setStops] = useState<LoadStop[]>([]);
  const [coDriverId, setCoDriverId] = useState('');
  // Truck match: what the load needs (optional). A rate con that names the equipment fills it.
  const [needs, setNeeds] = useState<NeedsForm>(emptyNeeds());
  const wide = useWide();
  const [coDriverPay, setCoDriverPay] = useState('');
  const [dup, setDup] = useState<string | null>(null);
  // How long the picked broker took to pay, and its FMCSA authority when known.
  const [dtp, setDtp] = useState<Record<string, DaysToPay>>({});
  useEffect(() => { getApi().daysToPay().then(setDtp).catch(() => setDtp({})); }, []);
  const [f, setF] = useState({
    loadNumber: '', pickupNumber: '', brokerId: data.brokers[0]?.id ?? '', driverId: '' as string,
    pickupCity: '', pickupAt: at(1, 8), deliveryCity: '', deliveryAt: at(2, 10),
    rate: '', driverPay: '', miles: '', commodity: '', weightLbs: '', notes: '',
    // Fuel surcharge is part of the agreed rate; delivery number and reefer setting are for the driver.
    fuelSurcharge: '', deliveryNumber: '', temperature: '',
    // Plan 07: facility name and street address of the pickup and delivery (for GPS arrival times and "Open in Maps").
    pickupFacilityName: '', pickupAddress: '', deliveryFacilityName: '', deliveryAddress: '',
  });
  const [flags, setFlags] = useState<Set<string>>(new Set());
  const [rateCon, setRateCon] = useState<DocPage[]>([]);
  // The rate con next to the form. null = not chosen yet: open beside the form when the window has room for both.
  const [rateConOpen, setRateConOpen] = useState<boolean | null>(null);
  const { width: windowWidth } = useWindowDimensions();
  // Driver pay comes from each driver's pay rule (Settings). The box for one load's pay opens only when asked for.
  const [payOpen, setPayOpen] = useState(false);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);

  // Miles: typed, read off the rate con, or the truck route (worked out on the server).
  const [milesFrom, setMilesFrom] = useState<'rate_con' | 'typed'>('typed');
  const [milesChoice, setMilesChoice] = useState<'agreed' | 'route'>('agreed');
  const set = (k: keyof typeof f) => (v: string) => {
    if (k === 'miles') { setMilesFrom('typed'); setMilesChoice('agreed'); }
    setF((p) => ({ ...p, [k]: v }));
    setFlags((p) => {
      const n = new Set(p);
      n.delete(k);
      return n;
    });
  };

  const [aiMsg, setAiMsg] = useState<string | null>(null);
  /** A broker named on the rate con that isn't on file yet: offered as "Add this broker". */
  const [newBroker, setNewBroker] = useState<{ name: string; email?: string; mc?: string } | null>(null);
  const [addingBroker, setAddingBroker] = useState(false);
  const [readBy, setReadBy] = useState('');
  // FMCSA check of the MC on the rate con, and the email-domain hint (warnings only, never a block).
  const [vet, setVet] = useState<(RateConExtraction['brokerCheck'] & { brokerId?: string; brokerName?: string }) | null>(null);
  const [bookedFrom, setBookedFrom] = useState<LoadSource>('broker');
  const [sourceRef, setSourceRef] = useState('');

  // Saved postings: "Book it" pre-fills the form; saving the load links the posting to it.
  const [postings, setPostings] = useState<SavedPosting[]>([]);
  const [posting, setPosting] = useState<SavedPosting | null>(null);
  const [booking, setBooking] = useState<string | null>(null);
  /** What the posting filled in, so a later rate con scan can highlight what it changed. */
  const [prefill, setPrefill] = useState<{ pickupCity?: string; deliveryCity?: string; pickupAt?: string; brokerId?: string }>({});
  const loadPostings = useCallback(() => { getApi().savedPostings().then(setPostings).catch(() => setPostings([])); }, []);
  useEffect(loadPostings, [loadPostings, session?.token]);
  async function bookIt(p: SavedPosting) {
    setBooking(p.id);
    try {
      const d = await getApi().bookPosting(p.id);
      const pickupAt = d.pickupDate ? new Date(`${d.pickupDate}T08:00:00`).toISOString() : undefined;
      setF((x) => ({ ...x, pickupCity: d.pickupCity, deliveryCity: d.deliveryCity, pickupAt: pickupAt ?? x.pickupAt, brokerId: d.brokerId ?? x.brokerId }));
      setPrefill({ pickupCity: d.pickupCity, deliveryCity: d.deliveryCity, pickupAt, brokerId: d.brokerId });
      setBookedFrom(d.source);
      setSourceRef(d.sourceRef);
      setPosting(p);
      setFlags(new Set());
      setAiMsg(!d.brokerId && d.brokerName ? `Broker on the posting: ${d.brokerName}. Pick it below or add it under Brokers.` : null);
    } catch (e) {
      setAiMsg(e instanceof Error ? e.message : 'Could not open the posting');
    } finally {
      setBooking(null);
    }
  }
  function clearPosting() {
    setPosting(null);
    setPrefill({});
  }

  /** Put a reading (from "Read rate con" or an emailed draft) into the form. */
  function fill({ fields, lowConfidence, pages, stops: readStops, source: by, brokerCheck }: RateConExtraction) {
    setVet(brokerCheck ? { ...brokerCheck, brokerId: fields.brokerId, brokerName: fields.brokerName } : null);
    setReadBy(rateConSourceLabel(by));
    if (readStops?.length) setStops(readStops.map((x) => ({ city: x.city, type: x.type, address: x.address, name: x.name })));
    // The server keeps the uploaded page; the new load reuses it as its rate confirmation.
    if (pages?.length) setRateCon(pages);
    const eq = equipmentFromText((fields as { needsEquipment?: string; equipment?: string }).needsEquipment ?? (fields as { equipment?: string }).equipment);
    if (eq) setNeeds((n) => ({ ...n, needsEquipment: eq }));
    setF((p) => ({
      ...p,
      loadNumber: fields.loadNumber || p.loadNumber,
      pickupNumber: fields.pickupNumber || p.pickupNumber,
      // A broker that isn't on file clears the pick: the load must not go to whichever broker was picked before.
      brokerId: fields.brokerId ?? (fields.brokerName ? '' : p.brokerId),
      pickupCity: fields.pickupCity || p.pickupCity,
      pickupAt: fields.pickupAt ?? p.pickupAt,
      deliveryCity: fields.deliveryCity || p.deliveryCity,
      deliveryAt: fields.deliveryAt ?? p.deliveryAt,
      rate: fields.rate != null ? String(fields.rate) : p.rate,
      miles: fields.miles != null ? String(fields.miles) : p.miles,
      commodity: fields.commodity ?? p.commodity,
      weightLbs: fields.weightLbs != null ? String(fields.weightLbs) : p.weightLbs,
      pickupAddress: fields.pickupAddress || p.pickupAddress,
      pickupFacilityName: fields.pickupFacilityName || p.pickupFacilityName,
      deliveryAddress: fields.deliveryAddress || p.deliveryAddress,
      deliveryFacilityName: fields.deliveryFacilityName || p.deliveryFacilityName,
      fuelSurcharge: fields.fuelSurcharge != null ? String(fields.fuelSurcharge) : p.fuelSurcharge,
      deliveryNumber: fields.deliveryNumber || p.deliveryNumber,
      temperature: fields.temperature || p.temperature,
      // Instructions printed for the driver (check-in calls, tarps, seals) start the driver's notes.
      notes: p.notes || fields.notes || '',
    }));
    if (fields.miles != null) { setMilesFrom('rate_con'); setMilesChoice('agreed'); }
    // On a form filled from a saved posting, also highlight what the rate con changed.
    const low = new Set<string>(lowConfidence as string[]);
    const norm = (v?: string) => (v ?? '').trim().toLowerCase();
    if (prefill.pickupCity && fields.pickupCity && norm(fields.pickupCity) !== norm(prefill.pickupCity)) low.add('pickupCity');
    if (prefill.deliveryCity && fields.deliveryCity && norm(fields.deliveryCity) !== norm(prefill.deliveryCity)) low.add('deliveryCity');
    if (prefill.pickupAt && fields.pickupAt && new Date(fields.pickupAt).toDateString() !== new Date(prefill.pickupAt).toDateString()) low.add('pickupAt');
    if (prefill.brokerId && fields.brokerId && fields.brokerId !== prefill.brokerId) low.add('brokerId');
    setFlags(low);
    if (!fields.brokerId && fields.brokerName) {
      setAiMsg(`${fields.brokerName} isn't in your brokers yet. Add it below, or pick the right one.`);
      setNewBroker({ name: fields.brokerName, email: fields.brokerEmail || undefined, mc: fields.brokerMc || undefined });
    } else setNewBroker(null);
  }

  const [filledFrom, setFilledFrom] = useState<string | null>(null);
  // Fill once per draft, as soon as it's in the data (a deep link can open before the data arrives).
  if (draft && filledFrom !== draft.id) {
    setFilledFrom(draft.id);
    fill({ fields: draft.fields as RateConExtraction['fields'], lowConfidence: draft.lowConfidence as RateConExtraction['lowConfidence'], pages: draft.pages, stops: draft.stops, source: draft.source });
    if (draft.reason) setAiMsg(draft.reason);
  }

  async function readRateCon(source: 'camera' | 'library' | 'sample') {
    const page = source === 'sample' ? samplePage('ratecon') : await capturePage(source, { pdf: true, allowSample: samplesAllowed(session) });
    if (!page) return;
    setRateCon([page]);
    setAiMsg(null);
    setReading(true);
    try {
      fill(await getApi().extractRateCon([page]));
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
  const typedMiles = num(f.miles);
  // The rate con beside the form: a wide window has room for both; elsewhere it opens over the form.
  const canDock = windowWidth >= 1180;
  const rateConShown = rateCon.length > 0 && (rateConOpen ?? canDock);
  // Driver pay comes from each driver's pay rule. An amount already typed for this load is never hidden.
  const driver = data.drivers.find((d) => d.id === f.driverId);
  const coDriver = f.driverId && coDriverId !== f.driverId ? data.drivers.find((d) => d.id === coDriverId) : undefined;
  const showPay = payOpen || !!f.driverPay.trim() || !!coDriverPay.trim();
  const useRoute = milesChoice === 'route' || !typedMiles;
  const milesOn = !!data.settings?.autoMiles;
  const { quote, busy: quoting, error: quoteError } = useMilesQuote(
    milesOn && f.pickupCity.trim() && f.deliveryCity.trim()
      ? {
          pickupCity: f.pickupCity.trim(), deliveryCity: f.deliveryCity.trim(), pickupAt: f.pickupAt,
          stops: stops.filter((x) => x.city.trim()).map((x) => ({ city: x.city.trim() })),
          driverId: f.driverId || undefined, rate: num(f.rate) ?? 0,
          miles: useRoute ? undefined : typedMiles, milesSource: useRoute ? undefined : milesFrom,
        }
      : null,
  );

  async function save(allowDuplicate = false) {
    setTried(true);
    if (invalid) return;
    setSaving(true);
    setDup(null);
    const input: NewLoad = {
      loadNumber: f.loadNumber.trim(), pickupNumber: f.pickupNumber.trim(), brokerId: f.brokerId,
      driverId: f.driverId || undefined, pickupCity: f.pickupCity.trim(), pickupAt: f.pickupAt,
      deliveryCity: f.deliveryCity.trim(), deliveryAt: f.deliveryAt, rate: num(f.rate)!,
      driverPay: num(f.driverPay), commodity: f.commodity || undefined,
      // Truck route picked (or nothing typed): the server works the miles out after saving.
      ...(useRoute ? {} : { miles: typedMiles, milesSource: milesFrom }),
      weightLbs: num(f.weightLbs), notes: f.notes || undefined,
      fuelSurcharge: num(f.fuelSurcharge), deliveryNumber: f.deliveryNumber.trim() || undefined, temperature: f.temperature.trim() || undefined,
      ...needsBody(needs),
      pickupAddress: f.pickupAddress.trim() || undefined, pickupFacilityName: f.pickupFacilityName.trim() || undefined,
      deliveryAddress: f.deliveryAddress.trim() || undefined, deliveryFacilityName: f.deliveryFacilityName.trim() || undefined,
      coDriverId: f.driverId && coDriverId && coDriverId !== f.driverId ? coDriverId : undefined,
      coDriverPay: f.driverId && coDriverId && coDriverId !== f.driverId ? num(coDriverPay) : undefined,
      stops: stops.length ? stops.map((x) => ({ ...x, city: x.city.trim() })) : undefined,
      allowDuplicate: allowDuplicate || undefined,
      source: bookedFrom,
      sourceRef: sourceRef.trim() || undefined,
      draftId: draft?.id,
      postingId: posting?.id,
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

  const form = (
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
      <SavedPostings settings={data.settings} postings={postings.filter((p) => p.id !== posting?.id)} onBook={bookIt} onChanged={loadPostings} booking={booking} />
      {posting ? <PostingBanner postingRef={posting.ref} board={posting.board} onClear={clearPosting} /> : null}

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
            <Pressable accessibilityRole="button" accessibilityLabel="View the rate con" onPress={() => setRateConOpen(true)} hitSlop={6}>
              <PaperThumb page={rateCon[0]} width={48} />
            </Pressable>
            <View style={{ flex: 1 }}>
              <Body style={{ fontWeight: '700' }}>Filled from the rate con</Body>
              <Muted>{flags.size ? `Check the ${flags.size} highlighted fields before booking.` : 'Check the details before booking.'}</Muted>
              {readBy ? <Muted style={{ fontSize: 12 }}>{readBy}</Muted> : null}
              {rateConShown ? null : (
                <Pressable accessibilityRole="button" onPress={() => setRateConOpen(true)} hitSlop={6} style={{ alignSelf: 'flex-start', marginTop: 2 }}>
                  <Text style={uiStyles.link}>View the rate con</Text>
                </Pressable>
              )}
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Remove the rate con" onPress={() => { setRateCon([]); setFlags(new Set()); setRateConOpen(null); }} hitSlop={8}>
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
            {samplesAllowed(session) ? (
              <Pressable accessibilityRole="button" onPress={() => readRateCon('sample')} hitSlop={6}>
                <Muted style={{ textAlign: 'center', textDecorationLine: 'underline' }}>Try with a sample rate con</Muted>
              </Pressable>
            ) : null}
          </>
        )}
      </Card>

      {draft ? (
        <Banner tone={draft.knownSender ? 'blue' : 'amber'} icon="mail-outline" title={`Emailed by ${draft.fromAddr || 'unknown sender'}`}
          body={draft.knownSender ? draft.subject : `Unknown sender. Check this is a real rate con before booking. ${draft.subject}`} />
      ) : null}
      {draft?.duplicateOf ? (
        <Banner tone="red" icon="copy-outline" title={`#${draft.duplicateOf.loadNumber} is already booked`} body="A revised rate con? Attach it to that load instead of booking a second one." action="Attach"
          onAction={async () => { await attachRateConDraft(draft.id); router.replace(`/load/${draft.duplicateOf!.loadId}`); }} />
      ) : null}
      {aiMsg ? <Banner tone="amber" title={aiMsg} /> : null}
      {dup ? <Banner tone="red" icon="copy-outline" title={dup} action="Book anyway" onAction={() => save(true)} /> : null}

      <SectionTitle title="Booked from" />
      <Chips<LoadSource>
        value={bookedFrom}
        onChange={setBookedFrom}
        options={[
          { value: 'broker', label: 'Broker direct', icon: 'call-outline' },
          { value: 'dat', label: 'DAT', icon: 'cloud-outline' },
          { value: 'truckstop', label: 'Truckstop', icon: 'cloud-outline' },
          { value: '123loadboard', label: '123Loadboard', icon: 'cloud-outline' },
          { value: 'other', label: 'Other' },
        ]}
      />
      {isBoard(bookedFrom) ? (
        <>
          <Field label={`${BOARD_NAMES[bookedFrom]} reference (optional)`} value={sourceRef} onChangeText={setSourceRef} autoCapitalize="characters" placeholder="Posting or reference #" />
          <OpenBoards settings={data.settings} only={bookedFrom} />
          <Muted>Book the load on {BOARD_NAMES[bookedFrom]}, then scan the broker's rate con above to fill this form.</Muted>
        </>
      ) : null}

      <SectionTitle title="Load" />
      <HStack gap={10} style={{ alignItems: 'flex-start' }}>
        <Field style={{ flex: 1 }} label="Load number" value={f.loadNumber} onChangeText={set('loadNumber')} autoCapitalize="characters" placeholder="SF-48213" flagged={flags.has('loadNumber')} hint={tried && errors.loadNumber ? 'Required' : undefined} />
        <Field style={{ flex: 1 }} label="Pickup number" value={f.pickupNumber} onChangeText={set('pickupNumber')} autoCapitalize="characters" placeholder="PU 77120" flagged={flags.has('pickupNumber')} />
      </HStack>
      <Label style={{ marginTop: 4 }}>Broker</Label>
      <Chips value={f.brokerId} onChange={set('brokerId')} options={data.brokers.map((b) => ({ value: b.id, label: b.name }))} />
      {newBroker && !f.brokerId ? (
        <Button small variant="secondary" icon="add" title={`Add ${newBroker.name} as a broker`} loading={addingBroker} style={{ alignSelf: 'flex-start' }}
          onPress={async () => {
            setAddingBroker(true);
            try {
              const b = await addBroker(newBroker);
              setF((p) => ({ ...p, brokerId: b.id }));
              setNewBroker(null);
              setAiMsg(`${b.name} added${newBroker.email ? ` with ${newBroker.email} from the rate con` : ''}. Check its billing email and payment terms on the Brokers page.`);
            } catch (e) {
              setAiMsg(e instanceof Error ? e.message : 'Could not add the broker');
            } finally {
              setAddingBroker(false);
            }
          }} />
      ) : null}
      {brokerLines()}
      {flags.has('brokerId') ? <Muted style={{ color: colors.amber }}>The rate con names a different broker than the posting. Check it.</Muted> : null}
      <BrokerFacts broker={data.brokers.find((b) => b.id === f.brokerId)} dtp={dtp[f.brokerId]} showAuthority={!data.settings?.integrations?.fmcsa} />
      <DetentionTermsLine broker={data.brokers.find((b) => b.id === f.brokerId)} />

      <SectionTitle title="Pickup" />
      <Field label="City" value={f.pickupCity} onChangeText={set('pickupCity')} placeholder="Dallas, TX" flagged={flags.has('pickupCity')} hint={tried && errors.pickupCity ? 'Required' : undefined} />
      <Field label="Shipper / facility" value={f.pickupFacilityName} onChangeText={set('pickupFacilityName')} placeholder="Acme Foods DC" />
      <Field label="Street address" value={f.pickupAddress} onChangeText={set('pickupAddress')} placeholder="4606 Commerce Dr, Nashville, TN 37211" flagged={flags.has('pickupAddress')} hint="For arrival times and maps. Saved facilities are reused." />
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
          <Field label="Street address" value={x.address ?? ''} onChangeText={(v) => setStops((s) => s.map((y, j) => (j === i ? { ...y, address: v } : y)))} placeholder="Optional" />
          <Chips<'pickup' | 'delivery'> value={x.type} onChange={(v) => setStops((s) => s.map((y, j) => (j === i ? { ...y, type: v } : y)))} options={[{ value: 'pickup', label: 'Pickup' }, { value: 'delivery', label: 'Drop' }]} />
        </Card>
      ))}

      <SectionTitle title="Delivery" />
      <Field label="City" value={f.deliveryCity} onChangeText={set('deliveryCity')} placeholder="Atlanta, GA" flagged={flags.has('deliveryCity')} hint={tried && errors.deliveryCity ? 'Required' : undefined} />
      <Field label="Receiver / facility" value={f.deliveryFacilityName} onChangeText={set('deliveryFacilityName')} placeholder="Great Plains Packaging" />
      <Field label="Street address" value={f.deliveryAddress} onChangeText={set('deliveryAddress')} placeholder="9035 Industrial Pkwy, Atlanta, GA 30336" flagged={flags.has('deliveryAddress')} />
      <DateStepper label="Scheduled" value={f.deliveryAt} onChange={set('deliveryAt')} flagged={flags.has('deliveryAt')} />
      {/* Straight-through runs deliver the day they load: one tap instead of stepping the date back. */}
      <Chips<string>
        value={String(daysAfterPickup(f.pickupAt, f.deliveryAt))}
        onChange={(v) => set('deliveryAt')(deliveryOnDay(f.pickupAt, f.deliveryAt, Number(v)))}
        options={[{ value: '0', label: 'Same day' }, { value: '1', label: 'Next day' }, { value: '2', label: '2 days later' }]}
      />
      <Field label="Delivery number (optional)" value={f.deliveryNumber} onChangeText={set('deliveryNumber')} autoCapitalize="characters" placeholder="Appointment or PO number" hint="Shown to the driver with the delivery" />

      <SectionTitle title="Money" />
      <HStack gap={10} style={{ alignItems: 'flex-start' }}>
        <Field style={{ flex: 1 }} label="Agreed rate" prefix="$" value={f.rate} onChangeText={set('rate')} keyboardType="decimal-pad" placeholder="3,500" flagged={flags.has('rate')} hint={tried && errors.rate ? 'Required' : 'Carries to the invoice'} />
      </HStack>
      <Field label="Fuel surcharge (part of the rate)" prefix="$" value={f.fuelSurcharge} onChangeText={set('fuelSurcharge')} keyboardType="decimal-pad" placeholder="Optional"
        hint={num(f.fuelSurcharge) && num(f.rate) ? `Invoice: line haul $${(num(f.rate)! - num(f.fuelSurcharge)!).toFixed(2)} + fuel surcharge $${num(f.fuelSurcharge)!.toFixed(2)}` : 'Only if the rate con lists it separately'} />
      <Field label="Miles" value={f.miles} onChangeText={set('miles')} keyboardType="number-pad" flagged={flags.has('miles')}
        placeholder={milesOn ? 'Blank = truck route miles' : 'Optional'} hint={typedMiles && milesFrom === 'rate_con' ? 'From the rate con' : undefined} />
      {milesOn ? (
        <BookMilesPanel quote={quote} busy={quoting} error={quoteError} agreed={typedMiles} agreedLabel={milesFrom === 'rate_con' ? 'Rate con' : 'Typed'} choice={milesChoice} onChoice={setMilesChoice} />
      ) : typedMiles && num(f.rate) ? (
        <Muted>{perMile(rpm({ rate: num(f.rate)!, miles: typedMiles }).loaded)} loaded</Muted>
      ) : null}

      <SectionTitle title="Needs (optional)" />
      <LoadNeedsFields value={needs} onChange={setNeeds} wide={wide} />

      <SectionTitle title="Driver" />
      {session?.mode === 'live' && session?.role === 'office' ? (
        <>
          <Label>Suggested trucks</Label>
          <QuoteSuggestedTrucks picked={f.driverId} onUse={set('driverId')}
            input={f.pickupCity.trim() && f.deliveryCity.trim() && f.pickupAt && f.deliveryAt
              ? { pickupCity: f.pickupCity.trim(), deliveryCity: f.deliveryCity.trim(), pickupAt: f.pickupAt, deliveryAt: f.deliveryAt, rate: num(f.rate) ?? undefined, miles: typedMiles ?? null, ...needsBody(needs) }
              : null} />
        </>
      ) : null}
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
      <PickerHours ids={data.drivers.map((d) => d.id)} names={data.drivers.map((d) => d.name)} enabled={session?.mode === 'live' && !!data.settings?.integrations.eld?.connected.length} />
      {f.driverId && data.drivers.length > 1 ? (
        <>
          <Label style={{ marginTop: 4 }}>Team co-driver (optional)</Label>
          <Chips value={coDriverId} onChange={setCoDriverId} options={[{ value: '', label: 'None' }, ...data.drivers.filter((d) => d.id !== f.driverId).map((d) => ({ value: d.id, label: d.name }))]} />
        </>
      ) : null}
      {driver ? (
        showPay ? (
          <>
            <Field label={`Pay for ${driver.name} on this load`} prefix="$" value={f.driverPay} onChangeText={set('driverPay')} keyboardType="decimal-pad"
              placeholder={driver.payBasis ? 'Empty = the pay rule' : 'Amount'} hint={driver.payBasis ? `Leave empty to use the pay rule: ${basisLabel(driver.payBasis)}. Never shown to the customer.` : 'For this load only. Never shown to the customer.'} />
            {coDriver ? <Field label={`Pay for ${coDriver.name} on this load`} prefix="$" value={coDriverPay} onChangeText={setCoDriverPay} keyboardType="decimal-pad" placeholder="Optional" hint="Empty: the co-driver's pay rule, or the driver pay split evenly" /> : null}
          </>
        ) : (
          <View style={{ gap: 4 }}>
            <HStack gap={8} style={{ flexWrap: 'wrap' }}>
              <Icon name="cash-outline" size={16} color={colors.ink3} />
              <Muted style={{ flexShrink: 1 }}>{driver.payBasis ? `Pay: ${basisLabel(driver.payBasis)}, from ${driver.name}'s pay rule.` : `${driver.name} has no pay rule yet.`}</Muted>
              {driver.payBasis ? null : (
                <Pressable accessibilityRole="button" onPress={() => router.push(`/driver-pay/${driver.id}`)} hitSlop={6}><Text style={uiStyles.link}>Set pay rule</Text></Pressable>
              )}
              <Pressable accessibilityRole="button" onPress={() => setPayOpen(true)} hitSlop={6}><Text style={uiStyles.link}>{driver.payBasis ? 'Change for this load' : 'Enter pay for this load'}</Text></Pressable>
            </HStack>
            {coDriver ? <Muted>Team load: {coDriver.name} is paid by their own pay rule, or the driver pay is split evenly.</Muted> : null}
          </View>
        )
      ) : null}

      <SectionTitle title="Freight (optional)" />
      <Field label="Weight" suffix="lbs" value={f.weightLbs} onChangeText={set('weightLbs')} keyboardType="number-pad" />
      <Field label="Commodity" value={f.commodity} onChangeText={set('commodity')} />
      {needs.needsEquipment === 'reefer' || f.temperature ? <Field label="Reefer temperature" value={f.temperature} onChangeText={set('temperature')} placeholder="34°F" hint="Shown to the driver" /> : null}
      <Field label="Notes for the driver" value={f.notes} onChangeText={set('notes')} multiline />

      {!rateCon.length ? (
        <Banner tone="neutral" icon="document-attach-outline" title="No rate confirmation attached" body="You can add it later from the load. It's needed before invoicing." />
      ) : null}
    </Screen>
  );
  // Narrow windows and phones: the rate con opens over the form.
  if (!canDock) return <>{form}<PagesModal visible={rateConShown} title="Rate confirmation" pages={rateCon} onClose={() => setRateConOpen(false)} /></>;
  // Room for both: the rate con sits beside the form, so the highlighted fields can be checked against it.
  const panelW = Math.min(760, Math.round(windowWidth * 0.45));
  return (
    <View style={{ flex: 1, flexDirection: 'row', backgroundColor: colors.bg }}>
      <View style={{ flex: 1 }}>{form}</View>
      {rateConShown ? (
        <View style={[st.panel, { width: panelW }]}>
          <HStack style={{ justifyContent: 'space-between', paddingHorizontal: 16, paddingTop: 14, paddingBottom: 8 }}>
            <Body style={{ fontWeight: '800', fontSize: 16 }}>Rate confirmation</Body>
            <Pressable accessibilityRole="button" accessibilityLabel="Hide the rate con" onPress={() => setRateConOpen(false)} hitSlop={10}><Icon name="close" size={20} color={colors.ink2} /></Pressable>
          </HStack>
          <ScrollView contentContainerStyle={{ padding: 16, paddingTop: 4, gap: 12 }}>
            {rateCon.map((pg, i) => <DocPageView key={i} page={pg} width={panelW - 32} label={rateCon.length > 1 ? `Page ${i + 1} of ${rateCon.length}` : undefined} />)}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

const st = StyleSheet.create({
  panel: { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.line, backgroundColor: colors.surfaceAlt },
  ai: { gap: 8, borderColor: colors.accentSoft, borderWidth: 1, backgroundColor: '#FFF8F3', borderRadius: radius.lg },
});

/** showAuthority: off when plan 15's FMCSA lines above already say it. */
function BrokerFacts({ broker, dtp, showAuthority }: { broker?: { termsDays?: number; fmcsa?: { legalName: string; brokerAuthority: string } }; dtp?: DaysToPay; showAuthority: boolean }) {
  if (!broker) return null;
  const lines = daysToPayLines(dtp);
  const a = showAuthority ? broker.fmcsa : undefined;
  return (
    <View style={{ gap: 2 }}>
      {lines.length ? lines.map((l) => <Muted key={l}>{l}</Muted>) : <Muted>{broker.termsDays ?? 30}-day terms. Not enough paid invoices yet to show how fast they pay.</Muted>}
      {a?.brokerAuthority === 'inactive' ? <Muted style={{ color: colors.red, fontWeight: '700' }}>FMCSA: {a.legalName}, broker authority is not active.</Muted> : null}
      {a?.brokerAuthority === 'active' ? <Muted>FMCSA: {a.legalName}, authority active.</Muted> : null}
    </View>
  );
}

/** Hours left from the ELD under the driver picker. Only matched drivers; an ELD error just hides it. */
function PickerHours({ ids, names, enabled }: { ids: string[]; names: string[]; enabled: boolean }) {
  const hours = useEldHours(ids, enabled);
  if (!hours.length) return null;
  return <View style={{ gap: 2 }}>{ids.map((id, i) => <HoursLine key={id} h={hours.find((h) => h.driverId === id)} name={names[i]} />)}</View>;
}
