// Truck match: "best truck for each load". The ranked list (with reasons and who can't take it), the board's
// "Suggest assignments" preview, and the "Suggested trucks" sections on the load page and Book a load.
// Everything here reads from the server; assigning goes through the same load PATCH as the board.
import { useEffect, useState, type ReactNode } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { getApi } from '../api';
import { ApiError } from '../api/http';
import { shortCity } from '../lib/format';
import { colors, radius } from '../theme';
import { EQUIPMENT_OPTIONS, cmText, equipmentLabel, ftInToCm } from '../lib/equipment';
import type { AppliedSuggestion, AssignSuggestions, Equipment, Load, Truck, TruckCandidate, TruckMatch, TruckMatchHint, TruckMatchQuoteInput } from '../types';
import { HAZMAT_OPTIONS, cmToFtIn } from './miles';
import { Banner, Body, Button, Card, Checkbox, Chips, Field, H3, HStack, Icon, Label, Muted, Pill, Toggle } from './ui';

/** Not on the plan (402) or the offline demo: hide quietly. Anything else is worth a message. */
export const hiddenError = (e: unknown) => (e instanceof ApiError ? e.status === 402 : true);

/** The board card's line: "Best truck: Truck 7 · 82 empty mi". */
export function hintText(h: TruckMatchHint | null | undefined) {
  if (!h) return null;
  const who = h.truckUnit ?? h.driverName;
  return h.emptyMiles === null ? `Best truck: ${who}` : `Best truck: ${who} · ${h.emptyMiles} empty mi${h.estimate ? ' (est.)' : ''}`;
}

const money = (n: number | null) => (n === null ? '—' : `$${n.toFixed(2)}`);

function CandidateRow({ c, rank, onAssign, busy, disabled }: { c: TruckCandidate; rank: number; onAssign?: (c: TruckCandidate) => void; busy?: boolean; disabled?: boolean }) {
  const tight = c.slackMin !== null && c.slackMin < 60;
  return (
    <View style={st.row} testID={`truck-candidate-${rank}`}>
      <View style={[st.rank, rank === 1 && { backgroundColor: colors.accentStrong }]}><Text style={[st.rankText, rank === 1 && { color: '#fff' }]}>{rank}</Text></View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <HStack gap={6} style={{ flexWrap: 'wrap' }}>
          <Body style={{ fontWeight: '700' }}>{c.truckUnit ?? 'No truck'}</Body>
          <Muted>{c.driverName}</Muted>
          {c.current ? <Pill label="On it now" tone="blue" /> : null}
          {c.lateDeliveryMin ? <Pill label="May deliver late" tone="amber" /> : tight ? <Pill label="Tight" tone="amber" /> : null}
        </HStack>
        <Text style={st.summary}>{c.summary}</Text>
        <Muted style={{ fontSize: 12 }}>
          {c.loadedRpm !== null ? `${money(c.loadedRpm)}/mi loaded · ${money(c.allInRpm)}/mi all-in` : 'No miles yet'}
          {c.emptyFrom ? ` · empty at ${c.emptyFromKind === 'eld' || c.emptyFromKind === 'phone' ? c.emptyFrom : shortCity(c.emptyFrom)}` : ''}
        </Muted>
      </View>
      {onAssign && !c.current ? <Button small title="Assign" onPress={() => onAssign(c)} loading={busy} disabled={disabled} /> : null}
    </View>
  );
}

/** The ranked list, then who can't take it and why (folded). */
export function CandidateList({ match, onAssign, busyId }: { match: TruckMatch; onAssign?: (c: TruckCandidate) => void; busyId?: string | null }) {
  const [showOut, setShowOut] = useState(false);
  return (
    <View style={{ gap: 8 }}>
      {match.ranked.length ? match.ranked.map((c, i) => (
        <CandidateRow key={c.driverId} c={c} rank={i + 1} onAssign={onAssign} busy={busyId === c.driverId} disabled={!!busyId} />
      )) : <Muted>No driver can take this load as planned.</Muted>}
      {match.more ? <Muted style={{ fontSize: 12 }}>{match.more} more can take it, further down the list.</Muted> : null}
      {match.disqualified.length ? (
        <Pressable accessibilityRole="button" onPress={() => setShowOut((v) => !v)} style={{ paddingVertical: 4 }}>
          <HStack gap={4}>
            <Icon name={showOut ? 'chevron-down' : 'chevron-forward'} size={14} color={colors.ink2} />
            <Muted style={{ fontWeight: '600' }}>Can't take it ({match.disqualified.length})</Muted>
          </HStack>
        </Pressable>
      ) : null}
      {showOut ? match.disqualified.map((d) => (
        <HStack key={d.driverId} gap={8} style={{ paddingLeft: 18 }}>
          <Icon name="close-circle-outline" size={14} color={colors.red} />
          <Muted style={{ flex: 1 }}><Text style={{ fontWeight: '600', color: colors.ink2 }}>{d.truckUnit ? `${d.truckUnit} · ` : ''}{d.driverName}</Text>: {d.reason}</Muted>
        </HStack>
      )) : null}
      <MatchFootnote match={match} />
    </View>
  );
}

