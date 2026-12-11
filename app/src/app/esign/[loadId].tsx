import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { SignaturePad } from '../../components/SignaturePad';
import { Button, Checkbox, Icon, PaperThumb } from '../../components/ui';
import { clearSignDraft, esignDeps, markSigned, takeSignDraft } from '../../lib/esign';
import { buildEsign, cleanBol, consentFor, receiptFromLoad, type Capture, type EsignDocType, type EsignPayload, type StrokePoint } from '../../lib/esignCore';
import { useLang } from '../../lib/i18n';
import { isQueued, useStore } from '../../store/AppStore';
import { colors, radius } from '../../theme';

type Step = 'handover' | 'receiver' | 'giveback' | 'refuse' | 'sending' | 'done';

/** Receiver screens have their own language switch: the receiver may not read the driver's language. */
const R = {
  en: {
    title: 'Proof of delivery', pages: 'What you are signing', receipt: 'Delivery receipt', carrier: 'Carrier', load: 'Load #', pickup: 'Pickup #', from: 'From', to: 'To',
    commodity: 'Commodity', weight: 'Weight', exceptions: 'Shortage or damage? Write it here (optional)', exceptionsPh: 'e.g. 2 cases damaged', name: 'Your printed name',
    sign: 'Sign here with your finger', clear: 'Clear', button: 'Sign', thanks: 'Thank you', back: 'Please give the phone back to the driver.', driver: "I'm the driver",
    tap: 'Tap a page to see it larger.', close: 'Close',
    // BOL at pickup (the shipper signs)
    titleBol: 'Bill of lading', receiptBol: 'Bill of lading', shipment: 'The shipment', pieces: 'Pieces', pallets: 'Pallets', weightKnown: 'Weight (lbs), if known', seal: 'Seal #',
    slc: 'Shipper load and count: the shipper loaded and counted the freight, the driver did not', exceptionsBol: 'Anything to note? (optional)', exceptionsBolPh: 'e.g. 1 pallet shrink-wrap torn',
  },
  es: {
    title: 'Prueba de entrega', pages: 'Lo que va a firmar', receipt: 'Recibo de entrega', carrier: 'Transportista', load: 'Carga #', pickup: 'Recogida #', from: 'Desde', to: 'Hasta',
    commodity: 'Mercancía', weight: 'Peso', exceptions: '¿Faltante o daño? Escríbalo aquí (opcional)', exceptionsPh: 'p. ej. 2 cajas dañadas', name: 'Su nombre en letra de molde',
    sign: 'Firme aquí con el dedo', clear: 'Borrar', button: 'Firmar', thanks: 'Gracias', back: 'Devuelva el teléfono al chofer, por favor.', driver: 'Soy el chofer',
    tap: 'Toque una página para verla más grande.', close: 'Cerrar',
    titleBol: 'Conocimiento de embarque', receiptBol: 'Conocimiento de embarque', shipment: 'El envío', pieces: 'Piezas', pallets: 'Tarimas', weightKnown: 'Peso (lb), si se sabe', seal: 'Sello #',
    slc: 'Cargado y contado por el remitente: el remitente cargó y contó la mercancía, el chofer no', exceptionsBol: '¿Algo que anotar? (opcional)', exceptionsBolPh: 'p. ej. 1 tarima con el plástico roto',
  },
};

const REASONS = ['Company policy: paper only', 'No one to sign', 'Disputes the load', 'No time'];

/**
 * The receiver signs the POD on the driver's phone (plan 06), or, with type=bol, the shipper signs the bill of lading
 * at pickup (same screens, plus pieces / pallets / weight / seal # / shipper load and count). The driver hands the phone over, the receiver reviews
 * the pages (or the delivery receipt made from the load), notes exceptions, types a name, agrees and signs, and gives
 * the phone back. It sends like any scan: with no signal it waits in the outbox.
 */
