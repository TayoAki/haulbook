import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../api';
import { useStore } from '../store/AppStore';
import type { BooksAccount, BooksAsset, BooksAssetIn, BooksDepMethod, BooksLoan } from '../types';
import { errText, money, typedCents } from './BooksParts';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row, SectionTitle } from './ui';

/**
 * Books › Assets (plan 17, phase 3): trucks and trailers at cost with their depreciation (it posts itself each
 * month, tagged with the truck), and the equipment loans that paid for them (payments split interest and
 * principal). Selling books the gain or loss; voids post reversals.
 */
const METHOD_LABELS: Record<BooksDepMethod, string> = {
  'straight-line': 'Straight-line', 'double-declining': 'Declining balance', 'macrs-3': 'MACRS 3-year', 'macrs-5': 'MACRS 5-year', 'macrs-7': 'MACRS 7-year',
};
const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);
type Mode = { kind: 'list' } | { kind: 'asset' } | { kind: 'loan' };

export function BooksAssets({ accounts, today, onChanged }: { accounts: BooksAccount[]; today: string; onChanged: () => void }) {
  const [nonce, setNonce] = useState(0);
  const [res, setRes] = useState<{ nonce: number; assets: BooksAsset[]; loans: BooksLoan[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: 'list' });
  const [openId, setOpenId] = useState<string | null>(null);
  const registers = accounts.filter((a) => a.register && a.active);
  useEffect(() => {
    Promise.all([getApi().booksAssets(), getApi().booksLoans()]).then(([assets, loans]) => setRes({ nonce, assets, loans }))
      .catch((e) => setErr(errText(e, 'Could not load assets.')));
  }, [nonce]);
  const data = res?.nonce === nonce ? res : null;
  const changed = () => { setMode({ kind: 'list' }); setOpenId(null); setNonce((n) => n + 1); onChanged(); };

  if (mode.kind === 'asset') return <NewAsset registers={registers} today={today} onCancel={() => setMode({ kind: 'list' })} onSaved={changed} />;
  if (mode.kind === 'loan') return <NewLoan registers={registers} today={today} onCancel={() => setMode({ kind: 'list' })} onSaved={changed} />;

  const live = (data?.assets ?? []).filter((a) => !a.voided && !a.disposedOn);
  const owed = (data?.loans ?? []).filter((l) => !l.voided).reduce((s, l) => s + l.balanceCents, 0);
  return (
    <>
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}
      <Card style={{ gap: 4 }}>
        <HStack style={{ justifyContent: 'space-between' }}><Body style={{ fontWeight: '700' }}>Trucks and trailers at cost</Body><Body style={{ fontWeight: '800' }}>{data ? money(live.reduce((s, a) => s + a.costCents, 0)) : '…'}</Body></HStack>
        <HStack style={{ justifyContent: 'space-between' }}><Body>Depreciated so far</Body><Body>{data ? money(live.reduce((s, a) => s + a.accumulatedCents, 0)) : '…'}</Body></HStack>
        <HStack style={{ justifyContent: 'space-between' }}><Body>Owed on equipment loans</Body><Body>{data ? money(owed) : '…'}</Body></HStack>
      </Card>
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        <Button small icon="add" title="Add a truck or trailer" onPress={() => setMode({ kind: 'asset' })} />
        <Button small variant="secondary" icon="add" title="Add a loan" onPress={() => setMode({ kind: 'loan' })} />
      </HStack>
      <SectionTitle title="Trucks and trailers" />
      <Card style={{ paddingVertical: 0 }}>
        {!data ? <Row label="Loading…" last /> : !data.assets.length ? <Row label="Nothing yet. Add the trucks and trailers you own." last /> : null}
        {data?.assets.map((a, i) => (
          <View key={a.id}>
            <Row
              label={`${a.name}${a.truckUnit ? ` · ${a.truckUnit}` : ''}`}
              sub={a.voided ? `Void · bought ${a.acquiredOn}` : a.disposedOn ? `Sold ${a.disposedOn}${a.proceedsCents ? ` for ${money(a.proceedsCents)}` : ''}`
                : [`Bought ${a.acquiredOn}`, METHOD_LABELS[a.method], a.thisMonthCents ? `${money(a.thisMonthCents)} this month` : null, a.endsOn ? `ends ${a.endsOn.slice(0, 7)}` : null].filter(Boolean).join(' · ')}
              value={money(a.voided || a.disposedOn ? a.costCents : a.bookValueCents)}
              right={a.voided ? <Pill label="Void" tone="neutral" /> : a.disposedOn ? <Pill label="Sold" tone="neutral" /> : a.lender ? <Pill label="Financed" tone="neutral" /> : undefined}
              onPress={a.voided ? undefined : () => setOpenId(openId === a.id ? null : a.id)}
              last={i === data.assets.length - 1 && openId !== a.id}
            />
            {openId === a.id ? <AssetDetail a={a} registers={registers} today={today} onChanged={changed} onClose={() => setOpenId(null)} /> : null}
          </View>
        ))}
      </Card>
      <SectionTitle title="Equipment loans" />
      <Card style={{ paddingVertical: 0 }}>
        {data && !data.loans.length ? <Row label="No loans" last /> : null}
        {data?.loans.map((l, i) => (
          <View key={l.id}>
            <Row
              label={`${l.lender}${l.assetName ? ` · ${l.assetName}` : l.name ? ` · ${l.name}` : ''}`}
              sub={l.voided ? 'Void' : l.balanceCents ? `${l.ratePct}% · ${money(l.paymentCents)} a month · ${l.paymentsLeft} payments left` : 'Paid off'}
              value={money(l.balanceCents)}
              right={l.voided ? <Pill label="Void" tone="neutral" /> : !l.balanceCents ? <Pill label="Paid off" tone="green" /> : undefined}
              onPress={l.voided ? undefined : () => setOpenId(openId === l.id ? null : l.id)}
              last={i === data.loans.length - 1 && openId !== l.id}
            />
            {openId === l.id ? <LoanDetail l={l} registers={registers} today={today} onChanged={changed} onClose={() => setOpenId(null)} /> : null}
          </View>
        ))}
      </Card>
      <Muted>Depreciation posts at each month end. MACRS follows IRS Table A-1 (half-year convention); ask your accountant which method your return uses.</Muted>
    </>
  );
}

