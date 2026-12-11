import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { getApi } from '../api';
import { useStore } from '../store/AppStore';
import type { IftaReminder } from '../types';
import { Banner } from './ui';

/** Today: "Q4 IFTA is due 31 Jan", from the 1st of the month after the quarter until it's marked filed. */
export function IftaReminderBanner() {
  const { data, session } = useStore();
  const on = !!data.settings?.ifta && session?.mode === 'live';
  const [r, setR] = useState<IftaReminder | null>(null);
  useEffect(() => {
    if (on) getApi().iftaOverview().then((o) => setR(o.reminder)).catch(() => setR(null));
  }, [on]);
  if (!on || !r) return null;
  return <Banner tone={r.late ? 'red' : 'amber'} icon="calculator-outline" title={r.text} action="Open IFTA" onAction={() => router.push('/ifta')} />;
}
