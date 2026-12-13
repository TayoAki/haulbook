import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../api';
import type { BooksAccount, BooksPayroll as Payroll } from '../types';
import { errText, money, typedCents } from './BooksParts';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row, SectionTitle, Toggle } from './ui';

/**
 * Books › Payroll (plan 17, phase 4): office staff payroll, recorded from the payroll provider's register (HaulBook
 * doesn't calculate withholding). Each run posts wages, employer taxes, net pay and what is owed for taxes and
 * deductions; tax payments clear what is owed. Voids post reversals.
 */
const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);
type Mode = 'list' | 'run' | 'pay';

export function BooksPayroll({ accounts, today, onChanged }: { accounts: BooksAccount[]; today: string; onChanged: () => void }) {
  const [nonce, setNonce] = useState(0);
  const [res, setRes] = useState<{ nonce: number; p: Payroll } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('list');
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const banks = accounts.filter((a) => a.register === 'bank' && a.active);
  useEffect(() => {
    getApi().booksPayroll().then((p) => setRes({ nonce, p })).catch((e) => setErr(errText(e, 'Could not load payroll.')));
  }, [nonce]);
  const p = res?.nonce === nonce ? res.p : null;
  const changed = () => { setMode('list'); setOpenRun(null); setNonce((n) => n + 1); onChanged(); };
  const act = async (key: string, f: () => Promise<unknown>, fallback: string) => {
    setBusy(key); setErr(null);
    try { await f(); changed(); } catch (e) { setErr(errText(e, fallback)); } finally { setBusy(null); }
  };

  if (mode === 'run' && p) return <NewRun p={p} banks={banks} today={today} onCancel={() => setMode('list')} onSaved={changed} />;
  if (mode === 'pay' && p) return <PayTaxes p={p} banks={banks} today={today} onCancel={() => setMode('list')} onSaved={changed} />;
  const active = (p?.employees ?? []).filter((e) => e.active);
  return (
    <>
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}
      <Card style={{ gap: 4 }}>
        <HStack style={{ justifyContent: 'space-between' }}><Body style={{ fontWeight: '700' }}>Payroll taxes owed</Body><Body style={{ fontWeight: '800' }}>{p ? money(p.owed.taxesCents) : '…'}</Body></HStack>
        <HStack style={{ justifyContent: 'space-between' }}><Body>Deductions owed (benefits, retirement)</Body><Body>{p ? money(p.owed.deductionsCents) : '…'}</Body></HStack>
        <Muted>Record each run from your payroll provider’s register. HaulBook doesn’t work out withholding. Drivers are paid through statements.</Muted>
      </Card>
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        <Button small icon="add" title="Record a payroll run" disabled={!active.length} onPress={() => setMode('run')} />
        <Button small variant="secondary" title="Pay payroll taxes" disabled={!p || (!p.owed.taxesCents && !p.owed.deductionsCents)} onPress={() => setMode('pay')} />
      </HStack>
      <SectionTitle title={`Office staff · ${today.slice(0, 4)} to date`} />
      <Card style={{ paddingVertical: 0 }}>
        {p?.employees.map((e) => (
          <Row key={e.id} label={`${e.name}${e.title ? ` · ${e.title}` : ''}`} sub={e.ytd.runs ? `Gross ${money(e.ytd.grossCents)} · withheld ${money(e.ytd.withheldCents)} · ${e.ytd.runs} ${e.ytd.runs === 1 ? 'run' : 'runs'}` : 'No pay this year'}
            right={e.active ? <Button small variant="ghost" title="Left the company" loading={busy === e.id} onPress={() => act(e.id, () => getApi().booksUpdateEmployee(e.id, { active: false }), 'Could not change it.')} />
              : <HStack gap={6} style={{ alignItems: 'center' }}><Pill label="Not on payroll" tone="neutral" /><Button small variant="ghost" title="Back on payroll" loading={busy === e.id} onPress={() => act(e.id, () => getApi().booksUpdateEmployee(e.id, { active: true }), 'Could not change it.')} /></HStack>} />
        ))}
        <View style={{ paddingVertical: 10, gap: 8 }}>
          <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <Field label="Add an employee" value={name} onChangeText={setName} placeholder="Full name" style={{ flex: 2, minWidth: 180 }} />
            <Field label="Title" value={title} onChangeText={setTitle} placeholder="Dispatcher" style={{ flex: 1, minWidth: 140 }} />
            <Button small title="Add" disabled={!name.trim()} loading={busy === 'add'}
              onPress={() => act('add', async () => { await getApi().booksAddEmployee({ name: name.trim(), title: title.trim() || undefined }); setName(''); setTitle(''); }, 'Could not add them.')} />
          </HStack>
        </View>
      </Card>
      {p?.runs.length ? (
        <>
          <SectionTitle title="Payroll runs" />
          <Card style={{ paddingVertical: 0 }}>
            {p.runs.map((r, i) => (
              <View key={r.id}>
                <Row label={`${r.payDate} · ${r.reference}${r.provider ? ` · ${r.provider}` : ''}`}
                  sub={`Gross ${money(r.grossCents)} · net ${money(r.netCents)} · taxes ${money(r.withheldCents + r.employerCents)}${r.taxesPaidNow ? ' paid with the run' : ''} · ${r.fundingName}`}
                  value={money(r.grossCents + r.employerCents)} right={r.voided ? <Pill label="Void" tone="neutral" /> : undefined}
                  onPress={() => setOpenRun(openRun === r.id ? null : r.id)} last={i === p.runs.length - 1 && openRun !== r.id} />
                {openRun === r.id ? (
                  <View style={{ gap: 6, paddingVertical: 8 }}>
                    {r.lines.map((l) => <Muted key={l.employeeId}>{`${l.name}: gross ${money(l.grossCents)}, withheld ${money(l.withheldCents)}, deductions ${money(l.deductionsCents)}, employer ${money(l.employerCents)}, net ${money(l.netCents)}`}</Muted>)}
                    <HStack gap={8}>
                      {!r.voided ? <Button small variant="danger" title="Void run" loading={busy === r.id} onPress={() => act(r.id, () => getApi().booksVoidRun(r.id), 'Could not void it.')} /> : null}
                      <Button small variant="ghost" title="Close" onPress={() => setOpenRun(null)} />
                    </HStack>
                  </View>
                ) : null}
              </View>
            ))}
          </Card>
        </>
      ) : null}
      {p?.remittances.length ? (
        <>
          <SectionTitle title="Tax payments" />
          <Card style={{ paddingVertical: 0 }}>
            {p.remittances.map((m, i) => (
              <Row key={m.id} label={`${m.date}${m.memo ? ` · ${m.memo}` : ''}`} sub={`Taxes ${money(m.taxesCents)} · deductions ${money(m.deductionsCents)} · ${m.fundingName}`} value={money(m.taxesCents + m.deductionsCents)}
                right={m.voided ? <Pill label="Void" tone="neutral" /> : <Button small variant="ghost" title="Void" loading={busy === m.id} onPress={() => act(m.id, () => getApi().booksVoidRemittance(m.id), 'Could not void it.')} />}
                last={i === p.remittances.length - 1} />
            ))}
          </Card>
        </>
      ) : null}
    </>
  );
}

