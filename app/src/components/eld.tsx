// ELD (plan 13) UI pieces: truck position lines, the load detail card, hours left in the driver picker.
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { getApi } from '../api';
import { fmtDayTime, fmtTime, shortCity } from '../lib/format';
import { colors } from '../theme';
import type { EldHours, EldLoadView, EldPosition } from '../types';
import { Body, Card, HStack, Icon, Muted, Pill } from './ui';

/** 370 -> "6 h 10 m" */
export const hm = (min: number | null | undefined) => {
  if (min === null || min === undefined) return '';
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return h ? `${h} h${m ? ` ${m} m` : ''}` : `${m} m`;
};

export function ageText(min: number) {
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} days ago`;
}

/** "last seen 4 min ago near Joplin, MO · 38 mi from delivery" */
export function positionText(p: EldPosition) {
  const where = p.near ? ` near ${shortCity(p.near)}` : '';
  const next = p.nextStop?.atStop ? ` · at the ${p.nextStop.kind}` : p.nextStop && p.milesToNext !== null ? ` · ${p.milesToNext} mi from ${p.nextStop.kind}` : '';
  return `last seen ${ageText(p.ageMin)}${where}${next}`;
}

/** Today: where each truck on an active load is. Empty when no ELD is connected. */
export function useEldPositions(enabled: boolean) {
  const [list, setList] = useState<Awaited<ReturnType<ReturnType<typeof getApi>['eldPositions']>>>([]);
  useEffect(() => {
    if (!enabled) return;
    let on = true;
    const load = () => getApi().eldPositions().then((x) => on && setList(x)).catch(() => {});
    load();
    const t = setInterval(load, 5 * 60_000);
    return () => { on = false; clearInterval(t); };
  }, [enabled]);
  return list;
}

export function TrucksOnRoad({ list }: { list: ReturnType<typeof useEldPositions> }) {
  if (!list.length) return null;
  return (
    <Card style={{ gap: 10 }}>
      {list.map((p) => (
        <Pressable accessibilityRole="button" key={p.loadId} onPress={() => router.push(`/load/${p.loadId}`)}>
          <HStack style={{ alignItems: 'flex-start' }}>
            <Icon name="navigate-outline" size={18} color={p.stale ? colors.amber : colors.accent} />
            <View style={{ flex: 1 }}>
              <Body style={{ fontWeight: '700' }}>{p.unit} · #{p.loadNumber}</Body>
              <Muted style={p.stale ? { color: colors.amber } : undefined}>{positionText(p)}</Muted>
            </View>
          </HStack>
        </Pressable>
      ))}
    </Card>
  );
}

const t2 = (iso: string | null | undefined) => (iso ? fmtTime(iso) : '—');

/** Load detail: truck position and stop times from the ELD, beside the driver's. Office only. */
export function LoadEldCard({ loadId, enabled }: { loadId: string; enabled: boolean }) {
  const [v, setV] = useState<EldLoadView | null>(null);
  useEffect(() => {
    if (!enabled) return;
    getApi().loadEld(loadId).then(setV).catch(() => setV(null));
  }, [loadId, enabled]);
  if (!v || !v.connected) return null;
  const withTimes = v.stops.filter((s) => s.eld.arrivedAt || s.driver);
  return (
    <Card style={{ gap: 10 }}>
      {v.position && v.truck ? (
        <HStack style={{ alignItems: 'flex-start' }}>
          <Icon name="navigate-outline" size={18} color={v.position.stale ? colors.amber : colors.accent} />
          <View style={{ flex: 1 }}>
            <Body style={{ fontWeight: '700' }}>{v.truck.unit}</Body>
            <Muted style={v.position.stale ? { color: colors.amber } : undefined}>{positionText(v.position)}</Muted>
          </View>
        </HStack>
      ) : (
        <Muted>{!v.truck ? 'No truck on this load.' : !v.truck.linked ? `${v.truck.unit} isn't matched to an ELD vehicle. Match it in Settings → ELD.` : 'No position from the ELD yet.'}</Muted>
      )}
      {withTimes.map((s) => (
        <View key={s.index} style={{ gap: 2 }}>
          <HStack style={{ justifyContent: 'space-between' }}>
            <Body style={{ fontWeight: '600', flex: 1 }} numberOfLines={1}>{s.kind === 'pickup' ? 'Pickup' : s.kind === 'delivery' ? 'Delivery' : 'Stop'} · {shortCity(s.city)}</Body>
            {s.eldExtra ? <Pill label={s.eldExtra.status === 'pending' ? 'Detention to review' : `Detention ${s.eldExtra.status}`} tone={s.eldExtra.status === 'pending' ? 'amber' : 'neutral'} /> : null}
          </HStack>
          {s.eld.arrivedAt ? <Muted>ELD: in {t2(s.eld.arrivedAt)}, out {t2(s.eld.departedAt)}{s.eld.departedAt ? '' : ' (still there)'}</Muted> : null}
          {s.driver ? <Muted>Driver: in {t2(s.driver.arrivedAt)}, out {t2(s.driver.departedAt)}</Muted> : null}
        </View>
      ))}
      {v.note ? <Muted style={{ color: colors.amber }}>{v.note}</Muted> : null}
    </Card>
  );
}

/** Driver picker: hours left per driver from the ELD. Unmatched drivers get nothing (not zero); errors hide it. */
export function useEldHours(driverIds: string[], enabled: boolean) {
  const [hours, setHours] = useState<EldHours[]>([]);
  const key = driverIds.join(',');
  useEffect(() => {
    if (!enabled || !driverIds.length) return;
    getApi().eldHours(driverIds).then((r) => setHours(r.hours)).catch(() => setHours([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);
  return hours;
}

export function HoursLine({ h, name }: { h?: EldHours; name?: string }) {
  if (!h || h.driveMin === null) return null;
  return (
    <Muted>
      {name ? `${name}: ` : ''}{hm(h.driveMin)} drive left{h.shiftMin !== null ? ` · ${hm(h.shiftMin)} shift` : ''}{h.cycleMin !== null ? ` · ${hm(h.cycleMin)} cycle` : ''} · as of {fmtDayTime(h.asOf)}
    </Muted>
  );
}
