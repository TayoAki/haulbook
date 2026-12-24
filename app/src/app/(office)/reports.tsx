// Reports: finished work in one place. A folder per driver; open one to see every load they delivered, grouped
// by month (or week, or broker), each with its pickup date, broker, load number, invoice number and paperwork.
// A search box finds a finished load by any of its numbers. Rows open the load's file, read from the server, so
// paperwork from any day is there however old the load is.
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { getApi } from '../../api';
import { StatusPill } from '../../components/domain';
import { Table, type Column } from '../../components/Table';
import { AdminPage, Banner, Body, Button, Card, Empty, H1, HStack, Icon, Muted, Pill, Screen, Segmented, useWide } from '../../components/ui';
import { REQUIRED_DOCS } from '../../lib/billing';
import { formatMoney, formatMoneyShort, shortCity } from '../../lib/format';
import { KEY_PAPERS, cleanQuery, groupLabel, otherPapers, rowAmount } from '../../lib/reports';
import { colors, radius } from '../../theme';
import type { WorkFilter, WorkGroup, WorkGroups, WorkRow } from '../../types';

type Inside = 'month' | 'week' | 'broker';
/** key: a driver's id, "" for loads nobody was on, "*" for every driver. */
interface Folder { key: string; label: string }
const PAGE = 100;
const GAP = 12;

const loadsWord = (n: number) => `${n} ${n === 1 ? 'load' : 'loads'}`;
/** "Tue, Dec 22", with the year when it isn't this one. */
const pickupDay = (iso: string) => {
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', d.getFullYear() === new Date().getFullYear() ? { weekday: 'short', month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
};
const driverFilter = (f: Folder | null): WorkFilter => (!f || f.key === '*' ? {} : { driverId: f.key || 'none' });
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Reports are not answering. Try again.');