interface Draft { on: boolean; gross: string; withheld: string; deductions: string; employer: string }

function NewRun({ p, banks, today, onCancel, onSaved }: { p: Payroll; banks: BooksAccount[]; today: string; onCancel: () => void; onSaved: () => void }) {
  const active = p.employees.filter((e) => e.active);
  const [payDate, setPayDate] = useState(today);
  const [periodStart, setPeriodStart] = useState(new Date(Date.parse(`${today}T00:00:00Z`) - 13 * 864e5).toISOString().slice(0, 10));
  const [periodEnd, setPeriodEnd] = useState(today);
  const [reference, setReference] = useState('');
  const [provider, setProvider] = useState('');
  const [funding, setFunding] = useState(banks[0]?.id ?? '');
  const [paidNow, setPaidNow] = useState(true);
  const [lines, setLines] = useState<Record<string, Draft>>(Object.fromEntries(active.map((e) => [e.id, { on: true, gross: '', withheld: '', deductions: '', employer: '' }])));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const set = (id: string, d: Partial<Draft>) => setLines((ls) => ({ ...ls, [id]: { ...ls[id], ...d } }));
  const picked = active.filter((e) => lines[e.id]?.on);
  const c = (s: string) => typedCents(s);
  const net = (d: Draft) => c(d.gross) - c(d.withheld) - c(d.deductions);
  const ok = isDay(payDate) && isDay(periodStart) && isDay(periodEnd) && !!reference.trim() && !!funding && picked.length > 0
    && picked.every((e) => c(lines[e.id].gross) > 0 && net(lines[e.id]) >= 0 && [lines[e.id].withheld, lines[e.id].deductions, lines[e.id].employer].every((v) => !Number.isNaN(c(v)) && c(v) >= 0));
  const totals = picked.reduce((s, e) => ({ gross: s.gross + c(lines[e.id].gross), net: s.net + net(lines[e.id]), taxes: s.taxes + c(lines[e.id].withheld) + c(lines[e.id].employer) }), { gross: 0, net: 0, taxes: 0 });
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await getApi().booksRecordRun({ payDate, periodStart, periodEnd, reference: reference.trim(), provider: provider.trim() || undefined, fundingAccountId: funding, taxesPaidNow: paidNow,
        lines: picked.map((e) => ({ employeeId: e.id, gross: c(lines[e.id].gross) / 100, withheld: c(lines[e.id].withheld) / 100, deductions: c(lines[e.id].deductions) / 100, employer: c(lines[e.id].employer) / 100 })) });
      onSaved();
    } catch (e) {
      setMsg(errText(e, 'Could not record the run.'));
    } finally { setBusy(false); }
  };
  return (
    <>
      <SectionTitle title="Record a payroll run" />
      <Card style={{ gap: 10 }}>
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="Pay date" value={payDate} onChangeText={setPayDate} placeholder="YYYY-MM-DD" style={{ minWidth: 130 }} />
          <Field label="Period from" value={periodStart} onChangeText={setPeriodStart} placeholder="YYYY-MM-DD" style={{ minWidth: 130 }} />
          <Field label="to" value={periodEnd} onChangeText={setPeriodEnd} placeholder="YYYY-MM-DD" style={{ minWidth: 130 }} />
          <Field label="Register reference" value={reference} onChangeText={setReference} placeholder="Gusto run 1042" style={{ flex: 1, minWidth: 160 }} />
          <Field label="Provider" value={provider} onChangeText={setProvider} placeholder="Gusto" style={{ minWidth: 120 }} />
        </HStack>
        <Chips<string> value={funding} onChange={setFunding} options={banks.map((r) => ({ value: r.id, label: `From ${r.name}` }))} />
        <HStack gap={8} style={{ alignItems: 'center' }}><Toggle value={paidNow} onChange={setPaidNow} /><Muted>Taxes were taken from the bank with this run (most providers do this)</Muted></HStack>
      </Card>
      {active.map((e) => {
        const d = lines[e.id];
        return (
          <Card key={e.id} style={{ gap: 8 }}>
            <HStack gap={8} style={{ alignItems: 'center', justifyContent: 'space-between' }}>
              <HStack gap={8} style={{ alignItems: 'center' }}><Toggle value={d.on} onChange={(v) => set(e.id, { on: v })} /><Body style={{ fontWeight: '700' }}>{e.name}</Body></HStack>
              {d.on ? <Muted>{`Net ${Number.isNaN(net(d)) ? '—' : money(net(d))}`}</Muted> : null}
            </HStack>
            {d.on ? (
              <HStack gap={8} style={{ flexWrap: 'wrap' }}>
                <Field label="Gross" value={d.gross} onChangeText={(v) => set(e.id, { gross: v })} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 110, flex: 1 }} />
                <Field label="Taxes withheld" value={d.withheld} onChangeText={(v) => set(e.id, { withheld: v })} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 110, flex: 1 }} />
                <Field label="Other deductions" value={d.deductions} onChangeText={(v) => set(e.id, { deductions: v })} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 110, flex: 1 }} />
                <Field label="Employer taxes" value={d.employer} onChangeText={(v) => set(e.id, { employer: v })} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 110, flex: 1 }} />
              </HStack>
            ) : null}
          </Card>
        );
      })}
      <Muted>{`Gross ${money(totals.gross)} · net pay ${money(totals.net)} · taxes ${money(totals.taxes)}`}</Muted>
      <HStack gap={8}>
        <Button title="Record run" loading={busy} disabled={!ok} onPress={save} />
        <Button variant="ghost" title="Cancel" onPress={onCancel} />
      </HStack>
      {msg ? <Banner tone="red" title="Not saved" body={msg} /> : null}
    </>
  );
}