export function MatchFootnote({ match }: { match: Pick<TruckMatch, 'routing' | 'eld'> }) {
  return (
    <View style={{ gap: 2 }}>
      {match.routing !== 'routed' ? <Muted style={{ fontSize: 12 }}>Some miles are estimates (straight line × 1.2): truck routing is off or not answering.</Muted> : null}
      {match.eld.error ? <Muted style={{ fontSize: 12, color: colors.amber }}>{match.eld.error} Hours were assumed.</Muted> : null}
      <Muted style={{ fontSize: 11 }}>Times at 50 mph with breaks: 11 h driving, 14 h shift, then a 10-hour break.</Muted>
    </View>
  );
}

/** Ranked drivers for a saved load. key changes (e.g. after an assign) re-read it. */
export function useTruckMatch(loadId: string | null, key: unknown = 0) {
  const want = `${loadId}|${String(key)}`;
  const [state, setState] = useState<{ for: string; match: TruckMatch | null; error: string | null; hidden: boolean }>({ for: '', match: null, error: null, hidden: false });
  useEffect(() => {
    if (!loadId) return;
    let live = true;
    getApi().truckMatch(loadId).then(
      (m) => live && setState({ for: want, match: m, error: null, hidden: false }),
      (e) => live && setState({ for: want, match: null, error: e instanceof Error ? e.message : 'Could not rank trucks', hidden: hiddenError(e) }),
    );
    return () => { live = false; };
  }, [loadId, want]);
  return { ...state, loading: state.for !== want };
}

/** Board selection / load page: "Suggestions" with one-click assign. */
export function SuggestionsPanel({ loadId, title = 'Suggestions', refreshKey, onAssign, busyId, framed = true }: {
  loadId: string; title?: string; refreshKey?: unknown; onAssign?: (c: TruckCandidate) => void; busyId?: string | null; framed?: boolean;
}) {
  const { match, error, hidden, loading } = useTruckMatch(loadId, refreshKey);
  if (hidden) return null;
  const body = (
    <View style={{ gap: 10 }} testID="truck-suggestions">
      <HStack style={{ justifyContent: 'space-between' }}>
        <H3>{title}</H3>
        {loading ? <Muted>Ranking…</Muted> : null}
      </HStack>
      {error ? <Muted style={{ color: colors.red }}>{error}</Muted> : match ? <CandidateList match={match} onAssign={onAssign} busyId={busyId} /> : <Muted>Ranking trucks…</Muted>}
    </View>
  );
  return framed ? <Card style={{ gap: 10 }}>{body}</Card> : body;
}

/** Load page: suggested trucks, assign with undo. Folded when the load already has a driver. */
export function LoadSuggestedTrucks({ loadId, hasDriver, onChanged }: { loadId: string; hasDriver: boolean; onChanged: () => void }) {
  const [open, setOpen] = useState(!hasDriver);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<{ text: string; undo?: () => Promise<void> } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [n, setN] = useState(0);
  const assign = async (c: TruckCandidate) => {
    setBusy(c.driverId);
    setErr(null);
    try {
      await getApi().dispatchMove(loadId, { driverId: c.driverId, confirmOverlap: false });
      // Undo here puts an unassigned load back to unassigned; a reassignment is undone from the board.
      const undo = hasDriver ? undefined : async () => {
        await getApi().dispatchMove(loadId, { driverId: '', coDriverId: '', driverPay: null, truckId: null, confirmOverlap: true });
        setDone(null);
        setN((x) => x + 1);
        onChanged();
      };
      setDone({ text: `Assigned to ${c.driverName}${c.truckUnit ? ` (${c.truckUnit})` : ''}.`, undo });
      setN((x) => x + 1);
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not assign');
    } finally {
      setBusy(null);
    }
  };
  if (!open) return <Button small variant="secondary" title="Suggested trucks" icon="git-network-outline" onPress={() => setOpen(true)} />;
  return (
    <View style={{ gap: 8 }}>
      {done ? <Banner tone="green" icon="checkmark-circle" title={done.text} action={done.undo ? 'Undo' : undefined} onAction={() => done.undo?.()} /> : null}
      {err ? <Banner tone="red" title="Not assigned" body={err} /> : null}
      <SuggestionsPanel loadId={loadId} title="Suggested trucks" refreshKey={n} onAssign={assign} busyId={busy} />
    </View>
  );
}

