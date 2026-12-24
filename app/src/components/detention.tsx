// Per-broker detention terms and "Notify broker" (api/src/detention-terms.ts, detention-notices.ts), and missing POD
// pages (pagecheck.ts) where the office works: the broker page, Book a load, the load page and Today.
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';
import { getApi } from '../api';
import { BLANK_TERMS, DOC_REQ_LABELS, docsLine, minutesUntil, pageProblem, termsLine } from '../lib/detention';
import { fmtDayTime, fmtTime } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';
import type { Broker, DetentionDocReq, DetentionNotice, DetentionTerms, LoadDetention } from '../types';
import { Banner, Body, Button, Card, Checkbox, Chips, Field, HStack, Icon, Muted, Pill, SectionTitle, Toggle, useWide } from './ui';

const n = (s: string) => Number(s.replace(/[^0-9.]/g, '')) || 0;
const DOCS = Object.keys(DOC_REQ_LABELS) as DetentionDocReq[];
const FROM: Record<DetentionNotice['arrivedFrom'], string> = { gps: 'GPS', eld: 'ELD', driver: "driver's report" };

/** The company's own rule, as one line. */
function companyLine(rules: any) {
  const d = rules?.detention;
  return d ? `${d.freeHours ?? 2} h free, then $${d.customerRate}/h (your company rule).` : 'Your company rule.';
}

// ---------------------------------------------------------------- Brokers: the "Detention terms" section

