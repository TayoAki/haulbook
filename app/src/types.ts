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
  /** A PDF picked on the web (its blob: uri has no extension). */
  pdf?: boolean;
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
  check?: { legible: boolean; signed: boolean; note?: string; by?: string };
  /** "POD page 2 of 2 is missing" (server pagecheck.ts). */
  pageCheck?: PageCheck | null;
  /** Lumper receipts and scale tickets: what the AI read off the page. Undefined until it runs (or when AI is off). */
  reading?: TicketReading;
  /** E-signed on the driver's phone (plan 06). Summary only; the office loads the full record. */
  esign?: ESignSummary;
  ocrText?: string;
  fields?: DocFields;
  reviewStatus?: ReviewStatus;
  reviewNote?: string;
  reviewedAt?: string;
  matchedBy?: 'driver' | 'office' | 'ocr' | 'email';
  /** 'email': the driver emailed it to the company address. mail = that email (sender, subject, their words). */
  source?: 'email';
  /** The user who uploaded it (driver or office user). */
  uploadedById?: string;
  mail?: { from: string; subject: string; text?: string; receivedAt: string; kind?: 'fuel' };
  /** The rescan request also went to the driver by email. */
  rescanEmailedAt?: string;
  /** HaulBook PDF: current version (1 = as uploaded), when it was last edited, and a name for combined/edited files. */
  version?: number;
  editedAt?: string;
  title?: string;
}

export type ESignFlag = 'clock_skew' | 'hash_mismatch' | 'no_gps' | 'receipt_differs';
export interface ESignSummary {
  signerName: string;
  /** receiver = POD at delivery; shipper = BOL at pickup. Missing on old records = receiver. */
  signerRole?: 'receiver' | 'shipper';
  /** BOL only: what the shipper confirmed. */
  bol?: { pieces?: number; pallets?: number; weightLbs?: number; sealNumber?: string; shipperLoadCount?: boolean };
  signedAt: string;
  receivedAt: string;
  consentLang: 'en' | 'es';
  gps?: { lat: number; lng: number; accuracyM: number; at: string };
  exceptions?: string;
  refused?: { reason: string };
  /** Signed a delivery receipt made from the load (no paper). */
  receipt: boolean;
  flags: ESignFlag[];
  handedBy: string;
  /** The stamped POD with its signature certificate page. */
  certificateUrl?: string;
}
export interface ESignEvent { kind: string; at: string; actorName?: string; actorRole?: string; detail: Record<string, any> }
export interface ESignRecord extends ESignSummary {
  handedByName?: string;
  consentText: string;
  consentedAt?: string;
  tz: string;
  deviceId: string;
  appVersion: string;
  pagesSha256: string[];
  strokesSha256: string;
  stampedSha256: string;
  strokes: { x: number; y: number; t: number }[][];
  padAspect?: number;
  events: ESignEvent[];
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
  /** What the receipt photo says; mismatch = the driver's amount differs from it by $1 or more. */
  reading?: TicketReading & { mismatch?: boolean };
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
  /** The driver's own email addresses. Mail from them to the company address is filed as their paperwork. */
  emails?: string[];
  /** Language of the emails HaulBook sends them. Unset = the phone's language, else English. */
  emailLang?: 'en' | 'es';
}

export interface Broker {
  id: string;
  name: string;
  email: string;
  mc: string;
  /** Billing (mailing) address, printed under Bill to on invoices. */
  address?: string;
  /** A factoring company that bills this broker itself: invoices are emailed to the broker, not sent to the factor. */
  billDirect?: boolean;
  /** The last invoice email to this billing address bounced. Cleared when the email is changed. */
  emailBouncedAt?: string;
  dot?: string;
  /** From FMCSA. */
  legalName?: string;
  /** FMCSA status, last good check. Missing when FMCSA isn't set up or the broker has no MC. */
  fmcsaStatus?: FmcsaStatus;
  fmcsaAuthority?: 'active' | 'inactive' | 'none' | 'unknown';
  fmcsaCheckedAt?: string;
  fmcsaChangedAt?: string;
  /** The factor's credit answer, private to the company. */
  creditStatus?: CreditStatus;
  creditSource?: string;
  creditCheckedAt?: string;
  creditBy?: string;
  creditNote?: string;
  /** Set when Book a load should nudge: credit unknown, declined, "call the factor", or older than the set days. */
  creditNudge?: 'unknown' | 'declined' | 'call' | 'recheck';
  /** Payment terms in days (default 30). An invoice is due this many days after it is sent. */
  termsDays?: number;
  /** Broker authority at FMCSA, when the lookup is set up on the server. */
  fmcsa?: BrokerAuthority;
  /** This broker wants the receiver's own paper POD: the phone doesn't offer e-signing on its loads. */
  needsPaperPod?: boolean;
  /** Plan 08: email this broker a tracking link when the driver picks up. */
  autoTrackingLink?: boolean;
  /** The broker's own detention rules. null = the company's rule (Settings > Extra charge rates). */
  detentionTerms?: DetentionTerms | null;
  /** The broker wants every page of the POD: a missing page blocks billing. */
  podAllPages?: boolean;
}

