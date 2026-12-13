import { useEffect, useState } from 'react';
import { Share, View } from 'react-native';
import { getApi } from '../api';
import { download } from '../lib/editors';
import type { Books1099, BooksAccount, BooksBasis, BooksHvut, BooksTaxForm, BooksTaxWorksheet, BooksVendor } from '../types';
import { errText, money } from './BooksParts';
import { Banner, Body, Button, Card, Checkbox, Chips, Field, HStack, Muted, Pill, Row, SectionTitle, Toggle } from './ui';

/**
 * Books › Taxes (plan 17, phase 3): the tax worksheet (each account on a line of the business's return), 1099 totals
 * for contractor drivers and 1099 vendors, and HVUT (Form 2290) per truck. Figures to hand an accountant, not a
 * filed return.
 */
type Part = 'worksheet' | '1099' | 'hvut';

export function BooksTaxes({ accounts, today, onChanged }: { accounts: BooksAccount[]; today: string; onChanged: () => void }) {
  const [part, setPart] = useState<Part>('worksheet');
  return (
    <>
      <Chips<Part> value={part} onChange={setPart} options={[{ value: 'worksheet', label: 'Tax worksheet' }, { value: '1099', label: '1099s' }, { value: 'hvut', label: 'HVUT (2290)' }]} />
      {part === 'worksheet' ? <Worksheet today={today} /> : null}
      {part === '1099' ? <Tens today={today} /> : null}
      {part === 'hvut' ? <Hvut accounts={accounts} today={today} onChanged={onChanged} /> : null}
    </>
  );
}

function Worksheet({ today }: { today: string }) {
  const [form, setForm] = useState<BooksTaxForm>('schedule-c');
  const [year, setYear] = useState(Number(today.slice(0, 4)));
  const [basis, setBasis] = useState<BooksBasis>('cash');
  const [nonce, setNonce] = useState(0);
  const key = `${form}|${year}|${basis}|${nonce}`;
  const [res, setRes] = useState<{ key: string; w: BooksTaxWorksheet } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [picking, setPicking] = useState<string | null>(null);
  useEffect(() => {
    getApi().booksTaxWorksheet({ form, year, basis }).then((w) => setRes({ key, w })).catch((e) => setErr(errText(e, 'Could not load the worksheet.')));
  }, [key, form, year, basis]);
  const w = res?.key === key ? res.w : null;
  const map = async (accountId: string, line: string | null | undefined) => {
    setErr(null);
    try { await getApi().booksMapTaxLine({ form, accountId, line }); setPicking(null); setNonce((n) => n + 1); } catch (e) { setErr(errText(e, 'Could not change it.')); }
  };
  return (
    <>
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}
      <Card style={{ gap: 8 }}>
        <Chips<BooksTaxForm> value={form} onChange={setForm} options={(w?.forms ?? [{ form: 'schedule-c', name: 'Schedule C' }]).map((f) => ({ value: f.form, label: f.name }))} />
        <HStack gap={8} style={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <Button small variant="ghost" title="‹" onPress={() => setYear((y) => y - 1)} />
          <Body style={{ fontWeight: '700' }}>{`Tax year ${year}`}</Body>
          <Button small variant="ghost" title="›" disabled={year >= Number(today.slice(0, 4))} onPress={() => setYear((y) => y + 1)} />
          <Chips<BooksBasis> value={basis} onChange={setBasis} options={[{ value: 'cash', label: 'Cash basis' }, { value: 'accrual', label: 'Accrual' }]} />
        </HStack>
        {w ? <Muted>{w.note}</Muted> : null}
      </Card>
      {!w ? <Muted>Loading…</Muted> : (
        <>
          {w.unmappedCount ? <Banner tone="amber" title={`${w.unmappedCount} ${w.unmappedCount === 1 ? 'account is' : 'accounts are'} not on a line`} body={`${money(w.unmappedCents)} of profit is left off. Put each account on a line below, or leave it off on purpose (a gain on equipment sold goes on Form 4797).`} /> : null}
          <SectionTitle title={w.name} />
          <Card style={{ paddingVertical: 0 }}>
            {w.lines.filter((l) => l.cents).map((l, i, all) => <Row key={l.number} label={`Line ${l.number} · ${l.label}`} value={money(l.cents)} last={i === all.length - 1} />)}
            {!w.lines.some((l) => l.cents) ? <Row label="Nothing for this year yet" last /> : null}
          </Card>
          <Muted>{`Net profit on the books: ${money(w.netCents)}`}</Muted>
          {w.accounts.length ? <SectionTitle title="Accounts" /> : null}
          {w.accounts.length ? <Card style={{ paddingVertical: 0 }}>
            {w.accounts.map((a, i) => (
              <View key={a.id}>
                <Row label={`${a.code} · ${a.name}`} sub={a.line ? `Line ${a.line}${a.mapping === 'manual' ? ' (you chose)' : ''}` : a.mapping === 'manual' ? 'Left off (you chose)' : 'Not on a line'}
                  value={money(a.cents)} right={!a.line && a.mapping !== 'manual' ? <Pill label="Pick a line" tone="amber" /> : undefined}
                  onPress={() => setPicking(picking === a.id ? null : a.id)} last={i === w.accounts.length - 1 && picking !== a.id} />
                {picking === a.id ? (
                  <View style={{ gap: 6, paddingVertical: 8 }}>
                    <Chips<string> value={a.line ?? ''} onChange={(v) => map(a.id, v === '' ? null : v === 'default' ? undefined : v)}
                      options={[...w.lines.filter((l) => l.type === a.type).map((l) => ({ value: l.number, label: `${l.number} · ${l.label}` })), { value: '', label: 'Leave off' }, { value: 'default', label: 'Back to the default' }]} />
                  </View>
                ) : null}
              </View>
            ))}
          </Card> : null}
        </>
      )}
    </>
  );
}

