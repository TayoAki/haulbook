// Today: "Billed same day: 64% · median 0.8 days" (last 30 days), chargebacks / recourse from factor statements,
// and factor statements that came by email waiting for review. Live server only; nothing shows offline.
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { billingSpeedApi, type TodayBilling as Data } from '../api/http';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import { Banner, Body, Card, HStack, Icon } from './ui';

export function TodayBilling() {
  const { session, data } = useStore();
  const token = session?.mode === 'live' ? session.token ?? null : null;
  const [d, setD] = useState<Data | null>(null);
  // Refetch when invoices change (a statement applied, a problem cleared).
  const sig = data.invoices.map((i) => `${i.id}:${i.status}:${i.factorProblem ?? ''}`).join('|');
  useEffect(() => {
    if (token) billingSpeedApi.today(token).then(setD, () => setD(null));
  }, [token, sig]);
  if (!d) return null;
  return (
    <>
      {d.billing.line ? (
        <Card onPress={() => router.push({ pathname: '/billing', params: { tab: 'speed' } })} style={{ paddingVertical: 10 }}>
          <HStack>
            <Icon name="speedometer-outline" size={18} color={colors.ink2} />
            <Body style={{ flex: 1, fontWeight: '600' }}>{d.billing.line}</Body>
            <Icon name="chevron-forward" size={16} color={colors.ink3} />
          </HStack>
        </Card>
      ) : null}
      {d.factorProblems.map((p) => (
        <Banner key={p.invoiceId} tone="red" icon="alert-circle" title={`${p.number} · #${p.loadNumber}: ${p.problem}`} body="The factor charged this invoice back. Call the broker, then clear it in Billing." action="Open" onAction={() => router.push({ pathname: '/billing', params: { tab: 'sent' } })} />
      ))}
      {d.pendingStatements ? (
        <Banner tone="amber" icon="mail-outline" title={`${d.pendingStatements} factor statement${d.pendingStatements === 1 ? '' : 's'} came by email`} body="Review before anything is marked funded or paid." action="Review" onAction={() => router.push('/factor-import')} />
      ) : null}
    </>
  );
}
