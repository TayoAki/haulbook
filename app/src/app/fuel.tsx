import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../api';
import { DateStepper } from '../components/DateStepper';
import { Banner, Button, Card, Checkbox, Chips, Field, H2, HStack, Icon, Muted, PaperThumb, Screen, SectionTitle } from '../components/ui';
import { samplePage, samplesAllowed } from '../lib/capture';
import { useLang } from '../lib/i18n';
import { fuelNeedsPhoto } from '../lib/receiptCore';
import { capture, readText, scanWithNativeScanner } from '../lib/scanner';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import type { DocPage, DriverFuel, FuelKind, ReceiptFields } from '../types';

const SAMPLE = 'PILOT TRAVEL CENTER #123\nOKLAHOMA CITY, OK 73102\nDIESEL #2\nGALLONS 120.456\nPRICE/GAL $3.899\nFUEL TOTAL $469.66';

/**
 * Driver: scan a fuel receipt, confirm two big fields (gallons, state), send. Works offline through the outbox.
 * Fuel belongs to the truck, so the driver can pick another truck (a co-driver's receipt).
 */
export default function Fuel() {
  const { loadId } = useLocalSearchParams<{ loadId?: string }>();
  const { addFuel, session } = useStore();
  const demo = samplesAllowed(session);
  const { t } = useLang();
  const [info, setInfo] = useState<DriverFuel | null>(null);
  const [pages, setPages] = useState<DocPage[]>([]);
  const [ocrText, setOcrText] = useState('');
  const [read, setRead] = useState(false);
  const [reading, setReading] = useState(false);
  /** Fields the AI read from the photo and wasn't sure of: highlighted for the driver. */
  const [unsure, setUnsure] = useState<string[]>([]);
  const [gallons, setGallons] = useState('');
  const [state, setState] = useState('');
  const [total, setTotal] = useState('');
  /** The truck stop read off the receipt, for the office's fuel list. */
  const [seller, setSeller] = useState<string | undefined>(undefined);
  const [when, setWhen] = useState(() => new Date().toISOString());
  const [kind, setKind] = useState<FuelKind>('diesel');
  const [truckId, setTruckId] = useState<string | null>(null);
  const [mine, setMine] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<false | 'sent' | 'queued'>(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    getApi().driverFuel().then((f) => { setInfo(f); setTruckId(f.truckId); }).catch(() => setInfo(null));
  }, []);

  async function scan(sample = false) {
    setErr(null);
    let got: DocPage[] | null = sample ? [samplePage('receipt')] : await scanWithNativeScanner();
    if (got === null) { const p = await capture('camera', { allowSample: demo }); got = p ? [p] : []; }
    if (!got.length) return;
    setPages(got);
    const text = sample ? SAMPLE : await readText(got);
    setOcrText(text);
    setUnsure([]);
    const real = got.filter((p) => !p.uri.startsWith('sample:'));
    try {
      let f: ReceiptFields = text ? await getApi().readReceipt(text) : {};
      // The phone's text missed gallons, state or the total: the server reads the photo for the gaps.
      if (fuelNeedsPhoto(f) && real.length) {
        setReading(true);
        f = await getApi().readReceipt(text, real).finally(() => setReading(false));
        setUnsure(f.aiLow ?? []);
      }
      if (f.gallons) setGallons(String(f.gallons));
      if (f.jurisdiction) setState(f.jurisdiction);
      if (f.totalAmount) setTotal(f.totalAmount.toFixed(2));
      if (f.seller) setSeller(f.seller);
      if (f.fuelType && ['diesel', 'reefer', 'def', 'gasoline'].includes(f.fuelType)) setKind(f.fuelType);
      if (f.date) setWhen(new Date(`${f.date}T${f.time ?? '12:00'}:00`).toISOString());
      setRead(!!(f.gallons || f.jurisdiction));
    } catch {
      // No signal: the driver types the two fields; the server reads the text again when it arrives.
    }
  }

  const g = Number(gallons);
  const st = state.trim().toUpperCase();
  const valid = (g > 0 && /^[A-Z]{2}$/.test(st)) || pages.length > 0;

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      const r = await addFuel({
        purchasedAt: when, gallons: g > 0 ? g : null, jurisdiction: /^[A-Z]{2}$/.test(st) ? st : undefined, fuelType: kind,
        totalAmount: Number(total) > 0 ? Number(total) : null, truckId, loadId: loadId || undefined, paidBy: mine ? 'driver' : 'company', seller,
      }, pages, ocrText || undefined);
      setSent(r);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not send. Try again.');
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <Screen scroll={false} contentStyle={{ alignItems: 'center', justifyContent: 'center' }} footer={<Button title={t('Done')} variant="dark" onPress={() => router.back()} />}>
        <View style={{ width: 72, height: 72, borderRadius: 36, backgroundColor: sent === 'queued' ? colors.amberSoft : colors.greenSoft, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name={sent === 'queued' ? 'cloud-upload-outline' : 'checkmark'} size={36} color={sent === 'queued' ? colors.amber : colors.green} />
        </View>
        <H2 style={{ textAlign: 'center', marginTop: 12 }}>{sent === 'queued' ? t('Saved on this phone') : t('Fuel sent to the office')}</H2>
        <Muted style={{ textAlign: 'center' }}>{sent === 'queued' ? t("No signal right now. It sends by itself when you're back in coverage.") : t('The office checks it for the fuel tax report.')}</Muted>
      </Screen>
    );
  }

  return (
    <Screen footer={<Button title={t('Send to office')} icon="send" loading={busy} disabled={!valid} onPress={submit} />}>
      {info && !info.enabled ? <Banner tone="amber" title="Fuel tracking is off for your company. Ask the office." /> : null}
      <SectionTitle title={t('Fuel receipt')} />
      <Card style={{ gap: 10 }}>
        <HStack style={{ flexWrap: 'wrap' }}>
          {pages.map((p, i) => <PaperThumb key={i} page={p} width={64} />)}
        </HStack>
        <Button title={pages.length ? t('Scan again') : t('Scan the receipt')} icon="camera" variant={pages.length ? 'secondary' : 'primary'} onPress={() => scan()} />
        {!pages.length && demo ? <Button small variant="ghost" title="Try a sample receipt" onPress={() => scan(true)} /> : null}
        {reading ? <Muted>{t('Reading the receipt…')}</Muted> : read ? <Muted>{t('Read from the receipt. Fix anything wrong.')}</Muted> : null}
      </Card>

      <SectionTitle title={t('Check these two')} />
      <View style={{ flexDirection: 'row', gap: 12 }}>
        <Field style={{ flex: 1 }} flagged={unsure.includes('gallons')} label={t('Gallons')} value={gallons} onChangeText={setGallons} keyboardType="decimal-pad" placeholder="0.000" />
        <Field style={{ flex: 1 }} flagged={unsure.includes('jurisdiction')} label={t('State')} value={state} onChangeText={(v) => setState(v.toUpperCase().slice(0, 2))} autoCapitalize="characters" placeholder="TX" hint={t('Two letters, like TX')} />
      </View>

      <DateStepper label={t('Date')} value={when} onChange={setWhen} />
      <Field flagged={unsure.includes('totalAmount')} label={t('Total')} prefix="$" value={total} onChangeText={setTotal} keyboardType="decimal-pad" placeholder="0.00" />
      <Muted>{t('Fuel type')}</Muted>
      <Chips<FuelKind> value={kind} onChange={setKind} options={[{ value: 'diesel', label: t('Truck diesel') }, { value: 'reefer', label: t('Reefer') }, { value: 'def', label: 'DEF' }, { value: 'gasoline', label: t('Gas') }]} />
      {kind === 'reefer' ? <Muted>{t('Fuel is for the truck, not the trailer. Reefer fuel the broker pays back: report it as an extra.')}</Muted> : null}

      {info?.trucks.length ? (
        <>
          <Muted>{t('Truck')}</Muted>
          <Chips<string> value={truckId ?? ''} onChange={setTruckId} options={info.trucks.map((x) => ({ value: x.id, label: x.unit }))} />
        </>
      ) : null}

      <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }} onPress={() => setMine(!mine)}>
        <Checkbox checked={mine} onPress={() => setMine(!mine)} label={t('I paid myself')} />
        <View style={{ flex: 1 }}>
          <H2 style={{ fontSize: 16 }}>{t('I paid myself')}</H2>
          <Muted>{t('The office pays you back.')}</Muted>
        </View>
      </Card>
      {!valid ? <Muted>{t('Add a receipt or type the gallons.')}</Muted> : null}
      {err ? <Banner tone="red" title={err} /> : null}
    </Screen>
  );
}
