import { hashSecret } from './auth';
import { id, sql } from './db';

const at = (dayOffset: number, hour: number) => {
  const d = new Date();
  d.setUTCHours(hour + 6, 0, 0, 0); // hour in US Central
  d.setUTCDate(d.getUTCDate() + dayOffset);
  return d.toISOString();
};

/** Sample brokers, drivers and loads for a new company, so the app isn't empty on day one. Returns the driver logins. */
export async function seedSample(companyId: string) {
  const brokers = [
    { id: id('b'), name: 'Summit Freight Brokerage', email: 'ap@summitfreight.example', mc: 'MC 884201' },
    { id: id('b'), name: 'Bluewater Logistics', email: 'billing@bluewater.example', mc: 'MC 712455' },
  ];
  for (const b of brokers) await sql`insert into brokers (id, "companyId", name, email, mc) values (${b.id}, ${companyId}, ${b.name}, ${b.email}, ${b.mc})`;

  const pin = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000)); // 6 digits, like every new PIN
  const suffix = String(Date.now()).slice(-4);
  const drivers = [
    { id: id('u'), name: 'Sample Driver One', phone: `555010${suffix}`, truck: 'Truck 12' },
    { id: id('u'), name: 'Sample Driver Two', phone: `555020${suffix}`, truck: 'Truck 7' },
  ];
  const hash = await hashSecret(pin);
  for (const d of drivers) await sql`insert into users (id, "companyId", role, name, phone, "passwordHash", truck) values (${d.id}, ${companyId}, 'driver', ${d.name}, ${d.phone}, ${hash}, ${d.truck})`;

  const loads = [
    { loadNumber: 'SAMPLE-1001', pickupNumber: 'PU 77120', brokerId: brokers[0].id, driverId: drivers[0].id, pickupCity: 'Dallas, TX', pickupAt: at(0, 8), deliveryCity: 'Atlanta, GA', deliveryAt: at(1, 14), rate: 3500, driverPay: 1050, miles: 781, status: 'booked' },
    { loadNumber: 'SAMPLE-1002', pickupNumber: 'PU 55031', brokerId: brokers[1].id, driverId: drivers[1].id, pickupCity: 'Memphis, TN', pickupAt: at(1, 6), deliveryCity: 'Chicago, IL', deliveryAt: at(2, 13), rate: 2850, driverPay: 855, miles: 532, status: 'booked' },
    { loadNumber: 'SAMPLE-1003', pickupNumber: '', brokerId: brokers[0].id, driverId: null, pickupCity: 'Phoenix, AZ', pickupAt: at(3, 6), deliveryCity: 'Dallas, TX', deliveryAt: at(4, 16), rate: 3800, driverPay: null, miles: 1065, status: 'booked' },
  ];
  for (const l of loads) {
    await sql`insert into loads (id, "companyId", "loadNumber", "pickupNumber", "brokerId", "driverId", "pickupCity", "pickupAt", "deliveryCity", "deliveryAt", rate, "driverPay", miles, status)
      values (${id('l')}, ${companyId}, ${l.loadNumber}, ${l.pickupNumber}, ${l.brokerId}, ${l.driverId}, ${l.pickupCity}, ${l.pickupAt}, ${l.deliveryCity}, ${l.deliveryAt}, ${l.rate}, ${l.driverPay}, ${l.miles}, ${l.status})`;
  }
  return { drivers: drivers.map((d) => ({ name: d.name, phone: d.phone, pin })) };
}
