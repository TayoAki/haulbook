// Routes (office): daily multi-drop. Pick a day, the stops (that day's local loads and/or a CSV of addresses with
// windows) and the trucks → Optimize → a route per truck with a map → Create loads (drivers get the usual push).
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Image, Linking, Platform, View } from 'react-native';
import { isTrackOffice } from '../api/track';
import { hm, routingApi, usd, type CsvStop, type DayView, type PlanRoute, type RoutePlan, type RoutingSettings } from '../api/routing';
import { Banner, Body, Button, Card, Field, H3, HStack, Muted, Pill, Screen, SectionTitle, useWide } from '../components/ui';
import { fmtDay, fmtTime } from '../lib/format';
import { CheckRow } from '../components/routing';
import { fmtDrive, legMinutes, planDiff, windowMissMin } from '../lib/summaries';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';

const dayStr = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (day: string, n: number) => { const d = new Date(`${day}T12:00:00`); d.setDate(d.getDate() + n); return dayStr(d); };
const msg = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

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

export default function Routes() {
  const { session, refresh, data } = useStore();
  const wide = useWide();
  // Track plan: routes from addresses only; turning them into loads needs Fleet. Track exports the routes instead.
  const track = isTrackOffice(data.plan);
  const api = routingApi(session);
  const [day, setDay] = useState(() => addDays(dayStr(new Date()), 1));
  const [view, setView] = useState<DayView | null>(null);
  const [loadIds, setLoadIds] = useState<string[]>([]);
  const [truckIds, setTruckIds] = useState<string[]>([]);
  const [csv, setCsv] = useState({ name: '', text: '' });
  const [csvStops, setCsvStops] = useState<CsvStop[]>([]);
  const [csvProblems, setCsvProblems] = useState<string[]>([]);
  const [plan, setPlan] = useState<RoutePlan | null>(null);
  // Mobbin MD §10 (komoot undo/redo): keep the plan before "Optimize again" so the dispatcher can compare and go back.
  const [prevPlan, setPrevPlan] = useState<RoutePlan | null>(null);
  const [rates, setRates] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  const goTo = (d: string) => { setView(null); setPlan(null); setPrevPlan(null); setErr(null); setDone(null); setDay(d); };
  useEffect(() => {
    if (!session) return;
    api.day(day).then((v) => {
      setView(v);
      setLoadIds(v.candidates.filter((c) => c.local && !c.driverName && c.placed).map((c) => c.loadId));
      setTruckIds(v.trucks.filter((t) => t.ready).map((t) => t.id));
    }).catch((e) => setErr(msg(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [day, reload, session?.token]);

  async function checkCsv(text: string) {
    if (!text.trim()) { setCsvStops([]); setCsvProblems([]); return; }
    try { const r = await api.checkCsv(text); setCsvStops(r.stops); setCsvProblems(r.problems); } catch (e) { setErr(msg(e)); }
  }
  async function optimize() {
    setBusy('plan'); setErr(null); setDone(null);
    try { const next = await api.plan({ day, loadIds, stops: csvStops, truckIds }); setPrevPlan(plan && !plan.committedAt ? plan : null); setPlan(next); } catch (e) { setErr(msg(e)); }
    setBusy(null);
  }
  async function createLoads() {
    if (!plan) return;
    setBusy('commit'); setErr(null);
    try {
      const r = await api.commit(plan.id, plan.routes.filter((x) => x.stops.length).map((x) => ({ truckId: x.truckId, rate: Number(rates[x.truckId]) || undefined })));
      setDone(`${r.created.length} load${r.created.length === 1 ? '' : 's'} booked, ${r.assigned.length} assigned. Drivers were notified.${r.failed.length ? ` Not done: ${r.failed.map((f) => f.error).join(' ')}` : ''}`);
      setPlan({ ...plan, committedAt: new Date().toISOString() });
      await refresh();
    } catch (e) { setErr(msg(e)); }
    setBusy(null);
  }
  async function exportPlan(kind: 'csv' | 'print') {
    if (!plan) return;
    setBusy(kind); setErr(null);
    try { const r = await api.exportPlan(plan.id); await Linking.openURL(kind === 'csv' ? r.csvUrl : r.printUrl); } catch (e) { setErr(msg(e)); }
    setBusy(null);
  }
  const toggle = (list: string[], set: (v: string[]) => void, id: string) => set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  const stopCount = loadIds.length + csvStops.length;

  return (
    <Screen maxWidth={wide ? 1200 : 760}>
      <HStack style={{ justifyContent: 'space-between' }}>
        <Button small variant="ghost" title="Day before" icon="chevron-back" onPress={() => goTo(addDays(day, -1))} />
        <Body style={{ fontWeight: '800' }}>{fmtDay(`${day}T12:00:00`)}</Body>
        <Button small variant="ghost" title="Next day" onPress={() => goTo(addDays(day, 1))} />
      </HStack>
      {err ? <Banner tone="red" title={err} /> : null}
      {!view && !err ? <Muted>Loading the day…</Muted> : null}

      {view ? (
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 16, alignItems: 'flex-start' }}>
          <View style={{ gap: 10, width: wide ? 380 : '100%' }}>
            <SectionTitle title={`Stops (${stopCount})`} />
            {track ? (
              <Card><Muted>Track plans routes from addresses. Upgrade to Fleet to plan booked loads and turn routes into loads.</Muted></Card>
            ) : <Card style={{ gap: 8 }}>
              <Muted>Booked loads picking up this day. Local ones are picked.</Muted>
              {view.candidates.length ? view.candidates.map((c) => (
                <View key={c.loadId} style={{ gap: 2 }}>
                  <CheckRow checked={loadIds.includes(c.loadId)} onPress={() => toggle(loadIds, setLoadIds, c.loadId)} label={`#${c.loadNumber} ${c.pickupCity} → ${c.deliveryCity}`} />
                  <Muted style={{ marginLeft: 32 }}>{fmtTime(c.pickupAt)}–{fmtTime(c.deliveryAt)}{c.miles ? ` · ${c.miles} mi` : ''}{c.local ? '' : ' · long haul'}{c.driverName ? ` · ${c.driverName}` : ''}{c.placed ? '' : ' · not on the map'}</Muted>
                </View>
              )) : <Muted>No booked loads this day.</Muted>}
            </Card>}
            <Card style={{ gap: 8 }}>
              <Body style={{ fontWeight: '700' }}>Add addresses (CSV)</Body>
              <Muted>Columns: address (needed), name, from, to (times like 08:00), pallets, weight, service (minutes), rate.</Muted>
              {Platform.OS === 'web' ? <Button small variant="secondary" icon="document-attach-outline" title={csv.name || 'Choose CSV file'} style={{ alignSelf: 'flex-start' }} onPress={async () => { const f = await pickCsv(); if (f) { setCsv(f); checkCsv(f.text); } }} /> : null}
              <Field label={Platform.OS === 'web' ? 'Or paste the CSV' : 'Paste the CSV'} value={csv.text} onChangeText={(t) => setCsv({ name: '', text: t })} onBlur={() => checkCsv(csv.text)} multiline numberOfLines={4} />
              {csvStops.length ? <Muted>{csvStops.length} addresses ready.</Muted> : null}
              {csvProblems.map((p) => <Muted key={p} style={{ color: colors.red }}>{p}</Muted>)}
            </Card>
            <SectionTitle title={`Trucks (${truckIds.length})`} />
            <Card style={{ gap: 8 }}>
              {view.trucks.length ? view.trucks.map((t) => (
                <View key={t.id} style={{ gap: 2 }}>
                  <CheckRow checked={truckIds.includes(t.id)} onPress={() => t.ready && toggle(truckIds, setTruckIds, t.id)} label={`${t.unit}${t.driverName ? ` · ${t.driverName}` : ''}`} />
                  <Muted style={{ marginLeft: 32 }}>
                    {t.ready ? `Starts: ${t.start?.label}` : t.why}{t.capacityPallets ? ` · ${t.capacityPallets} pallets` : ''}{t.capacityLbs ? ` · ${t.capacityLbs.toLocaleString()} lbs` : ''}{t.driveMinLeft !== null ? ` · ${hm(t.driveMinLeft)} driving left` : ''}
                  </Muted>
                </View>
              )) : <Muted>No trucks yet. Add them in Settings → Trucks.</Muted>}
            </Card>
            <Muted>Day {view.settings.shiftStart}–{view.settings.shiftEnd}, {view.settings.serviceMin} min per stop{view.settings.returnToYard && view.settings.yardAddress ? ', back to the yard' : ''}.</Muted>
            <Button title="Optimize" icon="git-network-outline" loading={busy === 'plan'} disabled={!stopCount || !truckIds.length} onPress={optimize} />
          </View>

          <View style={{ gap: 10, flex: wide ? 1 : undefined, width: wide ? undefined : '100%' }}>
            {plan && prevPlan && !plan.committedAt ? (
              <Card style={{ gap: 6, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' }}>
                <Body style={{ flex: 1, fontWeight: '700' }}>{planDiff(prevPlan.totals, plan.totals)}</Body>
                <Button small variant="secondary" icon="arrow-undo-outline" title="Use the previous plan" onPress={() => { setPlan(prevPlan); setPrevPlan(plan); }} />
              </Card>
            ) : null}
            {plan ? <PlanView plan={plan} wide={wide} rates={rates} setRates={setRates} track={track} /> : (
              <Card><Muted>Pick stops and trucks, then Optimize. Each truck gets a route that keeps time windows, truck capacity, the end of the day and the driver's hours.</Muted></Card>
            )}
            {plan ? (
              <HStack gap={8} style={{ flexWrap: 'wrap' }}>
                <Button small variant="secondary" icon="download-outline" title="Export CSV" loading={busy === 'csv'} disabled={!plan.routes.some((r) => r.stops.length)} onPress={() => exportPlan('csv')} />
                <Button small variant="secondary" icon="print-outline" title="Printable list per truck" loading={busy === 'print'} disabled={!plan.routes.some((r) => r.stops.length)} onPress={() => exportPlan('print')} />
              </HStack>
            ) : null}
            {plan && track ? (
              <View style={{ gap: 8 }}>
                <Banner tone="amber" icon="arrow-up-circle-outline" title="Upgrade to Fleet to turn routes into loads" action="See plans" onAction={() => router.push('/plan')} />
                <Button variant="secondary" title="Optimize again" onPress={optimize} />
              </View>
            ) : plan ? (
              plan.committedAt ? (
                <Banner tone="green" icon="checkmark-circle" title={done ?? 'Loads were created from this plan.'} action="Open Dispatch" onAction={() => router.push('/dispatch')} />
              ) : (
                <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
                  <Button title="Create loads and assign drivers" icon="checkmark" loading={busy === 'commit'} disabled={!plan.routes.some((r) => r.stops.length)} onPress={createLoads} />
                  <Button variant="secondary" title="Optimize again" onPress={optimize} />
                </View>
              )
            ) : null}
          </View>
        </View>
      ) : null}
      {view ? <RoutingSettingsCard initial={view.settings} onSaved={() => setReload(reload + 1)} /> : null}
    </Screen>
  );
}

/** Fuel economy, fuel price, driver cost, how much slower a cheaper route may be, the day and the yard. */
function RoutingSettingsCard({ initial, onSaved }: { initial: RoutingSettings; onSaved: () => void }) {
  const { session } = useStore();
  const wide = useWide();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState(() => ({
    mpg: String(initial.mpg), fuelPrice: String(initial.fuelPrice), driverCostPerHour: String(initial.driverCostPerHour), timeTolerancePct: String(initial.timeTolerancePct),
    serviceMin: String(initial.serviceMin), shiftStart: initial.shiftStart, shiftEnd: initial.shiftEnd, yardAddress: initial.yardAddress,
  }));
  const [hard, setHard] = useState(initial.hosMode === 'hard');
  const [back, setBack] = useState(initial.returnToYard);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (v: string) => setF({ ...f, [k]: v });
  async function save() {
    setBusy(true); setNote(null);
    try {
      await routingApi(session).saveSettings({
        mpg: Number(f.mpg), fuelPrice: Number(f.fuelPrice), driverCostPerHour: Number(f.driverCostPerHour), timeTolerancePct: Number(f.timeTolerancePct),
        serviceMin: Number(f.serviceMin), shiftStart: f.shiftStart, shiftEnd: f.shiftEnd, yardAddress: f.yardAddress, hosMode: hard ? 'hard' : 'soft', returnToYard: back,
      });
      setNote({ ok: true, text: 'Saved.' });
      onSaved();
    } catch (e) { setNote({ ok: false, text: msg(e) }); }
    setBusy(false);
  }
  const row = { flexDirection: wide ? 'row' : 'column', gap: 8 } as const;
  return (
    <>
      <SectionTitle title="Routing settings" action={open ? 'Hide' : 'Change'} onAction={() => setOpen(!open)} />
      {open ? (
        <Card style={{ gap: 8 }}>
          <View style={row}>
            <Field style={{ flex: 1 }} label="Miles per gallon" value={f.mpg} onChangeText={set('mpg')} keyboardType="decimal-pad" hint="When the truck has none" />
            <Field style={{ flex: 1 }} label="Fuel price" prefix="$" value={f.fuelPrice} onChangeText={set('fuelPrice')} keyboardType="decimal-pad" hint="Used only without fuel purchases in the last 30 days" />
          </View>
          <View style={row}>
            <Field style={{ flex: 1 }} label="Driver cost per hour" prefix="$" value={f.driverCostPerHour} onChangeText={set('driverCostPerHour')} keyboardType="decimal-pad" hint="0 = leave out" />
            <Field style={{ flex: 1 }} label="Cheaper route may be slower by" suffix="%" value={f.timeTolerancePct} onChangeText={set('timeTolerancePct')} keyboardType="number-pad" />
          </View>
          <View style={row}>
            <Field style={{ flex: 1 }} label="Day starts" value={f.shiftStart} onChangeText={set('shiftStart')} placeholder="07:00" />
            <Field style={{ flex: 1 }} label="Day ends" value={f.shiftEnd} onChangeText={set('shiftEnd')} placeholder="19:00" />
            <Field style={{ flex: 1 }} label="Minutes per stop" value={f.serviceMin} onChangeText={set('serviceMin')} keyboardType="number-pad" />
          </View>
          <Field label="Yard address" value={f.yardAddress} onChangeText={set('yardAddress')} placeholder="Street, city, state" hint="Trucks without a known position start here" />
          <CheckRow checked={back} onPress={() => setBack(!back)} label="Trucks come back to the yard at the end of the day" />
          <CheckRow checked={hard} onPress={() => setHard(!hard)} label="Never plan past the driver's hours (otherwise a warning)" />
          {note ? <Muted style={{ color: note.ok ? colors.green : colors.red }}>{note.text}</Muted> : null}
          <Button small title="Save" loading={busy} onPress={save} style={{ alignSelf: 'flex-start' }} />
        </Card>
      ) : null}
    </>
  );
}

function PlanView({ plan, wide, rates, setRates, track }: { plan: RoutePlan; wide: boolean; rates: Record<string, string>; setRates: (r: Record<string, string>) => void; track: boolean }) {
  const used = plan.routes.filter((r) => r.stops.length);
  return (
    <>
      <Card style={{ gap: 8 }}>
        <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <H3>{used.length} route{used.length === 1 ? '' : 's'} · {plan.totals.stops} stops</H3>
          <Muted>{plan.totals.miles.toLocaleString()} mi · {hm(plan.totals.driveMin)} driving · fuel {usd(plan.totals.cost)}</Muted>
        </HStack>
        <Image source={{ uri: plan.mapUrl }} accessibilityLabel="Map of all routes" style={{ width: '100%', aspectRatio: 600 / 400, borderRadius: radius.md, backgroundColor: colors.line }} resizeMode="cover" />
        {plan.source === 'estimate' ? <Muted>{plan.note ?? 'Times are straight-line estimates.'}</Muted> : <Muted>HERE truck times · planned in {plan.searchMs} ms</Muted>}
      </Card>
      {plan.unassigned.length ? (
        <Banner tone="amber" title={`${plan.unassigned.length} stop${plan.unassigned.length === 1 ? '' : 's'} didn't fit`} body={plan.unassigned.map((u) => `${u.label}: ${u.text}`).join('\n')} />
      ) : null}
      <View style={{ flexDirection: wide ? 'row' : 'column', flexWrap: 'wrap', gap: 10 }}>
        {used.map((r) => <RouteCard key={r.truckId} r={r} wide={wide} rate={rates[r.truckId] ?? ''} setRate={(v) => setRates({ ...rates, [r.truckId]: v })} committed={!!plan.committedAt || track} />)}
      </View>
      {plan.routes.filter((r) => !r.stops.length).map((r) => <Muted key={r.truckId}>{r.unit}: no stops.</Muted>)}
    </>
  );
}

function RouteCard({ r, wide, rate, setRate, committed }: { r: PlanRoute; wide: boolean; rate: string; setRate: (v: string) => void; committed: boolean }) {
  const csv = r.stops.some((s) => s.source === 'csv');
  const csvRate = r.stops.reduce((a, s) => a + (s.csv?.rate ?? 0), 0);
  const legs = legMinutes(r.stops, r.startAt);
  return (
    <Card style={{ gap: 8, width: wide ? '49%' : '100%', borderLeftWidth: 4, borderLeftColor: `#${r.color}` }}>
      <HStack style={{ justifyContent: 'space-between' }}>
        <Body style={{ fontWeight: '800' }}>{r.unit}{r.driverName ? ` · ${r.driverName}` : ''}</Body>
        {r.hoursOverMin ? <Pill tone="red" label={`${hm(r.hoursOverMin)} over hours`} /> : <Pill tone="green" label={`${fmtTime(r.startAt)}–${fmtTime(r.endAt)}`} />}
      </HStack>
      <Muted>{r.stops.length} stops · {r.miles} mi · {hm(r.driveMin)} driving{r.waitMin ? ` · ${hm(r.waitMin)} waiting` : ''} · fuel {usd(r.fuel)}{r.load.pallets ? ` · ${r.load.pallets}${r.capacity.pallets ? `/${r.capacity.pallets}` : ''} pallets` : ''}</Muted>
      <Muted>Start: {r.start?.label ?? '—'}{r.returnsToYard ? ' · back to the yard' : ''}</Muted>
      {r.stops.map((s, i) => (
        <View key={`${s.ref}-${s.kind}`} style={{ gap: 4 }}>
        {legs[i] ? <Muted style={{ marginLeft: 6, fontSize: 12 }}>{`↓ ${fmtDrive(legs[i])} drive`}</Muted> : null}
        <HStack gap={10} style={{ alignItems: 'flex-start' }}>
          <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: `#${r.color}`, alignItems: 'center', justifyContent: 'center' }}>
            <Body style={{ color: '#fff', fontWeight: '800', fontSize: 11 }}>{i + 1}</Body>
          </View>
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '600' }} numberOfLines={1}>{s.source === 'csv' ? s.csv?.name ?? s.label : s.label}</Body>
            <Muted numberOfLines={1}>
              {fmtTime(s.startAt)}{s.startAt > s.eta ? ' (early, waits)' : ''}{s.windowStart || s.windowEnd ? ` · window ${s.windowStart ? fmtTime(s.windowStart) : ''}–${s.windowEnd ? fmtTime(s.windowEnd) : ''}` : ''}{s.source === 'csv' ? ` · ${s.address ?? s.city}` : ` · ${s.city}`}
            </Muted>
            {windowMissMin(s) ? <Pill tone="red" label={`Misses window by ${fmtDrive(windowMissMin(s))}`} /> : null}
          </View>
        </HStack>
        </View>
      ))}
      {csv && !committed ? <Field label="Rate for this route" prefix="$" value={rate} onChangeText={setRate} keyboardType="decimal-pad" placeholder={csvRate ? String(csvRate) : 'Needed'} /> : null}
    </Card>
  );
}
