import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { getApi } from '../../api';
import { ApiError } from '../../api/http';
import { Pressable, Text, View } from 'react-native';
import { StatusPill } from '../../components/domain';
import { Table } from '../../components/Table';
import { AdminPage, Banner, Body, Button, Card, Chips, Empty, Field, HStack, Muted, Pill, Row, Screen, SectionTitle, Toggle, useWide } from '../../components/ui';
import { addDays, formatMoney, shortCity, startOfWeek } from '../../lib/format';
import { basisLabel } from '../../lib/settlements';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { Driver, Settlement } from '../../types';

/** Can this driver's phone get pushes? If not, call them. */
function PushPill({ d }: { d: Driver }) {
  if (!d.push) return null;
  return d.push === 'on' ? <Pill label="Push on" tone="green" icon="notifications-outline" /> : d.push === 'off' ? <Pill label="Push off" tone="amber" icon="notifications-off-outline" /> : <Pill label="Not set up" />;
}

/** "a@x.com, b@y.com" -> list (the server checks each one). */
const emailList = (v: string) => v.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);

const fmtPhone = (p: string) => (p.length === 10 ? `(${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}` : p);

/** Drivers: who can sign in to the driver app, their truck and what they're on now. */
export default function Drivers() {
  const { data, addDriver, updateDriver, session } = useStore();
  const wide = useWide();
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: '', phone: '', pin: '', truck: '', email: '' });
  const [emailFor, setEmailFor] = useState<string | null>(null);
  const [mailForm, setMailForm] = useState<{ emails: string; lang: 'en' | 'es' }>({ emails: '', lang: 'en' });
  const [mailErr, setMailErr] = useState<string | null>(null);
  const byEmail = data.settings?.driverEmail;
  function editEmail(d: Driver) {
    setEmailFor(d.id);
    setMailErr(null);
    setMailForm({ emails: (d.emails ?? []).join(', '), lang: d.emailLang ?? 'en' });
  }
  async function saveEmail() {
    if (!emailFor) return;
    setBusy(true);
    setMailErr(null);
    try {
      await updateDriver(emailFor, { emails: emailList(mailForm.emails), emailLang: mailForm.lang });
      setEmailFor(null);
    } catch (e) {
      setMailErr(e instanceof Error ? e.message : 'Could not save the email');
    } finally {
      setBusy(false);
    }
  }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [seatConfirm, setSeatConfirm] = useState<string | null>(null);
  const [pinFor, setPinFor] = useState<string | null>(null);
  const [newPin, setNewPin] = useState('');
  // Driver pay settlements, a week at a time.
  const [week, setWeek] = useState(0);
  const [payFor, setPayFor] = useState<{ week: number; list: Settlement[] } | null>(null);
  const monday = addDays(startOfWeek(new Date()), week * 7);
  const pay = payFor?.week === week ? payFor.list : null;
  // Track plan: no loads, so no driver pay.
  const track = data.plan?.officeScope === 'tracking';
  useEffect(() => {
    if (track) return;
    const from = addDays(startOfWeek(new Date()), week * 7);
    getApi().settlements(from.toISOString(), addDays(from, 7).toISOString()).then((r) => setPayFor({ week, list: r.drivers })).catch(() => setPayFor({ week, list: [] }));
  }, [week, data.loads.length, track]);
  const payCard = track ? null : (
    <>
      <SectionTitle title={`Driver pay · week of ${monday.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`} action={week < 0 ? 'Next week' : 'Last week'} onAction={() => setWeek(week < 0 ? week + 1 : week - 1)} />
      <Card style={{ paddingVertical: 0 }}>
        {pay === null ? <Row label="Loading…" last /> : pay.length ? pay.map((d, i) => (
          <Row key={d.driverId} label={d.name} sub={`${d.loads} ${d.loads === 1 ? 'load' : 'loads'} · line ${formatMoney(d.linePay)} · extras ${formatMoney(d.extrasPay)}${d.loadedMiles ? ` · ${d.loadedMiles.toLocaleString()} loaded mi · ${(d.emptyMiles ?? 0).toLocaleString()} empty` : ''}`} value={formatMoney(d.total)} last={i === pay.length - 1} />
        )) : <Row label="No deliveries this week" last />}
      </Card>
      <Muted>Load pay plus approved extras the driver is paid for (detention, fuel and lumper reimbursements…), by delivery date. Team loads are split between both drivers.</Muted>
      {data.settings?.settlements?.enabled !== false ? (
        <Button small title="Pay statements" icon="receipt-outline" onPress={() => router.push('/settlements')} style={{ alignSelf: 'flex-start' }} />
      ) : null}
    </>
  );

  const current = (d: Driver) =>
    data.loads.find((l) => l.driverId === d.id && l.status === 'in_transit') ?? data.loads.filter((l) => l.driverId === d.id && l.status === 'booked').sort((a, b) => a.pickupAt.localeCompare(b.pickupAt))[0];
  const missing = (d: Driver) =>
    data.loads.filter((l) => l.driverId === d.id && l.status === 'delivered' && !data.documents.some((x) => x.loadId === l.id && x.type === 'pod')).length;

  async function save(confirmExtraSeat = false) {
    setBusy(true);
    setErr(null);
    try {
      const { email, ...rest } = f;
      await addDriver({ ...rest, ...(email.trim() ? { emails: emailList(email) } : {}), confirmExtraSeat });
      setF({ name: '', phone: '', pin: '', truck: '', email: '' });
      setAdding(false);
      setSeatConfirm(null);
    } catch (e) {
      // Past the plan's included drivers: the server asks to confirm the extra seat charge.
      if (e instanceof ApiError && e.data?.confirm) setSeatConfirm(e.message);
      else setErr(e instanceof Error ? e.message : 'Could not add driver');
    } finally {
      setBusy(false);
    }
  }

  // The company's trucks (in service): the driver's truck is picked, not typed, so it matches Trucks and the Map.
  const trucks = (data.trucks ?? []).filter((t) => t.active !== false);
  const form = adding ? (
    <Card style={{ gap: 12 }}>
      <Body style={{ fontWeight: '700' }}>New driver</Body>
      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
        <Field style={wide ? { flex: 1 } : undefined} label="Name" value={f.name} onChangeText={(v) => setF({ ...f, name: v })} />
        <Field style={wide ? { flex: 1 } : undefined} label="Phone (their sign-in)" value={f.phone} onChangeText={(v) => setF({ ...f, phone: v })} keyboardType="phone-pad" />
        <Field style={wide ? { flex: 1 } : undefined} label="PIN (6–8 digits)" value={f.pin} onChangeText={(v) => setF({ ...f, pin: v.replace(/\D/g, '') })} keyboardType="number-pad" maxLength={8} />
        {trucks.length ? null : <Field style={wide ? { flex: 1 } : undefined} label="Truck" value={f.truck} onChangeText={(v) => setF({ ...f, truck: v })} placeholder="Truck 12" hint="Add trucks on the Trucks page to pick from a list." />}
      </View>
      {trucks.length ? (
        <>
          <Muted>Truck</Muted>
          <Chips<string> value={f.truck} onChange={(v) => setF({ ...f, truck: v })} options={[{ value: '', label: 'None yet' }, ...trucks.map((t) => ({ value: t.unit, label: t.unit }))]} />
        </>
      ) : null}
      <Field label="Email (optional)" value={f.email} onChangeText={(v) => setF({ ...f, email: v })} autoCapitalize="none" keyboardType="email-address" placeholder="driver@gmail.com"
        hint="Photos they email from this address to your HaulBook address are filed on their load." />
      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
      {seatConfirm ? <Banner tone="amber" title={seatConfirm} body="Your plan's included drivers are all in use." action="Add driver" onAction={() => save(true)} /> : null}
      <HStack gap={8}>
        <Button small variant="secondary" title="Cancel" onPress={() => setAdding(false)} />
        <Button small title="Add driver" loading={busy} disabled={!f.name || f.phone.replace(/\D/g, '').length < 10 || f.pin.length < 6} onPress={() => save()} />
      </HStack>
      <Muted>Give the driver their phone number and PIN. They sign in on the Driver tab.</Muted>
    </Card>
  ) : null;

  const pinCard = pinFor ? (
    <Card style={{ gap: 10 }}>
      <Body style={{ fontWeight: '700' }}>New PIN for {data.drivers.find((d) => d.id === pinFor)?.name}</Body>
      <Field label="PIN (6–8 digits)" value={newPin} onChangeText={(v) => setNewPin(v.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={8} hint="Saving a new PIN signs the driver out on every phone. They sign in again with the new PIN." />
      <HStack gap={8}>
        <Button small variant="secondary" title="Cancel" onPress={() => setPinFor(null)} />
        <Button small title="Save PIN" disabled={newPin.length < 6} onPress={async () => { await updateDriver(pinFor, { pin: newPin }); setPinFor(null); setNewPin(''); }} />
      </HStack>
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        <Button small variant="secondary" icon="cash-outline" title="Pay setup and deductions" onPress={() => { const d = pinFor; setPinFor(null); router.push(`/driver-pay/${d}`); }} />
        <Button small variant="secondary" icon="mail-outline" title="Email" onPress={() => { const d = data.drivers.find((x) => x.id === pinFor); setPinFor(null); if (d) editEmail(d); }} />
      </HStack>
    </Card>
  ) : null;

  const mailDriver = data.drivers.find((d) => d.id === emailFor);
  const emailCard = mailDriver ? (
    <Card style={{ gap: 10 }}>
      <Body style={{ fontWeight: '700' }}>Email for {mailDriver.name}</Body>
      <Field label="Email addresses" value={mailForm.emails} onChangeText={(v) => setMailForm({ ...mailForm, emails: v })} autoCapitalize="none" keyboardType="email-address"
        placeholder="driver@gmail.com" hint="Up to 3, separated by commas. Leave empty to remove." />
      <Muted>Language of HaulBook's emails to them</Muted>
      <Chips<'en' | 'es'> value={mailForm.lang} onChange={(v) => setMailForm({ ...mailForm, lang: v })} options={[{ value: 'en', label: 'English' }, { value: 'es', label: 'Español' }]} />
      {mailErr ? <Text style={{ color: colors.red, fontWeight: '600' }}>{mailErr}</Text> : null}
      <HStack gap={8}>
        <Button small variant="secondary" title="Cancel" onPress={() => setEmailFor(null)} />
        <Button small title="Save email" loading={busy} onPress={saveEmail} />
      </HStack>
      {byEmail?.address ? <Muted>They send paperwork photos to {byEmail.address}{byEmail.enabled ? '' : ' (turned off in Settings)'}.</Muted> : null}
    </Card>
  ) : null;

  if (!wide) {
    return (
      <Screen>
        <Button title="Add a driver" icon="person-add-outline" variant="secondary" onPress={() => setAdding(true)} />
        {form}
        {pinCard}
        {emailCard}
        <Card style={{ paddingVertical: 0 }}>
          {data.drivers.map((d, i) => (
            <Row key={d.id} label={d.name} sub={`${d.truck} · ${fmtPhone(d.phone)}${d.emails?.length ? `\n${d.emails.join(', ')}` : ''}`} icon="person-outline" right={d.active === false ? <Pill label="Off" /> : <PushPill d={d} />} onPress={() => setPinFor(d.id)} last={i === data.drivers.length - 1} />
          ))}
        </Card>
        <Muted>Tap a driver to set a new PIN, their pay or their email.</Muted>
        {payCard}
      </Screen>
    );
  }

  return (
    <AdminPage title="Drivers" sub={`${data.drivers.length} drivers`} actions={<Button small title="Add driver" icon="person-add-outline" onPress={() => setAdding(true)} />}>
      {session?.demo ? <Banner tone="neutral" icon="flask-outline" title="Demo company" body="Drivers here sign in with the demo buttons. Drivers you add get a real phone + PIN login." /> : null}
      {form}
      {pinCard}
      {emailCard}
      <Table<Driver>
        rows={data.drivers}
        keyOf={(d) => d.id}
        empty={<Empty icon="people-outline" title="No drivers yet" />}
        columns={[
          { key: 'name', title: 'Driver', flex: 1.2, render: (d) => <View><Body style={{ fontWeight: '700' }}>{d.name}</Body><Muted>{d.truck}</Muted></View> },
          { key: 'phone', title: 'Sign-in phone · email', flex: 1.4, render: (d) => (
            <View style={{ gap: 2 }}>
              <Body>{fmtPhone(d.phone)}</Body>
              <Pressable accessibilityRole="button" accessibilityLabel={`Email for ${d.name}`} onPress={() => editEmail(d)}>
                <Text numberOfLines={2} style={{ fontSize: 13, color: d.emails?.length ? colors.ink2 : colors.accent, fontWeight: d.emails?.length ? '400' : '600' }}>{d.emails?.length ? d.emails.join(', ') : '+ Add email'}</Text>
              </Pressable>
            </View>
          ) },
          { key: 'now', title: 'Current / next load', flex: 1.6, render: (d) => { const l = current(d); return l ? <View><HStack gap={6}><Body style={{ fontWeight: '600' }}>#{l.loadNumber}</Body><StatusPill status={l.status} /></HStack><Muted>{shortCity(l.pickupCity)} → {shortCity(l.deliveryCity)}</Muted></View> : <Muted>Nothing assigned</Muted>; } },
          { key: 'push', title: 'Notifications', width: 130, render: (d) => <PushPill d={d} /> },
          { key: 'paper', title: 'Missing PODs', width: 120, align: 'right', render: (d) => { const n = missing(d); return n ? <Pill label={String(n)} tone="red" /> : <Muted>—</Muted>; } },
          { key: 'active', title: 'Can sign in', width: 110, render: (d) => <Toggle value={d.active !== false} onChange={(v) => updateDriver(d.id, { active: v })} /> },
          { key: 'pay', title: 'Pay', width: 150, render: (d) => <Button small variant="ghost" title={d.payBasis ? basisLabel(d.payBasis) : 'Set pay'} onPress={() => router.push(`/driver-pay/${d.id}`)} /> },
          { key: 'pin', title: '', width: 110, align: 'right', render: (d) => <Button small variant="secondary" title="New PIN" onPress={() => setPinFor(d.id)} /> },
        ]}
      />
      {payCard}
      <SectionTitle title="Tip" />
      <Muted>Assign drivers to loads from the load's page. They get a notification on their phone when the app is installed and notifications are on (see the Notifications column).</Muted>
      <Button small variant="ghost" title="Go to loads" onPress={() => router.push('/schedule')} style={{ alignSelf: 'flex-start' }} />
    </AdminPage>
  );
}
