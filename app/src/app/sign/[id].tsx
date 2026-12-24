// Sign and fill: draw a signature once, put it on the page, type the few words a rate con asks for (driver name,
// truck, date), and save. The result is a new version of the document; the original stays in its history.
// Nothing else is here on purpose: the full editor (HaulBook PDF) is still on the load for the rare bigger job.
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Image, Modal, PanResponder, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions, type GestureResponderEvent } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { docName, lockReason } from '../../components/editors';
import { SignaturePad } from '../../components/SignaturePad';
import { Banner, Body, Button, Card, Empty, H2, HStack, Icon, Muted, Screen } from '../../components/ui';
import { download, editorsApi } from '../../lib/editors';
import { INK_COLOR, SIGN_FONT, TEXT_COLOR, openSources, pagePreview, signedPdf, type Sources } from '../../lib/signCanvas';
import { INK, TEXT_LINE, itemBox, moveItem, placeItem, quickTexts, readSignature, resizeItem, signaturePath, tightSignature, writeSignature, type QuickText, type SignItem, type Signature } from '../../lib/signCore';
import { useStore } from '../../store/AppStore';
import { colors, radius } from '../../theme';
import type { DocPage, LoadDocument } from '../../types';

/** Pages are drawn once at this width and scaled to the window. */
const PREVIEW_WIDTH = 900;
type Tool = 'signature' | 'text' | null;

export default function SignScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data, session, refresh } = useStore();
  const [saved, setSaved] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const doc = data.documents.find((d) => d.id === id);
  if (!doc) return <Screen><Empty icon="document-outline" title="Document not found" body="It may be older than the documents kept on this screen. Open it from its load." /></Screen>;
  const load = data.loads.find((l) => l.id === doc.loadId);
  const driver = data.drivers.find((d) => d.id === load?.driverId);
  const name = docName(doc);
  const title = `${name}${load ? ` · #${load.loadNumber}` : ''}`;
  const live = session?.mode === 'live' && !!session.token && session.role === 'office';
  const locked = lockReason(doc);
  const back = () => (load ? router.replace(`/load/${load.id}`) : router.back());

  if (Platform.OS !== 'web') {
    return (
      <Screen>
        <Stack.Screen options={{ title: 'Sign and fill' }} />
        <Empty icon="desktop-outline" title="Sign in a browser" body="Signing works in a web browser for now. Open HaulBook in the browser on this phone or on a computer." />
      </Screen>
    );
  }
  if (saved !== null) {
    return (
      <Screen>
        <Stack.Screen options={{ title: 'Sign and fill' }} />
        <Card style={{ gap: 10, alignItems: 'flex-start' }}>
          <HStack gap={10}>
            <Icon name="checkmark-circle" size={26} color={colors.green} />
            <H2>Signed copy saved</H2>
          </HStack>
          <Body>{title} is now version {saved}. The copy from before is kept under Versions on the load, and can be made current again.</Body>
          {err ? <Banner tone="red" title={err} /> : null}
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Button small title="View the signed copy" icon="eye-outline" onPress={() => router.replace(`/doc/${doc.id}?view=pages`)} />
            <Button small variant="secondary" title="Download PDF" icon="download-outline" loading={busy} onPress={async () => {
              setBusy(true);
              setErr(null);
              try {
                const bytes = await editorsApi(session!.token!).documentPdf(doc.id);
                download(bytes, `${name} ${load?.loadNumber ?? ''} signed.pdf`.replace(/[^\w .-]+/g, '').replace(/\s+/g, ' '), 'application/pdf');
              } catch (e) {
                setErr(e instanceof Error ? e.message : 'The download failed.');
              } finally {
                setBusy(false);
              }
            }} />
            <Button small variant="ghost" title={load ? 'Back to the load' : 'Back'} onPress={back} />
          </HStack>
        </Card>
      </Screen>
    );
  }
  if (locked) return <Screen><Stack.Screen options={{ title: 'Sign and fill' }} /><Banner tone="amber" icon="lock-closed-outline" title={`${name} can't be changed`} body={locked} /></Screen>;

  const quick = quickTexts({ today: new Date(), driverName: driver?.name, driverPhone: driver?.phone, truck: driver?.truck, company: data.settings?.companyName, mc: data.settings?.mcNumber, myName: session?.name });
  return (
    <>
      <Stack.Screen options={{ title: 'Sign and fill' }} />
      {/* A new version of the document starts the tool again from its new pages. */}
      <SignTool key={`${doc.id}:${doc.version ?? 1}`} doc={doc} title={title} quick={quick} userId={session?.userId ?? 'me'}
        canSave={live} saveNote={live ? null : 'Saving a signed copy needs the live server. This is the offline demo.'}
        onSave={async (pdf) => {
          const r = await editorsApi(session!.token!).saveVersion(doc.id, pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer, 'Signed in HaulBook');
          setSaved(r.version);
          await refresh();
        }} />
    </>
  );
}

