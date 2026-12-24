import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../../api';
import { Banner, Body, Button, Card, Chips, Field, H2, HStack, Muted, Pill, Row, Screen, SectionTitle, useWide } from '../../components/ui';
import { formatMoney } from '../../lib/format';
import { PAY_TYPE_LABELS, basisLabel } from '../../lib/settlements';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { Deduction, DeductionKind, Escrow, FscRule, PayBasis, PayType } from '../../types';

const KIND_LABELS: Record<DeductionKind, string> = { advance: 'Advance', chargeback: 'Charge-back', escrow: 'Escrow', recurring: 'Weekly deduction', adjustment: 'Adjustment' };

/** Office: a driver's pay type, default pay, deductions and escrow. */
export default function DriverPay() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data, refresh } = useStore();
  const wide = useWide();
  const driver = data.drivers.find((d) => d.id === id);
  const [payType, setPayType] = useState<PayType | ''>(driver?.payType ?? '');
  const [kind, setKind] = useState<PayBasis['kind'] | ''>(driver?.payBasis?.kind ?? '');
  const [rate, setRate] = useState(driver?.payBasis ? String(driver.payBasis.rate) : '');
  const [fsc, setFsc] = useState<FscRule>(driver?.payBasis?.fsc ?? 'include');
  const [list, setList] = useState<{ deductions: Deduction[]; escrow: Escrow } | null>(null);
  const [d, setD] = useState({ kind: 'advance' as DeductionKind, amount: '', note: '', target: '' });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [filled, setFilled] = useState(0);
  // The drivers list can arrive after the page opens (a link or a refresh): fill the form from it once it does.
  const basisKey = JSON.stringify([driver?.payType, driver?.payBasis]);
  useEffect(() => {
    if (!driver) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fills the form when the driver arrives (opened from a link)
    setPayType(driver.payType ?? '');
    setKind(driver.payBasis?.kind ?? '');
    setRate(driver.payBasis ? String(driver.payBasis.rate) : '');
    setFsc(driver.payBasis?.fsc ?? 'include');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [basisKey]);

  const reload = useCallback(() => getApi().driverDeductions(id).then(setList).catch((e) => setErr(e.message)), [id]);
  useEffect(() => { reload(); }, [reload]);

  async function run(name: string, f: () => Promise<void>) {
    setBusy(name);
    setErr(null);
    try { await f(); } catch (e) { setErr(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(null); }
  }
  const weekly = d.kind === 'recurring' || d.kind === 'escrow';
  const oo = payType === 'owner_operator';

  return (
    <Screen>
      <H2>{driver?.name ?? 'Driver'}</H2>
      {err ? <Banner tone="red" title={err} /> : null}

      <SectionTitle title="How you pay them" />
      <Card style={{ gap: 12 }}>
        <Chips<PayType | ''> value={payType} onChange={(v) => { setPayType(v); setSaved(false); }} options={[{ value: '', label: 'Not set' }, ...(Object.keys(PAY_TYPE_LABELS) as PayType[]).map((k) => ({ value: k, label: PAY_TYPE_LABELS[k] }))]} />
        <Muted>Your choice, for the statement and exports. HaulBook doesn't decide how a driver is classified.</Muted>
        <Chips<PayBasis['kind'] | ''> value={kind} onChange={(v) => { setKind(v); setSaved(false); }} options={[{ value: '', label: 'Set on each load' }, { value: 'per_load', label: 'Flat per load' }, { value: 'per_mile', label: 'Per mile' }, { value: 'percent', label: 'Percent of the load (split)' }]} />
        {kind ? <Field label={kind === 'percent' ? 'Percent' : kind === 'per_mile' ? 'Per mile' : 'Per load'} prefix={kind === 'percent' ? undefined : '$'} suffix={kind === 'percent' ? '%' : undefined} value={rate} onChangeText={(v) => { setRate(v); setSaved(false); }} keyboardType="decimal-pad" hint="Fills driver pay when you put them on a load. You can still change it on the load." /> : null}
        {kind === 'percent' ? (
          <>
            <Muted>Fuel surcharge (when a rate con lists one)</Muted>
            <Chips<FscRule> value={fsc} onChange={(v) => { setFsc(v); setSaved(false); }} options={[
              { value: 'include', label: 'Part of the %' },
              { value: 'exclude', label: 'Company keeps it' },
              { value: 'all', label: 'All to the driver' },
            ]} />
            <Muted>{fsc === 'include' ? `${rate || 'The'}% of the whole rate, fuel surcharge included.` : fsc === 'exclude' ? `${rate || 'The'}% of the line haul only.` : `${rate || 'The'}% of the line haul, plus the whole fuel surcharge.`}</Muted>
          </>
        ) : null}
        <HStack gap={8}>
          <Button small title={saved ? 'Saved' : 'Save'} loading={busy === 'pay'} disabled={!!kind && !(Number(rate) >= 0 && rate !== '')} onPress={() => run('pay', async () => {
            const r = await getApi().setDriverPay(id, { payType: payType || null, payBasis: kind ? { kind, rate: Number(rate), ...(kind === 'percent' && fsc !== 'include' ? { fsc } : {}) } : null });
            await refresh();
            setSaved(true);
            setFilled(r.filled ?? 0);
          })} />
          <Muted>Now: {basisLabel(driver?.payBasis)}</Muted>
        </HStack>
        {saved && filled ? <Muted style={{ color: colors.green, fontWeight: '700' }}>Pay filled in on {filled} {filled === 1 ? 'load' : 'loads'} that had none.</Muted> : null}
        <Muted>New loads take this rule when the driver is put on them. Loads that already have pay keep it.</Muted>
      </Card>

      <SectionTitle title="Deductions" />
      <Card style={{ paddingVertical: 0 }}>
        {list === null ? <Row label="Loading…" last /> : list.deductions.length ? list.deductions.map((x, i) => (
          <Row
            key={x.id}
            label={`${KIND_LABELS[x.kind]} · ${formatMoney(x.amount)}${x.recurring ? ' a week' : ''}`}
            sub={[x.note, x.recurring?.target ? `up to ${formatMoney(x.recurring.target)}` : '', !x.active ? 'stopped' : x.recurring ? 'every week' : x.settlementId ? 'on a statement' : 'next statement'].filter(Boolean).join(' · ')}
            right={x.active && (x.recurring || !x.settlementId) ? <Button small variant="ghost" title={x.recurring ? 'Stop' : 'Remove'} onPress={() => run('rm', async () => { await getApi().removeDeduction(x.id); await reload(); })} /> : undefined}
            last={i === list.deductions.length - 1}
          />
        )) : <Row label="No deductions" last />}
      </Card>
      <Card style={{ gap: 10 }}>
        <Body style={{ fontWeight: '700' }}>Add a deduction</Body>
        <Chips<DeductionKind> value={d.kind} onChange={(k) => setD({ ...d, kind: k })} options={(['advance', 'chargeback', 'recurring', 'escrow'] as DeductionKind[]).map((k) => ({ value: k, label: KIND_LABELS[k] }))} />
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
          <Field style={wide ? { flex: 1 } : undefined} label={weekly ? 'Each week' : 'Amount'} prefix="$" value={d.amount} onChangeText={(v) => setD({ ...d, amount: v })} keyboardType="decimal-pad" />
          {weekly ? <Field style={wide ? { flex: 1 } : undefined} label="Stop at (optional)" prefix="$" value={d.target} onChangeText={(v) => setD({ ...d, target: v })} keyboardType="decimal-pad" /> : null}
        </View>
        <Field label={oo || d.kind !== 'advance' ? 'What it is for (required)' : 'Note'} value={d.note} onChangeText={(v) => setD({ ...d, note: v })} placeholder={d.kind === 'recurring' ? 'Insurance, truck lease…' : 'Fuel advance, Amarillo'} />
        <Button small title="Add deduction" loading={busy === 'add'} disabled={!(Number(d.amount) > 0)} onPress={() => run('add', async () => {
          await getApi().addDeduction(id, weekly ? { kind: d.kind, note: d.note, recurring: { perWeek: Number(d.amount), target: d.target ? Number(d.target) : undefined } } : { kind: d.kind, amount: Number(d.amount), note: d.note });
          setD({ kind: d.kind, amount: '', note: '', target: '' });
          await reload();
        })} />
        <Muted>One-off deductions go on the driver's next statement. Weekly ones repeat until stopped or the amount is reached.</Muted>
      </Card>

      {list && (list.escrow.entries.length || oo) ? (
        <>
          <SectionTitle title={`Escrow · ${formatMoney(list.escrow.balance)}`} />
          <Card style={{ paddingVertical: 0 }}>
            {list.escrow.entries.length ? list.escrow.entries.map((e, i) => (
              <Row key={e.id} label={`${e.kind === 'deposit' ? 'Deposit' : e.kind === 'return' ? 'Returned' : 'Withdrawal'} · ${formatMoney(e.amount)}`} sub={`${new Date(e.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}${e.note ? ` · ${e.note}` : ''}`} last={i === list.escrow.entries.length - 1} />
            )) : <Row label="No escrow yet" last />}
          </Card>
          {list.escrow.balance > 0 ? (
            <HStack gap={8}>
              <Button small variant="secondary" title="Return escrow" loading={busy === 'esc'} onPress={() => run('esc', async () => { await getApi().escrowOut(id, { kind: 'return', note: 'Lease ended' }); await reload(); })} />
              <Pill label="Goes back on their next statement" />
            </HStack>
          ) : null}
          <Muted>You hold the escrow money; HaulBook keeps the record. Interest on escrow is not calculated.</Muted>
        </>
      ) : null}
    </Screen>
  );
}
