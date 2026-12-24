import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Route, StatusPill } from '../../components/domain';
import { PushCard } from '../../components/PushCard';
import { DutyCard } from '../../components/duty';
import { Body, Button, Card, Empty, H1, HStack, Icon, Muted, Pill, Screen, SectionTitle } from '../../components/ui';
import { DOC_LABELS } from '../../lib/billing';
import { fmtTime, relativeDay, shortCity } from '../../lib/format';
import { useLang } from '../../lib/i18n';
import { dayStrip, loadsOnDay } from '../../lib/summaries';
import { useStore } from '../../store/AppStore';
import { colors, radius } from '../../theme';
import type { Load } from '../../types';

export default function MyLoads() {
  const { data, session, readinessOf, updateLoad, outbox, flushOutbox } = useStore();
  const { t, lang } = useLang();
  const [pickedDay, setPickedDay] = useState<string | null>(null);
  const me = data.drivers.find((d) => d.id === session?.driverId);
  // Team driving: loads where I'm the co-driver show up too.
  const mine = data.loads.filter((l) => l.driverId === session?.driverId || l.coDriverId === session?.driverId);
  const UNDO_MS = 30 * 60 * 1000;
  // Clock for the 30-minute undo window, ticking every 30 s.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(id); }, []);
  const recent = (iso?: string) => !!iso && now - Date.parse(iso) < UNDO_MS;
  const justDelivered = mine.filter((l) => l.status === 'delivered' && recent(l.deliveredAt));
  const needsPod = (l: Load) => l.status === 'delivered' && readinessOf(l).missingDocs.includes('pod');

  const active = mine.filter((l) => l.status === 'in_transit').sort((a, b) => a.deliveryAt.localeCompare(b.deliveryAt));
  const upcoming = mine.filter((l) => l.status === 'booked').sort((a, b) => a.pickupAt.localeCompare(b.pickupAt));
  const asked = new Set((data.paperworkRequests ?? []).map((r) => r.loadId));
  // A load the office asked about shows the office's request card instead.
  const paperwork = mine.filter((l) => needsPod(l) && !asked.has(l.id));
  const podBad = (l: Load) => data.documents.some((d) => d.loadId === l.id && d.type === 'pod' && (d.reviewStatus === 'rescan' || (d.check && !d.check.signed && d.reviewStatus !== 'accepted')));
  const done = mine.filter((l) => !needsPod(l) && !podBad(l) && (l.status === 'delivered' || l.status === 'invoiced' || l.status === 'paid'))
    .sort((a, b) => b.deliveryAt.localeCompare(a.deliveryAt)).slice(0, 5);
  const current = active[0] ?? upcoming[0];
  const strip = dayStrip(mine, new Date(now), 7, lang === 'es' ? 'es-US' : 'en-US');
  const dayLoads = pickedDay ? loadsOnDay(mine, strip.find((d) => d.key === pickedDay)!.start).sort((a, b) => a.pickupAt.localeCompare(b.pickupAt)) : [];

  return (
    <Screen safeTop>
      <H1 style={{ marginTop: 4 }}>{t('Hi')}, {me?.name.split(' ')[0]}</H1>
      {me?.truck ? <Muted>{me.truck}</Muted> : null}
      <DutyCard />

      {outbox.length ? (
        <Card style={{ backgroundColor: colors.amberSoft, borderColor: colors.amberSoft, gap: 8 }}>
          <HStack gap={10}>
            <Icon name="cloud-upload-outline" size={22} color={colors.amber} />
            <View style={{ flex: 1 }}>
              <Body style={{ fontWeight: '800' }}>{t('Waiting to send')}: {outbox.length}</Body>
              <Muted>{outbox.length} {t('saved on this phone. They send by themselves when you have signal.')}</Muted>
              {outbox.find((j) => j.lastError && j.tries > 2) ? <Muted style={{ color: colors.red }}>{outbox.find((j) => j.lastError && j.tries > 2)!.lastError}</Muted> : null}
            </View>
          </HStack>
          <Button small title={t('Send now')} variant="secondary" onPress={flushOutbox} />
        </Card>
      ) : null}

      {(data.paperworkRequests ?? []).map((r) => {
        const l = data.loads.find((x) => x.id === r.loadId);
        if (!l) return null;
        return (
          <Card key={r.id} style={{ backgroundColor: colors.amberSoft, borderColor: colors.amberSoft, gap: 8 }}>
            <HStack gap={10}>
              <Icon name="document-attach-outline" size={22} color={colors.amber} />
              <View style={{ flex: 1 }}>
                <Body style={{ fontWeight: '800' }}>#{l.loadNumber}: {t('The office needs')}</Body>
                <Muted>{r.types.map((x) => t(DOC_LABELS[x] ?? x)).join(', ')}{r.note ? ` · "${r.note}"` : ''}</Muted>
              </View>
            </HStack>
            <Button small title={t('Scan now')} icon="scan" onPress={() => router.push({ pathname: '/scan/[loadId]', params: { loadId: l.id, type: r.types[0] } })} />
          </Card>
        );
      })}

      {justDelivered.map((l) => (
        <HStack key={`undo-${l.id}`} gap={10} style={{ backgroundColor: colors.surfaceAlt, borderRadius: radius.md, padding: 12 }}>
          <Icon name="arrow-undo-outline" size={18} color={colors.ink2} />
          <Muted style={{ flex: 1 }}>#{l.loadNumber}: {t('Marked delivered by mistake? You can undo for 30 minutes.')}</Muted>
          <Pressable accessibilityRole="button" onPress={() => updateLoad(l.id, { status: 'in_transit' })} hitSlop={8}>
            <Text style={{ color: colors.accentInk, fontWeight: '800' }}>{t('Undo')}</Text>
          </Pressable>
        </HStack>
      ))}

      {data.documents.filter((d) => (d.reviewStatus === 'rescan' || (d.type === 'pod' && d.check && !d.check.signed && d.reviewStatus !== 'accepted')) && (!d.loadId || mine.some((l) => l.id === d.loadId))).map((d) => {
        const l = mine.find((x) => x.id === d.loadId);
        return (
          <Pressable accessibilityRole="button" key={d.id} onPress={() => router.push({ pathname: '/scan/[loadId]', params: { loadId: d.loadId ?? 'any', type: d.type } })} style={st.alert}>
            <Icon name="camera-reverse" size={20} color="#fff" />
            <View style={{ flex: 1 }}>
              <Text style={st.alertTitle}>{t('Rescan needed')}{l ? ` · #${l.loadNumber}` : ''}</Text>
              <Text style={st.alertBody}>{d.reviewNote || d.check?.note || 'The office needs a clearer copy.'}</Text>
            </View>
            <Icon name="chevron-forward" size={18} color="#fff" />
          </Pressable>
        );
      })}

      {paperwork.map((l) => (
        <Pressable accessibilityRole="button" key={l.id} onPress={() => router.push({ pathname: '/scan/[loadId]', params: { loadId: l.id, type: 'pod' } })} style={st.alert}>
          <Icon name="camera" size={20} color="#fff" />
          <View style={{ flex: 1 }}>
            <Text style={st.alertTitle}>Scan the signed POD</Text>
            <Text style={st.alertBody}>#{l.loadNumber} · delivered {relativeDay(l.deliveredAt ?? l.deliveryAt).toLowerCase()} in {shortCity(l.deliveryCity)}</Text>
          </View>
          <Icon name="chevron-forward" size={18} color="#fff" />
        </Pressable>
      ))}

      <PushCard />

      {current ? (
        <>
          <SectionTitle title={current.status === 'in_transit' ? t('On this load') : t('Next loads')} />
          <Card style={{ gap: 14 }} onPress={() => router.push(`/trip/${current.id}`)}>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Body style={{ fontWeight: '700', color: colors.ink2 }}>#{current.loadNumber}</Body>
              <StatusPill status={current.status} />
            </HStack>
            <View style={st.pu}>
              <Muted>{t('Pickup number')}</Muted>
              <Text style={st.puText} selectable>{current.pickupNumber || 'Ask dispatch'}</Text>
            </View>
            <Route load={current} />
            {current.status === 'booked' ? (
 <Button title={t("Loaded, I've picked up")} icon="cube-outline" variant="dark" onPress={() => updateLoad(current.id, { status: 'in_transit', pickedUpAt: new Date().toISOString() })} />
            ) : (
              <>
              {recent(current.pickedUpAt) ? (
                <Pressable accessibilityRole="button" onPress={() => updateLoad(current.id, { status: 'booked' })} hitSlop={8}>
                  <Muted style={{ textAlign: 'center' }}>{t('Marked picked up by mistake? You can undo for 30 minutes.')} <Text style={{ color: colors.accentInk, fontWeight: '800' }}>{t('Undo')}</Text></Muted>
                </Pressable>
              ) : null}
              <Button title={t('Delivered, scan the POD')} icon="flag-outline" onPress={() => { updateLoad(current.id, { status: 'delivered', deliveredAt: new Date().toISOString() }); router.push({ pathname: '/scan/[loadId]', params: { loadId: current.id, type: 'pod' } }); }} />
              </>
            )}
          </Card>
        </>
      ) : (
        <Empty icon="bus-outline" title={t('No loads yet')} body={t('Your office will assign loads here.')} />
      )}

      {/* Track plan: with on-duty sharing the phone does send location (the duty card says when), so this line would be wrong. */}
      {data.settings?.integrations.eld?.connected.length && !data.settings?.shareOnDuty ? (
        <HStack style={{ alignItems: 'flex-start' }}>
          <Icon name="navigate-outline" size={16} color={colors.ink3} />
          <Muted style={{ flex: 1 }}>{t("Your truck's ELD shares its location with the office. HaulBook doesn't track your phone, and personal conveyance isn't used.")}</Muted>
        </HStack>
      ) : null}

      <Button title={t('Scan any paperwork')} icon="scan-outline" variant="secondary" onPress={() => router.push({ pathname: '/scan/[loadId]', params: { loadId: 'any' } })} />
      <Muted style={{ textAlign: 'center', marginTop: -4 }}>{t('Receipts, BOLs, scale tickets. We match it to your load from the text.')}</Muted>

      {/* Mobbin MD §5 (Grab "Booking planner"): a week strip; tap a day to see just its loads, tap again for all. */}
      {mine.length ? (
        <>
          <SectionTitle title={t('This week')} />
          <View style={st.strip}>
            {strip.map((d) => {
              const on = pickedDay === d.key;
              return (
                <Pressable key={d.key} accessibilityRole="button" accessibilityState={{ selected: on }}
                  accessibilityLabel={`${d.today ? t('Today') : d.dow} ${d.date}: ${d.count} ${d.count === 1 ? t('load') : t('loads')}`}
                  onPress={() => setPickedDay(on ? null : d.key)} style={[st.day, d.today && st.dayToday, on && st.dayOn]}>
                  <Text style={[st.dayDow, on && { color: '#fff' }]}>{d.today ? t('Today') : d.dow}</Text>
                  <Text style={[st.dayNum, on && { color: '#fff' }]}>{d.date}</Text>
                  <View style={[st.dot, { opacity: d.count ? 1 : 0 }, on && { backgroundColor: '#fff' }]} />
                </Pressable>
              );
            })}
          </View>
        </>
      ) : null}
      {pickedDay ? (
        <>
          <Muted>{dayLoads.length ? `${dayLoads.length} ${dayLoads.length === 1 ? t('load') : t('loads')} ${t('on this day')}` : t('Nothing booked this day.')}</Muted>
          {dayLoads.map((l) => (
            <Card key={l.id} onPress={() => router.push(`/trip/${l.id}`)} style={st.small}>
              <View style={st.when}>
                <Text style={st.whenDay}>{fmtTime(l.pickupAt)}</Text>
                <Text style={st.whenTime}>#{l.loadNumber}</Text>
              </View>
              <View style={{ flex: 1 }}><Route load={l} compact /></View>
              <StatusPill status={l.status} />
            </Card>
          ))}
        </>
      ) : null}
      {!pickedDay && upcoming.filter((l) => l.id !== current?.id).length ? <SectionTitle title={t('Coming up')} /> : null}
      {(pickedDay ? [] : upcoming.filter((l) => l.id !== current?.id)).map((l) => (
        <Card key={l.id} onPress={() => router.push(`/trip/${l.id}`)} style={st.small}>
          <View style={st.when}>
            <Text style={st.whenDay}>{relativeDay(l.pickupAt)}</Text>
            <Text style={st.whenTime}>{fmtTime(l.pickupAt)}</Text>
          </View>
          <View style={{ flex: 1 }}>
            <Route load={l} compact />
          </View>
          <Icon name="chevron-forward" size={16} color={colors.ink3} />
        </Card>
      ))}

      {done.length ? <SectionTitle title={t('Recently delivered')} /> : null}
      {done.map((l) => (
        <Card key={l.id} onPress={() => router.push(`/trip/${l.id}`)} style={st.small}>
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '600' }}>{shortCity(l.pickupCity)} → {shortCity(l.deliveryCity)}</Body>
            <Muted>#{l.loadNumber} · {relativeDay(l.deliveredAt ?? l.deliveryAt)}</Muted>
          </View>
          <Pill label={t('Paperwork in')} tone="green" icon="checkmark" />
        </Card>
      ))}
    </Screen>
  );
}

const st = StyleSheet.create({
  alert: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: colors.red, borderRadius: radius.lg, padding: 14 },
  alertTitle: { color: '#fff', fontSize: 16, fontWeight: '800' },
  alertBody: { color: 'rgba(255,255,255,0.85)', fontSize: 13, marginTop: 2 },
  pu: { backgroundColor: colors.surfaceAlt, borderRadius: radius.md, padding: 12 },
  puText: { fontSize: 26, fontWeight: '800', color: colors.ink, letterSpacing: 1, fontVariant: ['tabular-nums'] },
  strip: { flexDirection: 'row', gap: 6 },
  day: { flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: radius.md, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, gap: 2 },
  dayToday: { borderColor: colors.accent },
  dayOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  dayDow: { fontSize: 11, fontWeight: '700', color: colors.ink3 },
  dayNum: { fontSize: 17, fontWeight: '800', color: colors.ink, fontVariant: ['tabular-nums'] },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent },
  small: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  when: { width: 70 },
  whenDay: { fontSize: 13, fontWeight: '800', color: colors.ink },
  whenTime: { fontSize: 12, color: colors.ink3 },
});