function SignTool({ doc, title, quick, userId, canSave, saveNote, onSave }: {
  doc: LoadDocument; title: string; quick: QuickText[]; userId: string; canSave: boolean; saveNote: string | null; onSave: (pdf: Uint8Array) => Promise<void>;
}) {
  const { width: winW } = useWindowDimensions();
  const wide = winW >= 980;
  const pageW = Math.round(Math.max(240, Math.min(wide ? winW - 340 - 56 : winW - 24, PREVIEW_WIDTH)));
  // The links to the pages are signed again on every refresh; the tool keeps the ones it opened with.
  const [pages] = useState<DocPage[]>(doc.pages);
  const [src, setSrc] = useState<Sources | null>(null);
  const [previews, setPreviews] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const storageKey = `hb.signature.${userId}`;
  const [sig, setSig] = useState<Signature | null>(() => {
    try { return readSignature(globalThis.localStorage?.getItem(storageKey)); } catch { return null; }
  });
  const [padOpen, setPadOpen] = useState(false);
  const [items, setItems] = useState<SignItem[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const pageNodes = useRef(new Map<number, View>());
  const counter = useRef(0);

  useEffect(() => {
    let gone = false;
    let opened: Sources | null = null;
    const urls: string[] = [];
    (async () => {
      try {
        opened = await openSources(pages);
        if (gone) return opened.close();
        setSrc(opened);
        for (const p of opened.pages) {
          const u = await pagePreview(p, PREVIEW_WIDTH);
          if (gone) return URL.revokeObjectURL(u);
          urls.push(u);
          setPreviews((cur) => [...cur, u]);
        }
      } catch (e) {
        if (!gone) setError(e instanceof Error ? e.message : 'This document could not be opened.');
      }
    })();
    return () => { gone = true; opened?.close(); for (const u of urls) URL.revokeObjectURL(u); };
  }, [pages]);

  const aspectOf = useCallback((page: number) => (src?.pages[page] ? src.pages[page].ptWidth / src.pages[page].ptHeight : 612 / 792), [src]);
  const select = useCallback((id: string | null) => setSelected(id), []);
  const nudge = useCallback((id: string, dx: number, dy: number) => setItems((cur) => cur.map((it) => (it.id === id ? moveItem(it, dx, dy, aspectOf(it.page), sig) : it))), [aspectOf, sig]);
  const change = (id: string, f: (it: SignItem) => SignItem) => setItems((cur) => cur.map((it) => (it.id === id ? f(it) : it)));
  const remove = useCallback((id: string) => { setItems((cur) => cur.filter((it) => it.id !== id)); setSelected((s) => (s === id ? null : s)); }, []);
  const current = items.find((it) => it.id === selected) ?? null;

  // Delete removes the selected item, Escape puts the tool down. Typing in a box is left alone.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && selected) { e.preventDefault(); remove(selected); }
      if (e.key === 'Escape') { setTool(null); setSelected(null); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selected, remove]);

  function pressPage(page: number, e: GestureResponderEvent) {
    if (!tool) return setSelected(null);
    const node = pageNodes.current.get(page) as unknown as HTMLElement | undefined;
    const rect = node?.getBoundingClientRect?.();
    const ev = e.nativeEvent as unknown as { clientX?: number; clientY?: number; pageX?: number; pageY?: number };
    const cx = ev.clientX ?? ev.pageX, cy = ev.clientY ?? ev.pageY;
    // A press from the keyboard has no point: the middle of the page then.
    const at = rect && typeof cx === 'number' && typeof cy === 'number' && rect.width > 0 ? { x: (cx - rect.left) / rect.width, y: (cy - rect.top) / rect.height } : { x: 0.5, y: 0.5 };
    if (tool === 'signature' && !sig) return setPadOpen(true);
    if (tool === 'text' && !draft.trim()) return;
    const id = `i${++counter.current}`;
    setItems((cur) => [...cur, placeItem({ id, page, kind: tool, at, pageAspect: aspectOf(page), sig, text: tool === 'text' ? draft.trim() : undefined })]);
    setSelected(id);
    setTool(null);
  }

  async function save() {
    if (!src || !items.length) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(await signedPdf(src, items, sig, `${title} (signed)`));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The signed copy could not be saved.');
      setSaving(false);
    }
  }

  const hint = tool === 'signature' ? 'Click the page where the signature goes.' : tool === 'text' ? `Click the page where "${draft.trim().slice(0, 30)}" goes.` : items.length ? 'Drag a piece to move it. Save when it looks right.' : 'Pick Signature or some text, then click the page.';
  const count = src?.pages.length ?? 0;

  const panel = (
    <View style={{ gap: 14 }}>
      <Body style={{ fontWeight: '800', fontSize: 16 }}>{title}</Body>
      <View style={{ gap: 8 }}>
        <Text style={st.heading}>Signature</Text>
        {sig ? (
          <View style={st.sigBox}>
            <Svg width={220} height={Math.min(90, 220 / sig.aspect)} viewBox={`0 0 220 ${220 / sig.aspect}`}>
              <Path d={signaturePath(sig, 220, 220 / sig.aspect)} stroke={INK_COLOR} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" fill="none" />
            </Svg>
          </View>
        ) : <Muted>Draw it once. It is remembered on this computer for next time.</Muted>}
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Button small title={sig ? 'Place signature' : 'Draw signature'} icon="pencil-outline" variant={tool === 'signature' ? 'dark' : 'primary'} onPress={() => (sig ? setTool('signature') : setPadOpen(true))} />
          {sig ? <Button small variant="ghost" title="Draw again" onPress={() => setPadOpen(true)} /> : null}
        </HStack>
      </View>

      <View style={{ gap: 8 }}>
        <Text style={st.heading}>Text</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {quick.map((q) => (
            <Pressable key={q.label} accessibilityRole="button" accessibilityLabel={`${q.label}: ${q.text}`} onPress={() => { setDraft(q.text); setTool('text'); }} style={({ pressed }) => [st.chip, pressed && { opacity: 0.7 }]}>
              <Text style={st.chipLabel}>{q.label}</Text>
              <Text style={st.chipText} numberOfLines={1}>{q.text}</Text>
            </Pressable>
          ))}
        </View>
        <TextInput value={draft} onChangeText={setDraft} placeholder="Or type anything else" placeholderTextColor={colors.ink3} style={st.input} accessibilityLabel="Text to place"
          onSubmitEditing={() => { if (draft.trim()) setTool('text'); }} />
        <Button small variant={tool === 'text' ? 'dark' : 'secondary'} title="Place text" icon="text-outline" disabled={!draft.trim()} onPress={() => setTool('text')} style={{ alignSelf: 'flex-start' }} />
      </View>

      {current ? (
        <View style={{ gap: 8 }}>
          <Text style={st.heading}>{current.kind === 'signature' ? 'Selected signature' : 'Selected text'}</Text>
          {current.kind === 'text' ? <TextInput value={current.text ?? ''} onChangeText={(v) => change(current.id, (it) => ({ ...it, text: v }))} style={st.input} accessibilityLabel="Selected text" /> : null}
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Button small variant="secondary" title="Smaller" icon="remove" onPress={() => change(current.id, (it) => resizeItem(it, false, aspectOf(it.page), sig))} />
            <Button small variant="secondary" title="Bigger" icon="add" onPress={() => change(current.id, (it) => resizeItem(it, true, aspectOf(it.page), sig))} />
            <Button small variant="ghost" title="Remove" icon="trash-outline" onPress={() => remove(current.id)} />
          </HStack>
        </View>
      ) : null}
    </View>
  );
  // Kept apart from the tools so a computer can pin it to the bottom of the panel: Save never scrolls out of sight.
  const saveBlock = (
    <View style={{ gap: 8 }}>
      {error && src ? <Banner tone="red" title={error} /> : null}
      {saveNote ? <Muted style={{ color: colors.amber }}>{saveNote}</Muted> : null}
      <Button title={saving ? 'Saving…' : 'Save signed copy'} icon="checkmark" loading={saving} disabled={!items.length || !canSave || !src} onPress={save} />
      <Muted>Saves a new version with what you placed. The copy from before is kept.</Muted>
    </View>
  );

  const sheets = (
    <View style={{ alignItems: 'center', gap: 14 }}>
      <View style={[st.hint, tool ? st.hintOn : null]}>
        <Icon name={tool ? 'locate-outline' : 'information-circle-outline'} size={16} color={tool ? colors.accentInk : colors.ink2} />
        <Text style={[st.hintText, tool ? { color: colors.accentInk } : null]}>{hint}</Text>
        {tool ? <Pressable accessibilityRole="button" onPress={() => setTool(null)} hitSlop={8}><Text style={st.hintCancel}>Cancel</Text></Pressable> : null}
      </View>
      {error && !src ? <Banner tone="red" title="This document could not be opened" body={error} /> : null}
      {previews.map((uri, i) => {
        const page = src!.pages[i];
        const pageH = Math.round((pageW * page.ptHeight) / page.ptWidth);
        return (
          <Pressable key={uri} ref={(n) => { if (n) pageNodes.current.set(i, n as unknown as View); else pageNodes.current.delete(i); }} accessibilityLabel={`Page ${i + 1} of ${count}`}
            onPress={(e) => pressPage(i, e)} style={[st.sheet, { width: pageW, height: pageH }, tool ? ({ cursor: 'crosshair' } as object) : null]}>
            <Image source={{ uri }} style={{ width: '100%', height: '100%' }} resizeMode="stretch" />
            {items.filter((it) => it.page === i).map((it) => (
              <Placed key={it.id} item={it} pageW={pageW} pageH={pageH} sig={sig} selected={it.id === selected} onSelect={select} onNudge={nudge} />
            ))}
            {count > 1 ? <Text style={st.pageNo}>{i + 1} / {count}</Text> : null}
          </Pressable>
        );
      })}
      {!error && previews.length < Math.max(1, count) ? (
        <View style={[st.sheet, { width: pageW, height: previews.length ? 72 : Math.round(pageW * 1.29), alignItems: 'center', justifyContent: 'center', gap: 8 }]}>
          <ActivityIndicator color={colors.accent} />
          <Muted>{count ? `Page ${previews.length + 1} of ${count}…` : 'Opening the document…'}</Muted>
        </View>
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      {wide ? (
        <View style={{ flex: 1, flexDirection: 'row' }}>
          <View style={st.side}>
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 18 }}>{panel}</ScrollView>
            <View style={st.sideSave}>{saveBlock}</View>
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 20, paddingBottom: 60 }}>{sheets}</ScrollView>
        </View>
      ) : (
        <>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, paddingBottom: 24, gap: 16 }} keyboardShouldPersistTaps="handled">
            <Card style={{ gap: 14 }}>{panel}{saveBlock}</Card>
            {sheets}
          </ScrollView>
          {/* The panel scrolls away with the pages on a phone: what is needed after placing stays in reach. */}
          {items.length ? (
            <View style={st.footer}>
              {current ? (
                <HStack gap={6}>
                  <Pressable accessibilityRole="button" accessibilityLabel="Smaller" style={st.iconBtn} onPress={() => change(current.id, (it) => resizeItem(it, false, aspectOf(it.page), sig))}><Icon name="remove" size={18} /></Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel="Bigger" style={st.iconBtn} onPress={() => change(current.id, (it) => resizeItem(it, true, aspectOf(it.page), sig))}><Icon name="add" size={18} /></Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel="Remove" style={st.iconBtn} onPress={() => remove(current.id)}><Icon name="trash-outline" size={18} color={colors.red} /></Pressable>
                </HStack>
              ) : <Muted style={{ flex: 1 }}>{items.length} placed</Muted>}
              <View style={{ flex: 1 }} />
              <Button small title={saving ? 'Saving…' : 'Save signed copy'} icon="checkmark" loading={saving} disabled={!canSave || !src} onPress={save} />
            </View>
          ) : null}
        </>
      )}

      <Modal visible={padOpen} transparent animationType="fade" onRequestClose={() => setPadOpen(false)}>
        <View style={st.backdrop}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setPadOpen(false)} accessibilityRole="button" accessibilityLabel="Close" />
          <SignaturePadCard onCancel={() => setPadOpen(false)} onDone={(s) => {
            setSig(s);
            try { globalThis.localStorage?.setItem(storageKey, writeSignature(s)); } catch { /* still usable for this document */ }
            setPadOpen(false);
            setTool('signature');
          }} />
        </View>
      </Modal>
    </View>
  );
}

