// Dispatch board pieces: HTML5 drag and drop on web (no extra packages), the load card, the "Move to…" menu, the
// confirm dialog and the undo toast.
import { useEffect, useRef, type ComponentRef, type ReactNode } from 'react';
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { addDay, dayIn, whenIn, type Target } from '../lib/dispatch';
import { shortCity } from '../lib/format';
import { colors, radius, toneColors } from '../theme';
import type { DispatchLoad, DispatchWarningKind } from '../types';
import { STATUS } from './domain';
import { Body, Button, H3, HStack, Icon, Muted, type IconName } from './ui';

/** Drag works on web only (the board's target). Native and phones use "Move to…". */
export const canDrag = Platform.OS === 'web';
const MIME = 'application/x-haulbook-load';

/** Make a view draggable (web). The load id travels in the drag data. */
export function useDraggable(id: string, enabled: boolean, onStart: (id: string) => void, onEnd: () => void) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const cb = useRef({ onStart, onEnd });
  useEffect(() => { cb.current = { onStart, onEnd }; });
  useEffect(() => {
    const el = ref.current as unknown as HTMLElement | null;
    if (!canDrag || !enabled || !el?.addEventListener) return;
    el.setAttribute('draggable', 'true');
    const start = (e: DragEvent) => {
      e.dataTransfer?.setData(MIME, id);
      e.dataTransfer?.setData('text/plain', id);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      cb.current.onStart(id);
    };
    const end = () => cb.current.onEnd();
    el.addEventListener('dragstart', start);
    el.addEventListener('dragend', end);
    return () => {
      el.removeAttribute('draggable');
      el.removeEventListener('dragstart', start);
      el.removeEventListener('dragend', end);
    };
  }, [id, enabled]);
  return ref;
}

/** Make a view a drop target (web). onHover(true/false) for the highlight. */
export function useDropTarget(enabled: boolean, onDrop: (loadId: string) => void, onHover: (on: boolean) => void) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const cb = useRef({ onDrop, onHover });
  useEffect(() => { cb.current = { onDrop, onHover }; });
  useEffect(() => {
    const el = ref.current as unknown as HTMLElement | null;
    if (!canDrag || !enabled || !el?.addEventListener) return;
    const over = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      cb.current.onHover(true);
    };
    const leave = (e: DragEvent) => {
      if (!el.contains(e.relatedTarget as Node | null)) cb.current.onHover(false);
    };
    const drop = (e: DragEvent) => {
      e.preventDefault();
      cb.current.onHover(false);
      const id = e.dataTransfer?.getData(MIME) || e.dataTransfer?.getData('text/plain');
      if (id) cb.current.onDrop(id);
    };
    el.addEventListener('dragover', over);
    el.addEventListener('dragleave', leave);
    el.addEventListener('drop', drop);
    return () => {
      el.removeEventListener('dragover', over);
      el.removeEventListener('dragleave', leave);
      el.removeEventListener('drop', drop);
    };
  }, [enabled]);
  return ref;
}

const WARN_ICON: Record<DispatchWarningKind, IconName> = { paperwork: 'document-outline', no_truck: 'bus-outline', overlap: 'git-compare-outline', hours: 'hourglass-outline' };

/** Times shown on a card: the day only when it isn't the card's own column. */
const timeLine = (l: DispatchLoad, tz: string) => {
  const t = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz });
  return l.startDay === l.endDay ? `${whenIn(l.pickupAt, tz)} – ${t(l.deliveryAt)}` : `${whenIn(l.pickupAt, tz)} → ${whenIn(l.deliveryAt, tz)}`;
};

