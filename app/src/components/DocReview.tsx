import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { DOC_LABELS } from '../lib/billing';
import { REJECT_REASONS, RESCAN_REASONS } from '../lib/billingDocs';
import { pageProblem } from '../lib/detention';
import { fmtDayTime, shortCity } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';
import type { DocType, LoadDocument } from '../types';
import { StatusPill } from './domain';
import { EsignBadge, EsignCard } from './EsignCard';
import { TicketReadingCard } from './tickets';
import { Banner, Body, Button, Card, Chips, Field, H2, HStack, Icon, Label, Muted, Pill } from './ui';
import { DocPageView } from './PdfPages';

const TYPES: DocType[] = ['pod', 'bol', 'rate_con', 'lumper', 'scale', 'other'];

export const REVIEW = {
  new: { label: 'Needs review', tone: 'amber' as const },
  accepted: { label: 'Accepted', tone: 'green' as const },
  rescan: { label: 'Rescan requested', tone: 'red' as const },
  rejected: { label: 'Rejected', tone: 'neutral' as const },
};

/**
 * Office review of one scan: the page large, what the phone's OCR read, the AI check,
 * which load it belongs to, and Accept / Ask for rescan / Reject.
 * Used in the inbox's right pane (wide) and as its own screen (phone).
 */
