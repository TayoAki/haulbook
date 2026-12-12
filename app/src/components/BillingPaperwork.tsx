// Paperwork controls where billers work (Billing's "Needs work" list and the invoice packet page): each document on
// the load with its review state, "Ask for rescan" with a note to the driver, and "Ask the driver" for missing
// paperwork, all inline. Same endpoints and pushes as the document inbox (DocReview) and the paperwork request screen.
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { DOC_LABELS } from '../lib/billing';
import { paperworkFor, requestText, rescanReasons, type PaperRow } from '../lib/billingDocs';
import { fmtDay, fmtDayTime } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';
import type { DocType, Load } from '../types';
import { REVIEW } from './DocReview';
import { EsignBadge } from './EsignCard';
import { Body, Button, Card, Checkbox, Chips, Field, HStack, Icon, Muted, Pill } from './ui';

const ASKABLE: DocType[] = ['pod', 'rate_con', 'bol', 'lumper', 'scale', 'other'];

export function BillingPaperwork({ load, title = true }: { load: Load; title?: boolean }) {
  const { data, reviewDocument, requestPaperwork } = useStore();
  const p = paperworkFor(load, data.documents, data.paperworkRequests ?? []);
  const driver = data.drivers.find((d) => d.id === load.driverId);
  const [open, setOpen] = useState<string | null>(null); // doc id being sent back, or 'ask'
  const [note, setNote] = useState('');
  const [types, setTypes] = useState<DocType[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const start = (key: string) => {
    setOpen(key);
    // A POD missing a page: "Please send POD page 2 with the receiver's signature".
    setNote(key === 'ask' ? p.askNote : '');
    setErr(null);
    setDone(null);
    if (key === 'ask') setTypes(p.askTypes);
  };
  async function run(fn: () => Promise<void>, msg: string) {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      setOpen(null);
      setDone(msg);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Not sent');
    } finally {
      setBusy(false);
    }
  }
  const first = driver?.name?.split(' ')[0] ?? 'the driver';

  return (
    <Card style={{ gap: 8 }}>
      {title ? (
        <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
          <Body style={{ fontWeight: '700' }}>Paperwork</Body>
          {p.rescans.length ? <Pill label={`${p.rescans.length} rescan${p.rescans.length === 1 ? '' : 's'} pending`} tone="red" icon="camera-reverse-outline" /> : null}
        </HStack>
      ) : null}

      {p.rows.map((r) => (
        <View key={r.doc.id} style={st.row}>
          <DocLine r={r} />
          {r.status === 'rescan' ? (
            <Muted style={{ color: colors.red }}>Rescan asked {r.doc.reviewedAt ? fmtDayTime(r.doc.reviewedAt) : ''}{r.doc.reviewNote ? ` · "${r.doc.reviewNote}"` : ''}. Waiting for {first}.</Muted>
          ) : null}
          {r.canRescan && open !== r.doc.id ? (
            <Pressable accessibilityRole="button" onPress={() => start(r.doc.id)} hitSlop={6} style={st.linkBtn}>
              <Icon name="camera-reverse-outline" size={15} color={colors.accent} />
              <Body style={st.link}>Ask for rescan</Body>
            </Pressable>
          ) : null}
          {open === r.doc.id ? (
            <View style={st.form}>
              <Body style={{ fontWeight: '700' }}>What should {first} fix on the {(DOC_LABELS[r.doc.type] ?? r.doc.type).toLowerCase()}?</Body>
              <Chips value={note} onChange={setNote} options={rescanReasons(r.doc.type).map((n) => ({ value: n, label: n }))} />
              <Field label="Note to the driver" value={note} onChangeText={setNote} placeholder="Shown to the driver with the request" />
              <HStack gap={8} style={{ flexWrap: 'wrap' }}>
                <Button small variant="secondary" title="Cancel" onPress={() => setOpen(null)} />
                <Button small title="Send rescan request" icon="paper-plane" loading={busy} onPress={() => run(() => reviewDocument(r.doc.id, { reviewStatus: 'rescan', reviewNote: note.trim() }), `Rescan asked. ${first} gets a notification.`)} />
              </HStack>
            </View>
          ) : null}
        </View>
      ))}

      {p.missing.map((t) => (
        <HStack key={t} gap={8} style={st.row}>
          <Icon name="add-circle-outline" size={18} color={colors.red} />
          <Body style={{ flex: 1, color: colors.red, fontWeight: '600' }}>{DOC_LABELS[t]} missing</Body>
        </HStack>
      ))}

      {p.request ? (
        <HStack gap={8} style={{ alignItems: 'flex-start' }}>
          <Icon name="time-outline" size={16} color={colors.amber} />
          <Muted style={{ flex: 1 }}>{requestText(p.request, driver?.name)} · {fmtDay(p.request.createdAt)}{p.request.note ? ` · "${p.request.note}"` : ''}</Muted>
        </HStack>
      ) : null}

      {open === 'ask' ? (
        <View style={st.form}>
          <Body style={{ fontWeight: '700' }}>Ask {first} for</Body>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
            {ASKABLE.map((t) => {
              const on = types.includes(t);
              const flip = () => setTypes(on ? types.filter((x) => x !== t) : [...types, t]);
              return (
                <Pressable key={t} onPress={flip} accessibilityRole="checkbox" accessibilityState={{ checked: on }} style={st.check}>
                  <Checkbox checked={on} onPress={flip} label={DOC_LABELS[t]} />
                  <Body style={{ fontWeight: p.missing.includes(t) ? '700' : '400' }}>{DOC_LABELS[t]}</Body>
                </Pressable>
              );
            })}
          </View>
          <Field label="Note for the driver (optional)" value={note} onChangeText={setNote} placeholder="e.g. The receiver's signature is cut off" />
          {p.request ? <Muted>This replaces the open request.</Muted> : null}
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <Button small variant="secondary" title="Cancel" onPress={() => setOpen(null)} />
            <Button small title={`Ask ${first}`} icon="paper-plane" disabled={!types.length} loading={busy} onPress={() => run(() => requestPaperwork(load.id, types, note.trim() || undefined), `Sent. ${first} gets a notification; it closes when they scan it.`)} />
          </HStack>
        </View>
      ) : p.canAsk ? (
        <Pressable accessibilityRole="button" onPress={() => start('ask')} hitSlop={6} style={[st.linkBtn, { marginLeft: 0 }]}>
          <Icon name="paper-plane-outline" size={15} color={colors.accent} />
          <Body style={st.link}>{p.request ? 'Ask the driver again' : 'Ask the driver'}</Body>
        </Pressable>
      ) : (
        <Muted>Assign a driver to ask for paperwork.</Muted>
      )}

      {done ? <Muted style={{ color: colors.green, fontWeight: '600' }}>{done}</Muted> : null}
      {err ? <Muted style={{ color: colors.red }}>{err}</Muted> : null}
    </Card>
  );
}

