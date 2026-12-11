import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable } from 'react-native';
import { Banner, Body, Button, Card, Checkbox, Field, H2, Muted, Screen } from '../../components/ui';
import { DOC_LABELS, readiness } from '../../lib/billing';
import { askForPages } from '../../lib/detention';
import { useStore } from '../../store/AppStore';
import type { DocType } from '../../types';

const OPTIONS: DocType[] = ['pod', 'rate_con', 'bol', 'lumper', 'scale', 'other'];

/** The office asks the driver for missing paperwork: a push notification and a banner on the driver's load. */
export default function RequestPaperwork() {
  const { loadId = '' } = useLocalSearchParams<{ loadId: string }>();
  const { data, requestPaperwork } = useStore();
  const load = data.loads.find((l) => l.id === loadId);
  const driver = data.drivers.find((d) => d.id === load?.driverId);
  const missing = load ? readiness(load, data.documents, data.accessorials).missingDocs : [];
  const [types, setTypes] = useState<DocType[]>(missing.length ? missing : ['pod']);
  // A POD missing a page: the note says which one ("Please send POD page 2 with the receiver's signature").
  const pageAsk = load ? askForPages(data.documents, load.id) : '';
  const [note, setNote] = useState(pageAsk);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!load) return null;
  const toggle = (t: DocType) => setTypes((p) => (p.includes(t) ? p.filter((x) => x !== t) : [...p, t]));

  async function send() {
    setBusy(true);
    setErr(null);
    try {
      await requestPaperwork(loadId, types, note.trim() || undefined);
      router.back();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Not sent');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen footer={<Button title={`Ask ${driver?.name?.split(' ')[0] ?? 'the driver'}`} icon="paper-plane" disabled={!types.length || !driver} loading={busy} onPress={send} />}>
      <H2>#{load.loadNumber}: what's missing?</H2>
      <Muted>{driver ? `${driver.name} gets a notification and sees this on the load. It closes by itself when they scan it.` : 'Assign a driver to this load first.'}</Muted>
      <Card style={{ gap: 14 }}>
        {OPTIONS.map((t) => (
          <Pressable key={t} onPress={() => toggle(t)} accessibilityRole="checkbox" accessibilityState={{ checked: types.includes(t) }} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 32 }}>
            <Checkbox checked={types.includes(t)} onPress={() => toggle(t)} label={DOC_LABELS[t]} />
            <Body style={{ flex: 1, fontWeight: missing.includes(t) ? '700' : '400' }}>{DOC_LABELS[t]}</Body>
            {missing.includes(t) ? <Muted>Missing</Muted> : t === 'pod' && pageAsk ? <Muted>Page missing</Muted> : null}
          </Pressable>
        ))}
      </Card>
      <Field label="Note for the driver (optional)" value={note} onChangeText={setNote} placeholder="e.g. The receiver's signature is cut off" multiline />
      {err ? <Banner tone="red" title="Not sent" body={err} /> : null}
    </Screen>
  );
}