export function DocReview({ doc, wide, onDone }: { doc: LoadDocument; wide: boolean; onDone?: () => void }) {
  const { data, reviewDocument } = useStore();
  const { width } = useWindowDimensions();
  const [page, setPage] = useState(0);
  const [mode, setMode] = useState<'view' | 'rescan' | 'reject' | 'move'>('view');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showText, setShowText] = useState(false);
  const [search, setSearch] = useState('');

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a different document starts on page 1, in view mode
    setPage(0);
    setMode('view');
    setNote('');
    setErr(null);
    setShowText(false);
  }, [doc.id]);

  const load = data.loads.find((l) => l.id === doc.loadId);
  const driver = data.drivers.find((d) => d.id === load?.driverId);
  const status = doc.reviewStatus ?? 'new';
  const f = doc.fields;
  const warn = doc.check && (!doc.check.legible || !doc.check.signed);

  async function act(key: string, review: Parameters<typeof reviewDocument>[1]) {
    setBusy(key);
    setErr(null);
    try {
      await reviewDocument(doc.id, review);
      setMode('view');
      onDone?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(null);
    }
  }

  const viewerW = wide ? Math.min(520, Math.max(320, (width - 248 - 380) * 0.5)) : Math.min(width - 32, 520);
  const candidates = data.loads
    .filter((l) => l.status !== 'paid' && (!search || `${l.loadNumber} ${l.pickupNumber} ${l.pickupCity} ${l.deliveryCity}`.toLowerCase().includes(search.toLowerCase())))
    .slice(0, 8);

  const actions = (
    <HStack gap={8} style={{ flexWrap: 'wrap' }}>
      {/* Not matched yet: say what to do instead of showing a faded Accept that looks broken. */}
      {doc.loadId ? (
        <Button small title="Accept" icon="checkmark" loading={busy === 'accept'} onPress={() => act('accept', { reviewStatus: 'accepted' })} />
      ) : (
        <View accessibilityRole="text" accessibilityLabel="Pick a load to accept this scan" style={st.pickFirst}>
          <Icon name={wide ? 'arrow-forward' : 'arrow-down'} size={15} color={colors.amber} />
          <Text style={st.pickFirstText}>{wide ? 'Pick a load on the right to accept' : 'Pick a load below to accept'}</Text>
        </View>
      )}
      <Button small variant="secondary" title="Ask for rescan" icon="camera-reverse-outline" onPress={() => setMode('rescan')} />
      <Button small variant="danger" title="Reject" onPress={() => setMode('reject')} />
    </HStack>
  );

  const viewer = (
    <View style={{ alignItems: 'center', gap: 10 }}>
      {doc.pages[page] ? <DocPageView page={doc.pages[page]} width={viewerW} /> : null}
      {doc.pages.length > 1 ? (
        <HStack gap={12}>
          <Pressable accessibilityRole="button" onPress={() => setPage(Math.max(0, page - 1))} hitSlop={8} style={st.pageBtn}><Icon name="chevron-back" size={16} /></Pressable>
          <Muted>Page {page + 1} of {doc.pages.length}</Muted>
          <Pressable accessibilityRole="button" onPress={() => setPage(Math.min(doc.pages.length - 1, page + 1))} hitSlop={8} style={st.pageBtn}><Icon name="chevron-forward" size={16} /></Pressable>
        </HStack>
      ) : null}
      {doc.pages[0]?.uri.startsWith('http') ? (
        <HStack gap={14} style={{ flexWrap: 'wrap', justifyContent: 'center' }}>
          <Pressable accessibilityRole="button" onPress={() => router.push(`/doc/${doc.id}?view=pages`)} hitSlop={6}>
            <Muted style={{ textDecorationLine: 'underline' }}>Open full size</Muted>
          </Pressable>
          {doc.esign ? null : (
            <Pressable accessibilityRole="button" onPress={() => router.push(`/sign/${doc.id}`)} hitSlop={6}>
              <Muted style={{ textDecorationLine: 'underline' }}>Sign or add text</Muted>
            </Pressable>
          )}
        </HStack>
      ) : null}
    </View>
  );

  const details = (
    <View style={{ gap: 12, flex: 1 }}>
      {/* Which load */}
      <Card style={{ gap: 8 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Label>Load</Label>
          {doc.matchedBy ? <Pill label={doc.matchedBy === 'ocr' ? 'Matched from scan text' : doc.matchedBy === 'office' ? 'Set by office' : doc.matchedBy === 'email' ? 'Matched from email' : 'Picked by driver'} tone={doc.matchedBy === 'ocr' || doc.matchedBy === 'email' ? 'blue' : 'neutral'} icon={doc.matchedBy === 'ocr' ? 'sparkles' : doc.matchedBy === 'email' ? 'mail-outline' : undefined} /> : null}
        </HStack>
        {load ? (
          <Pressable accessibilityRole="button" onPress={() => router.push(`/load/${load.id}`)}>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Body style={{ fontWeight: '800' }}>#{load.loadNumber}</Body>
              <StatusPill status={load.status} />
            </HStack>
            <Muted>{shortCity(load.pickupCity)} → {shortCity(load.deliveryCity)} · {load.pickupNumber || 'no PU #'}</Muted>
            <Muted>{driver?.name ?? 'No driver'}</Muted>
          </Pressable>
        ) : (
          <Banner tone="amber" icon="help-circle" title="Not matched to a load" body="The scan's text didn't contain a load or pickup number we know. Pick the load below." />
        )}
        {mode === 'move' || !load ? (
          <View style={{ gap: 8 }}>
            <Field label="Find a load" value={search} onChangeText={setSearch} placeholder="Load #, PU #, city" autoCapitalize="characters" />
            {candidates.map((l) => (
              <Pressable accessibilityRole="button" key={l.id} onPress={() => act(`move-${l.id}`, { loadId: l.id })} style={({ pressed }) => [st.cand, pressed && { opacity: 0.7 }]}>
                <View style={{ flex: 1 }}>
                  <Body style={{ fontWeight: '700' }}>#{l.loadNumber}</Body>
                  <Muted>{shortCity(l.pickupCity)} → {shortCity(l.deliveryCity)} · {data.drivers.find((d) => d.id === l.driverId)?.name ?? 'No driver'}</Muted>
                </View>
                {busy === `move-${l.id}` ? <Muted>Saving…</Muted> : <Icon name="arrow-forward" size={16} color={colors.ink3} />}
              </Pressable>
            ))}
          </View>
        ) : (
          <Pressable accessibilityRole="button" onPress={() => setMode('move')} hitSlop={6}><Text style={st.link}>Move to another load</Text></Pressable>
        )}
      </Card>

      {/* E-signed on the driver's phone (plan 06) */}
      <EsignCard key={doc.id} doc={doc} />

      {/* What the phone read */}
      <Card style={{ gap: 8 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Label>Read on the phone</Label>
          {f ? <Muted>{f.textChars} characters</Muted> : null}
        </HStack>
        {doc.ocrText ? (
          <>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              {f?.bol ? <Pill label={`BOL ${f.bol}`} /> : null}
              {f?.pro ? <Pill label={`PRO ${f.pro}`} /> : null}
              {f?.pickup ? <Pill label={`PU ${f.pickup}`} /> : null}
              {f?.po ? <Pill label={`PO ${f.po}`} /> : null}
              {f?.load ? <Pill label={`Ref ${f.load}`} /> : null}
              <Pill label={f?.hasSignatureLine ? 'Signature line found' : 'No signature line found'} tone={f?.hasSignatureLine ? 'green' : 'amber'} />
              {load && f?.mentionsLoad !== undefined ? (
                <Pill label={f.mentionsLoad ? "Mentions this load's numbers" : "Doesn't mention this load's numbers"} tone={f.mentionsLoad ? 'green' : 'red'} icon={f.mentionsLoad ? 'checkmark' : 'alert'} />
              ) : null}
            </View>
            <Pressable accessibilityRole="button" onPress={() => setShowText(!showText)} hitSlop={6}><Text style={st.link}>{showText ? 'Hide text' : 'Show all text'}</Text></Pressable>
            {showText ? <Text style={st.ocr} selectable>{doc.ocrText}</Text> : null}
          </>
        ) : (
          <Muted>No text came with this scan. The HaulBook phone app reads the text as the driver scans; scans from a browser come without it.</Muted>
        )}
      </Card>

      {/* Lumper receipt / scale ticket: amounts and weights read off the page */}
      <TicketReadingCard reading={doc.reading} />

      {/* Missing pages: "POD page 2 of 2 is missing" (from the page markers and the AI check) */}
      {doc.pageCheck?.missing?.length ? (
        <Card style={{ gap: 6, backgroundColor: colors.redSoft, borderColor: colors.redSoft }}>
          <Label>Pages</Label>
          <HStack gap={8} style={{ alignItems: 'flex-start' }}><Icon name="documents-outline" size={18} color={colors.red} /><Body style={{ flex: 1, color: colors.red, fontWeight: '700' }}>{pageProblem(doc)}</Body></HStack>
          <Muted>{doc.pageCheck.required ? (doc.pageCheck.requiredBy === 'broker' ? 'The broker wants every page.' : 'The rate con asks for every page.') : 'Every page helps the factor.'} When the page comes in, it is added to this document in order.</Muted>
          {doc.loadId ? <Button small variant="secondary" title="Ask the driver" icon="paper-plane-outline" onPress={() => router.push(`/request/${doc.loadId}`)} style={{ alignSelf: 'flex-start' }} /> : null}
        </Card>
      ) : null}

      {/* AI check */}
      {doc.check ? (
        <Card style={{ gap: 6 }}>
          <Label>Pre-billing check</Label>
          <HStack gap={8}><Icon name={doc.check.legible ? 'checkmark-circle' : 'close-circle'} size={18} color={doc.check.legible ? colors.green : colors.red} /><Body>Readable</Body></HStack>
          <HStack gap={8}><Icon name={doc.check.signed ? 'checkmark-circle' : 'close-circle'} size={18} color={doc.check.signed ? colors.green : colors.red} /><Body>{doc.esign?.signerRole === 'shipper' ? 'Signed by the shipper' : doc.type === 'bol' ? 'Signed' : 'Signed by the receiver'}</Body></HStack>
          {doc.check.note ? <Muted style={{ color: warn ? colors.red : colors.ink3 }}>{doc.check.note}</Muted> : null}
        </Card>
      ) : null}

      {/* Type */}
      <Card style={{ gap: 8 }}>
        <Label>Document type</Label>
        <Chips<DocType> value={doc.type} onChange={(t) => act('type', { type: t })} options={TYPES.map((t) => ({ value: t, label: DOC_LABELS[t] }))} />
      </Card>

      {doc.mail ? (
        <Card style={{ gap: 4 }}>
          <Label>Emailed by the driver{doc.mail.kind === 'fuel' ? ' · fuel receipt' : ''}</Label>
          <Body style={{ fontWeight: '700' }}>{doc.mail.subject || '(no subject)'}</Body>
          <Muted>From {doc.mail.from} · {fmtDayTime(doc.mail.receivedAt)}</Muted>
          {doc.mail.text ? <Body style={{ color: colors.ink2 }}>{doc.mail.text}</Body> : null}
        </Card>
      ) : null}
      {doc.rescanEmailedAt ? <Muted>Rescan request emailed to the driver {fmtDayTime(doc.rescanEmailedAt)}.</Muted> : null}
      <Muted>
        {doc.source === 'email' ? 'Emailed' : 'Scanned'} by {doc.uploadedBy === 'driver' ? data.drivers.find((d) => d.id === load?.driverId)?.name ?? 'a driver' : 'the office'} · {fmtDayTime(doc.uploadedAt)}
        {doc.reviewedAt ? ` · reviewed ${fmtDayTime(doc.reviewedAt)}` : ''}
      </Muted>
    </View>
  );

  return (
    <View style={{ gap: 14, flex: 1 }}>
      <View style={[st.head, wide && { flexDirection: 'row', alignItems: 'center' }]}>
        <View style={{ flex: 1, gap: 4 }}>
          <HStack gap={8} style={{ flexWrap: 'wrap' }}>
            <H2>{DOC_LABELS[doc.type]}</H2>
            <Pill label={REVIEW[status].label} tone={REVIEW[status].tone} />
            <EsignBadge doc={doc} />
          </HStack>
          <Muted>{load ? `Load #${load.loadNumber}` : 'No load yet'} · {doc.pages.length} {doc.pages.length === 1 ? 'page' : 'pages'}</Muted>
          {doc.reviewNote ? <Muted style={{ color: colors.red }}>Note to driver: {doc.reviewNote}</Muted> : null}
        </View>
        {actions}
      </View>

      {mode === 'rescan' || mode === 'reject' ? (
        <Card style={{ gap: 10, borderColor: colors.accent }}>
          <Body style={{ fontWeight: '700' }}>{mode === 'rescan' ? 'What should the driver fix?' : 'Why is this rejected?'}</Body>
          <Chips
            value={note}
            onChange={setNote}
            options={(mode === 'rescan' ? RESCAN_REASONS : REJECT_REASONS).map((n) => ({ value: n, label: n }))}
          />
          <Field label="Note" value={note} onChangeText={setNote} placeholder={mode === 'rescan' ? 'Shown to the driver with the request' : 'For the office record'} />
          <HStack gap={8}>
            <Button small variant="secondary" title="Cancel" onPress={() => setMode('view')} />
            <Button small title={mode === 'rescan' ? 'Send rescan request' : 'Reject scan'} variant={mode === 'rescan' ? 'primary' : 'danger'} loading={busy === mode} onPress={() => act(mode, { reviewStatus: mode === 'rescan' ? 'rescan' : 'rejected', reviewNote: note })} />
          </HStack>
          {mode === 'rescan' ? <Muted>The driver gets a notification and sees the request on their load.</Muted> : null}
        </Card>
      ) : null}
      {err ? <Banner tone="red" title={err} /> : null}

      {wide ? (
        <View style={{ flexDirection: 'row', gap: 20, alignItems: 'flex-start' }}>
          <View style={st.viewerPane}>{viewer}</View>
          {details}
        </View>
      ) : (
        <ScrollView contentContainerStyle={{ gap: 12 }}>
          {viewer}
          {details}
        </ScrollView>
      )}
    </View>
  );
}

const st = StyleSheet.create({
  head: { gap: 10 },
  viewerPane: { backgroundColor: colors.surfaceAlt, borderRadius: radius.lg, padding: 16 },
  pickFirst: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, height: 36, borderRadius: radius.md, backgroundColor: colors.amberSoft },
  pickFirstText: { fontSize: 13, fontWeight: '700', color: colors.ink },
  pageBtn: { width: 30, height: 30, borderRadius: 15, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: colors.line },
  link: { color: colors.accentInk, fontWeight: '700', fontSize: 14 },
  ocr: { fontFamily: 'monospace', fontSize: 12, color: colors.ink2, backgroundColor: colors.surfaceAlt, padding: 10, borderRadius: 8 },
  cand: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, paddingHorizontal: 10, borderRadius: 10, backgroundColor: colors.surfaceAlt },
});
