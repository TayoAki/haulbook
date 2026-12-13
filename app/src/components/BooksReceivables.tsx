import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../api';
import type { BooksAccount, BooksReceivable } from '../types';
import { AccountPick, errText, money, typedCents } from './BooksParts';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row } from './ui';

/**
 * Books › Receivables (plan 17, phase 2b): what brokers still owe, per invoice, from the ledger. A credit memo lowers
 * what is owed (a rate dispute, refused detention, a load rebilled on a new invoice); a write-off clears a short pay
 * the broker won't make up. Collections stops chasing what was credited or written off. Voids post reversals.
 */
export function BooksReceivables({ accounts, today, onChanged }: { accounts: BooksAccount[]; today: string; onChanged: () => void }) {
  const [nonce, setNonce] = useState(0);
  const [res, setRes] = useState<{ nonce: number; list: BooksReceivable[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    getApi().booksReceivables().then((list) => setRes({ nonce, list })).catch((e) => setErr(errText(e, 'Could not load receivables.')));
  }, [nonce]);
  const list = res?.nonce === nonce ? res.list : null;
  const changed = () => { setOpenId(null); setNonce((n) => n + 1); onChanged(); };
  const voidIt = async (id: string) => {
    setBusy(id); setErr(null);
    try { await getApi().booksVoidAdjustment(id); changed(); } catch (e) { setErr(errText(e, 'Could not void it.')); } finally { setBusy(null); }
  };
  const owed = (list ?? []).filter((i) => i.openCents > 0).reduce((s, i) => s + i.openCents, 0);

  return (
    <>
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}
      <Card style={{ gap: 4 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ fontWeight: '700' }}>Owed by brokers</Body>
          <Body style={{ fontWeight: '800' }}>{list ? money(owed) : '…'}</Body>
        </HStack>
        <Muted>Invoices the factor funded are cleared here when funded. Short pays with the factor are settled with them.</Muted>
      </Card>
      <Card style={{ paddingVertical: 0 }}>
        {!list ? <Row label="Loading…" last /> : !list.length ? <Row label="Nothing owed" last /> : null}
        {list?.map((inv, i) => (
          <View key={inv.id}>
            <Row
              label={`${inv.number}${inv.broker ? ` · ${inv.broker}` : ''}`}
              sub={[`Load ${inv.loadNumber}`, inv.sentAt ? `sent ${inv.sentAt.slice(0, 10)}` : null, inv.paidCents ? `paid ${money(inv.paidCents)} of ${money(inv.totalCents)}` : `total ${money(inv.totalCents)}`,
                inv.rebilledAs ? `billed again as ${inv.rebilledAs}` : null].filter(Boolean).join(' · ')}
              value={money(inv.openCents)}
              right={inv.openCents < 0 ? <Pill label="Over-credited" tone="red" /> : inv.rebilledAs ? <Pill label="Rebilled" tone="amber" /> : inv.paidCents ? <Pill label="Short paid" tone="amber" /> : undefined}
              onPress={() => setOpenId(openId === inv.id ? null : inv.id)}
              last={i === list.length - 1 && openId !== inv.id}
            />
            {openId === inv.id ? (
              <View style={{ gap: 8, paddingVertical: 10 }}>
                {inv.adjustments.map((a) => (
                  <HStack key={a.id} gap={8} style={{ alignItems: 'center' }}>
                    <Muted style={{ flex: 1 }}>{`${a.kind === 'credit' ? 'Credit memo' : 'Write-off'} ${money(a.amountCents)} · ${a.date} · ${a.account}${a.reason ? ` · ${a.reason}` : ''}`}</Muted>
                    {a.voided ? <Pill label="Void" tone="neutral" /> : <Button small variant="ghost" title="Void" loading={busy === a.id} onPress={() => voidIt(a.id)} />}
                  </HStack>
                ))}
                {inv.openCents > 0 ? <Correct inv={inv} accounts={accounts} today={today} onDone={changed} onCancel={() => setOpenId(null)} /> : (
                  <Button small variant="ghost" title="Close" onPress={() => setOpenId(null)} />
                )}
              </View>
            ) : null}
          </View>
        ))}
      </Card>
    </>
  );
}

function Correct({ inv, accounts, today, onDone, onCancel }: { inv: BooksReceivable; accounts: BooksAccount[]; today: string; onDone: () => void; onCancel: () => void }) {
  const [kind, setKind] = useState<'credit' | 'write-off'>(inv.paidCents > 0 && !inv.rebilledAs ? 'write-off' : 'credit');
  const [amount, setAmount] = useState((inv.openCents / 100).toFixed(2));
  const [reason, setReason] = useState(inv.rebilledAs ? `Rebilled as ${inv.rebilledAs}` : '');
  const [date, setDate] = useState(today);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const cents = typedCents(amount);
  const type = kind === 'credit' ? 'income' : 'expense';
  const ok = cents > 0 && cents <= inv.openCents && /^\d{4}-\d{2}-\d{2}$/.test(date) && (kind === 'write-off' || !!reason.trim());
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await getApi().booksAdjustInvoice(inv.id, { kind, amount: cents / 100, date, reason: reason.trim() || undefined, accountId: accountId ?? undefined });
      onDone();
    } catch (e) {
      setMsg(errText(e, 'Could not save it.'));
    } finally { setBusy(false); }
  };
  return (
    <View style={{ gap: 8 }}>
      <Chips<'credit' | 'write-off'> value={kind} onChange={(k) => { setKind(k); setAccountId(null); }} options={[{ value: 'credit', label: 'Credit memo' }, { value: 'write-off', label: 'Write off short pay' }]} />
      <Muted>{kind === 'credit' ? 'The broker owes less: revenue goes down (Linehaul revenue unless you pick another income account).' : 'The broker won’t pay the rest: it goes to Bad debt and short pays.'}</Muted>
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        <Field label="Amount" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 120, flex: 1 }} />
        <Field label="Date" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
        <Field label={kind === 'credit' ? 'Why' : 'Why (optional)'} value={reason} onChangeText={setReason} placeholder={kind === 'credit' ? 'Detention refused' : 'Late fee deducted'} style={{ flex: 2, minWidth: 180 }} />
      </HStack>
      <AccountPick label={kind === 'credit' ? 'Income account (optional)' : 'Expense account (optional)'} accounts={accounts.filter((a) => a.type === type)} value={accountId} onChange={setAccountId} excludeControl />
      <HStack gap={8}>
        <Button small title={kind === 'credit' ? 'Save credit memo' : 'Write it off'} loading={busy} disabled={!ok} onPress={save} />
        <Button small variant="ghost" title="Cancel" onPress={onCancel} />
      </HStack>
      {msg ? <Banner tone="red" title="Not saved" body={msg} /> : null}
    </View>
  );
}