/** Book a load: suggested trucks for what's typed so far. "Use" picks the driver in the form. */
export function QuoteSuggestedTrucks({ input, onUse, picked }: { input: TruckMatchQuoteInput | null; onUse: (driverId: string) => void; picked: string }) {
  const [got, setGot] = useState<{ key: string; match: TruckMatch | null }>({ key: '', match: null });
  const [hidden, setHidden] = useState(false);
  const key = input ? JSON.stringify(input) : '';
  useEffect(() => {
    if (!key) return;
    let live = true;
    const t = setTimeout(() => {
      getApi().truckMatchQuote(JSON.parse(key)).then((m) => live && setGot({ key, match: m }), (e) => { if (live) { setGot({ key, match: null }); setHidden(hiddenError(e)); } });
    }, 600);
    return () => { live = false; clearTimeout(t); };
  }, [key]);
  const match = got.key === key ? got.match : null;
  if (hidden) return null;
  if (!input) return <Muted>Add pickup and delivery cities and times to see suggested trucks.</Muted>;
  if (!match) return <Muted>{got.key === key ? 'No suggestions.' : 'Ranking trucks…'}</Muted>;
  return (
    <Card style={{ gap: 8 }}>
      {match.ranked.slice(0, 3).map((c, i) => (
        <View key={c.driverId} style={st.row}>
          <View style={[st.rank, i === 0 && { backgroundColor: colors.accentStrong }]}><Text style={[st.rankText, i === 0 && { color: '#fff' }]}>{i + 1}</Text></View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Body style={{ fontWeight: '700' }}>{c.truckUnit ?? 'No truck'} <Text style={{ fontWeight: '400', color: colors.ink3 }}>{c.driverName}</Text></Body>
            <Text style={st.summary}>{c.summary}</Text>
          </View>
          <Button small variant={picked === c.driverId ? 'secondary' : 'primary'} title={picked === c.driverId ? 'Picked' : 'Use'} disabled={picked === c.driverId} onPress={() => onUse(c.driverId)} />
        </View>
      ))}
      {!match.ranked.length ? <Muted>No driver can take this load as planned.</Muted> : null}
      {match.disqualified.length ? <Muted style={{ fontSize: 12 }}>Can't take it: {match.disqualified.slice(0, 4).map((d) => `${d.driverName} (${d.reason})`).join(', ')}{match.disqualified.length > 4 ? '…' : ''}</Muted> : null}
      <MatchFootnote match={match} />
    </Card>
  );
}

// ---------------------------------------------------------------- board: suggest assignments

function Sheet({ visible, onClose, children, width = 640 }: { visible: boolean; onClose: () => void; children: ReactNode; width?: number }) {
  return (
    <Modal visible={visible} transparent animationType="none" onRequestClose={onClose}>
      <Pressable style={st.backdrop} onPress={onClose} accessibilityLabel="Close">
        <Pressable style={[st.sheet, { maxWidth: width }]} onPress={() => undefined} accessibilityRole="none">{children}</Pressable>
      </Pressable>
    </Modal>
  );
}

/** A modal sheet around the ranked list (phones). */
export function SuggestionsSheet({ loadId, loadNumber, onAssign, onClose }: { loadId: string | null; loadNumber?: string; onAssign: (c: TruckCandidate) => void; onClose: () => void }) {
  return (
    <Sheet visible={!!loadId} onClose={onClose} width={520}>
      {loadId ? (
        <ScrollView style={{ maxHeight: 560 }}>
          <SuggestionsPanel loadId={loadId} title={`Suggestions for #${loadNumber ?? ''}`} framed={false} onAssign={(c) => { onClose(); onAssign(c); }} />
          <Button small variant="secondary" title="Close" onPress={onClose} style={{ alignSelf: 'flex-end', marginTop: 10 }} />
        </ScrollView>
      ) : null}
    </Sheet>
  );
}

/** "Suggest assignments": preview every unassigned load's pick, untick any, Apply. */
export function SuggestPreview({ range, tz, onClose, onApplied }: {
  range: { from: string; days: number } | null; tz: string; onClose: () => void; onApplied: (r: { applied: number; results: AppliedSuggestion[] }) => void;
}) {
  // Everything below belongs to one opening (range object); a new opening starts clean.
  const [got, setGot] = useState<{ range: object | null; data: AssignSuggestions | null; error: string | null }>({ range: null, data: null, error: null });
  const [offFor, setOffFor] = useState<{ range: object | null; ids: Set<string> }>({ range: null, ids: new Set() });
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  useEffect(() => {
    if (!range) return;
    let live = true;
    getApi().suggestAssignments(range.from, range.days).then(
      (d) => live && setGot({ range, data: d, error: null }),
      (e) => live && setGot({ range, data: null, error: e instanceof Error ? e.message : 'Could not suggest' }),
    );
    return () => { live = false; };
  }, [range]);
  const data = got.range === range ? got.data : null;
  const error = (got.range === range ? got.error : null) ?? applyError;
  const off = offFor.range === range ? offFor.ids : new Set<string>();
  const setOff = (fn: (p: Set<string>) => Set<string>) => setOffFor({ range, ids: fn(off) });
  const picked = data?.suggestions.filter((s) => !off.has(s.loadId)) ?? [];
  const apply = async () => {
    setApplying(true);
    setApplyError(null);
    try {
      onApplied(await getApi().applySuggestions(picked.map((s) => ({ loadId: s.loadId, driverId: s.candidate.driverId }))));
      onClose();
    } catch (e) {
      setApplyError(e instanceof Error ? e.message : 'Could not apply');
    } finally {
      setApplying(false);
    }
  };
  const when = (iso: string) => new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: tz });
  return (
    <Sheet visible={!!range} onClose={onClose}>
      <View style={{ gap: 10 }} testID="suggest-preview">
        <H3>Suggest assignments</H3>
        <Muted>Unassigned loads on the board, each with the best truck that doesn't clash with the others. Nothing changes until you apply.</Muted>
        {error ? <Banner tone="red" title="Could not suggest" body={error} /> : null}
        {!data && !error ? <Muted>Working it out…</Muted> : null}
        {data ? (
          <ScrollView style={{ maxHeight: 420 }} contentContainerStyle={{ gap: 8 }}>
            {!data.suggestions.length && !data.unmatched.length ? <Muted>No unassigned loads in this range.</Muted> : null}
            {data.suggestions.map((s) => {
              const on = !off.has(s.loadId);
              return (
                <Pressable key={s.loadId} accessibilityRole="checkbox" accessibilityState={{ checked: on }} onPress={() => setOff((p) => { const n = new Set(p); if (n.has(s.loadId)) n.delete(s.loadId); else n.add(s.loadId); return n; })}
                  style={[st.pick, on && { borderColor: colors.accent }]} testID={`suggest-row-${s.loadNumber}`}>
                  <Checkbox checked={on} label={`Assign #${s.loadNumber}`} onPress={() => setOff((p) => { const n = new Set(p); if (n.has(s.loadId)) n.delete(s.loadId); else n.add(s.loadId); return n; })} />
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <HStack gap={6} style={{ flexWrap: 'wrap' }}>
                      <Body style={{ fontWeight: '800' }}>#{s.loadNumber}</Body>
                      <Muted>{shortCity(s.pickupCity)} → {shortCity(s.deliveryCity)} · {when(s.pickupAt)}</Muted>
                    </HStack>
                    <Body><Text style={{ fontWeight: '700' }}>{s.candidate.truckUnit ?? 'No truck'}</Text> · {s.candidate.driverName}</Body>
                    <Text style={st.summary}>{s.candidate.summary}</Text>
                  </View>
                </Pressable>
              );
            })}
            {data.unmatched.map((u) => (
              <View key={u.loadId} style={[st.pick, { opacity: 0.8 }]}>
                <Icon name="alert-circle-outline" size={18} color={colors.amber} />
                <View style={{ flex: 1 }}><Body style={{ fontWeight: '800' }}>#{u.loadNumber}</Body><Muted>{u.reason}</Muted></View>
              </View>
            ))}
            <MatchFootnote match={data} />
          </ScrollView>
        ) : null}
        <HStack style={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          <Button small variant="secondary" title="Cancel" onPress={onClose} />
          <Button small title={picked.length ? `Apply ${picked.length}` : 'Apply'} icon="checkmark" disabled={!picked.length} loading={applying} onPress={apply} />
        </HStack>
      </View>
    </Sheet>
  );
}

