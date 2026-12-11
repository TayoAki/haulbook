import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { getApi } from '../../api';
import type { FuelPurchase } from '../../types';
import { Body, Button, Card, H1, HStack, Muted, Pill, Row, Screen, SectionTitle, Segmented } from '../../components/ui';
import { useLang, type Lang } from '../../lib/i18n';
import { ACCESSORIAL_LABELS, driverAmount } from '../../lib/billing';
import { addDays, formatMoney, startOfWeek } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';

/** What the driver has earned this week: load pay plus approved extras. */
export default function Pay() {
  const { data, session, signOut } = useStore();
  const { lang, setLang, t } = useLang();
  const monday = startOfWeek(new Date());
  const mine = data.loads.filter(
    (l) => l.driverId === session?.driverId && l.deliveredAt && new Date(l.deliveredAt) >= monday,
  );
  const allMine = new Set(data.loads.filter((l) => l.driverId === session?.driverId).map((l) => l.id));
  const thisWeek = new Set(mine.map((l) => l.id));
  const approved = data.accessorials.filter((a) => thisWeek.has(a.loadId) && a.status === 'approved' && a.payDriver);
  const pending = data.accessorials.filter((a) => allMine.has(a.loadId) && a.status === 'pending');
  const loadPay = mine.reduce((s, l) => s + (l.driverPay ?? 0), 0);
  const extraPay = approved.reduce((s, a) => s + driverAmount(a), 0);
  // IFTA (plan 12): fuel the driver paid for, waiting for the office or to be paid back.
  const fuelOn = !!data.settings?.ifta;
  const [fuel, setFuel] = useState<FuelPurchase[]>([]);
  useEffect(() => {
    if (!fuelOn) return;
    getApi().driverFuel().then((f) => setFuel(f.purchases.filter((p) => p.paidBy === 'driver' && Date.now() - Date.parse(p.purchasedAt) < 31 * 864e5))).catch(() => setFuel([]));
  }, [fuelOn, data]);

  return (
    <Screen safeTop>
      <H1 style={{ marginTop: 4 }}>{formatMoney(loadPay + extraPay)}</H1>
      <Muted>{t('Week of')} {monday.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – {addDays(monday, 6).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</Muted>
      <Muted>{t('Load pay')} {formatMoney(loadPay)} · {t('extras')} {formatMoney(extraPay)}</Muted>

      <SectionTitle title={`${t('Delivered this week')} · ${mine.length}`} />
      <Card style={{ paddingVertical: 0 }}>
        {mine.length ? mine.map((l, i) => (
          <Row key={l.id} label={`#${l.loadNumber}`} sub={`${l.pickupCity.split(',')[0]} → ${l.deliveryCity.split(',')[0]}`} value={formatMoney(l.driverPay ?? 0)} onPress={() => router.push(`/trip/${l.id}`)} last={i === mine.length - 1} />
        )) : <Row label={t('Nothing delivered yet this week')} last />}
      </Card>

      <SectionTitle title={t('Extras')} />
      <Card style={{ paddingVertical: 0 }}>
        {[...pending, ...approved].length ? [...pending, ...approved].map((a, i, arr) => {
          const load = data.loads.find((l) => l.id === a.loadId);
          return (
            <Row
              key={a.id}
              label={t(ACCESSORIAL_LABELS[a.type])}
              sub={`#${load?.loadNumber}`}
              right={a.status === 'pending' ? <Pill label={t('Office reviewing')} tone="amber" /> : <Body style={{ fontWeight: '700', color: colors.green }}>+{formatMoney(driverAmount(a))}</Body>}
              last={i === arr.length - 1}
            />
          );
        }) : <Row label={t('No extras this week')} last />}
      </Card>

      {fuelOn ? (
        <>
          <SectionTitle title={t('Fuel to pay back')} />
          <Card style={{ paddingVertical: 0 }}>
            {fuel.length ? fuel.map((f, i) => (
              <Row key={f.id} label={`${f.purchasedAt.slice(5, 10)} · ${f.jurisdiction ?? ''} · ${f.gallons ?? '?'} gal`}
                right={f.status === 'new' ? <Pill label={t('Office reviewing')} tone="amber" /> : f.status === 'rejected' ? <Pill label={t('Not accepted')} tone="neutral" /> : <Body style={{ fontWeight: '700', color: colors.green }}>+{formatMoney(f.totalAmount ?? 0)}</Body>}
                last={i === fuel.length - 1} />
            )) : <Row label={t('No fuel this month')} last />}
          </Card>
          <Button variant="secondary" icon="water-outline" title={t('Add fuel')} onPress={() => router.push('/fuel')} />
        </>
      ) : null}

      <SectionTitle title={`${t('Language')} · Idioma`} />
      <Segmented<Lang> value={lang} onChange={setLang} options={[{ value: 'en', label: 'English' }, { value: 'es', label: 'Español' }]} />

      <Card style={{ paddingVertical: 0, marginTop: 12 }}>
        <Row label={t('Sign out')} icon="log-out-outline" onPress={() => { signOut(); router.replace('/'); }} last />
      </Card>
      <HStack style={{ justifyContent: 'center' }}><Muted>{t('Settlements are paid by the office.')}</Muted></HStack>
    </Screen>
  );
}
