import * as WebBrowser from 'expo-web-browser';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { factorApi, type FactorField, type FactorImport, type FactorPreview, type FactorRow } from '../api/http';
import { Table } from '../components/Table';
import { AdminPage, Banner, Body, Button, Card, Checkbox, Chips, Empty, Field, H2, HStack, Muted, Pill, Screen, SectionTitle, useWide } from '../components/ui';
import { fmtDayTime, formatMoney } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';

const FIELD_LABELS: Record<FactorField, string> = {
  invoiceNumber: 'Invoice #', loadNumber: 'Load / PO #', scheduleNumber: 'Schedule #', debtor: 'Broker (debtor)', status: 'Status',
  invoiceAmount: 'Invoice amount', advance: 'Advance', reserve: 'Reserve', fees: 'Fees', paidAmount: 'Paid amount',
  fundedDate: 'Funded date', paidDate: 'Paid date', date: 'Date',
};
const FIELDS = Object.keys(FIELD_LABELS) as FactorField[];
const TIER: Record<string, string> = { invoice: 'by invoice #', load: 'by load #', amount: 'by amount, broker, date', picked: 'picked' };
const msg = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

/** Web: pick a CSV or Excel file and read it as base64. */
function pickStatement(): Promise<{ name: string; base64: string } | null> {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return resolve(null);
      const bytes = new Uint8Array(await f.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      resolve({ name: f.name, base64: btoa(bin) });
    };
    input.click();
  });
}

const amountOf = (r: FactorRow) => (r.kind === 'paid' ? r.paidAmount ?? r.invoiceAmount : r.kind === 'funded' ? r.advance ?? r.invoiceAmount : r.paidAmount ?? r.advance ?? r.invoiceAmount);
const actionPill = (r: FactorRow, skipped: boolean): { label: string; tone: 'green' | 'blue' | 'red' | 'neutral' | 'amber' } => {
  if (skipped) return { label: 'Skip', tone: 'neutral' };
  if (r.action === 'fund') return { label: 'Mark funded', tone: 'blue' };
  if (r.action === 'pay') return { label: 'Mark paid', tone: 'green' };
  if (r.action === 'chargeback') return { label: 'Flag problem', tone: 'red' };
  return { label: r.candidates.length ? 'Pick invoice' : 'No change', tone: r.candidates.length ? 'amber' : 'neutral' };
};

/**
 * Billing › Invoiced › Import factor statement. Upload the factor's purchase / funding / remittance report (CSV or
 * Excel), check the columns and the invoice each row matched, then apply: funded, paid, or a chargeback flagged.
 * Rows already applied are skipped, so the same report can be uploaded again. Each import can be undone.
 */
