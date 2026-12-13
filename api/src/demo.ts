import { hashSecret } from './auth';
import { defaultSettings } from './billing';
import { ensureBooks, purgeBooks } from './books';
import { json, sql } from './db';
import { env } from './env';

/**
 * Demo company for trying the app: one-tap logins for the office and three drivers.
 * Only active when DEMO_MODE=true. Demo pages are drawn samples (no photos).
 */
export const DEMO_CO = 'co_demo';
export const DEMO_USERS = { office: 'u_demo_office', d1: 'u_demo_d1', d2: 'u_demo_d2', d3: 'u_demo_d3' } as const;
export const demoEnabled = () => env.demoMode;
/** The demo company (and test servers with SAMPLE_PAGES=true) may file drawn sample pages instead of photos. */
export const samplesAllowed = (companyId: string) => companyId === DEMO_CO || env.samplePages;

const at = (dayOffset: number, hour: number, minute = 0) => {
  // Hours are US Central.
  const d = new Date();
  d.setUTCHours(hour + 6, minute, 0, 0);
  d.setUTCDate(d.getUTCDate() + dayOffset);
  return d.toISOString();
};
const pg = (key: string) => [{ key: '', sample: key.replace('.jpg', '').replace('pod-unsigned', 'pod') }];

export async function ensureDemo() {
  if (!demoEnabled()) return;
  const [c] = await sql`select 1 from companies where id = ${DEMO_CO}`;
  if (!c) await seedDemo();
}

export async function resetDemo() {
  // Books (plan 17): its tables reference the company, so they go first; whether Books was on survives the reset.
  const [prev] = await sql`select settings from companies where id = ${DEMO_CO}`;
  let prevSettings: any = prev?.settings;
  for (let i = 0; i < 2 && typeof prevSettings === 'string'; i++) prevSettings = JSON.parse(prevSettings);
  const booksOn = prevSettings?.booksBeta === true;
  await purgeBooks(DEMO_CO);
  await sql`delete from invoices where "companyId" = ${DEMO_CO}`;
  await sql`delete from accessorials where "companyId" = ${DEMO_CO}`;
  await sql`delete from documents where "companyId" = ${DEMO_CO}`;
  await sql`delete from loads where "companyId" = ${DEMO_CO}`;
  await sql`delete from brokers where "companyId" = ${DEMO_CO}`;
  await sql`delete from integrations where "companyId" = ${DEMO_CO}`;
  await sql`delete from users where "companyId" = ${DEMO_CO}`;
  await sql`delete from companies where id = ${DEMO_CO}`;
  await seedDemo();
  if (booksOn) {
    // Settings can be a JSON string inside jsonb (older rows and this seed), so merge in code, not with jsonb ||.
    const [now] = await sql`select settings from companies where id = ${DEMO_CO}`;
    let cur: any = now?.settings;
    for (let i = 0; i < 2 && typeof cur === 'string'; i++) cur = JSON.parse(cur);
    await sql`update companies set settings = ${json({ ...(cur ?? {}), booksBeta: true })}::jsonb where id = ${DEMO_CO}`;
    await ensureBooks(DEMO_CO);
  }
}

