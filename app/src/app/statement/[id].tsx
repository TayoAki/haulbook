import * as WebBrowser from 'expo-web-browser';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { getApi } from '../../api';
import { Banner, Body, Button, Card, Chips, Field, H1, HStack, Icon, Muted, Pill, Screen, SectionTitle, useWide } from '../../components/ui';
import { formatMoney } from '../../lib/format';
import { useLang } from '../../lib/i18n';
import { PAID_METHOD_LABELS, PAY_TYPE_LABELS, STATEMENT_SECTIONS, statusTone, weekRange } from '../../lib/settlements';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { Statement, StatementLine } from '../../types';

/** One pay statement. Drivers read it (English or Spanish); the office edits a draft, approves, voids or adjusts. */
export default function StatementScreen() {
  const { session } = useStore();
  return session?.role === 'driver' ? <DriverStatement /> : <OfficeStatement />;
}

function Lines({ s, tr = (x: string) => x, onRemove }: { s: Statement; tr?: (x: string) => string; onRemove?: (l: StatementLine) => void }) {
  return (
    <>
      {STATEMENT_SECTIONS.map((sec) => {
        const lines = s.lines.filter((l) => sec.kinds.includes(l.kind));
        if (!lines.length) return null;
        return (
          <View key={sec.title} style={{ gap: 8 }}>
            <SectionTitle title={tr(sec.title)} />
            <Card style={{ gap: 10 }}>
              {lines.map((l, i) => (
                <View key={l.key ?? i} style={{ gap: 2 }}>
                  <HStack style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                    <View style={{ flex: 1 }}>
                      <Body style={{ fontWeight: '600' }}>{tr(l.label)}</Body>
                      {l.detail ? <Muted>{l.detail}</Muted> : null}
                      {l.flag ? <Pill label={l.flag} tone="amber" /> : null}
                    </View>
                    <Body style={{ fontWeight: '700', color: l.amount < 0 ? colors.red : colors.ink }}>{formatMoney(l.amount)}</Body>
                    {onRemove ? (
                      <Pressable accessibilityRole="button" accessibilityLabel="Remove line" hitSlop={8} onPress={() => onRemove(l)}>
                        <Icon name="close-circle-outline" size={20} color={colors.ink3} />
                      </Pressable>
                    ) : null}
                  </HStack>
                  {l.rated ? (
                    <View style={{ paddingLeft: 10, gap: 2 }}>
                      <Muted style={{ fontWeight: '700' }}>{tr('Rated freight bill')} ({l.rated.percent}%)</Muted>
                      {l.rated.lines.map((r, j) => (
                        <HStack key={j} style={{ justifyContent: 'space-between' }}><Muted>{r.label}{r.detail ? ` · ${r.detail}` : ''}</Muted><Muted>{formatMoney(r.amount)}</Muted></HStack>
                      ))}
                    </View>
                  ) : null}
                </View>
              ))}
            </Card>
          </View>
        );
      })}
      <Card style={{ gap: 6 }}>
        <HStack style={{ justifyContent: 'space-between' }}><Body>{tr('Gross pay')}</Body><Body>{formatMoney(s.gross)}</Body></HStack>
        <HStack style={{ justifyContent: 'space-between' }}><Body>{tr('Reimbursements (not pay)')}</Body><Body>{formatMoney(s.reimbursements)}</Body></HStack>
        <HStack style={{ justifyContent: 'space-between' }}><Body>{tr('Deductions')}</Body><Body>{formatMoney(-s.deductions)}</Body></HStack>
        <HStack style={{ justifyContent: 'space-between' }}><Body style={{ fontWeight: '800' }}>{tr('Net pay')}</Body><Body style={{ fontWeight: '800' }}>{formatMoney(s.net)}</Body></HStack>
      </Card>
    </>
  );
}

function DriverStatement() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data } = useStore();
  const { lang, t } = useLang();
  const s = data.statements?.find((x) => x.id === id);
  const [busy, setBusy] = useState(false);
  if (!s) return <Screen><Muted>{t('No statements yet')}</Muted></Screen>;
  const locale = lang === 'es' ? 'es-US' : 'en-US';
  const paid = s.status === 'paid' && s.paidAt
    ? `${t('Paid on')} ${new Date(s.paidAt).toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric' })}${s.paidMethod ? `, ${t(PAID_METHOD_LABELS[s.paidMethod])}` : ''}`
    : t('Not paid yet');
  return (
    <Screen>
      <Muted>{t('Statement')} #{s.number} · {t('Pay week')} {weekRange(s, locale)}</Muted>
      <H1>{formatMoney(s.net)}</H1>
      <Pill label={paid} tone={statusTone(s.status)} />
      <Lines s={s} tr={t} />
      <Button title={t('Download PDF')} icon="document-text-outline" variant="secondary" loading={busy} onPress={async () => {
        setBusy(true);
        try { await WebBrowser.openBrowserAsync(await getApi().statementPdf(s.id, lang)); } finally { setBusy(false); }
      }} />
      <Muted>{t('Your carrier pays this statement. Questions? Call the office.')}</Muted>
    </Screen>
  );
}

