import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../api';
import { useStore } from '../store/AppStore';
import type { BooksAccount, BooksAgingBucket, BooksApAging, BooksBill, BooksBillPayment, BooksVendor } from '../types';
import { AccountPick, errText, money, typedCents } from './BooksParts';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row, SectionTitle } from './ui';

/**
 * Books › Bills (plan 17, phase 2b): what the company owes vendors. Enter a bill when it arrives (it counts as an
 * expense then, and as owed in Accounts payable), pay one vendor's bills from a bank account or card, and see what is
 * past due. Voids post reversals.
 */
type Filter = 'open' | 'paid' | 'void' | 'all';
const BUCKETS: { key: BooksAgingBucket; label: string }[] = [
  { key: 'current', label: 'Not due' }, { key: '1-30', label: '1–30 late' }, { key: '31-60', label: '31–60' }, { key: '61-90', label: '61–90' }, { key: '90+', label: 'Over 90' },
];
interface DraftLine { accountId: string | null; amount: string; memo: string; truckId: string }
const blank = (): DraftLine => ({ accountId: null, amount: '', memo: '', truckId: '' });
const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);

export function BooksBills({ accounts, today, onChanged }: { accounts: BooksAccount[]; today: string; onChanged: () => void }) {
  const [filter, setFilter] = useState<Filter>('open');
  const [nonce, setNonce] = useState(0);
  const key = `${filter}|${nonce}`;
  const [res, setRes] = useState<{ key: string; bills: BooksBill[]; aging: BooksApAging; vendors: BooksVendor[]; payments: BooksBillPayment[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [mode, setMode] = useState<'list' | 'new' | 'pay'>('list');
  const [payFor, setPayFor] = useState<{ vendorId: string; billId?: string } | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    Promise.all([getApi().booksBills(filter), getApi().booksApAging(), getApi().booksVendors(), getApi().booksBillPayments()])
      .then(([bills, aging, vendors, payments]) => setRes({ key, bills, aging, vendors, payments }))
      .catch((e) => setErr(errText(e, 'Could not load bills.')));
  }, [key, filter]);
  const data = res?.key === key ? res : null;
  const done = () => { setMode('list'); setPayFor(null); setNonce((n) => n + 1); onChanged(); };
  const act = async (id: string, f: () => Promise<unknown>, fallback: string) => {
    setBusy(id); setErr(null);
    try { await f(); setOpenId(null); done(); } catch (e) { setErr(errText(e, fallback)); } finally { setBusy(null); }
  };

  if (mode === 'new') return <NewBill accounts={accounts} vendors={res?.vendors ?? []} today={today} onCancel={() => setMode('list')} onSaved={done} />;
  if (mode === 'pay' && res) {
    return <PayBills accounts={accounts} vendors={res.vendors.filter((v) => v.owedCents > 0)} start={payFor} today={today} onCancel={() => { setMode('list'); setPayFor(null); }} onSaved={done} />;
  }

  return (
    <>
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}
      <Card style={{ gap: 8 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ fontWeight: '700' }}>Owed to vendors</Body>
          <Body style={{ fontWeight: '800' }}>{data ? money(data.aging.totalCents) : '…'}</Body>
        </HStack>
        {data ? (
          <HStack gap={6} style={{ flexWrap: 'wrap' }}>
            {BUCKETS.map((b) => <Pill key={b.key} label={`${b.label} ${money(data.aging.buckets[b.key])}`} tone={b.key === 'current' || !data.aging.buckets[b.key] ? 'neutral' : 'amber'} />)}
          </HStack>
        ) : null}
      </Card>
      <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'center' }}>
        <Button small icon="add" title="Enter a bill" onPress={() => setMode('new')} />
        <Button small variant="secondary" icon="card-outline" title="Pay bills" disabled={!data?.vendors.some((v) => v.owedCents > 0)} onPress={() => setMode('pay')} />
      </HStack>
      <Chips<Filter> value={filter} onChange={setFilter} options={[{ value: 'open', label: 'To pay' }, { value: 'paid', label: 'Paid' }, { value: 'void', label: 'Void' }, { value: 'all', label: 'All' }]} />
      <Card style={{ paddingVertical: 0 }}>
        {!data ? <Row label="Loading…" last /> : !data.bills.length ? <Row label={filter === 'open' ? 'Nothing to pay' : 'No bills'} last /> : null}
        {data?.bills.map((b, i) => (
          <View key={b.id}>
            <Row
              label={`${b.vendor}${b.number ? ` · #${b.number}` : ''}`}
              sub={[b.date, b.status === 'void' ? 'void' : b.openCents ? `due ${b.dueDate}${b.daysPastDue ? ` · ${b.daysPastDue} days late` : ''}` : 'paid', b.memo].filter(Boolean).join(' · ')}
              value={money(b.status === 'open' || b.status === 'partial' ? b.openCents : b.totalCents)}
              right={b.status === 'partial' ? <Pill label="Part paid" tone="amber" /> : b.status === 'void' ? <Pill label="Void" tone="neutral" /> : b.daysPastDue ? <Pill label="Late" tone="red" /> : undefined}
              onPress={() => setOpenId(openId === b.id ? null : b.id)}
              last={i === data.bills.length - 1 && openId !== b.id}
            />
            {openId === b.id ? (
              <View style={{ gap: 8, paddingVertical: 10 }}>
                {b.lines.map((l, j) => <Muted key={j}>{`${l.code ?? ''} ${l.name ?? ''} · ${money(l.amountCents)}${l.memo ? ` · ${l.memo}` : ''}`}</Muted>)}
                <Muted>{`Total ${money(b.totalCents)} · paid ${money(b.paidCents)}`}</Muted>
                <HStack gap={8}>
                  {b.openCents > 0 ? <Button small title="Pay this bill" onPress={() => { setPayFor({ vendorId: b.vendorId, billId: b.id }); setMode('pay'); }} /> : null}
                  {b.status === 'open' ? <Button small variant="danger" title="Void" loading={busy === b.id} onPress={() => act(b.id, () => getApi().booksVoidBill(b.id), 'Could not void the bill.')} /> : null}
                  <Button small variant="ghost" title="Close" onPress={() => setOpenId(null)} />
                </HStack>
              </View>
            ) : null}
          </View>
        ))}
      </Card>
      {data?.payments.length ? (
        <>
          <SectionTitle title="Payments" />
          <Card style={{ paddingVertical: 0 }}>
            {data.payments.slice(0, 25).map((p, i, all) => (
              <Row key={p.id} label={p.vendor} sub={[p.date, p.fundingName, p.reference, p.bills.map((x) => (x.number ? `#${x.number}` : '')).filter(Boolean).join(', ') || `${p.bills.length} ${p.bills.length === 1 ? 'bill' : 'bills'}`].filter(Boolean).join(' · ')}
                value={money(p.totalCents)}
                right={p.voided ? <Pill label="Void" tone="neutral" /> : <Button small variant="ghost" title="Void" loading={busy === p.id} onPress={() => act(p.id, () => getApi().booksVoidBillPayment(p.id), 'Could not void the payment.')} />}
                last={i === all.length - 1} />
            ))}
          </Card>
          <Muted>A payment matched to a bank line or on a reconciled statement can’t be voided until that is undone.</Muted>
        </>
      ) : null}
    </>
  );
}

