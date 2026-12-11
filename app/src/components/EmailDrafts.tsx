// "Rate cons by email": drafts made from emailed rate cons, plus Gmail forwarding confirmations.
// Shown on Today and in the Document inbox. Nothing is booked until the office opens a draft and books it.
import { router } from 'expo-router';
import { useState } from 'react';
import { Linking, StyleSheet, View } from 'react-native';
import { fmtDayTime, formatMoney, shortCity } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import type { RateConDraft } from '../types';
import { Banner, Body, Button, Card, HStack, Muted, PaperThumb, Pill, SectionTitle } from './ui';

export function EmailDrafts({ max }: { max?: number }) {
  const { data, dismissRateConDraft, attachRateConDraft, dismissEmailVerification } = useStore();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const drafts = data.rateConDrafts ?? [];
  const checks = data.emailVerifications ?? [];
  if (!drafts.length && !checks.length) return null;

  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setErr(null);
    try { await fn(); } catch (e) { setErr(e instanceof Error ? e.message : 'Failed'); } finally { setBusy(null); }
  };

  return (
    <View style={{ gap: 10 }}>
      <SectionTitle title={`Rate cons by email (${drafts.length})`} />
      {err ? <Banner tone="red" title={err} /> : null}
      {checks.map((v) => (
        <Card key={v.id} style={{ gap: 8 }}>
          <HStack>
            <Pill label="Confirm Gmail forwarding" tone="blue" icon="mail-outline" />
            <Muted style={{ flex: 1, textAlign: 'right' }}>{fmtDayTime(v.receivedAt)}</Muted>
          </HStack>
          <Muted numberOfLines={2}>{v.subject}</Muted>
          <Muted>Open the link to let Gmail forward to HaulBook. Only do this if you set up the forwarding.</Muted>
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            {v.verifyLink ? <Button small title="Open verification link" icon="open-outline" onPress={() => Linking.openURL(v.verifyLink!)} /> : null}
            <Button small variant="secondary" title="Done" loading={busy === v.id} onPress={() => act(v.id, () => dismissEmailVerification(v.id))} />
          </HStack>
        </Card>
      ))}
      {drafts.slice(0, max ?? drafts.length).map((d) => (
        <DraftCard key={d.id} d={d} busy={busy} onAttach={() => act(d.id, () => attachRateConDraft(d.id))} onDismiss={() => act(`x${d.id}`, () => dismissRateConDraft(d.id))} />
      ))}
      {max && drafts.length > max ? <Muted>{drafts.length - max} more in the Document inbox.</Muted> : null}
    </View>
  );
}

function DraftCard({ d, busy, onAttach, onDismiss }: { d: RateConDraft; busy: string | null; onAttach: () => void; onDismiss: () => void }) {
  const f = d.fields;
  const route = f.pickupCity && f.deliveryCity ? `${shortCity(f.pickupCity)} → ${shortCity(f.deliveryCity)}` : null;
  return (
    <Card style={{ gap: 8 }}>
      <HStack gap={12} style={{ alignItems: 'flex-start' }}>
        {d.pages[0] ? <PaperThumb page={d.pages[0]} width={40} /> : null}
        <View style={{ flex: 1, gap: 2 }}>
          <Body style={{ fontWeight: '700' }} numberOfLines={1}>{f.loadNumber ? `#${f.loadNumber}` : d.fileName ?? d.subject ?? 'Email'}</Body>
          {route ? <Muted numberOfLines={1}>{route}{f.rate ? ` · ${formatMoney(Number(f.rate))}` : ''}</Muted> : null}
          <Muted numberOfLines={1}>From {d.fromAddr || 'unknown'} · {fmtDayTime(d.createdAt)}</Muted>
        </View>
      </HStack>
      <HStack gap={6} style={{ flexWrap: 'wrap' }}>
        <Pill label={d.knownSender ? 'Known sender' : 'Unknown sender'} tone={d.knownSender ? 'green' : 'amber'} icon={d.knownSender ? 'checkmark' : 'alert'} />
        {d.lowConfidence.length ? <Pill label={`${d.lowConfidence.length} to check`} tone="amber" /> : null}
        {d.duplicateOf ? <Pill label={`#${d.duplicateOf.loadNumber} already booked`} tone="red" icon="copy-outline" /> : null}
      </HStack>
      {d.reason ? <Muted style={{ color: colors.amber }}>{d.reason}</Muted> : null}
      <HStack gap={8} style={st.actions}>
        {d.duplicateOf ? (
          <Button small title={`Attach to #${d.duplicateOf.loadNumber}`} icon="attach-outline" loading={busy === d.id} onPress={onAttach} />
        ) : (
          <Button small title={d.reason && !d.pages.length ? 'Book by hand' : 'Open and book'} icon="checkmark" onPress={() => router.push({ pathname: '/load/new', params: { draft: d.id } })} />
        )}
        <Button small variant="secondary" title="Dismiss" loading={busy === `x${d.id}`} onPress={onDismiss} />
      </HStack>
    </Card>
  );
}

const st = StyleSheet.create({
  actions: { flexWrap: 'wrap' },
});
