// Office view of an e-signed POD (plan 06) or BOL (shipper signs at pickup): who signed, when, where and on whose phone, the flags,
// the signed POD with its certificate, and the full audit trail (opening it is logged on the server).
import { useState } from 'react';
import { Linking, View } from 'react-native';
import { fmtDayTime } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import type { ESignFlag, ESignRecord, LoadDocument } from '../types';
import { Banner, Body, Button, Card, HStack, Label, Muted, Pill } from './ui';

const FLAG_TEXT: Record<ESignFlag, string> = {
  hash_mismatch: "The pages or signature changed after signing. Don't accept without checking.",
  clock_skew: "The phone's clock was off by more than 5 minutes. The signing time is the phone's.",
  no_gps: 'No location: the phone had location off or no fix.',
  receipt_differs: 'The receipt the receiver signed differs from the load as saved now.',
};

const eventText = (shipper: boolean): Record<string, string> => ({
  shown: `Pages shown to the ${shipper ? 'shipper' : 'receiver'}`,
  consented: 'Agreed to sign electronically',
  signed: 'Signed',
  refused: 'Refused to sign',
  uploaded: 'Reached HaulBook',
  stamped: `Signed ${shipper ? 'BOL' : 'POD'} made`,
  viewed: 'Opened by the office',
  sent_in_packet: 'Sent in a packet',
  rejected: 'Rejected or replaced',
});

/** "12 pieces · 10 pallets · 41,000 lbs · Seal # 55 · Shipper load and count" */
export function bolText(b?: NonNullable<LoadDocument['esign']>['bol']) {
  if (!b) return '';
  return [
    b.pieces != null ? `${b.pieces.toLocaleString('en-US')} pieces` : '',
    b.pallets != null ? `${b.pallets.toLocaleString('en-US')} pallets` : '',
    b.weightLbs != null ? `${b.weightLbs.toLocaleString('en-US')} lbs` : '',
    b.sealNumber ? `Seal # ${b.sealNumber}` : '',
    b.shipperLoadCount ? 'Shipper load and count' : '',
  ].filter(Boolean).join(' · ');
}

export function EsignBadge({ doc }: { doc: LoadDocument }) {
  if (!doc.esign) return null;
  return doc.esign.refused ? <Pill label="Refused to sign" tone="red" icon="close-circle" /> : <Pill label="E-signed" tone="blue" icon="create-outline" />;
}

/** Keyed by document id where it's used, so the audit trail resets when the office moves to another scan. */
export function EsignCard({ doc }: { doc: LoadDocument }) {
  const { data, esignRecord } = useStore();
  const [rec, setRec] = useState<ESignRecord | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const e = doc.esign;
  if (!e) return null;
  const shipper = e.signerRole === 'shipper';
  const who = shipper ? 'Shipper' : 'Receiver';
  const load = data.loads.find((l) => l.id === doc.loadId);
  const driver = data.drivers.find((d) => d.id === e.handedBy);
  const paperBroker = data.brokers.find((b) => b.id === load?.brokerId && b.needsPaperPod);
  const EVENT_TEXT = eventText(shipper);

  async function trail() {
    setBusy(true);
    setErr(null);
    try {
      setRec(await esignRecord(doc.id));
    } catch (x) {
      setErr(x instanceof Error ? x.message : 'Could not load the record');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card style={{ gap: 8 }}>
      <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <Label>{e.refused ? `${who} refused to sign` : `Signed by the ${who.toLowerCase()} on the driver's phone`}</Label>
        <EsignBadge doc={doc} />
      </HStack>
      <Body style={{ fontWeight: '800' }}>{e.signerName}</Body>
      <Muted>
        {fmtDayTime(e.signedAt)} · on {driver?.name ?? 'the driver'}'s phone{e.receipt ? (shipper ? ' · BOL made from the load (no paper)' : ' · delivery receipt (no paper)') : ''}{e.consentLang === 'es' ? ' · in Spanish' : ''}
      </Muted>
      <Muted>{e.gps ? `GPS ${e.gps.lat.toFixed(5)}, ${e.gps.lng.toFixed(5)} (within ${Math.round(e.gps.accuracyM)} m)` : 'No GPS position'}</Muted>
      {e.refused ? <Body style={{ color: colors.red }}>Reason: {e.refused.reason}</Body> : null}
      {bolText(e.bol) ? <Body style={{ fontWeight: '700' }}>{bolText(e.bol)}</Body> : null}
      {e.exceptions ? <Body style={{ color: colors.red, fontWeight: '700' }}>Exceptions: {e.exceptions}</Body> : null}
      {e.flags.map((f) => <Banner key={f} tone={f === 'no_gps' ? 'amber' : 'red'} title={FLAG_TEXT[f] ?? f} />)}
      {paperBroker ? <Banner tone="amber" title={`${paperBroker.name} needs paper`} body={`Ask the driver for the ${shipper ? "shipper's paper BOL" : "receiver's paper POD"} before billing this broker.`} /> : null}
      <HStack gap={8} style={{ flexWrap: 'wrap' }}>
        {e.certificateUrl ? <Button small variant="secondary" icon="document-text-outline" title={`Signed ${shipper ? 'BOL' : 'POD'} and certificate`} onPress={() => Linking.openURL(e.certificateUrl!)} /> : null}
        {!rec ? <Button small variant="secondary" icon="list-outline" title="Audit trail" loading={busy} onPress={trail} /> : null}
      </HStack>
      {err ? <Muted style={{ color: colors.red }}>{err}</Muted> : null}
      {rec ? (
        <View style={{ gap: 4, marginTop: 4 }}>
          {rec.events.map((ev, i) => (
            <HStack key={i} gap={8} style={{ alignItems: 'flex-start' }}>
              <Muted style={{ width: 130 }}>{fmtDayTime(ev.at)}</Muted>
              <Body style={{ flex: 1 }}>{EVENT_TEXT[ev.kind] ?? ev.kind}{ev.actorName ? ` · ${ev.actorName}` : ''}</Body>
            </HStack>
          ))}
          <Muted>Device: {rec.deviceId}, app {rec.appVersion}. Signed {shipper ? 'BOL' : 'POD'} SHA-256: {rec.stampedSha256.slice(0, 16)}…</Muted>
          <Muted>Consent shown: "{rec.consentText}"</Muted>
        </View>
      ) : null}
    </Card>
  );
}
