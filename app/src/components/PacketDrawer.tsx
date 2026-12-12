import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { getApi } from '../api';
import { buildInvoiceLines, sumLines } from '../lib/billing';
import { packetChecks, packetPages } from '../lib/billingDocs';
import { formatMoney, shortCity } from '../lib/format';
import { packetHtml, previewPacket } from '../lib/packet';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';
import { InvoiceLines } from './domain';
import { Banner, Body, Button, H2, HStack, Icon, Muted, PaperThumb, Pill } from './ui';

/**
 * Mobbin MD §2 (Square invoices: the row opens a side drawer with Edit / Duplicate / More, no page change):
 * a packet preview beside the Billing list. Checks, invoice lines and every page in packet order, with
 * Previous/Next to walk the ready list and Send this one. Wide screens only; phones open the full page.
 */
export function PacketDrawer({ loadIds, openId, onClose, onOpen, exportMode }: {
  loadIds: string[]; openId: string | null; onClose: () => void; onOpen: (id: string) => void; exportMode: boolean;
}) {
  const { data, load: getLoad, readinessOf } = useStore();
  const [busy, setBusy] = useState(false);
  // An error belongs to the packet it happened on; moving to another packet hides it.
  const [errOf, setErrOf] = useState<{ id: string; text: string } | null>(null);
  const err = errOf && errOf.id === openId ? errOf.text : null;
  const setErr = (text: string | null) => setErrOf(text && openId ? { id: openId, text } : null);
  const load = openId ? getLoad(openId) : undefined;
  const idx = openId ? loadIds.indexOf(openId) : -1;

  // Keyboard on the web: Esc closes, ←/→ (or k/j) walk the list.
  useEffect(() => {
    if (!openId || typeof window === 'undefined' || !window.addEventListener) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if ((e.key === 'ArrowRight' || e.key === 'j') && idx >= 0 && idx < loadIds.length - 1) onOpen(loadIds[idx + 1]);
      else if ((e.key === 'ArrowLeft' || e.key === 'k') && idx > 0) onOpen(loadIds[idx - 1]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openId, idx, loadIds, onClose, onOpen]);

  if (!load) return null;
  const broker = data.brokers.find((b) => b.id === load.brokerId);
  const r = readinessOf(load);
  const lines = buildInvoiceLines(load, data.accessorials);
  const total = sumLines(lines);
  const checks = packetChecks(load, data.documents, r.pendingExtras);
  const pages = packetPages(load.id, data.documents);

  async function preview() {
    setBusy(true); setErr(null);
    try {
      const url = await getApi().packetUrl(load!.id);
      if (url) await WebBrowser.openBrowserAsync(url);
      else await previewPacket(packetHtml(load!, { number: 'Draft', lines, total }, data));
    } catch (e) { setErr(e instanceof Error ? e.message : 'Could not build the PDF'); }
    setBusy(false);
  }

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={st.wrap}>
        <Pressable style={st.backdrop} onPress={onClose} accessibilityLabel="Close packet preview" />
        <View style={st.panel} accessibilityRole="none" accessibilityLabel={`Packet for load ${load.loadNumber}`}>
          <HStack style={st.top}>
            <Pressable accessibilityRole="button" accessibilityLabel="Previous packet" disabled={idx <= 0} onPress={() => onOpen(loadIds[idx - 1])} hitSlop={8} style={{ opacity: idx <= 0 ? 0.3 : 1 }}>
              <Icon name="chevron-back" size={20} color={colors.ink} />
            </Pressable>
            <Muted style={{ flex: 1, textAlign: 'center' }}>{idx >= 0 ? `${idx + 1} of ${loadIds.length} ready` : 'Packet'}</Muted>
            <Pressable accessibilityRole="button" accessibilityLabel="Next packet" disabled={idx < 0 || idx >= loadIds.length - 1} onPress={() => onOpen(loadIds[idx + 1])} hitSlop={8} style={{ opacity: idx < 0 || idx >= loadIds.length - 1 ? 0.3 : 1 }}>
              <Icon name="chevron-forward" size={20} color={colors.ink} />
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} hitSlop={8} style={{ marginLeft: 12 }}>
              <Icon name="close" size={22} color={colors.ink} />
            </Pressable>
          </HStack>

          <ScrollView contentContainerStyle={{ padding: 20, gap: 14 }}>
            <View style={{ gap: 2 }}>
              <HStack style={{ justifyContent: 'space-between' }}>
                <H2>#{load.loadNumber}</H2>
                <H2>{formatMoney(total)}</H2>
              </HStack>
              <Muted>{shortCity(load.pickupCity)} → {shortCity(load.deliveryCity)} · {broker?.name ?? 'No broker'}</Muted>
            </View>
            {r.ready ? <Pill label="Ready to send" tone="green" icon="checkmark-circle" /> : <Banner tone="red" title="Not ready" body={r.blockers.join(' · ')} />}

            <View style={st.box}>
              {checks.map((c) => (
                <HStack key={c.label} gap={8} style={{ paddingVertical: 3 }}>
                  <Icon name={c.ok ? 'checkmark-circle' : c.pending ? 'time-outline' : 'close-circle'} size={18} color={c.ok ? colors.green : c.pending ? colors.amber : colors.red} />
                  <Body style={{ flex: 1 }}>{c.label}</Body>
                </HStack>
              ))}
            </View>

            <View style={st.box}><InvoiceLines lines={lines} /></View>

            <Body style={{ fontWeight: '700' }}>{`Pages in the packet (${pages.length})`}</Body>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
              {pages.map((p) => (
                <Pressable key={p.key} accessibilityRole="button" accessibilityLabel={`Open ${p.label}`} onPress={() => { onClose(); router.push(`/doc/${p.docId}`); }}>
                  <PaperThumb page={p.page} width={110} label={p.label} />
                </Pressable>
              ))}
              {!pages.length ? <Muted>No pages yet.</Muted> : null}
            </View>
            {err ? <Banner tone="red" title="Preview failed" body={err} /> : null}
          </ScrollView>

          <View style={st.foot}>
            <Button title={`${exportMode ? 'Export' : 'Send'} this packet · ${formatMoney(total)}`} icon={exportMode ? 'download-outline' : 'paper-plane'} disabled={!r.ready}
              onPress={() => { onClose(); router.push({ pathname: '/send', params: { ids: load.id } }); }} />
            <HStack gap={8}>
              <Button small variant="secondary" icon="document-outline" title="Preview PDF" loading={busy} onPress={preview} style={{ flex: 1 }} />
              <Button small variant="secondary" icon="open-outline" title="Open full page" onPress={() => { onClose(); router.push(`/invoice/${load.id}`); }} style={{ flex: 1 }} />
            </HStack>
            <Muted style={{ textAlign: 'center', fontSize: 12 }}>← → to move between packets · Esc to close</Muted>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const st = StyleSheet.create({
  wrap: { flex: 1, flexDirection: 'row' },
  backdrop: { flex: 1, backgroundColor: 'rgba(22,24,29,0.28)' },
  panel: { width: 480, maxWidth: '100%', backgroundColor: colors.bg, borderLeftWidth: 1, borderLeftColor: colors.line, shadowColor: '#000', shadowOpacity: 0.15, shadowRadius: 24 },
  top: { paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: colors.line, backgroundColor: colors.surface },
  box: { backgroundColor: colors.surface, borderRadius: radius.md, borderWidth: 1, borderColor: colors.line, padding: 12 },
  foot: { padding: 16, gap: 8, borderTopWidth: 1, borderTopColor: colors.line, backgroundColor: colors.surface },
});
