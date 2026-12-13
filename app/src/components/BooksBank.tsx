import { useEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import { getApi } from '../api';
import { useStore } from '../store/AppStore';
import type { BooksAccount, BooksBankLine, BooksImportPreview, BooksReconcileView, BooksReconciliation, BooksRegister, BooksRule } from '../types';
import { AccountPick, errText, money, typedCents } from './BooksParts';
import { Banner, Body, Button, Card, Checkbox, Chips, Field, HStack, Muted, Pill, Row, SectionTitle, Toggle } from './ui';

const lineCount = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`;

/**
 * Books › Bank (plan 17, phase 2a): bank and card statements. Import a file, then for each line: match it to what
 * HaulBook already recorded (factor deposits, settlement payouts, expenses; one line or a group that adds up), add it
 * with an account, or exclude it. Rules suggest the account. Reconcile each statement to its ending balance.
 */
type Panel = 'review' | 'import' | 'rules' | 'reconcile';

/** Web: pick a statement file and read it as base64. Phones paste CSV text instead. */
function pickFile(): Promise<{ name: string; base64: string } | null> {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv,.xlsx,.ofx,.qfx,text/csv,application/x-ofx';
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

export function BooksBank({ accounts, today, isOwner, onChanged }: { accounts: BooksAccount[]; today: string; isOwner: boolean; onChanged: () => void }) {
  const [nonce, setNonce] = useState(0);
  const [regs, setRegs] = useState<{ nonce: number; list: BooksRegister[] } | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel>('review');
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    getApi().booksRegisters().then((list) => setRegs({ nonce, list })).catch((e) => setErr(errText(e, 'Could not load bank accounts.')));
  }, [nonce]);
  const list = regs?.list ?? [];
  const accountId = picked && list.some((r) => r.id === picked) ? picked : list[0]?.id ?? null;
  const reg = list.find((r) => r.id === accountId);
  const changed = () => { setNonce((n) => n + 1); onChanged(); };

  return (
    <>
      {err ? <Banner tone="red" title="Something went wrong" body={err} /> : null}
      {list.length ? (
        <Chips<string> value={accountId ?? ''} onChange={setPicked} options={list.map((r) => ({ value: r.id, label: `${r.name}${r.review ? ` · ${r.review} to review` : ''}` }))} />
      ) : null}
      {reg ? (
        <Card>
          <HStack style={{ justifyContent: 'space-between' }}>
            <Body style={{ fontWeight: '700' }}>{`${reg.code} · ${reg.name}`}</Body>
            <Body style={{ fontWeight: '800' }}>{money(reg.register === 'card' ? -reg.balanceCents : reg.balanceCents)}</Body>
          </HStack>
          <Muted>{[reg.register === 'card' ? 'Card balance owed in the books' : 'Balance in the books', reg.importedThrough ? `statement lines through ${reg.importedThrough}` : 'no statement imported yet', reg.reconciledThrough ? `reconciled through ${reg.reconciledThrough}` : 'not reconciled yet'].join(' · ')}</Muted>
        </Card>
      ) : null}
      {accountId ? (
        <>
          <Chips<Panel> value={panel} onChange={setPanel} options={[{ value: 'review', label: `Review${reg?.review ? ` (${reg.review})` : ''}` }, { value: 'import', label: 'Import statement' }, { value: 'rules', label: 'Rules' }, { value: 'reconcile', label: 'Reconcile' }]} />
          {panel === 'review' ? <Review key={`${accountId}|${nonce}`} accountId={accountId} accounts={accounts} onChanged={changed} /> : null}
          {panel === 'import' ? <Import accountId={accountId} card={reg?.register === 'card'} onImported={() => { changed(); setPanel('review'); }} /> : null}
          {panel === 'rules' ? <Rules accounts={accounts} /> : null}
          {panel === 'reconcile' ? <Reconcile key={`${accountId}|${nonce}`} accountId={accountId} today={today} isOwner={isOwner} onChanged={changed} /> : null}
        </>
      ) : null}
      <AddRegister onAdded={changed} />
    </>
  );
}

function Import({ accountId, card, onImported }: { accountId: string; card: boolean; onImported: () => void }) {
  const [file, setFile] = useState<{ name: string; base64?: string; text?: string }>({ name: '' });
  const [flip, setFlip] = useState(false);
  const [preview, setPreview] = useState<BooksImportPreview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const body = () => ({ accountId, ...(file.base64 ? { file: file.base64 } : { text: file.text }), filename: file.name || undefined, flip });
  const run = async (what: 'preview' | 'import') => {
    setBusy(what); setMsg(null);
    try {
      if (what === 'preview') setPreview(await getApi().booksPreviewImport(body()));
      else {
        const r = await getApi().booksImport(body());
        setMsg(`Imported ${lineCount(r.newRows)}${r.duplicateRows ? ` (${r.duplicateRows} were already there)` : ''}.`);
        setPreview(null); setFile({ name: '' });
        onImported();
      }
    } catch (e) {
      setMsg(errText(e, 'Could not read the file.'));
    } finally { setBusy(null); }
  };
  return (
    <Card style={{ gap: 10 }}>
      <Muted>Download the transactions from your bank or card website as CSV, Excel, OFX or QFX. Lines already imported are skipped, so overlapping dates are fine.</Muted>
      {Platform.OS === 'web' ? (
        <Button variant="secondary" icon="document-attach-outline" title={file.name || 'Choose statement file'} onPress={async () => { const f = await pickFile(); if (f) { setFile({ name: f.name, base64: f.base64 }); setPreview(null); } }} />
      ) : (
        <Field label="Paste the CSV" value={file.text ?? ''} onChangeText={(t) => { setFile({ name: '', text: t }); setPreview(null); }} multiline numberOfLines={4} />
      )}
      {card ? (
        <HStack style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <Body style={{ flex: 1 }}>This file shows charges as positive amounts</Body>
          <Toggle value={flip} onChange={(v) => { setFlip(v); setPreview(null); }} />
        </HStack>
      ) : null}
      <Button small title="Preview" icon="eye-outline" disabled={!file.base64 && !file.text?.trim()} loading={busy === 'preview'} onPress={() => run('preview')} />
      {preview ? (
        <>
          <Body style={{ fontWeight: '700' }}>{`${preview.newRows} new · ${preview.duplicateRows} already imported · ${preview.from} to ${preview.to}`}</Body>
          <Muted>{`Money in ${money(preview.inCents)} · money out ${money(preview.outCents)}${preview.columns ? ` · columns: ${Object.values(preview.columns).join(', ')}` : ''}`}</Muted>
          <View>
            {preview.rows.slice(0, 8).map((r, i) => (
              <Row key={i} label={r.description || '(no description)'} sub={`${r.date}${r.duplicate ? ' · already imported' : ''}`} value={money(r.amountCents)} last={i === Math.min(preview.rows.length, 8) - 1} />
            ))}
          </View>
          <Button title={`Import ${lineCount(preview.newRows)}`} disabled={!preview.newRows} loading={busy === 'import'} onPress={() => run('import')} />
        </>
      ) : null}
      {msg ? <Muted>{msg}</Muted> : null}
    </Card>
  );
}

function Review({ accountId, accounts, onChanged }: { accountId: string; accounts: BooksAccount[]; onChanged: () => void }) {
  const { data } = useStore();
  const trucks = data.trucks ?? [];
  const drivers = (data.drivers ?? []).filter((d) => d.active !== false);
  const [lines, setLines] = useState<BooksBankLine[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [adv, setAdv] = useState<string | null>(null);
  const [advDriver, setAdvDriver] = useState('');
  const [cat, setCat] = useState<string | null>(null);
  const [truck, setTruck] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  useEffect(() => {
    getApi().booksBankLines(accountId).then(setLines).catch((e) => setErr(errText(e, 'Could not load the bank lines.')));
  }, [accountId]);
  const act = async (id: string, f: () => Promise<unknown>) => {
    setBusy(id); setErr(null);
    try { await f(); onChanged(); } catch (e) { setErr(errText(e, 'That did not work.')); } finally { setBusy(null); }
  };
  if (!lines) return <Muted>Loading…</Muted>;
  const review = lines.filter((l) => l.state === 'review');
  const done = lines.filter((l) => l.state !== 'review');
  const ruled = review.filter((l) => l.rule).length;
  return (
    <>
      {err ? <Banner tone="red" title="Not done" body={err} /> : null}
      {ruled ? (
        <HStack gap={8} style={{ alignItems: 'center' }}>
          <Button small icon="flash-outline" title={`Apply rules to ${lineCount(ruled)}`} loading={busy === 'rules'} onPress={() => act('rules', () => getApi().booksApplyRules(accountId))} />
          <Muted>Adds each line to its rule's account.</Muted>
        </HStack>
      ) : null}
      {!review.length ? <Card><Muted>Nothing waiting. Import a statement to review its lines.</Muted></Card> : null}
      {review.map((l) => (
        <Card key={l.id} style={{ gap: 8 }}>
          <HStack style={{ justifyContent: 'space-between' }}>
            <Body style={{ flex: 1, fontWeight: '600' }}>{l.description || '(no description)'}</Body>
            <Body style={{ fontWeight: '700' }}>{money(l.amountCents)}</Body>
          </HStack>
          <Muted>{l.date}</Muted>
          {l.candidates?.map((c, i) => (
            <Row key={i} icon="git-compare-outline" label={c.count > 1 ? `Match ${c.count} entries` : `Match: ${c.description}`} sub={c.count > 1 ? c.description : c.date}
              value={money(c.amountCents)} onPress={() => act(l.id, () => getApi().booksMatch(l.id, c.lineIds))} last={i === (l.candidates?.length ?? 0) - 1 && !l.rule && !l.bills?.length && !l.loans?.length} />
          ))}
          {l.bills?.map((b) => (
            <Row key={b.billId} icon="document-text-outline" label={`Pay bill${b.number ? ` #${b.number}` : ''} · ${b.vendor}`} sub={`Due ${b.dueDate}`}
              value={money(-b.openCents)} onPress={() => act(l.id, () => getApi().booksPayBillFromBank(l.id, b.billId))} last={!l.rule} />
          ))}
          {l.loans?.map((x) => (
            <Row key={x.loanId} icon="cash-outline" label={`Loan payment · ${x.lender}`} sub="Splits into interest and principal"
              value={money(-x.paymentCents)} onPress={() => act(l.id, () => getApi().booksPayLoanFromBank(l.id, x.loanId))} last={!l.rule} />
          ))}
          {l.rule ? (
            <Row icon="flash-outline" label={`Add to ${l.rule.categoryName ?? 'the rule’s account'}`} sub="From a rule" onPress={() => act(l.id, () => getApi().booksAddBankLine(l.id, { categoryAccountId: l.rule!.categoryAccountId, truckId: l.rule!.truckId ?? undefined }))} last />
          ) : null}
          {open === l.id ? (
            <View style={{ gap: 8 }}>
              <AccountPick label="Add to account" accounts={accounts.filter((a) => a.id !== accountId)} value={cat} onChange={setCat} excludeControl />
              {trucks.length ? <Chips<string> value={truck} onChange={setTruck} options={[{ value: '', label: 'No truck' }, ...trucks.map((t) => ({ value: t.id, label: t.unit }))]} /> : null}
              <HStack gap={8}>
                <Button small title="Add" disabled={!cat} loading={busy === l.id} onPress={() => act(l.id, () => getApi().booksAddBankLine(l.id, { categoryAccountId: cat!, truckId: truck || undefined }))} />
                <Button small variant="ghost" title="Cancel" onPress={() => setOpen(null)} />
              </HStack>
            </View>
          ) : adv === l.id ? (
            <View style={{ gap: 8 }}>
              <Muted>A cash advance to a driver: it goes on their next statement, and this line is matched to it.</Muted>
              <Chips<string> value={advDriver} onChange={setAdvDriver} options={drivers.map((d) => ({ value: d.id, label: d.name }))} />
              <HStack gap={8}>
                <Button small title="Record advance" disabled={!advDriver} loading={busy === l.id} onPress={() => act(l.id, () => getApi().booksBankLineAdvance(l.id, { driverId: advDriver }))} />
                <Button small variant="ghost" title="Cancel" onPress={() => setAdv(null)} />
              </HStack>
            </View>
          ) : (
            <HStack gap={8} style={{ flexWrap: 'wrap' }}>
              <Button small variant="secondary" title="Add to an account" onPress={() => { setOpen(l.id); setAdv(null); setCat(null); setTruck(''); }} />
              {l.amountCents < 0 && drivers.length ? <Button small variant="secondary" title="Driver advance" onPress={() => { setAdv(l.id); setOpen(null); setAdvDriver(drivers[0].id); }} /> : null}
              <Button small variant="ghost" title="Exclude" loading={busy === l.id} onPress={() => act(l.id, () => getApi().booksExclude(l.id, true))} />
            </HStack>
          )}
        </Card>
      ))}
      {done.length ? (
        <>
          <SectionTitle title={`Handled · ${done.length}`} action={showDone ? 'Hide' : 'Show'} onAction={() => setShowDone(!showDone)} />
          {showDone ? (
            <Card style={{ paddingVertical: 0 }}>
              {done.map((l, i) => (
                <Row key={l.id} label={l.description || '(no description)'} sub={`${l.date} · ${l.state === 'matched' ? `matched to ${l.linkedLines} ${l.linkedLines === 1 ? 'entry' : 'entries'}` : l.state}`}
                  value={money(l.amountCents)}
                  right={<Button small variant="ghost" title={l.state === 'excluded' ? 'Restore' : 'Undo'} loading={busy === l.id}
                    onPress={() => act(l.id, () => (l.state === 'excluded' ? getApi().booksExclude(l.id, false) : getApi().booksUndoBankLine(l.id)))} />}
                  last={i === done.length - 1} />
              ))}
            </Card>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function Rules({ accounts }: { accounts: BooksAccount[] }) {
  const [nonce, setNonce] = useState(0);
  const [rules, setRules] = useState<{ nonce: number; list: BooksRule[] } | null>(null);
  const [phrase, setPhrase] = useState('');
  const [direction, setDirection] = useState<'in' | 'out' | 'either'>('out');
  const [cat, setCat] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    getApi().booksRules().then((list) => setRules({ nonce, list })).catch((e) => setMsg(errText(e, 'Could not load rules.')));
  }, [nonce]);
  const add = async () => {
    setMsg(null);
    try {
      await getApi().booksAddRule({ phrase: phrase.trim(), direction, categoryAccountId: cat! });
      setPhrase(''); setCat(null); setNonce((n) => n + 1);
    } catch (e) { setMsg(errText(e, 'Could not add the rule.')); }
  };
  const remove = async (id: string) => {
    try { await getApi().booksDeleteRule(id); setNonce((n) => n + 1); } catch (e) { setMsg(errText(e, 'Could not delete the rule.')); }
  };
  return (
    <>
      <Muted>A rule suggests an account for bank lines whose description contains its words, for example PILOT or LOVES to Fuel. Nothing posts until you add the line or apply rules.</Muted>
      <Card style={{ paddingVertical: 0 }}>
        {!rules?.list.length ? <Row label="No rules yet" last /> : rules.list.map((r, i) => (
          <Row key={r.id} label={`“${r.phrase}” → ${r.code} · ${r.name}`} sub={r.direction === 'either' ? 'Money in or out' : r.direction === 'in' ? 'Money in' : 'Money out'}
            right={<Button small variant="ghost" title="Delete" onPress={() => remove(r.id)} />} last={i === rules.list.length - 1} />
        ))}
      </Card>
      <SectionTitle title="New rule" />
      <Card style={{ gap: 10 }}>
        <Field label="When the description contains" value={phrase} onChangeText={setPhrase} placeholder="PILOT" />
        <Chips<'in' | 'out' | 'either'> value={direction} onChange={setDirection} options={[{ value: 'out', label: 'Money out' }, { value: 'in', label: 'Money in' }, { value: 'either', label: 'Either' }]} />
        <AccountPick label="Suggest account" accounts={accounts.filter((a) => !a.register)} value={cat} onChange={setCat} excludeControl />
        <Button small title="Add rule" disabled={phrase.trim().length < 2 || !cat} onPress={add} />
        {msg ? <Muted>{msg}</Muted> : null}
      </Card>
    </>
  );
}

function Reconcile({ accountId, today, isOwner, onChanged }: { accountId: string; today: string; isOwner: boolean; onChanged: () => void }) {
  const [date, setDate] = useState(today);
  const [ending, setEnding] = useState('');
  const [view, setView] = useState<BooksReconcileView | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [past, setPast] = useState<BooksReconciliation[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { getApi().booksReconciliations(accountId).then(setPast).catch(() => undefined); }, [accountId]);
  const load = async () => {
    setBusy('load'); setMsg(null);
    try {
      const v = await getApi().booksReconcileView(accountId, date);
      setView(v);
      setPicked(new Set(v.lines.filter((l) => l.cleared).map((l) => l.lineId)));
    } catch (e) { setMsg(errText(e, 'Could not load the statement.')); setView(null); } finally { setBusy(null); }
  };
  const cleared = view ? view.lines.filter((l) => picked.has(l.lineId)).reduce((s, l) => s + l.amountCents, 0) : 0;
  const endingCents = typedCents(ending);
  const diff = view && ending.trim() !== '' && !Number.isNaN(endingCents) ? endingCents - (view.openingCents + cleared) : null;
  const finish = async () => {
    if (!view) return;
    setBusy('save'); setMsg(null);
    try {
      await getApi().booksReconcile(accountId, { statementDate: view.statementDate, endingCents, lineIds: [...picked] });
      setView(null); setEnding(''); setMsg('Reconciled.');
      onChanged();
    } catch (e) { setMsg(errText(e, 'Could not reconcile.')); } finally { setBusy(null); }
  };
  const reopen = async (id: string) => {
    setBusy(id); setMsg(null);
    try { await getApi().booksReopen(id); onChanged(); } catch (e) { setMsg(errText(e, 'Could not reopen it.')); } finally { setBusy(null); }
  };
  return (
    <>
      <Card style={{ gap: 10 }}>
        <Muted>Use the statement's closing date and ending balance. Tick what appears on the statement; the difference must be zero to finish.</Muted>
        <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <Field label="Statement date" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ minWidth: 150 }} />
          <Field label="Ending balance" value={ending} onChangeText={setEnding} keyboardType="decimal-pad" prefix="$" style={{ minWidth: 150 }} />
          <Button small variant="secondary" title="Load" loading={busy === 'load'} disabled={!/^\d{4}-\d{2}-\d{2}$/.test(date)} onPress={load} />
        </HStack>
      </Card>
      {view ? (
        <>
          <Card>
            <Muted>{`Opening ${money(view.openingCents)}${view.lastStatementDate ? ` (statement of ${view.lastStatementDate})` : ''} · cleared ${money(cleared)} · ending ${!ending.trim() || Number.isNaN(endingCents) ? '—' : money(endingCents)}`}</Muted>
            <HStack gap={8} style={{ marginTop: 6, alignItems: 'center' }}>
              <Body style={{ fontWeight: '700' }}>Difference</Body>
              {diff === 0 && ending.trim() ? <Pill label="$0.00 · ties out" tone="green" /> : <Pill label={diff === null ? 'Enter the ending balance' : money(diff)} tone="amber" />}
            </HStack>
          </Card>
          <Card style={{ paddingVertical: 0 }}>
            {!view.lines.length ? <Row label="No lines on or before this date" last /> : view.lines.map((l, i) => (
              <Row key={l.lineId} label={l.description} sub={l.date} value={money(l.amountCents)}
                right={<Checkbox checked={picked.has(l.lineId)} onPress={() => setPicked((p) => { const n = new Set(p); if (n.has(l.lineId)) n.delete(l.lineId); else n.add(l.lineId); return n; })} />}
                last={i === view.lines.length - 1} />
            ))}
          </Card>
          <Button title="Finish reconciliation" disabled={diff !== 0 || !ending.trim()} loading={busy === 'save'} onPress={finish} />
        </>
      ) : null}
      {msg ? <Muted>{msg}</Muted> : null}
      {past.length ? (
        <>
          <SectionTitle title="Reconciled statements" />
          <Card style={{ paddingVertical: 0 }}>
            {past.map((r, i) => (
              <Row key={r.id} label={r.statementDate} sub={`${lineCount(r.lines)} · opening ${money(r.openingCents)}`} value={money(r.endingCents)}
                right={i === 0 && isOwner ? <Button small variant="ghost" title="Reopen" loading={busy === r.id} onPress={() => reopen(r.id)} /> : undefined} last={i === past.length - 1} />
            ))}
          </Card>
        </>
      ) : null}
    </>
  );
}

function AddRegister({ onAdded }: { onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState(''), [name, setName] = useState('');
  const [kind, setKind] = useState<'bank' | 'card'>('bank');
  const [msg, setMsg] = useState<string | null>(null);
  const add = async () => {
    setMsg(null);
    try {
      await getApi().booksAddRegister({ code: code.trim(), name: name.trim(), register: kind });
      setCode(''); setName(''); setOpen(false); onAdded();
    } catch (e) { setMsg(errText(e, 'Could not add it.')); }
  };
  if (!open) return <Button small variant="ghost" icon="add" title="Add a bank account or card" onPress={() => setOpen(true)} />;
  return (
    <Card style={{ gap: 10 }}>
      <Chips<'bank' | 'card'> value={kind} onChange={setKind} options={[{ value: 'bank', label: 'Bank account' }, { value: 'card', label: 'Credit or fuel card' }]} />
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        <Field label="Code" value={code} onChangeText={setCode} placeholder={kind === 'bank' ? '1010' : '2210'} style={{ minWidth: 100 }} />
        <Field label="Name" value={name} onChangeText={setName} placeholder={kind === 'bank' ? 'Savings' : 'Amex Business'} style={{ flex: 1, minWidth: 200 }} />
      </HStack>
      <HStack gap={8}>
        <Button small title="Add" disabled={!code.trim() || !name.trim()} onPress={add} />
        <Button small variant="ghost" title="Cancel" onPress={() => setOpen(false)} />
      </HStack>
      {msg ? <Muted>{msg}</Muted> : null}
    </Card>
  );
}