export type DetentionDocReq = 'in_out_times' | 'signed_in_out' | 'gps_record' | 'notice_in_time';

export interface DetentionTerms {
  freeHours: number;
  /** $ per hour after free time. */
  rate: number;
  /** Billed in steps of this many minutes. */
  incrementMinutes: number;
  /** Most they pay per stop. */
  maxAmount: number | null;
  /** Notice they want, minutes (null = none). */
  noticeMinutes: number | null;
  noticeFrom: 'arrival' | 'free_end';
  noticeEmail: string;
  noticeTo: string;
  docs: DetentionDocReq[];
  note: string;
}

/** One stop the truck reached, and the detention notice to the broker for it. */
export interface DetentionNotice {
  id: string;
  loadId: string;
  loadNumber?: string;
  stopKey: string;
  place: string;
  arrivedAt: string;
  arrivedFrom: 'gps' | 'eld' | 'driver';
  departedAt?: string | null;
  freeEndsAt: string;
  dueAt: string | null;
  alertedAt: string | null;
  sentAt: string | null;
  sentByName: string | null;
  sentTo: string[] | null;
  subject: string | null;
  message: string | null;
  /** The pre-written email (until it is sent). */
  draft?: { to: string[]; subject: string; text: string };
}

export interface LoadDetention {
  rule: { source: 'broker' | 'company'; freeHours: number; rate: number; driverRate: number; incrementMinutes: number; maxAmount: number | null; brokerName: string | null };
  terms: DetentionTerms | null;
  termsLine: string | null;
  /** Email sending is set up on the server. */
  email: boolean;
  notices: DetentionNotice[];
}

/** Missing pages, from the page markers ("Page 1 of 2") and the AI check. */
export interface PageCheck {
  total: number;
  received: number;
  pageNumbers: (number | null)[];
  have: number[];
  missing: number[];
  exact: boolean;
  signaturePage: number | null;
  signatureMissing: boolean;
  required: boolean;
  requiredBy: 'broker' | 'rate_con' | null;
  note: string;
  signatureNote: string;
  ask: string;
  by: string;
}

export type FmcsaStatus = 'authorised' | 'not_authorised' | 'out_of_service' | 'not_found' | 'error';
export type CreditStatus = 'approved' | 'declined' | 'call' | 'unknown';

/** One FMCSA answer as the server sends it. status 'error' = couldn't check; lastGood is the previous answer. */
export interface FmcsaCheck {
  status: FmcsaStatus;
  label: string;
  legalName?: string;
  dot?: string;
  mc: string;
  brokerAuthority?: 'active' | 'inactive' | 'none' | 'unknown';
  checkedAt: string;
  error?: string;
  lastGood?: { status: FmcsaStatus; checkedAt: string; legalName?: string };
}

/** A broker that lost authority while loads with it aren't paid (Today and the end-of-day report). */
export interface BrokerProblem {
  brokerId: string;
  name: string;
  status: FmcsaStatus;
  since?: string;
  openLoads: number;
  unpaid: number;
  line: string;
}

export interface BrokerEvent {
  id: string;
  kind: 'fmcsa' | 'credit';
  status: string;
  prevStatus?: string;
  detail?: { source?: string; note?: string; legalName?: string; brokerAuthority?: string };
  by?: string;
  at: string;
}

export interface BrokerChecksSettings {
  /** Nudge in Book a load when credit is unknown, declined or stale. On by default for factoring fleets. */
  creditNudge: boolean;
  recheckDays: number;
  /** The factor's credit-check page (RTS prefilled). */
  factorCreditUrl: string;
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
  /** Part of the rate: shown as its own invoice line; percent pay can leave it out or pass it through. */
  fuelSurcharge?: number;
  /** The consignee's delivery / appointment number, for the driver. */
  deliveryNumber?: string;
  /** Reefer setting, e.g. "34°F". */
  temperature?: string;
  /** Truck match: what the load needs. Blank = not known (no check). Max height is checked against the truck's routing height. */
  needsEquipment?: Equipment | null;
  needsHazmat?: boolean;
  maxHeightCm?: number | null;
  status: LoadStatus;
  pickedUpAt?: string;
  deliveredAt?: string;
  /** Plan 08, driver's view: this load's location is shared with the broker until then (open tracking link, in transit). */
  sharingUntil?: string;
  invoiceId?: string;
  /** Where it was booked. Board loads are booked on the board (or by phone) and entered here. */
  source?: LoadSource;
  /** Board posting / reference number, or the broker's. */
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
  /** What it pulls (truck match). Unset = the company default from Settings → Your truck. */
  equipment?: Equipment | null;
  active: boolean;
  /** Drivers on this truck now. */
  driverIds: string[];
}

export interface TruckProfile { heightCm: number; grossWeightKg: number; axleCount?: number; hazmat?: string; equipment?: Equipment | '' }
export type Equipment = 'van' | 'reefer' | 'flatbed' | 'step_deck' | 'tanker' | 'power_only' | 'other';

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

export type LoadBoard = 'dat' | 'truckstop' | '123loadboard';
export type LoadSource = LoadBoard | 'broker' | 'other';

/** A load board the app links out to ("Open board"). mode 'api' (in-app search) is not available yet. */
export interface BoardLink { board: LoadBoard; name: string; url: string; mode: 'link' | 'api'; api: boolean }

