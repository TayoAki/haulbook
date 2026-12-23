import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { TripLocation } from '../../lib/tripLocation';
import { getApi } from '../../api';
import { auth } from '../../api/http';
import type { FuelPurchase } from '../../types';
import { Body, Button, Card, H1, HStack, Muted, Pill, Row, Screen, SectionTitle, Segmented } from '../../components/ui';
import { useLang, type Lang } from '../../lib/i18n';
import { ACCESSORIAL_LABELS, driverAmount } from '../../lib/billing';
import { addDays, formatMoney, startOfWeek } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { PAID_METHOD_LABELS, weekRange } from '../../lib/settlements';
import { colors } from '../../theme';
import { MyCardFuelList } from '../../components/fuelCards';
import type { Accessorial, Load } from '../../types';

/** What the driver has earned this week: load pay plus approved extras. */
export default function Pay() {
  const { data, session, signOut } = useStore();
  const { lang, setLang, t } = useLang();
  const monday = startOfWeek(new Date());
  const me = session?.driverId;
  const liveToken = session?.mode === 'live' ? session.token : undefined;
  const onIt = (l: Load) => l.driverId === me || l.coDriverId === me;
  const mine = data.loads.filter((l) => onIt(l) && l.deliveredAt && new Date(l.deliveredAt) >= monday);
  const allMine = new Set(data.loads.filter(onIt).map((l) => l.id));
  // Team loads: the co-driver's pay, or driver pay split evenly (same rule as the statement).
  const team = (l: Load) => !!l.coDriverId && l.coDriverId !== l.driverId;
  const myPay = (l: Load) => (!team(l) ? l.driverPay ?? 0 : l.coDriverPay == null ? (l.driverPay ?? 0) / 2 : l.coDriverId === me ? l.coDriverPay : l.driverPay ?? 0);
  const myExtra = (a: Accessorial) => { const l = data.loads.find((x) => x.id === a.loadId); return l && team(l) && a.type !== 'fuel' && a.type !== 'lumper' ? driverAmount(a) / 2 : l && team(l) && l.driverId !== me ? 0 : driverAmount(a); };
  const statements = data.statements ?? [];
  const locale = lang === 'es' ? 'es-US' : 'en-US';
  const thisWeek = new Set(mine.map((l) => l.id));
  const approved = data.accessorials.filter((a) => thisWeek.has(a.loadId) && a.status === 'approved' && a.payDriver);
  const pending = data.accessorials.filter((a) => allMine.has(a.loadId) && a.status === 'pending');
  const loadPay = mine.reduce((s, l) => s + myPay(l), 0);
  // Lumper and fuel are money paid back, not pay: shown apart, as on the statement.
  const payback = (a: Accessorial) => a.type === 'fuel' || a.type === 'lumper';
  const extraPay = approved.filter((a) => !payback(a)).reduce((s, a) => s + myExtra(a), 0);
  const paidBack = approved.filter(payback).reduce((s, a) => s + myExtra(a), 0);
  // IFTA (plan 12): fuel the driver paid for, waiting for the office or to be paid back.
  const fuelOn = !!data.settings?.ifta;
  const [fuel, setFuel] = useState<FuelPurchase[]>([]);
  useEffect(() => {
    if (!fuelOn) return;
    getApi().driverFuel().then((f) => setFuel(f.purchases.filter((p) => p.paidBy === 'driver' && Date.now() - Date.parse(p.purchasedAt) < 31 * 864e5))).catch(() => setFuel([]));
  }, [fuelOn, data]);

  return (
    <Screen safeTop>
      <Muted style={{ marginTop: 4 }}>{t('This week so far')}</Muted>
      <H1>{formatMoney(loadPay + extraPay + paidBack)}</H1>
      <Muted>{t('Week of')} {monday.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – {addDays(monday, 6).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</Muted>
      <Muted>{[`${t('Load pay')} ${formatMoney(loadPay)}`, extraPay ? `${t('extras')} ${formatMoney(extraPay)}` : '', paidBack ? `${t('paid back')} ${formatMoney(paidBack)}` : ''].filter(Boolean).join(' · ')}</Muted>

      <SectionTitle title={`${t('Delivered this week')} · ${mine.length}`} />
      <Card style={{ paddingVertical: 0 }}>
        {mine.length ? mine.map((l, i) => (
          <Row key={l.id} label={`#${l.loadNumber}`} sub={`${l.pickupCity.split(',')[0]} → ${l.deliveryCity.split(',')[0]}`} value={formatMoney(myPay(l))} onPress={() => router.push(`/trip/${l.id}`)} last={i === mine.length - 1} />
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
              right={a.status === 'pending' ? <Pill label={t('Office reviewing')} tone="amber" /> : <Body style={{ fontWeight: '700', color: colors.green }}>+{formatMoney(myExtra(a))}</Body>}
              last={i === arr.length - 1}
            />
          );
        }) : <Row label={t('No extras this week')} last />}
      </Card>

      <SectionTitle title={t('Pay statements')} />
      <Card style={{ paddingVertical: 0 }}>
        {statements.length ? statements.map((st, i) => (
          <Row
            key={st.id}
            label={weekRange(st, locale)}
            sub={st.status === 'paid' && st.paidAt ? `${t('Paid on')} ${new Date(st.paidAt).toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric' })}${st.paidMethod ? `, ${t(PAID_METHOD_LABELS[st.paidMethod])}` : ''}` : `${t('Approved')} · ${t('Not paid yet')}`}
            value={formatMoney(st.net)}
            onPress={() => router.push(`/statement/${st.id}`)}
            last={i === statements.length - 1}
          />
        )) : <Row label={t('No statements yet')} sub={t('The office approves a statement each week. It shows up here.')} last />}
      </Card>
      <MyCardFuelList locale={locale} />

      {data.escrow ? (
        <>
          <SectionTitle title={`${t('Escrow balance')} · ${formatMoney(data.escrow.balance)}`} />
          <Card style={{ paddingVertical: 0 }}>
            {data.escrow.entries.map((e, i, arr) => (
              <Row key={e.id} label={`${t(e.kind === 'deposit' ? 'Deposit' : e.kind === 'return' ? 'Returned' : 'Withdrawal')} · ${formatMoney(e.amount)}`} sub={`${new Date(e.createdAt).toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' })}${e.note ? ` · ${e.note}` : ''}`} last={i === arr.length - 1} />
            ))}
          </Card>
        </>
      ) : null}

      <LocationRow />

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
        <Row label={t('Sign out')} icon="log-out-outline" onPress={() => { signOut(); router.replace('/'); }} last={!liveToken} />
        {liveToken ? (
          <Row label={t('Sign out on every phone')} sub={t('If a phone was lost. You sign in again with your PIN.')} icon="phone-portrait-outline" last
            onPress={async () => { await auth.signOutEverywhere(liveToken).catch(() => {}); await signOut(); router.replace('/'); }} />
        ) : null}
      </Card>
      <HStack style={{ justifyContent: 'center' }}><Muted>{t('Settlements are paid by the office.')}</Muted></HStack>
    </Screen>
  );
}

/** Plan 07: what location is doing on this phone, for which load, and a way to change it. */
function LocationRow() {
  const { t } = useLang();
  const { data } = useStore();
  const [st, setSt] = useState<Awaited<ReturnType<typeof TripLocation.status>> | null>(null);
  useEffect(() => { TripLocation.status().then(setSt).catch(() => undefined); }, [data.loads]);
  if (!data.settings?.gpsArrival || !st) return null;
  const loads = st.armed.loads.map((l) => `#${l.loadNumber}`).join(', ');
  const levelText = { always: t('Allowed all the time'), while_using: t('Only when you tap at a stop'), denied: t('Off in phone settings'), undetermined: t('Not set up'), unsupported: t('Phone app only') }[st.level];
  const on = st.armed.geofences || st.armed.updates;
  return (
    <>
      <SectionTitle title={t('Location')} />
      <Card style={{ paddingVertical: 0 }}>
        <Row label={on ? `${t('On for load')} ${loads}` : t('Not recording now')} sub={`${levelText}. ${t('Only on loads, or on duty if your company turns on sharing.')}`} icon={on ? 'location' : 'location-outline'}
          onPress={() => router.push('/location')} />
        <Row label={t('Phone settings')} sub={st.queued ? `${st.queued} ${t('waiting to send')}` : st.armed.lastUpload ? `${t('Last sent')} ${new Date(st.armed.lastUpload).toLocaleString()}` : undefined}
          icon="settings-outline" onPress={() => TripLocation.openSettings()} last />
      </Card>
    </>
  );
}
