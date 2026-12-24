import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { BillingPaperwork } from '../../components/BillingPaperwork';
import { BillingSpeed } from '../../components/BillingSpeed';
import { Collections } from '../../components/Collections';
import { LoadCard } from '../../components/domain';
import { QuickBooksBanner } from '../../components/QuickBooks';
import { PacketDrawer } from '../../components/PacketDrawer';
import { Banner, Body, Button, Card, Checkbox, Empty, H1, HStack, Muted, Pill, Screen, Segmented, useWide } from '../../components/ui';
import type { Invoice } from '../../types';
import { factorApi } from '../../api/http';
import { buildInvoiceLines, sumLines } from '../../lib/billing';
import { dueText } from '../../lib/collections';
import { billingHeadline } from '../../lib/summaries';
import { fmtDay, formatMoney, shortCity } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { useFeedbackTab } from '../../components/Feedback';
import { colors } from '../../theme';

type Tab = 'ready' | 'missing' | 'sent' | 'collections' | 'speed';
/** In-app feedback says which tab: "Billing › Needs work". */
const TAB_NAMES: Record<Tab, string> = { ready: 'Ready', missing: 'Needs work', sent: 'Invoiced', collections: 'Collections', speed: 'Billing speed' };

export default function Billing() {
  const params = useLocalSearchParams<{ tab?: Tab }>();
  const wide = useWide();
  const { data, readinessOf, markPaid, unmarkPaid, syncQuickBooks, resendInvoice, session, refresh } = useStore();
  const clearFactorProblem = async (invoiceId: string) => {
    if (session?.mode !== 'live' || !session.token) throw new Error('This needs the live server.');
    await factorApi.clearProblem(session.token, invoiceId);
    await refresh();
  };
  const exportMode = data.settings?.billingMode !== 'direct' && (data.settings?.factorMethod ?? 'export') === 'export';
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  // Mark paid and its undo ask first: which invoice is waiting for a yes, and for which of the two.
  const [asking, setAsking] = useState<{ id: string; what: 'paid' | 'undo' } | null>(null);
  const [rowErr, setRowErr] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<void>) => {
    setRowBusy(key);
    setRowErr(null);
    try { await fn(); } catch (e) { setRowErr(e instanceof Error ? e.message : 'Failed'); } finally { setRowBusy(null); }
  };
  const [tab, setTab] = useState<Tab>(params.tab ?? 'ready');
  useFeedbackTab(TAB_NAMES[tab]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the tab follows the link that opened the page
    if (params.tab) setTab(params.tab);
  }, [params.tab]);

  const delivered = data.loads.filter((l) => l.status === 'delivered');
  const ready = delivered.filter((l) => readinessOf(l).ready);
  const notReady = delivered.filter((l) => !readinessOf(l).ready);
  const sent = data.invoices.filter((i) => i.status !== 'draft').sort((a, b) => (b.sentAt ?? '').localeCompare(a.sentAt ?? ''));

  const totals = useMemo(
    () => Object.fromEntries(ready.map((l) => [l.id, sumLines(buildInvoiceLines(l, data.accessorials))])),
    [ready, data.accessorials],
  );
  // Mobbin MD §2 (Stripe status cards, Square "Paid last 30 days", Xero tab counts): money first, tap to filter.
  const head = useMemo(
    () => billingHeadline(ready.map((l) => totals[l.id] ?? 0), notReady.map((l) => sumLines(buildInvoiceLines(l, data.accessorials))), data.invoices),
    [ready, notReady, totals, data.invoices, data.accessorials],
  );
  const [drawer, setDrawer] = useState<string | null>(null);
  const openPacket = (id: string) => (wide ? setDrawer(id) : router.push(`/invoice/${id}`));
  const [picked, setPicked] = useState<Set<string>>(new Set());
  // eslint-disable-next-line react-hooks/set-state-in-effect -- when the list of ready loads changes, every ready load is selected again on purpose
  useEffect(() => setPicked(new Set(ready.map((l) => l.id))), [ready.length]);
  const pickedTotal = [...picked].reduce((s, id) => s + (totals[id] ?? 0), 0);
  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });

  const footer =
    tab === 'ready' && ready.length ? (
      <Button
        title={picked.size ? `${exportMode ? 'Export' : 'Send'} ${picked.size} ${picked.size === 1 ? 'packet' : 'packets'} · ${formatMoney(pickedTotal)}` : `Select packets to ${exportMode ? 'export' : 'send'}`}
        icon={exportMode ? 'download-outline' : 'paper-plane'}
        disabled={!picked.size}
        onPress={() => router.push({ pathname: '/send', params: { ids: [...picked].join(',') } })}
      />
    ) : undefined;

  return (
    <Screen safeTop footer={footer}>
      <H1 style={{ marginTop: 4 }}>Billing</H1>
      <View style={[st.tiles, !wide && { flexWrap: 'wrap' }]}>
        {([
          ['ready', 'Ready to bill', head.ready, colors.green],
          ['missing', 'Waiting on paperwork', head.needsWork, colors.amber],
          ['sent', 'Outstanding', head.outstanding, colors.ink],
          ['collections', head.overdueCount ? `Overdue · ${head.overdueCount}` : 'Overdue', head.overdue, head.overdue > 0 ? colors.red : colors.ink3],
        ] as const).map(([k, label, amt, c]) => (
          <Pressable key={k} accessibilityRole="button" accessibilityLabel={`${label} ${formatMoney(amt)}`} onPress={() => setTab(k as Tab)}
            style={[st.tile, !wide && { minWidth: '46%' }, tab === k && st.tileOn]}>
            <Muted>{label}</Muted>
            <Body style={{ fontSize: 20, fontWeight: '800', color: c, fontVariant: ['tabular-nums'] }}>{formatMoney(amt)}</Body>
          </Pressable>
        ))}
      </View>
      <Segmented<Tab>
        value={tab}
        onChange={setTab}
        options={[
          { value: 'ready', label: 'Ready', count: ready.length },
          { value: 'missing', label: 'Needs work', count: notReady.length },
          { value: 'sent', label: 'Invoiced', count: sent.length },
          { value: 'collections', label: 'Collections' },
          // Phones have no room for a fifth tab: Billing speed is the link below.
          ...(wide ? [{ value: 'speed' as Tab, label: 'Speed' }] : []),
        ]}
      />
      {!wide ? (
        <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setTab(tab === 'speed' ? 'ready' : 'speed')} style={{ alignSelf: 'flex-start' }}>
          <Body style={{ color: colors.accentInk, fontWeight: '700' }}>{tab === 'speed' ? '← Back to billing' : 'Billing speed →'}</Body>
        </Pressable>
      ) : null}

      {tab === 'collections' ? <Collections /> : null}
      {tab === 'speed' ? <BillingSpeed /> : null}

      {tab === 'ready' ? (
        ready.length ? (
          <>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Muted>Rate con, signed POD and extras are all in.</Muted>
              <Pressable accessibilityRole="button" onPress={() => setPicked(picked.size === ready.length ? new Set() : new Set(ready.map((l) => l.id)))} hitSlop={8}>
                <Body style={{ color: colors.accentInk, fontWeight: '700' }}>{picked.size === ready.length ? 'Clear' : 'Select all'}</Body>
              </Pressable>
            </HStack>
            {ready.map((l) => {
              const broker = data.brokers.find((b) => b.id === l.brokerId);
              const extras = totals[l.id] - l.rate;
              return (
                <Card key={l.id} style={st.readyCard}>
                  <Checkbox checked={picked.has(l.id)} onPress={() => toggle(l.id)} />
                  <Pressable accessibilityRole="button" accessibilityHint={wide ? 'Opens a preview beside the list' : undefined} style={{ flex: 1 }} onPress={() => openPacket(l.id)}>
                    <HStack style={{ justifyContent: 'space-between' }}>
                      <Body style={{ fontWeight: '700' }}>#{l.loadNumber}</Body>
                      <Body style={{ fontWeight: '800' }}>{formatMoney(totals[l.id])}</Body>
                    </HStack>
                    <Muted>{shortCity(l.pickupCity)} → {shortCity(l.deliveryCity)}</Muted>
                    <HStack style={{ justifyContent: 'space-between', marginTop: 4 }}>
                      <Muted>{broker?.name}</Muted>
                      {extras > 0 ? <Pill label={`+${formatMoney(extras)} extras`} tone="blue" /> : null}
                    </HStack>
                  </Pressable>
                </Card>
              );
            })}
          </>
        ) : (
          <Empty icon="checkmark-done-outline" title="Nothing ready yet" body="Loads land here once they're delivered with a rate con, a signed POD and no extras left to review." />
        )
      ) : null}

      {tab === 'missing' ? (
        notReady.length ? (
          <>
            <Muted>Send a scan back to the driver or ask for what's missing, right here.</Muted>
            {notReady.map((l) => (
              <View key={l.id} style={{ gap: 6 }}>
                <LoadCard load={l} onPress={() => router.push(`/load/${l.id}`)} />
                {/* Rescan / "Ask the driver" without leaving Billing: same endpoints as the document inbox. */}
                <BillingPaperwork load={l} />
              </View>
            ))}
          </>
        ) : (
          <Empty icon="sparkles-outline" title="No gaps" body="Every delivered load has its paperwork." />
        )
      ) : null}

      {tab === 'sent' ? (
        <>
          <Muted>Each invoice moves through exported, submitted, funded and paid. QuickBooks is optional and syncs alongside.</Muted>
          {data.settings?.billingMode !== 'direct' ? (
            <Button small variant="secondary" icon="document-text-outline" title="Import factor statement" style={{ alignSelf: 'flex-start' }} onPress={() => router.push('/factor-import')} />
          ) : null}
          {data.settings ? <QuickBooksBanner s={data.settings} /> : null}
          {rowErr ? <Banner tone="red" title="Not done" body={rowErr} /> : null}
          {sent.length ? (
            sent.map((inv) => {
              const load = data.loads.find((l) => l.id === inv.loadId);
              const qb = inv.quickbooks;
              return (
                <Card key={inv.id} onPress={() => load && router.push(`/invoice/${load.id}`)}>
                  <HStack style={{ justifyContent: 'space-between' }}>
                    <Body style={{ fontWeight: '700' }}>{inv.number} · #{load?.loadNumber}</Body>
                    <Body style={{ fontWeight: '800' }}>{formatMoney(inv.total)}</Body>
                  </HStack>
                  <Muted>{invoiceTimeline(inv)}</Muted>
                  {dueText(inv) ? <Muted style={{ color: dueText(inv).endsWith('late') ? colors.red : colors.ink2, fontWeight: '600' }}>{dueText(inv)}</Muted> : null}
                  <HStack gap={6} style={{ marginTop: 8, flexWrap: 'wrap' }}>
                    <Pill {...statusPill(inv)} />
                    {inv.emailStatus ? <Pill {...emailPill(inv.emailStatus.status)} /> : null}
                    {inv.fundedAt ? <Pill label={`Funded ${formatMoney(inv.fundedAmount ?? inv.total)}`} tone="blue" icon="cash-outline" /> : null}
                    {inv.factorProblem ? <Pill label={inv.factorProblem.split(' from ')[0]} tone="red" icon="alert-circle" /> : null}
                    {data.settings.integrations.quickbooks || qb !== 'not_connected' ? (
                      <Pill label={qb === 'synced' ? 'In QuickBooks' : qb === 'error' ? 'QuickBooks failed' : qb === 'waiting' ? 'Waiting for QuickBooks' : qb === 'voided' ? 'Voided in QuickBooks' : qb === 'deleted' ? 'Deleted in QuickBooks' : 'Not in QuickBooks'} tone={qb === 'synced' || qb === 'not_connected' ? 'neutral' : qb === 'waiting' ? 'amber' : 'red'} />
                    ) : null}
                  </HStack>
                  {inv.fundedFee || inv.reserveAmount ? <Muted style={{ marginTop: 4 }}>{[inv.fundedFee ? `Factor fee ${formatMoney(inv.fundedFee)}` : '', inv.reserveAmount ? `reserve ${formatMoney(inv.reserveAmount)}` : ''].filter(Boolean).join(' · ')}</Muted> : null}
                  {inv.factorProblem ? <Muted style={{ color: colors.red, marginTop: 4, fontWeight: '600' }}>{inv.factorProblem}</Muted> : null}
                  {inv.qboError && qb !== 'synced' ? <Muted style={{ color: colors.red, marginTop: 4 }}>{inv.qboError}</Muted> : null}
                  <HStack gap={14} style={{ marginTop: 8, flexWrap: 'wrap' }}>
                    {inv.status === 'exported' ? (
                      <Link label="Mark submitted" busy={rowBusy === `s${inv.id}`} onPress={() => router.push({ pathname: '/submitted', params: { ids: inv.id } })} />
                    ) : null}
                    {inv.status === 'sent' && !inv.fundedAt && data.settings.billingMode !== 'direct' ? (
                      <Link label="Record funding" onPress={() => router.push(`/invoice/${inv.loadId}`)} />
                    ) : null}
                    {inv.sentVia === 'broker_email' && (inv.emailStatus?.status === 'bounced' || inv.emailStatus?.status === 'failed') ? (
                      <Link label="Fix email and resend" busy={rowBusy === `r${inv.id}`} onPress={() => {
                        const broker = data.brokers.find((b) => b.id === load?.brokerId);
                        if (broker?.emailBouncedAt) router.push('/brokers');
                        else act(`r${inv.id}`, () => resendInvoice(inv.id));
                      }} />
                    ) : null}
                    {inv.factorProblem ? <Link label="Clear problem" busy={rowBusy === `c${inv.id}`} onPress={() => act(`c${inv.id}`, () => clearFactorProblem(inv.id))} /> : null}
                    {inv.status === 'void' ? <Muted>{`Void: ${inv.voidReason ?? ''}`}</Muted> : null}
                    {inv.status === 'sent' && !(asking?.id === inv.id && asking.what === 'paid') ? <Link label="Mark paid" busy={rowBusy === `p${inv.id}`} onPress={() => setAsking({ id: inv.id, what: 'paid' })} /> : null}
                    {inv.status === 'sent' && asking?.id === inv.id && asking.what === 'paid' ? (
                      <>
                        <Muted>{`Paid in full, ${formatMoney(inv.total)}?`}</Muted>
                        <Link label="Yes, mark paid" busy={rowBusy === `p${inv.id}`} onPress={() => { setAsking(null); act(`p${inv.id}`, () => markPaid(inv.id)); }} />
                        <Link label="No" onPress={() => setAsking(null)} />
                      </>
                    ) : null}
                    {inv.status === 'paid' && !(asking?.id === inv.id && asking.what === 'undo') ? <Link label="Undo paid" busy={rowBusy === `u${inv.id}`} onPress={() => setAsking({ id: inv.id, what: 'undo' })} /> : null}
                    {inv.status === 'paid' && asking?.id === inv.id && asking.what === 'undo' ? (
                      <>
                        <Muted>Put this invoice back to not paid?</Muted>
                        <Link label="Yes, undo" busy={rowBusy === `u${inv.id}`} onPress={() => { setAsking(null); act(`u${inv.id}`, () => unmarkPaid(inv.id)); }} />
                        <Link label="No" onPress={() => setAsking(null)} />
                      </>
                    ) : null}
                    {data.settings.integrations.quickbooks && qb !== 'synced' && inv.qboErrorCode !== 'number_clash' ? (
                      <Link label={qb === 'error' ? 'Retry QuickBooks' : 'Sync to QuickBooks'} busy={rowBusy === `q${inv.id}`} onPress={() => act(`q${inv.id}`, () => syncQuickBooks(inv.id))} />
                    ) : null}
                    {data.settings.integrations.quickbooks && inv.qboErrorCode === 'number_clash' ? (
                      <Link label={`Sync as ${data.settings.quickbooksNumberPrefix || 'HB-'}${inv.number}`} busy={rowBusy === `q${inv.id}`} onPress={() => act(`q${inv.id}`, () => syncQuickBooks(inv.id, { usePrefix: true }))} />
                    ) : null}
                  </HStack>
                </Card>
              );
            })
          ) : (
            <Empty icon="paper-plane-outline" title="Nothing sent yet" />
          )}
        </>
      ) : null}
      {wide ? <PacketDrawer loadIds={ready.map((l) => l.id)} openId={drawer} onClose={() => setDrawer(null)} onOpen={setDrawer} exportMode={exportMode} /> : null}
    </Screen>
  );
}

