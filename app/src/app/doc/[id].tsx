import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useWindowDimensions } from 'react-native';
import { DocReview } from '../../components/DocReview';
import { ScaleWeight } from '../../components/tickets';
import { DocPageView } from '../../components/PdfPages';
import { Banner, Empty, Muted, Screen } from '../../components/ui';
import { DOC_LABELS } from '../../lib/billing';
import { fmtDayTime } from '../../lib/format';
import { useStore } from '../../store/AppStore';

/** Office: review a scan (phone layout). `?view=pages` or a driver: just the pages, full size. */
export default function DocScreen() {
  const { id, view } = useLocalSearchParams<{ id: string; view?: string }>();
  const { data, session } = useStore();
  const { width } = useWindowDimensions();
  const doc = data.documents.find((d) => d.id === id);
  if (!doc) return <Screen><Empty icon="document-outline" title="Document not found" /></Screen>;

  if (session?.role === 'office' && view !== 'pages') {
    return (
      <Screen>
        <Stack.Screen options={{ title: 'Review scan' }} />
        <DocReview doc={doc} wide={false} onDone={() => router.back()} />
      </Screen>
    );
  }

  const load = data.loads.find((l) => l.id === doc.loadId);
  return (
    <Screen contentStyle={{ alignItems: 'center' }}>
      <Stack.Screen options={{ title: DOC_LABELS[doc.type] }} />
      <Muted>{load ? `#${load.loadNumber} · ` : ''}{doc.uploadedBy === 'driver' ? 'Scanned by driver' : 'Uploaded by office'} · {fmtDayTime(doc.uploadedAt)}</Muted>
      <ScaleWeight docs={[doc]} />
      {doc.reviewStatus === 'rescan' ? <Banner tone="red" title="Office asked for a rescan" body={doc.reviewNote} /> : null}
      {doc.pages.map((p, i) => (
        <DocPageView key={i} page={p} width={Math.min(width - 32, 820)} label={`Page ${i + 1} of ${doc.pages.length}`} />
      ))}
    </Screen>
  );
}