async function seedDemo() {
  const settings = { ...defaultSettings(), factorName: 'RTS Pro', factorEmail: 'schedules@factor.example' };
  await sql`insert into companies (id, name, "mcNumber", settings, "nextInvoice") values (${DEMO_CO}, 'Reed Transport LLC (demo)', 'MC 1048837', ${json(settings)}::jsonb, 1042)`;
  const hash = await hashSecret(crypto.randomUUID()); // demo users sign in with the demo buttons, not a password
  await sql`insert into users (id, "companyId", role, name, email, "passwordHash") values (${DEMO_USERS.office}, ${DEMO_CO}, 'office', 'Dispatch (demo)', 'office@demo.haulbook', ${hash})`;
  const drivers = [
    [DEMO_USERS.d1, 'Marcus Reed', '5550100001', 'Truck 12 · Freightliner Cascadia'],
    [DEMO_USERS.d2, 'Luis Ortega', '5550100002', 'Truck 7 · Kenworth T680'],
    [DEMO_USERS.d3, 'Dana Whitfield', '5550100003', 'Truck 3 · Volvo VNL 760'],
  ];
  for (const [id, name, phone, truck] of drivers)
    await sql`insert into users (id, "companyId", role, name, phone, "passwordHash", truck) values (${id}, ${DEMO_CO}, 'driver', ${name}, ${phone}, ${hash}, ${truck})`;

  const brokers = [
    ['b_demo1', 'Summit Freight Brokerage', 'ap@summitfreight.example', 'MC 884201'],
    ['b_demo2', 'Bluewater Logistics', 'billing@bluewater.example', 'MC 712455'],
    ['b_demo3', 'Prairie Lane Brokers', 'invoices@prairielane.example', 'MC 590318'],
  ];
  for (const [id, name, email, mc] of brokers) await sql`insert into brokers (id, "companyId", name, email, mc) values (${id}, ${DEMO_CO}, ${name}, ${email}, ${mc})`;

  const { d1, d2, d3 } = DEMO_USERS;
  const loads: any[] = [
    { id: 'l_d1', loadNumber: 'SF-48213', pickupNumber: 'PU 77120', brokerId: 'b_demo1', driverId: d1, pickupCity: 'Dallas, TX', pickupAt: at(-2, 8), deliveryCity: 'Atlanta, GA', deliveryAt: at(-1, 14), rate: 3500, driverPay: 1050, miles: 781, commodity: 'Packaged foods', weightLbs: 38000, status: 'delivered', pickedUpAt: at(-2, 8, 10), deliveredAt: at(-1, 14, 40) },
    { id: 'l_d2', loadNumber: 'BW-10984', pickupNumber: 'PU 55031', brokerId: 'b_demo2', driverId: d2, pickupCity: 'Memphis, TN', pickupAt: at(-3, 6), deliveryCity: 'Chicago, IL', deliveryAt: at(-2, 13), rate: 2850, driverPay: 855, miles: 532, commodity: 'Paper rolls', weightLbs: 42000, status: 'delivered', pickedUpAt: at(-3, 6, 20), deliveredAt: at(-2, 12, 50) },
    { id: 'l_d3', loadNumber: 'PL-3307', pickupNumber: 'PU 90442', brokerId: 'b_demo3', driverId: d3, pickupCity: 'Laredo, TX', pickupAt: at(-3, 9), deliveryCity: 'Columbus, OH', deliveryAt: at(-1, 10), rate: 4200, driverPay: 1260, miles: 1342, commodity: 'Auto parts', weightLbs: 31000, status: 'delivered', pickedUpAt: at(-3, 9, 30), deliveredAt: at(-1, 10, 15) },
    { id: 'l_d4', loadNumber: 'SF-48377', pickupNumber: 'PU 77305', brokerId: 'b_demo1', driverId: d1, pickupCity: 'Houston, TX', pickupAt: at(0, 5), deliveryCity: 'Nashville, TN', deliveryAt: at(0, 21), rate: 3100, driverPay: 930, miles: 787, commodity: 'Building materials', weightLbs: 44000, status: 'in_transit', pickedUpAt: at(0, 5, 25) },
    { id: 'l_d5', loadNumber: 'BW-11020', pickupNumber: 'PU 55210', brokerId: 'b_demo2', driverId: d2, pickupCity: 'Kansas City, MO', pickupAt: at(1, 7), deliveryCity: 'Denver, CO', deliveryAt: at(2, 9), rate: 2600, driverPay: 780, miles: 605, commodity: 'Beverages', weightLbs: 43500, status: 'booked' },
    { id: 'l_d6', loadNumber: 'PL-3341', pickupNumber: 'PU 90517', brokerId: 'b_demo3', driverId: d3, pickupCity: 'Birmingham, AL', pickupAt: at(0, 15), deliveryCity: 'Charlotte, NC', deliveryAt: at(1, 8), rate: 1950, driverPay: 585, miles: 390, commodity: 'Steel coils', weightLbs: 45000, status: 'booked' },
    { id: 'l_d7', loadNumber: 'SF-48402', pickupNumber: '', brokerId: 'b_demo1', driverId: null, pickupCity: 'Phoenix, AZ', pickupAt: at(3, 6), deliveryCity: 'Dallas, TX', deliveryAt: at(4, 16), rate: 3800, driverPay: null, miles: 1065, commodity: 'Electronics', weightLbs: 22000, status: 'booked', notes: 'Driver TBD.' },
    { id: 'l_d8', loadNumber: 'BW-10911', pickupNumber: 'PU 54980', brokerId: 'b_demo2', driverId: d1, pickupCity: 'Atlanta, GA', pickupAt: at(-5, 7), deliveryCity: 'Jacksonville, FL', deliveryAt: at(-4, 11), rate: 2400, driverPay: 720, miles: 346, commodity: 'Produce', weightLbs: 39000, status: 'invoiced', pickedUpAt: at(-5, 7, 5), deliveredAt: at(-4, 10, 45) },
    { id: 'l_d9', loadNumber: 'PL-3322', pickupNumber: 'PU 90488', brokerId: 'b_demo3', driverId: d2, pickupCity: 'Oklahoma City, OK', pickupAt: at(-2, 10), deliveryCity: 'St. Louis, MO', deliveryAt: at(0, 7), rate: 3300, driverPay: 990, miles: 502, commodity: 'Furniture', weightLbs: 27000, status: 'delivered', pickedUpAt: at(-2, 10, 5), deliveredAt: at(0, 7, 20) },
    { id: 'l_d10', loadNumber: 'PL-3290', pickupNumber: 'PU 90401', brokerId: 'b_demo3', driverId: d3, pickupCity: 'Nashville, TN', pickupAt: at(-5, 9), deliveryCity: 'Memphis, TN', deliveryAt: at(-4, 8), rate: 1650, driverPay: 495, miles: 212, commodity: 'Appliances', weightLbs: 30500, status: 'delivered', pickedUpAt: at(-5, 9, 10), deliveredAt: at(-4, 7, 55) },
  ];
  for (const l of loads) {
    await sql`insert into loads (id, "companyId", "loadNumber", "pickupNumber", "brokerId", "driverId", "pickupCity", "pickupAt", "deliveryCity", "deliveryAt", rate, "driverPay", miles, commodity, "weightLbs", notes, status, "pickedUpAt", "deliveredAt")
      values (${l.id}, ${DEMO_CO}, ${l.loadNumber}, ${l.pickupNumber}, ${l.brokerId}, ${l.driverId}, ${l.pickupCity}, ${l.pickupAt}, ${l.deliveryCity}, ${l.deliveryAt}, ${l.rate}, ${l.driverPay}, ${l.miles}, ${l.commodity}, ${l.weightLbs}, ${l.notes ?? null}, ${l.status}, ${l.pickedUpAt ?? null}, ${l.deliveredAt ?? null})`;
  }

  const docs: any[] = [
    ...['l_d1', 'l_d2', 'l_d3', 'l_d4', 'l_d5', 'l_d6', 'l_d8', 'l_d9', 'l_d10'].map((l) => ({ loadId: l, type: 'rate_con', pages: pg('ratecon.jpg'), by: 'office', status: 'accepted' })),
    { loadId: 'l_d1', type: 'pod', pages: pg('pod.jpg'), by: 'driver', byId: d1, status: 'new', matchedBy: 'driver', check: { legible: true, signed: true },
      ocr: 'STRAIGHT BILL OF LADING\nBOL # 99812\nPU# 77120\nShipper: Lone Star Foods, Dallas TX\nConsignee: Peach State Grocers, Atlanta GA\nReceived by: J. Ruiz' },
    { loadId: 'l_d2', type: 'pod', pages: [...pg('pod.jpg'), ...pg('pod.jpg')], by: 'driver', byId: d2, status: 'accepted', matchedBy: 'driver', check: { legible: true, signed: true }, ocr: 'BILL OF LADING\nPU 55031\nReceived by: T. Moore' },
    { loadId: 'l_d8', type: 'pod', pages: pg('pod.jpg'), by: 'driver', byId: d1, status: 'accepted', matchedBy: 'driver', check: { legible: true, signed: true }, ocr: 'BILL OF LADING PU 54980 Received by: A. Diaz' },
    { loadId: 'l_d9', type: 'pod', pages: pg('pod-unsigned.jpg'), by: 'driver', byId: d2, status: 'new', matchedBy: 'ocr', check: { legible: true, signed: false, note: 'No receiver signature found' },
      ocr: 'BILL OF LADING\nPRO 4471-22\nPU 90488\nOklahoma City OK to St. Louis MO\nConsignee signature ______' },
    { loadId: 'l_d10', type: 'pod', pages: pg('pod.jpg'), by: 'driver', byId: d3, status: 'accepted', matchedBy: 'driver', check: { legible: true, signed: true }, ocr: 'BILL OF LADING PU 90401 Received by: K. Lee' },
    { loadId: null, type: 'lumper', pages: pg('receipt.jpg'), by: 'driver', byId: d3, status: 'new', matchedBy: null, ocr: 'CAPSTONE LOGISTICS\nLUMPER RECEIPT\nDoor 14  Total 185.00\nPaid by Comchek' },
  ];
  const { extractFields, mentionsLoad } = await import('./ocr');
  let n = 0;
  for (const d of docs) {
    const fields: Record<string, unknown> = d.ocr ? { ...extractFields(d.ocr) } : { textChars: 0, dates: [], hasSignatureLine: false };
    const load = loads.find((l) => l.id === d.loadId);
    if (d.ocr && load) fields.mentionsLoad = mentionsLoad(d.ocr, load);
    await sql`insert into documents (id, "companyId", "loadId", type, pages, "uploadedBy", "uploadedById", "uploadedAt", "check", "ocrText", fields, "reviewStatus", "matchedBy")
      values (${`doc_demo${n++}`}, ${DEMO_CO}, ${d.loadId}, ${d.type}, ${json(d.pages)}::jsonb, ${d.by}, ${d.byId ?? DEMO_USERS.office}, ${at(-1, 12 + (n % 8))},
              ${d.check ? json(d.check) : null}::jsonb, ${d.ocr ?? null}, ${json(fields)}::jsonb, ${d.status}, ${d.matchedBy ?? null})`;
  }

  const accs = [
    { id: 'a_demo1', loadId: 'l_d1', type: 'detention', arrivedAt: at(-1, 8), departedAt: at(-1, 12, 30), note: 'Receiver had one door open. Checked in 7:55.', status: 'pending', unit: 'hour', quantity: 2.5, customerRate: 50, driverRate: 25, billCustomer: true, payDriver: true },
    { id: 'a_demo2', loadId: 'l_d9', type: 'layover', days: 1, note: 'Appointment pushed to next morning by receiver.', status: 'approved', unit: 'day', quantity: 1, customerRate: 250, driverRate: 150, billCustomer: true, payDriver: true },
    { id: 'a_demo3', loadId: 'l_d2', type: 'fuel', amountPaid: 184.6, note: 'Reefer fuel top-off requested by broker.', status: 'approved', unit: 'flat', quantity: 1, customerRate: 184.6, driverRate: 184.6, billCustomer: true, payDriver: true },
    { id: 'a_demo4', loadId: 'l_d1', type: 'early_late', minutesOff: -90, note: 'Shipper asked me to load early.', status: 'pending', unit: 'flat', quantity: 1, customerRate: 100, driverRate: 0, billCustomer: true, payDriver: false },
    { id: 'a_demo5', loadId: 'l_d10', type: 'extra_stop', stopCity: 'Jackson, TN', status: 'approved', unit: 'flat', quantity: 1, customerRate: 75, driverRate: 50, billCustomer: true, payDriver: true },
  ] as any[];
  for (const a of accs) {
    await sql`insert into accessorials (id, "companyId", "loadId", type, "reportedAt", "arrivedAt", "departedAt", days, "amountPaid", "minutesOff", "stopCity", note, status, unit, quantity, "customerRate", "driverRate", "billCustomer", "payDriver")
      values (${a.id}, ${DEMO_CO}, ${a.loadId}, ${a.type}, ${at(-1, 15)}, ${a.arrivedAt ?? null}, ${a.departedAt ?? null}, ${a.days ?? null}, ${a.amountPaid ?? null}, ${a.minutesOff ?? null}, ${a.stopCity ?? null}, ${a.note ?? null},
              ${a.status}, ${a.unit}, ${a.quantity}, ${a.customerRate}, ${a.driverRate}, ${a.billCustomer}, ${a.payDriver})`;
  }
  await sql`insert into invoices (id, "companyId", number, "loadId", lines, total, status, "sentAt", "sentVia")
    values ('i_demo1', ${DEMO_CO}, 'INV-1041', 'l_d8', ${json([{ kind: 'linehaul', label: 'Line haul', detail: 'Atlanta, GA → Jacksonville, FL', amount: 2400 }])}::jsonb, 2400, 'sent', ${at(-3, 16)}, 'email')`;
  await sql`update loads set "invoiceId" = 'i_demo1' where id = 'l_d8'`;
}
