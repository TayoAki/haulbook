import { useCallback, useEffect, useState } from 'react';
import { Linking, Platform, View } from 'react-native';
import { getApi } from '../api';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, PaperThumb, Pill, Row, Screen, SectionTitle, Segmented, useWide } from '../components/ui';
import { formatMoney } from '../lib/format';
import { useStore } from '../store/AppStore';
import { fmtDayTime } from '../lib/format';
import type { FuelImportResult, FuelPurchase, IftaOverview, IftaQuarter, IftaRatesPreview, IftaTripSheet } from '../types';

type Tab = 'worksheet' | 'fuel' | 'miles' | 'rates';
const msg = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const num = (n: number) => n.toLocaleString('en-US');

/** Web: pick a CSV file and read it as text. Native: null (paste instead). */
function pickCsv(): Promise<string | null> {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv,text/csv';
    input.onchange = async () => resolve(input.files?.[0] ? await input.files[0].text() : null);
    input.click();
  });
}

/**
 * IFTA quarterly fuel-tax worksheet (office). HaulBook prepares it; the owner files it with their base jurisdiction.
 * Tabs: the worksheet with gaps and downloads, the fuel inbox and card import, miles (trip sheets, adjustments), rates.
 */
export default function Ifta() {
  const wide = useWide();
  const { data, updateSettings, ready } = useStore();
  const [tab, setTab] = useState<Tab>('worksheet');
  const [over, setOver] = useState<IftaOverview | null>(null);
  const [q, setQ] = useState<string>('');
  const [v, setV] = useState<IftaQuarter | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const reload = useCallback(async (key = q) => {
    if (!key) return;
    try { setV(await getApi().iftaQuarter(key)); setErr(null); } catch (e) { setErr(msg(e)); }
  }, [q]);

  // Wait for sign-in: opened from a link or refreshed, the first render still has the offline API.
  useEffect(() => {
    if (!ready) return;
    getApi().iftaOverview().then((o) => {
      setOver(o);
      const first = o.reminder?.quarter ?? o.quarters[0]?.quarter ?? '';
      setQ(first);
    }).catch((e) => setErr(msg(e)));
  }, [ready]);
  useEffect(() => {
    if (!q) return;
    getApi().iftaQuarter(q).then((x) => { setV(x); setErr(null); }).catch((e) => setErr(msg(e)));
  }, [q]);

  async function act(fn: () => Promise<unknown>, done?: string) {
    setErr(null); setNote(null);
    try { await fn(); if (done) setNote(done); await reload(); } catch (e) { setErr(msg(e)); }
  }

  if (over && !over.enabled && !data.settings?.ifta) {
    return (
      <Screen>
        <Banner tone="blue" title="IFTA fuel tax is off" body="Turn it on to let drivers scan fuel receipts and to build the quarterly worksheet." />
        <Button title="Turn on IFTA" onPress={() => act(async () => { await updateSettings({ ifta: true }); setOver(await getApi().iftaOverview()); })} />
        {err ? <Banner tone="red" title={err} /> : null}
      </Screen>
    );
  }

  const trucks = data.trucks ?? [];
  const locked = v ? v.status !== 'open' : false;
  return (
    <Screen>
      {over?.reminder ? <Banner tone={over.reminder.late ? 'red' : 'amber'} title={over.reminder.text} /> : null}
      {over?.quarters.length ? (
        <Chips<string> value={q} onChange={setQ} options={over.quarters.map((x) => ({ value: x.quarter, label: `${x.label}${x.status === 'filed' ? ' ✓' : x.status === 'locked' ? ' (locked)' : ''}` }))} />
      ) : null}
      <Segmented<Tab> value={tab} onChange={setTab} options={[
        { value: 'worksheet', label: 'Worksheet' },
        { value: 'fuel', label: 'Fuel', count: v ? v.fuel.toConfirm + v.fuel.noTruck : undefined },
        { value: 'miles', label: 'Miles' },
        { value: 'rates', label: 'Rates' },
      ]} />
      {err ? <Banner tone="red" title={err} /> : null}
      {note ? <Banner tone="green" icon="checkmark-circle" title={note} /> : null}
      {!v ? <Muted>Loading…</Muted> : tab === 'worksheet' ? (
        <Worksheet v={v} wide={wide} act={act} />
      ) : tab === 'fuel' ? (
        <FuelInbox quarter={v.quarter} locked={locked} trucks={trucks} wide={wide} onChange={() => reload()} />
      ) : tab === 'miles' ? (
        <Miles v={v} locked={locked} trucks={trucks} wide={wide} act={act} />
      ) : (
        <Rates v={v} locked={locked} act={act} />
      )}
    </Screen>
  );
}