export default function FactorImportScreen() {
  const wide = useWide();
  const params = useLocalSearchParams<{ id?: string }>();
  const { session, data, refresh } = useStore();
  const token = session?.mode === 'live' ? session.token ?? null : null;
  const [typed, setFactor] = useState<string | null>(null);
  const factor = typed ?? data.settings?.factorName ?? '';
  const [file, setFile] = useState<{ name: string; base64?: string; csv?: string }>({ name: '' });
  const [prev, setPrev] = useState<FactorPreview | null>(null);
  const [mapping, setMapping] = useState<Partial<Record<FactorField, string>>>({});
  const [editCols, setEditCols] = useState(false);
  const [skip, setSkip] = useState<Set<number>>(new Set());
  const [pick, setPick] = useState<Record<number, string>>({});
  const [history, setHistory] = useState<FactorImport[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    if (!token) return;
    try { setHistory((await factorApi.list(token)).imports); } catch (e) { setErr(msg(e)); }
  }, [token]);
  useEffect(() => {
    if (token) factorApi.list(token).then((r) => setHistory(r.imports), (e) => setErr(msg(e)));
  }, [token]);
  const show = (p: FactorPreview) => { setPrev(p); setMapping(p.mapping); setSkip(new Set()); setPick({}); setEditCols(p.layout === 'guessed' && p.problems.length > 0); };
  useEffect(() => {
    if (token && params.id) factorApi.get(token, params.id).then((p) => show(p), (e) => setErr(msg(e)));
  }, [token, params.id]);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setErr(null); setNote(null);
    try { await fn(); } catch (e) { setErr(msg(e)); } finally { setBusy(null); }
  };
  const upload = () => run('upload', async () => {
    show(await factorApi.upload(token!, { ...(file.base64 ? { file: file.base64 } : { csv: file.csv }), filename: file.name || undefined, factor: factor.trim() || undefined }));
  });
  const remap = (m: Partial<Record<FactorField, string>>) => run('map', async () => { setMapping(m); show(await factorApi.preview(token!, prev!.id, { mapping: m })); setEditCols(true); });
  const choose = (line: number, invoiceId: string) => run(`pick${line}`, async () => {
    const next = { ...pick, [line]: invoiceId };
    const p = await factorApi.preview(token!, prev!.id, { pick: next });
    setPrev(p); setPick(next);
  });
  const apply = () => run('apply', async () => {
    const r = await factorApi.apply(token!, prev!.id, { pick, skip: [...skip] });
    const s = r.summary;
    setNote(s ? `Applied: ${s.funded} funded, ${s.paid} paid, ${s.chargebacks} flagged${s.skipped ? `, ${s.skipped} left as they were` : ''}.` : 'Applied.');
    setPrev(null); setFile({ name: '' });
    await Promise.all([loadHistory(), refresh()]);
  });
  const undo = (imp: FactorImport) => run(`undo${imp.id}`, async () => {
    const r = await factorApi.undo(token!, imp.id);
    setNote(r.status === 'deleted' ? 'Preview discarded.' : `Undone: ${r.undone} invoice${r.undone === 1 ? '' : 's'} back as they were${r.keptAsIs.length ? `. Changed since, left as is: ${r.keptAsIs.join(', ')}` : ''}.`);
    if (prev?.id === imp.id) setPrev(null);
    await Promise.all([loadHistory(), refresh()]);
  });

  const toApply = prev ? prev.rows.filter((r) => r.action !== 'none' && !skip.has(r.line)).length : 0;
  const pending = history.filter((h) => h.status === 'preview' && h.source === 'email' && h.id !== prev?.id);

  const body = !token ? (
    <Banner tone="amber" title="Needs the live server" body="Factor statements are read on the HaulBook server. Sign in to your company to import one." />
  ) : (
    <>
      {err ? <Banner tone="red" title="Not done" body={err} /> : null}
      {note ? <Banner tone="green" icon="checkmark-circle" title={note} /> : null}
      {pending.map((p) => (
        <Banner key={p.id} tone="amber" icon="mail-outline" title={`Statement from ${p.fromAddr ?? p.factor}: ${p.filename}`} body="It came by email. Review it before anything changes." action="Review" onAction={() => run(`get${p.id}`, async () => show(await factorApi.get(token, p.id)))} />
      ))}

      {!prev ? (
        <Card style={{ gap: 10 }}>
          <Muted>Download the purchase, funding or remittance report from the factor's portal as CSV or Excel and upload it here. You see every row and the invoice it matches before anything changes.</Muted>
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10, alignItems: wide ? 'flex-end' : 'stretch' }}>
            <Field style={wide ? { width: 260 } : undefined} label="Factor" value={factor} onChangeText={setFactor} placeholder="e.g. RTS Financial" hint="Columns are remembered per factor." />
            {Platform.OS === 'web' ? (
              <Button variant="secondary" icon="document-attach-outline" title={file.name || 'Choose CSV or Excel file'} onPress={async () => { const f = await pickStatement(); if (f) { setFile({ name: f.name, base64: f.base64 }); setErr(null); } }} />
            ) : null}
          </View>
          {Platform.OS !== 'web' ? <Field label="Paste the CSV" value={file.csv ?? ''} onChangeText={(t) => setFile({ name: '', csv: t })} multiline numberOfLines={4} /> : null}
          <Button title="Preview" icon="eye-outline" style={{ alignSelf: wide ? 'flex-start' : 'stretch' }} disabled={!file.base64 && !file.csv?.trim()} loading={busy === 'upload'} onPress={upload} />
        </Card>
      ) : (
        <Preview
          prev={prev} wide={wide} mapping={mapping} editCols={editCols} setEditCols={setEditCols} onMap={remap} busy={busy}
          skip={skip} toggleSkip={(line) => setSkip((s) => { const n = new Set(s); if (n.has(line)) n.delete(line); else n.add(line); return n; })}
          onPick={choose}
        />
      )}
      {prev ? (
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
          <Button title={toApply ? `Apply ${toApply} row${toApply === 1 ? '' : 's'}` : 'Nothing to apply'} icon="checkmark" disabled={!toApply} loading={busy === 'apply'} onPress={apply} />
          <Button variant="secondary" title="Discard" onPress={() => run('discard', async () => { await factorApi.undo(token, prev.id); setPrev(null); await loadHistory(); })} />
        </View>
      ) : null}

      <SectionTitle title="Imports" />
      {history.filter((h) => h.status !== 'preview').length ? (
        history.filter((h) => h.status !== 'preview').map((h) => <HistoryRow key={h.id} h={h} busy={busy === `undo${h.id}`} onUndo={() => undo(h)} />)
      ) : (
        <Empty icon="document-text-outline" title="No statements imported yet" />
      )}
    </>
  );

  if (wide) return <AdminPage title="Import factor statement" sub="Funded, paid and chargebacks from the factor's report" actions={<Button small variant="secondary" title="Back to Billing" icon="arrow-back" onPress={() => router.push({ pathname: '/billing', params: { tab: 'sent' } })} />}>{body}</AdminPage>;
  return (
    <Screen>
      <H2>Import factor statement</H2>
      {body}
    </Screen>
  );
}

