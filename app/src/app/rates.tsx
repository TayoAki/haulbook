import { useState } from 'react';
import { View } from 'react-native';
import { ACCESSORIAL_ICONS } from '../components/domain';
import { Banner, Body, Button, Card, Field, HStack, Icon, Muted, Screen, Toggle } from '../components/ui';
import { useStore } from '../store/AppStore';
import type { AccessorialRule, AccessorialType } from '../types';

const UNIT = { hour: 'per hour', day: 'per day', flat: 'flat' } as const;

/** Default prices applied when a driver reports an extra. The office can still change each one. */
export default function Rates() {
  const { data } = useStore();
  // Opened from a link, settings arrive after the first render.
  if (!data.settings) return null;
  return <RatesForm initial={data.settings.rules} />;
}

function RatesForm({ initial }: { initial: Record<AccessorialType, AccessorialRule> }) {
  const { updateSettings } = useStore();
  const [rules, setRules] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (t: AccessorialType, patch: Partial<AccessorialRule>) => setRules((r) => ({ ...r, [t]: { ...r[t], ...patch } }));
  const n = (s: string) => Number(s.replace(/[^0-9.]/g, '')) || 0;

  return (
    <Screen footer={<Button title="Save rates" loading={saving} onPress={async () => {
      setSaving(true);
      setErr(null);
      // A refused save says why, and the button comes back.
      try { await updateSettings({ rules }); } catch (e) { setErr(e instanceof Error ? e.message : 'Could not save the rates'); } finally { setSaving(false); }
    }} />}>
      {err ? <Banner tone="red" title="The rates were not saved" body={err} /> : null}
      <Banner tone="amber" icon="help-circle" title="Decide: who pays for each extra?" body="Set whether each charge is billed to the customer, paid to the driver, or both. These are placeholder numbers." />
      {(Object.keys(rules) as AccessorialType[]).map((t) => {
        const r = rules[t];
        return (
          <Card key={t} style={{ gap: 12 }}>
            <HStack gap={10}>
              <Icon name={ACCESSORIAL_ICONS[t]} />
              <Body style={{ fontWeight: '700', flex: 1 }}>{r.label}</Body>
              <Muted>{t === 'fuel' ? 'at cost' : UNIT[r.unit]}</Muted>
            </HStack>
            {t === 'fuel' ? (
              <Muted>Billed and reimbursed at the receipt amount.</Muted>
            ) : (
              <HStack gap={10} style={{ alignItems: 'flex-start' }}>
                <Field style={{ flex: 1 }} label="Customer" prefix="$" value={String(r.customerRate)} onChangeText={(v) => set(t, { customerRate: n(v) })} keyboardType="decimal-pad" />
                <Field style={{ flex: 1 }} label="Driver" prefix="$" value={String(r.driverRate)} onChangeText={(v) => set(t, { driverRate: n(v) })} keyboardType="decimal-pad" />
                {t === 'detention' ? (
                  <Field style={{ flex: 1 }} label="Free time" suffix="hr" value={String(r.freeHours ?? 2)} onChangeText={(v) => set(t, { freeHours: n(v) })} keyboardType="decimal-pad" />
                ) : null}
              </HStack>
            )}
            {t === 'detention' ? (
              <View style={{ gap: 4 }}>
                <Field label="Driver share of broker detention (optional)" suffix="%" value={r.driverSharePct == null ? '' : String(r.driverSharePct)}
                  onChangeText={(v) => set(t, { driverSharePct: v.trim() === '' ? null : Math.min(100, n(v)) })} keyboardType="decimal-pad" placeholder="Use the driver $ above" />
                <Muted>Brokers with their own detention terms (Brokers › Detention terms) override the customer rate and free time. With a share set, the driver gets that % of what the broker pays.</Muted>
              </View>
            ) : null}
            <HStack style={{ justifyContent: 'space-between' }}>
              <Muted>Bill customer</Muted>
              <Toggle value={r.billCustomer} onChange={(v) => set(t, { billCustomer: v })} />
            </HStack>
            <HStack style={{ justifyContent: 'space-between' }}>
              <Muted>Pay driver</Muted>
              <Toggle value={r.payDriver} onChange={(v) => set(t, { payDriver: v })} />
            </HStack>
          </Card>
        );
      })}
      <View style={{ height: 8 }} />
    </Screen>
  );
}
