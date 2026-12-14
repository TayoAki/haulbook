import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { AccessorialSummary, StatusPill } from '../../components/domain';
import { DetentionOffers, VisitBadges, openInMaps, useLoadStops, visitText } from '../../components/gps';
import { Banner, Body, Button, Card, Empty, HStack, Icon, Muted, Pill, Progress, Screen, SectionTitle } from '../../components/ui';
import { t } from '../../lib/i18n';
import { TripLocation } from '../../lib/tripLocation';
import type { Level } from '../../lib/tripLocationCore';
import { DOC_LABELS } from '../../lib/billing';
import { useLang } from '../../lib/i18n';
import { fmtDayTime, shortCity } from '../../lib/format';
import { equipmentLabel } from '../../lib/equipment';
import { useStore } from '../../store/AppStore';
import { getApi } from '../../api';
import { colors, radius } from '../../theme';
import type { DocType } from '../../types';
import { canOfferEsign } from '../../lib/esignCore';
import { missingDocs, nextAction, nextAppointment, requiredDocs, stopCounter } from '../../lib/tripFlow';

const STEPS = ['Assigned', 'Picked up', 'Delivered', 'Paperwork'];


/** Driver's view of one load. No rate shown: the driver sees the pickup number, stops and their paperwork. */
export default function Trip() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data, load: getLoad, updateLoad, session } = useStore();
  const { t } = useLang();
  const load = getLoad(id);
  const { stops: gps, reload } = useLoadStops(load?.id);
  const [level, setLevel] = useState<Level | null>(null);
  const [tapping, setTapping] = useState<string | null>(null);
  const [tapNote, setTapNote] = useState<string | null>(null);
  useEffect(() => { TripLocation.status().then((x) => setLevel(x.level)); }, [gps?.gps.on]);
  // Plan 08: the office opened a broker tracking link for this load: live updates while it is in transit.
  // (The server sends sharingUntil only while the link is open; the phone module checks the end time itself.)
  const sharing = load?.status === 'in_transit' && !!load.sharingUntil;
  const shareId = sharing ? load!.id : null, shareUntil = sharing ? load!.sharingUntil! : null;
  useEffect(() => {
    if (shareId && shareUntil) TripLocation.shareLive(shareId, shareUntil).catch(() => undefined);
  }, [shareId, shareUntil]);
  if (!load) return <Screen><Empty icon="alert-circle-outline" title="Load not found" /></Screen>;

  const docs = data.documents.filter((d) => d.loadId === load.id && d.uploadedBy === 'driver');
  const pod = data.documents.find((d) => d.loadId === load.id && d.type === 'pod');
  const extras = data.accessorials.filter((a) => a.loadId === load.id);
  const step = load.status === 'booked' ? 0 : load.status === 'in_transit' ? 1 : pod ? 3 : 2;
  const podBad = (pod?.check && (!pod.check.signed || !pod.check.legible)) || pod?.reviewStatus === 'rescan';
  const scan = (type: DocType) => router.push({ pathname: '/scan/[loadId]', params: { loadId: load.id, type } });
  // Plan 07: "I'm here" / "Leaving" at each stop while GPS arrival times are on and the load is active.
  const recording = !!gps?.gps.on && !!gps.gps.recording;
  const facility = (fid?: string | null) => (data.facilities ?? []).find((f) => f.id === fid);
  async function tap(stopKey: string, which: 'arrive' | 'depart', place: string) {
    setTapping(`${stopKey}:${which}`);
    setTapNote(null);
    try {
      const r = await TripLocation.stamp(load!.id, stopKey, which);
      if (r.stopped) setTapNote(t('Location is no longer recorded for this load.'));
      else if (!r.sent) setTapNote(t("Saved on this phone. It sends by itself when you're back in coverage."));
      const fresh = await getApi().loadStops(load!.id).catch(() => null);
      await reload();
      // Over free time: open "Report detention" filled in from GPS.
      const offer = which === 'depart' ? fresh?.detention.find((d) => d.stopKey === stopKey) : undefined;
      if (offer) router.push({ pathname: '/report/[loadId]', params: { loadId: load!.id, visitId: offer.visitId, arrivedAt: offer.arrivedAt, departedAt: offer.departedAt, place } });
    } finally {
      setTapping(null);
    }
  }
  // E-signed BOL: when the shipper can sign on this phone, "I've picked up" goes straight to the BOL (like "I've delivered" goes to the POD).
  const bolEsign = canOfferEsign({ role: session?.role, platform: Platform.OS, type: 'bol', esignPod: data.settings?.esignPod, esignBol: data.settings?.esignBol, hasLoad: true, brokerNeedsPaper: !!data.brokers.find((b) => b.id === load.brokerId)?.needsPaperPod });
  const hasBol = data.documents.some((d) => d.loadId === load.id && d.type === 'bol');
  const pickedUp = async () => {
    await updateLoad(load.id, { status: 'in_transit', pickedUpAt: new Date().toISOString() });
    TripLocation.watchStops(true).catch(() => undefined);
    if (bolEsign && !hasBol) scan('bol');
  };
  // Mobbin MD §5/§6: one button walks the load; the paperwork list says what's still needed.
  const visitAt = (key: string) => gps?.visits.filter((x) => x.stopKey === key).pop();
  const extraTypes = extras.map((a) => a.type as string);
  const needed = requiredDocs(extraTypes, { bolRequired: bolEsign });
  const haveTypes = data.documents.filter((d) => d.loadId === load.id).map((d) => d.type);
  const missing = missingDocs(needed, haveTypes);
  const action = nextAction({ status: load.status, recording, arrivedPickup: !!visitAt('pickup')?.arrivedAt, arrivedDelivery: !!visitAt('delivery')?.arrivedAt, hasPod: !!pod, podBad: !!podBad, missing });
  const appt = nextAppointment(load, fmtDayTime, shortCity);
  const counter = stopCounter(load.status, (load.stops ?? []).length);
  const onAction = () => {
    if (action.kind === 'arrive') return tap(action.stopKey, 'arrive', action.stopKey === 'pickup' ? load.pickupCity : load.deliveryCity);
    if (action.kind === 'picked_up') return pickedUp();
    if (action.kind === 'delivered') { delivered(); return scan('pod'); }
    if (action.kind === 'scan') return scan(action.doc);
  };
  const delivered = async () => { await updateLoad(load.id, { status: 'delivered', deliveredAt: new Date().toISOString() }); TripLocation.watchStops(true).catch(() => undefined); };

  return (
    <Screen
      footer={
        action.kind === 'done' ? undefined : (
          <Button title={t(action.label)} icon={action.icon as never} variant={action.kind === 'picked_up' ? 'dark' : undefined}
            loading={action.kind === 'arrive' && tapping === `${action.stopKey}:arrive`} onPress={onAction} />
        )
      }
    >
      <Stack.Screen options={{ title: `#${load.loadNumber}` }} />
      <HStack style={{ justifyContent: 'space-between' }}>
        <Muted>{data.brokers.find((b) => b.id === load.brokerId)?.name}</Muted>
        <StatusPill status={load.status} />
      </HStack>
      {appt ? (
        <View style={st.appt}>
          <Text style={st.apptText}>{appt.when ? `${t(`${appt.verb} by`)} ${appt.when}` : t(appt.verb)}</Text>
          <Text style={st.apptSub}>{`${appt.where} · ${t('Stop')} ${counter.at} ${t('of')} ${counter.of}`}</Text>
        </View>
      ) : null}
      <Progress steps={STEPS} current={step} />

      {bolEsign && !hasBol && load.status === 'in_transit' ? (
        <Banner tone="blue" icon="create-outline" title={t('Get the BOL signed')} body={t('The shipper can sign the bill of lading on this phone.')} action={t('Shipper signs on this phone')} onAction={() => scan('bol')} />
      ) : null}
      {podBad ? <Banner tone="red" title="The office needs a new POD scan" body={pod?.reviewNote || pod?.check?.note || 'The page was hard to read.'} /> : null}

      <View style={st.pu}>
        <Muted style={{ color: 'rgba(255,255,255,0.78)' }}>Pickup number</Muted>
        <Text style={st.puText} selectable>{load.pickupNumber || 'Ask dispatch'}</Text>
      </View>

      {recording ? (
        // Drivers always see when location is in use, for which load, and how to change it.
        <Card style={{ backgroundColor: colors.blueSoft, borderColor: colors.blueSoft, gap: 6 }}>
          <HStack gap={8}>
            <Icon name="location" size={18} color={colors.blue} />
            <Body style={{ flex: 1, color: colors.blue, fontWeight: '700' }}>
              {level === 'always' ? `${t('Location on for load')} #${load.loadNumber}` : `${t('Arrival times for load')} #${load.loadNumber}`}
            </Body>
          </HStack>
          <Body style={{ color: colors.blue }}>
            {level === 'always' ? t('Arrival and departure at your stops are recorded by themselves. Only while this load is active.')
              : level === 'unsupported' ? t('Tap "I\'m here" and "Leaving" at each stop. The time is recorded.')
              : t('Tap "I\'m here" and "Leaving" at each stop. Your location is checked once, only when you tap.')}
          </Body>
          {level && level !== 'always' && level !== 'unsupported' ? <Button small variant="secondary" title={t('Location settings')} icon="settings-outline" onPress={() => router.push('/location')} style={{ alignSelf: 'flex-start' }} /> : null}
        </Card>
      ) : null}

      {sharing ? (
        // The driver always knows when, and for which load, the location goes to the broker.
        <Card style={{ backgroundColor: colors.blueSoft, borderColor: colors.blueSoft, gap: 6 }}>
          <HStack gap={8}>
            <Icon name="share-social" size={18} color={colors.blue} />
            <Body style={{ flex: 1, color: colors.blue, fontWeight: '700' }}>{`${t('Sharing location with the broker for')} #${load.loadNumber}`}</Body>
          </HStack>
          <Body style={{ color: colors.blue }}>
            {level === 'denied' || level === 'undetermined' || level === 'while_using'
              ? t('Location is off on this phone, so the broker sees an old position. Turn it on to share.')
              : t("Your office shared this load's location with the broker. It stops by itself at delivery.")}
          </Body>
          {level && level !== 'always' && level !== 'unsupported' ? <Button small variant="secondary" title={t('Location settings')} icon="settings-outline" onPress={() => router.push('/location')} style={{ alignSelf: 'flex-start' }} /> : null}
        </Card>
      ) : null}

      <DetentionOffers loadId={load.id} stops={gps} />

      <Card style={{ gap: 0, paddingVertical: 4 }}>
        {[
          { key: 'pickup', kind: 'Pickup', city: load.pickupCity, at: load.pickupAt, doneAt: load.pickedUpAt, color: colors.ink, up: true, fid: load.pickupFacilityId },
          // Extra stops (multi-pick / multi-drop) sit between the first pickup and the final delivery.
          ...(load.stops ?? []).map((x, i) => ({ key: `s${i}`, kind: x.type === 'pickup' ? 'Extra pickup' : 'Extra drop', city: x.city, at: x.at, doneAt: undefined as string | undefined, color: colors.ink2, up: x.type === 'pickup', fid: x.facilityId })),
          { key: 'delivery', kind: 'Delivery', city: load.deliveryCity, at: load.deliveryAt, doneAt: load.deliveredAt, color: colors.accentInk, up: false, fid: load.deliveryFacilityId },
        ].map((s, i, all) => {
          const place = gps?.stops.find((x) => x.stopKey === s.key);
          const f = facility(s.fid);
          const name = place?.name || f?.name;
          const address = place?.address ?? f?.address;
          const v = gps?.visits.filter((x) => x.stopKey === s.key).pop();
          const here = !!v?.arrivedAt && !v.departedAt && !v.flags.includes('no_exit');
          return (
            <View key={s.key} style={[st.stop, i < all.length - 1 && st.line]}>
              <HStack gap={12}>
                <View style={[st.badge, { backgroundColor: s.color }]}>
                  <Icon name={s.doneAt || v?.departedAt ? 'checkmark' : s.up ? 'arrow-up' : 'arrow-down'} size={14} color="#fff" />
                </View>
                <View style={{ flex: 1 }}>
                  <Muted>{t(s.kind)}</Muted>
                  <Body style={{ fontWeight: '700', fontSize: 17 }}>{name || shortCity(s.city)}</Body>
                  {address ? <Muted>{address}</Muted> : null}
                  <Muted>{s.doneAt ? `Done ${fmtDayTime(s.doneAt)}` : s.at ? `Scheduled ${fmtDayTime(s.at)}` : 'Time from dispatch'}</Muted>
                </View>
                <Button small variant="secondary" title="Map" icon="navigate-outline" onPress={() => openInMaps(address ?? s.city, place ?? f)} />
              </HStack>
              {v ? (
                <View style={{ marginLeft: 40, gap: 4 }}>
                  <Body>{visitText(v)}</Body>
                  <HStack gap={8} style={{ flexWrap: 'wrap' }}>
                    <VisitBadges v={v} />
                    {recording ? <Button small variant="ghost" title={t('Fix time')} onPress={() => router.push({ pathname: '/visit/[loadId]', params: { loadId: load.id, stopKey: s.key, place: name || s.city, arrivedAt: v.arrivedAt ?? '', departedAt: v.departedAt ?? '' } })} /> : null}
                  </HStack>
                </View>
              ) : null}
              {recording && !v?.departedAt ? (
                <View style={{ marginLeft: 40 }}>
                  {here ? (
                    <Button title={t('Leaving')} icon="exit-outline" variant="dark" loading={tapping === `${s.key}:depart`} onPress={() => tap(s.key, 'depart', name || s.city)} />
                  ) : (
                    <Button title={t("I'm here")} icon="location" loading={tapping === `${s.key}:arrive`} onPress={() => tap(s.key, 'arrive', name || s.city)} />
                  )}
                </View>
              ) : null}
            </View>
          );
        })}
      </Card>
      {tapNote ? <Muted>{tapNote}</Muted> : null}

      {load.miles ? <Muted>Trip miles: {load.miles.toLocaleString()} mi</Muted> : null}

      {load.deliveryNumber || load.commodity || load.weightLbs || load.needsEquipment || load.temperature ? (
        <Card style={{ gap: 6 }}>
          {load.deliveryNumber ? (
            <View>
              <Muted>{t('Delivery number')}</Muted>
              <Text selectable style={{ fontSize: 22, fontWeight: '800', color: colors.ink, letterSpacing: 0.5 }}>{load.deliveryNumber}</Text>
            </View>
          ) : null}
          {load.commodity || load.weightLbs ? <Body>{[load.commodity, load.weightLbs ? `${load.weightLbs.toLocaleString()} lbs` : null].filter(Boolean).join(' · ')}</Body> : null}
          {load.needsEquipment || load.temperature ? (
            <Body style={load.temperature ? { fontWeight: '700' } : undefined}>
              {[equipmentLabel(load.needsEquipment), load.temperature ? `${t('Set reefer to')} ${load.temperature}` : null].filter(Boolean).join(' · ')}
            </Body>
          ) : null}
        </Card>
      ) : null}

      {load.notes ? <Card><Muted>From dispatch</Muted><Body>{load.notes}</Body></Card> : null}

      <SectionTitle title="My paperwork" />
      {missing.length && load.status !== 'booked' ? (
        <Muted>{`${t('Still needed')}: ${missing.map((m) => DOC_LABELS[m]).join(', ')}`}</Muted>
      ) : load.status === 'delivered' ? <Muted>{t('All paperwork is in. Nothing else needed.')}</Muted> : null}
      <Card style={{ paddingVertical: 4 }}>
        {(['pod', 'bol', 'lumper', 'scale'] as DocType[]).map((t, i, arr) => {
          const d = docs.find((x) => x.type === t);
          return (
            <View key={t} style={[st.doc, i < arr.length - 1 && st.line]}>
              <Icon name={d ? 'checkmark-circle' : t === 'pod' ? 'alert-circle-outline' : 'ellipse-outline'} size={20} color={d ? colors.green : t === 'pod' && load.status === 'delivered' ? colors.red : colors.ink3} />
              <View style={{ flex: 1 }}>
                <HStack gap={6}><Body style={{ fontWeight: '600' }}>{DOC_LABELS[t]}</Body>{!d && needed.includes(t) && load.status === 'delivered' ? <Pill label="Missing" tone="red" /> : null}</HStack>
                <Muted>{d ? `${d.pages.length} ${d.pages.length === 1 ? 'page' : 'pages'} sent` : t === 'pod' ? 'Needed to get paid' : 'Only if you have one'}</Muted>
              </View>
              <Button small variant={d ? 'ghost' : 'secondary'} title={d ? 'Add' : 'Scan'} icon="camera-outline" onPress={() => scan(t)} />
            </View>
          );
        })}
      </Card>

      {load.status === 'delivered' ? (
        // Mobbin MD §5 Grab rating chips: quick taps that open the report form filled in.
        <Card style={{ gap: 8 }}>
          <Body style={{ fontWeight: '700' }}>{t('Anything to report on this load?')}</Body>
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            {([['detention', 'Waited too long'], ['lumper', 'Paid a lumper'], ['layover', 'Layover'], ['extra_stop', 'Extra stop'], ['early_late', 'Early or late']] as const).map(([type, label]) => (
              <Button key={type} small variant="secondary" title={t(label)} onPress={() => router.push({ pathname: '/report/[loadId]', params: { loadId: load.id, type } })} />
            ))}
          </HStack>
        </Card>
      ) : null}
      <SectionTitle title="Extras on this load" />
      {extras.map((a) => (
        <Card key={a.id}><AccessorialSummary a={a} showMoney={false} /></Card>
      ))}
      <Button title="Report detention, layover, fuel…" icon="add-circle-outline" variant="secondary" onPress={() => router.push(`/report/${load.id}`)} />
      {data.settings?.ifta ? <Button title={t('Add fuel')} icon="water-outline" variant="secondary" onPress={() => router.push({ pathname: '/fuel', params: { loadId: load.id } })} /> : null}
    </Screen>
  );
}

const st = StyleSheet.create({
  appt: { gap: 2 },
  apptText: { fontSize: 22, fontWeight: '800', color: colors.ink },
  apptSub: { fontSize: 14, color: colors.ink2, fontWeight: '600' },
  pu: { backgroundColor: colors.navy, borderRadius: radius.lg, padding: 14 },
  puText: { fontSize: 30, fontWeight: '800', color: '#fff', letterSpacing: 1.5, fontVariant: ['tabular-nums'] },
  stop: { gap: 10, paddingVertical: 12 },
  line: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  badge: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  doc: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
});
