// Search from any office screen: type a load number or an invoice number and go straight to that load.
// One box for the whole office: the sidebar on a computer, a button at the top of every screen on a phone, and
// "/" or Ctrl+K on a keyboard. Drivers and signed-out visitors never see it.
import { router } from 'expo-router';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { getApi } from '../api';
import { isTrackOffice } from '../api/track';
import { shortCity } from '../lib/format';
import { cleanQuery, opensOnLoadPage } from '../lib/reports';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';
import type { WorkRow } from '../types';
import { StatusPill } from './domain';
import { Icon } from './ui';

interface Ctx { open: () => void }
const SearchCtx = createContext<Ctx | null>(null);
/** null where search isn't offered (drivers, signed out, the tracking-only office). */
export const useSearch = () => useContext(SearchCtx);

/** "Dec 22", with the year when it isn't this one. */
export const shortDate = (iso: string, now = new Date()) => {
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', d.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
};

export function SearchProvider({ children }: { children: ReactNode }) {
  const { session, data } = useStore();
  const [open, setOpen] = useState(false);
  const can = session?.role === 'office' && !isTrackOffice(data.plan);

  // "/" (when not typing somewhere) or Ctrl / Cmd + K opens it.
  useEffect(() => {
    if (!can || Platform.OS !== 'web' || typeof document === 'undefined') return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
      if ((e.key === 'k' || e.key === 'K') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); setOpen(true); }
      else if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); setOpen(true); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [can]);

  const value = useMemo<Ctx | null>(() => (can ? { open: () => setOpen(true) } : null), [can]);
  return (
    <SearchCtx.Provider value={value}>
      {children}
      {open && can ? <SearchSheet onClose={() => setOpen(false)} /> : null}
    </SearchCtx.Provider>
  );
}

/**
 * sidebar: looks like a search box in the office sidebar. icon: a small labelled button for the top of a phone screen.
 * header: the same button in a page header, where a phone shows only the magnifier so the page title keeps its room.
 */
export function SearchButton({ variant }: { variant: 'sidebar' | 'icon' | 'header' }) {
  const search = useSearch();
  const { width } = useWindowDimensions();
  if (!search) return null;
  const bare = variant === 'header' && width < 700;
  if (variant === 'sidebar') {
    return (
      <Pressable accessibilityRole="button" accessibilityLabel="Search loads and invoices" onPress={search.open}
        style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [st.side, (hovered || pressed) && { backgroundColor: 'rgba(255,255,255,0.14)' }]}>
        <Icon name="search" size={16} color="rgba(255,255,255,0.75)" />
        <Text style={st.sideText} numberOfLines={1}>Load # or invoice #</Text>
        {Platform.OS === 'web' ? <Text style={st.key}>/</Text> : null}
      </Pressable>
    );
  }
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="Search loads and invoices" onPress={search.open} hitSlop={8} style={({ pressed }) => [st.icon, bare && st.iconBare, pressed && { opacity: 0.7 }]}>
      <Icon name="search" size={16} color={colors.ink2} />
      {bare ? null : <Text style={st.iconText}>Search</Text>}
    </Pressable>
  );
}

