// Sample data so the front end runs without a backend.
// Dates are relative to "now" so the week view always has something in it.
import type { Accessorial, Broker, Driver, Invoice, Load, LoadDocument, Settings } from '../types';
import { startOfDay } from '../lib/format';

const at = (dayOffset: number, hour: number, minute = 0) => {
  const d = startOfDay(new Date());
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
};

export const drivers: Driver[] = [
  { id: 'd1', name: 'Marcus Reed', phone: '(214) 555-0142', truck: 'Truck 12 · Freightliner Cascadia' },
  { id: 'd2', name: 'Luis Ortega', phone: '(901) 555-0187', truck: 'Truck 7 · Kenworth T680' },
  { id: 'd3', name: 'Dana Whitfield', phone: '(404) 555-0119', truck: 'Truck 3 · Volvo VNL 760' },
];

// Fictional brokers for the demo.
export const brokers: Broker[] = [
  { id: 'b1', name: 'Summit Freight Brokerage', email: 'ap@summitfreight.example', mc: 'MC 884201' },
  { id: 'b2', name: 'Bluewater Logistics', email: 'billing@bluewater.example', mc: 'MC 712455' },
  { id: 'b3', name: 'Prairie Lane Brokers', email: 'invoices@prairielane.example', mc: 'MC 590318' },
];

