import { useEffect, useState } from 'react';
import { getApi } from '../api';
import { download } from '../lib/editors';
import type { BooksMonth, BooksMonthClose } from '../types';
import { errText, money } from './BooksParts';
import { Banner, Body, Button, Card, Field, HStack, Muted, Pill, Row, SectionTitle } from './ui';

/**
 * Books › Close (plan 17, phase 4): close a month once nothing blocks it (nothing can be dated in it after), and the
 * accountant export: a ZIP of CSV files for any dates, the month-close packet when the dates are a month.
 */
const shift = (period: string, by: number) => {
  const d = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)) - 1 + by, 1));
  return d.toISOString().slice(0, 7);
};
const label = (period: string) => new Date(`${period}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export function BooksClose({ today, isOwner, onChanged }: { today: string; isOwner: boolean; onChanged: () => void }) {
  const [period, setPeriod] = useState(shift(today.slice(0, 7), -1));
  const [nonce, setNonce] = useState(0);
  const key = `${period}|${nonce}`;
  const [res, setRes] = useState<{ key: string; m: BooksMonth; closes: BooksMonthClose[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [from, setFrom] = useState(`${shift(today.slice(0, 7), -1)}-01`);
  const [to, setTo] = useState(new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, 0)).toISOString().slice(0, 10));
  useEffect(() => {
    Promise.all([getApi().booksMonth(period), getApi().booksMonthCloses()]).then(([m, closes]) => setRes({ key, m, closes })).catch((e) => setErr(errText(e, 'Could not check the month.')));
  }, [key, period]);
  const data = res?.key === key ? res : null;
  const close = async () => {
    setBusy('close'); setErr(null); setMsg(null);
    try {
      const r = await getApi().booksCloseMonth(period);
      setMsg(`Closed through ${r.closedThrough}.`);
      setNonce((n) => n + 1); onChanged();
    } catch (e) { setErr(errText(e, 'Could not close the month.')); } finally { setBusy(null); }
  };
  const exportZip = async (a: string, b: string) => {
    setBusy('export'); setErr(null);
    try {
      const bytes = await getApi().booksExport(a, b);
      if (!download(bytes, `books-${a}-to-${b}.zip`, 'application/zip')) setErr('Download the export from HaulBook on the web.');
    } catch (e) { setErr(errText(e, 'Could not export.')); } finally { setBusy(null); }
  };
  const okDates = /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to) && from <= to;
  return (
    <>
      {err ? <Banner tone="red" title="Not done" body={err} /> : null}
      {msg ? <Banner tone="green" title="Done" body={msg} /> : null}
      <Card style={{ gap: 8 }}>
        <HStack gap={8} style={{ alignItems: 'center' }}>
          <Button small variant="ghost" title="‹" onPress={() => setPeriod((p) => shift(p, -1))} />
          <Body style={{ fontWeight: '700' }}>{label(period)}</Body>
          <Button small variant="ghost" title="›" disabled={period >= today.slice(0, 7)} onPress={() => setPeriod((p) => shift(p, 1))} />
          {data?.m.closed ? <Pill label="Closed" tone="green" /> : data?.m.ready ? <Pill label="Ready to close" tone="green" /> : data ? <Pill label="Not ready" tone="amber" /> : null}
        </HStack>
        {data ? <Muted>{`Revenue ${money(data.m.summary.incomeCents)} · costs ${money(data.m.summary.expenseCents)} · net ${money(data.m.summary.netCents)}`}</Muted> : <Muted>Checking…</Muted>}
      </Card>
      {data && !data.m.closed ? (
        <>
          {data.m.blockers.length ? (
            <Card style={{ paddingVertical: 0 }}>
              {data.m.blockers.map((b, i) => <Row key={i} icon="close-circle-outline" label={b} last={i === data.m.blockers.length - 1} />)}
            </Card>
          ) : null}
          {data.m.warnings.length ? (
            <>
              <Muted>Worth a look before closing (these don’t stop it):</Muted>
              <Card style={{ paddingVertical: 0 }}>
                {data.m.warnings.map((w, i) => <Row key={i} icon="alert-circle-outline" label={w} last={i === data.m.warnings.length - 1} />)}
              </Card>
            </>
          ) : null}
          <HStack gap={8} style={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <Button title={`Close ${label(period)}`} disabled={!data.m.ready || !isOwner} loading={busy === 'close'} onPress={close} />
            <Button variant="secondary" title="Month packet (ZIP)" loading={busy === 'export'} onPress={() => exportZip(data.m.from, data.m.to)} />
            {!isOwner ? <Muted>Only the company owner can close the books.</Muted> : null}
          </HStack>
          <Muted>{`Closing locks everything dated through ${data.m.to}: fixes after that are dated in the next open month.`}</Muted>
        </>
      ) : data ? (
        <HStack gap={8}><Button variant="secondary" title="Month packet (ZIP)" loading={busy === 'export'} onPress={() => exportZip(data.m.from, data.m.to)} /></HStack>
      ) : null}
      <SectionTitle title="Accountant export" />
      <Card style={{ gap: 8 }}>
        <Muted>CSV files in one ZIP: trial balance, profit and loss (accrual and cash), balance sheet, general ledger with trucks, loads and drivers, receivables, payables, assets, loans, payroll, 1099s, reconciliations and Books Check.</Muted>
        <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <Field label="From" value={from} onChangeText={setFrom} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
          <Field label="To" value={to} onChangeText={setTo} placeholder="YYYY-MM-DD" style={{ minWidth: 140 }} />
          <Button small icon="download-outline" title="Download ZIP" disabled={!okDates} loading={busy === 'export'} onPress={() => exportZip(from, to)} />
        </HStack>
      </Card>
      {data?.closes.length ? (
        <>
          <SectionTitle title="Closed months" />
          <Card style={{ paddingVertical: 0 }}>
            {data.closes.map((c, i) => (
              <Row key={c.period} label={label(c.period)} sub={`Closed ${c.closedAt.slice(0, 10)}${c.closedBy ? ` by ${c.closedBy}` : ''}`} value={money(c.summary.netCents)} last={i === data.closes.length - 1} />
            ))}
          </Card>
        </>
      ) : null}
    </>
  );
}