function SearchSheet({ onClose }: { onClose: () => void }) {
  const { data } = useStore();
  const { width } = useWindowDimensions();
  const wide = width >= 700;
  const [text, setText] = useState('');
  const [found, setFound] = useState<{ q: string; total: number; loads: WorkRow[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState(0);
  const asked = useRef(0);
  const q = cleanQuery(text);

  // Ask a moment after the typing stops; an answer to an older question is dropped.
  useEffect(() => {
    const mine = ++asked.current;
    if (!q) return;
    const timer = setTimeout(async () => {
      setBusy(true);
      try {
        const r = await getApi().searchLoads(q);
        if (asked.current !== mine) return;
        setFound(r);
        setError(null);
        setAt(0);
      } catch (e) {
        if (asked.current === mine) setError(e instanceof Error ? e.message : 'Search is not answering.');
      } finally {
        if (asked.current === mine) setBusy(false);
      }
    }, 220);
    return () => clearTimeout(timer);
  }, [q]);

  const rows = q && found?.q === q ? found.loads : [];
  const went = useRef(false);
  // Once only: Enter and a click can both land on the same row, and two pushes would need two Backs.
  const go = (r: WorkRow) => {
    if (went.current) return;
    went.current = true;
    onClose();
    router.push((opensOnLoadPage(data.loads, r.id) ? `/load/${r.id}` : `/file/${r.id}`) as never);
  };
  // Enter is handled by onSubmitEditing below.
  const onKey = (key: string) => {
    if (key === 'ArrowDown') setAt((i) => Math.min(rows.length - 1, i + 1));
    else if (key === 'ArrowUp') setAt((i) => Math.max(0, i - 1));
    else if (key === 'Escape') onClose();
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={[st.backdrop, wide ? { paddingTop: 90, alignItems: 'center' } : { paddingTop: 0 }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close search" />
        <View style={[st.sheet, wide ? { width: 680, maxWidth: '94%', borderRadius: radius.xl, maxHeight: '80%' } : { width: '100%', maxHeight: '88%', borderBottomLeftRadius: radius.xl, borderBottomRightRadius: radius.xl }]}>
          <View style={st.inputRow}>
            <Icon name="search" size={20} color={colors.ink2} />
            <TextInput
              autoFocus value={text} onChangeText={setText} placeholder="Load number or invoice number" placeholderTextColor={colors.ink3}
              style={[st.input, Platform.OS === 'web' ? ({ outlineStyle: 'none' } as object) : null]} autoCapitalize="characters" autoCorrect={false} returnKeyType="search"
              accessibilityLabel="Search loads and invoices" onKeyPress={(e) => onKey(e.nativeEvent.key)} onSubmitEditing={() => rows[at] && go(rows[at])}
            />
            {busy ? <ActivityIndicator color={colors.accent} /> : null}
            <Pressable accessibilityRole="button" accessibilityLabel="Close search" onPress={onClose} hitSlop={10}><Icon name="close" size={22} color={colors.ink2} /></Pressable>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 8 }}>
            {!q ? (
              <Text style={st.note}>Type at least two characters. It also finds a pickup number, a broker or a city.</Text>
            ) : error ? (
              <Text style={[st.note, { color: colors.red }]}>{error}</Text>
            ) : found?.q !== q ? (
              <Text style={st.note}>Searching…</Text>
            ) : !rows.length ? (
              <Text style={st.note}>Nothing found for "{q}". Check the number, or try the broker's name.</Text>
            ) : (
              <>
                {rows.map((r, i) => (
                  <Pressable key={r.id} accessibilityRole="button" accessibilityLabel={`Load ${r.loadNumber}`} onPress={() => go(r)} onHoverIn={() => setAt(i)}
                    style={[st.row, i === at && { backgroundColor: colors.surfaceAlt }]}>
                    <View style={{ flex: 1, gap: 3 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <Text style={st.number}>#{r.loadNumber}</Text>
                        <StatusPill status={r.status} />
                        {r.invoice ? <Text style={st.invoice}>{r.invoice.number}</Text> : null}
                      </View>
                      <Text style={st.detail} numberOfLines={2}>
                        {[r.brokerName, `${shortCity(r.pickupCity)} → ${shortCity(r.deliveryCity)}`, shortDate(r.pickupAt), r.driverName].filter(Boolean).join(' · ')}
                      </Text>
                    </View>
                    <Icon name="chevron-forward" size={16} color={colors.ink3} />
                  </Pressable>
                ))}
                {found.total > rows.length ? <Text style={st.note}>Showing {rows.length} of {found.total}. Type more of the number to narrow it down.</Text> : null}
              </>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const st = StyleSheet.create({
  side: { flexDirection: 'row', alignItems: 'center', gap: 8, height: 38, borderRadius: 9, paddingHorizontal: 10, marginTop: 10, backgroundColor: 'rgba(255,255,255,0.08)', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.2)' },
  sideText: { flex: 1, color: 'rgba(255,255,255,0.75)', fontSize: 14, fontWeight: '600' },
  key: { color: 'rgba(255,255,255,0.7)', fontSize: 12, fontWeight: '700', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.35)', borderRadius: 5, paddingHorizontal: 6, paddingVertical: 1, overflow: 'hidden' },
  icon: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, height: 32, borderRadius: 16, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
  iconBare: { width: 32, paddingHorizontal: 0, justifyContent: 'center' },
  iconText: { color: colors.ink2, fontSize: 13, fontWeight: '700' },
  backdrop: { flex: 1, backgroundColor: 'rgba(22,24,29,0.45)' },
  sheet: { backgroundColor: colors.surface, overflow: 'hidden' },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, minHeight: 58, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  input: { flex: 1, fontSize: 18, color: colors.ink, paddingVertical: 12 },
  note: { color: colors.ink3, fontSize: 14, paddingHorizontal: 16, paddingVertical: 14 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 11, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  number: { fontSize: 16, fontWeight: '800', color: colors.ink, fontVariant: ['tabular-nums'] },
  invoice: { fontSize: 13, fontWeight: '700', color: colors.ink2, fontVariant: ['tabular-nums'] },
  detail: { fontSize: 13, color: colors.ink3 },
});