// ---------------------------------------------------------------- worksheet

function Worksheet({ v, wide, act }: { v: IftaQuarter; wide: boolean; act: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const [filing, setFiling] = useState(false);
  const [amount, setAmount] = useState(v.worksheet.tax > 0 ? v.worksheet.tax.toFixed(2) : '0.00');
  const [conf, setConf] = useState('');
  const open = async (kind: 'csv' | 'pdf' | 'pack') => act(async () => Linking.openURL((await getApi().iftaDownload(v.quarter, kind)).url));
  const tone = (l: string) => (l === 'block' ? 'red' : l === 'warn' ? 'amber' : 'neutral') as 'red' | 'amber' | 'neutral';
  return (
    <>
      <Card style={{ gap: 4 }}>
        <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <Body style={{ fontWeight: '800', fontSize: 20 }}>{v.worksheet.tax >= 0 ? `${formatMoney(v.worksheet.tax)} tax due` : `${formatMoney(-v.worksheet.tax)} credit`}</Body>
          <Pill label={v.status === 'filed' ? 'Filed' : v.status === 'locked' ? 'Locked' : 'Open'} tone={v.status === 'filed' ? 'green' : v.status === 'locked' ? 'blue' : 'neutral'} />
        </HStack>
        <Muted>{v.label} · due {v.due} · {num(v.worksheet.totalMiles)} miles · {num(v.worksheet.totalGallons)} gallons</Muted>
        {v.filedAt ? <Muted>Filed {v.filedAt.slice(0, 10)}{v.amountPaid !== null ? ` · paid ${formatMoney(v.amountPaid)}` : ''}{v.confirmation ? ` · ${v.confirmation}` : ''}. Records kept until {v.keepUntil}.</Muted> : null}
        <Muted style={{ fontStyle: 'italic' }}>{v.disclaimer}</Muted>
      </Card>

      {v.gaps.length ? (
        <>
          <SectionTitle title={v.blocked ? 'Fix before locking' : 'Notes'} />
          <Card style={{ gap: 8 }}>
            {v.gaps.map((g, i) => (
              <HStack key={i} style={{ alignItems: 'flex-start' }}>
                <Pill label={g.level === 'block' ? 'Fix' : g.level === 'warn' ? 'Check' : 'Note'} tone={tone(g.level)} />
                <Body style={{ flex: 1 }}>{g.text}</Body>
              </HStack>
            ))}
          </Card>
        </>
      ) : null}

      {v.worksheet.fuelTypes.map((f) => (
        <View key={f.fuelType} style={{ gap: 8 }}>
          <SectionTitle title={`${f.fuelType[0].toUpperCase()}${f.fuelType.slice(1)} · ${f.mpg ?? '–'} MPG`} />
          <Card style={{ paddingVertical: 0 }}>
            {f.lines.map((l, i) => (
              <Row key={`${l.jurisdiction}-${l.kind}`} last={i === f.lines.length - 1}
                label={`${l.jurisdiction} ${l.kind === 'surcharge' ? 'surcharge' : l.kind === 'non_ifta' ? '(not IFTA)' : ''}`.trim()}
                sub={l.kind === 'non_ifta' ? `${num(l.totalMiles)} mi, total only` : `${num(l.taxableMiles)} taxable mi · ${num(l.taxableGallons)} gal − ${num(l.taxPaidGallons)} paid = ${num(l.netTaxableGallons)} × ${l.rate ?? 0}`}
                value={l.kind === 'non_ifta' ? undefined : l.tax < 0 ? `(${formatMoney(-l.tax)})` : formatMoney(l.tax)} />
            ))}
          </Card>
        </View>
      ))}

      <SectionTitle title="Trucks" />
      <Card style={{ paddingVertical: 0 }}>
        {v.trucks.length ? v.trucks.map((t, i) => (
          <Row key={t.truckId} last={i === v.trucks.length - 1} label={t.unit}
            sub={!t.counted ? 'Not IFTA-qualified: left out' : t.source === 'none' ? (t.routeEstimate ? `No record · about ${num(t.routeEstimate.miles)} route miles on ${t.routeEstimate.loads} loads` : 'No miles recorded') : `${num(t.totalMiles)} mi from ${[...new Set(t.rows.map((r) => r.source))].join(', ')} · ${t.rows.filter((r) => r.source !== 'Adjustment').map((r) => `${r.jurisdiction} ${num(r.totalMiles)}`).join(', ')}`}
            value={wide ? `${num(t.fuelGallons)} gal` : undefined} />
        )) : <Row label="No trucks drove or fueled this quarter" last />}
      </Card>

      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8, flexWrap: 'wrap' }}>
        <Button small variant="secondary" icon="download-outline" title="Worksheet CSV" onPress={() => open('csv')} />
        <Button small variant="secondary" icon="document-outline" title="Worksheet PDF" onPress={() => open('pdf')} />
        <Button small variant="secondary" icon="archive-outline" title="Audit pack (ZIP)" onPress={() => open('pack')} />
      </View>

      {v.status === 'open' ? (
        <Button title={`Lock ${v.label}`} icon="lock-closed-outline" variant="dark" disabled={v.blocked} onPress={() => act(() => getApi().lockIfta(v.quarter), `${v.label} is locked. Later edits can't change these numbers.`)} />
      ) : v.status === 'locked' ? (
        <View style={{ gap: 8 }}>
          {filing ? (
            <Card style={{ gap: 10 }}>
              <Muted>Record what you filed with your base jurisdiction. HaulBook doesn't file or pay for you.</Muted>
              <View style={{ flexDirection: wide ? 'row' : 'column', gap: 12 }}>
                <Field style={{ flex: 1 }} label="Amount paid" prefix="$" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />
                <Field style={{ flex: 1 }} label="Confirmation number" value={conf} onChangeText={setConf} />
              </View>
              <Button title="Mark filed" onPress={() => act(() => getApi().markIftaFiled(v.quarter, { amountPaid: Number(amount) || 0, confirmation: conf.trim() || undefined }), 'Marked filed. Records are kept 4 years.')} />
            </Card>
          ) : <Button title="I filed this return" icon="checkmark-done-outline" onPress={() => setFiling(true)} />}
          <Button small variant="ghost" title="Unlock" onPress={() => act(() => getApi().unlockIfta(v.quarter), 'Unlocked.')} />
        </View>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- fuel inbox and card import

function FuelInbox({ quarter, locked, trucks, wide, onChange }: { quarter: string; locked: boolean; trucks: { id: string; unit: string; active?: boolean }[]; wide: boolean; onChange: () => void }) {
  const [list, setList] = useState<FuelPurchase[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [csv, setCsv] = useState('');
  const [provider, setProvider] = useState('');
  const [imp, setImp] = useState<FuelImportResult | null>(null);
  const load = useCallback(() => getApi().fuelList(quarter).then(setList).catch((e) => setErr(msg(e))), [quarter]);
  useEffect(() => { load(); }, [load]);
  const run = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try { await fn(); await load(); onChange(); } catch (e) { setErr(msg(e)); }
  };
  async function importCsv(preview: boolean) {
    setErr(null);
    try {
      const r = await getApi().importFuelCsv({ csv, provider: provider.trim() || 'card', preview });
      setImp(r);
      if (!preview) { await load(); onChange(); }
    } catch (e) { setErr(msg(e)); }
  }
  const todo = (list ?? []).filter((f) => f.status === 'new');
  const rest = (list ?? []).filter((f) => f.status !== 'new');
  return (
    <>
      {err ? <Banner tone="red" title={err} /> : null}
      <SectionTitle title={`To confirm · ${todo.length}`} />
      {todo.length ? todo.map((f) => <FuelCard key={f.id} f={f} trucks={trucks} locked={locked} wide={wide} run={run} />) : <Muted>Nothing to confirm.</Muted>}

      {!locked ? (
        <>
          <SectionTitle title="Import a fuel card CSV" />
          <Card style={{ gap: 10 }}>
            <Muted>Download the transactions from your fuel card site and upload them. Columns are matched by name; lines already imported are skipped, and a receipt for the same fill is merged.</Muted>
            <Field label="Card company" value={provider} onChangeText={setProvider} placeholder="e.g. AtoB, Mudflap" />
            {Platform.OS === 'web' ? <Button small variant="secondary" icon="document-attach-outline" title="Choose CSV file" onPress={async () => { const t = await pickCsv(); if (t) { setCsv(t); setImp(null); } }} /> : null}
            <Field label={Platform.OS === 'web' ? 'Or paste the CSV' : 'Paste the CSV'} value={csv} onChangeText={(t) => { setCsv(t); setImp(null); }} multiline numberOfLines={4} />
            {imp ? (
              <Muted>
                {imp.saved ? `Imported: ${imp.added} added, ${imp.merged} merged with receipts, ${imp.duplicates} already in.` : `${imp.rows} lines found. Columns: ${Object.entries(imp.mapping).map(([k, h]) => `${k} = ${h}`).join(', ')}.`}
                {imp.problems.length ? ` ${imp.problems.slice(0, 4).join(' ')}` : ''}
              </Muted>
            ) : null}
            <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
              <Button small variant="secondary" title="Preview" disabled={!csv.trim()} onPress={() => importCsv(true)} />
              <Button small title="Import" disabled={!csv.trim()} onPress={() => importCsv(false)} />
            </View>
          </Card>
        </>
      ) : null}

      <SectionTitle title={`This quarter · ${rest.length}`} />
      <Card style={{ paddingVertical: 0 }}>
        {rest.length ? rest.map((f, i) => (
          <Row key={f.id} last={i === rest.length - 1} label={`${f.purchasedAt.slice(0, 10)} · ${f.jurisdiction ?? '?'} · ${f.gallons ?? '?'} gal ${f.fuelType ?? ''}`}
            sub={`${trucks.find((t) => t.id === f.truckId)?.unit ?? 'No truck'} · ${f.source === 'card_csv' ? `card ${f.cardRef ?? ''}` : f.cardRef ? 'receipt + card' : 'receipt'}${f.taxPaid ? '' : ' · no tax-paid evidence'}${f.paidBy === 'driver' ? ' · driver paid' : ''}`}
            right={<Pill label={f.status === 'confirmed' ? 'Confirmed' : 'Rejected'} tone={f.status === 'confirmed' ? 'green' : 'neutral'} />} />
        )) : <Row label="No fuel yet" last />}
      </Card>
    </>
  );
}

function FuelCard({ f, trucks, locked, wide, run }: { f: FuelPurchase; trucks: { id: string; unit: string; active?: boolean }[]; locked: boolean; wide: boolean; run: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [gallons, setGallons] = useState(f.gallons ? String(f.gallons) : '');
  const [state, setState] = useState(f.jurisdiction ?? '');
  const [truckId, setTruckId] = useState(f.truckId ?? '');
  const save = (extra: Record<string, unknown>) => run(() => getApi().reviewFuel(f.id, { gallons: Number(gallons) || null, jurisdiction: state.trim().toUpperCase() || undefined, truckId: truckId || null, ...extra }));
  return (
    <Card style={{ gap: 10 }}>
      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 12 }}>
        {f.receipt.length ? <PaperThumb page={f.receipt[0]} width={wide ? 120 : 90} /> : <Muted>No receipt image ({f.source === 'card_csv' ? 'card line' : 'typed'})</Muted>}
        <View style={{ flex: 1, gap: 8 }}>
          <Muted>{fmtDayTime(f.purchasedAt)}{f.seller ? ` · ${f.seller}` : ''}{f.totalAmount ? ` · ${formatMoney(f.totalAmount)}` : ''} · {f.fuelType ?? 'fuel type?'}{f.paidBy === 'driver' ? ' · driver paid' : ''}</Muted>
          <View style={{ flexDirection: 'row', gap: 12 }}>
            <Field style={{ flex: 1 }} label="Gallons" value={gallons} onChangeText={setGallons} keyboardType="decimal-pad" flagged={f.missing.includes('gallons')} />
            <Field style={{ flex: 1 }} label="State" value={state} onChangeText={(v) => setState(v.toUpperCase().slice(0, 2))} flagged={f.missing.includes('state')} />
          </View>
          <Chips<string> value={truckId} onChange={setTruckId} options={trucks.filter((t) => t.active !== false).map((t) => ({ value: t.id, label: t.unit }))} />
          {f.missing.length ? <Muted>Missing: {f.missing.join(', ')}</Muted> : null}
        </View>
      </View>
      {!locked ? (
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
          <Button small title="Confirm" onPress={() => save({ status: 'confirmed' })} />
          <Button small variant="secondary" title={f.taxPaid ? 'No tax-paid evidence' : 'Tax paid'} onPress={() => save({ taxPaid: !f.taxPaid })} />
          <Button small variant="danger" title="Reject" onPress={() => run(() => getApi().reviewFuel(f.id, { status: 'rejected' }))} />
        </View>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------- miles: trip sheets and adjustments

function Miles({ v, locked, trucks, wide, act }: { v: IftaQuarter; locked: boolean; trucks: { id: string; unit: string; active?: boolean }[]; wide: boolean; act: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const [sheets, setSheets] = useState<IftaTripSheet[]>([]);
  const [truckId, setTruckId] = useState('');
  const [startedOn, setStartedOn] = useState(v.from);
  const [endedOn, setEndedOn] = useState(v.from);
  const [startOdo, setStartOdo] = useState('');
  const [startJ, setStartJ] = useState('');
  const [lines, setLines] = useState<{ odometer: string; into: string }[]>([]);
  const [endOdo, setEndOdo] = useState('');
  const [adj, setAdj] = useState({ jurisdiction: '', miles: '', note: '' });
  const load = useCallback(() => getApi().iftaTripSheets(v.quarter).then(setSheets).catch(() => setSheets([])), [v.quarter]);
  useEffect(() => { load(); }, [load, v]);
  const unit = (id: string) => trucks.find((t) => t.id === id)?.unit ?? '?';
  const active = trucks.filter((t) => t.active !== false);
  return (
    <>
      <Muted>Miles come from the truck's ELD when it's connected. Trucks without one need trip sheets: the odometer at the start, at each state line and at the end.</Muted>
      <SectionTitle title={`Trip sheets · ${sheets.length}`} />
      <Card style={{ paddingVertical: 0 }}>
        {sheets.length ? sheets.map((s, i) => (
          <Row key={s.id} last={i === sheets.length - 1} label={`${unit(s.truckId)} · ${s.startedOn}${s.endedOn !== s.startedOn ? ` to ${s.endedOn}` : ''}`}
            sub={s.legs.map((l) => `${l.jurisdiction} ${num(l.miles)}`).join(' · ')}
            right={!locked ? <Button small variant="ghost" title="Delete" onPress={() => act(async () => { await getApi().deleteTripSheet(s.id); await load(); })} /> : undefined} />
        )) : <Row label="No trip sheets this quarter" last />}
      </Card>
      {!locked ? (
        <Card style={{ gap: 10 }}>
          <Body style={{ fontWeight: '700' }}>Add a trip sheet</Body>
          <Chips<string> value={truckId} onChange={setTruckId} options={active.map((t) => ({ value: t.id, label: t.unit }))} />
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 12 }}>
            <Field style={{ flex: 1 }} label="Start date" value={startedOn} onChangeText={setStartedOn} placeholder="YYYY-MM-DD" />
            <Field style={{ flex: 1 }} label="End date" value={endedOn} onChangeText={setEndedOn} placeholder="YYYY-MM-DD" />
          </View>
          <View style={{ flexDirection: 'row', gap: 12 }}>
            <Field style={{ flex: 2 }} label="Start odometer" value={startOdo} onChangeText={setStartOdo} keyboardType="number-pad" />
            <Field style={{ flex: 1 }} label="Start state" value={startJ} onChangeText={(x) => setStartJ(x.toUpperCase().slice(0, 2))} />
          </View>
          {lines.map((l, i) => (
            <View key={i} style={{ flexDirection: 'row', gap: 12 }}>
              <Field style={{ flex: 2 }} label={`State line ${i + 1}: odometer`} value={l.odometer} keyboardType="number-pad" onChangeText={(x) => setLines(lines.map((y, j) => (j === i ? { ...y, odometer: x } : y)))} />
              <Field style={{ flex: 1 }} label="Into" value={l.into} onChangeText={(x) => setLines(lines.map((y, j) => (j === i ? { ...y, into: x.toUpperCase().slice(0, 2) } : y)))} />
            </View>
          ))}
          <Button small variant="ghost" icon="add" title="Add a state line" onPress={() => setLines([...lines, { odometer: '', into: '' }])} />
          <Field label="End odometer" value={endOdo} onChangeText={setEndOdo} keyboardType="number-pad" />
          <Button title="Save trip sheet" disabled={!truckId || !startOdo || !endOdo || !startJ} onPress={() => act(async () => {
            await getApi().addTripSheet({ truckId, startedOn, endedOn, startOdometer: Number(startOdo), startJurisdiction: startJ, crossings: lines.filter((l) => l.odometer && l.into).map((l) => ({ odometer: Number(l.odometer), into: l.into })), endOdometer: Number(endOdo) });
            setStartOdo(endOdo); setEndOdo(''); setLines([]); await load();
          }, 'Trip sheet saved.')} />
        </Card>
      ) : null}

      <SectionTitle title="Adjustments" />
      <Muted>Change a truck's miles with a reason. The ELD rows and trip sheets stay as they were; auditors see both.</Muted>
      <Card style={{ paddingVertical: 0 }}>
        {v.trucks.flatMap((t) => t.rows.filter((r) => r.source === 'Adjustment').map((r) => ({ t, r }))).map(({ t, r }, i, all) => (
          <Row key={r.refs[0]} last={i === all.length - 1} label={`${t.unit} · ${r.jurisdiction} ${r.totalMiles > 0 ? '+' : ''}${num(r.totalMiles)} mi`} sub={r.note}
            right={!locked ? <Button small variant="ghost" title="Delete" onPress={() => act(() => getApi().deleteIftaAdjustment(r.refs[0]))} /> : undefined} />
        ))}
        {!v.trucks.some((t) => t.rows.some((r) => r.source === 'Adjustment')) ? <Row label="None" last /> : null}
      </Card>
      {!locked ? (
        <Card style={{ gap: 10 }}>
          <Chips<string> value={truckId} onChange={setTruckId} options={active.map((t) => ({ value: t.id, label: t.unit }))} />
          <View style={{ flexDirection: 'row', gap: 12 }}>
            <Field style={{ flex: 1 }} label="State" value={adj.jurisdiction} onChangeText={(x) => setAdj({ ...adj, jurisdiction: x.toUpperCase().slice(0, 2) })} />
            <Field style={{ flex: 1 }} label="Miles (− to remove)" value={adj.miles} onChangeText={(x) => setAdj({ ...adj, miles: x })} keyboardType="numbers-and-punctuation" />
          </View>
          <Field label="Why" value={adj.note} onChangeText={(x) => setAdj({ ...adj, note: x })} placeholder="e.g. Odometer 12 mi over GPS between fuel stops" />
          <Button small title="Add adjustment" disabled={!truckId || !adj.jurisdiction || !Number(adj.miles) || adj.note.trim().length < 3}
            onPress={() => act(async () => { await getApi().addIftaAdjustment(v.quarter, { truckId, jurisdiction: adj.jurisdiction, miles: Number(adj.miles), note: adj.note }); setAdj({ jurisdiction: '', miles: '', note: '' }); }, 'Adjustment saved.')} />
        </Card>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- rates

function Rates({ v, locked, act }: { v: IftaQuarter; locked: boolean; act: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const [csv, setCsv] = useState('');
  const [prev, setPrev] = useState<IftaRatesPreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  async function preview() {
    setErr(null);
    try { setPrev(await getApi().uploadIftaRates(v.quarter, csv, false)); } catch (e) { setErr(msg(e)); setPrev(null); }
  }
  return (
    <>
      <Card style={{ gap: 6 }}>
        <Body style={{ fontWeight: '700' }}>{v.rates.source === 'upload' ? `Your upload (${v.rates.count} rates)` : v.rates.source === 'bundled' ? `HaulBook's ${v.label} rate file (${v.rates.count} rates)` : `No rates for ${v.label} yet`}</Body>
        {v.rates.note ? <Muted>{v.rates.note}</Muted> : null}
        <Muted>Rates come from the IFTA tax matrix (iftach.org). Never typed by hand.</Muted>
      </Card>
      {!locked ? (
        <Card style={{ gap: 10 }}>
          <Body style={{ fontWeight: '700' }}>Upload the {v.label} matrix</Body>
          <Muted>A CSV with a jurisdiction column and a column per fuel type (diesel, gasoline…), or jurisdiction, fuel type and rate. Surcharge rows: "KY*" or a surcharge column.</Muted>
          {Platform.OS === 'web' ? <Button small variant="secondary" icon="document-attach-outline" title="Choose CSV file" onPress={async () => { const t = await pickCsv(); if (t) { setCsv(t); setPrev(null); } }} /> : null}
          <Field label="Or paste it" value={csv} onChangeText={(t) => { setCsv(t); setPrev(null); }} multiline numberOfLines={4} />
          {prev ? (
            <Muted>{prev.rates.length} rates for {prev.jurisdictions} jurisdictions ({prev.fuels.join(', ')}). Surcharges: {prev.surcharges.join(', ') || 'none'}.{prev.problems.length ? ` Problems: ${prev.problems.slice(0, 5).join(' ')}` : ''}</Muted>
          ) : null}
          {err ? <Banner tone="red" title={err} /> : null}
          <HStack>
            <Button small variant="secondary" title="Check" disabled={!csv.trim()} onPress={preview} />
            <Button small title="Use these rates" disabled={!prev?.rates.length} onPress={() => act(() => getApi().uploadIftaRates(v.quarter, csv, true, `Uploaded matrix for ${v.label}`), 'Rates saved.')} />
          </HStack>
        </Card>
      ) : null}
    </>
  );
}