/** A posting the office is calling on, kept for a few days. Company-private. */
export interface SavedPosting {
  id: string;
  board: LoadBoard;
  ref: string;
  origin: string;
  destination: string;
  /** YYYY-MM-DD */
  pickupDate?: string;
  equipment?: string;
  brokerName?: string;
  brokerMc?: string;
  contact?: string;
  postedRate?: number;
  savedBy?: string;
  savedByName?: string;
  savedAt: string;
  loadId?: string;
}
export type NewPosting = Pick<SavedPosting, 'board' | 'ref' | 'origin' | 'destination'> & Partial<Pick<SavedPosting, 'pickupDate' | 'equipment' | 'brokerName' | 'brokerMc' | 'contact' | 'postedRate'>>;

/** "Book it": what goes into Book a load. Nothing is saved until the load form is. */
export interface PostingDraft {
  postingId: string;
  source: LoadBoard;
  sourceRef: string;
  pickupCity: string;
  deliveryCity: string;
  pickupDate?: string;
  brokerId?: string;
  brokerName?: string;
  brokerMc?: string;
  postedRate?: number;
  loadId?: string;
}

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
  limits: { officeSeats: PlanAllowance; drivers: PlanAllowance; loadsPerMonth: PlanAllowance; /** Track: 3 trucks in the base price, then per truck. */ trucks?: PlanAllowance };
  usage: { officeSeats: number; drivers: number; loadsPerMonth: number; trucks?: number };
  /** "tracking" = Track plan: the office is Map, Trucks, Drivers and Settings. */
  officeScope?: 'full' | 'tracking';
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
  /** Track: trucks past `included` (3) at extraCents each, on top of the base price. */
  trucks?: PlanAllowance;
  annualTruckCents?: number;
  officeScope?: 'full' | 'tracking';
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
  /** Also emailed to the driver (no working push, or "Also email requests to drivers"). */
  emailedAt?: string;
  emailedTo?: string[];
}

export interface LoadStop { city: string; type: 'pickup' | 'delivery'; at?: string; ref?: string; facilityId?: string; /** write-only: matched to a facility */ address?: string; name?: string }

/** draft → exported (downloaded for the factor's portal) → sent (submitted) → paid. Funded is tracked on its own. */
export type InvoiceStatus = 'draft' | 'exported' | 'sent' | 'paid' | 'void';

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
  /** Void and reissue. */
  voidedAt?: string;
  voidReason?: string;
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
  /** Sent date + the broker's payment terms. */
  dueAt?: string;
  /** From a factor statement: the factor's fee and the reserve it held back. */
  fundedFee?: number;
  reserveAmount?: number;
  /** A chargeback or recourse on a factor statement, until the office clears it. */
  factorProblem?: string;
  factorProblemAt?: string;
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
  /** Detention only: the driver gets this % of what the broker pays per hour (follows each broker's rate). Unset = driverRate. */
  driverSharePct?: number | null;
  billCustomer: boolean;
  payDriver: boolean;
}

export interface Settings {
  /** Books (plan 17): the company's own ledger is on (beta, set by HaulBook). */
  booksBeta?: boolean;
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
  /** Load boards the fleet uses: an "Open" button for each in Book a load. Default DAT only. */
  loadBoards?: LoadBoard[];
  /** E-signed POD: the receiver can sign on the driver's phone. Off until the owner turns it on. */
  esignPod?: boolean;
  /** E-signed BOL at pickup (shipper signs). Unset = follows esignPod. */
  esignBol?: boolean;
  officeEmails?: string[];
  /** The company's rate con address (rate cons by email). Missing when that's off on the server. */
  inboundEmail?: { address: string; retired: { address: string; retiredAt: string }[]; enabled: boolean; sample: boolean };
  /** Driver paperwork by email: drivers send photos to the same address. available = email in and out set up on the server. */
  /** newLoads: drivers with an email get each new load by email (on unless turned off). canSend: outgoing email works. */
  driverEmail?: { enabled: boolean; alsoEmailRequests: boolean; address: string | null; available: boolean; newLoads?: boolean; canSend?: boolean };
  /** QuickBooks is optional. When connected, approved invoices sync on their own unless this is off. */
  quickbooksAutoSync?: boolean;
  quickbooksAttachPacket?: boolean;
  /** Put before invoice numbers in QuickBooks (e.g. HB-), when the fleet's own numbers clash. */
  quickbooksNumberPrefix?: string;
  /** Collections: payment reminders to brokers. auto = send the queue without the office clicking Send. */
  reminders?: { auto: boolean; schedule: number[] };
  /** Share payment history (aggregate only) for the network days-to-pay. Who turned it on or off, and when. */
  shareDaysToPay?: { on: boolean; by: string; at: string };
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
  /** Track plan: drivers' phones share location while on duty, no load needed. */
  /** On invoices: the company's mailing address, billing phone, and how brokers pay it (billing directly). */
  companyAddress?: string;
  companyPhone?: string;
  remitInstructions?: string;
  shareOnDuty?: boolean;
  gps?: GpsSettings;
  /** Plan 08: "Broker tracking links" (off by default). map / email: set up on the server. */
  trackingLinks?: boolean;
  tracking?: { map: boolean; email: boolean };
  /** Driver settlements: weekly statements (on unless turned off). */
  settlements?: SettlementSettings;
  brokerChecks?: BrokerChecksSettings;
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
    /** Every load board with its link. */
    boards?: BoardLink[];
    quickbooksWebhooks?: boolean;
    jev?: boolean;
    factorFtp: boolean;
    email?: boolean;
    /** False while a company that signed itself up has not confirmed its email: no sending or document reading yet. */
    emailConfirmed?: boolean;
    inboundEmail?: boolean;
    ai?: boolean;
    storage?: string;
    /** FMCSA broker checks are set up on the server. */
    fmcsa?: boolean;
  };
}

