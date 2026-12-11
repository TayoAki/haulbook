// Broker tracking link (plan 08): the office "Where's my truck" card with the link controls and history, and the
// settings row. The link itself is shown once, right after it is made (only its hash is kept on the server).
import { useCallback, useEffect, useState } from 'react';
import { Image, Platform, Share, Text, View } from 'react-native';
import { getApi } from '../api';
import { fmtDayTime, fmtTime, formatDuration } from '../lib/format';
import type { Broker, Load, NewTrackingLink, Settings, TrackingLink, WhereIsTruck } from '../types';
import { colors, radius } from '../theme';
import { Banner, Body, Button, Card, HStack, Muted, Pill, Row, Toggle } from './ui';
import { openInMaps } from './gps';

const agoText = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60e3));
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${formatDuration(m)} ago`;
};
const EVENT: Record<string, string> = { created: 'Made', sent: 'Sent', opened: 'Opened by the broker', revoked: 'Turned off', prompt: 'Needs sharing by hand', email_failed: 'Email failed' };
const canCopy = () => Platform.OS === 'web' && typeof navigator !== 'undefined' && !!navigator.clipboard;

function eventText(e: TrackingLink['events'][number]) {
  const d = e.detail as { via?: string; to?: string[]; reason?: string; auto?: boolean };
  const how = e.kind === 'sent' ? (d.via === 'email' ? ` by email to ${(d.to ?? []).join(', ')}` : d.via === 'share' ? ' (shared)' : ' (copied)')
    : e.kind === 'created' && d.auto ? ' automatically at pickup' : e.kind === 'revoked' && d.reason === 'replaced' ? ' (a new link replaced it)' : '';
  return `${EVENT[e.kind] ?? e.kind}${how} · ${fmtDayTime(e.at)}${e.by ? ` · ${e.by}` : ''}`;
}

/** Office load page: where the truck is (any load in transit), the broker link and its history. */
export function WhereCard({ load, broker }: { load: Load; broker?: Broker }) {
  const [w, setW] = useState<WhereIsTruck | null>(null);
  const [fresh, setFresh] = useState<NewTrackingLink | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const reload = useCallback(async () => {
    try {
      setW(await getApi().whereIsTruck(load.id));
    } catch {
      setW(null); // offline demo or no signal: the card stays hidden
    }
  }, [load.id]);
  useEffect(() => {
    let live = true;
    getApi().whereIsTruck(load.id).then((r) => { if (live) setW(r); }, () => { if (live) setW(null); });
    return () => { live = false; };
  }, [load.id, load.status]);
  if (!w) return null;

  const moving = load.status === 'in_transit';
  const open = load.status === 'booked' || moving;
  const active = w.links.find((l) => l.state === 'active');
  if (!moving && !w.links.length && !(open && w.trackingLinks)) return null;

  async function run(what: string, f: () => Promise<void>) {
    setBusy(what);
    setErr(null);
    setNote(null);
    try {
      await f();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(null);
    }
  }
  const make = (emailTo?: string[]) => run(emailTo ? 'email' : 'make', async () => {
    const r = await getApi().createTrackingLink(load.id, emailTo);
    setFresh(r);
    if (r.emailed) setNote(`Emailed to ${emailTo!.join(', ')}.`);
    await reload();
  });
  const copy = () => run('copy', async () => {
    await navigator.clipboard.writeText(fresh!.url);
    setNote('Copied.');
    await getApi().trackingLinkSent(fresh!.link.id, 'copy').catch(() => undefined);
  });
  const share = () => run('share', async () => {
    const r = await Share.share({ message: `Tracking for load #${load.loadNumber}: ${fresh!.url}` });
    if (r.action !== Share.dismissedAction) await getApi().trackingLinkSent(fresh!.link.id, 'share').catch(() => undefined);
  });
  const revoke = (l: TrackingLink) => run('revoke', async () => {
    await getApi().revokeTrackingLink(l.id);
    if (fresh?.link.id === l.id) setFresh(null);
    setNote('Turned off. The broker sees "This tracking link doesn\'t work".');
    await reload();
  });
  const brokerEmail = broker?.email && !broker.emailBouncedAt ? broker.email : '';

  return (
    <Card style={{ gap: 10 }}>
      {moving ? (
        <>
          <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <Body style={{ fontWeight: '700', flexShrink: 1 }}>{w.statusText}</Body>
            {w.fix ? <Pill tone={w.fix.stale ? 'amber' : 'green'} icon="location" label={w.fix.stale ? `Not updated since ${fmtTime(w.fix.at)}` : `Updated ${agoText(w.fix.at)}`} /> : null}
          </HStack>
          {w.mapUrl && w.map ? (
            <Image source={{ uri: w.mapUrl }} accessibilityLabel="Map: truck and next stop" style={{ width: '100%', aspectRatio: 600 / 340, borderRadius: radius.md, backgroundColor: colors.line }} resizeMode="cover" />
          ) : null}
          {w.eta ? (
            <Row label={`ETA to ${w.eta.place}`} value={fmtDayTime(w.eta.arriveAt)} sub={`About ${formatDuration(w.eta.minutes)} · ${Math.round(w.eta.distanceM / 1609.344)} mi${w.eta.source === 'estimate' ? ' · estimate from straight-line distance (routing service down)' : ' · with traffic'}`} icon="time-outline" last />
          ) : w.etaNote ? <Muted>{w.etaNote}</Muted> : null}
          {!w.gpsOn ? <Muted>Turn on GPS arrival times in Settings to see where the truck is.</Muted> : null}
          {w.driverLocation === 'off' ? <Banner tone="red" icon="location-outline" title="Location off on the driver's phone" body="Call the driver: the position here and on the broker's page is old." /> : null}
          {w.driverLocation === 'limited' && active ? <Muted style={{ color: colors.amber }}>The driver's phone allows location only while the app is open, so updates are patchy.</Muted> : null}
          {w.fix ? <Button small variant="ghost" title="Open in Maps" icon="navigate-outline" onPress={() => openInMaps('', w.fix!)} style={{ alignSelf: 'flex-start' }} /> : null}
        </>
      ) : null}

      {w.prompt && open && !active ? (
        <Banner tone="blue" icon="share-outline" title={`${broker?.name ?? 'This broker'} gets a tracking link at pickup`} body={`${w.prompt.reason} Share one by hand.`} />
      ) : null}

      {open && w.trackingLinks ? (
        <View style={{ gap: 8 }}>
          <Body style={{ fontWeight: '700' }}>Broker tracking link</Body>
          {fresh && fresh.link.id === active?.id ? (
            <View style={{ gap: 8 }}>
              <Text selectable style={{ fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 13, color: colors.ink, backgroundColor: colors.bg, padding: 10, borderRadius: radius.md }}>{fresh.url}</Text>
              <Muted>Shown only now. Making a new link turns this one off.</Muted>
              <HStack gap={8} style={{ flexWrap: 'wrap' }}>
                {canCopy() ? <Button small title="Copy" icon="copy-outline" loading={busy === 'copy'} onPress={copy} /> : null}
                <Button small variant="secondary" title="Share" icon="share-outline" loading={busy === 'share'} onPress={share} />
              </HStack>
            </View>
          ) : active ? (
            <Muted>Shared since {fmtDayTime(active.createdAt)}{active.sentTo.length ? ` with ${active.sentTo.join(', ')}` : ''}. {active.views ? `Opened ${active.views} ${active.views === 1 ? 'time' : 'times'}, last ${fmtDayTime(active.lastViewedAt!)}.` : 'Not opened yet.'} Works until {fmtDayTime(active.expiresAt)} (2 hours after delivery).</Muted>
          ) : (
            <Muted>A private page with status, location and ETA. No rate, no driver name or phone. It stops at delivery. The driver's phone shares location while it is open, and the driver is told.</Muted>
          )}
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Button small variant={active ? 'secondary' : 'primary'} title={active ? 'New link' : 'Share tracking link'} icon="link-outline" loading={busy === 'make'} onPress={() => make()} />
            {brokerEmail && w.email ? <Button small variant="secondary" title={`Email to ${broker!.name}`} icon="mail-outline" loading={busy === 'email'} onPress={() => make([brokerEmail])} /> : null}
            {active ? <Button small variant="ghost" title="Turn off" icon="close-circle-outline" loading={busy === 'revoke'} onPress={() => revoke(active)} /> : null}
          </HStack>
        </View>
      ) : open && moving && !w.trackingLinks ? <Muted>To share this with the broker, turn on Broker tracking links in Settings.</Muted> : null}

      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
      {note ? <Muted style={{ color: colors.green }}>{note}</Muted> : null}

      {w.links.length ? (
        <View style={{ gap: 4 }}>
          <Button small variant="ghost" title={showHistory ? 'Hide link history' : `Link history (${w.links.length})`} icon="time-outline" onPress={() => setShowHistory(!showHistory)} style={{ alignSelf: 'flex-start' }} />
          {showHistory ? w.links.map((l) => (
            <View key={l.id} style={{ gap: 2, paddingVertical: 6, borderTopWidth: 1, borderTopColor: colors.line }}>
              <HStack gap={6} style={{ flexWrap: 'wrap' }}>
                <Pill tone={l.state === 'active' ? 'green' : 'neutral'} label={l.state === 'active' ? 'Active' : l.state === 'expired' ? 'Expired' : 'Turned off'} />
                <Muted>{l.views} {l.views === 1 ? 'view' : 'views'}{l.lastViewedAt ? `, last ${fmtDayTime(l.lastViewedAt)}` : ''} · by {l.createdBy}</Muted>
              </HStack>
              {l.events.map((e, i) => <Muted key={i}>{eventText(e)}</Muted>)}
              {l.state === 'expired' ? <Muted>Expired {fmtDayTime(l.expiresAt)}</Muted> : null}
            </View>
          )) : null}
        </View>
      ) : null}
    </Card>
  );
}

