// Billing > Collections (plan 09): what brokers owe, by age; the morning reminder queue the biller reviews and
// sends; broker statements; days-to-pay. Nothing reaches a broker until the office presses Send.
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';
import { getApi } from '../api';
import { BUCKET_LABELS, payText } from '../lib/collections';
import { fmtDay, formatMoney } from '../lib/format';
import { colors, radius } from '../theme';
import type { AgingBucket, BrokerAging, BrokerStatement, CollectionsLogItem, CollectionsView, Reminder, ReminderQueue } from '../types';
import { Banner, Body, Button, Card, Checkbox, Empty, Field, HStack, Label, Muted, Pill, Toggle, useWide } from './ui';

const BUCKETS: AgingBucket[] = ['current', '1-30', '31-60', '61-90', '90+'];
const fetchAll = () => {
  const api = getApi();
  return Promise.all([api.collections(), api.reminders(), api.collectionsLog()]);
};
const msg = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

export function Collections() {
  const wide = useWide();
  const [view, setView] = useState<CollectionsView | null>(null);
  const [queue, setQueue] = useState<ReminderQueue | null>(null);
  const [log, setLog] = useState<CollectionsLogItem[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);

  const apply = useCallback((p: Promise<[CollectionsView, ReminderQueue, CollectionsLogItem[]]>) =>
    p.then(([v, q, l]) => { setView(v); setQueue(q); setLog(l); setErr(null); }, (e) => setErr(msg(e))), []);
  const load = useCallback(() => apply(fetchAll()), [apply]);
  useEffect(() => { apply(fetchAll()); }, [apply]);

  const act = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    setErr(null);
    setNote(null);
    try {
      const done = await fn();
      if (done) setNote(done);
      await load();
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(null);
    }
  };

  if (!view || !queue) return err ? <Banner tone="red" title="Collections didn't load" body={err} action="Try again" onAction={load} /> : <Muted>Loading…</Muted>;

  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const send = () => act('send', async () => {
    const r = await getApi().sendReminders([...picked]);
    setPicked(new Set());
    const sent = r.results.filter((x) => x.status === 'sent').length, failed = r.results.filter((x) => x.status === 'failed').length;
    return `${sent} reminder${sent === 1 ? '' : 's'} sent${failed ? `, ${failed} failed (still in the queue)` : ''}.`;
  });
  const skip = () => act('skip', async () => { await getApi().skipReminders([...picked]); setPicked(new Set()); return 'Skipped.'; });

  return (
    <View style={{ gap: 12 }}>
      {err ? <Banner tone="red" title="Not done" body={err} /> : null}
      {note ? <Banner tone="green" icon="checkmark-circle" title={note} /> : null}
      {view.warnings.map((w) => <Banner key={w.brokerId} tone="red" title="Broker authority not active" body={w.message} />)}

      <Card style={{ gap: 10 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ fontWeight: '700' }}>Owed by brokers</Body>
          <Body style={{ fontWeight: '800' }}>{formatMoney(view.totals.total)}</Body>
        </HStack>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {BUCKETS.map((b) => (
            <View key={b} style={[st.tile, { flexBasis: wide ? 0 : '30%', flexGrow: 1 }]}>
              <Muted>{BUCKET_LABELS[b]}</Muted>
              <Body style={{ fontWeight: '700', color: b !== 'current' && view.totals[b] > 0 ? colors.red : colors.ink }}>{formatMoney(view.totals[b])}</Body>
            </View>
          ))}
        </View>
        {view.overdue.count ? <Muted>Overdue: {formatMoney(view.overdue.amount)} across {view.overdue.count} invoice{view.overdue.count === 1 ? '' : 's'}.</Muted> : <Muted>Nothing is overdue.</Muted>}
      </Card>

      <Label>Reminders due today ({queue.reminders.length})</Label>
      {!queue.email ? <Banner tone="amber" title="Email isn't set up" body="Reminders can be reviewed here but not sent until email sending is set up on the server." /> : null}
      {queue.reminders.length ? (
        <>
          <Muted>Nothing goes to a broker until you send it. Open a reminder to read or change the email.</Muted>
          {queue.reminders.map((r) => <ReminderCard key={`${r.id}:${r.subject}:${r.message}`} r={r} picked={picked.has(r.id)} onPick={() => toggle(r.id)} onSaved={load} />)}
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Button small title={picked.size ? `Send ${picked.size} reminder${picked.size === 1 ? '' : 's'}` : 'Pick reminders to send'} icon="paper-plane" disabled={!picked.size || !queue.email} loading={busy === 'send'} onPress={send} />
            <Button small variant="secondary" title="Skip" disabled={!picked.size} loading={busy === 'skip'} onPress={skip} />
            <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setPicked(picked.size === queue.reminders.length ? new Set() : new Set(queue.reminders.map((r) => r.id)))}>
              <Body style={{ color: colors.accentInk, fontWeight: '700' }}>{picked.size === queue.reminders.length ? 'Clear' : 'Select all'}</Body>
            </Pressable>
          </HStack>
        </>
      ) : (
        <Muted>No reminders due. Reminders come up on the due date, then {queue.settings.schedule.filter((d) => d > 0).join(', ')} days late.</Muted>
      )}
      {queue.canAuto || queue.settings.auto ? (
        <Card style={{ gap: 6 }}>
          <HStack style={{ justifyContent: 'space-between' }}>
            <Body style={{ fontWeight: '700', flex: 1 }}>Send reminders automatically</Body>
            <Toggle value={queue.settings.auto} onChange={(v) => act('auto', async () => { await getApi().setReminderSettings({ auto: v }); })} />
          </HStack>
          <Muted>{queue.settings.auto ? 'Each morning the queue goes out without review. Bounced billing emails wait for you.' : 'Off: you review and send each morning.'}</Muted>
        </Card>
      ) : null}

      <Label>By broker</Label>
      {view.brokers.length ? (
        view.brokers.map((g) => <BrokerCard key={g.brokerId ?? 'none'} g={g} wide={wide} />)
      ) : (
        <Empty icon="cash-outline" title="Nothing owed" body="Invoices billed to brokers show here once they're sent, until they're paid." />
      )}

      {view.fundedUnpaid.length || view.awaitingFunding.length ? (
        <>
          <Label>Factored</Label>
          <Muted>The factor collects these. No reminders go to brokers. Watch the oldest for recourse.</Muted>
          {view.fundedUnpaid.map((i) => (
            <Card key={i.id}>
              <HStack style={{ justifyContent: 'space-between' }}>
                <Body style={{ fontWeight: '700', flexShrink: 1 }} numberOfLines={1}>{i.number} · #{i.loadNumber}</Body>
                <Body style={{ fontWeight: '800' }}>{formatMoney(i.balance)}</Body>
              </HStack>
              <Muted>{i.brokerName} · funded {fmtDay(i.fundedAt!)} · {i.daysLate > 0 ? `${i.daysLate} days past terms` : 'within terms'}</Muted>
            </Card>
          ))}
          {view.awaitingFunding.length ? <Muted>{view.awaitingFunding.length} submitted invoice{view.awaitingFunding.length === 1 ? '' : 's'} not funded yet ({formatMoney(view.awaitingFunding.reduce((t, i) => t + i.balance, 0))}).</Muted> : null}
        </>
      ) : null}

      {log.length ? (
        <>
          <Label>Sent</Label>
          <Card style={{ gap: 8 }}>
            {log.slice(0, 15).map((x) => (
              <View key={x.id} style={{ gap: 2 }}>
                <HStack gap={6} style={{ flexWrap: 'wrap' }}>
                  <Body style={{ flexShrink: 1 }}>{x.brokerName}: {x.text}</Body>
                  {x.emailStatus === 'bounced' || x.emailStatus === 'complained' ? <Pill label="Bounced" tone="red" icon="mail-outline" /> : x.emailStatus === 'delivered' ? <Pill label="Delivered" tone="green" icon="mail-outline" /> : null}
                </HStack>
                <Muted>{fmtDay(x.at)}{x.by ? ` · ${x.by}` : ''}</Muted>
              </View>
            ))}
          </Card>
        </>
      ) : null}
    </View>
  );
}

