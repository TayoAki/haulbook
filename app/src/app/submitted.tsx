import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Banner, Body, Button, Card, Field, H2, HStack, Muted, Screen } from '../components/ui';
import { formatMoney } from '../lib/format';
import { useStore } from '../store/AppStore';

/** After uploading exported packets in the factor's portal: record it, with their schedule number. */
export default function Submitted() {
  const { ids = '' } = useLocalSearchParams<{ ids: string }>();
  const { data, markSubmitted } = useStore();
  const invoices = ids.split(',').map((id) => data.invoices.find((i) => i.id === id)).filter((i): i is NonNullable<typeof i> => !!i && i.status === 'exported');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const factor = data.settings?.factorName || 'your factor';

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      await markSubmitted(invoices.map((i) => i.id), reference.trim() || undefined);
      router.back();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not record it');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen footer={<Button title="I uploaded them" icon="checkmark" disabled={!invoices.length} loading={busy} onPress={save} />}>
      <H2>Uploaded to {factor}?</H2>
      <Muted>Record it here so Billing shows what was submitted, and when. Mark funded once the advance lands.</Muted>
      {invoices.map((i) => {
        const load = data.loads.find((l) => l.id === i.loadId);
        return (
          <Card key={i.id}>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Body style={{ fontWeight: '700' }}>{i.number} · #{load?.loadNumber}</Body>
              <Body style={{ fontWeight: '800' }}>{formatMoney(i.total)}</Body>
            </HStack>
          </Card>
        );
      })}
      <Field label={`${factor} schedule or batch number (optional)`} value={reference} onChangeText={setReference} placeholder="e.g. 4471" />
      {!invoices.length ? <Banner tone="amber" title="Nothing to record" body="These invoices were already submitted." /> : null}
      {err ? <Banner tone="red" title="Not saved" body={err} /> : null}
    </Screen>
  );
}
