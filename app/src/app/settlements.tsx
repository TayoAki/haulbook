import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Linking, View } from 'react-native';
import { getApi } from '../api';
import { Banner, Body, Button, Card, Chips, Field, HStack, Muted, Pill, Row, Screen, SectionTitle, Toggle, useWide } from '../components/ui';
import { formatMoney } from '../lib/format';
import { PAID_METHOD_LABELS, PAY_TYPE_LABELS, addDay, fmtPayDay, statusTone } from '../lib/settlements';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import type { PaidMethod, SettlementWeek } from '../types';

/** Today in the company's time zone (the UTC date is already tomorrow on a US evening). */
const today = (tz?: string) => new Date().toLocaleDateString('en-CA', { timeZone: tz || 'America/Chicago' });

/** Office: one pay statement per driver for a week. Draft, review, approve, export for payroll, mark paid. */
export default function Settlements() {
  const { data, ready } = useStore();
  const wide = useWide();
  const [week, setWeek] = useState<string | undefined>(undefined);
  const [res, setRes] = useState<SettlementWeek | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [exported, setExported] = useState<{ csvUrl: string; pdfUrl: string; count: number; net: number } | null>(null);
  const [paying, setPaying] = useState(false);
  const [method, setMethod] = useState<PaidMethod>('direct_deposit');
  const [ref, setRef] = useState('');
  const [paidOn, setPaidOn] = useState(() => today(data.settings?.timeZone));
  const podRequired = !!data.settings?.settlements?.podRequired;

  // Opening a week drafts it (idempotent: approved statements never change).
  const load = useCallback(async (w?: string) => {
    setErr(null);
    setExported(null);
    try {
      const r = await getApi().draftSettlements(w);
      setRes(r);
      setWeek(r.weekStart);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not load statements');
    }
  }, []);
  // Wait for sign-in: opened from a link or refreshed, the first render still has the offline API.
  useEffect(() => {
    if (!ready) return;
    getApi().draftSettlements().then((r) => { setRes(r); setWeek(r.weekStart); }).catch((e) => setErr(e instanceof Error ? e.message : 'Could not load statements'));
  }, [ready]);

  const statements = res?.statements ?? [];
  const approved = statements.filter((s) => s.status === 'approved');
  const payable = statements.filter((s) => s.status === 'approved' || s.status === 'paid');
  const total = (k: 'gross' | 'net') => statements.reduce((t, s) => t + s[k], 0);

  async function run(name: string, f: () => Promise<void>) {
    setBusy(name);
    setErr(null);
    try { await f(); } catch (e) { setErr(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(null); }
  }

  const header = (
    <>
      <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <Button small variant="secondary" icon="chevron-back" title="Last week" onPress={() => week && load(addDay(week, -7))} />
        <Body style={{ fontWeight: '700' }}>{week ? `Week of ${fmtPayDay(week)} – ${fmtPayDay(addDay(week, 6))}` : 'Loading…'}</Body>
        <Button small variant="secondary" title="Next week" onPress={() => week && load(addDay(week, 7))} />
      </HStack>
      {err ? <Banner tone="red" title={err} /> : null}
      {(res?.warnings ?? []).map((w) => (
        <Banner key={w.statementId} tone={w.late ? 'red' : 'amber'} title={`${w.driverName}: statement #${w.number} ${w.late ? `is ${w.days - 15} days past` : `is due in ${w.dueIn} days under`} the 15-day lease rule`} body="Owner-operators must be paid within 15 days of their delivery paperwork." action="Open" onAction={() => router.push(`/statement/${w.statementId}`)} />
      ))}
    </>
  );

  const list = (
    <Card style={{ paddingVertical: 0 }}>
      {res === null ? <Row label="Loading…" last /> : statements.length ? statements.map((s, i) => (
        <Row
          key={s.id}
          label={s.driverName}
          sub={`#${s.number} · ${s.payType ? PAY_TYPE_LABELS[s.payType] : 'Pay type not set'} · gross ${formatMoney(s.gross)}${s.deductions ? ` · deductions ${formatMoney(s.deductions)}` : ''}`}
          right={<HStack gap={8}><Pill label={s.status === 'paid' ? 'Paid' : s.status === 'approved' ? 'Approved' : 'Draft'} tone={statusTone(s.status)} /><Body style={{ fontWeight: '700' }}>{formatMoney(s.net)}</Body></HStack>}
          onPress={() => router.push(`/statement/${s.id}`)}
          last={i === statements.length - 1}
        />
      )) : <Row label="No pay this week" sub="Statements appear when loads are delivered." last />}
    </Card>
  );

  const actions = (
    <>
      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
        <Button small variant="secondary" icon="refresh" title="Update drafts" loading={busy === 'draft'} onPress={() => run('draft', () => load(week))} />
        <Button small variant="secondary" icon="download-outline" title="Export for payroll" disabled={!payable.length} loading={busy === 'export'} onPress={() => run('export', async () => {
          const r = await getApi().exportSettlements(week!);
          setExported({ csvUrl: r.csvUrl, pdfUrl: r.pdfUrl, count: r.count, net: r.totals.net });
        })} />
        <Button small title={`Mark paid (${approved.length})`} disabled={!approved.length} onPress={() => setPaying(true)} />
      </View>
      {exported ? (
        <Card style={{ gap: 8 }}>
          <Body style={{ fontWeight: '700' }}>{exported.count} statements · net {formatMoney(exported.net)}</Body>
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Button small title="Statements PDF" icon="document-text-outline" onPress={() => Linking.openURL(exported.pdfUrl)} />
            <Button small variant="secondary" title="Payroll CSV" icon="list-outline" onPress={() => Linking.openURL(exported.csvUrl)} />
          </HStack>
          <Muted>CSV columns: statement number, driver, pay type, period, gross pay, reimbursements, deductions, net pay, status, paid date, method, reference. Load it into your payroll; HaulBook doesn't send money.</Muted>
        </Card>
      ) : null}
      {paying ? (
        <Card style={{ gap: 10 }}>
          <Body style={{ fontWeight: '700' }}>Record payment for {approved.length} approved statements</Body>
          <Chips<PaidMethod> value={method} onChange={setMethod} options={(Object.keys(PAID_METHOD_LABELS) as PaidMethod[]).map((m) => ({ value: m, label: PAID_METHOD_LABELS[m] }))} />
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
            <Field style={wide ? { flex: 1 } : undefined} label="Paid on" value={paidOn} onChangeText={setPaidOn} placeholder="YYYY-MM-DD" />
            <Field style={wide ? { flex: 1 } : undefined} label="Reference (optional)" value={ref} onChangeText={setRef} placeholder="Payroll run, check number…" />
          </View>
          <HStack gap={8}>
            <Button small variant="secondary" title="Cancel" onPress={() => setPaying(false)} />
            <Button small title="Mark paid" loading={busy === 'paid'} disabled={!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)} onPress={() => run('paid', async () => {
              await getApi().markStatementsPaid(approved.map((s) => s.id), { method, reference: ref || undefined, paidAt: `${paidOn}T17:00:00.000Z` });
              setPaying(false);
              await load(week);
            })} />
          </HStack>
          <Muted>This records that you paid. Drivers see it on their Pay tab.</Muted>
        </Card>
      ) : null}
    </>
  );

  const footer = (
    <>
      {res?.waiting?.length ? (
        <>
          <SectionTitle title={`Waiting for POD · ${res.waiting.length}`} />
          <Card style={{ paddingVertical: 0 }}>
            {res.waiting.map((w, i) => (
              <Row key={`${w.loadId}-${w.driverId}`} label={`#${w.loadNumber}`} sub={`${data.drivers.find((d) => d.id === w.driverId)?.name ?? ''} · ${w.reason}`} onPress={() => router.push(`/load/${w.loadId}`)} last={i === res.waiting!.length - 1} />
            ))}
          </Card>
        </>
      ) : null}
      <SectionTitle title="Pay rules" />
      <Card style={{ paddingVertical: 0 }}>
        <Row label="Pay a load only when its POD is in" sub="Loads without a POD wait for a later week." right={<Toggle value={podRequired} onChange={(v) => run('pod', async () => { await getApi().saveSettlementSettings({ podRequired: v }); await load(week); })} />} last />
      </Card>
      <SectionTitle title="Year-end" />
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        {[0, 1].map((back) => {
          const y = new Date().getFullYear() - back;
          return <Button key={y} small variant="secondary" icon="calendar-outline" title={`${y} totals (CSV)`} loading={busy === `y${y}`} onPress={() => run(`y${y}`, async () => { const r = await getApi().settlementYear(y); await Linking.openURL(r.csvUrl); })} />;
        })}
      </HStack>
      <Muted>Totals per driver from statements paid that year, for your bookkeeper's 1099s. HaulBook does not file tax forms.</Muted>
    </>
  );

  return (
    <Screen>
      {header}
      {statements.length ? (
        <HStack style={{ justifyContent: 'space-between' }}>
          <Muted>{statements.length} drivers · gross {formatMoney(total('gross'))}</Muted>
          <Body style={{ fontWeight: '800', color: colors.ink }}>Net {formatMoney(total('net'))}</Body>
        </HStack>
      ) : null}
      {list}
      {actions}
      {footer}
    </Screen>
  );
}