const st = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line },
  rank: { width: 24, height: 24, borderRadius: 12, backgroundColor: colors.surfaceAlt, alignItems: 'center', justifyContent: 'center' },
  rankText: { fontSize: 12, fontWeight: '800', color: colors.ink2 },
  summary: { fontSize: 13, color: colors.ink, fontWeight: '500' },
  truck: { gap: 6, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line },
  pick: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 10, borderRadius: radius.md, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface },
  backdrop: { flex: 1, backgroundColor: 'rgba(22,24,29,0.45)', alignItems: 'center', justifyContent: 'center', padding: 16 },
  sheet: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: 20, width: '100%' },
});

// ---------------------------------------------------------------- what a load needs, what a truck pulls

/** The form's needs: equipment ('' = any), hazmat, and max height as feet / inches ('' = no limit). */
export interface NeedsForm { needsEquipment: Equipment | ''; needsHazmat: boolean; maxFt: string; maxIn: string }
export const emptyNeeds = (l?: Partial<Load>): NeedsForm => {
  const h = l?.maxHeightCm ? cmToFtIn(l.maxHeightCm) : null;
  return { needsEquipment: l?.needsEquipment ?? '', needsHazmat: !!l?.needsHazmat, maxFt: h?.ft ?? '', maxIn: h?.in ?? '' };
};
/** For POST / PATCH /loads. */
export const needsBody = (n: NeedsForm) => ({ needsEquipment: n.needsEquipment || null, needsHazmat: n.needsHazmat, maxHeightCm: ftInToCm(n.maxFt, n.maxIn) });
export const needsText = (l: Partial<Load>) =>
  [equipmentLabel(l.needsEquipment), l.needsHazmat ? 'Hazmat' : null, l.maxHeightCm ? `Max ${cmText(l.maxHeightCm)} tall` : null].filter(Boolean).join(' · ');