function Tens({ today }: { today: string }) {
  const [year, setYear] = useState(Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) <= 3 ? 1 : 0));
  const [nonce, setNonce] = useState(0);
  const key = `${year}|${nonce}`;
  const [res, setRes] = useState<{ key: string; r: Books1099; vendors: BooksVendor[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    Promise.all([getApi().books1099(year), getApi().booksVendors()]).then(([r, vendors]) => setRes({ key, r, vendors })).catch((e) => setErr(errText(e, 'Could not load 1099 totals.')));
  }, [key, year]);
  const data = res?.key === key ? res : null;
  const flag = async (v: BooksVendor, p: { is1099?: boolean; w9OnFile?: boolean }) => {
    try { await getApi().booksUpdateVendor1099(v.id, p); setNonce((n) => n + 1); } catch (e) { setErr(errText(e, 'Could not change it.')); }
  };
  const csv = async () => {
    try {
      const text = await getApi().books1099Csv(year);
      const name = `1099-${year}.csv`;
      if (!download(new TextEncoder().encode(text), name, 'text/csv')) await Share.share({ message: text, title: name });
    } catch (e) { setErr(errText(e, 'Could not download it.')); }
  };
  return (
    <>
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}
      <Card style={{ gap: 6 }}>
        <HStack gap={8} style={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <Button small variant="ghost" title="‹" onPress={() => setYear((y) => y - 1)} />
          <Body style={{ fontWeight: '700' }}>{`Paid in ${year}`}</Body>
          <Button small variant="ghost" title="›" disabled={year >= Number(today.slice(0, 4))} onPress={() => setYear((y) => y + 1)} />
          <Button small variant="secondary" icon="download-outline" title="Download CSV" disabled={!data} onPress={csv} />
        </HStack>
        {data ? <Muted>{`1099-NEC for ${data.r.reportable} ${data.r.reportable === 1 ? 'payee' : 'payees'} paid ${money(data.r.thresholdCents)} or more. Card payments are left out (the card company reports them). Taxpayer ID numbers are not kept here: collect W-9s.`}</Muted> : null}
      </Card>
      <Card style={{ paddingVertical: 0 }}>
        {!data ? <Row label="Loading…" last /> : !data.r.payees.length ? <Row label="No contractor drivers or 1099 vendors paid this year" last /> : null}
        {data?.r.payees.map((p, i) => (
          <Row key={`${p.kind}${p.id}`} label={p.name}
            sub={[p.kind === 'driver' ? `Driver (${p.payType === 'owner_operator' ? 'owner-operator' : 'contractor'})` : 'Vendor', p.reimbursementsCents ? `${money(p.reimbursementsCents)} reimbursed, not included` : null,
              p.cardCents ? `${money(p.cardCents)} by card, not included` : null, p.w9OnFile === false ? 'no W-9 on file' : null].filter(Boolean).join(' · ')}
            value={money(p.paidCents)} right={p.reportable ? <Pill label="1099" tone="amber" /> : undefined} last={i === data.r.payees.length - 1} />
        ))}
      </Card>
      {data?.vendors.length ? (
        <>
          <SectionTitle title="Vendors" />
          <Muted>Mark the vendors who get a 1099 (people and partnerships paid for services, not corporations).</Muted>
          <Card style={{ paddingVertical: 0 }}>
            {data.vendors.map((v, i) => (
              <Row key={v.id} label={v.name} last={i === data.vendors.length - 1}
                right={<HStack gap={8} style={{ alignItems: 'center' }}>
                  <Muted>1099</Muted><Toggle value={!!v.is1099} onChange={(on) => flag(v, { is1099: on })} />
                  <Muted>W-9</Muted><Toggle value={!!v.w9OnFile} onChange={(on) => flag(v, { w9OnFile: on })} />
                </HStack>} />
            ))}
          </Card>
        </>
      ) : null}
    </>
  );
}

