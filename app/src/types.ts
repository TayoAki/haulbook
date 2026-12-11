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
  /** Plan 07: detention reported from a GPS visit, and the snapshot of that visit taken at report time. */
  visitId?: string;
  evidence?: DetentionEvidence;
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
  /** Settlements: how the carrier pays this driver (a label the carrier chooses, not advice). */
  payType?: PayType;
  /** Default driver pay on a new load. The load keeps its own pay. */
  payBasis?: PayBasis;
  /** Office view: can this driver's phone get pushes? never = no app / never allowed. */
  push?: 'on' | 'off' | 'never';
}

export interface Broker {
  id: string;
  name: string;
  email: string;
  mc: string;
  /** The last invoice email to this billing address bounced. Cleared when the email is changed. */
  emailBouncedAt?: string;
  /** Plan 08: email this broker a tracking link when the driver picks up. */
  autoTrackingLink?: boolean;
}

export interface Load {
  id: string;
  loadNumber: string; // broker's load / reference number
  pickupNumber: string;
  brokerId: string;
  driverId?: string;
  /** Team driving: the second driver on the truck can also scan and update the load. */
  coDriverId?: string;
  /** Team load: the co-driver's pay. Empty = driver pay is split evenly between the two. */
  coDriverPay?: number;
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
  /** Plan 08, driver's view: this load's location is shared with the broker until then (open tracking link, in transit). */
  sharingUntil?: string;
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
  /** Plan 07: the pickup and delivery facilities (address and pin). */
  pickupFacilityId?: string;
  deliveryFacilityId?: string;
  /** Book a load / edit: street addresses, matched to facilities by the server. Not returned on reads. */
  pickupAddress?: string;
  pickupFacilityName?: string;
  deliveryAddress?: string;
  deliveryFacilityName?: string;
}

// ---- GPS arrival and departure (plan 07)

/** A pickup or delivery place the fleet goes to. The same address is the same facility on every load. */
export interface Facility {
  id: string;
  name: string;
  address: string;
  lat?: number;
  lng?: number;
  radiusM: number;
  /** Where the pin came from. None = no pin yet. */
  source?: 'geocode' | 'office_pin' | 'driver_fix';
  geocodeError?: string;
}

export type VisitFlag = 'clock_skew' | 'no_exit' | 'far_from_facility' | 'edited' | 'no_pin';
export type VisitSource = 'geofence' | 'tap' | 'driver_edit';
export interface Visit {
  id: string;
  stopKey: string;
  facilityId?: string;
  arrivedAt?: string;
  departedAt?: string;
  arrivedBy?: VisitSource;
  departedBy?: VisitSource;
  distanceM?: number;
  accuracyM?: number;
  verified: boolean;
  flags: VisitFlag[];
  onSiteMinutes?: number;
  editReason?: string;
}
/** A stop of a load with its facility. stopKey: pickup, s0..s9, delivery. */
export interface StopPlace {
  stopKey: string;
  label: string;
  city: string;
  facilityId?: string | null;
  name?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  radiusM?: number;
}
export interface DetentionOffer { visitId: string; stopKey: string; place: string; city: string; arrivedAt: string; departedAt: string; onSiteMinutes: number; verified: boolean }
export interface LoadStops {
  gps: { on: boolean; reason: string | null; freeHours: number; recording?: boolean };
  stops: StopPlace[];
  visits: Visit[];
  detention: DetentionOffer[];
}
export interface DetentionEvidence {
  visit: Visit;
  stop: { stopKey: string; label: string; city: string; name?: string | null; address?: string | null; lat?: number | null; lng?: number | null; radiusM?: number };
  freeHours: number;
  matchesGps: boolean;
  takenAt: string;
}
export interface GpsSettings { mergeMinutes: number; skewMinutes: number; noExitHours: number; retentionDays: number; afterDeliveryMinutes: number; on: boolean; geocoder: boolean }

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