/** "Needs" row (Book a load, load page): equipment chips, hazmat, max height. Phones stack. */
export function LoadNeedsFields({ value, onChange, wide }: { value: NeedsForm; onChange: (n: NeedsForm) => void; wide: boolean }) {
  const set = (p: Partial<NeedsForm>) => onChange({ ...value, ...p });
  return (
    <View style={{ gap: 8 }}>
      <Label>Equipment</Label>
      <Chips<Equipment | ''> value={value.needsEquipment} onChange={(v) => set({ needsEquipment: v })} options={[{ value: '', label: 'Any' }, ...EQUIPMENT_OPTIONS]} />
      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10, alignItems: wide ? 'flex-end' : 'stretch' }}>
        <HStack gap={10} style={wide ? { flex: 1 } : undefined}>
          <Toggle value={value.needsHazmat} onChange={(v) => set({ needsHazmat: v })} />
          <View style={{ flex: 1 }}>
            <Body>Hazmat</Body>
            <Muted style={{ fontSize: 12 }}>Only trucks set up for hazmat</Muted>
          </View>
        </HStack>
        <HStack gap={8} style={wide ? { flex: 1 } : undefined}>
          <Field style={{ flex: 1 }} label="Max height (ft)" value={value.maxFt} onChangeText={(v) => set({ maxFt: v.replace(/\D/g, '') })} keyboardType="number-pad" placeholder="No limit" />
          <Field style={{ flex: 1 }} label="(in)" value={value.maxIn} onChangeText={(v) => set({ maxIn: v.replace(/\D/g, '') })} keyboardType="number-pad" />
        </HStack>
      </View>
    </View>
  );
}