const MONTHS = ['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'];
const MONTH_NUM = [7, 8, 9, 10, 11, 12, 1, 2, 3, 4, 5, 6];

/** Mirrors the API's hvutTax (Form 2290): shown while the office edits weights. */
function tax(weightLbs: number, month: number, suspended: boolean) {
  if (suspended || weightLbs < 55000) return 0;
  const annual = weightLbs > 75000 ? 55000 : 10000 + 2200 * Math.ceil((weightLbs - 55000) / 1000);
  const months = month >= 7 ? 19 - month : 7 - month;
  return Math.round((annual * months) / 12);
}

function Hvut({ accounts, today, onChanged }: { accounts: BooksAccount[]; today: string; onChanged: () => void }) {
  const current = Number(today.slice(5, 7)) >= 7 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) - 1;
  const [period, setPeriod] = useState(current);
  const [nonce, setNonce] = useState(0);
  const key = `${period}|${nonce}`;
  const [res, setRes] = useState<{ key: string; h: BooksHvut } | null>(null);
  const [edits, setEdits] = useState<Record<string, { weight: string; month: number; suspended: boolean; on: boolean }>>({});
  const [paidOn, setPaidOn] = useState(today);
  const registers = accounts.filter((a) => a.register && a.active);
  const [funding, setFunding] = useState(registers[0]?.id ?? '');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    getApi().booksHvut(period).then((h) => {
      setRes({ key, h });
      setEdits(Object.fromEntries(h.trucks.map((t) => [t.truckId, { weight: t.weightLbs ? String(t.weightLbs) : '', month: 7, suspended: false, on: !t.paid && (t.weightLbs ?? 0) >= 55000 }])));
    }).catch((e) => setErr(errText(e, 'Could not load HVUT.')));
  }, [key, period]);
  const h = res?.key === key ? res.h : null;
  const set = (id: string, p: Partial<{ weight: string; month: number; suspended: boolean; on: boolean }>) => setEdits((e) => ({ ...e, [id]: { ...e[id], ...p } }));
  const picked = (h?.trucks ?? []).filter((t) => !t.paid && edits[t.truckId]?.on && /^\d+$/.test(edits[t.truckId].weight));
  const total = picked.reduce((s, t) => s + tax(Number(edits[t.truckId].weight), edits[t.truckId].month, edits[t.truckId].suspended), 0);
  const record = async () => {
    setBusy('record'); setErr(null);
    try {
      await getApi().booksRecordHvut({ periodYear: period, paidOn, fundingAccountId: funding,
        lines: picked.map((t) => ({ truckId: t.truckId, weightLbs: Number(edits[t.truckId].weight), firstUsedMonth: edits[t.truckId].month, suspended: edits[t.truckId].suspended })) });
      setNonce((n) => n + 1); onChanged();
    } catch (e) { setErr(errText(e, 'Could not record it.')); } finally { setBusy(null); }
  };
  const voidIt = async (id: string) => {
    setBusy(id); setErr(null);
    try { await getApi().booksVoidHvut(id); setNonce((n) => n + 1); onChanged(); } catch (e) { setErr(errText(e, 'Could not void it.')); } finally { setBusy(null); }
  };
  return (
    <>
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}
      <Card style={{ gap: 6 }}>
        <HStack gap={8} style={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <Button small variant="ghost" title="‹" onPress={() => setPeriod((p) => p - 1)} />
          <Body style={{ fontWeight: '700' }}>{h ? h.label : `July ${period} – June ${period + 1}`}</Body>
          <Button small variant="ghost" title="›" disabled={period > current} onPress={() => setPeriod((p) => p + 1)} />
        </HStack>
        <Muted>{`Due ${h?.dueDate ?? `${period}-08-31`} for trucks on the road in July; otherwise by the end of the month after first use. $100 at 55,000 lb plus $22 per 1,000 lb over, up to $550. Suspended trucks (5,000 miles or less) owe $0 but still file. Weights default to each truck's routing weight: use the taxable gross weight.`}</Muted>
      </Card>
      <Card style={{ gap: 10 }}>
        {!h ? <Muted>Loading…</Muted> : !h.trucks.length ? <Muted>No trucks yet.</Muted> : h.trucks.map((t) => {
          const e = edits[t.truckId];
          if (!e) return null;
          return (
            <View key={t.truckId} style={{ gap: 6 }}>
              <HStack gap={8} style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                <HStack gap={8} style={{ alignItems: 'center' }}>
                  {t.paid ? null : <Checkbox label={t.unit} checked={e.on} onPress={() => set(t.truckId, { on: !e.on })} />}
                  <Body style={{ fontWeight: '700' }}>{t.unit}</Body>
                </HStack>
                {t.paid ? <Pill label={t.paid.amountCents ? `Paid ${money(t.paid.amountCents)}` : 'Filed · $0 (suspended)'} tone="green" /> : <Body style={{ fontWeight: '700' }}>{/^\d+$/.test(e.weight) ? money(tax(Number(e.weight), e.month, e.suspended)) : '—'}</Body>}
              </HStack>
              {!t.paid && e.on ? (
                <>
                  <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'center' }}>
                    <Field label="Taxable gross weight (lb)" value={e.weight} onChangeText={(v) => set(t.truckId, { weight: v.replace(/[^\d]/g, '') })} keyboardType="number-pad" style={{ minWidth: 180 }} />
                    <HStack gap={6} style={{ alignItems: 'center' }}><Toggle value={e.suspended} onChange={(v) => set(t.truckId, { suspended: v })} /><Muted>Suspended</Muted></HStack>
                  </HStack>
                  <Chips<string> value={String(e.month)} onChange={(m) => set(t.truckId, { month: Number(m) })} options={MONTHS.map((label, i) => ({ value: String(MONTH_NUM[i]), label: i === 0 ? `First used ${label}` : label }))} />
                </>
              ) : null}
            </View>
          );
        })}
      </Card>
      {picked.length ? (
        <Card style={{ gap: 8 }}>
          <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <Field label="Paid on" value={paidOn} onChangeText={setPaidOn} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
            <Body style={{ fontWeight: '800' }}>{`Total ${money(total)}`}</Body>
          </HStack>
          <Chips<string> value={funding} onChange={setFunding} options={registers.map((r) => ({ value: r.id, label: `From ${r.name}` }))} />
          <Button title={`Record HVUT for ${picked.length} ${picked.length === 1 ? 'truck' : 'trucks'}`} disabled={!funding || !/^\d{4}-\d{2}-\d{2}$/.test(paidOn)} loading={busy === 'record'} onPress={record} />
        </Card>
      ) : null}
      {h?.filings.length ? (
        <>
          <SectionTitle title="Recorded" />
          <Card style={{ paddingVertical: 0 }}>
            {h.filings.map((f, i) => (
              <Row key={f.id} label={`${f.paidOn} · ${f.lines.map((l) => l.unit).join(', ')}`} sub={f.fundingName} value={money(f.totalCents)}
                right={f.voided ? <Pill label="Void" tone="neutral" /> : <Button small variant="ghost" title="Void" loading={busy === f.id} onPress={() => voidIt(f.id)} />}
                last={i === h.filings.length - 1} />
            ))}
          </Card>
        </>
      ) : null}
    </>
  );
}
