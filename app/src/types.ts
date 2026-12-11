// Domain model for HaulBook. These shapes are what the backend should return.

export type Role = 'office' | 'driver';

export type LoadStatus =
  | 'booked' // entered by office, not picked up yet
  | 'in_transit' // driver marked picked up
  | 'delivered' // driver marked delivered
  | 'invoiced' // packet sent to the factor / customer
  | 'paid';

export type DocType = 'rate_con' | 'pod' | 'bol' | 'lumper' | 'scale' | 'other';

export interface DocPage {
  uri: string; // local file uri or remote url
  width?: number;
  height?: number;
  /** Storage key on the server, once uploaded. */
  key?: string;
}

/** What the phone's OCR pulled off a page, plus how it matched a load. */
export interface DocFields {
  textChars: number;
  bol?: string;
  pro?: string;
  po?: string;
  pickup?: string;
  load?: string;
  dates: string[];
  hasSignatureLine: boolean;
  mentionsLoad?: boolean;
}

export type ReviewStatus = 'new' | 'accepted' | 'rescan' | 'rejected';

export interface LoadDocument {
  id: string;
  /** Missing when a scan hasn't been matched to a load yet: it waits in the office inbox. */
  loadId?: string;
  type: DocType;
  pages: DocPage[];
  uploadedBy: Role;
  uploadedAt: string; // ISO
  /** Result of the backend legibility / signature check. Undefined until it runs. */
  check?: { legible: boolean; signed: boolean; note?: string };
  ocrText?: string;
  fields?: DocFields;
  reviewStatus?: ReviewStatus;
  reviewNote?: string;
  reviewedAt?: string;
  matchedBy?: 'driver' | 'office' | 'ocr';
}

export type AccessorialType = 'detention' | 'layover' | 'extra_stop' | 'fuel' | 'early_late' | 'lumper' | 'tonu';
export type RateUnit = 'hour' | 'day' | 'flat';
export type AccessorialStatus = 'pending' | 'approved' | 'rejected';

export interface Accessorial {
  id: string;
  loadId: string;
  type: AccessorialType;
  reportedAt: string;
  // What the driver reported
  arrivedAt?: string; // detention: time in
  departedAt?: string; // detention: time out
  days?: number; // layover
  amountPaid?: number; // fuel / lumper: what the driver paid; TONU: the agreed fee
  minutesOff?: number; // early/late: how early (-) or late (+)
  stopCity?: string; // extra stop
  note?: string;
  receipt?: DocPage[];
  // What the office decides
  status: AccessorialStatus;
  unit: RateUnit;
  quantity: number; // hours, days or 1
  customerRate: number; // per unit
  driverRate: number; // per unit
  billCustomer: boolean;
  payDriver: boolean;
}

export interface Driver {
  id: string;
  name: string;
  phone: string;
  truck: string;
  active?: boolean;
}

export interface Broker {
  id: string;
  name: string;
  email: string;
  mc: string;
}

export interface Load {
  id: string;
  loadNumber: string; // broker's load / reference number
  pickupNumber: string;
  brokerId: string;
  driverId?: string;
  /** Team driving: the second driver on the truck can also scan and update the load. */
  coDriverId?: string;
  /** Extra stops between the first pickup and the final delivery. */
  stops?: LoadStop[];
  pickupCity: string;
  pickupAt: string; // ISO, scheduled
  deliveryCity: string;
  deliveryAt: string; // ISO, scheduled
  rate: number; // agreed line haul, e.g. 3500
  driverPay?: number; // what the driver earns for the line haul
  miles?: number;
  commodity?: string;
  weightLbs?: number;
  notes?: string;
  status: LoadStatus;
  pickedUpAt?: string;
  deliveredAt?: string;
  invoiceId?: string;
  /** Where it was booked. DAT loads are booked on DAT and entered here by hand. */
  source?: LoadSource;
  /** DAT posting / reference number, or the broker's. */
  sourceRef?: string;
  /** The truck it ran on. Defaults to the driver's truck. */
  truckId?: string;
  // Truck miles (office only; drivers get just `miles`). `miles` is the number RPM uses.
  /** Where `miles` came from. */
  milesSource?: MilesSource;
  /** Miles on the rate con, kept as agreed. */
  rateConMiles?: number;
  /** Truck route miles through every stop (HERE), kept next to typed or rate con miles. */
  routedMiles?: number;
  /** Empty miles from the truck's previous delivery. */
  deadheadMiles?: number;
  deadheadFrom?: string;
  routedAt?: string;
  routeVersion?: string;
  /** Why miles couldn't be worked out ("We couldn't find …", "Retry miles"). */
  milesNote?: string;
  /** Typed miles, or the invoice has gone out: routing never changes `miles`. */
  milesLocked?: boolean;
}