function PayTaxes({ p, banks, today, onCancel, onSaved }: { p: Payroll; banks: BooksAccount[]; today: string; onCancel: () => void; onSaved: () => void }) {
  const [date, setDate] = useState(today);
  const [taxes, setTaxes] = useState((p.owed.taxesCents / 100).toFixed(2));
  const [deductions, setDeductions] = useState((p.owed.deductionsCents / 100).toFixed(2));
  const [memo, setMemo] = useState('');
  const [funding, setFunding] = useState(banks[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const t = typedCents(taxes), d = typedCents(deductions);
  const ok = isDay(date) && !!funding && t >= 0 && d >= 0 && t + d > 0 && t <= p.owed.taxesCents && d <= p.owed.deductionsCents;
  const save = async () => {
    setBusy(true); setMsg(null);
    try { await getApi().booksRecordRemittance({ date, fundingAccountId: funding, taxes: t / 100, deductions: d / 100, memo: memo.trim() || undefined }); onSaved(); } catch (e) { setMsg(errText(e, 'Could not record it.')); } finally { setBusy(false); }
  };
  return (
    <>
      <SectionTitle title="Pay payroll taxes" />
      <Card style={{ gap: 10 }}>
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Field label="Paid on" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ minWidth: 130 }} />
          <Field label={`Taxes (owed ${money(p.owed.taxesCents)})`} value={taxes} onChangeText={setTaxes} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 150, flex: 1 }} />
          <Field label={`Deductions (owed ${money(p.owed.deductionsCents)})`} value={deductions} onChangeText={setDeductions} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 150, flex: 1 }} />
          <Field label="Note" value={memo} onChangeText={setMemo} placeholder="EFTPS 941 deposit" style={{ flex: 1, minWidth: 160 }} />
        </HStack>
        <Chips<string> value={funding} onChange={setFunding} options={banks.map((r) => ({ value: r.id, label: `From ${r.name}` }))} />
      </Card>
      <HStack gap={8}>
        <Button title="Record payment" loading={busy} disabled={!ok} onPress={save} />
        <Button variant="ghost" title="Cancel" onPress={onCancel} />
      </HStack>
      {msg ? <Banner tone="red" title="Not saved" body={msg} /> : null}
    </>
  );
}