function Preview({ prev, wide, mapping, editCols, setEditCols, onMap, busy, skip, toggleSkip, onPick }: {
  prev: FactorPreview; wide: boolean; mapping: Partial<Record<FactorField, string>>; editCols: boolean; setEditCols: (v: boolean) => void;
  onMap: (m: Partial<Record<FactorField, string>>) => void; busy: string | null; skip: Set<number>; toggleSkip: (line: number) => void; onPick: (line: number, invoiceId: string) => void;
}) {
  const mapped = FIELDS.filter((f) => mapping[f]);
  const [field, setField] = useState<FactorField>('invoiceNumber');
  const c = prev.counts;
  const rows = useMemo(() => prev.rows, [prev]);
  return (
    <>
      <Card style={{ gap: 10 }}>
        <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <Body style={{ fontWeight: '700' }}>{prev.filename} · {prev.factor}</Body>
          {prev.source === 'email' ? <Muted>By email from {prev.fromAddr}</Muted> : null}
        </HStack>
        <HStack gap={6} style={{ flexWrap: 'wrap' }}>
          <Pill label={`${c.rows} rows`} />
          {c.fund ? <Pill label={`${c.fund} funded`} tone="blue" /> : null}
          {c.pay ? <Pill label={`${c.pay} paid`} tone="green" /> : null}
          {c.chargeback ? <Pill label={`${c.chargeback} chargeback`} tone="red" /> : null}
          {c.unmatched ? <Pill label={`${c.unmatched} not matched`} tone="amber" /> : null}
          <Pill label={prev.layout === 'saved' ? `Columns from last ${prev.factor} import` : prev.layout === 'guessed' ? 'Columns guessed: check them' : 'Your columns'} tone={prev.layout === 'guessed' ? 'amber' : 'neutral'} />
        </HStack>
        {prev.sameFileAppliedAt ? <Banner tone="amber" title={`This file was applied on ${fmtDayTime(prev.sameFileAppliedAt)}`} body="Rows already applied show as Already imported and are not applied again." /> : null}
        {prev.problems.length ? <Banner tone="amber" title="Match the columns" body={prev.problems.join(' ')} /> : null}
        <Muted>{mapped.map((f) => `${FIELD_LABELS[f]} ← ${mapping[f]}`).join(' · ') || 'No columns matched yet.'}</Muted>
        <Pressable accessibilityRole="button" onPress={() => setEditCols(!editCols)} hitSlop={8}>
          <Body style={{ color: colors.accentInk, fontWeight: '700' }}>{editCols ? 'Done with columns' : 'Change columns'}</Body>
        </Pressable>
        {editCols ? (
          <View style={{ gap: 8 }}>
            <Chips<FactorField> value={field} onChange={setField} options={FIELDS.map((f) => ({ value: f, label: `${FIELD_LABELS[f]}${mapping[f] ? ' ✓' : ''}` }))} />
            <Muted>Column in the file for {FIELD_LABELS[field]}:</Muted>
            <Chips<string> value={mapping[field] ?? ''} onChange={(h) => onMap({ ...mapping, [field]: h || undefined })} options={[{ value: '', label: 'None' }, ...prev.headers.filter(Boolean).map((h) => ({ value: h, label: h }))]} />
            {busy === 'map' ? <Muted>Reading again…</Muted> : null}
          </View>
        ) : null}
      </Card>

      {wide ? (
        <Table<FactorRow>
          rows={rows}
          keyOf={(r) => String(r.line)}
          columns={[
            { key: 'use', title: '', width: 44, render: (r) => (r.action !== 'none' ? <Checkbox checked={!skip.has(r.line)} onPress={() => toggleSkip(r.line)} label={`Apply row ${r.line}`} /> : null) },
            { key: 'line', title: 'Row', width: 54, render: (r) => String(r.line) },
            { key: 'ref', title: 'On the statement', flex: 1.4, render: (r) => <View><Body numberOfLines={1}>{[r.invoiceNumber, r.loadNumber].filter(Boolean).join(' · ') || '—'}</Body><Muted numberOfLines={1}>{r.debtor || ' '}</Muted></View> },
            { key: 'status', title: 'Status', width: 120, render: (r) => r.status || (r.kind ?? '—') },
            { key: 'amount', title: 'Amount', width: 110, align: 'right', render: (r) => (amountOf(r) !== null ? formatMoney(amountOf(r)!) : '—') },
            { key: 'match', title: 'HaulBook invoice', flex: 1.4, render: (r) => <MatchCell r={r} onPick={onPick} busy={busy} /> },
            { key: 'action', title: 'What happens', flex: 2, render: (r) => <View style={{ gap: 2 }}><Pill {...actionPill(r, skip.has(r.line))} /><Muted numberOfLines={2}>{r.note}</Muted></View> },
          ]}
        />
      ) : (
        rows.map((r) => (
          <Card key={r.line} style={{ gap: 6 }}>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Body style={{ fontWeight: '700', flex: 1 }} numberOfLines={1}>{[r.invoiceNumber, r.loadNumber].filter(Boolean).join(' · ') || `Row ${r.line}`}</Body>
              <Body style={{ fontWeight: '800' }}>{amountOf(r) !== null ? formatMoney(amountOf(r)!) : ''}</Body>
            </HStack>
            <Muted numberOfLines={1}>{[r.status, r.debtor].filter(Boolean).join(' · ')}</Muted>
            <MatchCell r={r} onPick={onPick} busy={busy} />
            <HStack style={{ justifyContent: 'space-between' }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Pill {...actionPill(r, skip.has(r.line))} />
                <Muted>{r.note}</Muted>
              </View>
              {r.action !== 'none' ? <Checkbox checked={!skip.has(r.line)} onPress={() => toggleSkip(r.line)} label={`Apply row ${r.line}`} /> : null}
            </HStack>
          </Card>
        ))
      )}
    </>
  );
}

function MatchCell({ r, onPick, busy }: { r: FactorRow; onPick: (line: number, invoiceId: string) => void; busy: string | null }) {
  if (r.match) return <View><Body numberOfLines={1}>Matches {r.match.number} · #{r.match.loadNumber}</Body><Muted numberOfLines={1}>{TIER[r.match.tier]}</Muted></View>;
  if (r.candidates.length)
    return (
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
        {r.candidates.map((c) => (
          <Pressable key={c.invoiceId} accessibilityRole="button" onPress={() => onPick(r.line, c.invoiceId)} style={st.cand} disabled={!!busy}>
            <Body style={{ fontSize: 13, fontWeight: '700', color: colors.accentInk }}>{c.number} · #{c.loadNumber}</Body>
          </Pressable>
        ))}
      </View>
    );
  return <Muted>Not matched</Muted>;
}

function HistoryRow({ h, busy, onUndo }: { h: FactorImport; busy: boolean; onUndo: () => void }) {
  const s = h.summary;
  return (
    <Card style={{ gap: 4 }}>
      <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <Body style={{ fontWeight: '700', flexShrink: 1 }} numberOfLines={1}>{h.filename} · {h.factor}</Body>
        <Pill label={h.status === 'applied' ? 'Applied' : 'Undone'} tone={h.status === 'applied' ? 'green' : 'neutral'} />
      </HStack>
      {s ? <Muted>{s.funded} funded · {s.paid} paid · {s.chargebacks} flagged{s.skipped ? ` · ${s.skipped} unchanged` : ''}</Muted> : null}
      <Muted>Uploaded {fmtDayTime(h.createdAt)} by {h.createdBy ?? 'Office'}{h.appliedAt ? ` · applied ${fmtDayTime(h.appliedAt)} by ${h.appliedBy}` : ''}{h.undoneAt ? ` · undone ${fmtDayTime(h.undoneAt)} by ${h.undoneBy}` : ''}</Muted>
      {s?.keptAsIs?.length ? <Muted style={{ color: colors.amber }}>Left as is (changed since): {s.keptAsIs.join(', ')}</Muted> : null}
      <HStack gap={14} style={{ marginTop: 4 }}>
        {h.fileUrl ? <Pressable accessibilityRole="button" hitSlop={8} onPress={() => WebBrowser.openBrowserAsync(h.fileUrl!)}><Body style={st.link}>Download file</Body></Pressable> : null}
        {h.status === 'applied' ? <Pressable accessibilityRole="button" hitSlop={8} onPress={busy ? undefined : onUndo}><Body style={[st.link, busy && { opacity: 0.5 }]}>{busy ? 'Undoing…' : 'Undo import'}</Body></Pressable> : null}
      </HStack>
    </Card>
  );
}

const st = StyleSheet.create({
  cand: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.md, borderWidth: 1, borderColor: colors.accent },
  link: { color: colors.accentInk, fontWeight: '700' },
});
