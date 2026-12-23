import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button, Icon, PaperThumb } from '../../components/ui';
import { DOC_LABELS } from '../../lib/billing';
import { capture, quickRefs, readText, sampleText, scanCapabilities, scanWithNativeScanner, textMentions } from '../../lib/scanner';
import { samplePage, samplesAllowed } from '../../lib/capture';
import { setSignDraft, takeSigned } from '../../lib/esign';
import { canOfferEsign } from '../../lib/esignCore';
import { useLang } from '../../lib/i18n';
import { isQueued, useStore } from '../../store/AppStore';
import { colors, radius } from '../../theme';
import type { DocPage, DocType, LoadDocument } from '../../types';

const TYPES: DocType[] = ['pod', 'bol', 'lumper', 'scale', 'other'];

/**
 * Driver scans paperwork.
 *  - Installed app: the phone's own document scanner (edge detection, straightening, multi-page),
 *    then on-device OCR reads the text so we can confirm the load before sending.
 *  - Expo Go / browser: camera or photo library, no OCR.
 * loadId "any" = scan without picking a load: the server matches it from the text, or the office files it.
 */
export default function Scan() {
  const { loadId, type: initial } = useLocalSearchParams<{ loadId: string; type?: DocType }>();
  const { load: getLoad, addDocument, uploadScan, data, session } = useStore();
  const demo = samplesAllowed(session);
  const { width, height } = useWindowDimensions();
  const anyLoad = loadId === 'any';
  const load = anyLoad ? undefined : getLoad(loadId);
  const caps = scanCapabilities();
  const { t } = useLang();
  const [queued, setQueued] = useState(false);
  const [type, setType] = useState<DocType>(initial ?? 'pod');
  const [pages, setPages] = useState<DocPage[]>([]);
  const [text, setText] = useState('');
  const [reading, setReading] = useState(false);
  const [focus, setFocus] = useState<number | null>(null);
  const [phase, setPhase] = useState<'capture' | 'sending' | 'sent'>('capture');
  const [result, setResult] = useState<LoadDocument | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // E-signed POD (plan 06): the receiver signs on this phone. Only when the company turned it on and the broker takes it.
  // E-signed BOL: the shipper signs at pickup (settings.esignBol, which follows esignPod until set on its own).
  const esignOn = canOfferEsign({ role: session?.role, platform: Platform.OS, type, esignPod: data.settings?.esignPod, esignBol: data.settings?.esignBol, hasLoad: !!load, brokerNeedsPaper: !!data.brokers.find((b) => b.id === load?.brokerId)?.needsPaperPod });
  const realPages = pages.filter((p) => !p.uri.startsWith('sample:'));
  // Back from a finished signing: this scan is done too.
  useFocusEffect(useCallback(() => { if (load && takeSigned(load.id)) router.back(); }, [load]));

  // Read the text whenever the pages change (on the phone, a second or two per page).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- no pages, no text: cleared with the pages
    if (!pages.length) return setText('');
    if (pages.every((p) => p.uri.startsWith('sample:'))) {
      setText(sampleText(type === 'lumper' ? 'receipt' : 'pod', load ?? undefined));
      return;
    }
    let cancelled = false;
    setReading(true);
    readText(pages).then((t) => {
      if (!cancelled) {
        setText(t);
        setReading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [pages]);

  // Open the native scanner straight away when it exists: one tap from "Scan the POD" to the camera.
  useEffect(() => {
    if (caps.nativeScanner) startNativeScan();
  }, []);

  async function startNativeScan() {
    const scanned = await scanWithNativeScanner();
    if (scanned === null) return; // not available: stay on the fallback screen
    if (scanned.length) setPages((p) => [...p, ...scanned]);
  }

  async function shoot(source: 'camera' | 'library' | 'sample', replaceAt?: number) {
    const p = source === 'sample' ? (demo ? samplePage(type === 'lumper' ? 'receipt' : 'pod') : null) : await capture(source, { allowSample: demo });
    if (!p) return;
    setPages((prev) => {
      if (replaceAt == null) return [...prev, p];
      const n = [...prev];
      n[replaceAt] = p;
      return n;
    });
    setFocus(null);
  }

  async function send() {
    setPhase('sending');
    setErr(null);
    try {
      const doc = anyLoad ? await uploadScan(type, pages, text) : await addDocument(loadId, type, pages, text);
      if (isQueued(doc)) setQueued(true);
      else setResult(doc);
      setPhase('sent');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Upload failed. Try again when you have signal.');
      setPhase('capture');
    }
  }

  if (phase === 'sent') {
    const matched = result?.loadId ? getLoad(result.loadId) : undefined;
    return (
      <SafeAreaView style={[st.dark, { alignItems: 'center', justifyContent: 'center', padding: 24 }]}>
        <View style={[st.okCircle, queued && { backgroundColor: colors.amber }]}><Icon name={queued ? 'cloud-upload-outline' : 'checkmark'} size={40} color="#fff" /></View>
        <Text style={st.bigWhite}>{queued ? t('Saved on this phone') : `${t(DOC_LABELS[type])} ${t('sent')}`}</Text>
        {queued ? <Text style={st.dim}>{t("No signal right now. It sends by itself when you're back in coverage.")}</Text> : <Text style={st.dim}>
          {pages.length} {pages.length === 1 ? 'page' : 'pages'}
          {matched ? ` filed on load #${matched.loadNumber}${anyLoad ? ' (matched from the text on the page)' : ''}.` : ' sent to the office. They will file it on the right load.'}
        </Text>}
        <Text style={[st.dim, { marginTop: 8 }]}>{t('The office reviews it and lets you know if a page needs a rescan.')}</Text>
        <View style={{ width: '100%', gap: 10, marginTop: 32 }}>
          <Button title={t('Done')} onPress={() => router.back()} />
          {matched || (queued && load) ? <Button title={t('Report an extra charge')} variant="secondary" onPress={() => router.replace(`/report/${(matched ?? load)!.id}`)} /> : null}
        </View>
      </SafeAreaView>
    );
  }

  const big = focus != null ? pages[focus] : pages[pages.length - 1];
  const previewW = Math.max(150, Math.min(width - 64, 340, (height - (text || reading ? 470 : 380)) / 1.29));
  const refs = quickRefs(text);
  const mentions = load && text ? textMentions(text, load) : undefined;

  return (
    <SafeAreaView style={st.dark}>
      <View style={st.top}>
        <Pressable accessibilityRole="button" onPress={() => router.back()} hitSlop={10} style={st.round}><Icon name="close" color="#fff" /></Pressable>
        <Text style={st.title}>{anyLoad ? t('Scan paperwork') : `#${load?.loadNumber ?? ''}`}</Text>
        <View style={{ width: 40 }} />
      </View>

      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={st.types}>
        {TYPES.map((x) => (
          <Pressable accessibilityRole="button" key={x} onPress={() => setType(x)} style={[st.type, type === x && st.typeOn]}>
            <Text style={[st.typeText, type === x && { color: colors.ink }]}>{t(DOC_LABELS[x])}</Text>
          </Pressable>
        ))}
      </ScrollView>

      <View style={st.stage}>
        {big ? (
          <>
            <PaperThumb page={big} width={previewW} />
            {focus != null ? (
              <View style={st.reviewBar}>
                <Pressable accessibilityRole="button" onPress={() => (caps.nativeScanner ? startNativeScan() : shoot('camera', focus))} style={st.reviewBtn}><Icon name="refresh" color="#fff" size={18} /><Text style={st.reviewText}>Retake</Text></Pressable>
                <Pressable accessibilityRole="button" onPress={() => { setPages((p) => p.filter((_, i) => i !== focus)); setFocus(null); }} style={st.reviewBtn}><Icon name="trash-outline" color="#fff" size={18} /><Text style={st.reviewText}>Remove</Text></Pressable>
                <Pressable accessibilityRole="button" onPress={() => setFocus(null)} style={st.reviewBtn}><Icon name="checkmark" color="#fff" size={18} /><Text style={st.reviewText}>Keep</Text></Pressable>
              </View>
            ) : null}
          </>
        ) : (
          <View style={[st.frame, { width: previewW, height: previewW * 1.29 }]}>
            {[st.cTL, st.cTR, st.cBL, st.cBR].map((c, i) => <View key={i} style={[st.corner, c]} />)}
            <Icon name="document-text-outline" size={40} color="rgba(255,255,255,0.5)" />
            <Text style={[st.dim, { marginTop: 12 }]}>
              {caps.nativeScanner ? 'Tap the shutter to open the scanner. It finds the page edges for you.' : type === 'pod' ? t('Lay the signed POD flat on a dark surface and fill the frame.') : `Lay the ${DOC_LABELS[type].toLowerCase()} flat on a dark surface and fill the frame.`}
            </Text>
            {type === 'pod' ? <Text style={[st.dim, { marginTop: 6, fontWeight: '700' }]}>{t("Make sure the receiver's signature shows.")}</Text> : null}
          </View>
        )}
      </View>

      {/* What the phone read off the page */}
      {pages.length ? (
        <View style={st.ocr}>
          {reading ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <ActivityIndicator color="#fff" size="small" />
              <Text style={st.ocrText}>Reading the page…</Text>
            </View>
          ) : text ? (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              {mentions !== undefined ? (
                <View style={[st.tag, { backgroundColor: mentions ? colors.green : colors.amber }]}>
                  <Icon name={mentions ? 'checkmark' : 'alert'} size={12} color="#fff" />
                  <Text style={st.tagText}>{mentions ? 'Matches this load' : "Load number not found on page"}</Text>
                </View>
              ) : null}
              {refs.bol ? <View style={st.tag}><Text style={st.tagText}>BOL {refs.bol}</Text></View> : null}
              {refs.pickup ? <View style={st.tag}><Text style={st.tagText}>PU {refs.pickup}</Text></View> : null}
              {refs.pro ? <View style={st.tag}><Text style={st.tagText}>PRO {refs.pro}</Text></View> : null}
              {type === 'pod' ? (
                <View style={st.tag}><Text style={st.tagText}>{refs.signed ? 'Signature line found' : 'No signature line found'}</Text></View>
              ) : null}
            </View>
          ) : (
            <Text style={st.ocrText}>{caps.onDeviceOcr ? 'No text found. Check the page is in focus.' : 'Text reading runs in the installed app.'}</Text>
          )}
        </View>
      ) : null}
      {err ? <Text style={[st.dim, { color: '#FF9C8F', paddingHorizontal: 20 }]}>{err}</Text> : null}

      {esignOn && load ? (
        <View style={st.esign}>
          {realPages.length ? (
            <Pressable accessibilityRole="button" onPress={() => { setSignDraft(load.id, realPages); router.push(`/esign/${load.id}?mode=scan&type=${type}`); }} style={st.esignBtn}>
              <Icon name="create-outline" color={colors.ink} size={18} />
              <Text style={st.esignText}>{t(type === 'bol' ? 'Shipper signs on this phone' : 'Receiver signs on this phone')}</Text>
            </Pressable>
          ) : (
            <Pressable accessibilityRole="button" onPress={() => router.push(`/esign/${load.id}?mode=receipt&type=${type}`)} style={[st.esignBtn, { backgroundColor: 'rgba(255,255,255,0.14)' }]}>
              <Icon name="receipt-outline" color="#fff" size={18} />
              <Text style={[st.esignText, { color: '#fff' }]}>{t(type === 'bol' ? 'No paper: make a BOL from the load' : 'No paper: make a delivery receipt')}</Text>
            </Pressable>
          )}
        </View>
      ) : null}

      <View style={st.bottom}>
        <View style={{ width: 84 }}>
          {pages.length ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 6 }}>
              {pages.map((p, i) => (
                <Pressable accessibilityRole="button" key={i} onPress={() => setFocus(i)} style={[focus === i && { borderColor: colors.accent, borderWidth: 2, borderRadius: 4 }]}>
                  <PaperThumb page={p} width={36} />
                </Pressable>
              ))}
            </ScrollView>
          ) : (
            <Pressable accessibilityRole="button" onPress={() => shoot('library')} style={st.side}>
              <Icon name="images-outline" color="#fff" />
              <Text style={st.sideText}>Photos</Text>
            </Pressable>
          )}
        </View>

        <Pressable accessibilityRole="button" onPress={() => (caps.nativeScanner ? startNativeScan() : shoot('camera'))} onLongPress={demo ? () => shoot('sample') : undefined} style={st.shutter} accessibilityLabel="Scan a page">
          <View style={st.shutterIn} />
        </Pressable>

        <View style={{ width: 84, alignItems: 'flex-end' }}>
          {pages.length ? (
            <Pressable accessibilityRole="button" onPress={send} disabled={phase === 'sending' || reading} style={[st.send, reading && { opacity: 0.6 }]}>
              {phase === 'sending' ? <ActivityIndicator color={colors.ink} /> : <Text style={st.sendText}>{t('Send')} {pages.length}</Text>}
            </Pressable>
          ) : null}
        </View>
      </View>
      {demo && !pages.length ? (
        <Pressable accessibilityRole="button" onPress={() => shoot('sample')} hitSlop={6}>
          <Text style={[st.dim, { textAlign: 'center', paddingBottom: 8 }]}>No camera? Tap here to use a sample page</Text>
        </Pressable>
      ) : pages.length ? (
        <Text style={[st.dim, { textAlign: 'center', paddingBottom: 8 }]}>{t('Add more pages, or tap a page to retake it')}</Text>
      ) : null}
    </SafeAreaView>
  );
}