export interface LoadStop { city: string; type: 'pickup' | 'delivery'; at?: string; ref?: string; facilityId?: string; /** write-only: matched to a facility */ address?: string; name?: string }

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
  /** waiting: approved while the QuickBooks connection was broken; syncs on reconnect. */
  quickbooks: 'not_connected' | 'pending' | 'waiting' | 'synced' | 'error' | 'voided' | 'deleted';
  qboError?: string;
  /** number_clash: the number is used by another invoice in QuickBooks; sync with a prefix instead. */
  qboErrorCode?: string;
  /** The number the invoice has in QuickBooks (e.g. HB-INV-1001). */
  qboDocNumber?: string;
  /** What happened to the last email carrying this invoice. A fact about the email, not the invoice. */
  emailStatus?: { status: 'sent' | 'delivered' | 'bounced' | 'complained' | 'failed'; at: string; to: string[] };
}

/** A rate con that arrived by email, read and waiting for the office to book, attach or dismiss. */
export interface RateConDraft {
  id: string;
  createdAt: string;
  fromAddr: string;
  subject: string;
  /** From an office user, an office email or a known broker. Unknown senders may be spoofed. */
  knownSender: boolean;
  fileName?: string;
  /** Why it could not be read (HEIC, over 15 MB, no attachment...). */
  reason?: string;
  source?: string;
  fields: Partial<Load> & { brokerName?: string; brokerEmail?: string; brokerMc?: string };
  lowConfidence: string[];
  stops?: { city: string; type: 'pickup' | 'delivery'; address?: string; name?: string }[];
  pages: DocPage[];
  /** A load with the same load number is already booked: attach this as its rate con instead. */
  duplicateOf?: { loadId: string; loadNumber: string };
}

/** Gmail's "confirm forwarding" email, shown with its link. Never clicked by HaulBook. */
export interface EmailVerification { id: string; fromAddr: string; subject: string; verifyLink?: string; receivedAt: string }

