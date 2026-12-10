import { router } from 'expo-router';
import { Body, Card, H1, HStack, Muted, Pill, Row, Screen, SectionTitle } from '../../components/ui';
import { ACCESSORIAL_LABELS, driverAmount } from '../../lib/billing';
import { addDays, formatMoney, startOfWeek } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';

/** What the driver has earned this week: load pay plus approved extras. */
export default function Pay() {
  const { data, session, signOut } = useStore();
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

  return (
    <Screen safeTop>
      <Muted style={{ marginTop: 4 }}>Week of {monday.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – {addDays(monday, 6).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</Muted>
      <H1>{formatMoney(loadPay + extraPay)}</H1>
      <Muted>Load pay {formatMoney(loadPay)} · extras {formatMoney(extraPay)}</Muted>

      <SectionTitle title={`Delivered this week · ${mine.length}`} />
      <Card style={{ paddingVertical: 0 }}>
        {mine.length ? mine.map((l, i) => (
          <Row key={l.id} label={`#${l.loadNumber}`} sub={`${l.pickupCity.split(',')[0]} → ${l.deliveryCity.split(',')[0]}`} value={formatMoney(l.driverPay ?? 0)} onPress={() => router.push(`/trip/${l.id}`)} last={i === mine.length - 1} />
        )) : <Row label="Nothing delivered yet this week" last />}
      </Card>

      <SectionTitle title="Extras" />
      <Card style={{ paddingVertical: 0 }}>
        {[...pending, ...approved].length ? [...pending, ...approved].map((a, i, arr) => {
          const load = data.loads.find((l) => l.id === a.loadId);
          return (
            <Row
              key={a.id}
              label={ACCESSORIAL_LABELS[a.type]}
              sub={`#${load?.loadNumber}`}
              right={a.status === 'pending' ? <Pill label="Office reviewing" tone="amber" /> : <Body style={{ fontWeight: '700', color: colors.green }}>+{formatMoney(driverAmount(a))}</Body>}
              last={i === arr.length - 1}
            />
          );
        }) : <Row label="No extras this week" last />}
      </Card>

      <Card style={{ paddingVertical: 0, marginTop: 12 }}>
        <Row label="Sign out" icon="log-out-outline" onPress={() => { signOut(); router.replace('/'); }} last />
      </Card>
      <HStack style={{ justifyContent: 'center' }}><Muted>Settlements are paid by the office.</Muted></HStack>
    </Screen>
  );
}