export default function ESign() {
  const { loadId, mode, type } = useLocalSearchParams<{ loadId: string; mode?: 'scan' | 'receipt'; type?: EsignDocType }>();
  const docType: EsignDocType = type === 'bol' ? 'bol' : 'pod';
  const isBol = docType === 'bol';
  const { load: getLoad, data, addDocument } = useStore();
  const { t, lang: driverLang } = useLang();
  const { width } = useWindowDimensions();
  const load = getLoad(loadId);
  const pages = useMemo(() => (mode === 'receipt' ? [] : takeSignDraft(loadId)), [loadId, mode]);
  const receipt = useMemo(() => (mode === 'receipt' && load ? receiptFromLoad(load, data.settings.companyName) : undefined), [mode, load, data.settings.companyName]);

  const [step, setStep] = useState<Step>('handover');
  const [lang, setLang] = useState<'en' | 'es'>(driverLang);
  const [shownAt, setShownAt] = useState('');
  const [name, setName] = useState('');
  const [exceptions, setExceptions] = useState('');
  const [consentedAt, setConsentedAt] = useState<string | undefined>();
  const [strokes, setStrokes] = useState<StrokePoint[][]>([]);
  const [aspect, setAspect] = useState(2.5);
  const [reason, setReason] = useState('');
  const [payload, setPayload] = useState<EsignPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [big, setBig] = useState<number | null>(null);
  const [result, setResult] = useState<'sent' | 'queued' | null>(null);
  const [bol, setBol] = useState({ pieces: '', pallets: '', weightLbs: load?.weightLbs ? String(load.weightLbs) : '', sealNumber: '', shipperLoadCount: false });
  const [err, setErr] = useState<string | null>(null);
  const r = R[lang];

  useEffect(() => () => clearSignDraft(), []);
  if (!load || (mode !== 'receipt' && !pages.length)) {
    return (
      <SafeAreaView style={[st.dark, st.center]}>
        <Text style={st.whiteBig}>{t('Nothing to sign')}</Text>
        <Button title={t('Back')} onPress={() => router.back()} style={{ marginTop: 24, alignSelf: 'stretch' }} />
      </SafeAreaView>
    );
  }

  const capture = (o: Partial<Capture>): Capture => ({
    signerName: name, lang, shownAt: shownAt || new Date().toISOString(), consentedAt, signedAt: new Date().toISOString(),
    exceptions, strokes, padAspect: aspect, receipt, ...(isBol ? { bol: cleanBol(bol) } : {}), ...o,
  });

  async function sign() {
    setBusy(true);
    try {
      // The time, GPS fix and hashes are taken now, while the receiver is at the phone.
      setPayload(await buildEsign(esignDeps, capture({}), pages, docType));
      setStep('giveback');
    } finally {
      setBusy(false);
    }
  }

  async function send(p: EsignPayload) {
    setStep('sending');
    setErr(null);
    try {
      const doc = await addDocument(load!.id, docType, pages, undefined, p);
      setResult(isQueued(doc) ? 'queued' : 'sent');
      markSigned(load!.id);
      setStep('done');
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('Upload failed. Try again when you have signal.'));
      setStep(p.refused ? 'refuse' : 'giveback');
    }
  }

  async function refuse() {
    setBusy(true);
    try {
      const p = await buildEsign(esignDeps, capture({ refused: { reason: reason.trim() || 'No reason given' }, strokes: [], consentedAt: undefined, shownAt: shownAt || new Date().toISOString() }), pages, docType);
      setPayload(p);
      await send(p);
    } finally {
      setBusy(false);
    }
  }

  // ---- driver: hand the phone over
  if (step === 'handover') {
    return (
      <SafeAreaView style={[st.dark, st.center]}>
        <Icon name="phone-portrait-outline" size={56} color="#fff" />
        <Text style={st.whiteBig}>{t(isBol ? 'Hand the phone to the shipper' : 'Hand the phone to the receiver')}</Text>
        <Text style={st.dim}>
          #{load.loadNumber} · {receipt ? t(isBol ? 'Bill of lading made from the load' : 'Delivery receipt made from the load') : `${pages.length} ${pages.length === 1 ? t('page') : t('pages')}`}
        </Text>
        <View style={{ alignSelf: 'stretch', gap: 10, marginTop: 32 }}>
          <Button title={t('Hand over')} icon="arrow-forward" onPress={() => { setShownAt(new Date().toISOString()); setStep('receiver'); }} />
          <Button title={t(isBol ? "Shipper won't sign" : "Receiver won't sign")} variant="secondary" onPress={() => { setShownAt(new Date().toISOString()); setStep('refuse'); }} />
          <Button title={t('Cancel')} variant="secondary" onPress={() => router.back()} />
        </View>
      </SafeAreaView>
    );
  }

  // ---- driver: refusal
  if (step === 'refuse') {
    return (
      <SafeAreaView style={st.light}>
        <ScrollView contentContainerStyle={st.pad} keyboardShouldPersistTaps="handled">
          <Text style={st.h1}>{t('Refused to sign')}</Text>
          <Text style={st.muted}>{t(isBol ? 'The office sees this right away.' : 'The office sees this right away. Their POD request stays open.')}</Text>
          <Text style={st.label}>{t(isBol ? "Shipper's name" : "Receiver's name")}</Text>
          <TextInput style={st.input} value={name} onChangeText={setName} autoCapitalize="words" placeholder="J. Ruiz" placeholderTextColor={colors.ink3} />
          <Text style={st.label}>{t('Reason')}</Text>
          <View style={st.chips}>
            {REASONS.map((x) => (
              <Pressable key={x} accessibilityRole="button" onPress={() => setReason(t(x))} style={[st.chip, reason === t(x) && st.chipOn]}>
                <Text style={[st.chipText, reason === t(x) && { color: '#fff' }]}>{t(x)}</Text>
              </Pressable>
            ))}
          </View>
          <TextInput style={[st.input, { minHeight: 70 }]} value={reason} onChangeText={setReason} multiline placeholder={t('What they said')} placeholderTextColor={colors.ink3} />
          {err ? <Text style={st.err}>{err}</Text> : null}
          <Button title={t('Save refusal')} variant="danger" loading={busy} disabled={!name.trim() || !reason.trim()} onPress={refuse} />
          <Button title={t('Back')} variant="secondary" onPress={() => setStep('handover')} />
        </ScrollView>
      </SafeAreaView>
    );
  }

  // ---- receiver: give the phone back
  if (step === 'giveback') {
    return (
      <SafeAreaView style={[st.dark, st.center]}>
        <View style={st.ok}><Icon name="checkmark" size={44} color="#fff" /></View>
        <Text style={st.whiteBig}>{r.thanks}</Text>
        <Text style={[st.dim, { fontSize: 20, lineHeight: 28 }]}>{r.back}</Text>
        {err ? <Text style={[st.err, { textAlign: 'center' }]}>{err}</Text> : null}
        <View style={{ alignSelf: 'stretch', marginTop: 40 }}>
          <Button title={r.driver} onPress={() => payload && send(payload)} />
        </View>
      </SafeAreaView>
    );
  }

  if (step === 'sending') {
    return (
      <SafeAreaView style={[st.dark, st.center]}>
        <ActivityIndicator color="#fff" size="large" />
        <Text style={st.dim}>{t('Sending…')}</Text>
      </SafeAreaView>
    );
  }

  // ---- driver: confirmation
  if (step === 'done') {
    const refused = !!payload?.refused;
    return (
      <SafeAreaView style={[st.dark, st.center]}>
        <View style={[st.ok, (result === 'queued' || refused) && { backgroundColor: colors.amber }]}>
          <Icon name={result === 'queued' ? 'cloud-upload-outline' : refused ? 'alert' : 'checkmark'} size={40} color="#fff" />
        </View>
        <Text style={st.whiteBig}>{refused ? t('Refusal saved') : `${t('Signed by')} ${name.trim()}`}</Text>
        <Text style={st.dim}>
          {result === 'queued' ? t("No signal right now. It sends by itself when you're back in coverage.") : refused ? t('The office has it. They will tell you what they need.') : t(isBol ? 'The office has the signed BOL.' : 'The office has the signed POD.')}
        </Text>
        <View style={{ alignSelf: 'stretch', gap: 10, marginTop: 32 }}>
          <Button title={t('Done')} onPress={() => router.back()} />
          {isBol ? null : <Button title={t('Report an extra charge')} variant="secondary" onPress={() => router.replace(`/report/${load.id}`)} />}
        </View>
      </SafeAreaView>
    );
  }

  // ---- receiver: review and sign
  const thumbW = Math.min(width - 48, 300);
  const ready = !!name.trim() && !!consentedAt && strokes.length > 0;
  return (
    <SafeAreaView style={st.light}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={st.pad} keyboardShouldPersistTaps="handled" scrollEnabled={big === null}>
          <View style={st.row}>
            <Text style={[st.h1, { flex: 1 }]}>{isBol ? r.titleBol : r.title}</Text>
            <View style={st.langs}>
              {(['en', 'es'] as const).map((l) => (
                <Pressable key={l} accessibilityRole="button" onPress={() => setLang(l)} style={[st.lang, lang === l && st.langOn]}>
                  <Text style={[st.langText, lang === l && { color: '#fff' }]}>{l === 'en' ? 'English' : 'Español'}</Text>
                </Pressable>
              ))}
            </View>
          </View>

          <Text style={st.label}>{r.pages}</Text>
          {receipt ? (
            <View style={st.receipt}>
              <Text style={st.receiptTitle}>{(isBol ? r.receiptBol : r.receipt).toUpperCase()}</Text>
              {([[r.carrier, receipt.carrier], [r.load, receipt.loadNumber], [r.pickup, receipt.pickupNumber || '-'], [r.from, receipt.from], [r.to, receipt.to], [r.commodity, receipt.commodity || '-'], [r.weight, receipt.weightLbs ? `${receipt.weightLbs.toLocaleString('en-US')} lbs` : '-']] as const).map(([k, v]) => (
                <View key={k} style={st.receiptRow}>
                  <Text style={st.receiptKey}>{k}</Text>
                  <Text style={st.receiptVal}>{v}</Text>
                </View>
              ))}
            </View>
          ) : (
            <>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
                {pages.map((p, i) => (
                  <Pressable key={i} accessibilityRole="button" onPress={() => setBig(i)}>
                    <PaperThumb page={p} width={pages.length === 1 ? thumbW : Math.min(thumbW, 200)} label={`${i + 1} / ${pages.length}`} />
                  </Pressable>
                ))}
              </ScrollView>
              <Text style={st.muted}>{r.tap}</Text>
            </>
          )}

          {isBol ? (
            <>
              <Text style={st.label}>{r.shipment}</Text>
              <View style={st.bolGrid}>
                {([['pieces', r.pieces], ['pallets', r.pallets], ['weightLbs', r.weightKnown]] as const).map(([k, label]) => (
                  <View key={k} style={st.bolCell}>
                    <Text style={st.muted}>{label}</Text>
                    <TextInput style={st.input} value={bol[k]} onChangeText={(v) => setBol({ ...bol, [k]: v.replace(/[^\d,]/g, '') })} keyboardType="number-pad" maxLength={9} />
                  </View>
                ))}
                <View style={st.bolCell}>
                  <Text style={st.muted}>{r.seal}</Text>
                  <TextInput style={st.input} value={bol.sealNumber} onChangeText={(v) => setBol({ ...bol, sealNumber: v })} autoCapitalize="characters" autoCorrect={false} maxLength={40} />
                </View>
              </View>
              <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: bol.shipperLoadCount }} onPress={() => setBol({ ...bol, shipperLoadCount: !bol.shipperLoadCount })} style={st.consent}>
                <Checkbox checked={bol.shipperLoadCount} onPress={() => setBol({ ...bol, shipperLoadCount: !bol.shipperLoadCount })} />
                <Text style={st.consentText}>{r.slc}</Text>
              </Pressable>
            </>
          ) : null}

          <Text style={st.label}>{isBol ? r.exceptionsBol : r.exceptions}</Text>
          <TextInput style={[st.input, { minHeight: 64 }]} value={exceptions} onChangeText={setExceptions} multiline placeholder={isBol ? r.exceptionsBolPh : r.exceptionsPh} placeholderTextColor={colors.ink3} maxLength={500} />

          <Text style={st.label}>{r.name}</Text>
          <TextInput style={[st.input, { fontSize: 22 }]} value={name} onChangeText={setName} autoCapitalize="words" autoCorrect={false} maxLength={80} />

          <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: !!consentedAt }} onPress={() => setConsentedAt(consentedAt ? undefined : new Date().toISOString())} style={st.consent}>
            <Checkbox checked={!!consentedAt} onPress={() => setConsentedAt(consentedAt ? undefined : new Date().toISOString())} />
            <Text style={st.consentText}>{consentFor(docType, lang)}</Text>
          </Pressable>

          <SignaturePad hint={r.sign} clearLabel={r.clear} height={210} onChange={(s, a) => { setStrokes(s); setAspect(a); }} />

          <Button title={r.button} icon="create-outline" loading={busy} disabled={!ready} onPress={sign} />
        </ScrollView>
      </KeyboardAvoidingView>
      {big !== null && pages[big] ? (
        <Pressable accessibilityRole="button" onPress={() => setBig(null)} style={st.viewer}>
          <PaperThumb page={pages[big]} width={Math.min(width - 24, 700)} label={`${big + 1} / ${pages.length}`} />
          <Text style={[st.dim, { marginTop: 12 }]}>{r.close}</Text>
        </Pressable>
      ) : null}
    </SafeAreaView>
  );
}

