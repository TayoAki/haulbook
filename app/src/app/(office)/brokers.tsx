import { router } from 'expo-router';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { Table } from '../../components/Table';
import { AdminPage, Body, Button, Card, Empty, Field, HStack, Muted, Pill, Row, Screen, useWide } from '../../components/ui';
import { CREDIT_LABELS, creditTone, fmcsaLabel, fmcsaTone, showCredit } from '../../lib/brokers';
import { formatMoney } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { Broker } from '../../types';

/** Brokers (your customers): who gets billed, plus what's open with each. */
export default function Brokers() {
  const { data, addBroker, updateBroker } = useStore();
  const [editId, setEditId] = useState<string | null>(null);
  const edit = (b: Broker) => { setEditId(b.id); setF({ name: b.name, email: b.email, mc: b.mc }); setAdding(true); };
  const bounced = data.brokers.filter((b) => b.emailBouncedAt);
  const wide = useWide();
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: '', email: '', mc: '' });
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
      if (editId) await updateBroker(editId, f);
      else {
        const b = await addBroker(f);
        if (b.fmcsaStatus && b.fmcsaStatus !== 'authorised') setErr(`${b.name}: FMCSA says ${fmcsaLabel(b.fmcsaStatus).toLowerCase()}. Check before booking.`);
      }
      setEditId(null);
      setF({ name: '', email: '', mc: '' });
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
      </View>
      {fmcsaOn ? <Muted>With an MC number, the legal name and DOT number come from FMCSA.</Muted> : null}
      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
      <HStack gap={8}>
        <Button small variant="secondary" title="Cancel" onPress={() => { setAdding(false); setEditId(null); setF({ name: '', email: '', mc: '' }); }} />
        <Button small title={editId ? 'Save' : 'Add broker'} loading={busy} disabled={!f.name && !(fmcsaOn && f.mc)} onPress={save} />
      </HStack>
    </Card>
  ) : null;

  const bouncedNote = bounced.length ? (
    <Muted style={{ color: colors.red }}>Billing email bounced for {bounced.map((b) => b.name).join(', ')}. Tap Edit on the broker to fix the email, then resend from Billing.</Muted>
  ) : null;

  if (!wide) {
    return (
      <Screen>
        <Button title="Add a broker" icon="add" variant="secondary" onPress={() => { setEditId(null); setF({ name: '', email: '', mc: '' }); setAdding(true); }} />
        {form}
        {bouncedNote}
        {!adding && err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
        <Card style={{ paddingVertical: 0 }}>
          {data.brokers.map((b, i) => (
            <Row key={b.id} label={b.name} sub={[b.mc, b.email, b.emailBouncedAt ? 'Billing email bounced' : ''].filter(Boolean).join(' · ')} icon="business-outline"
              right={<HStack gap={6}>{fmcsaPill(b) ?? (credit ? creditPill(b) : null)}<Button small variant="secondary" title="Edit" onPress={() => edit(b)} /></HStack>}
              onPress={() => router.push(`/broker/${b.id}`)} last={i === data.brokers.length - 1} />
          ))}
        </Card>
      </Screen>
    );
  }

  return (
    <AdminPage title="Brokers" sub="Customers you bill. The AI rate-con reader matches brokers by name or MC number." actions={<Button small title="Add broker" icon="add" onPress={() => { setEditId(null); setF({ name: '', email: '', mc: '' }); setAdding(true); }} />}>
      {form}
      {bouncedNote}
      {!adding && err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
      <Table<Broker>
        onPress={(b) => router.push(`/broker/${b.id}`)}
        rows={data.brokers}
        keyOf={(b) => b.id}
        empty={<Empty icon="business-outline" title="No brokers yet" />}
        columns={[
          { key: 'name', title: 'Broker', flex: 2, render: (b) => <View><Body style={{ fontWeight: '700' }}>{b.name}</Body>{b.legalName && b.legalName !== b.name ? <Muted style={{ fontSize: 12 }}>{b.legalName}</Muted> : null}</View> },
          { key: 'mc', title: 'MC', flex: 1, render: (b) => b.mc || '—' },
          ...(fmcsaOn ? [{ key: 'fmcsa', title: 'FMCSA', width: 170, render: (b: Broker) => fmcsaPill(b) ?? '—' }] : []),
          ...(credit ? [{ key: 'credit', title: 'Credit', width: 150, render: (b: Broker) => creditPill(b) }] : []),
          { key: 'email', title: 'Billing email', flex: 2, render: (b) => (b.emailBouncedAt ? <HStack gap={6}><Body numberOfLines={1} style={{ flexShrink: 1 }}>{b.email || '—'}</Body><Pill label="Billing email bounced" tone="red" /></HStack> : b.email || '—') },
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