function NewBill({ accounts, vendors, today, onCancel, onSaved }: { accounts: BooksAccount[]; vendors: BooksVendor[]; today: string; onCancel: () => void; onSaved: () => void }) {
  const { data } = useStore();
  const trucks = data.trucks ?? [];
  const [vendor, setVendor] = useState('');
  const [terms, setTerms] = useState('');
  const [number, setNumber] = useState('');
  const [date, setDate] = useState(today);
  const [due, setDue] = useState('');
  const [memo, setMemo] = useState('');
  const [lines, setLines] = useState<DraftLine[]>([blank()]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const known = vendors.find((v) => v.name.toLowerCase() === vendor.trim().toLowerCase());
  const matches = vendor.trim() && !known ? vendors.filter((v) => v.name.toLowerCase().includes(vendor.trim().toLowerCase())).slice(0, 5) : [];
  const set = (i: number, p: Partial<DraftLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...p } : l)));
  const total = lines.reduce((s, l) => s + typedCents(l.amount), 0);
  const termsOk = !terms.trim() || /^\d{1,3}$/.test(terms.trim());
  const ok = !!vendor.trim() && isDay(date) && (!due.trim() || isDay(due.trim())) && termsOk && lines.every((l) => l.accountId && typedCents(l.amount) > 0) && !Number.isNaN(total);
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await getApi().booksAddBill({
        vendor: vendor.trim(), termsDays: !known && terms.trim() ? Number(terms) : undefined, number: number.trim() || undefined, date, dueDate: due.trim() || undefined, memo: memo.trim() || undefined,
        lines: lines.map((l) => ({ accountId: l.accountId!, amount: typedCents(l.amount) / 100, memo: l.memo.trim() || undefined, truckId: l.truckId || undefined })),
      });
      onSaved();
    } catch (e) {
      setMsg(errText(e, 'Could not save the bill.'));
    } finally { setBusy(false); }
  };
  return (
    <>
      <SectionTitle title="New bill" />
      <Card style={{ gap: 10 }}>
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="From (vendor)" value={vendor} onChangeText={setVendor} placeholder="Peterbilt of Dallas" style={{ flex: 2, minWidth: 200 }} />
          <Field label="Bill number" value={number} onChangeText={setNumber} placeholder="Their invoice #" style={{ flex: 1, minWidth: 140 }} />
        </HStack>
        {matches.length ? <Chips<string> value="" onChange={(v) => setVendor(v)} options={matches.map((v) => ({ value: v.name, label: v.name }))} /> : null}
        {vendor.trim() && !known ? (
          <Field label="Payment terms for this new vendor (days)" value={terms} onChangeText={setTerms} keyboardType="number-pad" placeholder="30" style={{ maxWidth: 260 }} />
        ) : known?.termsDays != null ? <Muted>{`${known.name} gives ${known.termsDays} days to pay.`}</Muted> : null}
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="Bill date" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
          <Field label="Due" value={due} onChangeText={setDue} placeholder="From the terms" style={{ minWidth: 140 }} />
          <Field label="Note" value={memo} onChangeText={setMemo} placeholder="Brake job" style={{ flex: 1, minWidth: 160 }} />
        </HStack>
      </Card>
      {lines.map((l, i) => (
        <Card key={i} style={{ gap: 8 }}>
          <AccountPick label={`For (line ${i + 1})`} accounts={accounts.filter((a) => !a.register)} value={l.accountId} onChange={(id) => set(i, { accountId: id })} excludeControl />
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Field label="Amount" value={l.amount} onChangeText={(v) => set(i, { amount: v })} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 120, flex: 1 }} />
            <Field label="Memo" value={l.memo} onChangeText={(v) => set(i, { memo: v })} style={{ minWidth: 160, flex: 2 }} />
          </HStack>
          {trucks.length ? <Chips<string> value={l.truckId} onChange={(v) => set(i, { truckId: v })} options={[{ value: '', label: 'No truck' }, ...trucks.map((t) => ({ value: t.id, label: t.unit }))]} /> : null}
          {lines.length > 1 ? <Button small variant="ghost" title="Remove line" onPress={() => setLines((ls) => ls.filter((_, j) => j !== i))} /> : null}
        </Card>
      ))}
      <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'center' }}>
        <Button small variant="secondary" icon="add" title="Split into another line" onPress={() => setLines((ls) => [...ls, blank()])} />
        <Muted>{`Total ${Number.isNaN(total) ? '—' : money(total)}`}</Muted>
      </HStack>
      <HStack gap={8}>
        <Button title="Save bill" loading={busy} disabled={!ok} onPress={save} />
        <Button variant="ghost" title="Cancel" onPress={onCancel} />
      </HStack>
      {msg ? <Banner tone="red" title="Not saved" body={msg} /> : null}
    </>
  );
}

