import { router } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { getApi } from '../../api';
import { ApiError } from '../../api/http';
import { ConfirmDialog, DispatchCard, MoveMenu, Toast, WarningLine, canDrag, isToday, rangeLabel, useDropTarget, type Dialog, type ToastMsg } from '../../components/dispatch';
import { StatusPill } from '../../components/domain';
import { SuggestPreview, SuggestionsPanel, SuggestionsSheet, hiddenError, hintText } from '../../components/truckMatch';
import { Banner, Body, Button, Card, Chips, Empty, H1, HStack, Icon, Muted, Pill, Screen, Segmented, SectionTitle, useWide } from '../../components/ui';
import { addDay, boardWeek, dayIn, dayLabel, hoursText, layoutRow, mondayOf, precheck, whenIn, type RowKind, type Target } from '../../lib/dispatch';
import { formatMoneyShort, shortCity } from '../../lib/format';
import { boardDayTotals, boardRowTotals, countBy } from '../../lib/summaries';
import { useStore } from '../../store/AppStore';
import { colors, radius } from '../../theme';
import type { AppliedSuggestion, DispatchBoard, DispatchLoad, DispatchMove, DispatchOverlap, TruckCandidate, TruckMatchHint } from '../../types';

type Span = '1' | '3' | '7';
const LANE_H = 78;
const HEAD_W = 210;
const STATUS_TEXT = { off: 'Off', on_load: 'On load', available: 'Available' } as const;
const STATUS_TONE = { off: 'neutral', on_load: 'accent', available: 'green' } as const;

interface Row { id: string | null; label: string; sub: string; extra?: string; status?: keyof typeof STATUS_TEXT; dim?: boolean; totals?: string }

