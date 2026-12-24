// A document's pages at reading size. Photos and scans are pictures already; a PDF is drawn page by page in
// the browser (lib/pdf.ts). On the phone app a PDF opens in the phone's own viewer.
import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { canDrawPdf, closePdf, drawPage, isPdfPage, openPdf, pdfBytes, type DrawnPage } from '../lib/pdf';
import { colors, radius } from '../theme';
import type { DocPage } from '../types';
import { Button, Icon, Muted, PaperThumb } from './ui';

/** More pages than this are left to the browser's own viewer ("Open in a new tab"). */
const MAX_PAGES = 25;

const openFile = (uri: string) => { void Linking.openURL(uri).catch(() => undefined); };

/** A PDF's pages, one under the other, each `width` wide. */
export function PdfPages({ uri, width }: { uri: string; width: number }) {
  // Redrawing is the expensive part: only when the width moves by a real step, not on every pixel of a window resize.
  const drawWidth = Math.max(160, Math.round(width / 40) * 40);
  if (!canDrawPdf()) return <PdfFallback uri={uri} width={width} />;
  // A new file or width starts from scratch.
  return <Drawn key={`${uri}|${drawWidth}`} uri={uri} width={width} drawWidth={drawWidth} />;
}

function Drawn({ uri, width, drawWidth }: { uri: string; width: number; drawWidth: number }) {
  const [pages, setPages] = useState<DrawnPage[]>([]);
  const [count, setCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    const made: string[] = [];
    (async () => {
      try {
        const doc = await openPdf(await pdfBytes(uri));
        try {
          if (gone) return;
          setCount(doc.numPages);
          for (let n = 1; n <= Math.min(doc.numPages, MAX_PAGES); n++) {
            const p = await drawPage(doc, n, drawWidth);
            if (gone) { URL.revokeObjectURL(p.uri); return; }
            made.push(p.uri);
            setPages((cur) => [...cur, p]);
          }
        } finally {
          closePdf(doc);
        }
      } catch (e) {
        if (!gone) setError(e instanceof Error ? e.message : 'This PDF could not be shown.');
      }
    })();
    return () => { gone = true; for (const u of made) URL.revokeObjectURL(u); };
  }, [uri, drawWidth]);

  if (error && !pages.length) return <PdfFallback uri={uri} width={width} note={error} />;
  const shown = Math.min(count ?? 0, MAX_PAGES);
  return (
    <View style={{ width, gap: 10 }}>
      {pages.map((p, i) => (
        <View key={p.uri} style={[st.sheet, { width, height: Math.round((width * p.height) / p.width) }]}>
          <Image source={{ uri: p.uri }} style={{ width: '100%', height: '100%' }} resizeMode="contain" accessibilityLabel={`Page ${i + 1}${count ? ` of ${count}` : ''}`} />
          {count && count > 1 ? <Text style={st.pageNo}>{i + 1} / {count}</Text> : null}
        </View>
      ))}
      {pages.length < shown || count === null ? (
        <View style={[st.sheet, st.wait, { width, height: pages.length ? 72 : Math.round(width * 1.29) }]}>
          <ActivityIndicator color={colors.accent} />
          <Muted>{count === null ? 'Opening the PDF…' : `Page ${pages.length + 1} of ${count}…`}</Muted>
        </View>
      ) : null}
      {count !== null && count > MAX_PAGES ? <Muted>Showing the first {MAX_PAGES} of {count} pages.</Muted> : null}
      {error ? <Muted style={{ color: colors.red }}>{error}</Muted> : null}
      <Pressable accessibilityRole="link" onPress={() => openFile(uri)} hitSlop={6} style={st.link}>
        <Icon name="open-outline" size={15} color={colors.accentInk} />
        <Text style={st.linkText}>Open in a new tab to print or download</Text>
      </Pressable>
    </View>
  );
}

/** No page drawing here (phone app, or the viewer did not load): say so and open the file itself. */
function PdfFallback({ uri, width, note }: { uri: string; width: number; note?: string }) {
  const canOpen = /^(https?|blob):/i.test(uri);
  return (
    <View style={[st.sheet, st.wait, { width, paddingVertical: 28, paddingHorizontal: 16 }]}>
      <Icon name="document-text-outline" size={40} color={colors.ink2} />
      <Text style={st.fallbackTitle}>PDF</Text>
      {note ? <Muted style={{ textAlign: 'center' }}>{note}</Muted> : null}
      {canOpen ? <Button small variant="secondary" title="Open the PDF" icon="open-outline" onPress={() => openFile(uri)} /> : null}
    </View>
  );
}

/** One stored page at reading size: a PDF is drawn out, anything else is the picture itself. */
export function DocPageView({ page, width, label }: { page: DocPage; width: number; label?: string }) {
  if (isPdfPage(page) && !page.uri.startsWith('sample:')) return <PdfPages uri={page.uri} width={width} />;
  return <PaperThumb page={page} width={width} label={label} />;
}

/** The pages of a document over the current screen: check a rate con against the form without leaving it. */
export function PagesModal({ visible, title, pages, onClose }: { visible: boolean; title: string; pages: DocPage[]; onClose: () => void }) {
  const { width } = useWindowDimensions();
  const wide = width >= 700;
  const sheetW = wide ? Math.min(900, Math.round(width * 0.94)) : width;
  const pageW = sheetW - 36;
  return (
    <Modal visible={visible} transparent animationType={wide ? 'fade' : 'slide'} onRequestClose={onClose}>
      <View style={[st.backdrop, wide ? { alignItems: 'center', justifyContent: 'center' } : { justifyContent: 'flex-end' }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" />
        <View style={[st.modal, wide ? { width: sheetW, maxHeight: '92%', borderRadius: radius.xl } : { width: '100%', maxHeight: '92%', borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl }]}>
          <View style={st.head}>
            <Text style={st.title} accessibilityRole="header" numberOfLines={1}>{title}</Text>
            <Pressable onPress={onClose} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close"><Icon name="close" size={22} color={colors.ink2} /></Pressable>
          </View>
          {visible ? (
            <ScrollView contentContainerStyle={{ padding: 18, paddingTop: 4, gap: 12, alignItems: 'center' }}>
              {pages.map((p, i) => <DocPageView key={i} page={p} width={pageW} label={pages.length > 1 ? `Page ${i + 1} of ${pages.length}` : undefined} />)}
            </ScrollView>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const st = StyleSheet.create({
  sheet: { backgroundColor: '#fff', borderRadius: 6, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, overflow: 'hidden' },
  wait: { alignItems: 'center', justifyContent: 'center', gap: 8 },
  pageNo: { position: 'absolute', right: 8, bottom: 8, fontSize: 11, fontWeight: '700', color: '#fff', backgroundColor: 'rgba(22,24,29,0.6)', paddingHorizontal: 7, paddingVertical: 2, borderRadius: 9, overflow: 'hidden' },
  link: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingVertical: 2 },
  linkText: { color: colors.accentInk, fontSize: 13, fontWeight: '700' },
  fallbackTitle: { fontSize: 15, fontWeight: '800', color: colors.ink2, letterSpacing: 1 },
  backdrop: { flex: 1, backgroundColor: 'rgba(22,24,29,0.45)' },
  modal: { backgroundColor: colors.bg, overflow: 'hidden' },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingHorizontal: 18, paddingTop: 16, paddingBottom: 10 },
  title: { flex: 1, fontSize: 18, fontWeight: '800', color: colors.ink },
});
