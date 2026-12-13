import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../api';
import { useStore } from '../store/AppStore';
import type { BooksAccount, BooksExpense } from '../types';
import { AccountPick, errText, money, typedCents } from './BooksParts';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row, SectionTitle } from './ui';

/**
 * Books › Expenses (plan 17, phase 2a): what was paid from a bank account or card (repairs, tolls, insurance,
 * permits). Lines split across accounts and carry a truck, so profit by truck counts them. Void posts a reversal.
 */
interface DraftLine { accountId: string | null; amount: string; memo: string; truckId: string }
const blank = (): DraftLine => ({ accountId: null, amount: '', memo: '', truckId: '' });

export function BooksExpenses({ accounts, range, today, onChanged }: { accounts: BooksAccount[]; range: { from: string; to: string }; today: string; onChanged: () => void }) {
  const { data } = useStore();
  const trucks = data.trucks ?? [];
  const registers = accounts.filter((a) => a.register && a.active);
  const [nonce, setNonce] = useState(0);
  const key = `${range.from}|${range.to}|${nonce}`;
  const [res, setRes] = useState<{ key: string; list: BooksExpense[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    getApi().booksExpenses(range).then((list) => setRes({ key, list })).catch((e) => setErr(errText(e, 'Could not load expenses.')));
  }, [key, range]);
  const list = res?.key === key ? res.list : null;
  const truckUnit = (id?: string | null) => trucks.find((t) => t.id === id)?.unit;

  const voidIt = async (id: string) => {
    setBusy(true); setErr(null);
    try {
      await getApi().booksVoidExpense(id);
      setOpenId(null); setNonce((n) => n + 1); onChanged();
    } catch (e) {
      setErr(errText(e, 'Could not void it.'));
    } finally { setBusy(false); }
  };

  return (
    <>
      <HStack style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <Muted>{list ? `${list.filter((x) => !x.voided).length} expenses · ${money(list.filter((x) => !x.voided).reduce((s, x) => s + x.totalCents, 0))}` : 'Loading…'}</Muted>
        {!adding ? <Button small icon="add" title="Add an expense" onPress={() => setAdding(true)} /> : null}
      </HStack>
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}
      {adding ? (
        <NewExpense accounts={accounts} registers={registers} trucks={trucks} today={today}
          onCancel={() => setAdding(false)} onSaved={() => { setAdding(false); setNonce((n) => n + 1); onChanged(); }} />
      ) : null}
      <Card style={{ paddingVertical: 0 }}>
        {list && !list.length ? <Row label="No expenses in this period" last /> : null}
        {list?.map((x, i) => (
          <View key={x.id}>
            <Row
              label={x.payee}
              sub={[x.date, x.fundingName, ...x.lines.map((l) => [l.name, truckUnit(l.truckId)].filter(Boolean).join(' · ')), x.memo].filter(Boolean).join(' · ')}
              value={money(x.totalCents)}
              right={x.voided ? <Pill label="Void" tone="neutral" /> : undefined}
              onPress={x.voided ? undefined : () => setOpenId(openId === x.id ? null : x.id)}
              last={i === list.length - 1 && openId !== x.id}
            />
            {openId === x.id ? (
              <HStack gap={8} style={{ paddingVertical: 10 }}>
                <Button small variant="danger" title="Void" loading={busy} onPress={() => voidIt(x.id)} />
                <Button small variant="ghost" title="Close" onPress={() => setOpenId(null)} />
                <Muted style={{ flex: 1 }}>Voiding posts a reversal; the expense stays listed.</Muted>
              </HStack>
            ) : null}
          </View>
        ))}
      </Card>
    </>
  );
}

function NewExpense({ accounts, registers, trucks, today, onCancel, onSaved }: {
  accounts: BooksAccount[]; registers: BooksAccount[]; trucks: { id: string; unit: string }[]; today: string; onCancel: () => void; onSaved: () => void;
}) {
  const [date, setDate] = useState(today);
  const [payee, setPayee] = useState('');
  const [memo, setMemo] = useState('');
  const [funding, setFunding] = useState<string>(registers[0]?.id ?? '');
  const [lines, setLines] = useState<DraftLine[]>([blank()]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const set = (i: number, p: Partial<DraftLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...p } : l)));
  const total = lines.reduce((s, l) => s + typedCents(l.amount), 0);
  const ok = !!payee.trim() && !!funding && /^\d{4}-\d{2}-\d{2}$/.test(date) && lines.every((l) => l.accountId && typedCents(l.amount) > 0) && !Number.isNaN(total);
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await getApi().booksAddExpense({
        date, payee: payee.trim(), fundingAccountId: funding, memo: memo.trim() || undefined,
        lines: lines.map((l) => ({ accountId: l.accountId!, amount: typedCents(l.amount) / 100, memo: l.memo.trim() || undefined, truckId: l.truckId || undefined })),
      });
      onSaved();
    } catch (e) {
      setMsg(errText(e, 'Could not save the expense.'));
    } finally { setBusy(false); }
  };
  return (
    <>
      <SectionTitle title="New expense" />
      <Card style={{ gap: 10 }}>
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="Date paid" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
          <Field label="Paid to" value={payee} onChangeText={setPayee} placeholder="Joe's Diesel Repair" style={{ flex: 1, minWidth: 200 }} />
          <Field label="Note" value={memo} onChangeText={setMemo} placeholder="Brake job" style={{ flex: 1, minWidth: 160 }} />
        </HStack>
        <Body style={{ fontWeight: '600' }}>Paid from</Body>
        {registers.length ? (
          <Chips<string> value={funding} onChange={setFunding} options={registers.map((r) => ({ value: r.id, label: `${r.name}${r.register === 'card' ? ' (card)' : ''}` }))} />
        ) : <Muted>Add a bank account or card in the Bank tab first.</Muted>}
      </Card>
      {lines.map((l, i) => (
        <Card key={i} style={{ gap: 8 }}>
          <AccountPick label={`For (line ${i + 1})`} accounts={accounts.filter((a) => !a.register)} value={l.accountId} onChange={(id) => set(i, { accountId: id })} excludeControl />
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Field label="Amount" value={l.amount} onChangeText={(v) => set(i, { amount: v })} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 120, flex: 1 }} />
            <Field label="Memo" value={l.memo} onChangeText={(v) => set(i, { memo: v })} style={{ minWidth: 160, flex: 2 }} />
          </HStack>
          {trucks.length ? (
            <Chips<string> value={l.truckId} onChange={(v) => set(i, { truckId: v })} options={[{ value: '', label: 'No truck' }, ...trucks.map((t) => ({ value: t.id, label: t.unit }))]} />
          ) : null}
          {lines.length > 1 ? <Button small variant="ghost" title="Remove line" onPress={() => setLines((ls) => ls.filter((_, j) => j !== i))} /> : null}
        </Card>
      ))}
      <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'center' }}>
        <Button small variant="secondary" icon="add" title="Split into another line" onPress={() => setLines((ls) => [...ls, blank()])} />
        <Muted>{`Total ${Number.isNaN(total) ? '—' : money(total)}`}</Muted>
      </HStack>
      <HStack gap={8}>
        <Button title="Save expense" loading={busy} disabled={!ok} onPress={save} />
        <Button variant="ghost" title="Cancel" onPress={onCancel} />
      </HStack>
      {msg ? <Banner tone="red" title="Not saved" body={msg} /> : null}
    </>
  );
}