/** Load page: what the load needs, with Edit (PATCH /loads/:id). */
export function LoadNeedsCard({ load, wide, onChanged, editable }: { load: Load; wide: boolean; onChanged: () => void; editable: boolean }) {
  const [form, setForm] = useState<NeedsForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const text = needsText(load);
  const save = async () => {
    if (!form) return;
    setBusy(true);
    setErr(null);
    try {
      await getApi().updateLoad(load.id, needsBody(form) as Partial<Load>);
      setForm(null);
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card style={{ gap: 10 }}>
      {form ? (
        <>
          <LoadNeedsFields value={form} onChange={setForm} wide={wide} />
          {err ? <Muted style={{ color: colors.red }}>{err}</Muted> : null}
          <HStack>
            <Button small title="Save" loading={busy} onPress={save} />
            <Button small variant="secondary" title="Cancel" onPress={() => setForm(null)} />
          </HStack>
        </>
      ) : (
        <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <View style={{ flex: 1, minWidth: 180 }}>
            <Body style={{ fontWeight: text ? '700' : '400' }}>{text || 'Any truck'}</Body>
            <Muted style={{ fontSize: 12 }}>Truck suggestions leave out trucks that don't fit.</Muted>
          </View>
          {editable ? <Button small variant="secondary" title={text ? 'Change' : 'Add needs'} icon="create-outline" onPress={() => setForm(emptyNeeds(load))} /> : null}
        </HStack>
      )}
    </Card>
  );
}

/** Settings: each truck's equipment, and its own height / hazmat over the company default (PATCH /trucks/:id). */
export function TrucksCard({ wide }: { wide: boolean }) {
  const [trucks, setTrucks] = useState<Truck[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    getApi().listTrucks().then((t) => live && setTrucks(t.filter((x) => x.active)), () => live && setTrucks([]));
    return () => { live = false; };
  }, [n]);
  const patch = async (id: string, p: Parameters<ReturnType<typeof getApi>['updateTruck']>[1]) => {
    setErr(null);
    try {
      await getApi().updateTruck(id, p);
      setN((x) => x + 1);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    }
  };
  if (!trucks?.length) return null;
  return (
    <Card style={{ gap: 10 }}>
      <Body style={{ fontWeight: '700' }}>Trucks</Body>
      <Muted>What each truck pulls, and its height and hazmat if they differ from Your truck. Truck suggestions use these.</Muted>
      {err ? <Muted style={{ color: colors.red }}>{err}</Muted> : null}
      {trucks.map((t) => (
        <View key={t.id} style={[st.truck]} testID={`truck-form-${t.unit}`}>
          <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <Body style={{ fontWeight: '700' }}>{t.unit}</Body>
            <Muted>{[t.heightCm ? cmText(t.heightCm) : null, t.hazmat ? `Hazmat: ${t.hazmat}` : null].filter(Boolean).join(' · ') || 'Height and hazmat: Your truck'}</Muted>
          </HStack>
          <Chips<Equipment | ''> value={t.equipment ?? ''} onChange={(v) => patch(t.id, { equipment: v || null })} options={[{ value: '', label: 'Your truck' }, ...EQUIPMENT_OPTIONS]} />
          {open === t.id ? <TruckProfileEdit truck={t} wide={wide} onSave={async (p) => { await patch(t.id, p); setOpen(null); }} onCancel={() => setOpen(null)} />
            : <Button small variant="ghost" title="Height and hazmat" icon="create-outline" onPress={() => setOpen(t.id)} style={{ alignSelf: 'flex-start' }} />}
        </View>
      ))}
    </Card>
  );
}

function TruckProfileEdit({ truck, wide, onSave, onCancel }: { truck: Truck; wide: boolean; onSave: (p: { heightCm: number | null; hazmat: string | null }) => Promise<void>; onCancel: () => void }) {
  const h = truck.heightCm ? cmToFtIn(truck.heightCm) : { ft: '', in: '' };
  const [ft, setFt] = useState(h.ft);
  const [inch, setInch] = useState(h.in);
  const [hazmat, setHazmat] = useState<string>(truck.hazmat ?? '');
  const [busy, setBusy] = useState(false);
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
        <HStack gap={8} style={wide ? { flex: 1 } : undefined}>
          <Field style={{ flex: 1 }} label="Height (ft)" value={ft} onChangeText={(v) => setFt(v.replace(/\D/g, ''))} keyboardType="number-pad" placeholder="Your truck" />
          <Field style={{ flex: 1 }} label="(in)" value={inch} onChangeText={(v) => setInch(v.replace(/\D/g, ''))} keyboardType="number-pad" />
        </HStack>
      </View>
      <Muted>Hazmat</Muted>
      <Chips value={hazmat} onChange={setHazmat} options={HAZMAT_OPTIONS} />
      <HStack>
        <Button small title="Save" loading={busy} onPress={async () => { setBusy(true); try { await onSave({ heightCm: ftInToCm(ft, inch), hazmat: hazmat || null }); } finally { setBusy(false); } }} />
        <Button small variant="secondary" title="Cancel" onPress={onCancel} />
      </HStack>
    </View>
  );
}