const C = 26;
const st = StyleSheet.create({
  dark: { flex: 1, backgroundColor: '#0D0F12' },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingTop: 8 },
  round: { width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.12)', alignItems: 'center', justifyContent: 'center' },
  title: { color: '#fff', fontWeight: '700', fontSize: 16 },
  types: { gap: 8, paddingHorizontal: 16, paddingVertical: 14 },
  type: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.1)' },
  typeOn: { backgroundColor: '#fff' },
  typeText: { color: 'rgba(255,255,255,0.8)', fontWeight: '700', fontSize: 14 },
  stage: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16 },
  frame: { alignItems: 'center', justifyContent: 'center', padding: 24 },
  corner: { position: 'absolute', width: C, height: C, borderColor: colors.accent },
  cTL: { top: 0, left: 0, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 6 },
  cTR: { top: 0, right: 0, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 6 },
  cBL: { bottom: 0, left: 0, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 6 },
  cBR: { bottom: 0, right: 0, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 6 },
  reviewBar: { flexDirection: 'row', gap: 8, marginTop: 14 },
  reviewBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(255,255,255,0.14)', paddingHorizontal: 14, paddingVertical: 10, borderRadius: 999 },
  reviewText: { color: '#fff', fontWeight: '700' },
  ocr: { marginHorizontal: 16, padding: 10, borderRadius: radius.md, backgroundColor: 'rgba(255,255,255,0.08)' },
  ocrText: { color: 'rgba(255,255,255,0.75)', fontSize: 13 },
  tag: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: 'rgba(255,255,255,0.16)', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999 },
  tagText: { color: '#fff', fontSize: 12, fontWeight: '700' },
  esign: { paddingHorizontal: 16, paddingTop: 10 },
  esignBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: '#fff', borderRadius: radius.md, paddingVertical: 12, paddingHorizontal: 14 },
  esignText: { color: colors.ink, fontWeight: '800', fontSize: 15, flexShrink: 1 },
  bottom: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingVertical: 14 },
  side: { alignItems: 'center', gap: 4 },
  sideText: { color: '#fff', fontSize: 12, fontWeight: '600' },
  shutter: { width: 76, height: 76, borderRadius: 38, borderWidth: 4, borderColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  shutterIn: { width: 60, height: 60, borderRadius: 30, backgroundColor: '#fff' },
  send: { backgroundColor: '#fff', borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 10, minWidth: 80, alignItems: 'center' },
  sendText: { color: colors.ink, fontWeight: '800', fontSize: 15 },
  dim: { color: 'rgba(255,255,255,0.65)', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  bigWhite: { color: '#fff', fontSize: 26, fontWeight: '800', marginTop: 18, marginBottom: 8 },
  okCircle: { width: 80, height: 80, borderRadius: 40, backgroundColor: colors.green, alignItems: 'center', justifyContent: 'center' },
});
