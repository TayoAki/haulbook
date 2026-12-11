// Truck miles UI pieces: the Book a load panel and the load detail card.
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { getApi, type MilesQuoteInput } from '../api';
import { milesSourceLabel, milesText, perMile } from '../lib/miles';
import { milesMismatch, rpm } from '../lib/rpm';
import { colors } from '../theme';
import type { Accessorial, Equipment, Load, MileageQuote, Settings } from '../types';
import { EQUIPMENT_OPTIONS } from '../lib/equipment';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Toggle } from './ui';
import { RouteCostLine } from './routing';

/** Book a load: asks the server for truck miles, empty miles and RPM as the form changes (debounced; cached on the server). */
export function useMilesQuote(input: MilesQuoteInput | null) {
  const [quote, setQuote] = useState<MileageQuote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = input ? JSON.stringify(input) : '';
  const seq = useRef(0);
  useEffect(() => {
    if (!input) return;
    const n = ++seq.current;
    const t = setTimeout(async () => {
      setBusy(true);
      try {
        const q = await getApi().quoteMiles(input);
        if (n === seq.current) { setQuote(q); setError(null); }
      } catch (e) {
        if (n === seq.current) setError(e instanceof Error ? e.message : 'Could not work out miles');
      } finally {
        if (n === seq.current) setBusy(false);
      }
    }, 450);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  // No cities yet: nothing to show (an older answer is ignored).
  return input ? { quote, busy, error } : { quote: null, busy: false, error: null };
}

/** "512 loaded · 64 empty · $3.42/mi loaded · $3.04/mi all-in" */
export function MilesLine({ miles, empty, loaded, allIn }: { miles?: number | null; empty?: number | null; loaded?: number | null; allIn?: number | null }) {
  const parts = [miles ? `${miles.toLocaleString()} loaded` : null, empty !== null && empty !== undefined ? `${empty.toLocaleString()} empty` : null, loaded ? `${perMile(loaded)} loaded` : null, allIn ? `${perMile(allIn)} all-in` : null].filter(Boolean);
  return <Body style={{ fontWeight: '700' }}>{parts.length ? parts.join(' · ') : '—'}</Body>;
}

/** Book a load: the miles panel under the rate. */
export function BookMilesPanel({ quote, busy, error, agreed, agreedLabel, choice, onChoice }: {
  quote: MileageQuote | null; busy: boolean; error: string | null;
  agreed?: number; agreedLabel: string; choice: 'agreed' | 'route'; onChoice: (c: 'agreed' | 'route') => void;
}) {
  if (!quote && !busy && !error) return null;
  const routed = quote?.routedMiles ?? null;
  return (
    <Card style={{ gap: 8 }}>
      <HStack gap={8}>
        {busy ? <ActivityIndicator color={colors.accent} /> : null}
        <View style={{ flex: 1 }}>
          <MilesLine miles={quote?.miles} empty={quote?.deadheadMiles} loaded={quote?.rpm.loaded} allIn={quote?.rpm.allIn} />
          {quote?.deadheadFrom ? <Muted>Empty from {quote.deadheadFrom}</Muted> : quote?.deadheadNote ? <Muted>{quote.deadheadNote}</Muted> : null}
          {quote && !quote.autoMiles ? <Muted>Truck miles are off. RPM uses the miles you type.</Muted> : null}
        </View>
      </HStack>
      {agreed && routed ? (
        <Chips<'agreed' | 'route'>
          value={choice}
          onChange={onChoice}
          options={[
            { value: 'agreed', label: `${agreedLabel} ${agreed.toLocaleString()} mi` },
            { value: 'route', label: `Truck route ${routed.toLocaleString()} mi` },
          ]}
        />
      ) : null}
      {(quote?.warnings ?? []).map((w) => <Banner key={w} tone="amber" title={w} />)}
      {error ? <Muted style={{ color: colors.red }}>{error}</Muted> : null}
    </Card>
  );
}

/** Load detail: miles, where they came from, empty miles, RPM, warnings and "Retry miles". */
export function LoadMilesCard({ load, extras, autoMiles, onChanged }: { load: Load; extras: Accessorial[]; autoMiles: boolean; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [typed, setTyped] = useState('');
  const r = rpm(load, extras);
  const agreedLabel = load.milesSource === 'typed' ? 'Typed miles' : 'Rate con';
  const mismatch = load.milesSource === 'typed' || load.milesSource === 'rate_con' ? milesMismatch(load.miles, load.routedMiles, agreedLabel) : null;
  const run = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    setMsg(null);
    try { await fn(); await onChanged(); } catch (e) { setMsg(e instanceof Error ? e.message : 'Could not update miles'); } finally { setBusy(null); }
  };
  const fixed = load.milesLocked && load.milesSource !== 'typed';
  return (
    <Card style={{ gap: 6 }}>
      <MilesLine miles={load.miles} empty={load.deadheadMiles} loaded={r.loaded} allIn={r.allIn} />
      {load.milesSource ? <Muted>Miles: {milesSourceLabel(load)}{load.milesLocked ? ' · fixed' : ''}</Muted> : null}
      {load.routedMiles && load.milesSource !== 'here' && load.milesSource !== 'fake' ? <Muted>Truck route: {milesText(load.routedMiles)}</Muted> : null}
      {load.deadheadFrom ? <Muted>Empty from {load.deadheadFrom}</Muted> : !load.driverId && autoMiles ? <Muted>Assign a driver to see empty miles.</Muted> : null}
      {r.tonu ? <Muted>TONU: left out of RPM.</Muted> : null}
      {mismatch ? <Banner tone="amber" title={mismatch} /> : null}
      {load.milesNote ? <Banner tone="amber" title={load.milesNote} action={autoMiles ? 'Retry miles' : undefined} onAction={() => run('retry', () => getApi().retryMiles(load.id))} /> : null}
      {load.routedMiles && (load.milesSource === 'rate_con' || load.milesSource === 'typed') ? (
        <Button small variant="secondary" title={`Use truck route (${load.routedMiles} mi)`} loading={busy === 'route'} onPress={() => run('route', () => getApi().updateLoad(load.id, { milesSource: 'here' }))} style={{ alignSelf: 'flex-start' }} />
      ) : null}
      {load.rateConMiles && load.milesSource !== 'rate_con' ? (
        <Button small variant="secondary" title={`Use rate con (${load.rateConMiles} mi)`} loading={busy === 'rc'} onPress={() => run('rc', () => getApi().updateLoad(load.id, { milesSource: 'rate_con' }))} style={{ alignSelf: 'flex-start' }} />
      ) : null}
      {editing ? (
        <HStack gap={8} style={{ alignItems: 'flex-end' }}>
          <Field style={{ flex: 1 }} label="Miles" value={typed} onChangeText={setTyped} keyboardType="number-pad" placeholder={autoMiles ? 'Blank = truck route' : ''} />
          <Button small title="Save" loading={busy === 'type'} onPress={() => run('type', async () => { await getApi().updateLoad(load.id, { miles: (typed.trim() ? Number(typed.replace(/\D/g, '')) : null) as number }); setEditing(false); })} style={{ marginBottom: 4 }} />
        </HStack>
      ) : !fixed ? (
        <Button small variant="secondary" title={load.miles ? 'Change miles' : 'Type miles'} icon="create-outline" onPress={() => { setTyped(load.miles ? String(load.miles) : ''); setEditing(true); }} style={{ alignSelf: 'flex-start' }} />
      ) : null}
      {msg ? <Muted style={{ color: colors.red }}>{msg}</Muted> : null}
      <RouteCostLine load={load} />
    </Card>
  );
}

export const HAZMAT_OPTIONS = [
  { value: '', label: 'None' }, { value: 'flammable', label: 'Flammable' }, { value: 'explosive', label: 'Explosive' }, { value: 'gas', label: 'Gas' },
  { value: 'corrosive', label: 'Corrosive' }, { value: 'poison', label: 'Poison' }, { value: 'radioactive', label: 'Radioactive' }, { value: 'other', label: 'Other' },
];
export const cmToFtIn = (cm: number) => { const inches = Math.round(cm / 2.54); return { ft: String(Math.floor(inches / 12)), in: String(inches % 12) }; };

/** Settings: truck miles on/off and the default truck routes are planned for (height, weight, hazmat). */
export function TruckMilesSettings({ settings, wide, save }: { settings: Settings; wide: boolean; save: (patch: Partial<Settings>) => Promise<void> }) {
  const p = settings.truckProfile ?? { heightCm: 411, grossWeightKg: 36287, axleCount: 5, hazmat: '' };
  const defaults = new Set(settings.truckProfileDefaults ?? []);
  const h0 = cmToFtIn(p.heightCm);
  const [ft, setFt] = useState(h0.ft);
  const [inch, setInch] = useState(h0.in);
  const [lbs, setLbs] = useState(String(Math.round(p.grossWeightKg * 2.20462 / 100) * 100));
  const [hazmat, setHazmat] = useState(p.hazmat ?? '');
  const [equipment, setEquipment] = useState<Equipment | ''>(p.equipment ?? '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const configured = !!settings.integrations?.mileage?.configured;
  const allDefault = defaults.has('heightCm') && defaults.has('grossWeightKg');

  async function saveProfile() {
    setBusy(true);
    setMsg(null);
    try {
      const heightCm = Math.round((Number(ft) * 12 + Number(inch || 0)) * 2.54);
      const grossWeightKg = Math.round(Number(lbs.replace(/\D/g, '')) / 2.20462);
      await save({ truckProfile: { heightCm, grossWeightKg, axleCount: p.axleCount ?? 5, hazmat, equipment } });
      setMsg({ ok: true, text: 'Truck saved. New routes use it; locked miles stay as they are.' });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Could not save' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Card style={{ gap: 10 }}>
        <HStack gap={10}>
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '700' }}>Work out truck miles</Body>
            <Muted>{configured ? 'Miles, empty miles and rate per mile on every load. Typed and rate con miles are kept.' : 'Not set up on the server yet (needs a HERE key). Type the miles meanwhile.'}</Muted>
          </View>
          <Toggle value={configured && settings.autoMilesSetting !== false} onChange={(v) => { if (configured) void save({ autoMilesSetting: v, autoMiles: v } as Partial<Settings>); }} />
        </HStack>
      </Card>
      <Card style={{ gap: 10 }}>
        <Body style={{ fontWeight: '700' }}>Your truck</Body>
        <Muted>{allDefault ? 'Defaults: 53\' dry van, 13\'6" tall, 80,000 lb. Change them if yours differs.' : 'Routes avoid low bridges and roads closed to this truck.'}</Muted>
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
          <HStack gap={8} style={wide ? { flex: 1 } : undefined}>
            <Field style={{ flex: 1 }} label="Height (ft)" value={ft} onChangeText={(v) => setFt(v.replace(/\D/g, ''))} keyboardType="number-pad" hint={defaults.has('heightCm') ? 'Default' : undefined} />
            <Field style={{ flex: 1 }} label="(in)" value={inch} onChangeText={(v) => setInch(v.replace(/\D/g, ''))} keyboardType="number-pad" />
          </HStack>
          <Field style={wide ? { flex: 1 } : undefined} label="Gross weight" suffix="lbs" value={lbs} onChangeText={setLbs} keyboardType="number-pad" hint={defaults.has('grossWeightKg') ? 'Default' : undefined} />
        </View>
        <Muted>Hazmat</Muted>
        <Chips value={hazmat} onChange={setHazmat} options={HAZMAT_OPTIONS} />
        <Muted>Equipment (for truck suggestions; each truck can differ below)</Muted>
        <Chips<Equipment | ''> value={equipment} onChange={setEquipment} options={[{ value: '', label: 'Not set' }, ...EQUIPMENT_OPTIONS]} />
        {msg ? <Muted style={{ color: msg.ok ? colors.green : colors.red }}>{msg.text}</Muted> : null}
        <Button small variant="secondary" title="Save truck" loading={busy} onPress={saveProfile} style={{ alignSelf: 'flex-start' }} />
      </Card>
    </>
  );
}
