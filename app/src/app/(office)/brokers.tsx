import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { getApi } from '../../api';
import { Text, View } from 'react-native';
import { Table } from '../../components/Table';
import { AdminPage, Body, Button, Card, Empty, Field, HStack, Muted, Pill, Row, Screen, Toggle, useWide } from '../../components/ui';
import { CREDIT_LABELS, creditTone, fmcsaLabel, fmcsaTone, showCredit } from '../../lib/brokers';
import { daysToPayLines } from '../../lib/collections';
import { formatMoney } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { Broker, DaysToPay } from '../../types';

/** Brokers (your customers): who gets billed, plus what's open with each. */
export default function Brokers() {
  const { data, addBroker, updateBroker } = useStore();
  const [editId, setEditId] = useState<string | null>(null);
  const edit = (b: Broker) => { setEditId(b.id); setF({ name: b.name, email: b.email, mc: b.mc, terms: String(b.termsDays ?? 30), needsPaperPod: !!b.needsPaperPod, autoTrackingLink: !!b.autoTrackingLink, address: b.address ?? '', billDirect: !!b.billDirect }); setAdding(true); };
  const bounced = data.brokers.filter((b) => b.emailBouncedAt);
  const wide = useWide();
  const [adding, setAdding] = useState(false);
  const blank = { name: '', email: '', mc: '', terms: '30', needsPaperPod: false, autoTrackingLink: false, address: '', billDirect: false };
  const [f, setF] = useState(blank);
  // Days-to-pay from this company's own history (and other fleets', when shared). Live server only.
  const [dtp, setDtp] = useState<Record<string, DaysToPay>>({});
  useEffect(() => { getApi().daysToPay().then(setDtp).catch(() => setDtp({})); }, [data.invoices.length]);
  const authority = (b: Broker) => (b.fmcsa ? (b.fmcsa.brokerAuthority === 'active' ? `FMCSA: ${b.fmcsa.legalName}, authority active` : b.fmcsa.brokerAuthority === 'inactive' ? `FMCSA: ${b.fmcsa.legalName}, authority NOT active` : '') : '');
  const termsOk = /^\d{1,3}$/.test(f.terms.trim()) && Number(f.terms) <= 180;
  const tracking = !!data.settings?.trackingLinks;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fmcsaOn = !!data.settings?.integrations?.fmcsa;
  const credit = showCredit(data.settings);
  const fmcsaPill = (b: Broker) => (fmcsaOn && b.mc ? (b.fmcsaStatus ? <Pill label={fmcsaLabel(b.fmcsaStatus, b.fmcsaAuthority)} tone={fmcsaTone(b.fmcsaStatus)} /> : <Pill label="Not checked" />) : null);
  const creditPill = (b: Broker) => (b.creditNudge === 'recheck' ? <Pill label="Recheck credit" tone="amber" /> : <Pill label={CREDIT_LABELS[b.creditStatus ?? 'unknown']} tone={creditTone(b.creditStatus)} />);

  const stats = (b: Broker) => {
    const loads = data.loads.filter((l) => l.brokerId === b.id);
    const open = data.invoices.filter((i) => i.status === 'sent' && loads.some((l) => l.id === i.loadId));
    return { loads: loads.length, active: loads.filter((l) => l.status === 'booked' || l.status === 'in_transit').length, open: open.reduce((s, i) => s + i.total, 0) };
  };

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      const input = { name: f.name, email: f.email, mc: f.mc, termsDays: Number(f.terms), needsPaperPod: f.needsPaperPod, autoTrackingLink: f.autoTrackingLink, address: f.address.trim(), billDirect: f.billDirect };
      if (editId) await updateBroker(editId, input);
      else {
        const b = await addBroker(input);
        if (b.fmcsaStatus && b.fmcsaStatus !== 'authorised') setErr(`${b.name}: FMCSA says ${fmcsaLabel(b.fmcsaStatus).toLowerCase()}. Check before booking.`);
      }
      setEditId(null);
      setF(blank);
      setAdding(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not add broker');
    } finally {
      setBusy(false);
    }
  }

  const form = adding ? (
    <Card style={{ gap: 12 }}>
      <Body style={{ fontWeight: '700' }}>{editId ? 'Edit broker' : 'New broker'}</Body>
      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
        <Field style={wide ? { flex: 2 } : undefined} label="Name" value={f.name} onChangeText={(v) => setF({ ...f, name: v })} />
        <Field style={wide ? { flex: 2 } : undefined} label="Billing email" value={f.email} onChangeText={(v) => setF({ ...f, email: v })} autoCapitalize="none" keyboardType="email-address" />
        <Field style={wide ? { flex: 1 } : undefined} label="MC number" value={f.mc} onChangeText={(v) => setF({ ...f, mc: v })} />
        <Field style={wide ? { flex: 1 } : undefined} label="Pays within" suffix="days" value={f.terms} onChangeText={(v) => setF({ ...f, terms: v })} keyboardType="number-pad" hint={wide ? undefined : 'Payment terms. Invoices are late after this.'} />
      </View>
      <View>
        <Field label="Billing address (optional)" value={f.address} onChangeText={(v) => setF({ ...f, address: v })} multiline placeholder={'Accounts Payable\n500 Main St, Suite 200\nChicago, IL 60601'} hint="Printed under Bill to on invoices." />
      </View>
      {fmcsaOn ? <Muted>With an MC number, the legal name and DOT number come from FMCSA.</Muted> : null}
      {data.settings.billingMode !== 'direct' ? (
        <HStack gap={10}>
          <Toggle label="Bill this broker directly" value={f.billDirect} onChange={(v) => setF({ ...f, billDirect: v })} />
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '700' }}>Bill this broker directly</Body>
            <Muted>Their invoices are emailed to the billing email above instead of going to {data.settings.factorName || 'your factor'}. For brokers your factor won't buy, or that pay quick.</Muted>
          </View>
        </HStack>
      ) : null}
      {data.settings.esignPod ? (
        <HStack gap={10}>
          <Toggle value={f.needsPaperPod} onChange={(v) => setF({ ...f, needsPaperPod: v })} />
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '700' }}>Needs paper POD</Body>
            <Muted>This broker won't take a POD signed on the driver's phone. Drivers scan the receiver's paper on its loads.</Muted>
          </View>
        </HStack>
      ) : null}
      {tracking ? (
        <HStack gap={10}>
          <Toggle value={f.autoTrackingLink} onChange={(v) => setF({ ...f, autoTrackingLink: v })} />
          <View style={{ flex: 1 }}>
            <Body>Send tracking link at pickup</Body>
            <Muted>{f.email ? `Emailed to ${f.email} when the driver picks up.` : 'Needs an email. Without one, the load page asks you to share it.'}</Muted>
          </View>
        </HStack>
      ) : null}
      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
      <HStack gap={8}>
        <Button small variant="secondary" title="Cancel" onPress={() => { setAdding(false); setEditId(null); setF(blank); }} />
        <Button small title={editId ? 'Save' : 'Add broker'} loading={busy} disabled={(!f.name && !(fmcsaOn && f.mc)) || !termsOk} onPress={save} />
      </HStack>
    </Card>
  ) : null;

  const bouncedNote = bounced.length ? (
    <Muted style={{ color: colors.red }}>Billing email bounced for {bounced.map((b) => b.name).join(', ')}. Tap Edit on the broker to fix the email, then resend from Billing.</Muted>
  ) : null;

  if (!wide) {
    return (
      <Screen>
        <Button title="Add a broker" icon="add" variant="secondary" onPress={() => { setEditId(null); setF(blank); setAdding(true); }} />
        {form}
        {bouncedNote}
        {!adding && err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
        <Card style={{ paddingVertical: 0 }}>
          {data.brokers.map((b, i) => (
            <Row key={b.id} label={b.name} sub={[b.mc, b.email, `${b.termsDays ?? 30}-day terms`, ...daysToPayLines(dtp[b.id]), fmcsaOn ? '' : authority(b), b.emailBouncedAt ? 'Billing email bounced' : '', data.settings.esignPod && b.needsPaperPod ? 'Needs paper POD' : '', tracking && b.autoTrackingLink ? 'Tracking link at pickup' : ''].filter(Boolean).join(' · ')} icon="business-outline"
              right={<HStack gap={6}>{fmcsaPill(b) ?? (credit ? creditPill(b) : null)}<Button small variant="secondary" title="Edit" onPress={() => edit(b)} /></HStack>}
              onPress={() => router.push(`/broker/${b.id}`)} last={i === data.brokers.length - 1} />
          ))}
        </Card>
      </Screen>
    );
  }

  return (
    <AdminPage title="Brokers" sub="Customers you bill. The AI rate-con reader matches brokers by name or MC number." actions={<Button small title="Add broker" icon="add" onPress={() => { setEditId(null); setF(blank); setAdding(true); }} />}>
      {form}
      {bouncedNote}
      {!adding && err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
      <Table<Broker>
        onPress={(b) => router.push(`/broker/${b.id}`)}
        rows={data.brokers}
        keyOf={(b) => b.id}
        empty={<Empty icon="business-outline" title="No brokers yet" />}
        columns={[
          { key: 'name', title: 'Broker', flex: 2, render: (b) => <View>{data.settings.esignPod && b.needsPaperPod ? <HStack gap={6}><Body numberOfLines={1} style={{ fontWeight: '700', flexShrink: 1 }}>{b.name}</Body><Pill label="Paper POD" /></HStack> : <Body style={{ fontWeight: '700' }}>{b.name}</Body>}{b.legalName && b.legalName !== b.name ? <Muted style={{ fontSize: 12 }}>{b.legalName}</Muted> : null}</View> },
          // With FMCSA on, the FMCSA column (plan 15) shows authority; otherwise Collections' authority pill (plan 09).
          { key: 'mc', title: 'MC', flex: 1, render: (b) => (!fmcsaOn && b.fmcsa?.brokerAuthority === 'inactive' ? <HStack gap={6}><Body>{b.mc}</Body><Pill label="Authority not active" tone="red" /></HStack> : !fmcsaOn && b.fmcsa?.brokerAuthority === 'active' ? <HStack gap={6}><Body>{b.mc}</Body><Pill label="Active" tone="green" /></HStack> : b.mc || '—') },
          ...(fmcsaOn ? [{ key: 'fmcsa', title: 'FMCSA', width: 170, render: (b: Broker) => fmcsaPill(b) ?? '—' }] : []),
          ...(credit ? [{ key: 'credit', title: 'Credit', width: 150, render: (b: Broker) => creditPill(b) }] : []),
          { key: 'terms', title: 'Terms', width: 80, align: 'right', render: (b) => `${b.termsDays ?? 30} days` },
          { key: 'dtp', title: 'Days to pay', flex: 1.5, render: (b) => { const l = daysToPayLines(dtp[b.id]); return l.length ? <View>{l.map((x) => <Muted key={x}>{x}</Muted>)}</View> : '—'; } },
          { key: 'email', title: 'Billing email', flex: 2, render: (b) => (b.emailBouncedAt ? <HStack gap={6}><Body numberOfLines={1} style={{ flexShrink: 1 }}>{b.email || '—'}</Body><Pill label="Billing email bounced" tone="red" /></HStack> : b.email || '—') },
          ...(tracking ? [{ key: 'track', title: 'Tracking at pickup', width: 150, render: (b: Broker) => (b.autoTrackingLink ? <Pill label="Auto" tone="blue" icon="share-outline" /> : '—') }] : []),
          { key: 'edit', title: '', width: 70, align: 'right', render: (b) => <Button small variant="secondary" title="Edit" onPress={() => edit(b)} /> },
          { key: 'loads', title: 'Loads', width: 90, align: 'right', render: (b) => String(stats(b).loads) },
          { key: 'active', title: 'Active', width: 90, align: 'right', render: (b) => String(stats(b).active) },
          { key: 'open', title: 'Awaiting payment', width: 160, align: 'right', render: (b) => { const v = stats(b).open; return v ? formatMoney(v) : '—'; } },
        ]}
      />
      <Muted>Payments are tracked when QuickBooks is connected, or when you mark invoices paid in Billing.</Muted>
    </AdminPage>
  );
}