export const loads: Load[] = [
  {
    id: 'l1', loadNumber: 'SF-48213', pickupNumber: 'PU 77120', brokerId: 'b1', driverId: 'd1',
    pickupCity: 'Dallas, TX', pickupAt: at(-2, 8), deliveryCity: 'Atlanta, GA', deliveryAt: at(-1, 14),
    rate: 3500, driverPay: 1050, miles: 781, commodity: 'Packaged foods', weightLbs: 38000,
    status: 'delivered', pickedUpAt: at(-2, 8, 10), deliveredAt: at(-1, 14, 40),
  },
  {
    id: 'l2', loadNumber: 'BW-10984', pickupNumber: 'PU 55031', brokerId: 'b2', driverId: 'd2',
    pickupCity: 'Memphis, TN', pickupAt: at(-3, 6), deliveryCity: 'Chicago, IL', deliveryAt: at(-2, 13),
    rate: 2850, driverPay: 855, miles: 532, commodity: 'Paper rolls', weightLbs: 42000,
    status: 'delivered', pickedUpAt: at(-3, 6, 20), deliveredAt: at(-2, 12, 50),
  },
  {
    id: 'l3', loadNumber: 'PL-3307', pickupNumber: 'PU 90442', brokerId: 'b3', driverId: 'd3',
    pickupCity: 'Laredo, TX', pickupAt: at(-3, 9), deliveryCity: 'Columbus, OH', deliveryAt: at(-1, 10),
    rate: 4200, driverPay: 1260, miles: 1342, commodity: 'Auto parts', weightLbs: 31000,
    status: 'delivered', pickedUpAt: at(-3, 9, 30), deliveredAt: at(-1, 10, 15),
  },
  {
    id: 'l4', loadNumber: 'SF-48377', pickupNumber: 'PU 77305', brokerId: 'b1', driverId: 'd1',
    pickupCity: 'Houston, TX', pickupAt: at(0, 5), deliveryCity: 'Nashville, TN', deliveryAt: at(0, 21),
    rate: 3100, driverPay: 930, miles: 787, commodity: 'Building materials', weightLbs: 44000,
    status: 'in_transit', pickedUpAt: at(0, 5, 25),
  },
  {
    id: 'l5', loadNumber: 'BW-11020', pickupNumber: 'PU 55210', brokerId: 'b2', driverId: 'd2',
    pickupCity: 'Kansas City, MO', pickupAt: at(1, 7), deliveryCity: 'Denver, CO', deliveryAt: at(2, 9),
    rate: 2600, driverPay: 780, miles: 605, commodity: 'Beverages', weightLbs: 43500, status: 'booked',
  },
  {
    id: 'l6', loadNumber: 'PL-3341', pickupNumber: 'PU 90517', brokerId: 'b3', driverId: 'd3',
    pickupCity: 'Birmingham, AL', pickupAt: at(0, 15), deliveryCity: 'Charlotte, NC', deliveryAt: at(1, 8),
    rate: 1950, driverPay: 585, miles: 390, commodity: 'Steel coils', weightLbs: 45000, status: 'booked',
  },
  {
    id: 'l7', loadNumber: 'SF-48402', pickupNumber: '', brokerId: 'b1',
    pickupCity: 'Phoenix, AZ', pickupAt: at(3, 6), deliveryCity: 'Dallas, TX', deliveryAt: at(4, 16),
    rate: 3800, miles: 1065, commodity: 'Electronics', weightLbs: 22000, status: 'booked',
    notes: 'Team not required. Driver TBD.',
  },
  {
    id: 'l8', loadNumber: 'BW-10911', pickupNumber: 'PU 54980', brokerId: 'b2', driverId: 'd1',
    pickupCity: 'Atlanta, GA', pickupAt: at(-5, 7), deliveryCity: 'Jacksonville, FL', deliveryAt: at(-4, 11),
    rate: 2400, driverPay: 720, miles: 346, commodity: 'Produce', weightLbs: 39000,
    status: 'invoiced', pickedUpAt: at(-5, 7, 5), deliveredAt: at(-4, 10, 45), invoiceId: 'i1',
  },
  {
    id: 'l9', loadNumber: 'PL-3322', pickupNumber: 'PU 90488', brokerId: 'b3', driverId: 'd2',
    pickupCity: 'Oklahoma City, OK', pickupAt: at(-2, 10), deliveryCity: 'St. Louis, MO', deliveryAt: at(0, 7),
    rate: 3300, driverPay: 990, miles: 502, commodity: 'Furniture', weightLbs: 27000,
    status: 'delivered', pickedUpAt: at(-2, 10, 5), deliveredAt: at(0, 7, 20),
  },
  {
    id: 'l10', loadNumber: 'SF-47990', pickupNumber: 'PU 76844', brokerId: 'b1', driverId: 'd3',
    pickupCity: 'Indianapolis, IN', pickupAt: at(-9, 8), deliveryCity: 'Pittsburgh, PA', deliveryAt: at(-8, 9),
    rate: 2750, driverPay: 825, miles: 362, commodity: 'Plastics', weightLbs: 36000,
    status: 'paid', pickedUpAt: at(-9, 8, 15), deliveredAt: at(-8, 9, 40), invoiceId: 'i2',
  },
  {
    id: 'l11', loadNumber: 'PL-3290', pickupNumber: 'PU 90401', brokerId: 'b3', driverId: 'd3',
    pickupCity: 'Nashville, TN', pickupAt: at(-5, 9), deliveryCity: 'Memphis, TN', deliveryAt: at(-4, 8),
    rate: 1650, driverPay: 495, miles: 212, commodity: 'Appliances', weightLbs: 30500,
    status: 'delivered', pickedUpAt: at(-5, 9, 10), deliveredAt: at(-4, 7, 55),
  },
];

const page = (kind: string) => [{ uri: `sample:${kind}` }];