export default function Reports() {
  const wide = useWide();
  const params = useLocalSearchParams<{ q?: string }>();
  const [text, setText] = useState(typeof params.q === 'string' ? params.q : '');
  const [folder, setFolder] = useState<Folder | null>(null);
  const [inside, setInside] = useState<Inside>('month');
  const [folders, setFolders] = useState<WorkGroups | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gridW, setGridW] = useState(0);
  // The search runs a moment after the typing stops, not on every key.
  const typed = cleanQuery(text);
  const [q, setQ] = useState(typed);
  useEffect(() => {
    const timer = setTimeout(() => setQ(typed), typed ? 250 : 0);
    return () => clearTimeout(timer);
  }, [typed]);
  // Folders sit in even columns (1 on a phone, up to 3 on a wide screen); the last row keeps the same card width.
  const cols = Math.max(1, Math.min(3, Math.floor((gridW + GAP) / (280 + GAP))));
  const cardW = gridW ? Math.floor((gridW - GAP * (cols - 1)) / cols) : undefined;

  // The folder list is read again every time the screen is shown: a load delivered a minute ago belongs in it.
  useFocusEffect(useCallback(() => {
    let gone = false;
    getApi().finishedGroups('driver').then((g) => { if (!gone) { setFolders(g); setError(null); } }).catch((e) => { if (!gone) setError(errorText(e)); });
    return () => { gone = true; };
  }, []));

  const openLoad = (r: WorkRow) => router.push(`/file/${r.id}` as never);
  const showDriver = !folder || folder.key === '*';

  // The text box is the whole field (icon and clear button sit on top of it), so the keyboard focus ring wraps all of it.
  const search = (
    <View style={{ justifyContent: 'center' }}>
      <TextInput value={text} onChangeText={setText} placeholder={wide ? 'Find a finished load: load number, invoice number, broker or city' : 'Load #, invoice #, broker, city'} placeholderTextColor={colors.ink3}
        style={st.searchInput} autoCorrect={false} accessibilityLabel="Find a finished load" returnKeyType="search" />
      <View pointerEvents="none" style={st.searchIcon}><Icon name="search" size={18} color={colors.ink2} /></View>
      {text ? <Pressable accessibilityRole="button" accessibilityLabel="Clear the search" onPress={() => setText('')} hitSlop={10} style={st.searchClear}><Icon name="close-circle" size={18} color={colors.ink3} /></Pressable> : null}
    </View>
  );

  const body = (
    <View style={{ gap: 14 }}>
      {search}
      {error ? <Banner tone="red" title={error} /> : null}

      {q ? (
        <>
          {folder && folder.key !== '*' ? (
            <HStack gap={8} style={{ flexWrap: 'wrap' }}>
              <Muted>Searching in {folder.label}'s loads.</Muted>
              <Pressable accessibilityRole="button" onPress={() => setFolder(null)} hitSlop={6}><Text style={st.link}>Search all drivers</Text></Pressable>
            </HStack>
          ) : null}
          <Rows key={`q|${folder?.key ?? ''}|${q}`} filter={{ ...driverFilter(folder), q }} showDriver={showDriver} wide={wide} onOpen={openLoad}
            count={(n) => `${loadsWord(n)} found for "${q}"`} empty={`No finished load matches "${q}". A load that is not delivered yet shows in Search ${wide ? 'on the left' : 'at the top'}.`} />
        </>
      ) : folder ? (
        <>
          <HStack gap={10} style={{ flexWrap: 'wrap' }}>
            <Pressable accessibilityRole="button" accessibilityLabel="Back to all folders" onPress={() => setFolder(null)} hitSlop={8} style={st.back}>
              <Icon name="chevron-back" size={18} color={colors.accentInk} />
              <Text style={st.link}>All folders</Text>
            </Pressable>
            <Icon name="folder-open" size={20} color={colors.accent} />
            <Body style={{ fontWeight: '800', fontSize: 18, flexShrink: 1 }}>{folder.label}</Body>
          </HStack>
          <Segmented<Inside> value={inside} onChange={setInside} options={[{ value: 'month', label: 'By month' }, { value: 'week', label: 'By week' }, { value: 'broker', label: 'By broker' }]} />
          <FolderGroups key={`${folder.key}|${inside}`} by={inside} filter={driverFilter(folder)} showDriver={showDriver} wide={wide} onOpen={openLoad} />
        </>
      ) : !folders ? (
        error ? null : <ActivityIndicator color={colors.accent} style={{ marginTop: 24 }} />
      ) : !folders.total && !folders.groups.length ? (
        <Empty icon="archive-outline" title="No finished loads yet" body="A load shows here once it is delivered. Each driver gets a folder with their loads and paperwork." />
      ) : (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: GAP }} onLayout={(e) => setGridW(e.nativeEvent.layout.width)}>
          <FolderCard width={cardW} icon="albums-outline" label="All drivers" group={{ key: '*', loads: folders.total, amount: folders.amount }} onPress={() => setFolder({ key: '*', label: 'All drivers' })} />
          {folders.groups.map((g) => (
            <FolderCard key={g.key || 'none'} width={cardW} icon="folder-outline" label={groupLabel('driver', g)} group={g} onPress={() => setFolder({ key: g.key, label: groupLabel('driver', g) })} />
          ))}
        </View>
      )}
    </View>
  );

  if (wide) return <AdminPage title="Reports" sub="Finished loads and their paperwork, by driver">{body}</AdminPage>;
  return (
    <Screen safeTop>
      <H1>Reports</H1>
      <Muted>Finished loads and their paperwork, by driver</Muted>
      {body}
    </Screen>
  );
}