/** pending: invited by email, has not chosen a password yet. */
export interface OfficeUser { id: string; name: string; email: string; active: boolean; pending?: boolean; warning?: string }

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
/** Percent pay and the fuel surcharge: include = % of the whole rate, exclude = % of line haul only, all = % of line haul + the whole surcharge. */
export type FscRule = 'include' | 'exclude' | 'all';
export interface PayBasis { kind: 'per_load' | 'per_mile' | 'percent'; rate: number; fsc?: FscRule }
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
export interface ReceiptFields {
  gallons?: number; pricePerGallon?: number; totalAmount?: number; date?: string; time?: string; jurisdiction?: string; fuelType?: FuelKind; seller?: string; unit?: string;
  /** Sent with the photo: fields the AI read because the phone's text missed them, and the ones to check. */
  aiFilled?: string[]; aiLow?: string[]; aiStatus?: TicketReading['status']; defGallons?: number; defAmount?: number;
}

/** AI reading of a ticket or receipt (server tickets.ts). */
export type TicketKind = 'lumper' | 'scale' | 'fuel' | 'receipt';
export interface TicketFields {
  amount?: number; date?: string; time?: string; vendor?: string; ticketNumber?: string;
  grossLbs?: number; tareLbs?: number; netLbs?: number; axleLbs?: number[];
  gallons?: number; pricePerGallon?: number; fuelTotal?: number; state?: string; defGallons?: number; defAmount?: number;
}
export interface TicketReading {
  status: 'read' | 'not_read' | 'failed';
  kind: TicketKind;
  fields: TicketFields;
  confidence: Partial<Record<keyof TicketFields, number>>;
  lowConfidence: (keyof TicketFields)[];
  source: string;
  cost: number;
  overweight?: boolean;
  note?: string;
  readAt: string;
}
export interface ReceiptRead { readingId: string; reading: TicketReading; pages: DocPage[] }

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

// ---------------------------------------------------------------- fuel cards (plan 16)

export type CardProvider = 'atob' | 'coast' | 'wex' | 'efs' | 'comdata' | 'tcs' | 'mudflap' | 'other';
export interface FuelCardLink { id: string; provider: CardProvider; last4: string; driverId: string | null; driverName: string | null; deductFromPay: boolean; active: boolean; nickname: string | null; createdAt: string; rematched?: number }
export interface FuelCardFeed {
  provider: 'atob';
  /** The server has AtoB partner keys. */
  configured: boolean;
  connection: { accountId: string; accountName: string | null; status: 'connected' | 'failing'; connectedAt: string | null; lastOkAt: string | null; lastError: string | null; failingSince: string | null } | null;
}
export interface FuelCardsView {
  providers: { key: CardProvider; label: string }[];
  cards: FuelCardLink[];
  /** Card purchases nobody could match to a driver, per card. */
  unlinked: { provider: CardProvider; last4: string; purchases: number; amount: number; lastAt: string }[];
  feeds: FuelCardFeed[];
}
export interface FuelStatementPreview {
  batchId: string | null;
  provider: CardProvider;
  filename: string;
  headers: string[];
  mapping: Record<string, string>;
  layout: 'given' | 'saved' | 'preset' | 'guessed';
  rows: number;
  newRows: number;
  duplicates: number;
  locked: number;
  unknownCards: string[];
  noCard: number;
  cardNumbersRemoved: number;
  problems: string[];
  preview: { purchasedAt: string; card: string | null; driver: string | null; linked: boolean; city: string | null; state: string | null; product: string | null; gallons: number | null; amount: number | null }[];
}
export interface FuelStatementImport { id: string; provider: CardProvider; filename: string; status: string; rows: number; saved: number; merged: number; duplicates: number; deductions: number; unknownCards: string[]; problems: string[]; createdAt: string; confirmedAt: string | null }
export interface CardPurchase extends FuelPurchase { loadId?: string; driverId?: string; batchId?: string; extraChargeId?: string; deducted: boolean }
export interface LoadFuel { loadId: string; rate: number; gallons: number; amount: number; afterFuel: number; purchases: CardPurchase[] }
/** Driver's own card fuel taken off pay. */
export interface MyCardFuel { id: string; purchasedAt: string; city: string | null; state: string | null; gallons: number | null; amount: number; product: string | null; onStatement: boolean }

// ---- Dispatch board