export const documents: LoadDocument[] = ([
  { id: 'doc1', loadId: 'l1', type: 'rate_con', pages: page('ratecon'), uploadedBy: 'office', uploadedAt: at(-3, 15) },
  { id: 'doc2', loadId: 'l1', type: 'pod', pages: page('pod'), uploadedBy: 'driver', uploadedAt: at(-1, 14, 55), check: { legible: true, signed: true }, reviewStatus: 'new', matchedBy: 'driver',
    ocrText: 'STRAIGHT BILL OF LADING\nBOL # 99812\nPU# 77120\nShipper: Lone Star Foods, Dallas TX\nConsignee: Peach State Grocers, Atlanta GA\nReceived by: J. Ruiz', fields: { textChars: 160, bol: '99812', pickup: '77120', dates: [], hasSignatureLine: true, mentionsLoad: true } },
  { id: 'doc3', loadId: 'l2', type: 'rate_con', pages: page('ratecon'), uploadedBy: 'office', uploadedAt: at(-4, 11) },
  { id: 'doc4', loadId: 'l2', type: 'pod', pages: [...page('pod'), ...page('pod')], uploadedBy: 'driver', uploadedAt: at(-2, 13, 5), check: { legible: true, signed: true } },
  { id: 'doc5', loadId: 'l3', type: 'rate_con', pages: page('ratecon'), uploadedBy: 'office', uploadedAt: at(-4, 9) },
  { id: 'doc6', loadId: 'l4', type: 'rate_con', pages: page('ratecon'), uploadedBy: 'office', uploadedAt: at(-1, 16) },
  { id: 'doc7', loadId: 'l5', type: 'rate_con', pages: page('ratecon'), uploadedBy: 'office', uploadedAt: at(-1, 10) },
  { id: 'doc8', loadId: 'l6', type: 'rate_con', pages: page('ratecon'), uploadedBy: 'office', uploadedAt: at(-1, 11) },
  { id: 'doc9', loadId: 'l8', type: 'rate_con', pages: page('ratecon'), uploadedBy: 'office', uploadedAt: at(-6, 10) },
  { id: 'doc10', loadId: 'l8', type: 'pod', pages: page('pod'), uploadedBy: 'driver', uploadedAt: at(-4, 11), check: { legible: true, signed: true } },
  { id: 'doc11', loadId: 'l9', type: 'rate_con', pages: page('ratecon'), uploadedBy: 'office', uploadedAt: at(-3, 14) },
  { id: 'doc12', loadId: 'l9', type: 'pod', pages: page('pod'), uploadedBy: 'driver', uploadedAt: at(0, 7, 35), check: { legible: true, signed: false, note: 'No receiver signature found' }, reviewStatus: 'new', matchedBy: 'ocr',
    ocrText: 'BILL OF LADING\nPRO 4471-22\nPU 90488\nOklahoma City OK to St. Louis MO\nConsignee signature ______', fields: { textChars: 90, pro: '4471-22', pickup: '90488', dates: [], hasSignatureLine: true, mentionsLoad: true } },
  { id: 'doc17', type: 'lumper', pages: page('receipt'), uploadedBy: 'driver', uploadedAt: at(0, 9, 10), reviewStatus: 'new',
    ocrText: 'CAPSTONE LOGISTICS\nLUMPER RECEIPT\nDoor 14  Total 185.00\nPaid by Comchek', fields: { textChars: 70, dates: [], hasSignatureLine: false } },
  { id: 'doc13', loadId: 'l10', type: 'rate_con', pages: page('ratecon'), uploadedBy: 'office', uploadedAt: at(-10, 10) },
  { id: 'doc15', loadId: 'l11', type: 'rate_con', pages: page('ratecon'), uploadedBy: 'office', uploadedAt: at(-6, 10) },
  { id: 'doc16', loadId: 'l11', type: 'pod', pages: page('pod'), uploadedBy: 'driver', uploadedAt: at(-4, 8, 10), check: { legible: true, signed: true } },
  { id: 'doc14', loadId: 'l10', type: 'pod', pages: page('pod'), uploadedBy: 'driver', uploadedAt: at(-8, 10), check: { legible: true, signed: true } },
] as LoadDocument[]).map((d) => ({ reviewStatus: 'accepted' as const, ...d }));