function DocLine({ r }: { r: PaperRow }) {
  const rv = REVIEW[r.status];
  return (
    <View style={{ gap: 2 }}>
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        <Icon name={r.status === 'accepted' ? 'checkmark-circle' : r.status === 'rescan' || r.status === 'rejected' || r.problem ? 'alert-circle' : 'document-text-outline'} size={18}
          color={r.status === 'accepted' ? colors.green : r.status === 'rescan' || r.status === 'rejected' || r.problem ? colors.red : colors.ink3} />
        <Body style={{ fontWeight: '600', flexShrink: 1 }}>{DOC_LABELS[r.doc.type] ?? r.doc.type}</Body>
        <Muted>{r.doc.pages.length} {r.doc.pages.length === 1 ? 'page' : 'pages'}</Muted>
        <Pill label={rv.label} tone={rv.tone} />
        <EsignBadge doc={r.doc} />
      </HStack>
      {r.problem ? <Muted style={{ color: colors.red, marginLeft: 26 }}>{r.problem}</Muted> : null}
    </View>
  );
}

const st = StyleSheet.create({
  row: { gap: 6, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  linkBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', marginLeft: 26 },
  link: { color: colors.accentInk, fontWeight: '700' },
  form: { gap: 10, padding: 12, borderRadius: radius.md, backgroundColor: colors.surfaceAlt },
  check: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 32 },
});