function ReminderCard({ r, picked, onPick, onSaved }: { r: Reminder; picked: boolean; onPick: () => void; onSaved: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState(r.subject);
  const [message, setMessage] = useState(r.message);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await getApi().editReminder(r.id, { subject, message });
      await onSaved();
      setOpen(false);
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
        <Checkbox checked={picked} onPress={onPick} label={`Pick reminder for ${r.number}`} />
        <Pressable accessibilityRole="button" style={{ flex: 1 }} onPress={() => setOpen(!open)}>
          <HStack style={{ justifyContent: 'space-between' }}>
            <Body style={{ fontWeight: '700', flexShrink: 1 }} numberOfLines={1}>{r.brokerName} · {r.number}</Body>
            <Body style={{ fontWeight: '800' }}>{formatMoney(r.balance)}</Body>
          </HStack>
          <Muted numberOfLines={1}>#{r.loadNumber} · {r.daysLate > 0 ? `${r.daysLate} days late` : 'due today'} · to {r.to}</Muted>
          <HStack gap={6} style={{ marginTop: 4, flexWrap: 'wrap' }}>
            {r.status === 'failed' ? <Pill label="Send failed" tone="red" /> : null}
            {r.bounced ? <Pill label="Billing email bounced" tone="red" /> : null}
            {r.edited ? <Pill label="Edited" tone="blue" /> : null}
            <Body style={{ color: colors.accentInk, fontWeight: '700' }}>{open ? 'Close' : 'Read email'}</Body>
          </HStack>
        </Pressable>
      </View>
      {r.error ? <Muted style={{ color: colors.red }}>{r.error}</Muted> : null}
      {open ? (
        <View style={{ gap: 8 }}>
          <Field label="Subject" value={subject} onChangeText={setSubject} />
          <View style={{ gap: 6 }}>
            <Muted>Message (the invoice packet is attached)</Muted>
            <TextInput accessibilityLabel="Message" multiline value={message} onChangeText={setMessage} style={st.message} placeholderTextColor={colors.ink3} />
          </View>
          {err ? <Muted style={{ color: colors.red }}>{err}</Muted> : null}
          <HStack gap={8}>
            <Button small variant="secondary" title="Cancel" onPress={() => { setOpen(false); setSubject(r.subject); setMessage(r.message); }} />
            <Button small title="Save changes" loading={busy} disabled={subject === r.subject && message === r.message} onPress={save} />
          </HStack>
        </View>
      ) : null}
    </Card>
  );
}