function AssetDetail({ a, registers, today, onChanged, onClose }: { a: BooksAsset; registers: BooksAccount[]; today: string; onChanged: () => void; onClose: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [selling, setSelling] = useState(false);
  const [date, setDate] = useState(today);
  const [proceeds, setProceeds] = useState('');
  const [funding, setFunding] = useState(registers[0]?.id ?? '');
  const [sched, setSched] = useState<BooksAsset['schedule'] | null>(null);
  const run = async (key: string, f: () => Promise<unknown>) => {
    setBusy(key); setMsg(null);
    try { await f(); onChanged(); } catch (e) { setMsg(errText(e, 'That did not work.')); } finally { setBusy(null); }
  };
  const showSchedule = () => getApi().booksAssets(a.id).then((all) => setSched(all.find((x) => x.id === a.id)?.schedule ?? [])).catch((e) => setMsg(errText(e, 'Could not load the schedule.')));
  const cents = typedCents(proceeds);
  return (
    <View style={{ gap: 8, paddingVertical: 10 }}>
      <Muted>{[`Cost ${money(a.costCents)}`, a.salvageCents ? `salvage ${money(a.salvageCents)}` : null, `depreciated ${money(a.depreciatedCents)}`, a.openingDate ? `${money(a.priorCents)} before Books (${a.openingDate})` : null,
        a.method.startsWith('macrs') ? null : `${a.lifeMonths} months`, a.lender ? `loan from ${a.lender}` : null].filter(Boolean).join(' · ')}</Muted>
      {sched ? (
        <Card style={{ paddingVertical: 0 }}>
          {sched.filter((p) => p.cents).slice(0, 72).map((p, i, all) => <Row key={p.month} label={p.month} value={money(p.cents)} right={p.posted ? <Pill label="Posted" tone="green" /> : undefined} last={i === all.length - 1} />)}
        </Card>
      ) : null}
      {a.disposedOn ? (
        <HStack gap={8}>
          <Button small variant="secondary" title="Undo the sale" loading={busy === 'undo'} onPress={() => run('undo', () => getApi().booksUndoDisposal(a.id))} />
          <Button small variant="ghost" title="Close" onPress={onClose} />
        </HStack>
      ) : selling ? (
        <View style={{ gap: 8 }}>
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Field label="Sold or scrapped on" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
            <Field label="Sold for (0 if scrapped)" value={proceeds} onChangeText={setProceeds} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 140, flex: 1 }} />
          </HStack>
          {cents > 0 ? <Chips<string> value={funding} onChange={setFunding} options={registers.map((r) => ({ value: r.id, label: `Into ${r.name}` }))} /> : null}
          <HStack gap={8}>
            <Button small title="Record sale" disabled={!isDay(date) || Number.isNaN(cents) || (cents > 0 && !funding)} loading={busy === 'sell'}
              onPress={() => run('sell', () => getApi().booksDisposeAsset(a.id, { date, proceeds: cents / 100, fundingAccountId: cents > 0 ? funding : undefined }))} />
            <Button small variant="ghost" title="Cancel" onPress={() => setSelling(false)} />
          </HStack>
        </View>
      ) : (
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Button small variant="secondary" title={sched ? 'Hide schedule' : 'Schedule'} onPress={() => (sched ? setSched(null) : showSchedule())} />
          <Button small variant="secondary" title="Sold or scrapped" onPress={() => setSelling(true)} />
          <Button small variant="danger" title="Void" loading={busy === 'void'} onPress={() => run('void', () => getApi().booksVoidAsset(a.id))} />
          <Button small variant="ghost" title="Close" onPress={onClose} />
        </HStack>
      )}
      {msg ? <Banner tone="red" title="Not done" body={msg} /> : null}
    </View>
  );
}

