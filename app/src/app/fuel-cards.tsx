import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import { getApi } from '../api';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row, Screen, SectionTitle, Toggle, useWide } from '../components/ui';
import { formatMoney } from '../lib/format';
import { useStore } from '../store/AppStore';
import type { CardProvider, CardPurchase, FuelCardLink, FuelCardsView, FuelStatementImport, FuelStatementPreview } from '../types';

const msg = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const MAP_FIELDS: { key: string; label: string }[] = [
  { key: 'date', label: 'Date' }, { key: 'time', label: 'Time' }, { key: 'card', label: 'Card number' }, { key: 'gallons', label: 'Gallons' },
  { key: 'amount', label: 'Amount' }, { key: 'price', label: 'Price per gallon' }, { key: 'state', label: 'State' }, { key: 'city', label: 'City' },
  { key: 'product', label: 'Product' }, { key: 'id', label: 'Transaction ID' }, { key: 'unit', label: 'Truck unit' },
];

const fetchAll = () => Promise.all([getApi().fuelCards(), getApi().statementImports(), getApi().cardPurchases({ from: new Date(Date.now() - 45 * 864e5).toISOString() })]);

/** Web: pick a CSV file and read it as text. Native: null (paste instead). */
function pickCsv(): Promise<{ name: string; text: string } | null> {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv,text/csv';
    input.onchange = async () => resolve(input.files?.[0] ? { name: input.files[0].name, text: await input.files[0].text() } : null);
    input.click();
  });
}

/**
 * Fuel cards (office). Link each card to a driver, import the card statement each week (preview, then save), see
 * purchases nobody could match, undo an import, bill a reefer fill to the broker, and (optional) the AtoB live feed.
 * HaulBook only reads purchases: no card limits, no payments.
 */
