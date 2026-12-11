import { useState } from 'react';
import { Text, View } from 'react-native';
import { Table } from '../../components/Table';
import { AdminPage, Body, Button, Card, Empty, Field, HStack, Muted, Row, Screen, useWide } from '../../components/ui';
import { formatMoney } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { Broker } from '../../types';

/** Brokers (your customers): who gets billed, plus what's open with each. */
export default function Brokers() {
  const { data, addBroker } = useStore();
  const wide = useWide();
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: '', email: '', mc: '' });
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
      await addBroker(f);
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
      <Body style={{ fontWeight: '700' }}>New broker</Body>
      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
        <Field style={wide ? { flex: 2 } : undefined} label="Name" value={f.name} onChangeText={(v) => setF({ ...f, name: v })} />
        <Field style={wide ? { flex: 2 } : undefined} label="Billing email" value={f.email} onChangeText={(v) => setF({ ...f, email: v })} autoCapitalize="none" keyboardType="email-address" />
        <Field style={wide ? { flex: 1 } : undefined} label="MC number" value={f.mc} onChangeText={(v) => setF({ ...f, mc: v })} />
      </View>
      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
      <HStack gap={8}>
        <Button small variant="secondary" title="Cancel" onPress={() => setAdding(false)} />
        <Button small title="Add broker" loading={busy} disabled={!f.name} onPress={save} />
      </HStack>
    </Card>
  ) : null;

  if (!wide) {
    return (
      <Screen>
        <Button title="Add a broker" icon="add" variant="secondary" onPress={() => setAdding(true)} />
        {form}
        <Card style={{ paddingVertical: 0 }}>
          {data.brokers.map((b, i) => (
            <Row key={b.id} label={b.name} sub={[b.mc, b.email].filter(Boolean).join(' · ')} icon="business-outline" last={i === data.brokers.length - 1} />
          ))}
        </Card>
      </Screen>
    );
  }

  return (
    <AdminPage title="Brokers" sub="Customers you bill. The AI rate-con reader matches brokers by name or MC number." actions={<Button small title="Add broker" icon="add" onPress={() => setAdding(true)} />}>
      {form}
      <Table<Broker>
        rows={data.brokers}
        keyOf={(b) => b.id}
        empty={<Empty icon="business-outline" title="No brokers yet" />}
        columns={[
          { key: 'name', title: 'Broker', flex: 2, render: (b) => <Body style={{ fontWeight: '700' }}>{b.name}</Body> },
          { key: 'mc', title: 'MC', flex: 1, render: (b) => b.mc || '—' },
          { key: 'email', title: 'Billing email', flex: 2, render: (b) => b.email || '—' },
          { key: 'loads', title: 'Loads', width: 90, align: 'right', render: (b) => String(stats(b).loads) },
          { key: 'active', title: 'Active', width: 90, align: 'right', render: (b) => String(stats(b).active) },
          { key: 'open', title: 'Awaiting payment', width: 160, align: 'right', render: (b) => { const v = stats(b).open; return v ? formatMoney(v) : '—'; } },
        ]}
      />
      <Muted>Payments are tracked when QuickBooks is connected, or when you mark invoices paid in Billing.</Muted>
    </AdminPage>
  );
}