export function DispatchCard({ load, tz, selected, dragging, compact, onPress, draggable, onDragStart, onDragEnd, style, hint }: {
  load: DispatchLoad; tz: string; selected?: boolean; dragging?: boolean; compact?: boolean; onPress?: () => void;
  /** Truck match: "Best truck: Truck 7 · 82 empty mi" on an unassigned card, in place of the broker line. */
  hint?: string | null;
  draggable?: boolean; onDragStart?: (id: string) => void; onDragEnd?: () => void; style?: object;
}) {
  const ref = useDraggable(load.id, !!draggable, onDragStart ?? (() => undefined), onDragEnd ?? (() => undefined));
  const tone = toneColors[STATUS[load.status].tone];
  const label = `Load ${load.loadNumber}, ${shortCity(load.pickupCity)} to ${shortCity(load.deliveryCity)}, ${STATUS[load.status].label}${load.warnings.length ? `, ${load.warnings.map((w) => w.text).join(', ')}` : ''}${hint ? `, ${hint}` : ''}`;
  return (
    <View ref={ref} style={[st.cardWrap, style]} testID={`dispatch-card-${load.loadNumber}`}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected: !!selected }}
        onPress={onPress}
        style={({ pressed }) => [st.card, { borderLeftColor: tone.fg }, selected && st.cardOn, (pressed || dragging) && { opacity: 0.6 }]}
      >
        <HStack gap={6} style={{ justifyContent: 'space-between' }}>
          <Text style={st.cardNo} numberOfLines={1}>#{load.loadNumber}</Text>
          <View style={[st.dot, { backgroundColor: tone.fg }]} />
        </HStack>
        <Text style={st.cardRoute} numberOfLines={1}>{shortCity(load.pickupCity)} → {shortCity(load.deliveryCity)}</Text>
        {!compact ? <Text style={st.cardSub} numberOfLines={1}>{timeLine(load, tz)}</Text> : null}
        <HStack gap={6} style={{ flexWrap: 'nowrap' }}>
          {hint ? <Text style={[st.cardSub, st.cardHint]} numberOfLines={1}>{hint}</Text>
            : <Text style={[st.cardSub, { flexShrink: 1 }]} numberOfLines={1}>{load.brokerName ?? 'No broker'}{load.truckUnit ? ` · ${load.truckUnit}` : ''}</Text>}
          {load.warnings.map((w) => (
            <View key={w.kind} accessibilityLabel={w.text} style={st.warn}><Icon name={WARN_ICON[w.kind]} size={12} color={w.kind === 'paperwork' ? colors.amber : colors.red} /></View>
          ))}
        </HStack>
      </Pressable>
    </View>
  );
}

/** Warnings spelled out (selection bar and phone list). */
export function WarningLine({ load }: { load: DispatchLoad }) {
  if (!load.warnings.length) return null;
  return (
    <HStack gap={10} style={{ flexWrap: 'wrap' }}>
      {load.warnings.map((w) => (
        <HStack key={w.kind} gap={4}>
          <Icon name={WARN_ICON[w.kind]} size={14} color={w.kind === 'paperwork' ? colors.amber : colors.red} />
          <Muted style={{ color: w.kind === 'paperwork' ? colors.amber : colors.red, fontWeight: '600' }}>{w.text}</Muted>
        </HStack>
      ))}
    </HStack>
  );
}