export default function FuelCards() {
  const wide = useWide();
  const { data, ready } = useStore();
  const drivers = data.drivers.filter((d) => d.active !== false);
  const [v, setV] = useState<FuelCardsView | null>(null);
  const [imports, setImports] = useState<FuelStatementImport[]>([]);
  const [purchases, setPurchases] = useState<CardPurchase[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const apply = useCallback(([view, imps, ps]: Awaited<ReturnType<typeof fetchAll>>) => { setV(view); setImports(imps); setPurchases(ps); setErr(null); }, []);
  const reload = useCallback(async () => {
    try { apply(await fetchAll()); } catch (e) { setErr(msg(e)); }
  }, [apply]);
  // Wait for sign-in: opened from a link or refreshed, the first render still has the offline API.
  useEffect(() => { if (ready) fetchAll().then(apply).catch((e) => setErr(msg(e))); }, [apply, ready]);

  async function run(key: string, fn: () => Promise<unknown>, done?: string) {
    setBusy(key); setErr(null); setNote(null);
    try { await fn(); if (done) setNote(done); await reload(); } catch (e) { setErr(msg(e)); }
    setBusy(null);
  }

  const label = (p: CardProvider) => v?.providers.find((x) => x.key === p)?.label ?? p;
  const feed = v?.feeds.find((f) => f.provider === 'atob');
  const [linkTo, setLinkTo] = useState<{ provider: CardProvider; last4: string } | null>(null);

  return (
    <Screen>
      {err ? <Banner tone="red" title={err} /> : null}
      {note ? <Banner tone="green" icon="checkmark-circle" title={note} /> : null}
      {feed?.connection?.status === 'failing' ? (
        <Banner tone="amber" title="AtoB stopped sending purchases" body={`Nothing has come in since ${feed.connection.failingSince ? day(feed.connection.failingSince) : 'a while'}. Upload the AtoB statement below until it works again, so settlements and IFTA are not short.`} />
      ) : null}

      <SectionTitle title={`Cards · ${v?.cards.filter((c) => c.active).length ?? 0}`} />
      <Card style={{ paddingVertical: 0 }}>
        {v?.cards.length ? v.cards.map((c, i) => <CardRow key={c.id} c={c} label={label(c.provider)} drivers={drivers} last={i === v.cards.length - 1} run={run} busy={busy} />)
          : <Row label={v ? 'No cards yet' : 'Loading…'} sub="Add each fuel card with its last 4 digits and the driver who carries it." last />}
      </Card>

      {v?.unlinked.length ? (
        <>
          <SectionTitle title="Card not linked" />
          <Card style={{ paddingVertical: 0 }}>
            {v.unlinked.map((u, i) => (
              <Row key={`${u.provider}${u.last4}`} last={i === v.unlinked.length - 1} label={`${label(u.provider)} ····${u.last4}`} sub={`${u.purchases} purchase${u.purchases === 1 ? '' : 's'} · ${formatMoney(u.amount)} · last ${day(u.lastAt)}`}
                right={<Button small variant="secondary" title="Link" onPress={() => setLinkTo({ provider: u.provider, last4: u.last4 })} />} />
            ))}
          </Card>
        </>
      ) : null}

      {v ? <AddCard key={linkTo ? `${linkTo.provider}${linkTo.last4}` : 'new'} providers={v.providers} drivers={drivers} wide={wide} prefill={linkTo} busy={busy === 'add'} onAdd={(input) => run('add', async () => {
        const c = await getApi().addFuelCard(input);
        setLinkTo(null);
        return c;
      }, 'Card linked. Its purchases with no driver were matched again.')} /> : null}

      {v ? <ImportStatement providers={v.providers} wide={wide} onSaved={(r) => { setNote(`Saved ${r.saved} purchase${r.saved === 1 ? '' : 's'}${r.duplicates ? `, ${r.duplicates} already in` : ''}${r.deductions ? `, ${r.deductions} taken off driver pay` : ''}.`); reload(); }} /> : null}

      <SectionTitle title="Imports" />
      <Card style={{ paddingVertical: 0 }}>
        {imports.length ? imports.map((im, i) => (
          <Row key={im.id} last={i === imports.length - 1} label={`${label(im.provider)} · ${im.filename}`}
            sub={`${day(im.createdAt)} · ${im.status === 'deleted' ? 'Deleted' : `${im.saved} saved, ${im.duplicates} already in${im.merged ? `, ${im.merged} matched receipts` : ''}${im.deductions ? `, ${im.deductions} off pay` : ''}`}`}
            right={im.status === 'saved' ? <Button small variant="ghost" title="Delete" icon="trash-outline" loading={busy === im.id} onPress={() => run(im.id, () => getApi().deleteStatementImport(im.id), 'Import deleted.')} /> : <Pill label="Deleted" />} />
        )) : <Row label="No imports yet" last />}
      </Card>

      <SectionTitle title="Card purchases, last 45 days" />
      <Card style={{ paddingVertical: 0 }}>
        {purchases.length ? purchases.slice(0, 60).map((f, i, arr) => {
          const load = data.loads.find((l) => l.id === f.loadId);
          const who = drivers.find((d) => d.id === f.driverId)?.name ?? 'Card not linked';
          return (
            <Row key={f.id} last={i === arr.length - 1} label={`${day(f.purchasedAt)} · ${f.jurisdiction ?? 'no state'} · ${f.gallons ?? '?'} gal ${f.fuelType ?? ''} · ${formatMoney(f.totalAmount ?? 0)}`}
              sub={`${who}${load ? ` · #${load.loadNumber}` : ' · no load'}${f.deducted ? ' · off pay' : ''}${f.extraChargeId ? ' · billed to broker' : ''}`}
              right={load && !f.extraChargeId && f.fuelType === 'reefer' ? <Button small variant="secondary" title="Bill broker" loading={busy === f.id} onPress={() => run(f.id, () => getApi().billCardPurchase(f.id), `Fuel extra added to #${load.loadNumber}.`)} /> : undefined} />
          );
        }) : <Row label="No card purchases yet" last />}
      </Card>
      <Muted>Reefer fuel can be billed to the broker as a fuel extra (not paid to the driver). Taxable diesel goes to the IFTA report.</Muted>
      <Button small variant="secondary" icon="document-text-outline" title="IFTA fuel tax" style={{ alignSelf: 'flex-start' }} onPress={() => router.push('/ifta')} />

      <SectionTitle title="AtoB live feed (optional)" />
      <Card style={{ gap: 10 }}>
        {!feed?.configured ? <Muted>Not set up on this server. Import the statement file instead; it works with every card.</Muted>
          : feed.connection ? (
            <>
              <Body>Connected to AtoB account {feed.connection.accountName ?? feed.connection.accountId}</Body>
              <Muted>{feed.connection.lastOkAt ? `Last purchases fetched ${day(feed.connection.lastOkAt)}.` : ''}{feed.connection.lastError ? ` Last try failed: ${feed.connection.lastError}` : ''}</Muted>
              <Button small variant="secondary" title="Disconnect" style={{ alignSelf: 'flex-start' }} loading={busy === 'feed'} onPress={() => run('feed', () => getApi().disconnectFuelFeed('atob'), 'AtoB disconnected.')} />
            </>
          ) : <ConnectAtob busy={busy === 'feed'} onConnect={(id) => run('feed', () => getApi().connectFuelFeed('atob', id), 'AtoB connected. Purchases from the last 14 days were fetched.')} />}
      </Card>
    </Screen>
  );
}

function CardRow({ c, label, drivers, last, run, busy }: { c: FuelCardLink; label: string; drivers: { id: string; name: string }[]; last: boolean; run: (k: string, fn: () => Promise<unknown>, done?: string) => Promise<void>; busy: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <View>
      <Row last={last && !open} onPress={() => setOpen(!open)} label={`${label} ····${c.last4}${c.nickname ? ` · ${c.nickname}` : ''}`}
        sub={`${c.driverName ?? 'No driver'}${c.active ? (c.deductFromPay ? ' · taken off pay' : ' · not taken off pay') : ''}`}
        right={c.active ? undefined : <Pill label="Inactive" />} />
      {open ? (
        <View style={{ gap: 10, paddingVertical: 10 }}>
          <Chips<string> value={c.driverId ?? ''} onChange={(d) => run(c.id, () => getApi().updateFuelCard(c.id, { driverId: d || null }), 'Card updated.')}
            options={[{ value: '', label: 'No driver' }, ...drivers.map((d) => ({ value: d.id, label: d.name }))]} />
          <HStack gap={10}>
            <Toggle value={c.deductFromPay} onChange={(on) => run(c.id, () => getApi().updateFuelCard(c.id, { deductFromPay: on }), on ? 'Fuel on this card is taken off the driver\'s pay.' : 'Fuel on this card is not taken off pay.')} />
            <Muted style={{ flex: 1 }}>Take fuel off the driver's pay (owner-operators and lease drivers)</Muted>
          </HStack>
          <Button small variant="secondary" title={c.active ? 'Deactivate card' : 'Make active'} style={{ alignSelf: 'flex-start' }} loading={busy === c.id}
            onPress={() => run(c.id, () => getApi().updateFuelCard(c.id, { active: !c.active }), c.active ? 'Card deactivated.' : 'Card active.')} />
        </View>
      ) : null}
    </View>
  );
}

function AddCard({ providers, drivers, wide, prefill, busy, onAdd }: {
  providers: { key: CardProvider; label: string }[]; drivers: { id: string; name: string }[]; wide: boolean; prefill: { provider: CardProvider; last4: string } | null; busy: boolean;
  onAdd: (input: { provider: CardProvider; last4: string; driverId: string | null; deductFromPay?: boolean }) => Promise<void>;
}) {
  const [provider, setProvider] = useState<CardProvider>(prefill?.provider ?? 'atob');
  const [last4, setLast4] = useState(prefill?.last4 ?? '');
  const [driverId, setDriverId] = useState('');
  const [deduct, setDeduct] = useState<boolean | undefined>(undefined);
  return (
    <>
      <SectionTitle title="Add a card" />
      <Card style={{ gap: 10 }}>
        <Chips<CardProvider> value={provider} onChange={setProvider} options={providers.map((p) => ({ value: p.key, label: p.label }))} />
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
          <Field style={wide ? { flex: 1 } : undefined} label="Last 4 digits" value={last4} onChangeText={(t) => setLast4(t.replace(/\D/g, '').slice(0, 4))} keyboardType="number-pad" hint="Only the last 4 are kept." />
        </View>
        <Chips<string> value={driverId} onChange={setDriverId} options={[{ value: '', label: 'No driver yet' }, ...drivers.map((d) => ({ value: d.id, label: d.name }))]} />
        <HStack gap={10}>
          <Toggle value={!!deduct} onChange={setDeduct} />
          <Muted style={{ flex: 1 }}>{deduct === undefined ? 'Take off pay: on for owner-operators and contractors, off for employees' : deduct ? 'Fuel on this card is taken off the driver\'s pay' : 'Not taken off pay'}</Muted>
        </HStack>
        <Button small title="Add card" style={{ alignSelf: 'flex-start' }} loading={busy} disabled={last4.length !== 4}
          onPress={async () => { await onAdd({ provider, last4, driverId: driverId || null, ...(deduct === undefined ? {} : { deductFromPay: deduct }) }); setLast4(''); setDriverId(''); setDeduct(undefined); }} />
      </Card>
    </>
  );
}

function ImportStatement({ providers, wide, onSaved }: { providers: { key: CardProvider; label: string }[]; wide: boolean; onSaved: (r: FuelStatementImport) => void }) {
  const [provider, setProvider] = useState<CardProvider>('atob');
  const [file, setFile] = useState<{ name: string; text: string }>({ name: '', text: '' });
  const [prev, setPrev] = useState<FuelStatementPreview | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reset = () => { setPrev(null); setErr(null); };

  async function preview(withMap = false) {
    setBusy(true); setErr(null);
    try {
      const r = await getApi().previewStatement({ csv: file.text, provider, filename: file.name || undefined, ...(withMap ? { mapping } : {}) });
      setPrev(r);
      if (!withMap) setMapping(r.mapping);
    } catch (e) { setErr(msg(e)); setPrev(null); }
    setBusy(false);
  }
  async function save() {
    if (!prev?.batchId) return;
    setBusy(true); setErr(null);
    try { onSaved(await getApi().confirmStatement(prev.batchId)); setPrev(null); setFile({ name: '', text: '' }); } catch (e) { setErr(msg(e)); }
    setBusy(false);
  }
  const needsMap = !!prev && !prev.batchId;
  return (
    <>
      <SectionTitle title="Import a statement" />
      <Card style={{ gap: 10 }}>
        <Muted>Download the transactions from the card company's site (CSV) and upload them here each week. You see what will be saved first. Card numbers are cut to the last 4; the file is not kept.</Muted>
        <Chips<CardProvider> value={provider} onChange={(p) => { setProvider(p); reset(); }} options={providers.map((p) => ({ value: p.key, label: p.label }))} />
        {Platform.OS === 'web' ? <Button small variant="secondary" icon="document-attach-outline" title={file.name || 'Choose CSV file'} style={{ alignSelf: 'flex-start' }} onPress={async () => { const f = await pickCsv(); if (f) { setFile(f); reset(); } }} /> : null}
        <Field label={Platform.OS === 'web' ? 'Or paste the CSV' : 'Paste the CSV'} value={file.text} onChangeText={(t) => { setFile({ name: '', text: t }); reset(); }} multiline numberOfLines={4} />
        {err ? <Banner tone="red" title={err} /> : null}

        {needsMap || (prev && prev.layout !== 'saved' && prev.layout !== 'preset') ? (
          <View style={{ gap: 8 }}>
            {needsMap ? <Banner tone="amber" title="Match the columns" body={prev!.problems.join(' ')} /> : <Muted>Columns were matched by name. Fix any below; the match is remembered for this card company.</Muted>}
            <View style={{ flexDirection: wide ? 'row' : 'column', flexWrap: 'wrap', gap: 8 }}>
              {MAP_FIELDS.map((f) => (
                <Field key={f.key} style={wide ? { width: 200 } : undefined} label={f.label} value={mapping[f.key] ?? ''} onChangeText={(t) => setMapping({ ...mapping, [f.key]: t })} placeholder="column name" autoCapitalize="none" />
              ))}
            </View>
            <Muted>Columns in the file: {prev!.headers.join(', ')}</Muted>
            <Button small variant="secondary" title="Preview with these columns" style={{ alignSelf: 'flex-start' }} loading={busy} onPress={() => preview(true)} />
          </View>
        ) : null}

        {prev?.batchId ? (
          <View style={{ gap: 6 }}>
            <HStack gap={8} style={{ flexWrap: 'wrap' }}>
              <Pill label={`${prev.rows} rows`} />
              <Pill label={`${prev.newRows} new`} tone="green" />
              {prev.duplicates ? <Pill label={`${prev.duplicates} already imported`} /> : null}
              {prev.unknownCards.length ? <Pill label={`Card not linked: ${prev.unknownCards.map((c) => `····${c}`).join(', ')}`} tone="amber" /> : null}
              {prev.cardNumbersRemoved ? <Pill label={`${prev.cardNumbersRemoved} full card number${prev.cardNumbersRemoved === 1 ? '' : 's'} cut to last 4`} /> : null}
            </HStack>
            {prev.problems.length ? <Muted>{prev.problems.slice(0, 5).join(' ')}</Muted> : null}
            {prev.preview.slice(0, 8).map((p, i) => (
              <Muted key={i}>{p.purchasedAt.slice(0, 16).replace('T', ' ')} · ····{p.card ?? '?'} · {p.driver ?? 'Card not linked'} · {p.state ?? 'no state'} · {p.gallons ?? '?'} gal {p.product ?? ''} · {formatMoney(p.amount ?? 0)}</Muted>
            ))}
          </View>
        ) : null}
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
          <Button small variant="secondary" title="Preview" disabled={!file.text.trim()} loading={busy && !prev} onPress={() => preview(false)} />
          <Button small title={prev?.batchId ? `Save ${prev.newRows} purchase${prev.newRows === 1 ? '' : 's'}` : 'Save'} disabled={!prev?.batchId || !prev.newRows} loading={busy && !!prev?.batchId} onPress={save} />
        </View>
      </Card>
    </>
  );
}

function ConnectAtob({ busy, onConnect }: { busy: boolean; onConnect: (accountId: string) => void }) {
  const [id, setId] = useState('');
  return (
    <>
      <Muted>Purchases arrive by themselves once AtoB has shared your account with HaulBook. Statement import keeps working either way.</Muted>
      <Field label="AtoB account ID" value={id} onChangeText={setId} autoCapitalize="none" />
      <Button small title="Connect AtoB" style={{ alignSelf: 'flex-start' }} loading={busy} disabled={!id.trim()} onPress={() => onConnect(id.trim())} />
    </>
  );
}