/**
 * The drag of one placed piece. It lives outside React's render (like the signature pad's recorder): it remembers how
 * far the finger had moved at the last step and hands each new step to the screen as a fraction of the page.
 */
function dragger(id: string, pageW: number, pageH: number, onSelect: (id: string) => void, onNudge: (id: string, dx: number, dy: number) => void) {
  const last = { dx: 0, dy: 0 };
  return PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    // Keep the drag: the page must not scroll away under the finger.
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => { last.dx = 0; last.dy = 0; onSelect(id); },
    onPanResponderMove: (_e, g) => {
      onNudge(id, (g.dx - last.dx) / pageW, (g.dy - last.dy) / pageH);
      last.dx = g.dx;
      last.dy = g.dy;
    },
  });
}

/** A signature or a piece of text on the page. Drag it; select it to resize or remove it in the panel. */
function Placed({ item, pageW, pageH, sig, selected, onSelect, onNudge }: {
  item: SignItem; pageW: number; pageH: number; sig: Signature | null; selected: boolean; onSelect: (id: string) => void; onNudge: (id: string, dx: number, dy: number) => void;
}) {
  const id = item.id;
  const pan = useMemo(() => dragger(id, pageW, pageH, onSelect, onNudge), [id, pageW, pageH, onSelect, onNudge]);

  const box = itemBox(item, pageW / pageH, sig);
  const w = item.size * pageW;
  const frame = [st.placed, { left: item.x * pageW, top: item.y * pageH }, selected ? st.placedOn : null, { cursor: 'move' } as object];
  if (item.kind === 'signature') {
    if (!sig) return null;
    const h = w / sig.aspect;
    return (
      <View {...pan.panHandlers} style={[...frame, { width: w, height: h }]} accessibilityLabel="Signature">
        <Svg width={w} height={h} pointerEvents="none">
          <Path d={signaturePath(sig, w, h)} stroke={INK_COLOR} strokeWidth={Math.max(1, INK * pageW)} strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </Svg>
      </View>
    );
  }
  return (
    <View {...pan.panHandlers} style={[...frame, { height: box.h * pageH }]} accessibilityLabel={`Text: ${item.text}`}>
      <Text selectable={false} numberOfLines={1} style={{ fontFamily: SIGN_FONT, fontSize: w, lineHeight: w * TEXT_LINE, color: TEXT_COLOR }}>{item.text}</Text>
    </View>
  );
}

