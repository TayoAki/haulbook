import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../api';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row, Screen, SectionTitle } from '../components/ui';
import { AccountPick, TYPE_LABELS, errText, money } from '../components/BooksParts';
import { BooksAssets } from '../components/BooksAssets';
import { BooksBank } from '../components/BooksBank';
import { BooksBills } from '../components/BooksBills';
import { BooksClose } from '../components/BooksClose';
import { BooksCutover } from '../components/BooksCutover';
import { BooksDrivers } from '../components/BooksDrivers';
import { BooksExpenses } from '../components/BooksExpenses';
import { BooksPayroll } from '../components/BooksPayroll';
import { BooksReceivables } from '../components/BooksReceivables';
import { BooksTaxes } from '../components/BooksTaxes';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import type {
  BooksAccount, BooksAccountType, BooksBalanceSheet, BooksBasis, BooksChecks, BooksEntry, BooksLedger, BooksProfitBy, BooksProfitLoss, BooksStatus, BooksTrialBalance,
} from '../types';

/**
 * Books (plan 17): the company's own ledger. Invoices, factoring, payments, settlements and company fuel post
 * themselves; the office reads the reports, adds journal entries (opening balances, loans) and closes months.
 */
type Tab = 'pl' | 'bs' | 'tb' | 'gl' | 'expenses' | 'bills' | 'receivables' | 'drivers' | 'payroll' | 'assets' | 'taxes' | 'bank' | 'close' | 'accounts' | 'journal';
type Preset = 'month' | 'lastMonth' | 'year' | 'lastYear' | 'custom';


