// Route optimization pieces on the load page: fuel and tolls on the miles card, and the "Optimize stop order" button.
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { routingApi, usd, type RouteCost } from '../api/routing';
import { useStore } from '../store/AppStore';
import type { Load } from '../types';
import { Body, Button, Checkbox, Muted } from './ui';

/** "Fuel $412.30 · Tolls $17.75 · Other route, 2 min slower, saves $8.15". Nothing offline or without the plan feature. */
export function RouteCostLine({ load }: { load: Load }) {
  const { session } = useStore();
  const [rc, setRc] = useState<RouteCost | null>(null);
  const key = `${load.id}|${load.pickupCity}|${load.deliveryCity}|${JSON.stringify(load.stops ?? [])}|${load.truckId ?? ''}`;
  useEffect(() => {
    if (session?.mode !== 'live' || session.role !== 'office') return;
    let on = true;
    routingApi(session).routeCost(load.id).then((r) => on && setRc(r)).catch(() => on && setRc(null));
    return () => { on = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, session?.token]);
  if (!rc || rc.picked < 0) return rc?.note ? <Muted>{rc.note}</Muted> : null;
  // Without the map service the route is a straight line between cities: its fuel and cost were far off, so none is shown.
  if (rc.source === 'estimate') return null;
  const p = rc.options[rc.picked];
  const fastest = rc.options.find((o) => o.tags.includes('fastest')) ?? p;
  const parts = [`Fuel ${usd(p.fuel)}`, p.tolls === null ? 'Tolls unknown' : `Tolls ${usd(p.tolls)}`, p.driver ? `Driver ${usd(p.driver)}` : null].filter(Boolean);
  const vs = p !== fastest ? `${p.label}: ${p.driveMin - fastest.driveMin} min slower, saves ${usd(fastest.total - p.total)} vs fastest` : rc.options.length > 1 ? 'Fastest route is also the cheapest' : null;
  return (
    <View style={{ gap: 2 }}>
      <Muted style={{ fontWeight: '700' }}>{parts.join(' · ')} · Route cost {usd(p.total)}</Muted>
      <Muted>
        {vs ? `${vs}. ` : ''}{p.gallons} gal at {usd(rc.fuelPrice)}/gal ({rc.fuelPriceSource === 'purchases' ? 'your last 30 days' : 'default price'}), {rc.mpg} mpg
      </Muted>
    </View>
  );
}

/** On a load with extra stops: opens the preview. */
export function OptimizeStopsButton({ load }: { load: Load }) {
  const { session } = useStore();
  if (session?.role !== 'office' || !(load.stops?.length) || !['booked', 'in_transit'].includes(load.status)) return null;
  return <Button small variant="secondary" icon="git-network-outline" title="Optimize stop order" onPress={() => router.push(`/optimize/${load.id}`)} style={{ alignSelf: 'flex-start' }} />;
}

/** A checkbox with its label beside it (the shared Checkbox draws only the box). */
export function CheckRow({ checked, onPress, label }: { checked: boolean; onPress?: () => void; label: string }) {
  return (
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked }} onPress={onPress} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1 }}>
      <Checkbox checked={checked} onPress={onPress} label={label} />
      <Body style={{ flexShrink: 1 }}>{label}</Body>
    </Pressable>
  );
}