function LoanDetail({ l, registers, today, onChanged, onClose }: { l: BooksLoan; registers: BooksAccount[]; today: string; onChanged: () => void; onClose: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [date, setDate] = useState(today);
  const [amount, setAmount] = useState(l.next ? (l.next.paymentCents / 100).toFixed(2) : '');
  const [funding, setFunding] = useState(registers[0]?.id ?? '');
  const run = async (key: string, f: () => Promise<unknown>) => {
    setBusy(key); setMsg(null);
    try { await f(); onChanged(); } catch (e) { setMsg(errText(e, 'That did not work.')); } finally { setBusy(null); }
  };
  const live = l.payments.filter((p) => !p.voided);
  const cents = typedCents(amount);
  return (
    <View style={{ gap: 8, paddingVertical: 10 }}>
      <Muted>{[`Borrowed ${money(l.principalCents)} on ${l.startDate}`, `${l.termMonths} months`, `interest paid ${money(l.interestPaidCents)}`, l.balanceCents ? `about ${money(l.interestLeftCents)} interest left` : null].filter(Boolean).join(' · ')}</Muted>
      {l.next ? <Muted>{`Next payment ${money(l.next.paymentCents)}: ${money(l.next.interestCents)} interest, ${money(l.next.principalCents)} principal`}</Muted> : null}
      {l.balanceCents > 0 ? (
        <>
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Field label="Paid on" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
            <Field label="Amount" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 120, flex: 1 }} />
          </HStack>
          <Chips<string> value={funding} onChange={setFunding} options={registers.map((r) => ({ value: r.id, label: `From ${r.name}` }))} />
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Button small title="Record payment" disabled={!isDay(date) || !(cents > 0) || !funding} loading={busy === 'pay'}
              onPress={() => run('pay', () => getApi().booksPayLoan(l.id, { date, amount: cents / 100, fundingAccountId: funding }))} />
            {l.funding !== 'asset' && !live.length ? <Button small variant="danger" title="Void loan" loading={busy === 'void'} onPress={() => run('void', () => getApi().booksVoidLoan(l.id))} /> : null}
            <Button small variant="ghost" title="Close" onPress={onClose} />
          </HStack>
        </>
      ) : <Button small variant="ghost" title="Close" onPress={onClose} />}
      {l.payments.length ? (
        <Card style={{ paddingVertical: 0 }}>
          {l.payments.slice(0, 24).map((p, i, all) => (
            <Row key={p.id} label={`${p.date} · ${money(p.amountCents)}`} sub={`${money(p.interestCents)} interest · ${money(p.principalCents)} principal · ${p.fundingName}`}
              right={p.voided ? <Pill label="Void" tone="neutral" /> : p.id === live[0]?.id ? <Button small variant="ghost" title="Void" loading={busy === p.id} onPress={() => run(p.id, () => getApi().booksVoidLoanPayment(p.id))} /> : undefined}
              last={i === all.length - 1} />
          ))}
        </Card>
      ) : null}
      {msg ? <Banner tone="red" title="Not done" body={msg} /> : null}
    </View>
  );
}