function BrokerCard({ g, wide }: { g: BrokerAging; wide: boolean }) {
  const [open, setOpen] = useState(false);
  const [stmt, setStmt] = useState<BrokerStatement | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setErr(null);
    try { await fn(); } catch (e) { setErr(msg(e)); } finally { setBusy(null); }
  };
  const late = g.total - g.buckets.current;
  return (
    <Card style={{ gap: 8 }}>
      <Pressable accessibilityRole="button" onPress={() => setOpen(!open)}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ fontWeight: '700', flexShrink: 1 }} numberOfLines={1}>{g.name}</Body>
          <Body style={{ fontWeight: '800' }}>{formatMoney(g.total)}</Body>
        </HStack>
        <Muted>
          {g.invoices.length} open · {g.termsDays}-day terms{late > 0 ? ` · ${formatMoney(late)} late` : ''}{g.daysToPay ? ` · ${payText(g.daysToPay)}` : ''}
        </Muted>
        <HStack gap={6} style={{ marginTop: 6, flexWrap: 'wrap' }}>
          {BUCKETS.filter((b) => g.buckets[b] > 0).map((b) => <Pill key={b} label={`${BUCKET_LABELS[b]}: ${formatMoney(g.buckets[b])}`} tone={b === 'current' ? 'neutral' : b === '1-30' ? 'amber' : 'red'} />)}
          {g.emailBounced ? <Pill label="Billing email bounced" tone="red" /> : null}
          {g.authority?.brokerAuthority === 'inactive' ? <Pill label="Authority not active" tone="red" /> : null}
        </HStack>
      </Pressable>
      {open ? (
        <View style={{ gap: 6 }}>
          {g.invoices.map((i) => (
            <View key={i.id} style={[st.line, { flexDirection: wide ? 'row' : 'column', justifyContent: 'space-between', gap: 2 }]}>
              <Body style={{ flexShrink: 1 }}>{i.number} · #{i.loadNumber}</Body>
              <Muted>
                {i.daysLate > 0 ? `${i.daysLate} days late` : `due ${fmtDay(i.dueAt ?? i.sentAt)}`} · {i.shortPaid ? `short paid, ${formatMoney(i.balance)} still due` : formatMoney(i.balance)}
              </Muted>
            </View>
          ))}
        </View>
      ) : null}
      {err ? <Muted style={{ color: colors.red }}>{err}</Muted> : null}
      {done ? <Muted style={{ color: colors.green }}>{done}</Muted> : null}
      {g.brokerId ? (
        <HStack gap={8} style={{ flexWrap: 'wrap' }}>
          <Button small variant="secondary" icon="document-text-outline" title={stmt ? 'Open statement' : 'Statement PDF'} loading={busy === 'build'} onPress={() => run('build', async () => {
            const s = stmt ?? (await getApi().buildStatement(g.brokerId!));
            setStmt(s);
            await WebBrowser.openBrowserAsync(s.url);
          })} />
          {stmt ? (
            <Button small icon="mail-outline" title={`Email to ${stmt.to || 'broker'}`} disabled={!stmt.to} loading={busy === 'email'} onPress={() => run('email', async () => {
              const r = await getApi().emailStatement(stmt.id);
              setDone(`Statement emailed to ${r.emailedTo.join(', ')}.`);
            })} />
          ) : null}
        </HStack>
      ) : null}
    </Card>
  );
}

const st = StyleSheet.create({
  tile: { backgroundColor: colors.surfaceAlt, borderRadius: radius.md, padding: 10, gap: 2, minWidth: 90 },
  line: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line, paddingTop: 6 },
  message: { minHeight: 140, borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: 12, fontSize: 15, color: colors.ink, backgroundColor: colors.surface, textAlignVertical: 'top' },
});
