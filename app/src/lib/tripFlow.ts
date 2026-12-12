/**
 * Driver load flow (Mobbin MD §5 DoorDash "Completing an order", Grab "Completing a job";
 * §6 Brex "Adding a receipt"): one primary action that walks the load, the next appointment
 * in the header, a stop counter, and a "still needed" paperwork list.
 * Pure so it can be unit tested.
 */
import type { DocType } from '../types';

export type NextAction =
  | { kind: 'arrive'; stopKey: 'pickup' | 'delivery'; label: string; icon: string }
  | { kind: 'picked_up'; label: string; icon: string }
  | { kind: 'delivered'; label: string; icon: string }
  | { kind: 'scan'; doc: DocType; label: string; icon: string }
  | { kind: 'done' };

export interface FlowInput {
  status: 'booked' | 'in_transit' | 'delivered' | string;
  /** GPS arrival recording is on for this load (the "I'm here" taps exist). */
  recording: boolean;
  arrivedPickup: boolean;
  arrivedDelivery: boolean;
  hasPod: boolean;
  podBad: boolean;
  missing: DocType[];
}

export function nextAction(i: FlowInput): NextAction {
  if (i.status === 'booked') {
    if (i.recording && !i.arrivedPickup) return { kind: 'arrive', stopKey: 'pickup', label: "I'm at the shipper", icon: 'location' };
    return { kind: 'picked_up', label: "Loaded, I've picked up", icon: 'cube-outline' };
  }
  if (i.status === 'in_transit') {
    if (i.recording && !i.arrivedDelivery) return { kind: 'arrive', stopKey: 'delivery', label: "I'm at the receiver", icon: 'location' };
    return { kind: 'delivered', label: 'Delivered, scan the POD', icon: 'flag-outline' };
  }
  if (!i.hasPod || i.podBad) return { kind: 'scan', doc: 'pod', label: i.podBad ? 'Rescan the POD' : 'Scan the signed POD', icon: 'camera' };
  const next = i.missing.find((d) => d !== 'pod');
  if (next) return { kind: 'scan', doc: next, label: `Scan the ${DOC_SHORT[next] ?? next}`, icon: 'camera-outline' };
  return { kind: 'done' };
}

const DOC_SHORT: Partial<Record<DocType, string>> = { bol: 'BOL', lumper: 'lumper receipt', scale: 'scale ticket', pod: 'POD' };

/** Which paperwork this load needs, given its extras. POD always; lumper and scale only when charged. */
export function requiredDocs(extraTypes: string[], opts: { bolRequired?: boolean } = {}): DocType[] {
  const out: DocType[] = ['pod'];
  if (opts.bolRequired) out.push('bol');
  if (extraTypes.includes('lumper')) out.push('lumper');
  if (extraTypes.includes('scale')) out.push('scale');
  return out;
}

export function missingDocs(required: DocType[], have: DocType[]): DocType[] {
  return required.filter((d) => !have.includes(d));
}

/** Header line like DoorDash's "Pick up by 3:31 PM": the next appointment for the driver. */
export function nextAppointment(
  l: { status: string; pickupAt?: string | null; deliveryAt?: string | null; pickupCity?: string; deliveryCity?: string },
  fmt: (iso: string) => string,
  city: (c: string) => string,
): { verb: string; when: string | null; where: string } | null {
  if (l.status === 'booked') return { verb: 'Pick up', when: l.pickupAt ? fmt(l.pickupAt) : null, where: city(l.pickupCity ?? '') };
  if (l.status === 'in_transit') return { verb: 'Deliver', when: l.deliveryAt ? fmt(l.deliveryAt) : null, where: city(l.deliveryCity ?? '') };
  return null;
}

/** "Stop 2 of 3": the first stop not yet done, counting extra stops. */
export function stopCounter(status: string, extraStops: number): { at: number; of: number } {
  const of = 2 + extraStops;
  if (status === 'booked') return { at: 1, of };
  if (status === 'in_transit') return { at: of, of };
  return { at: of, of };
}