function SignaturePadCard({ onDone, onCancel }: { onDone: (s: Signature) => void; onCancel: () => void }) {
  const [drawn, setDrawn] = useState<Signature | null>(null);
  const [onChange] = useState(() => (strokes: { x: number; y: number }[][], aspect: number) => setDrawn(tightSignature(strokes, aspect)));
  return (
    <View style={st.padCard}>
      <HStack style={{ justifyContent: 'space-between' }}>
        <H2>Draw your signature</H2>
        <Pressable onPress={onCancel} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close"><Icon name="close" size={22} color={colors.ink2} /></Pressable>
      </HStack>
      <SignaturePad height={200} hint="Sign here with the mouse or a finger" clearLabel="Clear and start over" onChange={onChange} />
      <HStack gap={8} style={{ justifyContent: 'flex-end' }}>
        <Button small variant="ghost" title="Cancel" onPress={onCancel} />
        <Button small title="Use this signature" icon="checkmark" disabled={!drawn} onPress={() => drawn && onDone(drawn)} />
      </HStack>
      <Muted>It stays on this computer, under your login. You can draw it again any time.</Muted>
    </View>
  );
}

const st = StyleSheet.create({
  side: { width: 340, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.line, backgroundColor: colors.surface },
  sideSave: { padding: 18, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line },
  heading: { fontSize: 12, fontWeight: '700', letterSpacing: 0.8, textTransform: 'uppercase', color: colors.ink3 },
  sigBox: { alignSelf: 'flex-start', backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, paddingHorizontal: 10, paddingVertical: 6 },
  chip: { borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, backgroundColor: colors.surface, paddingHorizontal: 10, paddingVertical: 6, maxWidth: '100%' },
  chipLabel: { fontSize: 11, fontWeight: '700', color: colors.ink3 },
  chipText: { fontSize: 14, fontWeight: '600', color: colors.ink },
  input: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, paddingHorizontal: 12, minHeight: 44, fontSize: 16, color: colors.ink },
  hint: { flexDirection: 'row', alignItems: 'center', gap: 8, alignSelf: 'stretch', backgroundColor: colors.surfaceAlt, borderRadius: radius.md, paddingHorizontal: 12, paddingVertical: 9 },
  hintOn: { backgroundColor: colors.accentSoft },
  hintText: { flex: 1, fontSize: 14, fontWeight: '600', color: colors.ink2 },
  hintCancel: { fontSize: 14, fontWeight: '700', color: colors.accentInk },
  sheet: { backgroundColor: '#fff', borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, borderRadius: 4, overflow: 'hidden' },
  pageNo: { position: 'absolute', right: 8, bottom: 8, fontSize: 11, fontWeight: '700', color: '#fff', backgroundColor: 'rgba(22,24,29,0.6)', paddingHorizontal: 7, paddingVertical: 2, borderRadius: 9, overflow: 'hidden' },
  placed: { position: 'absolute', borderWidth: 1, borderColor: 'transparent', borderStyle: 'dashed' },
  placedOn: { borderColor: colors.accent, backgroundColor: 'rgba(232,89,12,0.06)' },
  backdrop: { flex: 1, backgroundColor: 'rgba(22,24,29,0.45)', alignItems: 'center', justifyContent: 'center', padding: 16 },
  footer: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 10, backgroundColor: colors.surface, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line },
  iconBtn: { width: 40, height: 40, borderRadius: radius.md, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
  padCard: { width: 560, maxWidth: '100%', backgroundColor: colors.bg, borderRadius: radius.xl, padding: 18, gap: 12 },
});