function FolderCard({ label, group, icon, width, onPress }: { label: string; group: WorkGroup; icon: 'folder-outline' | 'albums-outline'; width?: number; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${label}, ${loadsWord(group.loads)}`} onPress={onPress}
      style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [st.folder, { width: width ?? '100%' }, (hovered || pressed) && { borderColor: colors.accent }]}>
      <View style={st.folderIcon}><Icon name={icon} size={22} color={colors.accentInk} /></View>
      <View style={{ flex: 1, gap: 2 }}>
        <HStack gap={8}>
          <Body style={{ fontWeight: '700', flexShrink: 1 }} numberOfLines={1}>{label}</Body>
          {group.active === false ? <Pill label="Not active" /> : null}
        </HStack>
        {group.loads ? <Muted>{loadsWord(group.loads)} · {formatMoneyShort(group.amount)}</Muted> : <Muted>No finished loads yet</Muted>}
        {group.lastPickupAt ? <Muted>Last pickup {pickupDay(group.lastPickupAt)}</Muted> : null}
      </View>
      <Icon name="chevron-forward" size={16} color={colors.ink3} />
    </Pressable>
  );
}

/** The inside of a folder: its months (or weeks, or brokers), each opening to its loads. The newest one starts open. */
function FolderGroups({ by, filter, showDriver, wide, onOpen }: { by: Inside; filter: WorkFilter; showDriver: boolean; wide: boolean; onOpen: (r: WorkRow) => void }) {
  const [groups, setGroups] = useState<WorkGroups | null>(null);
  const [open, setOpen] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [filterNow] = useState(filter);

  useEffect(() => {
    let gone = false;
    getApi().finishedGroups(by, filterNow).then((g) => {
      if (gone) return;
      setGroups(g);
      setOpen(g.groups[0] ? [g.groups[0].key] : []);
    }).catch((e) => { if (!gone) setError(errorText(e)); });
    return () => { gone = true; };
  }, [by, filterNow]);

  if (error) return <Banner tone="red" title={error} />;
  if (!groups) return <ActivityIndicator color={colors.accent} style={{ marginTop: 24 }} />;
  if (!groups.groups.length) return <Empty icon="folder-open-outline" title="Nothing in this folder yet" body="Loads show here once they are delivered." />;
  const inGroup = (key: string): WorkFilter => ({ ...filterNow, ...(by === 'month' ? { month: key } : by === 'week' ? { week: key } : { brokerId: key || 'none' }) });
  return (
    <View style={{ gap: 10 }}>
      <Muted>{loadsWord(groups.total)} · {formatMoney(groups.amount)}</Muted>
      {groups.groups.map((g) => {
        const on = open.includes(g.key);
        return (
          <View key={g.key || 'none'} style={{ gap: 8 }}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: on }} onPress={() => setOpen((cur) => (on ? cur.filter((k) => k !== g.key) : [...cur, g.key]))}
              style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [st.group, (hovered || pressed) && { backgroundColor: colors.line }]}>
              <Icon name={on ? 'chevron-down' : 'chevron-forward'} size={16} color={colors.ink2} />
              <Body style={{ fontWeight: '700', flex: 1 }} numberOfLines={1}>{groupLabel(by, g)}</Body>
              <Muted>{loadsWord(g.loads)} · {formatMoneyShort(g.amount)}</Muted>
            </Pressable>
            {on ? <Rows filter={inGroup(g.key)} showDriver={showDriver} showBroker={by !== 'broker'} wide={wide} onOpen={onOpen} /> : null}
          </View>
        );
      })}
    </View>
  );
}

/** A list of finished loads for one filter, a page at a time. */
function Rows({ filter, showDriver, showBroker = true, wide, onOpen, count, empty }: { filter: WorkFilter; showDriver: boolean; showBroker?: boolean; wide: boolean; onOpen: (r: WorkRow) => void; count?: (n: number) => string; empty?: string }) {
  const [rows, setRows] = useState<WorkRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [boxW, setBoxW] = useState(0);
  const [filterNow] = useState(filter);

  useEffect(() => {
    let gone = false;
    getApi().finishedLoads(filterNow, 0, PAGE).then((r) => { if (!gone) { setRows(r.rows); setTotal(r.total); } }).catch((e) => { if (!gone) setError(errorText(e)); });
    return () => { gone = true; };
  }, [filterNow]);

  async function more() {
    if (!rows) return;
    setBusy(true);
    try {
      const r = await getApi().finishedLoads(filterNow, rows.length, PAGE);
      setRows([...rows, ...r.rows]);
      setTotal(r.total);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  if (error && !rows) return <Banner tone="red" title={error} />;
  if (!rows) return <ActivityIndicator color={colors.accent} style={{ marginVertical: 12 }} />;
  if (!rows.length) return <Muted>{empty ?? 'No loads here.'}</Muted>;
  const columns: Column<WorkRow>[] = [
    { key: 'pu', title: 'Pickup', width: 104, render: (r) => pickupDay(r.pickupAt) },
    { key: 'no', title: 'Load', width: 128, render: (r) => <Body style={{ fontWeight: '700' }} numberOfLines={1}>#{r.loadNumber}</Body> },
    ...(showBroker ? [{ key: 'broker', title: 'Broker', flex: 1.1, render: (r: WorkRow) => r.brokerName ?? '—' }] : []),
    ...(showDriver ? [{ key: 'driver', title: 'Driver', flex: 0.9, render: (r: WorkRow) => [r.driverName, r.coDriverName].filter(Boolean).join(' + ') || '—' }] : []),
    { key: 'route', title: 'Route', flex: 1.1, render: (r) => `${shortCity(r.pickupCity)} → ${shortCity(r.deliveryCity)}` },
    { key: 'inv', title: 'Invoice', width: 104, render: (r) => (r.invoice ? <Body numberOfLines={1}>{r.invoice.number}</Body> : <Muted numberOfLines={1}>Not invoiced</Muted>) },
    { key: 'status', title: 'Status', width: 100, render: (r) => <StatusPill status={r.status} /> },
    { key: 'paper', title: 'Paperwork', flex: 1, render: (r) => <Paperwork docs={r.docs} /> },
    { key: 'amount', title: 'Amount', width: 100, align: 'right', render: (r) => formatMoney(rowAmount(r)) },
  ];
  return (
    <View style={{ gap: 10 }} onLayout={(e) => setBoxW(Math.floor(e.nativeEvent.layout.width))}>
      {count ? <Muted>{count(total)}</Muted> : null}
      {wide ? (
        boxW ? <Table<WorkRow> fit rows={rows} keyOf={(r) => r.id} onPress={onOpen} columns={fitColumns(columns, boxW)} /> : null
      ) : (
        rows.map((r) => (
          <Card key={r.id} onPress={() => onOpen(r)} style={{ gap: 4 }}>
            <HStack style={{ justifyContent: 'space-between' }}>
              <HStack gap={8} style={{ flexShrink: 1 }}>
                <Body style={{ fontWeight: '800' }} numberOfLines={1}>#{r.loadNumber}</Body>
                <StatusPill status={r.status} />
              </HStack>
              <Body style={{ fontWeight: '700' }}>{formatMoney(rowAmount(r))}</Body>
            </HStack>
            <Muted>{pickupDay(r.pickupAt)}{showBroker ? ` · ${r.brokerName ?? 'No broker'}` : ''}</Muted>
            <Muted>{shortCity(r.pickupCity)} → {shortCity(r.deliveryCity)}{showDriver && r.driverName ? ` · ${[r.driverName, r.coDriverName].filter(Boolean).join(' + ')}` : ''}</Muted>
            <HStack gap={8} style={{ flexWrap: 'wrap' }}>
              {r.invoice ? <Body style={{ fontWeight: '600' }}>{r.invoice.number}</Body> : <Muted>Not invoiced</Muted>}
              <Paperwork docs={r.docs} />
            </HStack>
          </Card>
        ))
      )}
      {error ? <Banner tone="red" title={error} /> : null}
      {rows.length < total ? <Button small variant="secondary" title={`Show more (${total - rows.length} left)`} loading={busy} onPress={more} style={{ alignSelf: 'flex-start' }} /> : null}
    </View>
  );
}

/** The columns that fit the box. When there isn't room for all of them, Route goes first, then Status, then Amount. */
function fitColumns(all: Column<WorkRow>[], boxW: number) {
  let cols = all;
  for (const drop of ['route', 'status', 'amount']) {
    if (cols.reduce((sum, c) => sum + (c.width ?? 140 * (c.flex ?? 1)), 0) <= boxW) break;
    cols = cols.filter((c) => c.key !== drop);
  }
  return cols;
}

/** The papers on file: "Rate con · BOL · POD". The two a load needs before it can be invoiced show in red when missing. */
function Paperwork({ docs }: { docs: WorkRow['docs'] }) {
  const extra = otherPapers(docs);
  const parts = KEY_PAPERS.filter((p) => docs[p.type] || REQUIRED_DOCS.includes(p.type)).map((p) => ({ ...p, have: !!docs[p.type] }));
  return (
    <Text style={st.papers} numberOfLines={2}>
      {parts.map((p, i) => (
        <Text key={p.type} style={p.have ? null : st.missing}>{i ? ' · ' : ''}{p.have ? p.label : `No ${p.label}`}</Text>
      ))}
      {extra ? <Text> · +{extra} more</Text> : null}
    </Text>
  );
}

const st = StyleSheet.create({
  searchInput: { fontSize: 16, color: colors.ink, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, minHeight: 48, paddingVertical: 10, paddingLeft: 42, paddingRight: 42 },
  searchIcon: { position: 'absolute', left: 14 },
  searchClear: { position: 'absolute', right: 12 },
  link: { color: colors.accentInk, fontWeight: '700', fontSize: 14 },
  back: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  folder: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, borderRadius: radius.lg, padding: 14 },
  folderIcon: { width: 44, height: 44, borderRadius: radius.md, backgroundColor: colors.accentSoft, alignItems: 'center', justifyContent: 'center' },
  group: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: colors.surfaceAlt, borderRadius: radius.md, paddingHorizontal: 12, minHeight: 46 },
  papers: { fontSize: 13, color: colors.ink2 },
  missing: { color: colors.red, fontWeight: '700' },
});
