import { useEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import { getApi } from '../api';
import type { BooksAccount, BooksAccountType, BooksCutover as Cutover, BooksCutoverPreview, BooksCutoverRow } from '../types';
import { AccountPick, errText, money, pickFile } from './BooksParts';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row, SectionTitle, Toggle } from './ui';

/**
 * Books › Accounts › Moving from QuickBooks (plan 17, phase 4). Books already has everything HaulBook did, so this
 * brings over only what QuickBooks had that Books doesn't: each QuickBooks account is matched to a Books account and
 * the difference at the cutover day posts, the rest to Opening balance equity. Receivables, payables, trucks and
 * loans are compared, not posted; open QuickBooks bills come over as bills.
 */
type Target = string; // a Books account id, 'skip', 'earnings-before' or 'new'
const signed = (c: number) => (c >= 0 ? `Dr ${money(c)}` : `Cr ${money(-c)}`);
const NEW_TYPES: { value: BooksAccountType; label: string }[] = [
  { value: 'asset', label: 'Asset' }, { value: 'liability', label: 'Liability' }, { value: 'equity', label: 'Equity' }, { value: 'income', label: 'Income' }, { value: 'expense', label: 'Expense' },
];

export function BooksCutover({ today, isOwner, onChanged }: { today: string; isOwner: boolean; onChanged: () => void }) {
  const [nonce, setNonce] = useState(0);
  const [list, setList] = useState<{ nonce: number; cutovers: Cutover[] } | null>(null);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    getApi().booksCutovers().then((cutovers) => setList({ nonce, cutovers })).catch(() => setList({ nonce, cutovers: [] }));
  }, [nonce]);
  const active = list?.nonce === nonce ? list.cutovers.find((c) => !c.undone) : undefined;
  const undo = async (id: string) => {
    setBusy(true); setErr(null);
    try { await getApi().booksUndoCutover(id); setNonce((n) => n + 1); onChanged(); } catch (e) { setErr(errText(e, 'Could not undo it.')); } finally { setBusy(false); }
  };
  return (
    <>
      <SectionTitle title="Moving from QuickBooks" />
      {err ? <Banner tone="red" title="Not done" body={err} /> : null}
      {active ? (
        <Card style={{ gap: 6 }}>
          <Body>{`Balances came over from QuickBooks as of ${active.date} (${active.accounts} accounts${active.bills ? `, ${active.bills} open bills` : ''}).`}</Body>
          {isOwner ? <HStack><Button small variant="ghost" title="Undo the cutover" loading={busy} onPress={() => undo(active.id)} /></HStack> : null}
        </Card>
      ) : open ? (
        <Flow today={today} isOwner={isOwner} onCancel={() => setOpen(false)} onDone={() => { setOpen(false); setNonce((n) => n + 1); onChanged(); }} />
      ) : (
        <Card style={{ gap: 8 }}>
          <Muted>Used QuickBooks before HaulBook Books? Bring over what QuickBooks had that Books doesn’t (bank balances, equity, this year’s other income and costs, open bills) as of a cutover day.</Muted>
          <HStack><Button small variant="secondary" title="Bring balances from QuickBooks" onPress={() => setOpen(true)} /></HStack>
        </Card>
      )}
    </>
  );
}

