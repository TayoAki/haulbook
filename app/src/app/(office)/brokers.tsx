import { useState } from 'react';
import { Text, View } from 'react-native';
import { Table } from '../../components/Table';
import { AdminPage, Body, Button, Card, Empty, Field, HStack, Muted, Pill, Row, Screen, Toggle, useWide } from '../../components/ui';
import { formatMoney } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { Broker } from '../../types';

/** Brokers (your customers): who gets billed, plus what's open with each. */
export default function Brokers() {
  const { data, addBroker, updateBroker } = useStore();
  const [editId, setEditId] = useState<string | null>(null);
  const edit = (b: Broker) => { setEditId(b.id); setF({ name: b.name, email: b.email, mc: b.mc, needsPaperPod: !!b.needsPaperPod }); setAdding(true); };
  const bounced = data.brokers.filter((b) => b.emailBouncedAt);
  const wide = useWide();
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: '', email: '', mc: '', needsPaperPod: false });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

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
      else await addBroker(f);
      setEditId(null);
      setF({ name: '', email: '', mc: '', needsPaperPod: false });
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
      {data.settings.esignPod ? (
        <HStack gap={10}>
          <Toggle value={f.needsPaperPod} onChange={(v) => setF({ ...f, needsPaperPod: v })} />
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '700' }}>Needs paper POD</Body>
            <Muted>This broker won't take a POD signed on the driver's phone. Drivers scan the receiver's paper on its loads.</Muted>
          </View>
        </HStack>
      ) : null}
      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
      <HStack gap={8}>
        <Button small variant="secondary" title="Cancel" onPress={() => { setAdding(false); setEditId(null); setF({ name: '', email: '', mc: '', needsPaperPod: false }); }} />
        <Button small title={editId ? 'Save' : 'Add broker'} loading={busy} disabled={!f.name} onPress={save} />
      </HStack>
    </Card>
  ) : null;

  const bouncedNote = bounced.length ? (
    <Muted style={{ color: colors.red }}>Billing email bounced for {bounced.map((b) => b.name).join(', ')}. Tap the broker to fix the email, then resend from Billing.</Muted>
  ) : null;

  if (!wide) {
    return (
      <Screen>
        <Button title="Add a broker" icon="add" variant="secondary" onPress={() => { setEditId(null); setF({ name: '', email: '', mc: '', needsPaperPod: false }); setAdding(true); }} />
        {form}
        {bouncedNote}
        <Card style={{ paddingVertical: 0 }}>
          {data.brokers.map((b, i) => (
            <Row key={b.id} label={b.name} sub={[b.mc, b.email, b.emailBouncedAt ? 'Billing email bounced' : '', data.settings.esignPod && b.needsPaperPod ? 'Needs paper POD' : ''].filter(Boolean).join(' · ')} icon="business-outline" onPress={() => edit(b)} last={i === data.brokers.length - 1} />
          ))}
        </Card>
      </Screen>
    );
  }

  return (
    <AdminPage title="Brokers" sub="Customers you bill. The AI rate-con reader matches brokers by name or MC number." actions={<Button small title="Add broker" icon="add" onPress={() => setAdding(true)} />}>
      {form}
      {bouncedNote}
      <Table<Broker>
        rows={data.brokers}
        keyOf={(b) => b.id}
        empty={<Empty icon="business-outline" title="No brokers yet" />}
        columns={[
          { key: 'name', title: 'Broker', flex: 2, render: (b) => (data.settings.esignPod && b.needsPaperPod ? <HStack gap={6}><Body numberOfLines={1} style={{ fontWeight: '700', flexShrink: 1 }}>{b.name}</Body><Pill label="Paper POD" /></HStack> : <Body style={{ fontWeight: '700' }}>{b.name}</Body>) },
          { key: 'mc', title: 'MC', flex: 1, render: (b) => b.mc || '—' },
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
