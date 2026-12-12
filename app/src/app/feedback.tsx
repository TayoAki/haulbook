// Settings › Feedback you've sent: the company's feedback and where each item stands, so customers see they were heard.
import { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import { feedbackApi, type SentFeedback } from '../api/feedback';
import { FeedbackButton } from '../components/Feedback';
import { Banner, Body, Card, Empty, HStack, Muted, Pill, useWide } from '../components/ui';
import { FEEDBACK_TYPES, IMPACTS } from '../lib/feedbackCore';
import { fmtDay } from '../lib/format';
import { useStore } from '../store/AppStore';
import type { Tone } from '../theme';

const TONE: Record<SentFeedback['status'], Tone> = { new: 'neutral', triaged: 'blue', planned: 'amber', done: 'green', wont_do: 'neutral' };
const typeLabel = (t: string) => FEEDBACK_TYPES.find((x) => x.value === t)?.label ?? t;
const impactLabel = (t: string | null) => (t ? IMPACTS.find((x) => x.value === t)?.label ?? t : null);

export default function FeedbackSent() {
  const { session } = useStore();
  const wide = useWide();
  const [items, setItems] = useState<SentFeedback[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fetchList = useCallback(() => feedbackApi.list(session).then((x) => { setItems(x); setErr(null); }, (e) => setErr(e instanceof Error ? e.message : 'Could not load your feedback')), [session]);
  const load = useCallback(async () => { setBusy(true); await fetchList(); setBusy(false); }, [fetchList]);
  useEffect(() => { fetchList(); }, [fetchList]);

  return (
    <ScrollView contentContainerStyle={{ padding: wide ? 28 : 16, gap: 12, maxWidth: 820, width: '100%', alignSelf: 'center', paddingBottom: 48 }} refreshControl={<RefreshControl refreshing={busy} onRefresh={load} />}>
      <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <Muted style={{ flex: 1, minWidth: 220 }}>{session?.role === 'office' ? 'Everything your team has sent us, and where it stands. We update these as we plan and ship.' : 'What you have sent us, and where it stands.'}</Muted>
        <FeedbackButton variant="icon" label="Send feedback" />
      </HStack>
      {session?.mode !== 'live' ? <Banner tone="amber" icon="flask-outline" title="Offline demo" body="Feedback here stays in this browser. Nothing is sent." /> : null}
      {err ? <Banner tone="red" title={err} /> : null}
      {items && !items.length ? <Empty icon="chatbubble-ellipses-outline" title="Nothing sent yet" body="Use the Feedback button on any screen to tell us what to fix or add." /> : null}
      {(items ?? []).map((f) => (
        <Card key={f.id} style={{ gap: 6 }}>
          <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <HStack gap={6} style={{ flexWrap: 'wrap', flex: 1 }}>
              <Pill label={typeLabel(f.type)} />
              {impactLabel(f.impact) ? <Pill label={impactLabel(f.impact)!} tone={f.impact === 'blocks' ? 'red' : 'neutral'} /> : null}
            </HStack>
            <Pill label={f.statusLabel} tone={TONE[f.status]} icon={f.status === 'done' ? 'checkmark-circle' : undefined} />
          </HStack>
          <Body>{f.message}</Body>
          {f.reply ? (
            <View style={{ borderLeftWidth: 3, borderLeftColor: '#E8590C', paddingLeft: 10 }}>
              <Muted style={{ fontWeight: '700' }}>HaulBook</Muted>
              <Body>{f.reply}</Body>
            </View>
          ) : null}
          <Muted>{[f.screen, f.userName, fmtDay(f.createdAt)].filter(Boolean).join(' · ')}{f.statusChangedAt && f.status !== 'new' ? ` · ${f.statusLabel} ${fmtDay(f.statusChangedAt)}` : ''}</Muted>
        </Card>
      ))}
    </ScrollView>
  );
}