function Sheet({ visible, onClose, children, width = 440 }: { visible: boolean; onClose: () => void; children: ReactNode; width?: number }) {
  return (
    <Modal visible={visible} transparent animationType="none" onRequestClose={onClose}>
      <Pressable style={st.backdrop} onPress={onClose} accessibilityLabel="Close">
        <Pressable style={[st.sheet, { maxWidth: width }]} onPress={() => undefined} accessibilityRole="none">
          {children}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

export interface Dialog { title: string; lines: string[]; confirm?: string; onConfirm?: () => void }
export function ConfirmDialog({ dialog, onClose }: { dialog: Dialog | null; onClose: () => void }) {
  return (
    <Sheet visible={!!dialog} onClose={onClose}>
      {dialog ? (
        <View style={{ gap: 12 }} accessibilityRole="alert">
          <H3>{dialog.title}</H3>
          {dialog.lines.map((l) => <Body key={l}>{l}</Body>)}
          <HStack style={{ justifyContent: 'flex-end', marginTop: 4 }}>
            <Button small variant="secondary" title={dialog.onConfirm ? 'Cancel' : 'OK'} onPress={onClose} />
            {dialog.onConfirm ? <Button small title={dialog.confirm ?? 'Move anyway'} onPress={() => { onClose(); dialog.onConfirm!(); }} /> : null}
          </HStack>
        </View>
      ) : null}
    </Sheet>
  );
}

export function MoveMenu({ load, targets, current, onPick, onClose }: { load: DispatchLoad | null; targets: (Target & { sub?: string })[]; current: string | null; onPick: (t: Target) => void; onClose: () => void }) {
  return (
    <Sheet visible={!!load} onClose={onClose}>
      {load ? (
        <View style={{ gap: 8, maxHeight: 520 }}>
          <H3>Move #{load.loadNumber} to…</H3>
          <Muted>Dates stay the same. Open the load to change them.</Muted>
          <ScrollView style={{ maxHeight: 400 }}>
            {targets.map((t) => {
              const on = (t.id ?? null) === current;
              return (
                <Pressable key={t.id ?? 'none'} accessibilityRole="menuitem" disabled={on} onPress={() => { onClose(); onPick(t); }}
                  style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [st.menuItem, (pressed || hovered) && { backgroundColor: colors.surfaceAlt }, on && { opacity: 0.5 }]}>
                  <Icon name={t.id ? (t.kind === 'driver' ? 'person-outline' : 'bus-outline') : 'remove-circle-outline'} size={18} color={colors.ink2} />
                  <View style={{ flex: 1 }}>
                    <Body>{t.label}{on ? ' (now)' : ''}</Body>
                    {t.sub ? <Muted>{t.sub}</Muted> : null}
                  </View>
                </Pressable>
              );
            })}
          </ScrollView>
          <Button small variant="secondary" title="Cancel" onPress={onClose} style={{ alignSelf: 'flex-end' }} />
        </View>
      ) : null}
    </Sheet>
  );
}

export interface ToastMsg { text: string; tone?: 'ok' | 'error'; onUndo?: () => void }
export function Toast({ toast, onClose }: { toast: ToastMsg | null; onClose: () => void }) {
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(onClose, toast.onUndo ? 10_000 : 6_000);
    return () => clearTimeout(t);
  }, [toast, onClose]);
  if (!toast) return null;
  return (
    <View style={st.toastWrap} pointerEvents="box-none">
      <View style={[st.toast, toast.tone === 'error' && { backgroundColor: colors.red }]} accessibilityLiveRegion="polite" accessibilityRole="alert">
        <Text style={st.toastText}>{toast.text}</Text>
        {toast.onUndo ? (
          <Pressable accessibilityRole="button" onPress={() => { const u = toast.onUndo!; onClose(); u(); }} hitSlop={8}>
            <Text style={st.toastUndo}>Undo</Text>
          </Pressable>
        ) : null}
        <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" onPress={onClose} hitSlop={8}>
          <Icon name="close" size={16} color="rgba(255,255,255,0.8)" />
        </Pressable>
      </View>
    </View>
  );
}

/** Is a day "today" in the company time zone. */
export const isToday = (day: string, tz: string) => dayIn(new Date(), tz) === day;
export const rangeLabel = (from: string, days: number) => {
  const f = (d: string, opts: Intl.DateTimeFormatOptions) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { ...opts, timeZone: 'UTC' });
  const to = addDay(from, days - 1);
  return days === 1 ? f(from, { weekday: 'long', month: 'short', day: 'numeric' }) : `${f(from, { month: 'short', day: 'numeric' })} – ${f(to, { month: 'short', day: 'numeric' })}`;
};

const st = StyleSheet.create({
  cardWrap: { padding: 2 },
  card: { backgroundColor: colors.surface, borderRadius: radius.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, borderLeftWidth: 4, paddingHorizontal: 8, paddingVertical: 5, gap: 1, cursor: 'grab' as never, overflow: 'hidden' },
  cardOn: { borderColor: colors.accent, borderWidth: 2, borderLeftWidth: 4 },
  cardNo: { fontSize: 13, fontWeight: '800', color: colors.ink, flexShrink: 1 },
  cardRoute: { fontSize: 12, fontWeight: '600', color: colors.ink },
  cardSub: { fontSize: 11, color: colors.ink3 },
  cardHint: { flexShrink: 1, color: colors.accentInk, fontWeight: '700' },
  dot: { width: 8, height: 8, borderRadius: 4 },
  warn: { width: 16, height: 16, alignItems: 'center', justifyContent: 'center' },
  backdrop: { flex: 1, backgroundColor: 'rgba(22,24,29,0.45)', alignItems: 'center', justifyContent: 'center', padding: 20 },
  sheet: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: 20, width: '100%' },
  menuItem: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, paddingHorizontal: 8, borderRadius: 8 },
  toastWrap: { position: 'absolute', left: 0, right: 0, bottom: 24, alignItems: 'center', paddingHorizontal: 16 },
  toast: { flexDirection: 'row', alignItems: 'center', gap: 14, backgroundColor: colors.navy, borderRadius: radius.md, paddingHorizontal: 16, paddingVertical: 12, maxWidth: 560, shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 10, shadowOffset: { width: 0, height: 4 }, elevation: 4 },
  toastText: { color: '#fff', fontSize: 14, fontWeight: '600', flexShrink: 1 },
  toastUndo: { color: '#FDBA8C', fontSize: 14, fontWeight: '800' },
});
