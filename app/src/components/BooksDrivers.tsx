import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../api';
import { useStore } from '../store/AppStore';
import type { BooksAccount, BooksDriverMoney } from '../types';
import { errText, money, typedCents } from './BooksParts';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row, SectionTitle } from './ui';

/**
 * Books › Drivers (plan 17, phase 2b): cash advances still to take back and escrow held, per driver, from the ledger.
 * Every advance recorded in HaulBook posts its payout (from checking unless you say otherwise); the next statement
 * takes it back. "Give an advance" records the advance and how it was paid in one go.
 */
export function BooksDrivers({ accounts, today, onChanged }: { accounts: BooksAccount[]; today: string; onChanged: () => void }) {
  const [nonce, setNonce] = useState(0);
  const [res, setRes] = useState<{ nonce: number; list: BooksDriverMoney[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [giving, setGiving] = useState(false);
  const [moving, setMoving] = useState<string | null>(null);
  const registers = accounts.filter((a) => a.register && a.active);
  useEffect(() => {
    getApi().booksDrivers().then((list) => setRes({ nonce, list })).catch((e) => setErr(errText(e, 'Could not load driver balances.')));
  }, [nonce]);
  const list = res?.nonce === nonce ? res.list : null;
  const changed = () => { setGiving(false); setMoving(null); setNonce((n) => n + 1); onChanged(); };
  const move = async (id: string, accountId: string) => {
    setErr(null);
    try { await getApi().booksUpdateAdvance(id, { accountId }); changed(); } catch (e) { setErr(errText(e, 'Could not change it.')); }
  };
  const totals = (list ?? []).reduce((s, d) => ({ adv: s.adv + d.advancesCents, esc: s.esc + d.escrowHeldCents }), { adv: 0, esc: 0 });

  return (
    <>
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}
      <Card style={{ gap: 4 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ fontWeight: '700' }}>Advances to take back</Body>
          <Body style={{ fontWeight: '800' }}>{list ? money(totals.adv) : '…'}</Body>
        </HStack>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ fontWeight: '700' }}>Escrow held for drivers</Body>
          <Body style={{ fontWeight: '800' }}>{list ? money(totals.esc) : '…'}</Body>
        </HStack>
      </Card>
      {giving ? <GiveAdvance registers={registers} today={today} onCancel={() => setGiving(false)} onSaved={changed} /> : (
        <HStack><Button small icon="cash-outline" title="Give an advance" onPress={() => setGiving(true)} /></HStack>
      )}
      {list && !list.length ? <Card><Muted>No advances or escrow yet.</Muted></Card> : null}
      {list?.map((d) => (
        <View key={d.driverId} style={{ gap: 6 }}>
          <SectionTitle title={d.name} />
          <Card style={{ paddingVertical: 0 }}>
            <Row label="Advances to take back" value={money(d.advancesCents)} />
            <Row label="Escrow held" sub={d.escrowRecordsCents !== d.escrowHeldCents ? `Escrow ledger shows ${money(d.escrowRecordsCents)}; a return waits for the next statement` : undefined}
              value={money(d.escrowHeldCents)} last={!d.advances.length} />
            {d.advances.map((a, i) => (
              <View key={a.id}>
                <Row
                  label={`Advance ${money(a.amountCents)}${a.note ? ` · ${a.note}` : ''}`}
                  sub={[a.date, `paid from ${a.paidFrom}`, a.takenBack ? `taken back on ${a.takenBack}` : 'taken back on the next statement'].join(' · ')}
                  right={a.takenBack ? <Pill label="Taken back" tone="green" /> : a.locked ? <Pill label="Matched" tone="neutral" /> : undefined}
                  onPress={a.locked || a.takenBack ? undefined : () => setMoving(moving === a.id ? null : a.id)}
                  last={i === d.advances.length - 1 && moving !== a.id}
                />
                {moving === a.id ? (
                  <View style={{ gap: 6, paddingVertical: 8 }}>
                    <Muted>Paid from</Muted>
                    <Chips<string> value={a.accountId ?? registers.find((r) => r.purpose === 'bank')?.id ?? ''} onChange={(v) => move(a.id, v)} options={registers.map((r) => ({ value: r.id, label: r.name }))} />
                  </View>
                ) : null}
              </View>
            ))}
          </Card>
        </View>
      ))}
    </>
  );
}

function GiveAdvance({ registers, today, onCancel, onSaved }: { registers: BooksAccount[]; today: string; onCancel: () => void; onSaved: () => void }) {
  const { data } = useStore();
  const drivers = (data.drivers ?? []).filter((d) => d.active !== false);
  const [driverId, setDriverId] = useState(drivers[0]?.id ?? '');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(today);
  const [note, setNote] = useState('');
  const [funding, setFunding] = useState(registers.find((r) => r.purpose === 'bank')?.id ?? registers[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const cents = typedCents(amount);
  const ok = !!driverId && cents > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date) && !!funding;
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await getApi().booksGiveAdvance({ driverId, amount: cents / 100, date, note: note.trim() || undefined, accountId: funding });
      onSaved();
    } catch (e) {
      setMsg(errText(e, 'Could not record the advance.'));
    } finally { setBusy(false); }
  };
  return (
    <>
      <SectionTitle title="Give an advance" />
      <Card style={{ gap: 10 }}>
        <Muted>It goes on the driver’s next statement as a deduction.</Muted>
        {drivers.length ? <Chips<string> value={driverId} onChange={setDriverId} options={drivers.map((d) => ({ value: d.id, label: d.name }))} /> : <Muted>Add a driver first.</Muted>}
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="Amount" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 120, flex: 1 }} />
          <Field label="Date paid" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
          <Field label="Note" value={note} onChangeText={setNote} placeholder="Express code at Dallas" style={{ flex: 2, minWidth: 180 }} />
        </HStack>
        <Body style={{ fontWeight: '600' }}>Paid from</Body>
        <Chips<string> value={funding} onChange={setFunding} options={registers.map((r) => ({ value: r.id, label: `${r.name}${r.register === 'card' ? ' (card)' : ''}` }))} />
      </Card>
      <HStack gap={8}>
        <Button title="Record advance" loading={busy} disabled={!ok} onPress={save} />
        <Button variant="ghost" title="Cancel" onPress={onCancel} />
      </HStack>
      {msg ? <Banner tone="red" title="Not saved" body={msg} /> : null}
    </>
  );
}
