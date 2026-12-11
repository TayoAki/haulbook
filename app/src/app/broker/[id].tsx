import { useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { Linking, Text, View } from 'react-native';
import { getApi, type BrokerDetail } from '../../api';
import { BrokerDetentionTerms } from '../../components/detention';
import { Banner, Body, Button, Card, Chips, Empty, Field, HStack, Muted, Pill, Row, Screen, SectionTitle, useWide } from '../../components/ui';
import { CREDIT_LABELS, HIGHWAY_URL, checkedOn, creditTone, fmcsaLabel, fmcsaTone, showCredit } from '../../lib/brokers';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { CreditStatus, FmcsaCheck } from '../../types';

const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

/** One broker: FMCSA status with "Check now", the factor's credit answer, and the history of both. */
export default function BrokerScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data, checkBrokerFmcsa, recordBrokerCredit } = useStore();
  const wide = useWide();
  const [detail, setDetail] = useState<BrokerDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [check, setCheck] = useState<FmcsaCheck | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [credit, setCredit] = useState<{ status: CreditStatus; source: string; note: string }>({ status: 'approved', source: '', note: '' });

  const [version, setVersion] = useState(0);
  const reload = () => setVersion((v) => v + 1);
  useEffect(() => {
    let live = true;
    getApi().brokerDetail(id).then(
      (d) => {
        if (!live) return;
        setDetail(d);
        setCredit((c) => ({ ...c, source: c.source || d.links.factorName || '' }));
      },
      (e) => live && setErr(e instanceof Error ? e.message : 'Could not load the broker'),
    );
    return () => { live = false; };
  }, [id, version]);

  const b = detail?.broker ?? data.brokers.find((x) => x.id === id);
  if (!b) return <Screen><Empty icon="alert-circle-outline" title={err ?? 'Broker not found'} /></Screen>;
  const fmcsaOn = !!data.settings?.integrations?.fmcsa;
  const factorName = detail?.links.factorName || data.settings?.factorName || 'the factor';
  const factorUrl = detail?.links.factor || data.settings?.brokerChecks?.factorCreditUrl;

  async function checkNow() {
    setBusy('check');
    setErr(null);
    try {
      const r = await checkBrokerFmcsa(id);
      setCheck(r.check);
      reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Couldn't check FMCSA (try again)");
    } finally {
      setBusy(null);
    }
  }

  async function saveCredit() {
    setBusy('credit');
    setErr(null);
    try {
      await recordBrokerCredit(id, { status: credit.status, source: credit.source.trim() || undefined, note: credit.note.trim() || undefined });
      setCredit((c) => ({ ...c, note: '' }));
      reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Screen>
      <Body style={{ fontWeight: '800', fontSize: 20 }}>{b.name}</Body>
      <Muted>{[b.mc, b.dot ? `DOT ${b.dot}` : '', b.email].filter(Boolean).join(' · ') || 'No MC number'}</Muted>
      {err ? <Banner tone="red" title={err} /> : null}

      {fmcsaOn && b.mc ? (
        <>
          <SectionTitle title="FMCSA" />
          <Card style={{ gap: 8 }}>
            <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8, alignItems: wide ? 'center' : 'flex-start' }}>
              {b.fmcsaStatus ? <Pill label={fmcsaLabel(b.fmcsaStatus, b.fmcsaAuthority)} tone={fmcsaTone(b.fmcsaStatus)} icon="shield-checkmark-outline" /> : <Pill label="Not checked yet" tone="neutral" />}
              <Muted style={{ flex: wide ? 1 : undefined }}>{[b.legalName ? `Legal name: ${b.legalName}` : '', checkedOn(b.fmcsaCheckedAt)].filter(Boolean).join(' · ')}</Muted>
              <Button small variant="secondary" title="Check now" icon="refresh" loading={busy === 'check'} onPress={checkNow} />
            </View>
            {b.fmcsaStatus === 'authorised' && b.fmcsaAuthority !== 'active' ? <Muted>Allowed to operate. FMCSA's answer didn't confirm broker authority.</Muted> : null}
            {check?.status === 'error' ? <Banner tone="amber" title="Couldn't check FMCSA (try again)" body={check.lastGood ? `Last good check: ${fmcsaLabel(check.lastGood.status)} on ${day(check.lastGood.checkedAt)}.` : undefined} /> : null}
            <Muted style={{ fontSize: 12 }}>Source: FMCSA. Their data can lag; the date shows when it was checked.</Muted>
          </Card>
        </>
      ) : null}

      {showCredit(data.settings, b) ? (
        <>
          <SectionTitle title="Credit" />
          <Card style={{ gap: 10 }}>
            <HStack gap={8} style={{ flexWrap: 'wrap' }}>
              <Pill label={CREDIT_LABELS[b.creditStatus ?? 'unknown']} tone={creditTone(b.creditStatus)} />
              {b.creditCheckedAt ? <Muted>{[b.creditSource, day(b.creditCheckedAt), b.creditBy].filter(Boolean).join(' · ')}</Muted> : null}
            </HStack>
            {b.creditNote ? <Body>{b.creditNote}</Body> : null}
            <View style={{ flexDirection: wide ? 'row' : 'column', gap: 8 }}>
              {factorUrl ? <Button small variant="secondary" title={`Check in ${factorName}`} icon="open-outline" onPress={() => Linking.openURL(factorUrl)} /> : null}
              <Button small variant="secondary" title="Check on Highway" icon="open-outline" onPress={() => Linking.openURL(detail?.links.highway ?? HIGHWAY_URL)} />
            </View>
            <Muted>Record the factor's answer</Muted>
            <Chips<CreditStatus>
              value={credit.status}
              onChange={(v) => setCredit({ ...credit, status: v })}
              options={(['approved', 'declined', 'call'] as CreditStatus[]).map((v) => ({ value: v, label: CREDIT_LABELS[v] }))}
            />
            <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
              <Field style={wide ? { flex: 1 } : undefined} label="Who answered" value={credit.source} onChangeText={(v) => setCredit({ ...credit, source: v })} placeholder={factorName} />
              <Field style={wide ? { flex: 2 } : undefined} label="Note (optional)" value={credit.note} onChangeText={(v) => setCredit({ ...credit, note: v })} />
            </View>
            <Button small title="Save credit answer" loading={busy === 'credit'} onPress={saveCredit} style={{ alignSelf: 'flex-start' }} />
          </Card>
        </>
      ) : null}

      <BrokerDetentionTerms key={b.id} broker={b} />

      <SectionTitle title="History" />
      <Card style={{ paddingVertical: 0 }}>
        {detail?.events.length ? detail.events.map((e, i) => (
          <Row
            key={e.id}
            label={e.kind === 'fmcsa' ? `FMCSA: ${fmcsaLabel(e.status as never, e.detail?.brokerAuthority)}` : `Credit: ${CREDIT_LABELS[e.status as CreditStatus] ?? e.status}${e.detail?.source ? ` (${e.detail.source})` : ''}`}
            sub={[day(e.at), e.by, e.detail?.note].filter(Boolean).join(' · ')}
            icon={e.kind === 'fmcsa' ? 'shield-checkmark-outline' : 'card-outline'}
            last={i === detail.events.length - 1}
          />
        )) : <Row label={detail ? 'Nothing recorded yet' : 'Loading…'} last />}
      </Card>
      <Text style={{ color: colors.ink3, fontSize: 12 }}>Credit answers are private to your company. Drivers never see them.</Text>
    </Screen>
  );
}