function periodOf(p: Preset, today: string): { from: string; to: string } {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const pad = (n: number) => String(n).padStart(2, '0');
  const lastDay = (yy: number, mm: number) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  if (p === 'month') return { from: `${y}-${pad(m)}-01`, to: today };
  if (p === 'lastMonth') {
    const yy = m === 1 ? y - 1 : y, mm = m === 1 ? 12 : m - 1;
    return { from: `${yy}-${pad(mm)}-01`, to: `${yy}-${pad(mm)}-${pad(lastDay(yy, mm))}` };
  }
  if (p === 'lastYear') return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31` };
  return { from: `${y}-01-01`, to: today };
}

export default function Books() {
  const { ready } = useStore();
  const [status, setStatus] = useState<BooksStatus | null>(null);
  const [checks, setChecks] = useState<BooksChecks | null>(null);
  const [accounts, setAccounts] = useState<BooksAccount[]>([]);
  const [tab, setTab] = useState<Tab>('pl');
  const [err, setErr] = useState<string | null>(null);
  const [preset, setPreset] = useState<Preset>('year');
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const [basis, setBasis] = useState<BooksBasis>('accrual');

  const refresh = useCallback(() => getApi().booksStatus()
    .then(async (st) => {
      setErr(null);
      setStatus(st);
      setRange((r) => r ?? periodOf('year', st.today));
      const [c, a] = await Promise.all([getApi().booksChecks(), getApi().booksAccounts()]);
      setChecks(c);
      setAccounts(a);
    })
    .catch((e) => setErr(errText(e, 'Could not open Books.'))), []);
  // Opened from a link or a refresh: wait until the saved sign-in is restored, or we'd ask the offline demo.
  useEffect(() => {
    if (ready) refresh();
  }, [ready, refresh]);

  const pick = (p: Preset) => {
    setPreset(p);
    if (p !== 'custom' && status) setRange(periodOf(p, status.today));
  };

  if (err && !status) return <Screen><Banner tone="red" title="Books is not available" body={err} /></Screen>;
  if (!status || !range) return <Screen><Muted>Opening Books…</Muted></Screen>;

  return (
    <Screen>
      <Muted>
        {`Invoices, factoring, payments, settlements and company fuel post on their own.${status.closedThrough ? ` Closed through ${status.closedThrough}.` : ''}`}
      </Muted>
      {checks && !checks.ok ? (
        <Banner tone="amber" title="Books Check found a difference" body={checks.rows.filter((r) => r.differenceCents).map((r) => `${r.label}: ${money(r.differenceCents)}`).join(' · ') || `${checks.unbalancedEntries} entries do not balance.`} />
      ) : null}
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}

      <Chips<Tab>
        value={tab}
        onChange={setTab}
        options={[
          { value: 'pl', label: 'Profit and loss' },
          { value: 'bs', label: 'Balance sheet' },
          { value: 'tb', label: 'Trial balance' },
          { value: 'gl', label: 'Ledger' },
          { value: 'expenses', label: 'Expenses' },
          { value: 'bills', label: 'Bills' },
          { value: 'receivables', label: 'Receivables' },
          { value: 'drivers', label: 'Drivers' },
          { value: 'payroll', label: 'Payroll' },
          { value: 'assets', label: 'Assets' },
          { value: 'taxes', label: 'Taxes' },
          { value: 'bank', label: 'Bank' },
          { value: 'close', label: 'Close' },
          { value: 'accounts', label: 'Accounts' },
          { value: 'journal', label: 'New entry' },
        ]}
      />

      {tab === 'pl' || tab === 'gl' || tab === 'expenses' ? (
        <Card style={{ gap: 10 }}>
          <Chips<Preset>
            value={preset}
            onChange={pick}
            options={[{ value: 'month', label: 'This month' }, { value: 'lastMonth', label: 'Last month' }, { value: 'year', label: 'This year' }, { value: 'lastYear', label: 'Last year' }, { value: 'custom', label: 'Dates' }]}
          />
          {preset === 'custom' ? <DateRange range={range} onChange={setRange} /> : <Muted>{`${range.from} to ${range.to}`}</Muted>}
        </Card>
      ) : null}

      {tab === 'pl' || tab === 'bs' || tab === 'tb' ? (
        <HStack gap={8} style={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <Chips<BooksBasis> value={basis} onChange={setBasis} options={[{ value: 'accrual', label: 'Accrual' }, { value: 'cash', label: 'Cash basis' }]} />
          <Muted style={{ flex: 1, minWidth: 220 }}>{basis === 'cash' ? 'Income when paid, costs when paid. Unpaid invoices and bills are left out.' : 'Income when invoiced, costs when billed or approved.'}</Muted>
        </HStack>
      ) : null}
      {tab === 'pl' ? <ProfitLoss range={range} basis={basis} onError={setErr} /> : null}
      {tab === 'bs' ? <BalanceSheet to={status.today} basis={basis} onError={setErr} /> : null}
      {tab === 'tb' ? <TrialBalance to={status.today} basis={basis} onError={setErr} /> : null}
      {tab === 'gl' ? <Ledger range={range} accounts={accounts} onError={setErr} onChanged={refresh} /> : null}
      {tab === 'expenses' ? <BooksExpenses accounts={accounts} range={range} today={status.today} onChanged={refresh} /> : null}
      {tab === 'bills' ? <BooksBills accounts={accounts} today={status.today} onChanged={refresh} /> : null}
      {tab === 'receivables' ? <BooksReceivables accounts={accounts} today={status.today} onChanged={refresh} /> : null}
      {tab === 'drivers' ? <BooksDrivers accounts={accounts} today={status.today} onChanged={refresh} /> : null}
      {tab === 'payroll' ? <BooksPayroll accounts={accounts} today={status.today} onChanged={refresh} /> : null}
      {tab === 'close' ? <BooksClose today={status.today} isOwner={status.isOwner} onChanged={refresh} /> : null}
      {tab === 'assets' ? <BooksAssets accounts={accounts} today={status.today} onChanged={refresh} /> : null}
      {tab === 'taxes' ? <BooksTaxes accounts={accounts} today={status.today} onChanged={refresh} /> : null}
      {tab === 'bank' ? <BooksBank accounts={accounts} today={status.today} isOwner={status.isOwner} onChanged={refresh} /> : null}
      {tab === 'accounts' ? <Accounts accounts={accounts} onChanged={refresh} status={status} checks={checks} /> : null}
      {tab === 'accounts' ? <BooksCutover today={status.today} isOwner={status.isOwner} onChanged={refresh} /> : null}
      {tab === 'journal' ? <Journal accounts={accounts} today={status.today} onPosted={() => { refresh(); setTab('gl'); }} /> : null}
    </Screen>
  );
}

function DateRange({ range, onChange }: { range: { from: string; to: string }; onChange: (r: { from: string; to: string }) => void }) {
  const [from, setFrom] = useState(range.from), [to, setTo] = useState(range.to);
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to) && from <= to;
  return (
    <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
      <Field label="From" value={from} onChangeText={setFrom} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
      <Field label="To" value={to} onChangeText={setTo} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
      <Button small title="Show" disabled={!ok} onPress={() => onChange({ from, to })} />
    </HStack>
  );
}

function Amounts({ title, rows, totalLabel, totalCents }: { title: string; rows: { id: string; code: string; name: string; cents: number }[]; totalLabel: string; totalCents: number }) {
  return (
    <>
      <SectionTitle title={title} />
      <Card style={{ paddingVertical: 0 }}>
        {rows.length ? rows.map((r) => <Row key={r.id} label={r.code ? `${r.code} · ${r.name}` : r.name} value={money(r.cents)} />) : <Row label="Nothing yet" />}
        <Row label={totalLabel} value={money(totalCents)} last />
      </Card>
    </>
  );
}

function ProfitLoss({ range, basis, onError }: { range: { from: string; to: string }; basis: BooksBasis; onError: (e: string) => void }) {
  const [by, setBy] = useState<'company' | BooksProfitBy>('company');
  const key = `${range.from}|${range.to}|${by}|${basis}`;
  const [res, setRes] = useState<{ key: string; pl: BooksProfitLoss } | null>(null);
  useEffect(() => {
    getApi().booksProfitLoss({ ...range, by: by === 'company' ? undefined : by, basis }).then((pl) => setRes({ key, pl })).catch((e) => onError(errText(e, 'Could not load the report.')));
  }, [key, range, by, basis, onError]);
  const pl = res?.key === key ? res.pl : null;
  return (
    <>
      <Chips<'company' | BooksProfitBy> value={by} onChange={setBy} options={[{ value: 'company', label: 'Whole company' }, { value: 'truck', label: 'By truck' }, { value: 'load', label: 'By load' }, { value: 'driver', label: 'By driver' }]} />
      {!pl ? <Muted>Loading…</Muted> : (
        <>
          <Card>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Body>Net profit</Body>
              <Body style={{ fontWeight: '800', color: pl.netCents < 0 ? colors.red : colors.ink }}>{money(pl.netCents)}</Body>
            </HStack>
            <Muted>{`Revenue ${money(pl.incomeCents)} · Costs ${money(pl.expenseCents)}`}</Muted>
          </Card>
          {pl.groups ? (
            <>
              <SectionTitle title={by === 'truck' ? 'By truck' : by === 'load' ? 'By load' : 'By driver'} />
              <Card style={{ paddingVertical: 0 }}>
                {pl.groups.length ? pl.groups.map((g, i) => (
                  <Row key={g.key ?? 'none'} label={g.label} sub={`Revenue ${money(g.incomeCents)} · Costs ${money(g.expenseCents)}`} value={money(g.netCents)} last={i === pl.groups!.length - 1} />
                )) : <Row label="Nothing in this period" last />}
              </Card>
              <Muted>Costs without a truck, load or driver (office, insurance not yet assigned) show as Not tagged.</Muted>
            </>
          ) : (
            <>
              <Amounts title="Income" rows={pl.income} totalLabel="Total income" totalCents={pl.incomeCents} />
              <Amounts title="Expenses" rows={pl.expense} totalLabel="Total expenses" totalCents={pl.expenseCents} />
            </>
          )}
        </>
      )}
    </>
  );
}

function BalanceSheet({ to, basis, onError }: { to: string; basis: BooksBasis; onError: (e: string) => void }) {
  const key = `${to}|${basis}`;
  const [res, setRes] = useState<{ key: string; bs: BooksBalanceSheet } | null>(null);
  useEffect(() => { getApi().booksBalanceSheet({ to, basis }).then((bs) => setRes({ key, bs })).catch((e) => onError(errText(e, 'Could not load the report.'))); }, [key, to, basis, onError]);
  const bs = res?.key === key ? res.bs : null;
  if (!bs) return <Muted>Loading…</Muted>;
  return (
    <>
      <HStack gap={8}><Muted>{`As of ${bs.to}`}</Muted>{bs.balanced ? <Pill label="Balanced" tone="green" /> : <Pill label="Out of balance" tone="red" />}</HStack>
      <Amounts title="Assets" rows={bs.assets} totalLabel="Total assets" totalCents={bs.assetsCents} />
      <Amounts title="Liabilities" rows={bs.liabilities} totalLabel="Total liabilities" totalCents={bs.liabilitiesCents} />
      <Amounts title="Equity" rows={[...bs.equity, { id: 'earnings', code: '', name: 'Earnings to date', cents: bs.earningsCents }]} totalLabel="Total equity" totalCents={bs.equityCents} />
    </>
  );
}

function TrialBalance({ to, basis, onError }: { to: string; basis: BooksBasis; onError: (e: string) => void }) {
  const key = `${to}|${basis}`;
  const [res, setRes] = useState<{ key: string; tb: BooksTrialBalance } | null>(null);
  useEffect(() => { getApi().booksTrialBalance({ to, basis }).then((tb) => setRes({ key, tb })).catch((e) => onError(errText(e, 'Could not load the report.'))); }, [key, to, basis, onError]);
  const tb = res?.key === key ? res.tb : null;
  if (!tb) return <Muted>Loading…</Muted>;
  return (
    <>
      <HStack gap={8}><Muted>{`As of ${tb.to}`}</Muted>{tb.balanced ? <Pill label="Debits equal credits" tone="green" /> : <Pill label="Out of balance" tone="red" />}</HStack>
      <Card style={{ paddingVertical: 0 }}>
        {tb.rows.map((r) => <Row key={r.id} label={`${r.code} · ${r.name}`} value={r.debitCents ? `Dr ${money(r.debitCents)}` : `Cr ${money(r.creditCents)}`} />)}
        <Row label="Totals" value={`Dr ${money(tb.debitCents)} · Cr ${money(tb.creditCents)}`} last />
      </Card>
    </>
  );
}

function Ledger({ range, accounts, onError, onChanged }: { range: { from: string; to: string }; accounts: BooksAccount[]; onError: (e: string) => void; onChanged: () => void }) {
  const [accountId, setAccountId] = useState<string | null>(null);
  const key = `${range.from}|${range.to}|${accountId ?? ''}`;
  const [res, setRes] = useState<{ key: string; gl: BooksLedger } | null>(null);
  const [entry, setEntry] = useState<BooksEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    getApi().booksLedger({ ...range, accountId: accountId ?? undefined }).then((gl) => setRes({ key, gl })).catch((e) => onError(errText(e, 'Could not load the ledger.')));
  }, [key, range, accountId, onError]);
  useEffect(() => { load(); }, [load]);
  const gl = res?.key === key ? res.gl : null;
  const open = async (id: string) => {
    try { setEntry(await getApi().booksEntry(id)); } catch (e) { onError(errText(e, 'Could not open the entry.')); }
  };
  const reverse = async () => {
    if (!entry) return;
    setBusy(true);
    try {
      await getApi().booksReverse(entry.id);
      setEntry(null);
      load();
      onChanged();
    } catch (e) {
      onError(errText(e, 'Could not reverse the entry.'));
    } finally {
      setBusy(false);
    }
  };
  const chosen = accounts.find((a) => a.id === accountId);
  return (
    <>
      <AccountPick label="Account" accounts={accounts} value={accountId} onChange={setAccountId} allowAll />
      {entry ? (
        <Card style={{ gap: 8 }}>
          <HStack style={{ justifyContent: 'space-between' }}>
            <Body style={{ fontWeight: '700', flex: 1 }}>{entry.description}</Body>
            <Muted>{entry.date}</Muted>
          </HStack>
          {entry.lines.map((l) => (
            <HStack key={l.id} style={{ justifyContent: 'space-between' }}>
              <Body style={{ flex: 1 }}>{`${l.code} · ${l.name}${l.memo ? ` · ${l.memo}` : ''}`}</Body>
              <Body>{l.debitCents ? `Dr ${money(l.debitCents)}` : `Cr ${money(l.creditCents)}`}</Body>
            </HStack>
          ))}
          <Muted>
            {entry.source === 'sync' ? 'Posted from HaulBook. Change the invoice, settlement or fuel purchase and Books follows.'
              : entry.reversedBy ? 'Reversed.' : entry.source === 'reverse' ? 'This is a reversal.' : 'Entries never change. Reverse it and post a new one to fix it.'}
          </Muted>
          <HStack gap={8}>
            {entry.source !== 'sync' && entry.source !== 'reverse' && !entry.reversedBy ? <Button small variant="danger" title="Reverse" loading={busy} onPress={reverse} /> : null}
            <Button small variant="ghost" title="Close" onPress={() => setEntry(null)} />
          </HStack>
        </Card>
      ) : null}
      {!gl ? <Muted>Loading…</Muted> : gl.accounts.length ? gl.accounts.map((a) => (
        <View key={a.id} style={{ gap: 8 }}>
          <SectionTitle title={`${a.code} · ${a.name}`} />
          <Card style={{ paddingVertical: 0 }}>
            <Row label="Opening balance" value={money(a.openingCents)} />
            {a.lines.map((l) => (
              <Row key={l.id} label={l.description} sub={`${l.date}${l.memo ? ` · ${l.memo}` : ''} · balance ${money(l.balanceCents)}`} value={l.debitCents ? `Dr ${money(l.debitCents)}` : `Cr ${money(l.creditCents)}`} onPress={() => open(l.entryId)} />
            ))}
            <Row label="Closing balance" value={money(a.closingCents)} last />
          </Card>
        </View>
      )) : <Muted>{chosen ? 'No activity on this account in the period.' : 'No activity in the period.'}</Muted>}
    </>
  );
}

function Accounts({ accounts, onChanged, status, checks }: { accounts: BooksAccount[]; onChanged: () => void; status: BooksStatus; checks: BooksChecks | null }) {
  const [code, setCode] = useState(''), [name, setName] = useState('');
  const [type, setType] = useState<BooksAccountType>('expense');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [through, setThrough] = useState('');
  const add = async () => {
    setBusy('add'); setMsg(null);
    try {
      await getApi().booksAddAccount({ code: code.trim(), name: name.trim(), type });
      setCode(''); setName(''); setMsg('Account added.');
      onChanged();
    } catch (e) {
      setMsg(errText(e, 'Could not add the account.'));
    } finally { setBusy(null); }
  };
  const close = async () => {
    setBusy('close'); setMsg(null);
    try {
      await getApi().booksClose(through.trim());
      setMsg(`Books closed through ${through.trim()}.`);
      onChanged();
    } catch (e) {
      setMsg(errText(e, 'Could not close the books.'));
    } finally { setBusy(null); }
  };
  return (
    <>
      {(['asset', 'liability', 'equity', 'income', 'expense'] as BooksAccountType[]).map((t) => {
        const rows = accounts.filter((a) => a.type === t);
        return (
          <View key={t} style={{ gap: 8 }}>
            <SectionTitle title={TYPE_LABELS[t]} />
            <Card style={{ paddingVertical: 0 }}>
              {rows.map((a, i) => (
                <Row key={a.id} label={`${a.code} · ${a.name}`} sub={a.control ? 'Kept by HaulBook' : !a.active ? 'Off' : undefined}
                  value={money(t === 'asset' || t === 'expense' ? a.balanceCents : -a.balanceCents)} last={i === rows.length - 1} />
              ))}
            </Card>
          </View>
        );
      })}
      <SectionTitle title="Add an account" />
      <Card style={{ gap: 10 }}>
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="Code" value={code} onChangeText={setCode} placeholder="5450" style={{ minWidth: 100 }} />
          <Field label="Name" value={name} onChangeText={setName} placeholder="Truck washes" style={{ flex: 1, minWidth: 200 }} />
        </HStack>
        <Chips<BooksAccountType> value={type} onChange={setType} options={(['asset', 'liability', 'equity', 'income', 'expense'] as BooksAccountType[]).map((t) => ({ value: t, label: TYPE_LABELS[t] }))} />
        <Button small title="Add account" loading={busy === 'add'} disabled={!code.trim() || !name.trim()} onPress={add} />
      </Card>
      <SectionTitle title="Books Check" />
      <Card style={{ paddingVertical: 0 }}>
        {checks?.rows.map((r, i) => (
          <Row key={r.key} label={r.label} sub={`Ledger ${money(r.ledgerCents)} · HaulBook ${money(r.recordsCents)}`} right={<Pill label={r.differenceCents ? money(r.differenceCents) : 'Ties out'} tone={r.differenceCents ? 'red' : 'green'} />} last={i === checks.rows.length - 1} />
        ))}
      </Card>
      {status.isOwner ? (
        <>
          <SectionTitle title="Close the books" />
          <Card style={{ gap: 10 }}>
            <Muted>{status.closedThrough ? `Closed through ${status.closedThrough}. Nothing can be dated on or before it.` : 'Close a month once it is reviewed, so nothing more is dated in it. Later changes from HaulBook post on the first open day.'}</Muted>
            <HStack gap={8} style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <Field label="Close through" value={through} onChangeText={setThrough} placeholder="YYYY-MM-DD" style={{ minWidth: 160 }} />
              <Button small variant="secondary" title="Close" loading={busy === 'close'} disabled={!/^\d{4}-\d{2}-\d{2}$/.test(through.trim())} onPress={close} />
            </HStack>
          </Card>
        </>
      ) : null}
      {msg ? <Muted>{msg}</Muted> : null}
    </>
  );
}

interface DraftLine { accountId: string | null; debit: string; credit: string; memo: string }
const blank = (): DraftLine => ({ accountId: null, debit: '', credit: '', memo: '' });
const toCents = (s: string) => (s.trim() ? Math.round(Number(s.replace(/[$,\s]/g, '')) * 100) : 0);

function Journal({ accounts, today, onPosted }: { accounts: BooksAccount[]; today: string; onPosted: () => void }) {
  const [date, setDate] = useState(today);
  const [description, setDescription] = useState('');
  const [lines, setLines] = useState<DraftLine[]>([blank(), blank()]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const set = (i: number, patch: Partial<DraftLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const debits = lines.reduce((s, l) => s + toCents(l.debit), 0), credits = lines.reduce((s, l) => s + toCents(l.credit), 0);
  const filled = lines.filter((l) => l.accountId && (toCents(l.debit) || toCents(l.credit)));
  const numbersOk = lines.every((l) => !Number.isNaN(toCents(l.debit)) && !Number.isNaN(toCents(l.credit)));
  const ok = numbersOk && filled.length >= 2 && debits === credits && debits > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date);
  const postIt = async () => {
    setBusy(true); setMsg(null);
    try {
      await getApi().booksJournal({ date, description: description.trim(), lines: filled.map((l) => ({ accountId: l.accountId!, debit: toCents(l.debit) / 100 || undefined, credit: toCents(l.credit) / 100 || undefined, memo: l.memo.trim() || undefined })) });
      setLines([blank(), blank()]); setDescription('');
      onPosted();
    } catch (e) {
      setMsg(errText(e, 'Could not post the entry.'));
    } finally { setBusy(false); }
  };
  return (
    <>
      <Muted>For what HaulBook doesn't record itself: opening balances, owner money in or out, loans. Receivables, factor reserve and driver pay payable follow invoices and settlements, so they aren't offered here.</Muted>
      <Card style={{ gap: 10 }}>
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="Date" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
          <Field label="Description" value={description} onChangeText={setDescription} placeholder="Opening bank balance" style={{ flex: 1, minWidth: 220 }} />
        </HStack>
      </Card>
      {lines.map((l, i) => (
        <Card key={i} style={{ gap: 8 }}>
          <AccountPick label={`Line ${i + 1}`} accounts={accounts} value={l.accountId} onChange={(id) => set(i, { accountId: id })} excludeControl />
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Field label="Debit" value={l.debit} onChangeText={(v) => set(i, { debit: v, credit: v ? '' : l.credit })} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 120, flex: 1 }} />
            <Field label="Credit" value={l.credit} onChangeText={(v) => set(i, { credit: v, debit: v ? '' : l.debit })} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 120, flex: 1 }} />
            <Field label="Memo" value={l.memo} onChangeText={(v) => set(i, { memo: v })} style={{ minWidth: 160, flex: 2 }} />
          </HStack>
          {lines.length > 2 ? <Button small variant="ghost" title="Remove line" onPress={() => setLines((ls) => ls.filter((_, j) => j !== i))} /> : null}
        </Card>
      ))}
      <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'center' }}>
        <Button small variant="secondary" title="Add line" icon="add" onPress={() => setLines((ls) => [...ls, blank()])} />
        <Muted>{`Debits ${money(debits)} · Credits ${money(credits)}${debits !== credits ? ` · off by ${money(Math.abs(debits - credits))}` : ''}`}</Muted>
      </HStack>
      <Button title="Post entry" loading={busy} disabled={!ok} onPress={postIt} />
      {msg ? <Banner tone="red" title="Not posted" body={msg} /> : null}
    </>
  );
}
