// Book a load: the delivery day counted from the pickup day ("Same day", "Next day"), in the office's own time.
const DAY = 864e5;

const dayStart = (iso: string) => {
  const d = new Date(iso);
  d.setHours(0, 0, 0, 0);
  return d;
};

/** Whole calendar days from the pickup day to the delivery day. 0 = same day. */
export function daysAfterPickup(pickupAt: string, deliveryAt: string) {
  return Math.round((dayStart(deliveryAt).getTime() - dayStart(pickupAt).getTime()) / DAY);
}

/**
 * The delivery moved to `days` after the pickup day, keeping its time of day. On the same day, a delivery time that
 * is not after the pickup becomes four hours after pickup, and never runs past 11:30 PM into the next day.
 */
export function deliveryOnDay(pickupAt: string, deliveryAt: string, days: number) {
  const pickup = new Date(pickupAt);
  const old = new Date(deliveryAt);
  const out = dayStart(pickupAt);
  out.setDate(out.getDate() + days);
  out.setHours(old.getHours(), old.getMinutes(), 0, 0);
  if (out.getTime() > pickup.getTime()) return out.toISOString();
  const later = new Date(pickup.getTime() + 4 * 3600e3);
  const last = dayStart(pickupAt);
  last.setHours(23, 30, 0, 0);
  if (later.getTime() <= last.getTime()) return later.toISOString();
  return (last.getTime() > pickup.getTime() ? last : pickup).toISOString();
}