/** Office settings: the company switch. */
export function TrackingSettingsCard({ s, save }: { s: Settings; save: (p: Partial<Settings>) => Promise<void> }) {
  const [err, setErr] = useState<string | null>(null);
  return (
    <Card style={{ paddingVertical: 0 }}>
      <Row label="Broker tracking links" sub="Share a private link per load: status, truck on a map and ETA, no rate or driver details. Nothing is shared until you make a link or set a broker to get one at pickup. Links stop 2 hours after delivery."
        icon="share-social-outline"
        right={<Toggle value={!!s.trackingLinks} onChange={async (v) => { try { setErr(null); await save({ trackingLinks: v }); } catch (e) { setErr(e instanceof Error ? e.message : 'Could not save'); } }} />}
        last={!s.trackingLinks && !err} />
      {s.trackingLinks ? (
        <Row label="Needs" sub={[s.gpsArrival ? null : 'GPS arrival times on (above), so phones send location', s.tracking?.map ? null : 'map service not set up on the server: no map picture, ETA is a straight-line estimate', s.tracking?.email ? null : "email isn't set up: copy or share links by hand"].filter(Boolean).join(' · ') || 'All set.'} icon="information-circle-outline" last={!err} />
      ) : null}
      {err ? <View style={{ paddingVertical: 10 }}><Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text></View> : null}
    </Card>
  );
}
