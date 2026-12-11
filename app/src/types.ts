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
  /** The last invoice email to this billing address bounced. Cleared when the email is changed. */
  emailBouncedAt?: string;
  /** Payment terms in days (default 30). An invoice is due this many days after it is sent. */
  termsDays?: number;
  /** Broker authority at FMCSA, when the lookup is set up on the server. */
  fmcsa?: BrokerAuthority;
}

export interface BrokerAuthority { legalName: string; dotNumber?: string; brokerAuthority: 'active' | 'inactive' | 'unknown'; checkedAt: string }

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
}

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
  /** What happened to the last email carrying this invoice. A fact about the email, not the invoice. */
  emailStatus?: { status: 'sent' | 'delivered' | 'bounced' | 'complained' | 'failed'; at: string; to: string[] };
  /** Sent date + the broker's payment terms. */
  dueAt?: string;
  /** Who it was billed to when it went out: the broker (direct) or the factor. */
  billedTo?: 'broker' | 'factor';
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
  stops?: { city: string; type: 'pickup' | 'delivery' }[];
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
  /** Collections: payment reminders to brokers. auto = send the queue without the office clicking Send. */
  reminders?: { auto: boolean; schedule: number[] };
  /** Share payment history (aggregate only) for the network days-to-pay. Who turned it on or off, and when. */
  shareDaysToPay?: { on: boolean; by: string; at: string };
  rules: Record<AccessorialType, AccessorialRule>;
  integrations: {
    quickbooks: boolean;
    quickbooksAvailable?: boolean;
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
  items: { loadId: string; loadNumber: string; deliveredAt: string; route: string; pay: number; extras: number }[];
}

// ---------------------------------------------------------------- collections (plan 09)

export type AgingBucket = 'current' | '1-30' | '31-60' | '61-90' | '90+';

export interface OpenInvoice {
  id: string; number: string; loadId: string; loadNumber: string; brokerId?: string; brokerName?: string;
  sentAt: string; dueAt?: string; dueOn?: string; total: number; paid: number; balance: number;
  daysLate: number; bucket: AgingBucket; shortPaid: boolean; fundedAt?: string; fundedAmount?: number;
}

/** Days from sent to paid: median and 75th percentile over the last 12 months. */
export interface PayStat { median: number; p75: number; invoices: number; companies?: number }
export interface DaysToPay { own: PayStat | null; network: PayStat | null }

export interface BrokerAging {
  brokerId: string | null; name: string; email: string; mc: string; termsDays: number; emailBounced: boolean;
  authority?: BrokerAuthority | null; buckets: Record<AgingBucket, number>; total: number; invoices: OpenInvoice[]; daysToPay: PayStat | null;
}

export interface CollectionsView {
  asOf: string;
  totals: Record<AgingBucket, number> & { total: number };
  overdue: { amount: number; count: number };
  brokers: BrokerAging[];
  fundedUnpaid: OpenInvoice[];
  awaitingFunding: OpenInvoice[];
  warnings: { brokerId: string; name: string; message: string }[];
}

export interface Reminder {
  id: string; invoiceId: string; brokerId?: string; brokerName: string; to: string; number: string; loadNumber: string;
  kind: string; step: number; dueOn: string; status: 'queued' | 'failed' | 'sending'; error?: string;
  bounced: boolean; edited: boolean; daysLate: number; balance: number; subject: string; message: string;
}

export interface ReminderQueue {
  day: string;
  reminders: Reminder[];
  settings: { auto: boolean; schedule: number[] };
  /** Automatic sending is offered only after the office has sent from the queue. */
  canAuto: boolean;
  email: boolean;
}

export interface CollectionsLogItem {
  type: 'reminder' | 'statement'; id: string; at: string; brokerId: string; brokerName: string;
  status: string; emailStatus?: string; text: string; by?: string; url?: string;
}

export interface BrokerStatement { id: string; url: string; total: number; invoiceCount: number; asOf: string; to: string }