/** Dispatch board: rows = drivers (or trucks) plus Unassigned, columns = days. Drag a card to (re)assign on web. */
export default function Dispatch() {
  const { data, refresh, session } = useStore();
  const wide = useWide();
  const tz = data.settings?.timeZone || 'America/Chicago';
  const [span, setSpan] = useState<Span>('7');
  const [from, setFrom] = useState(() => boardWeek(new Date(), tz));
  const [kind, setKind] = useState<RowKind>('driver');
  const [board, setBoard] = useState<DispatchBoard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [toast, setToast] = useState<ToastMsg | null>(null);
  const pending = useRef(0);
  // Truck match: best truck per unassigned load (card hint), suggestions for the selected load, fleet-wide preview.
  const [hints, setHints] = useState<Record<string, TruckMatchHint | null>>({});
  const [matchOn, setMatchOn] = useState(true);
  const [preview, setPreview] = useState<{ from: string; days: number } | null>(null);
  const [sheetFor, setSheetFor] = useState<string | null>(null);
  const closeToast = useCallback(() => setToast(null), []);
  const days = Number(span);

  const [nonce, setNonce] = useState(0);
  const load = useCallback(() => setNonce((n) => n + 1), []);
  // Re-read whenever the store's data changes (its 20-second poll, or after any edit) and when the range changes.
  // While a move is on its way the read is skipped; the move's own refresh brings the board back in step.
  useEffect(() => {
    let live = true;
    if (pending.current) return;
    getApi().dispatchBoard(from, days).then(
      (b) => {
        if (!live || pending.current) return;
        setBoard(b);
        setError(null);
        if (!b.loads.some((l) => !l.driverId && l.status === 'booked')) return setHints({});
        getApi().truckMatchBoard(b.from, b.days).then(
          (m) => { if (live) { setHints(m.best); setMatchOn(true); } },
          (e) => { if (live) { setHints({}); if (hiddenError(e)) setMatchOn(false); } },
        );
      },
      (e) => { if (live) setError(e instanceof Error ? e.message : 'Could not load the board'); },
    );
    return () => { live = false; };
  }, [from, days, data.loads, nonce]);

  const step = (n: number) => setFrom((f) => addDay(f, n * days));
  const today = () => setFrom(days === 7 ? boardWeek(new Date(), tz) : dayIn(new Date(), tz));
  const pickSpan = (v: Span) => {
    setSpan(v);
    if (v === '7') setFrom((f) => mondayOf(new Date(`${f}T12:00:00Z`), 'UTC'));
    else if (board && board.dayList.includes(dayIn(new Date(), tz))) setFrom(dayIn(new Date(), tz));
  };

  const byId = (id: string | null) => board?.loads.find((l) => l.id === id) ?? null;
  const sel = byId(selected);

  const rows: Row[] = useMemo(() => {
    if (!board) return [];
    const unassigned: Row = { id: null, label: 'Unassigned', sub: kind === 'driver' ? 'No driver yet' : 'No truck yet' };
    if (kind === 'truck')
      return [unassigned, ...board.trucks.map((t) => ({ id: t.id, label: t.unit, sub: t.driverIds.map((d) => board.drivers.find((x) => x.id === d)?.name).filter(Boolean).join(', ') || 'No driver', dim: !t.active }))];
    const shown = board.drivers.filter((d) => d.active || board.loads.some((l) => l.driverId === d.id || l.coDriverId === d.id));
    return [
      unassigned,
      ...shown.map((d) => ({
        id: d.id, label: d.name, sub: d.truckUnit ?? 'No truck', status: d.status, dim: !d.active,
        extra: d.hours ? `${hoursText(d.hours.driveMin)} drive · ${hoursText(d.hours.cycleMin)} cycle` : undefined,
      })),
    ];
  }, [board, kind]);
  // Mobbin MD §1 (7shifts / Square totals, Deputy legend): money per day and per driver, status counts that filter.
  const rateOf = (id: string) => data.loads.find((l) => l.id === id)?.rate ?? 0;
  const [rowFilter, setRowFilter] = useState<'all' | keyof typeof STATUS_TEXT>('all');
  const statusCounts = countBy(rows.filter((r) => r.status), (r) => r.status!);
  const shownRows = rowFilter === 'all' ? rows : rows.filter((r) => !r.id || r.status === rowFilter);
  const totalsText = (r: Row) => {
    const t = boardRowTotals((board?.loads ?? []).filter((l) => (kind === 'driver' ? l.driverId : l.truckId) === r.id), rateOf);
    return t.loads ? `${formatMoneyShort(t.revenue)} · ${t.miles.toLocaleString()} mi${t.rpm ? ` · $${t.rpm.toFixed(2)}/mi` : ''}` : undefined;
  };
  const targets: Target[] = rows.map((r) => ({ kind, id: r.id, label: r.id ? r.label : kind === 'driver' ? 'Unassigned (no driver)' : 'No truck' }));
  const inRow = (r: Row) => (board?.loads ?? []).filter((l) => (kind === 'driver' ? l.driverId : l.truckId) === r.id || (kind === 'driver' && r.id !== null && l.coDriverId === r.id));

  // ---- moves: optimistic, rolled back on error; overlaps ask first; undo puts back driver, pay and truck.
  const patchLocal = (id: string, p: Partial<DispatchLoad>) => setBoard((b) => (b ? { ...b, loads: b.loads.map((l) => (l.id === id ? { ...l, ...p } : l)) } : b));

  const send = async (l: DispatchLoad, move: DispatchMove, local: Partial<DispatchLoad>, done: string, undo?: () => void) => {
    const before: Partial<DispatchLoad> = { driverId: l.driverId, coDriverId: l.coDriverId, truckId: l.truckId, truckUnit: l.truckUnit, driverPay: l.driverPay, coDriverPay: l.coDriverPay };
    patchLocal(l.id, local);
    pending.current++;
    try {
      await getApi().dispatchMove(l.id, move);
      setToast({ text: done, onUndo: undo });
    } catch (e) {
      patchLocal(l.id, before);
      const overlap = e instanceof ApiError && e.status === 409 && e.data?.overlap;
      if (overlap) {
        const list = (e.data.overlaps as DispatchOverlap[]).map((o) => `#${o.loadNumber}: ${whenIn(o.pickupAt, tz)} → ${whenIn(o.deliveryAt, tz)}`);
        setDialog({ title: 'Loads overlap', lines: [e.message, ...list], confirm: 'Assign anyway', onConfirm: () => send(l, { ...move, confirmOverlap: true }, local, done, undo) });
      } else setToast({ text: e instanceof Error ? e.message : 'Could not move the load', tone: 'error' });
    } finally {
      pending.current--;
      await refresh();
    }
  };

  const commit = (l: DispatchLoad, to: Target, confirmed: boolean) => {
    const name = to.id ? to.label : to.kind === 'driver' ? 'Unassigned' : 'no truck';
    if (to.kind === 'driver') {
      const driver = board?.drivers.find((d) => d.id === to.id);
      const move: DispatchMove = to.id ? { driverId: to.id, confirmOverlap: confirmed } : { driverId: '', coDriverId: '', confirmOverlap: confirmed };
      const local = to.id ? { driverId: to.id, truckId: driver?.truckId ?? null, truckUnit: driver?.truckUnit ?? null } : { driverId: null, coDriverId: null, truckId: null, truckUnit: null };
      const back: DispatchMove = { driverId: l.driverId ?? '', coDriverId: l.coDriverId ?? '', driverPay: l.driverPay, coDriverPay: l.coDriverPay, truckId: l.truckId, confirmOverlap: true };
      const undo = () => send({ ...l, ...local }, back, { driverId: l.driverId, coDriverId: l.coDriverId, truckId: l.truckId, truckUnit: l.truckUnit }, `#${l.loadNumber} is back.`);
      return send(l, move, local, to.id ? `#${l.loadNumber} assigned to ${name}.` : `#${l.loadNumber} unassigned.`, undo);
    }
    const unit = board?.trucks.find((t) => t.id === to.id)?.unit ?? null;
    const undo = () => send({ ...l, truckId: to.id, truckUnit: unit }, { truckId: l.truckId, confirmOverlap: true }, { truckId: l.truckId, truckUnit: l.truckUnit }, `#${l.loadNumber} is back.`);
    return send(l, { truckId: to.id, confirmOverlap: confirmed }, { truckId: to.id, truckUnit: unit }, to.id ? `#${l.loadNumber} on ${name}.` : `#${l.loadNumber} has no truck.`, undo);
  };

  const move = (loadId: string, to: Target) => {
    const l = byId(loadId);
    if (!l || !board) return;
    const check = precheck(board, l, to);
    if (check?.same) return;
    if (check?.refuse) return setDialog({ title: "Can't move this load", lines: [check.refuse] });
    if (check?.confirm.length) return setDialog({ title: 'Move anyway?', lines: check.confirm, confirm: to.kind === 'driver' ? 'Assign anyway' : 'Move anyway', onConfirm: () => commit(l, to, check.overlap) });
    commit(l, to, false);
  };
  /** One click on a suggestion: the same move as dragging onto that driver (prechecks, overlap 409, undo). */
  const assignSuggested = (loadId: string, c: TruckCandidate) => move(loadId, { kind: 'driver', id: c.driverId, label: c.driverName });

  /** After "Apply": say what happened; Undo puts every applied load back (driver, pay, truck). */
  const applied = async ({ applied: n, results }: { applied: number; results: AppliedSuggestion[] }) => {
    const failed = results.filter((r) => !r.ok);
    const ok = results.filter((r) => r.ok && r.before);
    const undo = ok.length ? async () => {
      pending.current++;
      try {
        for (const r of ok) {
          const b = r.before!;
          await getApi().dispatchMove(r.loadId, { driverId: b.driverId ?? '', coDriverId: b.coDriverId ?? '', driverPay: b.driverPay, coDriverPay: b.coDriverPay, truckId: b.truckId, confirmOverlap: true }).catch(() => undefined);
        }
        setToast({ text: `${ok.length === 1 ? '1 load is' : `${ok.length} loads are`} back.` });
      } finally {
        pending.current--;
        await refresh();
        load();
      }
    } : undefined;
    const text = `Assigned ${n} ${n === 1 ? 'load' : 'loads'}.${failed.length ? ` Not assigned: ${failed.map((f) => `#${f.loadNumber ?? ''} (${f.error})`).join(', ')}` : ''}`;
    setToast({ text, tone: failed.length && !n ? 'error' : 'ok', onUndo: undo });
    await refresh();
    load();
  };

  const dropOn = (r: Row) => (loadId: string) => {
    setDragging(null);
    move(loadId, targets.find((t) => t.id === r.id)!);
  };

  const controls = (
    <View style={{ gap: 10 }}>
      <HStack style={{ flexWrap: 'wrap', gap: 10 }}>
        <HStack gap={4}>
          <Pressable accessibilityRole="button" accessibilityLabel="Earlier" onPress={() => step(-1)} style={st.navBtn}><Icon name="chevron-back" size={18} color={colors.ink2} /></Pressable>
          <Button small variant="secondary" title="Today" onPress={today} />
          <Pressable accessibilityRole="button" accessibilityLabel="Later" onPress={() => step(1)} style={st.navBtn}><Icon name="chevron-forward" size={18} color={colors.ink2} /></Pressable>
        </HStack>
        <Body style={{ fontWeight: '700' }}>{rangeLabel(from, days)}</Body>
        <View style={{ flex: 1 }} />
        <View style={{ width: wide ? 250 : '100%' }}>
          <Segmented<Span> value={span} onChange={pickSpan} options={[{ value: '1', label: '1 day' }, { value: '3', label: '3 days' }, { value: '7', label: 'Week' }]} />
        </View>
        <View style={{ width: wide ? 190 : '100%' }}>
          <Segmented<RowKind> value={kind} onChange={setKind} options={[{ value: 'driver', label: 'Drivers' }, { value: 'truck', label: 'Trucks' }]} />
        </View>
        {matchOn && board ? (
          <Button small variant="secondary" title="Suggest assignments" icon="git-network-outline" style={wide ? undefined : { width: '100%' }}
            disabled={!board.loads.some((l) => !l.driverId && l.status === 'booked')} onPress={() => setPreview({ from: board.from, days: board.days })} />
        ) : null}
      </HStack>
      <Muted>
        {wide && canDrag ? `Drag a load onto a ${kind === 'driver' ? 'driver to assign it' : 'truck to put it on that truck'}, or onto Unassigned to take it off. ` : 'Tap Move to assign a load. '}
        Dates don't change here: open the load to change them.
      </Muted>
      {board?.eld.error ? <Banner tone="amber" title="Hours left are hidden" body={board.eld.error} /> : null}
      {error ? <Banner tone="red" title="Could not load the board" body={error} action="Try again" onAction={load} /> : null}
    </View>
  );

  const selection = sel ? (
    <Card style={st.selBar}>
      <HStack style={{ flexWrap: 'wrap', gap: 10 }}>
        <View style={{ flex: 1, minWidth: 220, gap: 2 }}>
          <HStack gap={8}><Body style={{ fontWeight: '800' }}>#{sel.loadNumber}</Body><StatusPill status={sel.status} /></HStack>
          <Muted>{shortCity(sel.pickupCity)} → {shortCity(sel.deliveryCity)} · {whenIn(sel.pickupAt, tz)} → {whenIn(sel.deliveryAt, tz)}{sel.brokerName ? ` · ${sel.brokerName}` : ''}</Muted>
          <WarningLine load={sel} />
        </View>
        <Button small title="Move to…" icon="swap-horizontal" onPress={() => setMenuFor(sel.id)} />
        <Button small variant="secondary" title="Change dates" icon="calendar-outline" onPress={() => router.push(`/load/${sel.id}`)} />
        <Button small variant="secondary" title="Open load" onPress={() => router.push(`/load/${sel.id}`)} />
        <Pressable accessibilityRole="button" accessibilityLabel="Clear selection" onPress={() => setSelected(null)} hitSlop={8}><Icon name="close" size={18} color={colors.ink3} /></Pressable>
      </HStack>
    </Card>
  ) : null;
  const suggestions = sel && matchOn && sel.status === 'booked' ? (
    <SuggestionsPanel key={sel.id} loadId={sel.id} title={`Suggestions for #${sel.loadNumber}`} refreshKey={`${sel.driverId}`} onAssign={(c) => assignSuggested(sel.id, c)} />
  ) : null;

  const overlays = (
    <>
      <MoveMenu
        load={byId(menuFor)}
        targets={targets.map((t, i) => ({ ...t, sub: rows[i]?.id ? rows[i].sub : undefined }))}
        current={(() => { const l = byId(menuFor); return l ? (kind === 'driver' ? l.driverId : l.truckId) : null; })()}
        onPick={(t) => menuFor && move(menuFor, t)}
        onClose={() => setMenuFor(null)}
      />
      <ConfirmDialog dialog={dialog} onClose={() => setDialog(null)} />
      <SuggestPreview range={preview} tz={board?.timeZone ?? tz} onClose={() => setPreview(null)} onApplied={applied} />
      <SuggestionsSheet loadId={sheetFor} loadNumber={byId(sheetFor)?.loadNumber} onAssign={(c) => { if (sheetFor) assignSuggested(sheetFor, c); }} onClose={() => setSheetFor(null)} />
      <Toast toast={toast} onClose={closeToast} />
    </>
  );

  if (session?.role !== 'office') return null;

  // ---- phones: a list by row, no drag
  if (!wide) {
    return (
      <View style={{ flex: 1 }}>
        <Screen safeTop>
          <HStack style={{ justifyContent: 'space-between', marginTop: 4 }}>
            <H1>Dispatch</H1>
            <Button small variant="ghost" title="Loads" icon="list-outline" onPress={() => (router.canGoBack() ? router.back() : router.push('/schedule'))} />
          </HStack>
          {controls}
          {!board ? <Muted>Loading…</Muted> : rows.map((r) => {
            const list = inRow(r);
            if (r.id && !list.length && kind === 'driver' && r.status === 'off') return null;
            return (
              <View key={r.id ?? 'none'} style={{ gap: 8 }}>
                <SectionTitle title={`${r.label} · ${list.length}`} />
                <HStack gap={6} style={{ flexWrap: 'wrap' }}>
                  {r.id ? <Muted>{r.sub}</Muted> : null}
                  {r.status ? <Pill label={STATUS_TEXT[r.status]} tone={STATUS_TONE[r.status]} /> : null}
                  {r.extra ? <Muted>{r.extra}</Muted> : null}
                </HStack>
                {list.map((l) => (
                  <Card key={l.id} style={{ gap: 6 }}>
                    <HStack style={{ justifyContent: 'space-between' }}><Body style={{ fontWeight: '800' }}>#{l.loadNumber}</Body><StatusPill status={l.status} /></HStack>
                    <Body>{shortCity(l.pickupCity)} → {shortCity(l.deliveryCity)}</Body>
                    <Muted>{whenIn(l.pickupAt, board.timeZone)} → {whenIn(l.deliveryAt, board.timeZone)}{l.brokerName ? ` · ${l.brokerName}` : ''}</Muted>
                    <WarningLine load={l} />
                    {!l.driverId && hintText(hints[l.id]) ? <Body style={{ fontWeight: '600', color: colors.accentInk }}>{hintText(hints[l.id])}</Body> : null}
                    <HStack style={{ flexWrap: 'wrap' }}>
                      <Button small title="Move to…" icon="swap-horizontal" onPress={() => setMenuFor(l.id)} />
                      {matchOn && l.status === 'booked' ? <Button small variant="secondary" title="Suggestions" icon="git-network-outline" onPress={() => setSheetFor(l.id)} /> : null}
                      <Button small variant="secondary" title="Open" onPress={() => router.push(`/load/${l.id}`)} />
                    </HStack>
                  </Card>
                ))}
                {!list.length ? <Muted>No loads</Muted> : null}
              </View>
            );
          })}
        </Screen>
        {overlays}
      </View>
    );
  }

  // ---- wide: the grid
  const dayList = board?.dayList ?? Array.from({ length: days }, (_, i) => addDay(from, i));
  return (
    <View style={{ flex: 1 }}>
      <ScrollView contentContainerStyle={{ padding: 28, paddingBottom: 100, gap: 14 }}>
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
          <View>
            <H1>Dispatch</H1>
            <Muted style={{ marginTop: 4 }}>{board ? `${board.loads.length} loads · ${board.loads.filter((l) => !l.driverId).length} without a driver` : 'Loading…'}</Muted>
          </View>
          <Button small title="Book a load" icon="add" onPress={() => router.push('/load/new')} />
        </View>
        {controls}
        {kind === 'driver' && board ? (
          <Chips<'all' | keyof typeof STATUS_TEXT> value={rowFilter} onChange={setRowFilter} options={[
            { value: 'all', label: `All drivers ${rows.length - 1}` },
            ...(Object.keys(STATUS_TEXT) as (keyof typeof STATUS_TEXT)[]).map((k) => ({ value: k, label: `${STATUS_TEXT[k]} ${statusCounts[k] ?? 0}` })),
          ]} />
        ) : null}
        {selection}
        {suggestions}
        <ScrollView horizontal contentContainerStyle={{ minWidth: '100%' }}>
          <View style={[st.grid, { minWidth: HEAD_W + days * (days === 7 ? 120 : 220) }]}>
            <View style={st.headRow}>
              <View style={[st.head, { width: HEAD_W }]}><Muted style={st.headText}>{kind === 'driver' ? 'Driver' : 'Truck'}</Muted></View>
              {dayList.map((d) => (
                <View key={d} style={[st.dayHead, board && isToday(d, board.timeZone) && st.todayHead]}>
                  <Text style={[st.headText, board && isToday(d, board.timeZone) && { color: colors.accentInk }]}>{dayLabel(d)}</Text>
                  {board ? (() => { const t = boardDayTotals(board.loads, d, rateOf); return t.loads ? <Text style={st.headSub} numberOfLines={1}>{`${t.loads} ${t.loads === 1 ? 'load' : 'loads'} · ${formatMoneyShort(t.revenue)}`}</Text> : <Text style={st.headSub}>—</Text>; })() : null}
                </View>
              ))}
            </View>
            {board && rows.length === 1 && !board.loads.length ? <Empty icon="people-outline" title="No drivers yet" body="Add drivers in Drivers, then book loads." /> : null}
            {shownRows.map((r) => (
              <BoardRow key={r.id ?? 'none'} row={{ ...r, totals: r.id ? totalsText(r) : undefined }} loads={inRow(r)} dayList={dayList} tz={board?.timeZone ?? tz} hints={hints}
                selected={selected} dragging={dragging}
                onSelect={(id) => setSelected((s) => (s === id ? null : id))}
                onDragStart={setDragging} onDragEnd={() => setDragging(null)}
                onDrop={dropOn(r)} />
            ))}
          </View>
        </ScrollView>
      </ScrollView>
      {overlays}
    </View>
  );
}