function Link({ label, onPress, busy }: { label: string; onPress: () => void; busy?: boolean }) {
  return (
    <Pressable onPress={busy ? undefined : onPress} hitSlop={8} accessibilityRole="button">
      <Body style={{ color: colors.accentInk, fontWeight: '700', opacity: busy ? 0.5 : 1 }}>{busy ? `${label}…` : label}</Body>
    </Pressable>
  );
}

/** Delivery of the last email with this invoice. The invoice's own status doesn't change. */
function emailPill(st: NonNullable<Invoice['emailStatus']>['status']): { label: string; tone: 'green' | 'red' | 'neutral'; icon: 'mail-outline' } {
  if (st === 'delivered') return { label: 'Delivered', tone: 'green', icon: 'mail-outline' };
  if (st === 'bounced') return { label: 'Bounced', tone: 'red', icon: 'mail-outline' };
  if (st === 'complained') return { label: 'Marked as spam', tone: 'red', icon: 'mail-outline' };
  if (st === 'failed') return { label: 'Email failed', tone: 'red', icon: 'mail-outline' };
  return { label: 'Emailed', tone: 'neutral', icon: 'mail-outline' };
}

function statusPill(inv: Invoice): { label: string; tone: 'green' | 'amber' | 'blue' | 'neutral' } {
  if (inv.status === 'paid') return { label: inv.amountPaid !== undefined && inv.amountPaid < inv.total ? `Paid ${formatMoney(inv.amountPaid)} (short)` : 'Paid', tone: 'green' };
  if (inv.status === 'exported') return { label: 'Exported · upload pending', tone: 'amber' };
  if (inv.status === 'void') return { label: 'Void', tone: 'neutral' };
  if (inv.sentVia === 'broker_email') return { label: 'Awaiting broker payment', tone: 'amber' };
  return { label: inv.fundedAt ? 'Awaiting broker payment' : 'Submitted · awaiting funding', tone: 'amber' };
}

function invoiceTimeline(inv: Invoice) {
  const via = inv.sentVia === 'ftp' ? 'FTP' : inv.sentVia === 'upload' ? 'portal upload' : inv.sentVia === 'broker_email' ? 'email to broker' : 'email';
  const parts = [
    inv.exportedAt ? `Exported ${fmtDay(inv.exportedAt)}` : '',
    inv.sentAt ? `Submitted ${fmtDay(inv.sentAt)} by ${via}${inv.submissionRef ? ` (#${inv.submissionRef})` : ''}` : '',
    inv.fundedAt ? `Funded ${fmtDay(inv.fundedAt)}` : '',
    inv.paidAt ? `Paid ${fmtDay(inv.paidAt)}` : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

const st = StyleSheet.create({
  tiles: { flexDirection: 'row', gap: 8 },
  tile: { flex: 1, borderWidth: 1, borderColor: colors.line, borderRadius: 12, padding: 12, gap: 2, backgroundColor: colors.surface },
  tileOn: { borderColor: colors.accent, borderWidth: 2, padding: 11 },
  readyCard: { flexDirection: 'row', alignItems: 'center', gap: 14 },
});
