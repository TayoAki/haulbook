import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Text } from 'react-native';
import { DateStepper } from '../../components/DateStepper';
import { Body, Button, Chips, Field, Muted, Screen } from '../../components/ui';
import { t } from '../../lib/i18n';
import { TripLocation } from '../../lib/tripLocation';
import { colors } from '../../theme';

/** The driver fixes a recorded time (a yard next door, a dead phone). The reason goes to the office with it. */
export default function FixVisit() {
  const p = useLocalSearchParams<{ loadId: string; stopKey: string; place?: string; arrivedAt?: string; departedAt?: string }>();
  const [which, setWhich] = useState<'arrive' | 'depart'>(p.arrivedAt ? 'arrive' : 'depart');
  const [arrive, setArrive] = useState(p.arrivedAt || new Date().toISOString());
  const [depart, setDepart] = useState(p.departedAt || new Date().toISOString());
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      const r = await TripLocation.correct(p.loadId, p.stopKey, which, which === 'arrive' ? arrive : depart, reason);
      if (r.stopped.length) setErr(t('This load is finished. Ask the office to change the time.'));
      else router.back();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('Could not save. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen footer={<Button title={t('Save the time')} icon="checkmark" disabled={reason.trim().length < 3} loading={busy} onPress={save} />}>
      <Muted>{p.place}</Muted>
      <Chips value={which} onChange={setWhich} options={[{ value: 'arrive', label: t('Arrived') }, { value: 'depart', label: t('Left') }]} />
      {which === 'arrive' ? <DateStepper label={t('Arrived')} value={arrive} onChange={setArrive} /> : <DateStepper label={t('Left')} value={depart} onChange={setDepart} />}
      <Field label={t('Why is the recorded time wrong?')} value={reason} onChangeText={setReason} placeholder={t('Yard next door, not the dock')} multiline />
      <Body>{t('The office sees that you changed it, and why.')}</Body>
      {err ? <Text style={{ color: colors.red, fontWeight: '600' }}>{err}</Text> : null}
    </Screen>
  );
}