export type DispatchWarningKind = 'paperwork' | 'no_truck' | 'overlap' | 'hours';
export interface DispatchWarning { kind: DispatchWarningKind; text: string; loadIds?: string[] }
/** A load on the board. startDay / endDay are calendar days (YYYY-MM-DD) in the company time zone. */
export interface DispatchLoad {
  id: string;
  loadNumber: string;
  status: LoadStatus;
  pickupCity: string;
  pickupAt: string;
  deliveryCity: string;
  deliveryAt: string;
  startDay: string;
  endDay: string;
  brokerId?: string | null;
  brokerName: string | null;
  driverId: string | null;
  coDriverId: string | null;
  truckId: string | null;
  truckUnit: string | null;
  miles: number | null;
  driverPay: number | null;
  coDriverPay: number | null;
  /** Drive time at 50 mph. Null without miles. */
  minutesNeeded: number | null;
  warnings: DispatchWarning[];
}
export interface DispatchDriver {
  id: string;
  name: string;
  active: boolean;
  /** An office user who also drives. */
  office?: boolean;
  truckId: string | null;
  truckUnit: string | null;
  status: 'off' | 'on_load' | 'available';
  hours: { driveMin: number | null; shiftMin: number | null; cycleMin: number | null; asOf: string } | null;
}
export interface DispatchTruck { id: string; unit: string; active: boolean; driverIds: string[] }
export interface DispatchBoard {
  from: string;
  to: string;
  days: number;
  timeZone: string;
  dayList: string[];
  eld: { connected: boolean; error: string | null };
  drivers: DispatchDriver[];
  trucks: DispatchTruck[];
  loads: DispatchLoad[];
}
export interface DispatchOverlap { loadId: string; loadNumber: string; pickupAt: string; deliveryAt: string; driverId: string }
/** A move on the board. It goes through the load PATCH; confirmOverlap false asks the server to check first. */
export interface DispatchMove {
  driverId?: string;
  coDriverId?: string;
  truckId?: string | null;
  driverPay?: number | null;
  coDriverPay?: number | null;
  confirmOverlap: boolean;
}

// ---- Truck match (best truck for each load)

/** A driver (with their truck) ranked for a load. reasons[0..2] make the one-line summary. */
export interface TruckCandidate {
  driverId: string;
  driverName: string;
  truckId: string | null;
  truckUnit: string | null;
  /** The load's driver now. */
  current?: boolean;
  cost: number;
  score: number;
  emptyMiles: number | null;
  emptyFrom: string | null;
  emptyFromKind: 'previous_load' | 'eld' | 'phone' | 'last_delivery' | 'unknown';
  /** Miles are straight line × 1.2 (routing off or down), not a truck route. */
  estimate: boolean;
  loadedMiles: number | null;
  arriveAt: string | null;
  slackMin: number | null;
  hoursKnown: boolean;
  hoursLeftAfterMin: number | null;
  loadedRpm: number | null;
  allInRpm: number | null;
  lateDeliveryMin: number | null;
  reasons: string[];
  summary: string;
}
export interface TruckDisqualified { driverId: string; driverName: string; truckId: string | null; truckUnit: string | null; reason: string; reasons: string[] }
export interface TruckMatchMeta { routing: 'routed' | 'mixed' | 'estimate'; eld: { connected: boolean; error: string | null }; rule: string }
export interface TruckMatch extends TruckMatchMeta { ranked: TruckCandidate[]; more: number; disqualified: TruckDisqualified[] }
export interface TruckMatchHint { driverId: string; driverName: string; truckUnit: string | null; emptyMiles: number | null; estimate: boolean; summary: string }
export interface TruckMatchBoard extends TruckMatchMeta { from: string; days: number; best: Record<string, TruckMatchHint | null> }
export interface AssignSuggestion { loadId: string; loadNumber: string; pickupCity: string; deliveryCity: string; pickupAt: string; candidate: TruckCandidate; alternatives: number }
export interface AssignSuggestions extends TruckMatchMeta {
  from: string;
  days: number;
  method: 'hungarian' | 'greedy';
  suggestions: AssignSuggestion[];
  unmatched: { loadId: string; loadNumber: string; reason: string }[];
}
export interface AppliedSuggestion {
  loadId: string;
  loadNumber?: string;
  driverId?: string;
  ok: boolean;
  status: number;
  error: string | null;
  before?: { driverId: string | null; coDriverId: string | null; truckId: string | null; driverPay: number | null; coDriverPay: number | null };
}
export interface TruckMatchQuoteInput { pickupCity: string; deliveryCity: string; pickupAt: string; deliveryAt: string; rate?: number; miles?: number | null; needsEquipment?: Equipment | null; needsHazmat?: boolean; maxHeightCm?: number | null }