export const accessorials: Accessorial[] = [
  {
    id: 'a1', loadId: 'l1', type: 'detention', reportedAt: at(-1, 14, 50),
    arrivedAt: at(-1, 8, 0), departedAt: at(-1, 12, 30), note: 'Receiver had one door open. Checked in 7:55.',
    status: 'pending', unit: 'hour', quantity: 2.5, customerRate: 50, driverRate: 25, billCustomer: true, payDriver: true,
  },
  {
    id: 'a2', loadId: 'l9', type: 'layover', reportedAt: at(-1, 18), days: 1,
    note: 'Appointment pushed to next morning by receiver.',
    status: 'approved', unit: 'day', quantity: 1, customerRate: 250, driverRate: 150, billCustomer: true, payDriver: true,
  },
  {
    id: 'a3', loadId: 'l2', type: 'fuel', reportedAt: at(-2, 9), amountPaid: 184.6, receipt: page('receipt'),
    note: 'Reefer fuel top-off requested by broker.',
    status: 'approved', unit: 'flat', quantity: 1, customerRate: 184.6, driverRate: 184.6, billCustomer: true, payDriver: true,
  },
  {
    id: 'a5', loadId: 'l11', type: 'extra_stop', reportedAt: at(-4, 9), stopCity: 'Jackson, TN',
    status: 'approved', unit: 'flat', quantity: 1, customerRate: 75, driverRate: 50, billCustomer: true, payDriver: true,
  },
  {
    id: 'a4', loadId: 'l1', type: 'early_late', reportedAt: at(-2, 8, 20), minutesOff: -90,
    note: 'Shipper asked me to load early.',
    status: 'pending', unit: 'flat', quantity: 1, customerRate: 100, driverRate: 0, billCustomer: true, payDriver: false,
  },
];

export const invoices: Invoice[] = [
  {
    id: 'i1', number: 'INV-1041', loadId: 'l8', status: 'sent', sentAt: at(-3, 16), sentVia: 'email', quickbooks: 'not_connected',
    lines: [{ kind: 'linehaul', label: 'Line haul', detail: 'Atlanta, GA → Jacksonville, FL', amount: 2400 }], total: 2400,
  },
  {
    id: 'i2', number: 'INV-1036', loadId: 'l10', status: 'paid', sentAt: at(-7, 15), sentVia: 'email', quickbooks: 'not_connected',
    lines: [{ kind: 'linehaul', label: 'Line haul', detail: 'Indianapolis, IN → Pittsburgh, PA', amount: 2750 }], total: 2750,
  },
];

// Placeholder rates: the office sets the real ones in Settings.
export const settings: Settings = {
  companyName: 'Reed Transport LLC',
  mcNumber: 'MC 1048837',
  factorName: 'RTS Pro',
  factorMethod: 'export',
  factorEmail: 'schedules@factor.example',
  quickbooksAutoSync: true,
  quickbooksAttachPacket: true,
  requireApproval: true,
  integrations: { quickbooks: false, quickbooksAvailable: false, dat: { mode: 'link', url: 'https://one.dat.com/search-loads', api: false },
    boards: [
      { board: 'dat', name: 'DAT', url: 'https://one.dat.com/search-loads', mode: 'link', api: false },
      { board: 'truckstop', name: 'Truckstop', url: 'https://truckstop.com/', mode: 'link', api: false },
      { board: '123loadboard', name: '123Loadboard', url: 'https://www.123loadboard.com/', mode: 'link', api: false },
    ],
    factorFtp: false, email: true, ai: true, storage: 'demo' },
  rules: {
    detention: { type: 'detention', label: 'Detention', unit: 'hour', customerRate: 50, driverRate: 25, freeHours: 2, billCustomer: true, payDriver: true },
    layover: { type: 'layover', label: 'Layover', unit: 'day', customerRate: 250, driverRate: 150, billCustomer: true, payDriver: true },
    extra_stop: { type: 'extra_stop', label: 'Extra stop', unit: 'flat', customerRate: 75, driverRate: 50, billCustomer: true, payDriver: true },
    fuel: { type: 'fuel', label: 'Fuel', unit: 'flat', customerRate: 0, driverRate: 0, billCustomer: true, payDriver: true },
    early_late: { type: 'early_late', label: 'Early / late pickup', unit: 'flat', customerRate: 100, driverRate: 0, billCustomer: true, payDriver: false },
    lumper: { type: 'lumper', label: 'Lumper', unit: 'flat', customerRate: 0, driverRate: 0, billCustomer: true, payDriver: true },
    tonu: { type: 'tonu', label: 'TONU', unit: 'flat', customerRate: 250, driverRate: 100, billCustomer: true, payDriver: true },
  },
  billingMode: 'factor',
  timeZone: 'America/Chicago',
  loadBoards: ['dat'],
};