function OfficeStatement() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const wide = useWide();
  const [s, setS] = useState<Statement | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [line, setLine] = useState<{ kind: StatementLine['kind']; label: string; detail: string; amount: string }>({ kind: 'deduction', label: '', detail: '', amount: '' });
  const [adjusting, setAdjusting] = useState(false);
  const [adj, setAdj] = useState({ amount: '', note: '' });

  useEffect(() => { getApi().statement(id).then(setS).catch((e) => setErr(e.message)); }, [id]);

  async function run(name: string, f: () => Promise<void>) {
    setBusy(name);
    setErr(null);
    try { await f(); } catch (e) { setErr(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(null); }
  }
  if (!s) return <Screen>{err ? <Banner tone="red" title={err} /> : <Muted>Loading…</Muted>}</Screen>;
  const draft = s.status === 'draft';
  const save = (lines: StatementLine[]) => run('edit', async () => setS(await getApi().editStatement(s.id, lines)));

  return (
    <Screen>
      <Muted>Statement #{s.number} · week of {weekRange(s)}</Muted>
      <H1>{s.driverName}</H1>
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        <Pill label={s.status === 'paid' ? `Paid ${s.paidAt ? new Date(s.paidAt).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : ''}${s.paidMethod ? `, ${PAID_METHOD_LABELS[s.paidMethod]}` : ''}${s.paidRef ? ` (${s.paidRef})` : ''}` : s.status === 'approved' ? 'Approved, not paid' : s.status === 'void' ? 'Voided' : 'Draft'} tone={statusTone(s.status)} />
        <Pill label={s.payType ? PAY_TYPE_LABELS[s.payType] : 'Pay type not set'} />
      </HStack>
      {err ? <Banner tone="red" title={err} /> : null}
      {draft ? <Muted>Remove a line to move it to next week. Approving locks the statement and shows it to the driver.</Muted> : null}

      <Lines s={s} onRemove={draft ? (l) => save(s.lines.filter((x) => x !== l)) : undefined} />

      {draft && adding ? (
        <Card style={{ gap: 10 }}>
          <Chips<StatementLine['kind']> value={line.kind} onChange={(k) => setLine({ ...line, kind: k })} options={[
            { value: 'extra', label: 'Extra pay' }, { value: 'reimbursement', label: 'Reimbursement' }, { value: 'deduction', label: 'Deduction' }, { value: 'adjustment', label: 'Adjustment' },
          ]} />
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
            <Field style={wide ? { flex: 1 } : undefined} label="What it is" value={line.label} onChangeText={(v) => setLine({ ...line, label: v })} placeholder={line.kind === 'deduction' ? 'Charge-back' : 'Stop pay'} />
            <Field style={wide ? { flex: 1 } : undefined} label="Amount" prefix="$" value={line.amount} onChangeText={(v) => setLine({ ...line, amount: v })} keyboardType="decimal-pad" />
          </View>
          <Field label={s.payType === 'owner_operator' && line.kind === 'deduction' ? 'Note (required for owner-operators)' : 'Note'} value={line.detail} onChangeText={(v) => setLine({ ...line, detail: v })} placeholder="What it's for" />
          <HStack gap={8}>
            <Button small variant="secondary" title="Cancel" onPress={() => setAdding(false)} />
            <Button small title="Add line" loading={busy === 'edit'} disabled={!line.label || !(Number(line.amount) !== 0)} onPress={async () => {
              await save([...s.lines, { kind: line.kind, label: line.label, detail: line.detail || undefined, amount: Number(line.amount) }]);
              setAdding(false);
              setLine({ kind: 'deduction', label: '', detail: '', amount: '' });
            }} />
          </HStack>
        </Card>
      ) : null}

      {!draft && s.status !== 'void' && adjusting ? (
        <Card style={{ gap: 10 }}>
          <Body style={{ fontWeight: '700' }}>Correction for the next statement</Body>
          <Field label="Amount (minus to take off)" prefix="$" value={adj.amount} onChangeText={(v) => setAdj({ ...adj, amount: v })} keyboardType="numbers-and-punctuation" />
          <Field label="What it is for" value={adj.note} onChangeText={(v) => setAdj({ ...adj, note: v })} />
          <HStack gap={8}>
            <Button small variant="secondary" title="Cancel" onPress={() => setAdjusting(false)} />
            <Button small title="Add adjustment" loading={busy === 'adj'} disabled={!adj.note || !Number(adj.amount)} onPress={() => run('adj', async () => {
              await getApi().adjustStatement(s.id, Number(adj.amount), adj.note);
              setAdjusting(false);
              setAdj({ amount: '', note: '' });
            })} />
          </HStack>
          <Muted>This statement stays as the driver saw it. The correction shows on their next one.</Muted>
        </Card>
      ) : null}

      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
        {draft ? <Button title="Approve" icon="checkmark" loading={busy === 'approve'} onPress={() => run('approve', async () => setS(await getApi().approveStatement(s.id)))} /> : null}
        {draft && !adding ? <Button variant="secondary" title="Add a line" icon="add" onPress={() => setAdding(true)} /> : null}
        {(s.status === 'approved' || s.status === 'paid') && !adjusting ? <Button variant="secondary" title="Add a correction" icon="create-outline" onPress={() => setAdjusting(true)} /> : null}
        {s.status !== 'void' ? <Button variant="secondary" title="PDF" icon="document-text-outline" loading={busy === 'pdf'} onPress={() => run('pdf', async () => { await WebBrowser.openBrowserAsync(await getApi().statementPdf(s.id, 'en')); })} /> : null}
        {draft || s.status === 'approved' ? <Button variant="danger" title="Void" loading={busy === 'void'} onPress={() => run('void', async () => { await getApi().voidStatement(s.id); router.back(); })} /> : null}
      </View>
    </Screen>
  );
}