export function BrokerDetentionTerms({ broker }: { broker: Broker }) {
  const { data, refresh } = useStore();
  const wide = useWide();
  const [own, setOwn] = useState(!!broker.detentionTerms);
  const [t, setT] = useState<DetentionTerms>(broker.detentionTerms ?? { ...BLANK_TERMS, noticeEmail: '' });
  const [notice, setNotice] = useState<'none' | 'arrival' | 'free_end'>(broker.detentionTerms?.noticeMinutes == null ? 'none' : broker.detentionTerms.noticeFrom);
  const [allPages, setAllPages] = useState(!!broker.podAllPages);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const set = (p: Partial<DetentionTerms>) => setT((x) => ({ ...x, ...p }));
  const row = { flexDirection: wide ? 'row' : 'column', gap: 10 } as const;
  const cell = wide ? { flex: 1 } : undefined;

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const terms = own ? { ...t, noticeMinutes: notice === 'none' ? null : t.noticeMinutes ?? 30, noticeFrom: notice === 'none' ? t.noticeFrom : notice } : null;
      await getApi().saveBrokerDetentionTerms(broker.id, { terms, podAllPages: allPages });
      await refresh();
      setMsg({ ok: true, text: 'Saved. New detention on this broker\'s loads uses these terms.' });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Not saved' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SectionTitle title="Detention terms" />
      <Card style={{ gap: 12 }}>
        <HStack style={{ justifyContent: 'space-between', gap: 10 }}>
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '700' }}>This broker has its own detention terms</Body>
            <Muted>{own ? termsLine({ ...t, noticeMinutes: notice === 'none' ? null : t.noticeMinutes ?? 30, noticeFrom: notice === 'none' ? t.noticeFrom : notice }) : companyLine(data.settings?.rules)}</Muted>
          </View>
          <Toggle value={own} onChange={setOwn} />
        </HStack>

        {own ? (
          <>
            <View style={row}>
              <Field style={cell} label="Free time" suffix="hr" value={String(t.freeHours)} onChangeText={(v) => set({ freeHours: n(v) })} keyboardType="decimal-pad" />
              <Field style={cell} label="Rate" prefix="$" suffix="/hr" value={String(t.rate)} onChangeText={(v) => set({ rate: n(v) })} keyboardType="decimal-pad" />
              <Field style={cell} label="Most per stop (optional)" prefix="$" value={t.maxAmount == null ? '' : String(t.maxAmount)} onChangeText={(v) => set({ maxAmount: v.trim() ? n(v) : null })} keyboardType="decimal-pad" placeholder="No cap" />
            </View>
            <View style={{ gap: 6 }}>
              <Muted>Billed in steps of</Muted>
              <Chips value={String(t.incrementMinutes)} onChange={(v) => set({ incrementMinutes: Number(v) })} options={[{ value: '15', label: '15 min' }, { value: '30', label: '30 min' }, { value: '60', label: '1 hour' }]} />
            </View>
            <View style={{ gap: 6 }}>
              <Muted>Notice they want</Muted>
              <Chips value={notice} onChange={setNotice} options={[{ value: 'none', label: 'None' }, { value: 'arrival', label: 'Within X min of arrival' }, { value: 'free_end', label: 'Before free time ends' }]} />
            </View>
            {notice !== 'none' ? (
              <View style={row}>
                <Field style={cell} label={notice === 'arrival' ? 'Minutes after arrival' : 'Minutes before free time ends'} suffix="min" value={String(t.noticeMinutes ?? 30)} onChangeText={(v) => set({ noticeMinutes: n(v) })} keyboardType="number-pad" />
                <Field style={cell} label="Send notice to" value={t.noticeEmail} onChangeText={(v) => set({ noticeEmail: v })} placeholder={broker.email || 'tracking@broker.com'} keyboardType="email-address" autoCapitalize="none" />
                <Field style={cell} label="Addressed to" value={t.noticeTo} onChangeText={(v) => set({ noticeTo: v })} placeholder="Track and trace" />
              </View>
            ) : null}
            <View style={{ gap: 8 }}>
              <Muted>Paperwork they need to pay detention</Muted>
              {DOCS.map((d) => {
                const on = t.docs.includes(d);
                const flip = () => set({ docs: on ? t.docs.filter((x) => x !== d) : [...t.docs, d] });
                return (
                  <Pressable key={d} onPress={flip} accessibilityRole="checkbox" accessibilityState={{ checked: on }} style={st.check}>
                    <Checkbox checked={on} onPress={flip} label={DOC_REQ_LABELS[d]} />
                    <Body style={{ flex: 1 }}>{DOC_REQ_LABELS[d]}</Body>
                  </Pressable>
                );
              })}
            </View>
          </>
        ) : null}

        <HStack style={{ justifyContent: 'space-between', gap: 10, paddingTop: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }}>
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '700' }}>Every POD page required</Body>
            <Muted>A missing page ("page 2 of 2") blocks billing for this broker.</Muted>
          </View>
          <Toggle value={allPages} onChange={setAllPages} />
        </HStack>
        <Button small title="Save detention terms" loading={busy} onPress={save} style={{ alignSelf: 'flex-start' }} />
        {msg ? <Muted style={{ color: msg.ok ? colors.green : colors.red, fontWeight: '600' }}>{msg.text}</Muted> : null}
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- Book a load / load page: the terms in one card