function BoardRow({ row, loads, dayList, tz, hints, selected, dragging, onSelect, onDragStart, onDragEnd, onDrop }: {
  row: Row; loads: DispatchLoad[]; dayList: string[]; tz: string; hints: Record<string, TruckMatchHint | null>; selected: string | null; dragging: string | null;
  onSelect: (id: string) => void; onDragStart: (id: string) => void; onDragEnd: () => void; onDrop: (loadId: string) => void;
}) {
  const [hover, setHover] = useState(false);
  const ref = useDropTarget(true, onDrop, setHover);
  const { placed, lanes } = layoutRow(loads, dayList);
  const n = dayList.length;
  return (
    <View ref={ref} style={[st.row, hover && st.rowHover, !row.id && { backgroundColor: '#FAF8F4' }]} testID={`dispatch-row-${row.id ?? 'unassigned'}`} accessibilityLabel={`${row.label} row`}>
      <View style={[st.rowHead, { width: HEAD_W }, row.dim && { opacity: 0.55 }]}>
        <Text style={st.rowName} numberOfLines={1}>{row.label}</Text>
        <Muted numberOfLines={1}>{row.sub}</Muted>
        {row.totals ? <Text style={st.rowTotals} numberOfLines={1}>{row.totals}</Text> : null}
        <HStack gap={6} style={{ flexWrap: 'wrap' }}>
          {row.status ? <Pill label={STATUS_TEXT[row.status]} tone={STATUS_TONE[row.status]} /> : null}
          {row.extra ? <Muted style={{ fontSize: 11 }}>{row.extra}</Muted> : null}
        </HStack>
      </View>
      <View style={{ flex: 1, minHeight: lanes * LANE_H + 8 }}>
        <View style={StyleSheet.absoluteFill} pointerEvents="none">
          <View style={{ flexDirection: 'row', flex: 1 }}>
            {dayList.map((d) => <View key={d} style={[st.cell, isToday(d, tz) && { backgroundColor: 'rgba(232,89,12,0.04)' }]} />)}
          </View>
        </View>
        {placed.map((p) => (
          <DispatchCard
            key={p.load.id} load={p.load} tz={tz} selected={selected === p.load.id} dragging={dragging === p.load.id}
            hint={!p.load.driverId ? hintText(hints[p.load.id]) : null}
            onPress={() => onSelect(p.load.id)} draggable onDragStart={onDragStart} onDragEnd={onDragEnd}
            style={{ position: 'absolute', top: 4 + p.lane * LANE_H, height: LANE_H - 4, left: `${(p.col / n) * 100}%`, width: `${(p.span / n) * 100}%` }}
          />
        ))}
        {!loads.length && hover ? <View style={st.dropHint}><Muted>Drop here</Muted></View> : null}
      </View>
    </View>
  );
}