export type MilesSource = 'rate_con' | 'typed' | 'here' | 'fake' | 'pcmiler';

/** Trucks as records (shared with IFTA and ELD). */
export interface Truck {
  id: string;
  unit: string;
  vin?: string;
  plate?: string;
  plateState?: string;
  fuelType: string;
  iftaQualified: boolean;
  heightCm?: number;
  grossWeightKg?: number;
  axleCount?: number;
  hazmat?: string;
  active: boolean;
  /** Drivers on this truck now. */
  driverIds: string[];
}

export interface TruckProfile { heightCm: number; grossWeightKg: number; axleCount?: number; hazmat?: string }

export interface Rpm { loaded: number | null; allIn: number | null; billableExtras: number; tonu: boolean }

/** Book a load: miles, empty miles and RPM before saving. */
export interface MileageQuote {
  configured: boolean;
  autoMiles: boolean;
  routedMiles: number | null;
  deadheadMiles: number | null;
  deadheadFrom: string | null;
  deadheadNote: string | null;
  miles: number | null;
  milesSource: MilesSource | null;
  rpm: Rpm;
  warnings: string[];
  retry: boolean;
}

export interface MilesGroup {
  key: string;
  label: string;
  loads: number;
  revenue: number;
  extras: number;
  loadedMiles: number;
  emptyMiles: number;
  emptyPct: number | null;
  rpm: number | null;
  allInRpm: number | null;
  missingMiles: number;
  excluded: number;
}
export interface MilesReport { from: string; to: string; group: 'truck' | 'driver' | 'broker'; groups: MilesGroup[]; total: Omit<MilesGroup, 'key' | 'label'> }

export type LoadSource = 'dat' | 'broker' | 'other';

/** HaulBook's own plan for this company. Prices and limits come from the server's pricing catalog. */
export interface PlanAllowance { included: number | null; extraCents?: number | null; overageCents?: number | null }
export interface PlanView {
  key: string;
  name: string;
  status: 'trialing' | 'active' | 'past_due' | 'canceled' | 'expired' | 'comped';
  interval: 'month' | 'year';
  trialEndsAt?: string | null;
  currentPeriodEnd?: string | null;
  cancelAtPeriodEnd?: boolean;
  subscribed: boolean;
  limits: { officeSeats: PlanAllowance; drivers: PlanAllowance; loadsPerMonth: PlanAllowance };
  usage: { officeSeats: number; drivers: number; loadsPerMonth: number };
  features: string[];
  price: { perMonthCents: number; perIntervalCents: number };
  enforce: boolean;
  notices: { kind: string; text: string }[];
}
export interface PlanChoice {
  key: string;
  name: string;
  tagline?: string;
  contactSales?: boolean;
  monthlyCents: number;
  annualCents: number;
  officeSeats: PlanAllowance;
  drivers: PlanAllowance;
  loadsPerMonth: PlanAllowance;
  features: string[];
}
export interface PlanInfo {
  plan: PlanView;
  billing: { enabled: boolean; enforce: boolean };
  choices: PlanChoice[];
  features: Record<string, { label: string; status: 'live' | 'coming' }>;
  trialDays: number;
}

/** The office asked the driver for paperwork. Closes itself as each type is scanned. */
export interface PaperworkRequest {
  id: string;
  loadId: string;
  driverId?: string;
  types: DocType[];
  note?: string;
  createdAt: string;
}

export interface LoadStop { city: string; type: 'pickup' | 'delivery'; at?: string; ref?: string }

/** draft → exported (downloaded for the factor's portal) → sent (submitted) → paid. Funded is tracked on its own. */
export type InvoiceStatus = 'draft' | 'exported' | 'sent' | 'paid';

export interface InvoiceLine {
  label: string;
  detail?: string;
  amount: number;
  kind: 'linehaul' | 'accessorial';
}

export interface Invoice {
  id: string;
  number: string;
  loadId: string;
  lines: InvoiceLine[];
  total: number;
  status: InvoiceStatus;
  exportedAt?: string;
  /** Submitted to the factor (or emailed to the broker). */
  sentAt?: string;
  sentVia?: SubmitMethod | 'broker_email' | 'upload';
  /** The factor's batch / schedule number for a manual upload. */
  submissionRef?: string;
  /** The factor advanced the money. Separate from paid. */
  fundedAt?: string;
  fundedAmount?: number;
  paidAt?: string;
  /** What actually arrived. Less than total = short pay. */
  amountPaid?: number;
  paymentNote?: string;
  quickbooks: 'not_connected' | 'pending' | 'synced' | 'error' | 'voided' | 'deleted';
  qboError?: string;
}

/** export: download the packets and upload them in the factor's portal (RTS Pro). email / ftp: HaulBook sends them. */
export type SubmitMethod = 'export' | 'email' | 'ftp';

