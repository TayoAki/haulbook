// Shared by "Read rate con" (upload) and rate cons by email: match the broker, shape the reading for Book a load.
import { localToIso, type RateCon } from './ai';
import { rows, sql } from './db';

const norm = (x: string) => (x ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** The company's broker with this MC number or name, so the office doesn't create duplicates. */
export async function matchBroker(companyId: string, r: { brokerMc?: string; brokerName?: string }) {
  const brokers = rows<any>(await sql`select id, name, mc, email from brokers where "companyId" = ${companyId}`);
  const mc = norm(r.brokerMc ?? '');
  const name = norm(r.brokerName ?? '');
  return brokers.find((b) => (mc && norm(b.mc) === mc) || (name && norm(b.name) === name)) as { id: string; name: string; mc: string; email: string } | undefined;
}

/** The reader's answer as Book a load's form fields. */
export function rateConForm(r: Omit<RateCon, 'cost'>, brokerId?: string) {
  return {
    fields: {
      loadNumber: r.loadNumber, pickupNumber: r.pickupNumber, brokerId, brokerName: r.brokerName, brokerEmail: r.brokerEmail, brokerMc: r.brokerMc,
      pickupCity: r.pickupCity, pickupAt: localToIso(r.pickupAt) || undefined, deliveryCity: r.deliveryCity, deliveryAt: localToIso(r.deliveryAt) || undefined,
      rate: r.rate || undefined, miles: r.miles || undefined, commodity: r.commodity || undefined, weightLbs: r.weightLbs || undefined,
      // Plan 07: facility addresses and names, when the rate con prints them.
      pickupAddress: r.pickupAddress || undefined, pickupFacilityName: r.pickupName || undefined,
      deliveryAddress: r.deliveryAddress || undefined, deliveryFacilityName: r.deliveryName || undefined,
    },
    stops: r.stops?.length ? r.stops.map((x) => ({ city: x.city, type: x.type, ...(x.address ? { address: x.address } : {}), ...(x.name ? { name: x.name } : {}) })) : undefined,
    lowConfidence: r.lowConfidence,
    // "rules" = read from the PDF's own text, no AI. Otherwise the model that read it.
    source: r.source,
  };
}