const st = StyleSheet.create({
  navBtn: { width: 38, height: 38, borderRadius: 10, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
  grid: { backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, overflow: 'hidden', flex: 1 },
  headRow: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: colors.line, backgroundColor: colors.surfaceAlt },
  head: { paddingHorizontal: 12, paddingVertical: 8, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.line },
  dayHead: { flex: 1, paddingHorizontal: 8, paddingVertical: 8, borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.line },
  todayHead: { backgroundColor: colors.accentSoft },
  headSub: { fontSize: 11, fontWeight: '600', color: colors.ink3, marginTop: 2, fontVariant: ['tabular-nums'] },
  rowTotals: { fontSize: 12, fontWeight: '700', color: colors.ink2, fontVariant: ['tabular-nums'] },
  headText: { fontSize: 12, fontWeight: '700', color: colors.ink2, textTransform: 'uppercase', letterSpacing: 0.5 },
  row: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  rowHover: { backgroundColor: colors.accentSoft },
  rowHead: { paddingHorizontal: 12, paddingVertical: 8, gap: 3, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.line },
  rowName: { fontSize: 14, fontWeight: '700', color: colors.ink },
  cell: { flex: 1, borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.line },
  dropHint: { position: 'absolute', left: 8, top: 8 },
  selBar: { borderColor: colors.accent, borderWidth: 1 },
});