export interface AccessorialRule {
  type: AccessorialType;
  label: string;
  unit: RateUnit;
  customerRate: number;
  driverRate: number;
  freeHours?: number; // detention only
  billCustomer: boolean;
  payDriver: boolean;
}

export interface Settings {
  companyName: string;
  mcNumber: string;
  factorName: string;
  factorMethod: SubmitMethod;
  factorEmail: string;
  requireApproval: boolean; // office reviews each packet before send
  /** factor: packets go to the factoring company. direct: invoices are emailed to each broker. */
  billingMode?: 'factor' | 'direct';
  /** Used for the end-of-day report's "today". */
  timeZone?: string;
  officeEmails?: string[];
  /** QuickBooks is optional. When connected, approved invoices sync on their own unless this is off. */
  quickbooksAutoSync?: boolean;
  quickbooksAttachPacket?: boolean;
  rules: Record<AccessorialType, AccessorialRule>;
  /** Truck miles: company default truck for routing. Fields in truckProfileDefaults are still the built-in defaults. */
  truckProfile?: TruckProfile;
  truckProfileDefaults?: string[];
  /** Miles are worked out on this server for this company right now. */
  autoMiles?: boolean;
  /** The company's own on/off choice. */
  autoMilesSetting?: boolean;
  /** How far back to look for the previous delivery (empty miles). */
  deadheadHours?: number;
  /** ELD: draft detention from truck arrival and departure (still needs approval). */
  autoDetentionFromEld?: boolean;
  /** ELD: how close to a stop counts as "at the stop", in miles. */
  eldRadiusMi?: number;
  /** IFTA (plan 12): fuel purchases and the quarterly worksheet. Off: drivers don't see Fuel. */
  ifta?: boolean;
  integrations: {
    mileage?: { provider: 'here' | 'fake' | 'off'; configured: boolean };
    /** ELD connections (plan 13): which are connected for this company, which this server can connect. */
    eld?: { connected: EldProvider[]; available: EldProvider[] };
    quickbooks: boolean;
    quickbooksAvailable?: boolean;
    /** DAT: "Open DAT" links out; booking is by hand. In-app search waits on DAT's licensed API. */
    dat: { mode: 'link'; url: string; api: boolean } | boolean;
    quickbooksWebhooks?: boolean;
    jev?: boolean;
    factorFtp: boolean;
    email?: boolean;
    ai?: boolean;
    storage?: string;
  };
}

export interface OfficeUser { id: string; name: string; email: string; active: boolean }

export interface Settlement {
  driverId: string;
  name: string;
  loads: number;
  linePay: number;
  extrasPay: number;
  total: number;
  loadedMiles?: number;
  emptyMiles?: number;
  items: { loadId: string; loadNumber: string; deliveredAt: string; route: string; pay: number; extras: number; miles?: number | null; emptyMiles?: number | null }[];
}

// ---------------------------------------------------------------- ELD / telematics (plan 13)

export type EldProvider = 'samsara' | 'motive' | 'geotab';

export interface EldOverview {
  settings: { autoDetentionFromEld: boolean; eldRadiusMi: number };
  providers: {
    provider: EldProvider;
    label: string;
    kind: 'oauth' | 'credentials';
    /** The server has this provider's keys. */
    available: boolean;
    connected: boolean;
    status: 'connected' | 'broken' | 'off';
    lastSyncAt: string | null;
    lastError: string | null;
    database?: string;
    userName?: string;
  }[];
  vehicles: { provider: EldProvider; externalId: string; name: string; vin?: string; truckId: string | null; suggestedTruckId: string | null; suggestedBy: 'vin' | 'unit' | null }[];
  drivers: { provider: EldProvider; externalId: string; name: string; driverId: string | null; suggestedDriverId: string | null }[];
  unmatchedVehicles: number;
}

export interface EldPosition {
  at: string;
  ageMin: number;
  stale: boolean;
  lat: number;
  lng: number;
  near: string | null;
  nextStop: { index: number; city: string; kind: 'pickup' | 'stop' | 'delivery'; atStop: boolean } | null;
  milesToNext: number | null;
}

export interface EldLoadView {
  connected: boolean;
  truck: { id: string; unit: string; linked: boolean } | null;
  position: EldPosition | null;
  stops: {
    index: number;
    city: string;
    kind: 'pickup' | 'stop' | 'delivery';
    placed: boolean;
    eld: { arrivedAt: string | null; departedAt: string | null };
    driver: { arrivedAt: string | null; departedAt: string | null; accessorialId: string; status: string } | null;
    eldExtra: { accessorialId: string; status: string; quantity: number } | null;
  }[];
  note: string | null;
}

export interface EldHours { driverId: string; driveMin: number | null; shiftMin: number | null; cycleMin: number | null; asOf: string; provider: EldProvider }

// ---------------------------------------------------------------- IFTA (plan 12)

