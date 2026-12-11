import { useCallback, useEffect, useState } from 'react';
import { Linking, Text, useWindowDimensions, View } from 'react-native';
import { getApi } from '../api';
import { Banner, Body, Button, Card, H1, H2, HStack, Icon, Muted, Pill, Screen, SectionTitle, Segmented } from '../components/ui';
import { fmtDay } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';
import type { PlanAllowance, PlanChoice, PlanInfo } from '../types';

const money = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
const STATUS: Record<string, { label: string; tone: 'green' | 'amber' | 'red' | 'blue' | 'neutral' }> = {
  trialing: { label: 'Free trial', tone: 'blue' },
  active: { label: 'Active', tone: 'green' },
  comped: { label: 'Complimentary', tone: 'green' },
  past_due: { label: 'Payment failed', tone: 'red' },
  expired: { label: 'Trial ended', tone: 'red' },
  canceled: { label: 'Canceled', tone: 'red' },
};

/** "2 drivers, then $12 each" / "Unlimited" */
function allowance(a: PlanAllowance, one: string, many: string) {
  if (a.included === null) return `Unlimited ${many}`;
  const noun = a.included === 1 ? one : many;
  const extra = a.extraCents ? `, then ${money(a.extraCents)}/mo each` : '';
  const over = a.overageCents ? `, then ${money(a.overageCents)} each` : '';
  return `${a.included.toLocaleString()} ${noun}${extra}${over}`;
}

function Meter({ label, used, a }: { label: string; used: number; a: PlanAllowance }) {
  const pct = a.included ? Math.min(100, Math.round((used / a.included) * 100)) : 0;
  const over = a.included !== null && used > a.included;
  return (
    <View style={{ gap: 6, flex: 1, minWidth: 180 }}>
      <HStack style={{ justifyContent: 'space-between' }}>
        <Body style={{ fontWeight: '600' }}>{label}</Body>
        <Body style={{ fontVariant: ['tabular-nums'], color: over ? colors.red : colors.ink }}>
          {used}{a.included === null ? '' : ` of ${a.included}`}
        </Body>
      </HStack>
      {a.included !== null ? (
        <View style={{ height: 8, borderRadius: 4, backgroundColor: colors.surfaceAlt, overflow: 'hidden' }}>
          <View style={{ width: `${pct}%`, height: 8, borderRadius: 4, backgroundColor: over ? colors.red : pct >= 80 ? colors.amber : colors.green }} />
        </View>
      ) : (
        <Muted>Unlimited</Muted>
      )}
    </View>
  );
}