export function DetentionTermsLine({ broker }: { broker?: Broker }) {
  const { data } = useStore();
  if (!broker) return null;
  const t = broker.detentionTerms;
  return (
    <View style={st.terms}>
      <Icon name="time-outline" size={16} color={t ? colors.accent : colors.ink3} />
      <View style={{ flex: 1, gap: 2 }}>
        <Body style={{ fontWeight: '600' }}>{t ? `Detention (${broker.name} terms): ${termsLine(t)}` : `Detention: ${companyLine(data.settings?.rules)}`}</Body>
        {t && docsLine(t) ? <Muted>{docsLine(t)}</Muted> : null}
        {broker.podAllPages ? <Muted>Every POD page required.</Muted> : null}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- load page: notices and "Notify broker"

export function LoadDetentionCard({ loadId, openNotice }: { loadId: string; openNotice?: string }) {
  const { session } = useStore();
  const live = session?.mode === 'live' && session?.role === 'office';
  const [d, setD] = useState<LoadDetention | null>(null);
  const [version, setVersion] = useState(0);
  const [open, setOpen] = useState<string | null>(openNotice ?? null);
  useEffect(() => {
    if (!live) return;
    let on = true;
    getApi().loadDetention(loadId).then((x) => on && setD(x), () => on && setD(null));
    return () => { on = false; };
  }, [loadId, live, version]);
  if (!live || !d || !d.notices.length) return null;

  return (
    <>
      <SectionTitle title="Detention notices" />
      {d.notices.map((x) => (
        <Card key={x.id} style={{ gap: 8 }}>
          <NoticeHead x={x} />
          {x.sentAt ? (
            <HStack gap={8} style={{ alignItems: 'flex-start' }}>
              <Icon name="checkmark-circle" size={16} color={colors.green} />
              <Muted style={{ flex: 1, color: colors.green, fontWeight: '600' }}>Broker notified at {fmtDayTime(x.sentAt)}{x.sentByName ? ` by ${x.sentByName}` : ''}{x.sentTo?.length ? ` · ${x.sentTo.join(', ')}` : ''}</Muted>
            </HStack>
          ) : open === x.id && x.draft ? (
            <Compose notice={x} email={d.email} onCancel={() => setOpen(null)} onSent={() => { setOpen(null); setVersion((v) => v + 1); }} />
          ) : (
            <Button small title="Notify broker" icon="mail-outline" variant={x.alertedAt ? 'primary' : 'secondary'} onPress={() => setOpen(x.id)} style={{ alignSelf: 'flex-start' }} />
          )}
        </Card>
      ))}
    </>
  );
}

function NoticeHead({ x }: { x: DetentionNotice }) {
  const due = minutesUntil(x.dueAt);
  const late = !x.sentAt && x.dueAt && due !== null && due < 0;
  return (
    <View style={{ gap: 2 }}>
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        <Body style={{ fontWeight: '700', flexShrink: 1 }}>{x.place}</Body>
        {x.sentAt ? <Pill label="Broker notified" tone="green" /> : x.dueAt ? <Pill label={late ? `Notice was due ${fmtTime(x.dueAt)}` : `Notice due ${fmtTime(x.dueAt)}`} tone={late ? 'red' : 'amber'} /> : null}
      </HStack>
      <Muted>Arrived {fmtDayTime(x.arrivedAt)} ({FROM[x.arrivedFrom]}) · free time ends {fmtTime(x.freeEndsAt)}{x.departedAt ? ` · left ${fmtTime(x.departedAt)}` : ''}</Muted>
    </View>
  );
}

/** The pre-written email, editable. Sent only when the office presses Send. */
function Compose({ notice, email, onCancel, onSent }: { notice: DetentionNotice; email: boolean; onCancel: () => void; onSent: () => void }) {
  const [to, setTo] = useState(notice.draft!.to.join(', '));
  // The subject line is HaulBook's own and is not edited: the server writes it for every notice.
  const subject = notice.draft!.subject;
  const [body, setBody] = useState(notice.draft!.text);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function send() {
    setBusy(true);
    setErr(null);
    try {
      await getApi().sendDetentionNotice(notice.id, { to: to.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean), subject, body });
      onSent();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Not sent');
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={st.form}>
      <Field label="To" value={to} onChangeText={setTo} placeholder="Add the broker's email" autoCapitalize="none" keyboardType="email-address" />
      <View style={{ gap: 2 }}>
        <Muted style={{ fontWeight: '600', color: colors.ink2 }}>Subject</Muted>
        <Body>{subject}</Body>
      </View>
      <View style={{ gap: 6 }}>
        <Muted style={{ fontWeight: '600', color: colors.ink2 }}>Message</Muted>
        <TextInput accessibilityLabel="Message" value={body} onChangeText={setBody} multiline textAlignVertical="top" style={st.message} placeholderTextColor={colors.ink3} />
      </View>
      <Muted>Check the times before sending. Nothing goes to the broker until you press Send.</Muted>
      {!email ? <Banner tone="amber" title="Email sending isn't turned on yet" body="Copy the message and send it from your own email." /> : null}
      {err ? <Muted style={{ color: colors.red }}>{err}</Muted> : null}
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        <Button small variant="secondary" title="Cancel" onPress={onCancel} />
        <Button small title="Send to broker" icon="paper-plane" loading={busy} disabled={!email || !to.trim()} onPress={send} />
      </HStack>
    </View>
  );
}

// ---------------------------------------------------------------- Today: "Notify broker" alerts and missing POD pages

export function TodayDetentionAndPages() {
  const { data, session } = useStore();
  const live = session?.mode === 'live' && session?.role === 'office';
  const [alerts, setAlerts] = useState<DetentionNotice[]>([]);
  useEffect(() => {
    if (!live) return;
    let on = true;
    getApi().detentionNotices().then((x) => on && setAlerts(x), () => undefined);
    return () => { on = false; };
  }, [live]);
  const pages = data.documents
    .filter((d) => d.type === 'pod' && d.loadId && d.pageCheck?.missing?.length)
    .map((d) => ({ d, l: data.loads.find((l) => l.id === d.loadId) }))
    .filter((x) => x.l && x.l.status !== 'paid');
  if (!alerts.length && !pages.length) return null;
  return (
    <>
      {alerts.length ? <SectionTitle title="Tell the broker" /> : null}
      {alerts.map((a) => (
        <Card key={a.id} style={{ backgroundColor: colors.amberSoft, borderColor: colors.amberSoft, gap: 8 }}>
          <HStack gap={8} style={{ alignItems: 'flex-start' }}>
            <Icon name="time-outline" size={18} color={colors.amber} />
            <View style={{ flex: 1 }}>
              <Body style={{ fontWeight: '700' }}>#{a.loadNumber} · {a.place}</Body>
              <Muted>{a.dueAt ? `Broker notice due ${fmtTime(a.dueAt)}` : `Free time ends ${fmtTime(a.freeEndsAt)}`} · arrived {fmtTime(a.arrivedAt)} ({FROM[a.arrivedFrom]})</Muted>
            </View>
          </HStack>
          <Button small title="Notify broker" icon="mail-outline" onPress={() => router.push({ pathname: '/load/[id]', params: { id: a.loadId, notify: a.id } })} style={{ alignSelf: 'flex-start' }} />
        </Card>
      ))}
      {pages.length ? <SectionTitle title="Missing POD pages" /> : null}
      {pages.map(({ d, l }) => (
        <Card key={d.id} onPress={() => router.push(`/load/${l!.id}`)} style={{ backgroundColor: colors.redSoft, borderColor: colors.redSoft, gap: 6 }}>
          <HStack gap={8}>
            <Icon name="documents-outline" size={18} color={colors.red} />
            <Body style={{ flex: 1, color: colors.red, fontWeight: '700' }}>#{l!.loadNumber} · {pageProblem(d)}</Body>
          </HStack>
          {l!.driverId ? <Button small variant="secondary" title="Ask the driver" icon="paper-plane-outline" onPress={() => router.push(`/request/${l!.id}`)} style={{ alignSelf: 'flex-start' }} /> : null}
        </Card>
      ))}
    </>
  );
}

const st = StyleSheet.create({
  check: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 32 },
  form: { gap: 10, padding: 12, borderRadius: radius.md, backgroundColor: colors.surfaceAlt },
  message: { minHeight: 260, padding: 12, borderRadius: radius.md, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface, color: colors.ink, fontSize: 15, lineHeight: 21 },
  terms: { flexDirection: 'row', gap: 8, alignItems: 'flex-start', padding: 12, borderRadius: radius.md, backgroundColor: colors.surfaceAlt },
});