export type FuelKind = 'diesel' | 'gasoline' | 'propane' | 'lng' | 'cng' | 'reefer' | 'def' | 'other';

/** What a driver or the office enters for one fill. */
export interface FuelEntry {
  purchasedAt?: string;
  jurisdiction?: string;
  gallons?: number | null;
  fuelType?: FuelKind;
  totalAmount?: number | null;
  pricePerGallon?: number | null;
  seller?: string;
  truckId?: string | null;
  driverId?: string | null;
  loadId?: string;
  paidBy?: 'company' | 'driver';
  note?: string;
}

export interface FuelPurchase extends FuelEntry {
  id: string;
  purchasedAt: string;
  status: 'new' | 'confirmed' | 'rejected';
  source: 'scan' | 'typed' | 'card_csv' | 'card_feed' | 'eld';
  taxPaid: boolean;
  cardRef?: string;
  provider?: string;
  externalId?: string;
  sellerAddress?: string;
  receipt: DocPage[];
  /** Fields still needed before the office can confirm it. */
  missing: string[];
  keepUntil?: string;
}

/** Fields read from a receipt's text (to confirm, never trusted as is). */
export interface ReceiptFields { gallons?: number; pricePerGallon?: number; totalAmount?: number; date?: string; time?: string; jurisdiction?: string; fuelType?: FuelKind; seller?: string; unit?: string }

export interface DriverFuel { enabled: boolean; purchases: FuelPurchase[]; trucks: { id: string; unit: string }[]; truckId: string | null }

export interface FuelImportResult {
  headers: string[];
  mapping: Record<string, string>;
  rows: number;
  added: number;
  merged: number;
  duplicates: number;
  locked?: number;
  problems: string[];
  saved: boolean;
}

export interface IftaGap { level: 'block' | 'warn' | 'info'; text: string; truckId?: string; fuelIds?: string[] }
export interface IftaLine { jurisdiction: string; name: string; kind: 'base' | 'surcharge' | 'non_ifta'; totalMiles: number; taxableMiles: number; taxableGallons: number; taxPaidGallons: number; netTaxableGallons: number; rate: number | null; tax: number; note?: string }
export interface IftaFuelType { fuelType: string; totalMiles: number; taxableMiles: number; totalGallons: number; taxPaidGallons: number; mpg: number | null; lines: IftaLine[]; tax: number }
export interface IftaMilesRow { jurisdiction: string; totalMiles: number; taxableMiles: number | null; source: string; mayChange?: boolean; refs: string[]; note?: string }
export interface IftaTruck { truckId: string; unit: string; vin: string | null; plate: string | null; fuelType: string; iftaQualified: boolean; counted: boolean; source: 'eld' | 'trip_sheet' | 'none'; rows: IftaMilesRow[]; totalMiles: number; routeEstimate: { loads: number; miles: number } | null; fuelGallons: number }
export interface IftaQuarter {
  quarter: string;
  label: string;
  from: string;
  to: string;
  due: string;
  status: 'open' | 'locked' | 'filed';
  lockedAt: string | null;
  filedAt: string | null;
  amountPaid: number | null;
  confirmation: string | null;
  keepUntil: string | null;
  disclaimer: string;
  rates: { source: 'upload' | 'bundled' | 'none'; note: string; uploadedAt: string | null; count: number };
  trucks: IftaTruck[];
  fuel: { count: number; confirmed: number; toConfirm: number; noTruck: number; byJurisdiction: { jurisdiction: string; gallons: number; taxPaidGallons: number; amount: number; count: number }[] };
  worksheet: { fuelTypes: IftaFuelType[]; totalMiles: number; totalGallons: number; tax: number; due: number; credit: number; problems: string[] };
  zero: boolean;
  gaps: IftaGap[];
  blocked: boolean;
  fromSnapshot: boolean;
}
export interface IftaReminder { quarter: string; label: string; due: string; late: boolean; text: string }
export interface IftaOverview { enabled: boolean; quarters: { quarter: string; label: string; due: string; status: string }[]; reminder: IftaReminder | null }
export interface IftaTripSheet { id: string; truckId: string; startedOn: string; endedOn: string; startOdometer: number; startJurisdiction: string; crossings: { odometer: number; into: string }[]; endOdometer: number; note?: string; legs: { jurisdiction: string; miles: number }[] }
export interface IftaTripSheetInput { truckId: string; startedOn: string; endedOn?: string; startOdometer: number; startJurisdiction: string; crossings: { odometer: number; into: string }[]; endOdometer: number; driverId?: string; note?: string }
export interface IftaRatesPreview { quarter: string; rates: { jurisdiction: string; fuelType: string; rate: number; kind: 'base' | 'surcharge' }[]; problems: string[]; jurisdictions: number; fuels: string[]; surcharges: string[]; saved: boolean }