// ---- Books (plan 17): HaulBook's own ledger. Amounts are integer cents.
export type BooksAccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';
export interface BooksStatus { closedThrough: string | null; lastSyncAt: string | null; synced: { posted: number; components: number }; today: string; isOwner: boolean }
export interface BooksAccount { id: string; code: string; name: string; type: BooksAccountType; purpose: string | null; active: boolean; control: boolean; register?: 'bank' | 'card' | null; balanceCents: number }
export interface BooksAmountRow { id: string; code: string; name: string; cents: number }
export interface BooksProfitGroup { key: string | null; label: string; incomeCents: number; expenseCents: number; netCents: number }
export type BooksBasis = 'accrual' | 'cash';
export interface BooksProfitLoss { from: string; to: string; basis?: BooksBasis; income: BooksAmountRow[]; expense: BooksAmountRow[]; incomeCents: number; expenseCents: number; netCents: number; groups?: BooksProfitGroup[] }
export interface BooksBalanceSheet { to: string; basis?: BooksBasis; assets: BooksAmountRow[]; liabilities: BooksAmountRow[]; equity: BooksAmountRow[]; earningsCents: number; assetsCents: number; liabilitiesCents: number; equityCents: number; balanced: boolean }
export interface BooksTrialBalance { to: string; basis?: BooksBasis; rows: { id: string; code: string; name: string; type: BooksAccountType; debitCents: number; creditCents: number }[]; debitCents: number; creditCents: number; balanced: boolean }
export interface BooksLedgerLine { id: string; entryId: string; date: string; description: string; memo?: string; source: string; debitCents: number; creditCents: number; balanceCents: number }
export interface BooksLedger { from: string; to: string; accounts: { id: string; code: string; name: string; type: BooksAccountType; openingCents: number; closingCents: number; lines: BooksLedgerLine[] }[] }
export interface BooksChecks { rows: { key: string; label: string; ledgerCents: number; recordsCents: number; differenceCents: number }[]; unbalancedEntries: number; ok: boolean }
export interface BooksEntry { id: string; date: string; description: string; source: string; sourceKey?: string | null; reversesId?: string | null; reversedBy: string | null; lines: { id: string; accountId: string; code: string; name: string; debitCents: number; creditCents: number; memo?: string }[] }
export interface BooksJournalLine { accountId: string; debit?: number; credit?: number; memo?: string }
export type BooksProfitBy = 'truck' | 'load' | 'driver';
export interface BooksExpenseLine { accountId: string; amountCents: number; memo?: string; truckId?: string | null; loadId?: string | null; driverId?: string | null; code?: string; name?: string }
export interface BooksExpense { id: string; date: string; payee: string; fundingAccountId: string; fundingName: string; totalCents: number; memo?: string; reference?: string; entryId: string; voided: boolean; lines: BooksExpenseLine[] }
export interface BooksExpenseIn { date: string; payee: string; fundingAccountId: string; memo?: string; lines: { accountId: string; amount: number; memo?: string; truckId?: string }[] }
export interface BooksRegister { id: string; code: string; name: string; register: 'bank' | 'card'; active: boolean; balanceCents: number; review: number; reconciledThrough: string | null; importedThrough: string | null }
export interface BooksImportPreview { accountId: string; format: 'csv' | 'xlsx' | 'ofx'; columns: Record<string, string> | null; rows: { date: string; description: string; amountCents: number; duplicate: boolean }[]; count: number; newRows: number; duplicateRows: number; inCents: number; outCents: number; from: string; to: string }
export interface BooksMatchCandidate { lineIds: string[]; date: string; description: string; amountCents: number; count: number }
export interface BooksBankLine { id: string; date: string; description: string; amountCents: number; state: 'review' | 'matched' | 'added' | 'excluded'; entryId?: string; linkedLines: number; candidates?: BooksMatchCandidate[];
  /** Open bills of the same amount (money-out lines): "Pay bill". */
  bills?: { billId: string; vendor: string; number?: string; dueDate: string; openCents: number }[];
  /** Loans whose monthly payment is this amount (money-out lines): "Loan payment". */
  loans?: { loanId: string; lender: string; paymentCents: number }[]; rule?: { id: string; categoryAccountId: string; categoryName?: string; truckId?: string | null } }
