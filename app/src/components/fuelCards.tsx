// Fuel cards (plan 16): small pieces shown on other screens. Load detail: fuel on the load and the rate after fuel.
// Extra review: "Already on the fuel card". Driver Pay: card fuel taken off pay.
import { useEffect, useState } from 'react';
import { getApi } from '../api';
import { t } from '../lib/i18n';
import { formatMoney } from '../lib/format';
import type { LoadFuel, MyCardFuel } from '../types';
import { Banner, Card, Muted, Pill, Row, SectionTitle } from './ui';

const day = (iso: string, locale = 'en-US') => new Date(iso).toLocaleDateString(locale, { month: 'short', day: 'numeric' });

/** Office, live server: fuel bought on this load (card or receipt). Hidden when there is none. */
export function LoadFuelCard({ loadId }: { loadId: string }) {
  const [f, setF] = useState<LoadFuel | null>(null);
  useEffect(() => { getApi().loadFuel(loadId).then(setF).catch(() => setF(null)); }, [loadId]);
  if (!f || !f.purchases.length) return null;
  return (
    <>
      <SectionTitle title="Fuel" />
      <Card style={{ paddingVertical: 0 }}>
        {f.purchases.map((p) => (
          <Row key={p.id} label={`${day(p.purchasedAt)} · ${p.jurisdiction ?? 'no state'} · ${p.gallons ?? '?'} gal ${p.fuelType ?? ''}`} sub={`${p.cardRef ? `Card ····${p.cardRef}` : 'Receipt'}${p.seller ? ` · ${p.seller}` : ''}`} value={formatMoney(p.totalAmount ?? 0)} />
        ))}
        <Row last label={`Fuel ${formatMoney(f.amount)} · ${f.gallons} gal`} sub={`Rate after fuel ${formatMoney(f.afterFuel)}`} />
      </Card>
    </>
  );
}

/** Office review of a driver's fuel extra: warns when the same fill is on a fuel card. */
export function FuelCardWarning({ accessorialId }: { accessorialId: string }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    getApi().extraFuelCardMatches(accessorialId).then((r) => {
      const m = r.matches[0];
      setText(m ? `${day(m.purchasedAt)} · card ····${m.cardRef ?? ''} · ${formatMoney(m.totalAmount ?? 0)}${m.seller ? ` · ${m.seller}` : ''}. Paying it back would pay for this fuel twice.` : null);
    }).catch(() => setText(null));
  }, [accessorialId]);
  return text ? <Banner tone="amber" title="Already on the fuel card" body={text} /> : null;
}

/** Driver Pay screen: own card fuel taken off pay (company drivers see nothing). */
export function MyCardFuelList({ locale }: { locale: string }) {
  const [list, setList] = useState<MyCardFuel[]>([]);
  useEffect(() => { getApi().myCardFuel().then(setList).catch(() => setList([])); }, []);
  if (!list.length) return null;
  return (
    <>
      <SectionTitle title={t('Fuel card, taken off pay')} />
      <Card style={{ paddingVertical: 0 }}>
        {list.slice(0, 20).map((f, i, arr) => (
          <Row key={f.id} last={i === arr.length - 1} label={`${day(f.purchasedAt, locale)} · ${[f.city, f.state].filter(Boolean).join(', ')}`}
            sub={`${f.gallons ?? '?'} gal${f.product && f.product !== 'diesel' ? ` ${f.product}` : ''}`}
            right={<><Muted>-{formatMoney(f.amount)}</Muted>{f.onStatement ? null : <Pill label={t('Next statement')} tone="amber" />}</>} />
        ))}
      </Card>
    </>
  );
}