/** Settings → Email: is sending working? */
export interface EmailStatus {
  state: 'off' | 'setup' | 'warning' | 'working' | 'ready';
  title: string;
  detail: string;
  from?: string | null;
  inbound?: boolean;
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
  /** The company's rate con address (rate cons by email). Missing when that's off on the server. */
  inboundEmail?: { address: string; retired: { address: string; retiredAt: string }[]; enabled: boolean; sample: boolean };
  /** QuickBooks is optional. When connected, approved invoices sync on their own unless this is off. */
  quickbooksAutoSync?: boolean;
  quickbooksAttachPacket?: boolean;
  /** Put before invoice numbers in QuickBooks (e.g. HB-), when the fleet's own numbers clash. */
  quickbooksNumberPrefix?: string;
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
  /** Plan 07: "GPS arrival times" for the company (off by default), and the visit rules. */
  gpsArrival?: boolean;
  gps?: GpsSettings;
  /** Plan 08: "Broker tracking links" (off by default). map / email: set up on the server. */
  trackingLinks?: boolean;
  tracking?: { map: boolean; email: boolean };
  /** Driver settlements: weekly statements (on unless turned off). */
  settlements?: SettlementSettings;
  integrations: {
    mileage?: { provider: 'here' | 'fake' | 'off'; configured: boolean };
    quickbooks: boolean;
    quickbooksAvailable?: boolean;
    quickbooksStatus?: 'connected' | 'needs_reconnect' | 'disconnected' | null;
    /** The connected QuickBooks company's name. */
    quickbooksCompany?: string | null;
    quickbooksError?: string | null;
    /** Reconnect before this date (QuickBooks' 5-year limit is near). */
    quickbooksReconnectBy?: string | null;
    quickbooksComingSoon?: boolean;
    quickbooksSetupNote?: string | null;
    quickbooksEnvironment?: string;
    /** DAT: "Open DAT" links out; booking is by hand. In-app search waits on DAT's licensed API. */
    dat: { mode: 'link'; url: string; api: boolean } | boolean;
    quickbooksWebhooks?: boolean;
    jev?: boolean;
    factorFtp: boolean;
    email?: boolean;
    inboundEmail?: boolean;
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

/** Lists read from the connected QuickBooks company, and what HaulBook uses for invoice lines. */
export interface QuickBooksMapping {
  accounts: { id: string; name: string }[];
  items: { id: string; name: string }[];
  incomeAccountId: string | null;
  itemId: string | null;
}

// ---------------------------------------------------------------- driver settlements (plan 10)

export type PayType = 'employee' | 'contractor' | 'owner_operator';
export interface PayBasis { kind: 'per_load' | 'per_mile' | 'percent'; rate: number }
export interface SettlementSettings { enabled: boolean; podRequired: boolean; weekStartsOn: number }
export type StatementLineKind = 'load' | 'extra' | 'reimbursement' | 'deduction' | 'adjustment';
export interface StatementLine {
  /** Ties the line to its load, extra or deduction. Missing on lines the office adds. */
  key?: string;
  kind: StatementLineKind;
  label: string;
  detail?: string;
  /** What the line adds to net pay. Deductions are negative. */
  amount: number;
  loadId?: string;
  loadNumber?: string;
  date?: string;
  refStatementId?: string;
  receipt?: { key?: string; contentType?: string; sample?: string }[];
  /** Owner-operators paid a percentage: the load's rated freight bill. */
  rated?: { percent: number; lines: { label: string; detail?: string; amount: number }[]; total: number };
  flag?: string;
  manual?: boolean;
  edited?: boolean;
}
export type StatementStatus = 'draft' | 'approved' | 'paid' | 'void';
export type PaidMethod = 'direct_deposit' | 'check' | 'payroll' | 'other';
export interface Statement {
  id: string;
  number: string;
  driverId: string;
  driverName: string;
  payType?: PayType;
  periodStart: string; // YYYY-MM-DD
  periodEnd: string; // day after the last day
  status: StatementStatus;
  lines: StatementLine[];
  gross: number;
  reimbursements: number;
  deductions: number;
  net: number;
  approvedAt?: string;
  paidAt?: string;
  paidMethod?: PaidMethod;
  paidRef?: string;
}
export interface SettlementWeek {
  weekStart: string;
  weekEnd: string;
  statements: Statement[];
  waiting?: { driverId: string; loadId: string; loadNumber: string; reason: string }[];
  warnings?: SettlementWarning[];
}
export interface SettlementWarning { statementId: string; number: string; driverId: string; driverName: string; days: number; dueIn: number; late: boolean; net: number }
export type DeductionKind = 'advance' | 'escrow' | 'chargeback' | 'recurring' | 'adjustment';
export interface Deduction {
  id: string;
  driverId: string;
  kind: DeductionKind;
  amount: number;
  note?: string;
  recurring?: { perWeek: number; target?: number };
  active: boolean;
  settlementId?: string;
  createdAt: string;
}
export interface Escrow { balance: number; entries: { id: string; amount: number; kind: 'deposit' | 'withdrawal' | 'return'; note?: string; createdAt: string }[] }

// ---- Broker tracking link (plan 08)

export type TrackingEventKind = 'created' | 'sent' | 'opened' | 'revoked' | 'prompt' | 'email_failed';
export interface TrackingLink {
  id: string;
  createdAt: string;
  /** Office user's name, or "Automatic" (sent at pickup). */
  createdBy: string;
  expiresAt: string;
  revokedAt: string | null;
  state: 'active' | 'expired' | 'revoked';
  views: number;
  lastViewedAt: string | null;
  sentTo: string[];
  events: { kind: TrackingEventKind; at: string; by: string | null; detail: Record<string, unknown> }[];
}
/** The office "Where's my truck" card. Never includes the link itself (it is shown once, when made). */
export interface WhereIsTruck {
  status: 'booked' | 'at_pickup' | 'on_the_way' | 'at_stop' | 'at_delivery' | 'delivered';
  statusText: string;
  fix: { at: string; lat: number; lng: number; stale: boolean } | null;
  eta: { arriveAt: string; minutes: number; distanceM: number; source: 'route' | 'estimate'; place: string } | null;
  etaNote: string | null;
  /** Signed, expiring map picture URL (10 minutes). */
  mapUrl: string | null;
  driverLocation: 'on' | 'limited' | 'off' | 'unknown';
  gpsOn: boolean;
  trackingLinks: boolean;
  map: boolean;
  email: boolean;
  links: TrackingLink[];
  /** A broker set to get links at pickup couldn't be emailed one: the office shares it by hand. */
  prompt: { at: string; reason: string } | null;
}
export interface NewTrackingLink { url: string; emailed: boolean; link: TrackingLink }