export interface BooksRule { id: string; accountId: string | null; phrase: string; direction: 'in' | 'out' | 'either'; categoryAccountId: string; code: string; name: string; truckId: string | null }
export interface BooksReconcileView { accountId: string; statementDate: string; lastStatementDate: string | null; openingCents: number; clearedCents: number; lines: { lineId: string; date: string; description: string; amountCents: number; cleared: boolean }[] }
export interface BooksReconciliation { id: string; statementDate: string; openingCents: number; endingCents: number; lines: number }
export interface BooksImportFile { accountId: string; file?: string; text?: string; filename?: string; flip?: boolean }
// Books phase 2b: vendors, bills and payments, receivables corrections, driver advances and escrow.
export interface BooksVendor { id: string; name: string; termsDays: number | null; active: boolean; is1099?: boolean; w9OnFile?: boolean; owedCents: number }
export type BooksBillStatus = 'open' | 'partial' | 'paid' | 'void';
export interface BooksBill { id: string; vendorId: string; vendor: string; number?: string; date: string; dueDate: string; totalCents: number; paidCents: number; openCents: number; status: BooksBillStatus; daysPastDue: number; memo?: string; entryId: string; lines: BooksExpenseLine[] }
export interface BooksBillIn { vendor: string; termsDays?: number; number?: string; date: string; dueDate?: string; memo?: string; lines: { accountId: string; amount: number; memo?: string; truckId?: string }[] }
export interface BooksBillPayment { id: string; vendorId: string; vendor: string; date: string; fundingAccountId: string; fundingName: string; totalCents: number; reference?: string; memo?: string; entryId: string; voided: boolean; bills: { billId: string; number?: string; amountCents: number }[] }
export interface BooksPaymentIn { date: string; fundingAccountId: string; reference?: string; bills: { billId: string; amount: number }[] }
export type BooksAgingBucket = 'current' | '1-30' | '31-60' | '61-90' | '90+';
export interface BooksApAging { asOf: string; buckets: Record<BooksAgingBucket, number>; totalCents: number; vendors: { vendorId: string; vendor: string; buckets: Record<BooksAgingBucket, number>; totalCents: number; bills: { id: string; number?: string; date: string; dueDate: string; openCents: number; daysPastDue: number; bucket: BooksAgingBucket }[] }[] }
export interface BooksAdjustment { id: string; kind: 'credit' | 'write-off'; date: string; amountCents: number; reason?: string; account: string; voided: boolean }
export interface BooksReceivable { id: string; number: string; loadId: string; loadNumber: string; broker?: string; sentAt?: string; dueAt?: string; totalCents: number; paidCents: number; status: string; factored: boolean; openCents: number; rebilledAs?: string; adjustments: BooksAdjustment[] }
export interface BooksAdjustmentIn { kind: 'credit' | 'write-off'; amount?: number; date?: string; accountId?: string; reason?: string }
export interface BooksDriverAdvance { id: string; date: string; amountCents: number; note?: string; paidFrom: string; accountId?: string; locked: boolean; takenBack?: string }
export interface BooksDriverMoney { driverId: string; name: string; advancesCents: number; escrowHeldCents: number; escrowRecordsCents: number; advances: BooksDriverAdvance[] }
export interface BooksAdvanceIn { driverId: string; amount: number; note?: string; accountId?: string; date?: string }
// Books phase 3: fixed assets, equipment loans, HVUT, 1099 totals, tax worksheet.
export type BooksDepMethod = 'straight-line' | 'double-declining' | 'macrs-3' | 'macrs-5' | 'macrs-7';
export interface BooksAsset {
  id: string; name: string; kind: 'truck' | 'trailer' | 'other'; truckId?: string; truckUnit?: string; acquiredOn: string; costCents: number; salvageCents: number;
  method: BooksDepMethod; lifeMonths: number; openingDate?: string; priorCents: number; accumulatedCents: number; depreciatedCents: number; bookValueCents: number;
  thisMonthCents: number; endsOn?: string; disposedOn?: string; proceedsCents?: number; voided: boolean; loanId?: string; lender?: string;
  schedule?: { month: string; cents: number; posted: boolean }[];
}
export interface BooksLoanTerms { lender: string; name?: string; principal: number; ratePct: number; termMonths: number; firstPaymentDate?: string; payment?: number }
export interface BooksAssetIn {
  name: string; kind: 'truck' | 'trailer' | 'other'; truckId?: string; acquiredOn: string; cost: number; salvage?: number; method: BooksDepMethod; lifeMonths?: number;
  funding: 'paid' | 'loan' | 'owner' | 'opening'; fundingAccountId?: string; loan?: BooksLoanTerms; openingDate?: string; prior?: number;
}
export interface BooksLoanPayment { id: string; date: string; amountCents: number; interestCents: number; principalCents: number; fundingName: string; voided: boolean }
export interface BooksLoan {
  id: string; lender: string; name?: string; assetId?: string; assetName?: string; truckId?: string; truckUnit?: string; funding: 'asset' | 'cash' | 'opening';
  principalCents: number; ratePct: number; termMonths: number; paymentCents: number; startDate: string; firstPaymentDate: string; balanceCents: number; voided: boolean;
  interestPaidCents: number; next: { date: string; paymentCents: number; interestCents: number; principalCents: number; balanceCents: number } | null;
  paymentsLeft: number; interestLeftCents: number; payments: BooksLoanPayment[];
}
export interface BooksLoanIn extends BooksLoanTerms { funding: 'cash' | 'opening'; fundingAccountId?: string; startDate: string; truckId?: string }
export interface BooksHvutLine { truckId: string; unit: string; weightLbs: number; firstUsedMonth: number; suspended: boolean; amountCents: number; dueDate: string }
export interface BooksHvut {
  periodYear: number; label: string; dueDate: string;
  trucks: { truckId: string; unit: string; weightLbs: number | null; taxCents: number; paid: { filingId: string; amountCents: number } | null }[];
  filings: { id: string; paidOn: string; totalCents: number; fundingName: string; voided: boolean; lines: BooksHvutLine[] }[];
}
export interface BooksHvutIn { periodYear: number; paidOn: string; fundingAccountId: string; lines: { truckId: string; weightLbs: number; firstUsedMonth: number; suspended?: boolean }[] }
export interface Books1099Payee { kind: 'driver' | 'vendor'; id: string; name: string; payType: string | null; paidCents: number; reimbursementsCents: number; cardCents: number; w9OnFile: boolean | null; reportable: boolean }
export interface Books1099 { year: number; thresholdCents: number; reportable: number; payees: Books1099Payee[] }
export type BooksTaxForm = 'schedule-c' | '1065' | '1120' | '1120-s';
// Books phase 4: payroll for office staff, the QuickBooks cutover, month close.
export interface BooksEmployee { id: string; name: string; title?: string; userId?: string; email?: string; active: boolean;
  ytd: { year: number; grossCents: number; withheldCents: number; deductionsCents: number; employerCents: number; netCents: number; runs: number } }