function NewAsset({ registers, today, onCancel, onSaved }: { registers: BooksAccount[]; today: string; onCancel: () => void; onSaved: () => void }) {
  const { data } = useStore();
  const trucks = data.trucks ?? [];
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'truck' | 'trailer' | 'other'>('truck');
  const [truckId, setTruckId] = useState('');
  const [acquiredOn, setAcquiredOn] = useState(today);
  const [cost, setCost] = useState('');
  const [method, setMethod] = useState<BooksDepMethod>('straight-line');
  const [life, setLife] = useState('60');
  const [salvage, setSalvage] = useState('');
  const [funding, setFunding] = useState<BooksAssetIn['funding']>('paid');
  const [fundingAccountId, setFundingAccountId] = useState(registers[0]?.id ?? '');
  const [lender, setLender] = useState('');
  const [principal, setPrincipal] = useState('');
  const [rate, setRate] = useState('');
  const [term, setTerm] = useState('60');
  const [openingDate, setOpeningDate] = useState(`${Number(today.slice(0, 4)) - 1}-12-31`);
  const [prior, setPrior] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const macrs = method.startsWith('macrs');
  const costC = typedCents(cost), principalC = typedCents(principal);
  const down = funding === 'loan' ? costC - principalC : 0;
  const ok = !!name.trim() && isDay(acquiredOn) && costC > 0 && (macrs || /^\d+$/.test(life.trim()))
    && (funding !== 'paid' || !!fundingAccountId)
    && (funding !== 'loan' || (!!lender.trim() && principalC > 0 && principalC <= costC && Number(rate) >= 0 && /^\d+$/.test(term.trim()) && (down === 0 || !!fundingAccountId)))
    && (funding !== 'opening' || isDay(openingDate));
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await getApi().booksAddAsset({
        name: name.trim(), kind, truckId: kind === 'truck' && truckId ? truckId : undefined, acquiredOn, cost: costC / 100, method,
        lifeMonths: macrs ? undefined : Number(life), salvage: macrs || !salvage.trim() ? undefined : typedCents(salvage) / 100, funding,
        fundingAccountId: funding === 'paid' || (funding === 'loan' && down > 0) ? fundingAccountId : undefined,
        loan: funding === 'loan' ? { lender: lender.trim(), principal: principalC / 100, ratePct: Number(rate || 0), termMonths: Number(term) } : undefined,
        openingDate: funding === 'opening' ? openingDate : undefined, prior: funding === 'opening' && prior.trim() ? typedCents(prior) / 100 : undefined,
      });
      onSaved();
    } catch (e) {
      setMsg(errText(e, 'Could not save it.'));
    } finally { setBusy(false); }
  };
  return (
    <>
      <SectionTitle title="Add a truck or trailer" />
      <Card style={{ gap: 10 }}>
        <Chips<'truck' | 'trailer' | 'other'> value={kind} onChange={setKind} options={[{ value: 'truck', label: 'Truck' }, { value: 'trailer', label: 'Trailer' }, { value: 'other', label: 'Other equipment' }]} />
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="Name" value={name} onChangeText={setName} placeholder="2022 Freightliner Cascadia" style={{ flex: 2, minWidth: 200 }} />
          <Field label="Bought on" value={acquiredOn} onChangeText={setAcquiredOn} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
          <Field label="Cost" value={cost} onChangeText={setCost} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 140, flex: 1 }} />
        </HStack>
        {kind === 'truck' && trucks.length ? (
          <>
            <Muted>Which HaulBook truck is it? Its depreciation and loan interest then count in profit by truck.</Muted>
            <Chips<string> value={truckId} onChange={setTruckId} options={[{ value: '', label: 'Not linked' }, ...trucks.map((t) => ({ value: t.id, label: t.unit }))]} />
          </>
        ) : null}
        <Body style={{ fontWeight: '600' }}>Depreciation</Body>
        <Chips<BooksDepMethod> value={method} onChange={setMethod} options={(Object.keys(METHOD_LABELS) as BooksDepMethod[]).map((m) => ({ value: m, label: METHOD_LABELS[m] }))} />
        {macrs ? <Muted>MACRS uses the IRS percentages with a half-year convention and no salvage value. Tractors for over-the-road use are usually 3-year property; trailers 5-year.</Muted> : (
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Field label="Useful life (months)" value={life} onChangeText={setLife} keyboardType="number-pad" style={{ minWidth: 140 }} />
            <Field label="Salvage value" value={salvage} onChangeText={setSalvage} keyboardType="decimal-pad" prefix="$" placeholder="0" style={{ minWidth: 140, flex: 1 }} />
          </HStack>
        )}
        <Body style={{ fontWeight: '600' }}>Paid for</Body>
        <Chips<BooksAssetIn['funding']> value={funding} onChange={setFunding}
          options={[{ value: 'paid', label: 'From a bank account or card' }, { value: 'loan', label: 'With a loan' }, { value: 'owner', label: 'By the owner' }, { value: 'opening', label: 'Owned before Books' }]} />
        {funding === 'loan' ? (
          <>
            <HStack gap={8} style={{ flexWrap: 'wrap' }}>
              <Field label="Lender" value={lender} onChangeText={setLender} placeholder="Paccar Financial" style={{ flex: 2, minWidth: 180 }} />
              <Field label="Borrowed" value={principal} onChangeText={setPrincipal} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 130, flex: 1 }} />
              <Field label="Rate (% a year)" value={rate} onChangeText={setRate} keyboardType="decimal-pad" style={{ minWidth: 110 }} />
              <Field label="Months" value={term} onChangeText={setTerm} keyboardType="number-pad" style={{ minWidth: 90 }} />
            </HStack>
            {down > 0 ? <Muted>{`Down payment ${money(down)} from:`}</Muted> : null}
          </>
        ) : null}
        {funding === 'paid' || (funding === 'loan' && down > 0) ? (
          <Chips<string> value={fundingAccountId} onChange={setFundingAccountId} options={registers.map((r) => ({ value: r.id, label: r.name }))} />
        ) : null}
        {funding === 'opening' ? (
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Field label="Books start on" value={openingDate} onChangeText={setOpeningDate} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
            <Field label="Depreciated before then" value={prior} onChangeText={setPrior} keyboardType="decimal-pad" prefix="$" placeholder="From the schedule" style={{ minWidth: 180, flex: 1 }} />
          </HStack>
        ) : null}
      </Card>
      <HStack gap={8}>
        <Button title="Save" loading={busy} disabled={!ok} onPress={save} />
        <Button variant="ghost" title="Cancel" onPress={onCancel} />
      </HStack>
      {msg ? <Banner tone="red" title="Not saved" body={msg} /> : null}
    </>
  );
}

