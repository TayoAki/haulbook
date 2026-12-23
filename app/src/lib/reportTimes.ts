// Starting times for a detention report the driver types by hand (no GPS visit).
// The form used to start from the delivery appointment whatever stop the driver was at. At a pickup, with the
// delivery still ahead, that made "checked in" and "left" the same moment: the form opened with an error and Send
// greyed out before the driver had typed anything.

const ROLLING = ['in_transit', 'delivered', 'invoiced', 'paid'];

/** The appointment at the stop the driver is at: the pickup until the load is rolling, the delivery after. */
export function stopAppointment(load: { status: string; pickupAt?: string | null; deliveryAt?: string | null }): string | undefined {
  return (ROLLING.includes(load.status) ? load.deliveryAt : load.pickupAt) ?? undefined;
}

/**
 * Checked in: the appointment at this stop when it has passed (drivers are held from their appointment), otherwise
 * an hour ago. Left: now. Always a valid pair, never in the future, so the form opens ready to send or to adjust.
 */
export function startingTimes(load: { status: string; pickupAt?: string | null; deliveryAt?: string | null } | undefined, now = Date.now()): { arrivedAt: string; departedAt: string } {
  const appt = load ? Date.parse(stopAppointment(load) ?? '') : NaN;
  const arrived = Number.isFinite(appt) && appt < now - 60_000 ? appt : now - 60 * 60_000;
  return { arrivedAt: new Date(arrived).toISOString(), departedAt: new Date(now).toISOString() };
}