export interface BooksPayrollLine { employeeId: string; name: string; grossCents: number; withheldCents: number; deductionsCents: number; employerCents: number; netCents: number }
export interface BooksPayrollRun { id: string; payDate: string; periodStart: string; periodEnd: string; reference: string; provider?: string; fundingName: string; taxesPaidNow: boolean;
  grossCents: number; withheldCents: number; deductionsCents: number; employerCents: number; netCents: number; voided: boolean; lines: BooksPayrollLine[] }
export interface BooksRemittance { id: string; date: string; fundingName: string; taxesCents: number; deductionsCents: number; memo?: string; voided: boolean }
export interface BooksPayroll { employees: BooksEmployee[]; owed: { taxesCents: number; deductionsCents: number }; runs: BooksPayrollRun[]; remittances: BooksRemittance[] }
export interface BooksRunIn { payDate: string; periodStart: string; periodEnd: string; reference: string; provider?: string; fundingAccountId: string; taxesPaidNow?: boolean;
  lines: { employeeId: string; gross: number; withheld?: number; deductions?: number; employer?: number }[] }
export interface BooksCutoverRow { key: string; name: string; qboType: string | null; qboCents: number; kind: 'balance' | 'pl' | 'retained'; suggestion: string; control: boolean }
export interface BooksOpenBill { qboId: string; vendor: string; number: string; date: string; dueDate: string; balanceCents: number }
export interface BooksCutoverPreview {
  date: string; source: 'quickbooks' | 'file'; yearStart: string; earningsBeforeCents: number; rows: BooksCutoverRow[];
  accounts: { id: string; code: string; name: string; type: BooksAccountType; control: boolean; booksCents: number }[];
  bills: BooksOpenBill[]; active: { id: string; date: string } | null;
}
export interface BooksCutover { id: string; date: string; source: 'quickbooks' | 'file'; accounts: number; bills: number; entryId?: string; undone: boolean }
export interface BooksMonth { period: string; from: string; to: string; blockers: string[]; warnings: string[]; ready: boolean; closedThrough: string | null; closed: boolean; closedAt?: string;
  summary: { incomeCents: number; expenseCents: number; netCents: number } }
export interface BooksMonthClose { period: string; closedAt: string; closedBy?: string; summary: { incomeCents: number; expenseCents: number; netCents: number; warnings?: string[] } }
export interface BooksTaxWorksheet {
  form: BooksTaxForm; name: string; year: number; basis: BooksBasis; note: string; lines: { number: string; label: string; type: 'income' | 'expense'; cents: number }[];
  accounts: { id: string; code: string; name: string; type: 'income' | 'expense'; cents: number; line: string | null; mapping: 'manual' | 'default' | 'unmapped' }[];
  netCents: number; unmappedCents: number; unmappedCount: number; forms: { form: BooksTaxForm; name: string }[];
}

// ---------------------------------------------------------------- reports (finished work), search, a load's file

/** One line of a search result or of the finished-loads list: the load, who hauled it and for whom, its invoice and its paperwork. */
export interface WorkRow {
  id: string;
  loadNumber: string;
  pickupNumber?: string;
  status: LoadStatus;
  pickupAt: string;
  deliveryAt: string;
  deliveredAt?: string;
  pickupCity: string;
  deliveryCity: string;
  rate: number;
  brokerId?: string;
  brokerName?: string;
  driverId?: string;
  driverName?: string;
  coDriverId?: string;
  coDriverName?: string;
  /** The newest invoice that was not voided. */
  invoice?: { id: string; number: string; status: InvoiceStatus; total: number; sentAt?: string; paidAt?: string };
  /** How many documents of each kind are filed on the load. */
  docs: Partial<Record<DocType, number>>;
}
export type WorkGroupBy = 'driver' | 'month' | 'week' | 'broker';
/** A folder of finished loads. key: driver id, broker id, month (YYYY-MM) or the week's Monday (YYYY-MM-DD); "" = no driver / no broker. */
export interface WorkGroup { key: string; label?: string; loads: number; amount: number; lastPickupAt?: string; active?: boolean }
export interface WorkGroups { by: WorkGroupBy; total: number; amount: number; groups: WorkGroup[] }
/** driverId / brokerId: an id, or "none". month: YYYY-MM. week: the Monday, YYYY-MM-DD. */
export interface WorkFilter { driverId?: string; brokerId?: string; month?: string; week?: string; q?: string }
/** One load with everything filed on it, however old: the app's own data only carries recent documents. */
export interface LoadFile {
  load: Load;
  broker?: { id: string; name: string; email?: string; mc?: string };
  driver?: { id: string; name: string; phone?: string; truck?: string };
  coDriver?: { id: string; name: string; phone?: string; truck?: string };
  invoices: Invoice[];
  documents: LoadDocument[];
  accessorials: Accessorial[];
}