function NewLoan({ registers, today, onCancel, onSaved }: { registers: BooksAccount[]; today: string; onCancel: () => void; onSaved: () => void }) {
  const { data } = useStore();
  const trucks = data.trucks ?? [];
  const [funding, setFunding] = useState<'cash' | 'opening'>('cash');
  const [lender, setLender] = useState('');
  const [name, setName] = useState('');
  const [principal, setPrincipal] = useState('');
  const [rate, setRate] = useState('');
  const [term, setTerm] = useState('60');
  const [startDate, setStartDate] = useState(today);
  const [fundingAccountId, setFundingAccountId] = useState(registers.find((r) => r.register === 'bank')?.id ?? '');
  const [truckId, setTruckId] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const p = typedCents(principal);
  const ok = !!lender.trim() && p > 0 && Number(rate || 0) >= 0 && /^\d+$/.test(term.trim()) && isDay(startDate) && (funding === 'opening' || !!fundingAccountId);
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await getApi().booksAddLoan({ funding, lender: lender.trim(), name: name.trim() || undefined, principal: p / 100, ratePct: Number(rate || 0), termMonths: Number(term), startDate,
        fundingAccountId: funding === 'cash' ? fundingAccountId : undefined, truckId: truckId || undefined });
      onSaved();
    } catch (e) {
      setMsg(errText(e, 'Could not save the loan.'));
    } finally { setBusy(false); }
  };
  return (
    <>
      <SectionTitle title="Add a loan" />
      <Card style={{ gap: 10 }}>
        <Chips<'cash' | 'opening'> value={funding} onChange={setFunding} options={[{ value: 'cash', label: 'Money into a bank account' }, { value: 'opening', label: 'Owed from before Books' }]} />
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="Lender" value={lender} onChangeText={setLender} placeholder="First Bank" style={{ flex: 2, minWidth: 180 }} />
          <Field label="What for" value={name} onChangeText={setName} placeholder="Trailer loan" style={{ flex: 1, minWidth: 140 }} />
        </HStack>
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label={funding === 'opening' ? 'Balance then' : 'Borrowed'} value={principal} onChangeText={setPrincipal} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 130, flex: 1 }} />
          <Field label="Rate (% a year)" value={rate} onChangeText={setRate} keyboardType="decimal-pad" style={{ minWidth: 110 }} />
          <Field label={funding === 'opening' ? 'Months left' : 'Months'} value={term} onChangeText={setTerm} keyboardType="number-pad" style={{ minWidth: 90 }} />
          <Field label={funding === 'opening' ? 'Balance as of' : 'Received on'} value={startDate} onChangeText={setStartDate} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
        </HStack>
        {funding === 'cash' ? <Chips<string> value={fundingAccountId} onChange={setFundingAccountId} options={registers.filter((r) => r.register === 'bank').map((r) => ({ value: r.id, label: `Into ${r.name}` }))} /> : null}
        {trucks.length ? <Chips<string> value={truckId} onChange={setTruckId} options={[{ value: '', label: 'No truck' }, ...trucks.map((t) => ({ value: t.id, label: t.unit }))]} /> : null}
      </Card>
      <HStack gap={8}>
        <Button title="Save loan" loading={busy} disabled={!ok} onPress={save} />
        <Button variant="ghost" title="Cancel" onPress={onCancel} />
      </HStack>
      {msg ? <Banner tone="red" title="Not saved" body={msg} /> : null}
    </>
  );
}
