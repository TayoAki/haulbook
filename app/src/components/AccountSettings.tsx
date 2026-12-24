// Settings pieces for plan 02: which office pushes this user gets, and deleting the company (App Store rule 5.1.1(v)).
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { auth, companyDeletion, notificationPrefs, type GpsEvent, type OfficeEvent } from '../api/http';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import { PushCard } from './PushCard';
import { Banner, Body, Button, Card, Field, HStack, Muted, Row, SectionTitle, Toggle } from './ui';

const EVENTS: { key: OfficeEvent | GpsEvent; label: string; sub: string; gps?: boolean }[] = [
  { key: 'extra_reported', label: 'Extra charge waiting', sub: 'A driver reported detention, lumper or another extra' },
  { key: 'pod_arrived', label: 'POD arrived', sub: 'On a delivered load, ready to bill' },
  { key: 'scan_unmatched', label: 'Scan not matched', sub: 'A scan needs filing to a load' },
  { key: 'load_delivered', label: 'Load delivered', sub: 'A driver marked a load delivered' },
  // Plan 07: only with GPS arrival times on.
  { key: 'truck_arrived', label: 'Truck arrived', sub: 'A truck got to a pickup or delivery (GPS)', gps: true },
  { key: 'free_time_ending', label: 'Free time ending', sub: '30 minutes before detention starts, to warn the broker', gps: true },
];
type Prefs = Partial<Record<OfficeEvent | GpsEvent, boolean>>;

/** Office pushes on this user's phone. Never for things you did yourself. */
export function NotificationSettings() {
  const { session, data } = useStore();
  const token = session?.mode === 'live' ? session.token : undefined;
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const events = EVENTS.filter((e) => !e.gps || data.settings?.gpsArrival);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (token) notificationPrefs.get(token).then((r) => setPrefs({ ...r.prefs, ...r.gps })).catch(() => {});
  }, [token]);
  async function set(k: OfficeEvent | GpsEvent, v: boolean) {
    if (!token || !prefs) return;
    setPrefs({ ...prefs, [k]: v });
    try {
      const r = await notificationPrefs.save(token, { [k]: v });
      setPrefs({ ...r.prefs, ...r.gps });
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    }
  }
  return (
    <>
      <SectionTitle title="Notifications" />
      <PushCard body="Get pushes on this phone for the things you pick below." showWhenOff />
      <Card style={{ paddingVertical: 0 }}>
        {token ? (
          events.map((e, i) => (
            <Row key={e.key} label={e.label} sub={e.sub} icon="notifications-outline" last={i === events.length - 1}
              right={<Toggle value={!!prefs?.[e.key]} onChange={(v) => set(e.key, v)} />} />
          ))
        ) : (
          <Row label="Needs the live server" sub="Notification settings aren't available in the offline demo" icon="notifications-off-outline" last />
        )}
      </Card>
      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
      <Muted>Pushes go to phones with the HaulBook app installed. The web app keeps its badges.</Muted>
    </>
  );
}

/** A company that signed itself up: until the email is confirmed, HaulBook sends no email and reads no documents for it. */
export function ConfirmEmailBanner() {
  const { session, data, refresh } = useStore();
  const token = session?.mode === 'live' ? session.token : undefined;
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!token || session?.role !== 'office' || data.settings?.integrations?.emailConfirmed !== false) return null;
  async function again() {
    if (!token || busy) return;
    setBusy(true);
    try {
      const r = await auth.resendConfirmation(token);
      if (r.confirmed) { setNote('Your email is confirmed.'); await refresh(); } else setNote(`Sent to ${r.sentTo}. The link works for 7 days.`);
    } catch (e) {
      setNote(e instanceof Error ? e.message : 'Could not send the email');
    } finally {
      setBusy(false);
    }
  }
  return (
    <Banner tone="amber" icon="mail-unread-outline" title="Confirm your email to turn on sending and document reading"
      body={note ?? 'We emailed you a link when you set up HaulBook. Until you open it, you can enter loads and look around, but HaulBook sends no email and reads no documents for you.'}
      action={busy ? 'Sending…' : 'Send the link again'} onAction={again} />
  );
}

/** Ends this login on every device: a lost phone, or a computer you no longer use. */
export function SignOutEverywhere() {
  const { session, signOut } = useStore();
  const token = session?.mode === 'live' ? session.token : undefined;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!token) return null;
  return (
    <>
      <SectionTitle title="Sign-in" />
      <Card style={{ gap: 10 }}>
        <Body>Lost a phone, or signed in on a computer you no longer use? This ends your login on every device, this one included. You sign in again with the same email and password.</Body>
        {open ? (
          <HStack gap={8}>
            <Button small variant="secondary" title="Cancel" onPress={() => setOpen(false)} />
            <Button small variant="danger" title="Sign out everywhere" loading={busy}
              onPress={async () => {
                setBusy(true);
                setErr(null);
                try {
                  await auth.signOutEverywhere(token);
                  await signOut();
                  router.replace('/');
                } catch (e) {
                  setErr(e instanceof Error ? e.message : 'Could not sign out');
                  setBusy(false);
                }
              }} />
          </HStack>
        ) : (
          <Button small variant="secondary" title="Sign out everywhere…" icon="log-out-outline" onPress={() => setOpen(true)} style={{ alignSelf: 'flex-start' }} />
        )}
        {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
      </Card>
    </>
  );
}

/** The owner can delete the company: every login stops at once and the data is purged later. */
export function DeleteCompany() {
  const { session, data, signOut } = useStore();
  const token = session?.mode === 'live' ? session.token : undefined;
  const [can, setCan] = useState(false);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (token) companyDeletion.allowed(token).then((r) => setCan(r.canDelete)).catch(() => {});
  }, [token]);
  if (!token || !can) return null;
  const name = data.settings?.companyName ?? '';
  return (
    <>
      <SectionTitle title="Delete company" />
      {open ? (
        <Card style={{ gap: 10 }}>
          <Banner tone="red" icon="warning-outline" title="This signs out everyone, now" body="All office and driver logins stop at once. Your loads, paperwork and invoices are deleted after 30 days. Export what you need first." />
          <Field label={`Type ${name} to confirm`} value={confirm} onChangeText={setConfirm} autoCapitalize="none" />
          {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
          <HStack gap={8}>
            <Button small variant="secondary" title="Cancel" onPress={() => { setOpen(false); setConfirm(''); }} />
            <Button small variant="danger" title="Delete company" loading={busy} disabled={confirm.trim().toLowerCase() !== name.trim().toLowerCase()}
              onPress={async () => {
                setBusy(true);
                setErr(null);
                try {
                  await companyDeletion.request(token, confirm);
                  await signOut();
                  router.replace('/');
                } catch (e) {
                  setErr(e instanceof Error ? e.message : 'Could not delete');
                  setBusy(false);
                }
              }} />
          </HStack>
        </Card>
      ) : (
        <View style={{ gap: 6 }}>
          <Body style={{ color: colors.ink2 }}>Close your HaulBook account and delete the company's data.</Body>
          <Button small variant="secondary" title="Delete company…" icon="trash-outline" onPress={() => setOpen(true)} style={{ alignSelf: 'flex-start' }} />
        </View>
      )}
    </>
  );
}
