import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { DocReview, REVIEW } from '../../components/DocReview';
import { EmailDrafts } from '../../components/EmailDrafts';
import { EsignBadge } from '../../components/EsignCard';
import { Empty, H1, HStack, Icon, Muted, PaperThumb, Pill, Screen, Segmented, useWide } from '../../components/ui';
import { DOC_LABELS } from '../../lib/billing';
import { fmtDayTime } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { LoadDocument } from '../../types';

type Filter = 'review' | 'unmatched' | 'rescan' | 'done';

/**
 * Document inbox: every scan drivers send lands here. The office checks the page against what the
 * phone's OCR read, confirms the load, and accepts it, asks for a rescan or rejects it.
 * Wide screens: list on the left, the selected scan on the right. Phones: list, then a review screen.
 */
export default function Inbox() {
  const { data } = useStore();
  const wide = useWide();
  const [filter, setFilter] = useState<Filter>('review');
  const [selected, setSelected] = useState<string | null>(null);

  const all = useMemo(
    () => [...data.documents.filter((d) => d.uploadedBy === 'driver')].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)),
    [data.documents],
  );
  const groups: Record<Filter, LoadDocument[]> = {
    review: all.filter((d) => (d.reviewStatus ?? 'new') === 'new'),
    unmatched: all.filter((d) => !d.loadId && d.reviewStatus !== 'rejected'),
    rescan: all.filter((d) => d.reviewStatus === 'rescan'),
    done: all.filter((d) => d.reviewStatus === 'accepted' || d.reviewStatus === 'rejected'),
  };
  const list = groups[filter];
  const current = list.find((d) => d.id === selected) ?? (wide ? list[0] : undefined);

  // After acting on a scan, move to the next one in the list.
  const next = () => {
    const i = list.findIndex((d) => d.id === current?.id);
    setSelected(list[i + 1]?.id ?? list[i - 1]?.id ?? null);
  };
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- on a wide screen the first item opens by itself
    if (wide && !current && list[0]) setSelected(list[0].id);
  }, [wide, filter]);

  const filters = (
    <Segmented<Filter>
      value={filter}
      onChange={(f) => { setFilter(f); setSelected(null); }}
      options={[
        { value: 'review', label: 'To review', count: groups.review.length },
        { value: 'unmatched', label: 'No load', count: groups.unmatched.length },
        { value: 'rescan', label: 'Rescan', count: groups.rescan.length },
        { value: 'done', label: 'Done', count: groups.done.length },
      ]}
    />
  );

  const rows = list.length ? (
    list.map((d) => (
      <Row key={d.id} doc={d} on={wide && d.id === current?.id} onPress={() => (wide ? setSelected(d.id) : router.push(`/doc/${d.id}`))} />
    ))
  ) : (
    <Empty icon="file-tray-outline" title={filter === 'review' ? 'All caught up' : 'Nothing here'} body={filter === 'review' ? 'New scans from drivers show up here.' : undefined} />
  );

  if (!wide) {
    return (
      <Screen safeTop>
        <H1 style={{ marginTop: 4 }}>Document inbox</H1>
        <Muted>Scans from drivers, with the text their phone read.</Muted>
        <EmailDrafts />
        {filters}
        {rows}
      </Screen>
    );
  }

  return (
    <View style={{ flex: 1, flexDirection: 'row' }}>
      <View style={st.listPane}>
        <View style={{ padding: 20, gap: 12 }}>
          <H1 style={{ fontSize: 26 }}>Document inbox</H1>
          {filters}
        </View>
        <ScrollView contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 30, gap: 6 }}>
          <EmailDrafts />
          {rows}
        </ScrollView>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 24, paddingBottom: 60 }}>
        {current ? <DocReview doc={current} wide onDone={next} /> : <Empty icon="document-outline" title="Pick a scan to review" />}
      </ScrollView>
    </View>
  );
}

function Row({ doc, on, onPress }: { doc: LoadDocument; on: boolean; onPress: () => void }) {
  const { data } = useStore();
  const load = data.loads.find((l) => l.id === doc.loadId);
  // Emailed scans know who sent them even before they have a load.
  const driver = data.drivers.find((d) => d.id === (doc.source === 'email' ? doc.uploadedById : load?.driverId)) ?? data.drivers.find((d) => d.id === load?.driverId);
  const status = doc.reviewStatus ?? 'new';
  const flagged = (doc.check && (!doc.check.signed || !doc.check.legible)) || doc.fields?.mentionsLoad === false || !!doc.esign?.flags.some((f) => f !== 'no_gps');
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [st.row, on && st.rowOn, pressed && { opacity: 0.85 }]}>
      {doc.pages[0] ? <PaperThumb page={doc.pages[0]} width={44} /> : null}
      <View style={{ flex: 1, gap: 2 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Text style={st.title} numberOfLines={1}>{DOC_LABELS[doc.type]}</Text>
          <Muted>{fmtDayTime(doc.uploadedAt).replace(/^\w+, /, '')}</Muted>
        </HStack>
        <Muted numberOfLines={1}>{load ? `#${load.loadNumber}` : 'No load'} · {driver?.name ?? (load ? 'No driver' : 'Unmatched')}</Muted>
        {doc.mail ? <Muted numberOfLines={1}>Email: {doc.mail.subject || '(no subject)'}</Muted> : null}
        {doc.esign ? <Muted numberOfLines={1}>{doc.esign.refused ? 'Refused' : 'Signed'} by {doc.esign.signerName}, {fmtDayTime(doc.esign.signedAt)}</Muted> : null}
        <HStack gap={6} style={{ marginTop: 4, flexWrap: 'wrap' }}>
          {status !== 'new' ? <Pill label={REVIEW[status].label} tone={REVIEW[status].tone} /> : null}
          <EsignBadge doc={doc} />
          {!doc.loadId ? <Pill label="Pick a load" tone="amber" icon="help" /> : null}
          {doc.matchedBy === 'ocr' ? <Pill label="Matched by text" tone="blue" icon="sparkles" /> : null}
          {doc.source === 'email' ? <Pill label="Emailed" tone="blue" icon="mail-outline" /> : null}
          {flagged ? <Pill label="Check this" tone="red" icon="alert" /> : null}
          {doc.pageCheck?.missing?.length ? <Pill label={`Page ${doc.pageCheck.missing.join(', ')} of ${doc.pageCheck.total} missing`} tone="red" icon="documents-outline" /> : null}
        </HStack>
      </View>
    </Pressable>
  );
}

const st = StyleSheet.create({
  listPane: { width: 400, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.line, backgroundColor: colors.bg },
  row: { flexDirection: 'row', gap: 12, padding: 12, borderRadius: 12, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, alignItems: 'flex-start' },
  rowOn: { borderColor: colors.accent, borderWidth: 1.5, backgroundColor: '#FFF8F3' },
  title: { fontSize: 15, fontWeight: '700', color: colors.ink, flex: 1 },
});