function Flow({ today, isOwner, onCancel, onDone }: { today: string; isOwner: boolean; onCancel: () => void; onDone: () => void }) {
  const [source, setSource] = useState<'quickbooks' | 'file'>('file');
  const [date, setDate] = useState(`${Number(today.slice(0, 4)) - 1}-12-31`);
  const [file, setFile] = useState<{ name: string; base64: string } | null>(null);
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<BooksCutoverPreview | null>(null);
  const [targets, setTargets] = useState<Record<string, Target>>({});
  const [newTypes, setNewTypes] = useState<Record<string, BooksAccountType>>({});
  const [bills, setBills] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [closeBooks, setCloseBooks] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = async () => {
    setBusy('preview'); setMsg(null);
    try {
      const p = await getApi().booksCutoverPreview({ source, date, file: source === 'file' ? file?.base64 : undefined, text: source === 'file' && !file ? text : undefined });
      setPreview(p);
      setTargets(Object.fromEntries(p.rows.map((r) => [r.key, r.suggestion || ''])));
      setBills(Object.fromEntries(p.bills.map((b) => [b.qboId, true])));
    } catch (e) { setMsg(errText(e, 'Could not read QuickBooks’ balances.')); } finally { setBusy(null); }
  };
  if (!preview) {
    return (
      <Card style={{ gap: 10 }}>
        <Chips<'quickbooks' | 'file'> value={source} onChange={setSource} options={[{ value: 'file', label: 'Trial Balance export' }, { value: 'quickbooks', label: 'QuickBooks connection' }]} />
        <Muted>{source === 'file' ? 'In QuickBooks: Reports › Trial Balance, set the date, then Export to Excel or CSV.' : 'Reads the trial balance and open bills through the QuickBooks connection in Settings.'}</Muted>
        <Field label="Cutover day (QuickBooks balances as of the end of it)" value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" style={{ maxWidth: 320 }} />
        {source === 'file' ? (
          Platform.OS === 'web' ? (
            <HStack gap={8} style={{ alignItems: 'center' }}>
              <Button small variant="secondary" icon="document-outline" title={file ? file.name : 'Choose the export'} onPress={async () => setFile(await pickFile('.csv,.xlsx,text/csv'))} />
            </HStack>
          ) : <Field label="Paste the Trial Balance (CSV)" value={text} onChangeText={setText} multiline style={{ minHeight: 120 }} />
        ) : null}
        <HStack gap={8}>
          <Button title="Preview" disabled={!/^\d{4}-\d{2}-\d{2}$/.test(date) || (source === 'file' && !file && !text.trim())} loading={busy === 'preview'} onPress={load} />
          <Button variant="ghost" title="Cancel" onPress={onCancel} />
        </HStack>
        {msg ? <Banner tone="red" title="Not read" body={msg} /> : null}
      </Card>
    );
  }

  const accounts: BooksAccount[] = preview.accounts.map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type, purpose: null, active: true, control: a.control, balanceCents: a.booksCents }));
  const byId = new Map(preview.accounts.map((a) => [a.id, a]));
  // What posts: per Books account, QuickBooks' total less Books' balance (control accounts are only compared).
  const sums = new Map<string, number>();
  for (const r of preview.rows) {
    const t = targets[r.key];
    if (t && byId.has(t)) sums.set(t, (sums.get(t) ?? 0) + r.qboCents);
  }
  const posts = [...sums].map(([id, q]) => ({ a: byId.get(id)!, q, diff: q - byId.get(id)!.booksCents }));
  const newRows = preview.rows.filter((r) => targets[r.key] === 'new');
  const posted = [...posts.filter((p) => !p.a.control && p.diff), ...newRows.map((r) => ({ a: { id: r.key, code: 'new', name: r.name, control: false } as any, q: r.qboCents, diff: r.qboCents }))];
  const plug = -posted.reduce((s, p) => s + p.diff, 0);
  const unmapped = preview.rows.filter((r) => !targets[r.key]);
  const pickedBills = preview.bills.filter((b) => bills[b.qboId]);
  const commit = async () => {
    setBusy('post'); setMsg(null);
    try {
      await getApi().booksCutover({ source: preview.source, date: preview.date, closeBooks,
        rows: preview.rows.map((r) => ({ key: r.key, name: r.name, qboCents: r.qboCents, target: targets[r.key] || 'skip', newType: targets[r.key] === 'new' ? newTypes[r.key] ?? 'expense' : undefined })),
        bills: pickedBills.map((b) => ({ vendor: b.vendor, number: b.number, date: b.date, dueDate: b.dueDate, balanceCents: b.balanceCents })) });
      onDone();
    } catch (e) { setMsg(errText(e, 'Could not post the cutover.')); } finally { setBusy(null); }
  };
  const targetLabel = (r: BooksCutoverRow) => {
    const t = targets[r.key];
    if (!t) return 'Pick where it goes';
    if (t === 'skip') return 'Left out';
    if (t === 'earnings-before') return `Earnings before ${preview.yearStart.slice(0, 4)} (compared: Books has ${signed(preview.earningsBeforeCents)})`;
    if (t === 'new') return `New ${newTypes[r.key] ?? 'expense'} account “${r.name}”`;
    const a = byId.get(t);
    return a ? `${a.code} · ${a.name}${a.control ? ' (kept by HaulBook: compared, not posted)' : ''} · Books has ${signed(a.booksCents)}` : 'Pick where it goes';
  };
  return (
    <>
      <Card style={{ gap: 4 }}>
        <Body style={{ fontWeight: '700' }}>{`QuickBooks as of ${preview.date}`}</Body>
        <Muted>{`Income and expense accounts are this year to date (from ${preview.yearStart}). Tap an account to change where it goes.`}</Muted>
      </Card>
      {unmapped.length ? <Banner tone="amber" title={`${unmapped.length} ${unmapped.length === 1 ? 'account needs' : 'accounts need'} a place`} body="Pick a Books account, add a new one, or leave it out." /> : null}
      <Card style={{ paddingVertical: 0 }}>
        {preview.rows.map((r, i) => (
          <View key={r.key}>
            <Row label={`${r.name}${r.qboType ? ` · ${r.qboType}` : ''}`} sub={targetLabel(r)} value={signed(r.qboCents)}
              right={!targets[r.key] ? <Pill label="Pick" tone="amber" /> : undefined} onPress={() => setEditing(editing === r.key ? null : r.key)} last={i === preview.rows.length - 1 && editing !== r.key} />
            {editing === r.key ? (
              <View style={{ gap: 6, paddingVertical: 8 }}>
                <Chips<string> value={['skip', 'earnings-before', 'new'].includes(targets[r.key]) ? targets[r.key] : ''} onChange={(v) => setTargets((t) => ({ ...t, [r.key]: v }))}
                  options={[{ value: 'skip', label: 'Leave out' }, { value: 'earnings-before', label: 'Retained earnings' }, { value: 'new', label: 'Add as a new account' }]} />
                {targets[r.key] === 'new' ? <Chips<BooksAccountType> value={newTypes[r.key] ?? 'expense'} onChange={(v) => setNewTypes((n) => ({ ...n, [r.key]: v }))} options={NEW_TYPES} /> : null}
                <AccountPick label="Books account" accounts={accounts} value={byId.has(targets[r.key]) ? targets[r.key] : null} onChange={(id) => { setTargets((t) => ({ ...t, [r.key]: id ?? '' })); setEditing(null); }} />
              </View>
            ) : null}
          </View>
        ))}
      </Card>
      <SectionTitle title="What posts" />
      <Card style={{ paddingVertical: 0 }}>
        {posted.map((p) => <Row key={p.a.id} label={p.a.code === 'new' ? `New: ${p.a.name}` : `${p.a.code} · ${p.a.name}`} sub={`QuickBooks ${signed(p.q)}`} value={signed(p.diff)} />)}
        <Row label="Opening balance equity (what’s left)" value={signed(plug)} last />
      </Card>
      {posts.some((p) => p.a.control) ? (
        <>
          <Muted>Kept by HaulBook, so compared but not posted:</Muted>
          <Card style={{ paddingVertical: 0 }}>
            {posts.filter((p) => p.a.control).map((p, i, all) => (
              <Row key={p.a.id} label={`${p.a.code} · ${p.a.name}`} sub={`QuickBooks ${signed(p.q)} · Books ${signed(p.a.booksCents)}`} value={p.diff ? `Off by ${money(Math.abs(p.diff))}` : 'Same'} last={i === all.length - 1} />
            ))}
          </Card>
          <Muted>Receivables come from HaulBook’s invoices; bring open bills below; add trucks, trailers and loans in Assets as owned before Books.</Muted>
        </>
      ) : null}
      {preview.bills.length ? (
        <>
          <SectionTitle title="Open QuickBooks bills" />
          <Card style={{ paddingVertical: 0 }}>
            {preview.bills.map((b, i) => (
              <Row key={b.qboId} label={`${b.vendor}${b.number ? ` · #${b.number}` : ''}`} sub={`Dated ${b.date} · due ${b.dueDate}`} value={money(b.balanceCents)}
                right={<Toggle value={!!bills[b.qboId]} onChange={(v) => setBills((x) => ({ ...x, [b.qboId]: v }))} />} last={i === preview.bills.length - 1} />
            ))}
          </Card>
        </>
      ) : null}
      <HStack gap={8} style={{ alignItems: 'center' }}><Toggle value={closeBooks} onChange={setCloseBooks} /><Muted>{`Close the books through ${preview.date} (nothing can be dated on or before it after)`}</Muted></HStack>
      <HStack gap={8} style={{ flexWrap: 'wrap', alignItems: 'center' }}>
        <Button title="Post the cutover" disabled={!isOwner || !!unmapped.length} loading={busy === 'post'} onPress={commit} />
        <Button variant="ghost" title="Start over" onPress={() => setPreview(null)} />
        <Button variant="ghost" title="Cancel" onPress={onCancel} />
        {!isOwner ? <Muted>Only the company owner can post it.</Muted> : null}
      </HStack>
      {msg ? <Banner tone="red" title="Not posted" body={msg} /> : null}
    </>
  );
}
