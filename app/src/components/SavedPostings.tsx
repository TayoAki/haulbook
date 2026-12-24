// Load boards in Book a load (plan 14): "Open" a board, save a posting you're calling on, "Book it" later.
// Saved postings are shared by everyone in the office and drop off after 5 days unless booked.
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { getApi } from '../api';
import { BOARD_NAMES, boardUrl, fleetBoards, fmtDay, formatMoneyShort } from '../lib/format';
import { openBeside } from '../lib/sideWindow';
import { colors } from '../theme';
import type { LoadBoard, SavedPosting, Settings } from '../types';
import { Banner, Body, Button, Card, Chips, Field, HStack, Icon, Muted, Pill, SectionTitle, useWide } from './ui';

const ALL: LoadBoard[] = ['dat', 'truckstop', '123loadboard'];
const tomorrow = () => {
  const d = new Date(Date.now() + 864e5);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** "Open DAT" etc. for the boards the fleet uses. */
export function OpenBoards({ settings, only }: { settings?: Settings; only?: LoadBoard }) {
  const boards = only ? [only] : fleetBoards(settings);
  if (!boards.length) return null;
  return (
    <HStack gap={8} style={{ flexWrap: 'wrap' }}>
      {boards.map((b) => (
        <Button key={b} small variant="secondary" title={`Open ${BOARD_NAMES[b]}`} icon="open-outline" onPress={() => openBeside(boardUrl(settings, b), b)} />
      ))}
    </HStack>
  );
}

export function SavedPostings({ settings, postings, onBook, onChanged, booking }: {
  settings?: Settings;
  postings: SavedPosting[];
  onBook: (p: SavedPosting) => void;
  onChanged: () => void;
  /** Id of the posting being booked right now. */
  booking?: string | null;
}) {
  const wide = useWide();
  const used = fleetBoards(settings);
  const boards = used.length ? used : ALL;
  const empty = { board: boards[0], ref: '', origin: '', destination: '', pickupDate: tomorrow(), brokerName: '', brokerMc: '', postedRate: '' };
  const [open, setOpen] = useState(false);
  const [p, setP] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof p) => (v: string) => setP((x) => ({ ...x, [k]: v }));

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      const rate = p.postedRate.replace(/[^0-9.]/g, '');
      await getApi().savePosting({
        board: p.board, ref: p.ref, origin: p.origin, destination: p.destination,
        pickupDate: p.pickupDate.trim() || undefined, brokerName: p.brokerName.trim() || undefined,
        brokerMc: p.brokerMc.trim() || undefined, postedRate: rate ? Number(rate) : undefined,
      });
      setP({ ...empty, board: p.board });
      setOpen(false);
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save the posting');
    } finally {
      setBusy(false);
    }
  }

  async function dismiss(id: string) {
    try {
      await getApi().dismissPosting(id);
    } finally {
      onChanged();
    }
  }

  const pair = wide ? { flexDirection: 'row' as const, gap: 10 } : { gap: 10 };
  return (
    <>
      <SectionTitle title="Saved postings" action={open ? 'Cancel' : 'Save a posting'} onAction={() => { setOpen(!open); setErr(null); }} />
      <OpenBoards settings={settings} />
      {open ? (
        <Card style={{ gap: 10 }}>
          <Chips<LoadBoard> value={p.board} onChange={set('board')} options={boards.map((b) => ({ value: b, label: BOARD_NAMES[b] }))} />
          <View style={pair}>
            <Field style={wide ? { flex: 1 } : undefined} label="Posting reference" value={p.ref} onChangeText={set('ref')} autoCapitalize="characters" placeholder="Posting or reference #" />
            <Field style={wide ? { flex: 1 } : undefined} label="Pickup date" value={p.pickupDate} onChangeText={set('pickupDate')} placeholder="2026-12-14" hint="Optional" />
          </View>
          <HStack gap={10} style={{ alignItems: 'flex-start' }}>
            <Field style={{ flex: 1 }} label="From" value={p.origin} onChangeText={set('origin')} placeholder="Dallas, TX" />
            <Field style={{ flex: 1 }} label="To" value={p.destination} onChangeText={set('destination')} placeholder="Atlanta, GA" />
          </HStack>
          <View style={pair}>
            <Field style={wide ? { flex: 2 } : undefined} label="Broker" value={p.brokerName} onChangeText={set('brokerName')} placeholder="Optional" />
            <HStack gap={10} style={wide ? { flex: 2 } : undefined}>
              <Field style={{ flex: 1 }} label="Broker MC" value={p.brokerMc} onChangeText={set('brokerMc')} placeholder="Optional" />
              <Field style={{ flex: 1 }} label="Posted rate" prefix="$" value={p.postedRate} onChangeText={set('postedRate')} keyboardType="decimal-pad" placeholder="Optional" />
            </HStack>
          </View>
          {err ? <Muted style={{ color: colors.red }}>{err}</Muted> : null}
          <Button small title="Save posting" icon="bookmark-outline" loading={busy} disabled={!p.ref.trim() || !p.origin.trim() || !p.destination.trim()} onPress={save} style={{ alignSelf: 'flex-start' }} />
        </Card>
      ) : null}
      {!postings.length && !open ? <Muted>Calling on a posting? Save it here so the office doesn't lose it. Saved postings stay 5 days.</Muted> : null}
      {postings.map((x) => (
        <Card key={x.id} style={{ gap: 6 }}>
          <HStack gap={8}>
            <Pill label={BOARD_NAMES[x.board]} tone="neutral" />
            <Body style={{ fontWeight: '700', flex: 1 }} numberOfLines={1}>{x.ref}</Body>
            <Pressable accessibilityRole="button" accessibilityLabel="Dismiss posting" onPress={() => dismiss(x.id)} hitSlop={8}>
              <Icon name="close" color={colors.ink3} />
            </Pressable>
          </HStack>
          <Body>{x.origin} → {x.destination}</Body>
          <Muted>
            {[x.pickupDate ? `Pickup ${fmtDay(`${x.pickupDate}T12:00:00`)}` : '', x.brokerName ?? '', x.postedRate ? `Posted ${formatMoneyShort(x.postedRate)}` : '', x.savedByName ? `Saved by ${x.savedByName}` : '']
              .filter(Boolean).join(' · ')}
          </Muted>
          <Button small title="Book it" icon="arrow-forward" loading={booking === x.id} onPress={() => onBook(x)} style={{ alignSelf: 'flex-start' }} />
        </Card>
      ))}
    </>
  );
}

export function PostingBanner({ postingRef, board, onClear }: { postingRef: string; board: LoadBoard; onClear: () => void }) {
  return <Banner tone="blue" icon="bookmark" title={`From the ${BOARD_NAMES[board]} posting ${postingRef}`} body="Scan the broker's rate con to fill the rest. Changed fields are highlighted." action="Clear" onAction={onClear} />;
}
