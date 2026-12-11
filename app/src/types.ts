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
  /** Settlements: how the carrier pays this driver (a label the carrier chooses, not advice). */
  payType?: PayType;
  /** Default driver pay on a new load. The load keeps its own pay. */
  payBasis?: PayBasis;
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
  /** Driver settlements: weekly statements (on unless turned off). */
  settlements?: SettlementSettings;
  integrations: {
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
  items: { loadId: string; loadNumber: string; deliveredAt: string; route: string; pay: number; extras: number }[];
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