function PayBills({ accounts, vendors, start, today, onCancel, onSaved }: {
  accounts: BooksAccount[]; vendors: BooksVendor[]; start: { vendorId: string; billId?: string } | null; today: string; onCancel: () => void; onSaved: () => void;
}) {
  const registers = accounts.filter((a) => a.register && a.active);
  const [vendorId, setVendorId] = useState(start?.vendorId ?? vendors[0]?.id ?? '');
  const [res, setRes] = useState<{ vendorId: string; bills: BooksBill[] } | null>(null);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [date, setDate] = useState(today);
  const [funding, setFunding] = useState(registers[0]?.id ?? '');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!vendorId) return;
    getApi().booksBills('open').then((all) => {
      const bills = all.filter((b) => b.vendorId === vendorId);
      setRes({ vendorId, bills });
      // Pay everything open, or only the bill picked.
      setAmounts(Object.fromEntries(bills.map((b) => [b.id, !start?.billId || start.billId === b.id ? (b.openCents / 100).toFixed(2) : ''])));
    }).catch((e) => setMsg(errText(e, 'Could not load the bills.')));
  }, [vendorId, start?.billId]);
  const bills = res?.vendorId === vendorId ? res.bills : null;
  const picked = (bills ?? []).map((b) => ({ b, cents: typedCents(amounts[b.id] ?? '') })).filter((x) => x.cents !== 0);
  const total = picked.reduce((s, x) => s + x.cents, 0);
  const ok = !!funding && isDay(date) && picked.length > 0 && picked.every((x) => x.cents > 0 && x.cents <= x.b.openCents);
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await getApi().booksPayBills({ date, fundingAccountId: funding, reference: reference.trim() || undefined, bills: picked.map((x) => ({ billId: x.b.id, amount: x.cents / 100 })) });
      onSaved();
    } catch (e) {
      setMsg(errText(e, 'Could not record the payment.'));
    } finally { setBusy(false); }
  };
  return (
    <>
      <SectionTitle title="Pay bills" />
      <Card style={{ gap: 10 }}>
        <Body style={{ fontWeight: '600' }}>Vendor</Body>
        <Chips<string> value={vendorId} onChange={setVendorId} options={vendors.map((v) => ({ value: v.id, label: `${v.name} · ${money(v.owedCents)}` }))} />
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="Date paid" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
          <Field label="Check or reference" value={reference} onChangeText={setReference} placeholder="Check 1044" style={{ flex: 1, minWidth: 160 }} />
        </HStack>
        <Body style={{ fontWeight: '600' }}>Paid from</Body>
        {registers.length ? <Chips<string> value={funding} onChange={setFunding} options={registers.map((r) => ({ value: r.id, label: `${r.name}${r.register === 'card' ? ' (card)' : ''}` }))} /> : <Muted>Add a bank account or card in the Bank tab first.</Muted>}
      </Card>
      <Card style={{ gap: 8 }}>
        {!bills ? <Muted>Loading…</Muted> : bills.map((b) => (
          <HStack key={b.id} gap={8} style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <View style={{ flex: 2, minWidth: 180 }}>
              <Body>{`${b.number ? `#${b.number}` : 'Bill'} · ${b.date}`}</Body>
              <Muted>{`Owed ${money(b.openCents)} · due ${b.dueDate}`}</Muted>
            </View>
            <Field label="Pay" value={amounts[b.id] ?? ''} onChangeText={(v) => setAmounts((a) => ({ ...a, [b.id]: v }))} keyboardType="decimal-pad" prefix="$" style={{ flex: 1, minWidth: 120 }} />
          </HStack>
        ))}
        <Muted>{`Total ${Number.isNaN(total) ? '—' : money(total)}`}</Muted>
      </Card>
      <HStack gap={8}>
        <Button title="Record payment" loading={busy} disabled={!ok} onPress={save} />
        <Button variant="ghost" title="Cancel" onPress={onCancel} />
      </HStack>
      {msg ? <Banner tone="red" title="Not saved" body={msg} /> : null}
    </>
  );
}