const st = StyleSheet.create({
  dark: { flex: 1, backgroundColor: '#0D0F12' },
  light: { flex: 1, backgroundColor: colors.bg },
  center: { alignItems: 'center', justifyContent: 'center', padding: 24 },
  pad: { padding: 20, gap: 12, paddingBottom: 48 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  h1: { fontSize: 28, fontWeight: '800', color: colors.ink },
  label: { fontSize: 17, fontWeight: '700', color: colors.ink, marginTop: 6 },
  muted: { fontSize: 15, color: colors.ink2 },
  input: { backgroundColor: '#fff', borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: 14, fontSize: 18, color: colors.ink },
  langs: { flexDirection: 'row', gap: 6 },
  lang: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 999, backgroundColor: colors.surfaceAlt },
  langOn: { backgroundColor: colors.ink },
  langText: { fontWeight: '800', fontSize: 15, color: colors.ink },
  consent: { flexDirection: 'row', gap: 12, alignItems: 'flex-start', backgroundColor: '#fff', borderRadius: radius.md, padding: 14, borderWidth: 1, borderColor: colors.line },
  consentText: { flex: 1, fontSize: 16, lineHeight: 22, color: colors.ink },
  receipt: { backgroundColor: '#fff', borderRadius: radius.md, padding: 16, borderWidth: 1, borderColor: colors.line, gap: 8 },
  receiptTitle: { fontSize: 18, fontWeight: '800', color: colors.ink, marginBottom: 4 },
  receiptRow: { flexDirection: 'row', gap: 10 },
  receiptKey: { width: 110, fontSize: 15, color: colors.ink3 },
  receiptVal: { flex: 1, fontSize: 16, fontWeight: '700', color: colors.ink },
  bolGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  bolCell: { flexGrow: 1, flexBasis: 140, gap: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 999, backgroundColor: colors.surfaceAlt },
  chipOn: { backgroundColor: colors.ink },
  chipText: { fontWeight: '700', color: colors.ink },
  whiteBig: { color: '#fff', fontSize: 28, fontWeight: '800', marginTop: 18, marginBottom: 8, textAlign: 'center' },
  dim: { color: 'rgba(255,255,255,0.7)', fontSize: 16, textAlign: 'center', lineHeight: 22 },
  ok: { width: 84, height: 84, borderRadius: 42, backgroundColor: colors.green, alignItems: 'center', justifyContent: 'center' },
  err: { color: colors.red, fontWeight: '700', fontSize: 15 },
  viewer: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(13,15,18,0.95)', alignItems: 'center', justifyContent: 'center', padding: 12 },
});
