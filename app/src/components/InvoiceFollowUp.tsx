import { useState } from 'react';
import { Body, Button, Card, Field, HStack, Muted } from './ui';
import { formatMoney } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import type { Broker, Invoice } from '../types';

const money = (s: string) => (s.trim() === '' ? undefined : Number(s.replace(/[$,\s]/g, '')));

/**
 * After an invoice goes out: record what the factor advanced (advance, fee, reserve), send it again (to the billing
 * email or another address), or void it and bill the load again when something on it was wrong.
 */
export function InvoiceFollowUp({ inv, broker, factorName }: { inv: Invoice; broker?: Broker; factorName?: string }) {
  const { markFunded, resendInvoice, voidInvoice } = useStore();
  const [open, setOpen] = useState<'fund' | 'resend' | 'void' | null>(null);
  const [fund, setFund] = useState({ advance: inv.total.toFixed(2), fee: '', reserve: '' });
  const [to, setTo] = useState(broker?.email ?? '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (fn: () => Promise<void>, done: string) => {
    setBusy(true);
    setMsg(null);
    try { await fn(); setMsg({ ok: true, text: done }); setOpen(null); } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : 'Not done' }); } finally { setBusy(false); }
  };

  const factored = inv.sentVia !== 'broker_email';
  const canFund = factored && inv.status === 'sent' && !inv.fundedAt;
  const canResend = inv.sentVia === 'broker_email' && (inv.status === 'sent' || inv.status === 'paid');
  const canVoid = (inv.status === 'sent' || inv.status === 'exported') && !inv.fundedAt;
  if (!canFund && !canResend && !canVoid) return null;

  const adv = money(fund.advance) ?? 0, fee = money(fund.fee) ?? 0, res = money(fund.reserve) ?? 0;
  const over = adv + fee + res > inv.total + 0.01;

  return (
    <Card style={{ gap: 10 }}>
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        {canFund ? <Button small variant={open === 'fund' ? 'dark' : 'secondary'} title="Record funding" icon="cash-outline" onPress={() => setOpen(open === 'fund' ? null : 'fund')} /> : null}
        {canResend ? <Button small variant={open === 'resend' ? 'dark' : 'secondary'} title="Resend" icon="paper-plane-outline" onPress={() => setOpen(open === 'resend' ? null : 'resend')} /> : null}
        {canVoid ? <Button small variant={open === 'void' ? 'dark' : 'ghost'} title="Void and reissue" icon="close-circle-outline" onPress={() => setOpen(open === 'void' ? null : 'void')} /> : null}
      </HStack>

      {open === 'fund' ? (
        <>
          <Muted>From {factorName || 'the factor'}'s funding notice. The reserve comes back when the broker pays.</Muted>
          <HStack gap={10} style={{ flexWrap: 'wrap' }}>
            <Field style={{ flex: 1, minWidth: 120 }} label="Advanced to you" prefix="$" value={fund.advance} onChangeText={(v) => setFund({ ...fund, advance: v })} keyboardType="decimal-pad" />
            <Field style={{ flex: 1, minWidth: 120 }} label="Factor fee" prefix="$" value={fund.fee} onChangeText={(v) => setFund({ ...fund, fee: v })} keyboardType="decimal-pad" placeholder="0.00" />
            <Field style={{ flex: 1, minWidth: 120 }} label="Reserve held" prefix="$" value={fund.reserve} onChangeText={(v) => setFund({ ...fund, reserve: v })} keyboardType="decimal-pad" placeholder="0.00" />
          </HStack>
          <Muted style={over ? { color: colors.red } : undefined}>
            {over ? `That adds up to more than the invoice (${formatMoney(inv.total)}).` : `Advance ${formatMoney(adv)} + fee ${formatMoney(fee)} + reserve ${formatMoney(res)} of ${formatMoney(inv.total)}`}
          </Muted>
          <Button small title="Save funding" loading={busy} disabled={!(adv > 0) || over} style={{ alignSelf: 'flex-start' }}
            onPress={() => run(() => markFunded(inv.id, adv, { fee: money(fund.fee), reserve: money(fund.reserve) }), 'Funding recorded.')} />
        </>
      ) : null}

      {open === 'resend' ? (
        <>
          <Field label="Send to" value={to} onChangeText={setTo} autoCapitalize="none" keyboardType="email-address" hint="The broker's billing email, or another address they gave you." />
          <Button small title={`Resend ${inv.number}`} loading={busy} disabled={!to.includes('@')} style={{ alignSelf: 'flex-start' }}
            onPress={() => run(() => resendInvoice(inv.id, to.trim().toLowerCase() === (broker?.email ?? '').toLowerCase() ? undefined : to.trim()), `Sent again to ${to.trim()}.`)} />
        </>
      ) : null}

      {open === 'void' ? (
        <>
          <Body>Something on {inv.number} was wrong? Void it and the load goes back to Ready to bill. The next send makes a new invoice with a new number.</Body>
          {factored ? <Muted style={{ color: colors.amber }}>Tell {factorName || 'your factor'} you voided {inv.number}, so they don't buy it.</Muted> : <Muted>Let the broker know the new invoice replaces {inv.number}.</Muted>}
          <Field label="Why is it void?" value={reason} onChangeText={setReason} placeholder="Wrong detention amount" />
          <Button small variant="dark" title={`Void ${inv.number}`} loading={busy} disabled={!reason.trim()} style={{ alignSelf: 'flex-start' }}
            onPress={() => run(() => voidInvoice(inv.id, reason.trim()), `${inv.number} is void. The load is back in Ready to bill.`)} />
        </>
      ) : null}

      {msg ? <Muted style={{ color: msg.ok ? colors.green : colors.red, fontWeight: '600' }}>{msg.text}</Muted> : null}
    </Card>
  );
}