export default function PlanScreen() {
  const { refresh, ready } = useStore();
  const { width } = useWindowDimensions();
  const wide = width >= 900;
  const [info, setInfo] = useState<PlanInfo | null>(null);
  const [interval, setInterval_] = useState<'month' | 'year'>('month');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [openedAt] = useState(() => Date.now());

  const load = useCallback(
    () =>
      getApi().getPlan().then(
        (i) => {
          setInfo(i);
          setInterval_(i.plan.interval);
        },
        (e) => setErr(e instanceof Error ? e.message : 'Could not load your plan'),
      ),
    [],
  );
  // Opened from a link or a refresh: wait until the saved sign-in is restored, or we'd ask the offline demo.
  useEffect(() => {
    if (ready) load();
  }, [ready, load]);

  async function choose(p: PlanChoice) {
    if (!info) return;
    setBusy(p.key);
    setErr(null);
    setDone(null);
    try {
      if (info.plan.subscribed) {
        await getApi().planChange(p.key, interval);
        setDone(`You're on ${p.name} now. The difference is prorated on your next invoice.`);
        await Promise.all([load(), refresh()]);
      } else {
        const { url } = await getApi().planCheckout(p.key, interval);
        await Linking.openURL(url);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not change your plan');
    } finally {
      setBusy(null);
    }
  }

  async function manage() {
    setBusy('portal');
    setErr(null);
    try {
      await Linking.openURL((await getApi().planPortal()).url);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not open billing');
    } finally {
      setBusy(null);
    }
  }

  if (!info) {
    return (
      <Screen>
        <H1>Your plan</H1>
        {err ? <Banner tone="amber" title="Plan not available" body={err} /> : <Muted>Loading…</Muted>}
      </Screen>
    );
  }

  const { plan, billing, choices, features } = info;
  const st = STATUS[plan.status] ?? STATUS.active;
  const trialDays = plan.trialEndsAt ? Math.max(0, Math.ceil((Date.parse(plan.trialEndsAt) - openedAt) / 864e5)) : 0;
  const yearlySaving = choices.find((c) => !c.contactSales);

  return (
    <Screen>
      <H1>Your plan</H1>

      <Card style={{ gap: 14 }}>
        <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <View style={{ gap: 4, flex: 1, minWidth: 220 }}>
            <HStack gap={8}>
              <H2>{plan.name}</H2>
              <Pill label={st.label} tone={st.tone} />
            </HStack>
            <Muted>
              {plan.status === 'trialing' && !plan.subscribed
                ? `${trialDays} day${trialDays === 1 ? '' : 's'} left in your free trial. Pick a plan any time; your first charge waits until the trial ends.`
                : plan.status === 'comped'
                  ? 'HaulBook is free for your company during the pilot.'
                  : plan.currentPeriodEnd
                    ? `${money(plan.price.perIntervalCents)} a ${plan.interval}. ${plan.cancelAtPeriodEnd ? 'Ends' : 'Renews'} ${fmtDay(plan.currentPeriodEnd)}.`
                    : `${money(plan.price.perMonthCents)} a month at today's usage.`}
            </Muted>
          </View>
          {plan.subscribed ? <Button small variant="secondary" title="Manage billing" icon="card-outline" loading={busy === 'portal'} onPress={manage} /> : null}
        </HStack>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 18 }}>
          <Meter label="Loads this month" used={plan.usage.loadsPerMonth} a={plan.limits.loadsPerMonth} />
          <Meter label="Drivers" used={plan.usage.drivers} a={plan.limits.drivers} />
          <Meter label="Office seats" used={plan.usage.officeSeats} a={plan.limits.officeSeats} />
        </View>
      </Card>

      {plan.notices.map((n) => (
        <Banner key={n.kind} tone={n.kind === 'payment' || plan.status === 'expired' ? 'red' : 'amber'} title={n.text} />
      ))}
      {!billing.enabled ? <Banner tone="blue" title="Online billing isn't switched on yet" body="You can see the plans below; choosing one will work once HaulBook's payments are set up." /> : null}
      {done ? <Banner tone="green" icon="checkmark-circle" title={done} /> : null}
      {err ? <Banner tone="red" title="Not done" body={err} /> : null}

      <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginTop: 8 }}>
        <View style={{ gap: 2 }}>
          <SectionTitle title="Plans" />
          {yearlySaving ? <Muted>Pay yearly and get {12 - Math.round(yearlySaving.annualCents / yearlySaving.monthlyCents)} months free.</Muted> : null}
        </View>
        <View style={{ width: 220 }}>
        <Segmented<'month' | 'year'>
          value={interval}
          onChange={setInterval_}
          options={[
            { value: 'month', label: 'Monthly' },
            { value: 'year', label: 'Yearly' },
          ]}
        />
        </View>
      </HStack>

      <View style={{ flexDirection: wide ? 'row' : 'column', gap: 12, alignItems: 'stretch' }}>
        {choices.map((p, i) => {
          const current = p.key === plan.key && (plan.status !== 'trialing' || plan.subscribed) && plan.interval === interval;
          const price = interval === 'year' ? p.annualCents / 12 : p.monthlyCents;
          return (
            <Card key={p.key} style={{ flex: 1, gap: 10, borderWidth: current ? 2 : 1, borderColor: current ? colors.accent : colors.line, borderRadius: radius.lg }}>
              <View style={{ gap: 2 }}>
                <Body style={{ fontWeight: '800', fontSize: 18 }}>{p.name}</Body>
                {p.tagline ? <Muted>{p.tagline}</Muted> : null}
              </View>
              <View style={{ minHeight: 52 }}>
                {p.contactSales ? (
                  <Text style={{ fontSize: 22, fontWeight: '800', color: colors.ink }}>Custom</Text>
                ) : (
                  <>
                    <Text style={{ fontSize: 28, fontWeight: '800', color: colors.ink, fontVariant: ['tabular-nums'] }}>
                      {money(Math.round(price))}<Text style={{ fontSize: 15, fontWeight: '600', color: colors.ink2 }}>/mo</Text>
                    </Text>
                    {interval === 'year' ? <Muted>Billed {money(p.annualCents)} yearly</Muted> : null}
                  </>
                )}
              </View>
              <View style={{ gap: 6 }}>
                {[allowance(p.loadsPerMonth, 'load a month', 'loads a month'), allowance(p.drivers, 'driver', 'drivers'), allowance(p.officeSeats, 'office seat', 'office seats')].map((t) => (
                  <HStack key={t} gap={8} style={{ alignItems: 'flex-start' }}>
                    <Icon name="checkmark" size={16} color={colors.green} />
                    <Body style={{ flex: 1, fontSize: 14 }}>{t}</Body>
                  </HStack>
                ))}
                {i > 0 ? <Muted style={{ marginTop: 4 }}>Everything in {choices[i - 1].name}, plus:</Muted> : null}
                {p.features.filter((f) => i === 0 || !choices[i - 1].features.includes(f)).map((f) => (
                  <HStack key={f} gap={8} style={{ alignItems: 'flex-start' }}>
                    <Icon name={features[f]?.status === 'coming' ? 'time-outline' : 'checkmark'} size={16} color={features[f]?.status === 'coming' ? colors.ink3 : colors.green} />
                    <Body style={{ flex: 1, fontSize: 14, color: features[f]?.status === 'coming' ? colors.ink2 : colors.ink }}>
                      {features[f]?.label ?? f}{features[f]?.status === 'coming' ? ' (coming soon)' : ''}
                    </Body>
                  </HStack>
                ))}
              </View>
              <View style={{ flex: 1 }} />
              {p.contactSales ? (
                <Muted>Talk to HaulBook to set up Enterprise limits and integrations.</Muted>
              ) : current ? (
                <Button title="Your plan" variant="secondary" disabled onPress={() => {}} />
              ) : (
                <Button
                  title={plan.subscribed ? `Switch to ${p.name}` : `Choose ${p.name}`}
                  disabled={!billing.enabled || !!busy}
                  loading={busy === p.key}
                  onPress={() => choose(p)}
                />
              )}
            </Card>
          );
        })}
      </View>
      <Muted>Prices in US dollars, plus sales tax where it applies. Extra loads are billed on the next invoice; booking never stops mid-month.</Muted>
    </Screen>
  );
}
