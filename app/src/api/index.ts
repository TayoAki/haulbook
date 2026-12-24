// The contract between the app and the backend. Two implementations:
//   httpApi (src/api/http.ts) talks to the HaulBook API on Railway.
//   mockApi (below) keeps everything in memory, for offline demos and tests.
// The store picks one at sign-in with setApi().
import * as seed from '../data/mock';
import { buildInvoiceLines, priceFromRule, sumLines } from '../lib/billing';
import { uid } from '../lib/format';
import type { EsignPayload } from '../lib/esignCore';
import { LOCKED, buildBoard } from '../lib/dispatch';
import type { NewTrackingLink, WhereIsTruck, DispatchBoard, DispatchMove, Equipment, AppliedSuggestion, AssignSuggestions, TruckMatch, TruckMatchBoard, TruckMatchQuoteInput,
  Accessorial,
  Broker,
  BrokerEvent,
  BrokerProblem,
  CreditStatus,
  DocPage,
  DocType,
  Driver,
  ESignRecord,
  EmailStatus,
  EmailVerification,
  BrokerStatement,
  CollectionsLogItem,
  CollectionsView,
  DaysToPay,
  EldHours,
  EldLoadView,
  EldOverview,
  EldPosition,
  EldProvider,
  Invoice,
  Reminder,
  ReminderQueue,
  Load,
  LoadDocument,
  MileageQuote,
  MilesReport,
  FmcsaCheck,
  NewPosting,
  OfficeUser,
  PaperworkRequest,
  PlanInfo,
  PlanView,
  RateConDraft,
  PostingDraft,
  Role,
  SavedPosting,
  Deduction,
  DeductionKind,
  Escrow,
  PaidMethod,
  PayBasis,
  PayType,
  Settlement,
  SettlementSettings,
  SettlementWarning,
  SettlementWeek,
  Settings,
  Statement,
  StatementLine,
  SubmitMethod,
  QuickBooksMapping,
  Truck,
  Facility,
  LoadStops,
  DriverFuel,
  FuelEntry,
  FuelImportResult,
  FuelPurchase,
  IftaOverview,
  IftaQuarter,
  IftaRatesPreview,
  IftaTripSheet,
  IftaTripSheetInput,
  ReceiptFields,
  ReceiptRead,
  TicketKind,
  CardProvider,
  CardPurchase,
  FuelCardFeed,
  FuelCardLink,
  FuelCardsView,
  FuelStatementImport,
  FuelStatementPreview,
  LoadFuel,
  MyCardFuel,
  DetentionNotice,
  DetentionTerms,
  LoadDetention,
  BooksAccount,
  BooksAccountType,
  BooksBalanceSheet,
  BooksChecks,
  BooksEntry,
  BooksJournalLine,
  BooksLedger,
  BooksProfitBy,
  BooksProfitLoss,
  BooksStatus,
  BooksTrialBalance,
  BooksBankLine,
  BooksExpense,
  BooksExpenseIn,
  BooksImportFile,
  BooksBasis,
  BooksVendor,
  BooksBill,
  BooksBillIn,
  BooksBillPayment,
  BooksPaymentIn,
  BooksApAging,
  BooksReceivable,
  BooksAdjustmentIn,
  BooksDriverMoney,
  BooksAdvanceIn,
  BooksAsset,
  BooksAssetIn,
  BooksLoan,
  BooksLoanIn,
  BooksHvut,
  BooksHvutIn,
  Books1099,
  BooksTaxWorksheet,
  BooksTaxForm,
  BooksPayroll,
  BooksRunIn,
  BooksCutoverPreview,
  BooksCutover,
  BooksMonth,
  BooksMonthClose,
  BooksImportPreview,
  BooksReconcileView,
  BooksReconciliation,
  BooksRegister,
  BooksRule,
  LoadFile,
  WorkFilter,
  WorkGroupBy,
  WorkGroups,
  WorkRow,
} from '../types';
import { milesReportLocal } from '../lib/miles';
import { finishedGroupsLocal, finishedRowsLocal, loadFileLocal, searchLocal } from '../lib/reports';
import { rpm } from '../lib/rpm';

export interface Snapshot {
  loads: Load[];
  documents: LoadDocument[];
  accessorials: Accessorial[];
  invoices: Invoice[];
  drivers: Driver[];
  brokers: Broker[];
  settings: Settings;
  paperworkRequests?: PaperworkRequest[];
  /** Office only. */
  plan?: PlanView;
  /** Driver only: their approved and paid pay statements, and escrow if they have any. */
  statements?: Statement[];
  escrow?: Escrow;
  /** Office only: owner-operator statements close to (or past) the 15-day pay deadline. */
  settlementWarnings?: SettlementWarning[];
  /** Office only: rate cons that came by email, waiting to be booked. */
  rateConDrafts?: RateConDraft[];
  /** Office only: Gmail forwarding confirmations to open. */
  emailVerifications?: EmailVerification[];
  /** Office only: trucks as records. */
  trucks?: Truck[];
  /** Office only: brokers that lost FMCSA authority with loads still open. */
  brokerProblems?: BrokerProblem[];
  /** Plan 07: facilities the loads point at. */
  facilities?: Facility[];
}

export interface BrokerDetail {
  broker: Broker;
  events: BrokerEvent[];
  links: { factor?: string; factorName?: string; highway: string };
}

/** Book a load asks for miles before saving. */
export interface MilesQuoteInput {
  pickupCity: string;
  deliveryCity: string;
  stops?: { city: string }[];
  pickupAt?: string;
  driverId?: string;
  truckId?: string;
  rate?: number;
  miles?: number;
  milesSource?: 'rate_con' | 'typed';
}

export interface PacketExport { id: string; count: number; total: number; pdfUrl: string; csvUrl: string; invoices: Invoice[] }

/** draftId: booking a rate con that came by email (its pages become the rate con, the draft closes).
 *  postingId: booked from a saved posting ("Book it"); the server links the posting to the new load. */
export type NewLoad = Omit<Load, 'id' | 'status'> & { allowDuplicate?: boolean; draftId?: string; postingId?: string };
export type AccessorialReport = Omit<
  Accessorial,
  'id' | 'status' | 'unit' | 'quantity' | 'customerRate' | 'driverRate' | 'billCustomer' | 'payDriver' | 'reportedAt' | 'reading'
> & {
  /** The receipt was read with readTicket: its pages are on the server already and its reading comes along. */
  readingId?: string;
};

export interface RateConExtraction {
  fields: Partial<NewLoad> & { brokerName?: string; brokerEmail?: string; brokerMc?: string };
  /** Field names the model was unsure about; the UI highlights them. */
  lowConfidence: (keyof NewLoad)[];
  /** The uploaded pages, so the new load can keep them as its rate confirmation. */
  pages?: DocPage[];
  stops?: { city: string; type: 'pickup' | 'delivery'; address?: string; name?: string }[];
  /** "rules" = read from the PDF's own text (no AI), "sample" = demo, otherwise the AI model that read it. */
  source?: string;
  /** FMCSA check of the MC on the rate con, and a hint when its email domain differs from the broker's saved one. */
  brokerCheck?: { fmcsa?: FmcsaCheck; emailMismatch?: { rateCon: string; saved: string } };
}

export interface DocumentReview {
  reviewStatus?: 'new' | 'accepted' | 'rescan' | 'rejected';
  reviewNote?: string;
  loadId?: string | null;
  type?: DocType;
}

export interface FtpSettings { host: string; user: string; password: string; folder?: string }

export interface HaulbookApi {
  readonly kind: 'live' | 'offline';
  snapshot(): Promise<Snapshot>;
  createLoad(input: NewLoad, rateCon?: DocPage[]): Promise<Load>;
  updateLoad(id: string, patch: Partial<Load>): Promise<Load>;
  /** Dispatch board: loads in [from, from + days) by driver and truck, with warnings and ELD hours. from = YYYY-MM-DD (default this Monday). */
  dispatchBoard(from: string | undefined, days: number): Promise<DispatchBoard>;
  /** A move on the board. Same load PATCH as everywhere (push, pay prefill, truck); 409 on overlap unless confirmed. */
  dispatchMove(loadId: string, move: DispatchMove): Promise<Load>;
  /** Trucks (plan 11): the list, and editing one (equipment, height, hazmat…) through PATCH /trucks/:id. */
  listTrucks(): Promise<Truck[]>;
  updateTruck(id: string, patch: { equipment?: Equipment | '' | null; heightCm?: number | null; hazmat?: string | null }): Promise<Truck>;
  /** Truck match: drivers ranked for a saved load (top 5) and who can't take it, with reasons. */
  truckMatch(loadId: string): Promise<TruckMatch>;
  /** Truck match for Book a load, before saving. */
  truckMatchQuote(input: TruckMatchQuoteInput): Promise<TruckMatch>;
  /** The board's hint: best driver for each unassigned load in the range. */
  truckMatchBoard(from: string, days: number): Promise<TruckMatchBoard>;
  /** Suggested assignments for every unassigned load in the range (a preview; nothing saved). */
  suggestAssignments(from: string, days: number): Promise<AssignSuggestions>;
  /** Apply picked suggestions through the load PATCH (overlap check, pay prefill, push). */
  applySuggestions(items: { loadId: string; driverId: string }[]): Promise<{ applied: number; results: AppliedSuggestion[] }>;
  /** Pages for a known load. ocrText is what the phone read from the pages. */
  addDocument(loadId: string, type: DocType, pages: DocPage[], by: Role, ocrText?: string, idempotencyKey?: string, esign?: EsignPayload): Promise<LoadDocument>;
  /** Office: the full record of an e-signed POD with its event log (opening it is logged). */
  esignRecord(documentId: string): Promise<ESignRecord>;
  /** A scan with no load picked: the server matches it from the OCR text, or it waits in the office inbox. */
  uploadScan(type: DocType, pages: DocPage[], by: Role, ocrText?: string, idempotencyKey?: string): Promise<LoadDocument>;
  reviewDocument(id: string, review: DocumentReview): Promise<LoadDocument>;
  reportAccessorial(report: AccessorialReport, idempotencyKey?: string): Promise<Accessorial>;
  reviewAccessorial(id: string, patch: Partial<Accessorial>): Promise<Accessorial>;
  /** Plan 07: the load's stops with facility address and pin, GPS visits, and detention ready to report. */
  loadStops(loadId: string): Promise<LoadStops>;
  /** Office fixes a facility: address (found on the map again), pin, name or radius. Every load using it follows. */
  updateFacility(id: string, patch: { address?: string; name?: string; lat?: number; lng?: number; radiusM?: number }): Promise<Facility>;
  /** Plan 08: "Where's my truck" and the load's tracking link history. */
  whereIsTruck(loadId: string): Promise<WhereIsTruck>;
  /** Make a tracking link (the old one stops working). The URL is shown only in this answer. emailTo: send it too. */
  createTrackingLink(loadId: string, emailTo?: string[]): Promise<NewTrackingLink>;
  revokeTrackingLink(linkId: string): Promise<void>;
  /** The office copied or shared the link: kept in the history. */
  trackingLinkSent(linkId: string, via: 'copy' | 'share'): Promise<void>;
  draftInvoice(loadId: string): Promise<Invoice>;
  /** Merges rate con + POD + invoice into one PDF per load and submits them to the factor. */
  sendPackets(loadIds: string[], method: SubmitMethod): Promise<Invoice[]>;
  /** One merged PDF + CSV schedule for a factor you upload to by hand. Marks the invoices exported. */
  exportPackets(loadIds: string[]): Promise<PacketExport>;
  /** You uploaded the exported packets in the factor's portal. reference = their batch / schedule number. */
  markSubmitted(invoiceIds: string[], reference?: string): Promise<Invoice[]>;
  /** The factor advanced the money. */
  markFunded(invoiceId: string, amount?: number, split?: { fee?: number; reserve?: number }): Promise<Invoice>;
  /** Void and reissue: the invoice stays on file as void; the load goes back to Ready to bill. */
  voidInvoice(invoiceId: string, reason: string): Promise<Invoice>;
  /** Push (or re-push) one invoice to QuickBooks. Safe to retry. */
  syncQuickBooks(invoiceId: string, opts?: { usePrefix?: boolean }): Promise<Invoice>;
  requestPaperwork(loadId: string, types: DocType[], note?: string): Promise<PaperworkRequest>;
  closePaperworkRequest(id: string): Promise<void>;
  /** amount below the total records a short pay. */
  markPaid(invoiceId: string, amount?: number, note?: string): Promise<Invoice>;
  /** Undo Mark paid: the invoice is sent again and its load invoiced again. */
  unmarkPaid(invoiceId: string): Promise<Invoice>;
  /** Link to the packet PDF built on the server. null = build it on the phone instead. */
  packetUrl(loadId: string): Promise<string | null>;
  extractRateCon(pages: DocPage[]): Promise<RateConExtraction>;
  updateSettings(patch: Partial<Settings> & { companyName?: string; mcNumber?: string }): Promise<Settings>;
  saveFactorFtp(cfg: FtpSettings): Promise<Settings>;
  /** startFresh: connect a different QuickBooks company and forget the old one's ids. */
  quickBooksConnectUrl(opts?: { startFresh?: boolean }): Promise<string>;
  disconnectQuickBooks(): Promise<void>;
  /** Income accounts and products/services from QuickBooks, and the current choice. */
  quickBooksMapping(): Promise<QuickBooksMapping>;
  setQuickBooksMapping(choice: { incomeAccountId?: string | null; itemId?: string | null }): Promise<QuickBooksMapping>;
  addDriver(input: { name: string; phone: string; pin: string; truck?: string; emails?: string[]; confirmExtraSeat?: boolean }): Promise<Driver>;
  /** HaulBook plan: what you have, what you use, and the plans you can pick. */
  getPlan(): Promise<PlanInfo>;
  /** Stripe Checkout (first subscription) → a URL to open. */
  planCheckout(planKey: string, interval: 'month' | 'year'): Promise<{ url: string }>;
  /** Switch an active subscription to another plan or interval (prorated). */
  planChange(planKey: string, interval: 'month' | 'year'): Promise<PlanView>;
  /** Stripe's billing portal: card, invoices, cancel. */
  planPortal(): Promise<{ url: string }>;
  updateDriver(id: string, patch: Partial<Driver> & { pin?: string }): Promise<Driver>;
  addBroker(input: { name: string; email?: string; mc?: string; termsDays?: number; needsPaperPod?: boolean; autoTrackingLink?: boolean; address?: string; billDirect?: boolean }): Promise<Broker>;
  /** Broker with its FMCSA and credit history, and the credit-check links. */
  brokerDetail(id: string): Promise<BrokerDetail>;
  /** "Check now" with FMCSA (live server only). */
  checkBrokerFmcsa(id: string): Promise<{ check: FmcsaCheck | null; broker: Broker }>;
  /** Record the factor's credit answer. */
  recordBrokerCredit(id: string, input: { status: CreditStatus; source?: string; note?: string }): Promise<Broker>;
  /** The broker's detention terms (null clears them) and "every POD page required". */
  saveBrokerDetentionTerms(id: string, patch: { terms?: DetentionTerms | null; podAllPages?: boolean }): Promise<Broker>;
  /** The detention rule in force on a load and its notices to the broker (with the pre-written email). */
  loadDetention(loadId: string): Promise<LoadDetention>;
  /** Today: "Notify broker" alerts not sent yet. */
  detentionNotices(): Promise<DetentionNotice[]>;
  /** Send the reviewed notice email. Never sent without this. */
  sendDetentionNotice(id: string, email: { to: string[]; subject: string; body: string }): Promise<DetentionNotice>;
  /** Older loads than the snapshot carries (it has the latest 500). */
  loadHistory(offset: number, limit: number, q?: string): Promise<{ total: number; loads: Load[] }>;
  /** Search from any office screen: loads by load number, invoice number, pickup or delivery number, broker or city. Best match first. */
  searchLoads(q: string): Promise<{ q: string; total: number; loads: WorkRow[] }>;
  /** Reports: finished loads in folders (by driver, month, week or broker), each with its count and amount. */
  finishedGroups(by: WorkGroupBy, filter?: WorkFilter): Promise<WorkGroups>;
  /** Reports: finished loads, newest pickup first. */
  finishedLoads(filter: WorkFilter, offset?: number, limit?: number): Promise<{ total: number; rows: WorkRow[] }>;
  /** One load with everything filed on it, however old. */
  loadFile(loadId: string): Promise<LoadFile>;
  officeUsers(): Promise<OfficeUser[]>;
  /** With email on, the server sends an invitation and the password is not used. */
  addOfficeUser(input: { name: string; email: string; password?: string; confirmExtraSeat?: boolean }): Promise<OfficeUser>;
  /** Send the invitation again to a login that has not chosen a password yet. */
  inviteOfficeUser(id: string): Promise<{ ok: boolean; sentTo: string }>;
  updateOfficeUser(id: string, patch: { name?: string; active?: boolean }): Promise<OfficeUser>;
  settlements(from: string, to: string): Promise<{ from: string; to: string; drivers: Settlement[] }>;
  updateBroker(id: string, patch: { name?: string; email?: string; mc?: string; termsDays?: number; needsPaperPod?: boolean; autoTrackingLink?: boolean; address?: string; billDirect?: boolean }): Promise<Broker>;
  /** Email a sent invoice again, to the broker's billing email as it is now. */
  resendInvoice(invoiceId: string, to?: string): Promise<Invoice>;
  // Rate cons by email
  dismissRateConDraft(id: string): Promise<void>;
  /** A revised rate con: attach it to the booked load (default: the load with the same number). */
  attachRateConDraft(id: string, loadId?: string): Promise<void>;
  /** Demo: a sample "emailed rate con". */
  sampleRateConDraft(): Promise<void>;
  rotateInboundAddress(): Promise<void>;
  dismissEmailVerification(id: string): Promise<void>;
  emailStatus(): Promise<EmailStatus>;
  /** Truck miles, empty miles and RPM for a load that isn't saved yet. Cached on the server: safe to call as the rate is typed. */
  quoteMiles(input: MilesQuoteInput): Promise<MileageQuote>;
  /** "Retry miles" on a saved load. */
  retryMiles(loadId: string): Promise<Load>;
  /** Revenue, loaded and empty miles and RPM, grouped by truck, driver or broker (pickups in the range). */
  milesReport(from: string, to: string, group: 'truck' | 'driver' | 'broker'): Promise<MilesReport>;
  /** One row per load and a totals row, for the accountant. */
  milesCsv(from: string, to: string, group: 'truck' | 'driver' | 'broker'): Promise<{ url: string }>;
  // ---- driver settlements (statements). Live server only.
  /** filled: how many of the driver's loads had no pay and got it from the rule just saved. */
  setDriverPay(driverId: string, pay: { payType?: PayType | null; payBasis?: PayBasis | null }): Promise<Driver & { filled?: number }>;
  saveSettlementSettings(patch: Partial<SettlementSettings>): Promise<SettlementSettings>;
  /** Draft (or re-draft) the week's statements. weekStart = YYYY-MM-DD, the first day of the pay week. */
  draftSettlements(weekStart?: string): Promise<SettlementWeek>;
  statement(id: string): Promise<Statement>;
  editStatement(id: string, lines: StatementLine[]): Promise<Statement>;
  approveStatement(id: string): Promise<Statement>;
  voidStatement(id: string): Promise<Statement>;
  adjustStatement(id: string, amount: number, note: string): Promise<Deduction>;
  markStatementsPaid(ids: string[], paid: { paidAt?: string; method: PaidMethod; reference?: string }): Promise<Statement[]>;
  exportSettlements(weekStart: string): Promise<{ count: number; totals: { gross: number; reimbursements: number; deductions: number; net: number }; csvUrl: string; pdfUrl: string }>;
  settlementYear(year: number): Promise<{ year: number; csvUrl: string; rows: { driverName: string; payType?: PayType; statements: number; gross: number; net: number }[] }>;
  statementPdf(id: string, lang: 'en' | 'es'): Promise<string>;
  driverDeductions(driverId: string): Promise<{ deductions: Deduction[]; escrow: Escrow }>;
  addDeduction(driverId: string, d: { kind: DeductionKind; amount?: number; note?: string; recurring?: { perWeek: number; target?: number } }): Promise<Deduction>;
  removeDeduction(id: string): Promise<Deduction>;
  escrowOut(driverId: string, b: { kind: 'return' | 'withdrawal'; amount?: number; note?: string }): Promise<Escrow>;
  /** Saved load board postings still open, newest first (office). */
  savedPostings(): Promise<SavedPosting[]>;
  /** Save a posting. The same board + reference again updates the one saved posting. */
  savePosting(input: NewPosting): Promise<SavedPosting>;
  dismissPosting(id: string): Promise<void>;
  /** "Book it": a pre-filled Book a load draft. Nothing is booked until the load form is saved. */
  bookPosting(id: string): Promise<PostingDraft>;
  // Collections (plan 09)
  /** Unpaid invoices by broker with aging buckets. asOf: a calendar day (YYYY-MM-DD), default today. */
  collections(asOf?: string): Promise<CollectionsView>;
  /** Today's reminder queue. Nothing is emailed until sendReminders. */
  reminders(): Promise<ReminderQueue>;
  sendReminders(ids: string[]): Promise<{ results: { id: string; status: string; error?: string }[] }>;
  skipReminders(ids: string[]): Promise<void>;
  editReminder(id: string, patch: { subject?: string | null; message?: string | null }): Promise<Reminder>;
  setReminderSettings(patch: { auto?: boolean; schedule?: number[] }): Promise<{ auto: boolean; schedule: number[] }>;
  collectionsLog(brokerId?: string): Promise<CollectionsLogItem[]>;
  /** Build a broker statement PDF (open invoices and aging). */
  buildStatement(brokerId: string): Promise<BrokerStatement>;
  /** Email a statement that was built to the broker's billing address. */
  emailStatement(statementId: string): Promise<{ id: string; emailedTo: string[] }>;
  /** Own (and, when shared, network) days-to-pay for every broker. */
  daysToPay(): Promise<Record<string, DaysToPay>>;
  setShareDaysToPay(on: boolean): Promise<void>;

  // ELD / telematics (plan 13)
  eldOverview(): Promise<EldOverview>;
  /** Samsara / Motive: the vendor's own approval page. */
  eldConnectUrl(provider: EldProvider): Promise<string>;
  eldConnectGeotab(input: { database: string; userName: string; password: string; server?: string }): Promise<EldOverview>;
  eldDisconnect(provider: EldProvider, deleteData?: boolean): Promise<EldOverview>;
  eldMatch(input: { vehicles?: { provider: EldProvider; externalId: string; truckId: string | null }[]; drivers?: { provider: EldProvider; externalId: string; driverId: string | null }[] }): Promise<EldOverview>;
  eldSync(): Promise<unknown>;
  /** Today: the truck on each active load, last seen. */
  eldPositions(): Promise<(EldPosition & { loadId: string; loadNumber: string; truckId: string; unit: string })[]>;
  loadEld(loadId: string): Promise<EldLoadView>;
  /** Hours left for matched drivers. error: hours are hidden, assigning still works. */
  eldHours(driverIds: string[]): Promise<{ hours: EldHours[]; error: string | null }>;

  // IFTA (plan 12). Fuel purchases and the quarterly worksheet. HaulBook prepares it; the carrier files it.
  /** Driver: own fuel purchases, trucks to pick from, and whether Fuel is on. */
  driverFuel(): Promise<DriverFuel>;
  /** A receipt scan or typed fill. Retries with the same key return the first purchase. */
  addFuel(entry: FuelEntry, receipt: DocPage[], ocrText?: string, idempotencyKey?: string): Promise<FuelPurchase>;
  /** Fields read from a receipt's text, for the driver to confirm. */
  /** Fuel receipt: the phone's text read on the server. With pages, the AI reads the photo for anything the text missed. */
  readReceipt(ocrText: string, pages?: DocPage[]): Promise<ReceiptFields>;
  /** Read a lumper / scale / fuel / other receipt photo right after it's taken (stored on the server). */
  readTicket(kind: TicketKind, pages: DocPage[], ocrText?: string): Promise<ReceiptRead>;
  fuelList(quarter?: string, status?: 'new' | 'confirmed' | 'rejected'): Promise<FuelPurchase[]>;
  reviewFuel(id: string, patch: Partial<FuelEntry> & { status?: 'new' | 'confirmed' | 'rejected'; taxPaid?: boolean }): Promise<FuelPurchase>;
  deleteFuel(id: string): Promise<void>;
  importFuelCsv(input: { csv: string; provider?: string; preview?: boolean; mapping?: Record<string, string> }): Promise<FuelImportResult>;
  iftaOverview(): Promise<IftaOverview>;
  iftaQuarter(quarter: string): Promise<IftaQuarter>;
  iftaTripSheets(quarter: string): Promise<IftaTripSheet[]>;
  addTripSheet(input: IftaTripSheetInput): Promise<void>;
  deleteTripSheet(id: string): Promise<void>;
  addIftaAdjustment(quarter: string, input: { truckId: string; jurisdiction: string; miles: number; note: string }): Promise<void>;
  deleteIftaAdjustment(id: string): Promise<void>;
  uploadIftaRates(quarter: string, csv: string, save: boolean, note?: string): Promise<IftaRatesPreview>;
  lockIfta(quarter: string): Promise<IftaQuarter>;
  unlockIfta(quarter: string): Promise<IftaQuarter>;
  markIftaFiled(quarter: string, input: { filedAt?: string; amountPaid?: number; confirmation?: string }): Promise<IftaQuarter>;
  iftaDownload(quarter: string, kind: 'csv' | 'pdf' | 'pack'): Promise<{ url: string }>;

  // Fuel cards (plan 16). Cards linked to drivers, statement import (preview, then confirm), AtoB live feed.
  fuelCards(): Promise<FuelCardsView>;
  addFuelCard(input: { provider: CardProvider; last4: string; driverId?: string | null; deductFromPay?: boolean; nickname?: string }): Promise<FuelCardLink>;
  updateFuelCard(id: string, patch: { driverId?: string | null; deductFromPay?: boolean; nickname?: string; active?: boolean }): Promise<FuelCardLink>;
  /** Reads the statement and shows what would happen; nothing is saved until confirmStatement. */
  previewStatement(input: { csv: string; provider: CardProvider; filename?: string; mapping?: Record<string, string> }): Promise<FuelStatementPreview>;
  confirmStatement(batchId: string): Promise<FuelStatementImport>;
  statementImports(): Promise<FuelStatementImport[]>;
  deleteStatementImport(batchId: string): Promise<void>;
  cardPurchases(filter?: { driverId?: string; loadId?: string; from?: string; to?: string }): Promise<CardPurchase[]>;
  /** A card purchase billed to the broker as a fuel extra (not paid to the driver). */
  billCardPurchase(id: string, loadId?: string): Promise<Accessorial>;
  loadFuel(loadId: string): Promise<LoadFuel>;
  /** Card purchases that look like the same fill as a driver's fuel extra. */
  extraFuelCardMatches(accessorialId: string): Promise<{ matches: CardPurchase[]; warning?: string }>;
  connectFuelFeed(provider: 'atob', accountId: string): Promise<FuelCardFeed>;
  disconnectFuelFeed(provider: 'atob'): Promise<void>;
  /** Driver: own card fuel taken off pay (company drivers: none). */
  myCardFuel(): Promise<MyCardFuel[]>;
  // ---- Books (plan 17): the company's own ledger (office, when booksBeta is on). Amounts in cents.
  booksStatus(): Promise<BooksStatus>;
  booksAccounts(): Promise<BooksAccount[]>;
  booksAddAccount(a: { code: string; name: string; type: BooksAccountType }): Promise<{ id: string }>;
  booksProfitLoss(q: { from?: string; to?: string; by?: BooksProfitBy; basis?: BooksBasis }): Promise<BooksProfitLoss>;
  booksBalanceSheet(q: { to?: string; basis?: BooksBasis }): Promise<BooksBalanceSheet>;
  booksTrialBalance(q: { to?: string; basis?: BooksBasis }): Promise<BooksTrialBalance>;
  booksLedger(q: { from?: string; to?: string; accountId?: string }): Promise<BooksLedger>;
  booksChecks(): Promise<BooksChecks>;
  booksEntry(id: string): Promise<BooksEntry>;
  booksJournal(j: { date: string; description: string; lines: BooksJournalLine[] }): Promise<{ id: string }>;
  booksReverse(id: string): Promise<{ id: string }>;
  booksClose(through: string): Promise<{ closedThrough: string }>;
  booksAddRegister(a: { code: string; name: string; register: 'bank' | 'card' }): Promise<{ id: string }>;
  // Books phase 2a: expenses, bank and card import, review, rules, reconciliation.
  booksExpenses(q: { from?: string; to?: string }): Promise<BooksExpense[]>;
  booksAddExpense(x: BooksExpenseIn): Promise<{ id: string }>;
  booksVoidExpense(id: string): Promise<void>;
  booksRegisters(): Promise<BooksRegister[]>;
  booksPreviewImport(f: BooksImportFile): Promise<BooksImportPreview>;
  booksImport(f: BooksImportFile): Promise<{ importId: string; newRows: number; duplicateRows: number }>;
  booksBankLines(accountId: string, state?: string): Promise<BooksBankLine[]>;
  booksMatch(bankLineId: string, lineIds: string[]): Promise<void>;
  booksAddBankLine(bankLineId: string, a: { categoryAccountId: string; truckId?: string; memo?: string }): Promise<void>;
  booksExclude(bankLineId: string, on: boolean): Promise<void>;
  booksUndoBankLine(bankLineId: string): Promise<void>;
  booksApplyRules(accountId: string): Promise<{ added: number; left: number }>;
  booksRules(): Promise<BooksRule[]>;
  booksAddRule(r: { phrase: string; direction: 'in' | 'out' | 'either'; categoryAccountId: string; accountId?: string; truckId?: string }): Promise<{ id: string }>;
  booksDeleteRule(id: string): Promise<void>;
  booksReconcileView(accountId: string, date: string): Promise<BooksReconcileView>;
  booksReconcile(accountId: string, r: { statementDate: string; endingCents: number; lineIds: string[] }): Promise<{ id: string }>;
  booksReconciliations(accountId: string): Promise<BooksReconciliation[]>;
  booksReopen(id: string): Promise<void>;
  // Books phase 2b: bills and A/P, receivables corrections, driver advances and escrow.
  booksVendors(): Promise<BooksVendor[]>;
  booksUpdateVendor(id: string, v: { name?: string; termsDays?: number | null }): Promise<void>;
  booksBills(status?: 'open' | 'paid' | 'void' | 'all'): Promise<BooksBill[]>;
  booksAddBill(b: BooksBillIn): Promise<{ id: string; dueDate: string }>;
  booksVoidBill(id: string): Promise<void>;
  booksBillPayments(): Promise<BooksBillPayment[]>;
  booksPayBills(p: BooksPaymentIn): Promise<{ id: string }>;
  booksVoidBillPayment(id: string): Promise<void>;
  booksApAging(asOf?: string): Promise<BooksApAging>;
  booksReceivables(): Promise<BooksReceivable[]>;
  booksAdjustInvoice(invoiceId: string, a: BooksAdjustmentIn): Promise<{ id: string; openCents: number }>;
  booksVoidAdjustment(id: string): Promise<void>;
  booksDrivers(): Promise<BooksDriverMoney[]>;
  booksGiveAdvance(a: BooksAdvanceIn): Promise<{ id: string }>;
  booksUpdateAdvance(id: string, a: { accountId?: string; date?: string }): Promise<void>;
  booksPayBillFromBank(bankLineId: string, billId: string): Promise<void>;
  booksBankLineAdvance(bankLineId: string, a: { driverId: string; note?: string }): Promise<void>;
  booksUpdateVendor1099(id: string, v: { is1099?: boolean; w9OnFile?: boolean }): Promise<void>;
  // Books phase 3: fixed assets, equipment loans, HVUT, 1099 totals, tax worksheet.
  booksAssets(scheduleFor?: string): Promise<BooksAsset[]>;
  booksAddAsset(a: BooksAssetIn): Promise<{ id: string; loanId: string | null }>;
  booksUpdateAsset(id: string, a: { name?: string; truckId?: string | null; method?: string; lifeMonths?: number; salvage?: number }): Promise<void>;
  booksDisposeAsset(id: string, d: { date: string; proceeds?: number; fundingAccountId?: string }): Promise<{ gainCents: number }>;
  booksUndoDisposal(id: string): Promise<void>;
  booksVoidAsset(id: string): Promise<void>;
  booksLoans(): Promise<BooksLoan[]>;
  booksAddLoan(l: BooksLoanIn): Promise<{ id: string }>;
  booksPayLoan(id: string, p: { date: string; amount?: number; fundingAccountId: string }): Promise<{ interestCents: number; principalCents: number }>;
  booksVoidLoanPayment(id: string): Promise<void>;
  booksVoidLoan(id: string): Promise<void>;
  booksPayLoanFromBank(bankLineId: string, loanId: string): Promise<void>;
  booksHvut(periodYear?: number): Promise<BooksHvut>;
  booksRecordHvut(h: BooksHvutIn): Promise<{ id: string; totalCents: number }>;
  booksVoidHvut(id: string): Promise<void>;
  books1099(year: number, threshold?: number): Promise<Books1099>;
  books1099Csv(year: number, threshold?: number): Promise<string>;
  booksTaxWorksheet(q: { form: BooksTaxForm; year: number; basis: BooksBasis }): Promise<BooksTaxWorksheet>;
  booksMapTaxLine(m: { form: BooksTaxForm; accountId: string; line?: string | null }): Promise<void>;
  // Books phase 4: payroll for office staff, the QuickBooks cutover, month close and the accountant export.
  booksPayroll(year?: number): Promise<BooksPayroll>;
  booksAddEmployee(e: { name: string; title?: string }): Promise<{ id: string }>;
  booksUpdateEmployee(id: string, e: { name?: string; title?: string; active?: boolean }): Promise<void>;
  booksRecordRun(r: BooksRunIn): Promise<{ id: string }>;
  booksVoidRun(id: string): Promise<void>;
  booksRecordRemittance(r: { date: string; fundingAccountId: string; taxes?: number; deductions?: number; memo?: string }): Promise<{ id: string }>;
  booksVoidRemittance(id: string): Promise<void>;
  booksCutoverPreview(b: { source: 'quickbooks' | 'file'; date: string; file?: string; text?: string }): Promise<BooksCutoverPreview>;
  booksCutover(b: { source: 'quickbooks' | 'file'; date: string; closeBooks?: boolean; rows: { key: string; name: string; qboCents: number; target: string; newType?: string }[]; bills?: { vendor: string; number?: string; date?: string; dueDate?: string; balanceCents: number }[] }): Promise<{ id: string; posted: number; plugCents: number; bills: number }>;
  booksCutovers(): Promise<BooksCutover[]>;
  booksUndoCutover(id: string): Promise<void>;
  booksMonth(period: string): Promise<BooksMonth>;
  booksCloseMonth(period: string): Promise<{ closedThrough: string; warnings: string[] }>;
  booksMonthCloses(): Promise<BooksMonthClose[]>;
  booksExport(from: string, to: string): Promise<Uint8Array>;
}

const booksLiveOnly = async (): Promise<never> => {
  throw new Error('Books needs the live server. This is the offline demo.');
};

const statementsLiveOnly = async (): Promise<never> => {
  throw new Error('Driver statements need the live server. This is the offline demo.');
};
/** Offline demo: credit history kept in memory. */
const offlineBrokerEvents: (BrokerEvent & { brokerId: string })[] = [];

// ---------------------------------------------------------------------------
// Offline mock

const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

const fresh = (): Snapshot & { officeUsers: OfficeUser[] } =>
  clone({
    officeUsers: [{ id: 'u_office', name: 'Dispatch (demo)', email: 'office@demo.haulbook', active: true }],
    loads: seed.loads,
    documents: seed.documents,
    accessorials: seed.accessorials,
    invoices: seed.invoices,
    drivers: seed.drivers,
    brokers: seed.brokers,
    settings: seed.settings,
    paperworkRequests: [] as PaperworkRequest[],
    rateConDrafts: [sampleDraft()],
    emailVerifications: [] as EmailVerification[],
  });

/** Offline demo: one rate con "emailed" by a broker, ready to book. */
function sampleDraft(): RateConDraft {
  const day = (n: number, h: number) => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    d.setHours(h, 0, 0, 0);
    return d.toISOString();
  };
  return {
    id: uid('rcd'), createdAt: new Date().toISOString(), fromAddr: 'dispatch@bluewater.example', subject: 'Rate confirmation BW-11088', knownSender: true,
    fileName: 'RateCon_BW-11088.pdf', source: 'sample', lowConfidence: ['pickupNumber', 'deliveryAt'], pages: [{ uri: 'sample:ratecon' }],
    fields: { loadNumber: 'BW-11088', pickupNumber: 'PU 55377', brokerId: 'b2', brokerName: 'Bluewater Logistics', pickupCity: 'Little Rock, AR', pickupAt: day(2, 8), deliveryCity: 'Louisville, KY', deliveryAt: day(3, 10), rate: 3500, miles: 512, commodity: 'Canned goods', weightLbs: 41000 },
  };
}

let db = fresh();
let postings: SavedPosting[] = [];
let invoiceSeq = 1042;

function must<T>(x: T | undefined, what: string): T {
  if (!x) throw new Error(`${what} not found`);
  return x;
}

/** Read reference numbers off OCR text and find the load they belong to (same idea as the server). */
function matchLoadOffline(text: string) {
  const t = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return db.loads.find((l) => {
    const ln = l.loadNumber.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const pu = l.pickupNumber.replace(/\D/g, '');
    return (ln.length >= 4 && t.includes(ln)) || (pu.length >= 4 && t.includes(pu));
  });
}

function makeDoc(loadId: string | undefined, type: DocType, pages: DocPage[], by: Role, ocrText?: string): LoadDocument {
  const text = ocrText ?? '';
  return {
    id: uid('doc'), loadId, type, pages, uploadedBy: by, uploadedAt: new Date().toISOString(),
    check: type === 'pod' ? { legible: true, signed: true } : undefined,
    ocrText: text || undefined,
    fields: { textChars: text.replace(/\s/g, '').length, dates: [], hasSignatureLine: /RECEIVED BY|SIGNATURE/i.test(text), mentionsLoad: loadId ? !!matchLoadOffline(text) : undefined },
    reviewStatus: 'new',
    matchedBy: loadId ? (by === 'office' ? 'office' : 'driver') : undefined,
  };
}

const liveOnly = (): Promise<never> => Promise.reject(new Error('This needs the live server. This is the offline demo.'));

export const mockApi: HaulbookApi = {
  kind: 'offline',
  async snapshot() {
    await wait(150);
    return clone(db);
  },

  async createLoad(input, rateCon) {
    await wait();
    const { allowDuplicate, draftId, postingId, ...fields } = input;
    if (draftId) db.rateConDrafts = (db.rateConDrafts ?? []).filter((d) => d.id !== draftId);
    if (!allowDuplicate && db.loads.some((l) => l.loadNumber.toLowerCase() === fields.loadNumber.trim().toLowerCase()))
      throw Object.assign(new Error(`Load #${fields.loadNumber} is already booked. Book it again only if the broker reused the number.`), { status: 409, data: { duplicate: true } });
    if (new Date(fields.deliveryAt) < new Date(fields.pickupAt)) throw new Error('Delivery is before pickup. Check the dates.');
    const load: Load = { ...fields, id: uid('l'), status: 'booked' };
    db.loads.unshift(load);
    const posting = postingId ? postings.find((p) => p.id === postingId) : undefined;
    if (posting) posting.loadId = load.id;
    if (rateCon?.length) db.documents.push({ ...makeDoc(load.id, 'rate_con', rateCon, 'office'), reviewStatus: 'accepted' });
    return clone(load);
  },

  async updateLoad(id, patch) {
    await wait();
    const load = must(db.loads.find((l) => l.id === id), 'Load');
    Object.assign(load, patch);
    return clone(load);
  },

  async dispatchBoard(from, days) {
    await wait();
    return buildBoard(db, from, days);
  },
  async dispatchMove(loadId, move) {
    await wait();
    const load = must(db.loads.find((l) => l.id === loadId), 'Load');
    const { confirmOverlap: _c, ...patch } = move;
    if (('driverId' in patch || 'coDriverId' in patch) && LOCKED.has(load.status)) throw new Error(`This load is ${load.status}. Its driver can't change.`);
    for (const k of ['driverId', 'coDriverId'] as const) if (patch[k] === '') (patch as Record<string, unknown>)[k] = undefined;
    Object.assign(load, patch);
    return clone(load);
  },

  async addDocument(loadId, type, pages, by, ocrText, _key, esign) {
    await wait(600);
    if ((type === 'pod' || type === 'rate_con') && !esign?.refused) db.documents = db.documents.filter((d) => !(d.loadId === loadId && d.type === type));
    const doc = makeDoc(loadId, type, pages, by, ocrText);
    // Offline demo: the e-sign summary is kept; the stamped document and certificate need the live server.
    if (esign) {
      doc.check = { legible: true, signed: !esign.refused, by: 'esign', note: esign.refused ? `Receiver refused to sign: ${esign.refused.reason}` : undefined };
      doc.esign = { signerName: esign.signerName, signerRole: type === 'bol' ? 'shipper' : 'receiver', ...(esign.bol ? { bol: esign.bol } : {}), signedAt: esign.signedAt, receivedAt: new Date().toISOString(), consentLang: esign.consentLang, gps: esign.gps, exceptions: esign.exceptions, refused: esign.refused, receipt: !!esign.receipt, flags: esign.gps ? [] : ['no_gps'], handedBy: 'driver' };
      if (!pages.length) doc.pages = [{ uri: 'sample:pod' }];
    }
    db.documents.push(doc);
    return clone(doc);
  },

  async uploadScan(type, pages, by, ocrText) {
    await wait(600);
    const match = ocrText ? matchLoadOffline(ocrText) : undefined;
    const doc = { ...makeDoc(match?.id, type, pages, by, ocrText), matchedBy: match ? ('ocr' as const) : undefined };
    db.documents.push(doc);
    return clone(doc);
  },

  esignRecord: () => liveOnly(),
  listTrucks: async () => [],
  updateTruck: () => liveOnly(),
  truckMatch: () => liveOnly(),
  truckMatchQuote: () => liveOnly(),
  truckMatchBoard: () => liveOnly(),
  suggestAssignments: () => liveOnly(),
  applySuggestions: () => liveOnly(),

  async reviewDocument(id, r) {
    await wait();
    const doc = must(db.documents.find((d) => d.id === id), 'Document');
    if (r.loadId !== undefined) {
      doc.loadId = r.loadId ?? undefined;
      doc.matchedBy = 'office';
    }
    if (r.type) doc.type = r.type;
    if (r.reviewStatus) {
      doc.reviewStatus = r.reviewStatus;
      doc.reviewedAt = new Date().toISOString();
    }
    if (r.reviewNote !== undefined) doc.reviewNote = r.reviewNote;
    if (doc.loadId && (doc.type === 'pod' || doc.type === 'rate_con') && (r.loadId || r.type || r.reviewStatus === 'accepted'))
      db.documents = db.documents.filter((d) => d.id === doc.id || !(d.loadId === doc.loadId && d.type === doc.type));
    return clone(doc);
  },

  async reportAccessorial(report) {
    await wait(400);
    const a = priceFromRule({ ...report, id: uid('a'), reportedAt: new Date().toISOString() }, db.settings.rules[report.type]);
    db.accessorials.push(a);
    return clone(a);
  },

  // Offline demo: no GPS. Stops come from the load; the buttons stay hidden (gps off).
  async loadStops(loadId) {
    const l = must(db.loads.find((x) => x.id === loadId), 'Load');
    const place = (stopKey: string, label: string, city: string) => ({ stopKey, label, city, lat: null, lng: null, radiusM: 300 });
    return {
      gps: { on: false, reason: 'GPS arrival times need the live server.', freeHours: db.settings.rules.detention.freeHours ?? 2 },
      stops: [place('pickup', 'Pickup', l.pickupCity), ...(l.stops ?? []).map((s, i) => place(`s${i}`, s.type === 'pickup' ? 'Extra pickup' : 'Extra drop', s.city)), place('delivery', 'Delivery', l.deliveryCity)],
      visits: [],
      detention: [],
    };
  },
  updateFacility: () => liveOnly(),
  // Offline demo: no location, so no tracking links.
  whereIsTruck: () => liveOnly(),
  createTrackingLink: () => liveOnly(),
  revokeTrackingLink: () => liveOnly(),
  trackingLinkSent: async () => undefined,
  async reviewAccessorial(id, patch) {
    await wait();
    const a = must(db.accessorials.find((x) => x.id === id), 'Accessorial');
    Object.assign(a, patch);
    return clone(a);
  },

  async draftInvoice(loadId) {
    await wait();
    const load = must(db.loads.find((l) => l.id === loadId), 'Load');
    const lines = buildInvoiceLines(load, db.accessorials);
    let inv = db.invoices.find((i) => i.loadId === loadId && i.status === 'draft');
    if (!inv) {
      inv = { id: uid('i'), number: `INV-${invoiceSeq++}`, loadId, lines, total: sumLines(lines), status: 'draft', quickbooks: 'not_connected' };
      db.invoices.push(inv);
    } else {
      inv.lines = lines;
      inv.total = sumLines(lines);
    }
    load.invoiceId = inv.id;
    return clone(inv);
  },

  async sendPackets(loadIds, method) {
    await wait(900);
    const out: Invoice[] = [];
    for (const id of loadIds) {
      const inv = await mockApi.draftInvoice(id);
      const stored = must(db.invoices.find((i) => i.id === inv.id), 'Invoice');
      Object.assign(stored, { status: 'sent', sentAt: new Date().toISOString(), sentVia: method, quickbooks: 'not_connected' });
      must(db.loads.find((l) => l.id === id), 'Load').status = 'invoiced';
      out.push(clone(stored));
    }
    return out;
  },

  async exportPackets(loadIds) {
    await wait(900);
    const invoices: Invoice[] = [];
    for (const id of loadIds) {
      let inv = db.invoices.find((i) => i.loadId === id && i.status === 'exported');
      if (!inv) {
        const draft = await mockApi.draftInvoice(id);
        inv = must(db.invoices.find((i) => i.id === draft.id), 'Invoice');
      }
      Object.assign(inv, { status: 'exported', exportedAt: inv.exportedAt ?? new Date().toISOString() });
      must(db.loads.find((l) => l.id === id), 'Load').status = 'invoiced';
      invoices.push(clone(inv));
    }
    // Offline demo: no server to build the merged PDF.
    return { id: uid('exp'), count: invoices.length, total: invoices.reduce((t, i) => t + i.total, 0), pdfUrl: '', csvUrl: '', invoices };
  },

  async markSubmitted(invoiceIds, reference) {
    await wait();
    const out: Invoice[] = [];
    for (const inv of db.invoices.filter((i) => invoiceIds.includes(i.id) && i.status === 'exported')) {
      Object.assign(inv, { status: 'sent', sentAt: new Date().toISOString(), sentVia: 'upload', submissionRef: reference || undefined });
      out.push(clone(inv));
    }
    if (!out.length) throw new Error('None of those invoices are waiting to be submitted.');
    return out;
  },

  async markFunded(invoiceId, amount, split) {
    await wait();
    const inv = must(db.invoices.find((i) => i.id === invoiceId), 'Invoice');
    if (inv.status !== 'sent' && inv.status !== 'paid') throw new Error('Record the submission first.');
    Object.assign(inv, { fundedAt: new Date().toISOString(), fundedAmount: amount ?? inv.total, fundedFee: split?.fee, reserveAmount: split?.reserve });
    return clone(inv);
  },

  async voidInvoice(invoiceId, reason) {
    await wait();
    const inv = must(db.invoices.find((i) => i.id === invoiceId), 'Invoice');
    if (inv.status === 'paid' || inv.fundedAt) throw new Error('Money has already moved on this invoice.');
    Object.assign(inv, { status: 'void', voidedAt: new Date().toISOString(), voidReason: reason });
    const load = db.loads.find((l) => l.id === inv.loadId);
    if (load) load.status = 'delivered';
    return clone(inv);
  },

  async syncQuickBooks() {
    throw new Error('QuickBooks needs the live server. Offline demo only.');
  },

  async requestPaperwork(loadId, types, note) {
    await wait();
    const load = must(db.loads.find((l) => l.id === loadId), 'Load');
    if (!load.driverId) throw new Error('Assign a driver to this load first.');
    db.paperworkRequests = (db.paperworkRequests ?? []).filter((r) => r.loadId !== loadId);
    const r: PaperworkRequest = { id: uid('pr'), loadId, driverId: load.driverId, types, note, createdAt: new Date().toISOString() };
    db.paperworkRequests.push(r);
    return clone(r);
  },

  async closePaperworkRequest(id) {
    db.paperworkRequests = (db.paperworkRequests ?? []).filter((r) => r.id !== id);
  },

  async markPaid(invoiceId, amount, note) {
    await wait();
    const inv = must(db.invoices.find((i) => i.id === invoiceId), 'Invoice');
    if (inv.status === 'draft') throw new Error('This invoice was never sent. Send it before marking it paid.');
    inv.status = 'paid';
    inv.paidAt = new Date().toISOString();
    inv.amountPaid = amount ?? inv.total;
    inv.paymentNote = note;
    const load = db.loads.find((l) => l.id === inv.loadId);
    if (load) load.status = 'paid';
    return clone(inv);
  },

  async unmarkPaid(invoiceId) {
    await wait();
    const inv = must(db.invoices.find((i) => i.id === invoiceId), 'Invoice');
    if (inv.status !== 'paid') throw new Error('This invoice is not marked paid.');
    inv.status = 'sent';
    inv.paidAt = undefined;
    inv.amountPaid = undefined;
    inv.paymentNote = undefined;
    const load = db.loads.find((l) => l.id === inv.loadId);
    if (load && load.status === 'paid') load.status = 'invoiced';
    return clone(inv);
  },

  async packetUrl() {
    return null;
  },

  async extractRateCon() {
    await wait(1400);
    const day = (n: number, h: number) => {
      const d = new Date();
      d.setDate(d.getDate() + n);
      d.setHours(h, 0, 0, 0);
      return d.toISOString();
    };
    return {
      fields: {
        loadNumber: 'BW-11088', pickupNumber: 'PU 55377', brokerId: 'b2', brokerName: 'Bluewater Logistics',
        pickupCity: 'Little Rock, AR', pickupAt: day(2, 8), deliveryCity: 'Louisville, KY', deliveryAt: day(3, 10),
        rate: 3500, miles: 512, commodity: 'Canned goods', weightLbs: 41000,
      },
      lowConfidence: ['pickupNumber', 'deliveryAt'],
    };
  },

  async updateSettings(patch) {
    await wait();
    Object.assign(db.settings, patch);
    return clone(db.settings);
  },

  async saveFactorFtp() {
    await wait();
    db.settings.integrations.factorFtp = true;
    return clone(db.settings);
  },

  async quickBooksConnectUrl() {
    throw new Error('QuickBooks connects on the live server, not in the offline demo.');
  },

  async disconnectQuickBooks() {
    throw new Error('QuickBooks needs the live server. Offline demo only.');
  },

  async quickBooksMapping() {
    throw new Error('QuickBooks needs the live server. Offline demo only.');
  },

  async setQuickBooksMapping() {
    throw new Error('QuickBooks needs the live server. Offline demo only.');
  },

  async addDriver(input) {
    await wait();
    const d: Driver = { id: uid('d'), name: input.name, phone: input.phone, truck: input.truck ?? '', active: true, emails: input.emails };
    db.drivers.push(d);
    return clone(d);
  },

  async updateDriver(id, patch) {
    await wait();
    const d = must(db.drivers.find((x) => x.id === id), 'Driver');
    const { pin: _pin, ...rest } = patch;
    Object.assign(d, rest);
    return clone(d);
  },

  async addBroker(input) {
    await wait();
    const b: Broker = { id: uid('b'), name: input.name, email: input.email ?? '', mc: input.mc ?? '', termsDays: input.termsDays ?? 30, creditStatus: 'unknown', creditNudge: 'unknown', needsPaperPod: input.needsPaperPod };
    db.brokers.push(b);
    return clone(b);
  },

  async brokerDetail(id) {
    await wait();
    const b = must(db.brokers.find((x) => x.id === id), 'Broker');
    return { broker: clone(b), events: clone(offlineBrokerEvents.filter((e) => e.brokerId === id)), links: { factorName: db.settings.factorName, highway: 'https://highway.com/highway-for-carriers' } };
  },

  async checkBrokerFmcsa() {
    throw new Error('FMCSA checks need the live server. This is the offline demo.');
  },

  async saveBrokerDetentionTerms(id, patch) {
    await wait();
    const b = must(db.brokers.find((x) => x.id === id), 'Broker');
    if ('terms' in patch) b.detentionTerms = patch.terms ?? null;
    if (patch.podAllPages !== undefined) b.podAllPages = patch.podAllPages;
    return clone(b);
  },

  // Offline demo: the terms are shown, but there are no arrivals to notify about and no email.
  async loadDetention(loadId) {
    const l = must(db.loads.find((x) => x.id === loadId), 'Load');
    const b = db.brokers.find((x) => x.id === l.brokerId);
    const d = db.settings.rules.detention;
    const t = b?.detentionTerms ?? null;
    return {
      rule: { source: t ? 'broker' : 'company', freeHours: t?.freeHours ?? d.freeHours ?? 2, rate: t?.rate ?? d.customerRate, driverRate: d.driverRate, incrementMinutes: t?.incrementMinutes ?? 15, maxAmount: t?.maxAmount ?? null, brokerName: b?.name ?? null },
      terms: t, termsLine: null, email: false, notices: [],
    };
  },
  detentionNotices: async () => [],
  sendDetentionNotice: () => liveOnly(),

  async recordBrokerCredit(id, input) {
    await wait();
    const b = must(db.brokers.find((x) => x.id === id), 'Broker');
    const prev = b.creditStatus;
    Object.assign(b, { creditStatus: input.status, creditSource: input.source || db.settings.factorName, creditNote: input.note || undefined, creditCheckedAt: new Date().toISOString(), creditBy: 'You' });
    b.creditNudge = input.status === 'approved' ? undefined : input.status;
    offlineBrokerEvents.unshift({ id: uid('be'), brokerId: id, kind: 'credit', status: input.status, prevStatus: prev, detail: { source: b.creditSource, note: b.creditNote }, by: 'You', at: b.creditCheckedAt! });
    return clone(b);
  },

  async loadHistory(offset, limit, q) {
    await wait();
    const all = db.loads.filter((l) => !q || `${l.loadNumber} ${l.pickupCity} ${l.deliveryCity}`.toLowerCase().includes(q.toLowerCase()));
    return { total: all.length, loads: clone(all.slice(offset, offset + limit)) };
  },

  async searchLoads(q) {
    await wait(120);
    return clone(searchLocal(db, q));
  },
  async finishedGroups(by, filter) {
    await wait(120);
    return clone(finishedGroupsLocal(db, by, filter));
  },
  async finishedLoads(filter, offset, limit) {
    await wait(120);
    return clone(finishedRowsLocal(db, filter, offset, limit));
  },
  async loadFile(loadId) {
    await wait(120);
    return clone(must(loadFileLocal(db, loadId) ?? undefined, 'Load'));
  },

  async officeUsers() {
    return clone(db.officeUsers);
  },

  async getPlan() {
    throw new Error('Plans and billing need the live server. This is the offline demo.');
  },
  async planCheckout() {
    throw new Error('Plans and billing need the live server.');
  },
  async planChange() {
    throw new Error('Plans and billing need the live server.');
  },
  async planPortal() {
    throw new Error('Plans and billing need the live server.');
  },

  async addOfficeUser(input) {
    await wait();
    if (db.officeUsers.some((u) => u.email === input.email.toLowerCase())) throw new Error('That email already has an account.');
    const u: OfficeUser = { id: uid('u'), name: input.name, email: input.email.toLowerCase(), active: true };
    db.officeUsers.push(u);
    return clone(u);
  },

  async inviteOfficeUser() {
    return liveOnly();
  },

  async updateOfficeUser(id, patch) {
    const u = must(db.officeUsers.find((x) => x.id === id), 'User');
    Object.assign(u, patch);
    return clone(u);
  },

  async settlements(from, to) {
    await wait();
    const inRange = (iso?: string) => !!iso && iso >= from && iso < to;
    const drivers: Settlement[] = [];
    for (const d of db.drivers) {
      const loads = db.loads.filter((l) => l.driverId === d.id && inRange(l.deliveredAt));
      if (!loads.length) continue;
      const items = loads.map((l) => ({
        loadId: l.id, loadNumber: l.loadNumber, deliveredAt: l.deliveredAt!, route: `${l.pickupCity} → ${l.deliveryCity}`, pay: l.driverPay ?? 0,
        extras: db.accessorials.filter((a) => a.loadId === l.id && a.status === 'approved' && a.payDriver).reduce((t, a) => t + a.quantity * a.driverRate, 0),
      }));
      const linePay = items.reduce((t, i) => t + i.pay, 0), extrasPay = items.reduce((t, i) => t + i.extras, 0);
      const loadedMiles = loads.reduce((t, l) => t + (l.miles ?? 0), 0), emptyMiles = loads.reduce((t, l) => t + (l.deadheadMiles ?? 0), 0);
      drivers.push({ driverId: d.id, name: d.name, loads: loads.length, linePay, extrasPay, total: linePay + extrasPay, loadedMiles, emptyMiles, items: items.map((i, n) => ({ ...i, miles: loads[n].miles ?? null, emptyMiles: loads[n].deadheadMiles ?? null })) });
    }
    return { from, to, drivers };
  },

  async updateBroker(id: string, patch: Partial<Broker>) {
    await wait();
    const b = must(db.brokers.find((x) => x.id === id), 'Broker');
    Object.assign(b, patch, patch.email !== undefined ? { emailBouncedAt: undefined } : {});
    return clone(b);
  },
  resendInvoice: () => liveOnly(),
  async dismissRateConDraft(id: string) {
    db.rateConDrafts = (db.rateConDrafts ?? []).filter((d) => d.id !== id);
  },
  async attachRateConDraft(id: string, loadId?: string) {
    const d = must((db.rateConDrafts ?? []).find((x) => x.id === id), 'Draft');
    const target = loadId ?? d.duplicateOf?.loadId;
    if (!target) throw new Error('Pick the load to attach it to.');
    db.documents = db.documents.filter((x) => !(x.loadId === target && x.type === 'rate_con'));
    db.documents.push({ ...makeDoc(target, 'rate_con', d.pages, 'office'), reviewStatus: 'accepted' });
    db.rateConDrafts = (db.rateConDrafts ?? []).filter((x) => x.id !== id);
  },
  async sampleRateConDraft() {
    db.rateConDrafts = [sampleDraft(), ...(db.rateConDrafts ?? [])];
  },
  rotateInboundAddress: () => liveOnly(),
  async dismissEmailVerification(id: string) {
    db.emailVerifications = (db.emailVerifications ?? []).filter((v) => v.id !== id);
  },
  emailStatus: () => liveOnly(),
  // Offline demo: no map service. Miles are what was typed or read off the rate con.
  async quoteMiles(input) {
    const miles = input.miles && input.miles > 0 ? Math.round(input.miles) : null;
    return {
      configured: false, autoMiles: false, routedMiles: null, deadheadMiles: null, deadheadFrom: null, deadheadNote: null,
      miles, milesSource: miles ? (input.milesSource ?? 'typed') : null, rpm: rpm({ rate: input.rate ?? 0, miles }), warnings: [], retry: false,
    };
  },
  async retryMiles() {
    throw new Error('Truck miles need the live server. Type the miles in the offline demo.');
  },
  async milesReport(from, to, group) {
    await wait();
    return milesReportLocal(db.loads, db.accessorials, { drivers: db.drivers, brokers: db.brokers, trucks: db.trucks ?? [] }, from, to, group);
  },
  async milesCsv() {
    throw new Error('The CSV download needs the live server.');
  },
  setDriverPay: statementsLiveOnly,
  saveSettlementSettings: statementsLiveOnly,
  draftSettlements: statementsLiveOnly,
  statement: statementsLiveOnly,
  editStatement: statementsLiveOnly,
  approveStatement: statementsLiveOnly,
  voidStatement: statementsLiveOnly,
  adjustStatement: statementsLiveOnly,
  markStatementsPaid: statementsLiveOnly,
  exportSettlements: statementsLiveOnly,
  settlementYear: statementsLiveOnly,
  statementPdf: statementsLiveOnly,
  driverDeductions: statementsLiveOnly,
  addDeduction: statementsLiveOnly,
  removeDeduction: statementsLiveOnly,
  escrowOut: statementsLiveOnly,
  // Saved postings, in memory: same rules as the server (one per board + reference, 5 days, dismiss).
  async savedPostings() {
    const since = Date.now() - 5 * 864e5;
    return clone(postings.filter((p) => !p.loadId && !(p as { dismissed?: boolean }).dismissed && Date.parse(p.savedAt) > since).sort((a, b) => b.savedAt.localeCompare(a.savedAt)));
  },
  async savePosting(input) {
    await wait();
    const ref = input.ref.trim(), origin = input.origin.trim(), destination = input.destination.trim();
    if (!ref || !origin || !destination) throw new Error('The posting reference and both cities are required.');
    const cur = postings.find((p) => p.board === input.board && p.ref === ref);
    const fields = { ...input, ref, origin, destination, savedAt: new Date().toISOString(), savedByName: db.officeUsers[0]?.name };
    if (cur) {
      Object.assign(cur, fields, { dismissed: false });
      return clone(cur);
    }
    const p: SavedPosting = { id: uid('pst'), ...fields };
    postings.push(p);
    return clone(p);
  },
  async dismissPosting(id) {
    Object.assign(must(postings.find((p) => p.id === id), 'Saved posting'), { dismissed: true });
  },
  async bookPosting(id) {
    const p = must(postings.find((x) => x.id === id), 'Saved posting');
    const mc = (p.brokerMc ?? '').replace(/\D/g, '');
    const broker = db.brokers.find((b) => (mc.length >= 4 && (b.mc ?? '').replace(/\D/g, '') === mc) || (!!p.brokerName && b.name.toLowerCase() === p.brokerName.trim().toLowerCase()));
    return { postingId: p.id, source: p.board, sourceRef: p.ref, pickupCity: p.origin, deliveryCity: p.destination, pickupDate: p.pickupDate, brokerId: broker?.id, brokerName: p.brokerName, brokerMc: p.brokerMc, postedRate: p.postedRate, loadId: p.loadId };
  },
  // Collections need the live server (aging and reminders are worked out there).
  collections: () => liveOnly(),
  reminders: () => liveOnly(),
  sendReminders: () => liveOnly(),
  skipReminders: () => liveOnly(),
  editReminder: () => liveOnly(),
  setReminderSettings: () => liveOnly(),
  collectionsLog: async () => [],
  buildStatement: () => liveOnly(),
  emailStatement: () => liveOnly(),
  async daysToPay() {
    return {};
  },
  setShareDaysToPay: () => liveOnly(),

  // Offline demo: no ELD. The screens say it needs the live server.
  async eldOverview() {
    return {
      settings: { autoDetentionFromEld: true, eldRadiusMi: 0.5 },
      providers: (['samsara', 'motive', 'geotab'] as const).map((p) => ({
        provider: p, label: p === 'samsara' ? 'Samsara' : p === 'motive' ? 'Motive' : 'Geotab', kind: p === 'geotab' ? 'credentials' as const : 'oauth' as const,
        available: false, connected: false, status: 'off' as const, lastSyncAt: null, lastError: null,
      })),
      vehicles: [], drivers: [], unmatchedVehicles: 0,
    };
  },
  async eldConnectUrl() { throw new Error('Connecting an ELD needs the live server.'); },
  async eldConnectGeotab() { throw new Error('Connecting an ELD needs the live server.'); },
  async eldDisconnect() { return this.eldOverview(); },
  async eldMatch() { return this.eldOverview(); },
  async eldSync() { return {}; },
  async eldPositions() { return []; },
  async loadEld() { return { connected: false, truck: null, position: null, stops: [], note: null }; },
  async eldHours() { return { hours: [], error: null }; },

  // Offline demo: no IFTA. Fuel is off for drivers; the office page says it needs the live server.
  async driverFuel() { return { enabled: false, purchases: [], trucks: [], truckId: null }; },
  async addFuel() { throw new Error('Fuel purchases need the live server.'); },
  async readReceipt() { return {}; },
  async readTicket(kind) { return { readingId: '', pages: [], reading: { status: 'not_read', kind, fields: {}, confidence: {}, lowConfidence: [], source: '', cost: 0, note: 'Reading receipts needs the live server.', readAt: new Date().toISOString() } }; },
  async fuelList() { throw new Error('The IFTA report needs the live server.'); },
  async reviewFuel() { throw new Error('The IFTA report needs the live server.'); },
  async deleteFuel() { throw new Error('The IFTA report needs the live server.'); },
  async importFuelCsv() { throw new Error('Fuel card import needs the live server.'); },
  async iftaOverview() { return { enabled: false, quarters: [], reminder: null }; },
  async iftaQuarter() { throw new Error('The IFTA report needs the live server.'); },
  async iftaTripSheets() { return []; },
  async addTripSheet() { throw new Error('The IFTA report needs the live server.'); },
  async deleteTripSheet() { throw new Error('The IFTA report needs the live server.'); },
  async addIftaAdjustment() { throw new Error('The IFTA report needs the live server.'); },
  async deleteIftaAdjustment() { throw new Error('The IFTA report needs the live server.'); },
  async uploadIftaRates() { throw new Error('The IFTA report needs the live server.'); },
  async lockIfta() { throw new Error('The IFTA report needs the live server.'); },
  async unlockIfta() { throw new Error('The IFTA report needs the live server.'); },
  async markIftaFiled() { throw new Error('The IFTA report needs the live server.'); },
  async iftaDownload() { throw new Error('Downloads need the live server.'); },

  // Offline demo: no fuel cards. Settings shows the page with a "needs the live server" note.
  async fuelCards() { throw new Error('Fuel cards need the live server.'); },
  async addFuelCard() { throw new Error('Fuel cards need the live server.'); },
  async updateFuelCard() { throw new Error('Fuel cards need the live server.'); },
  async previewStatement() { throw new Error('Fuel card import needs the live server.'); },
  async confirmStatement() { throw new Error('Fuel card import needs the live server.'); },
  async statementImports() { return []; },
  async deleteStatementImport() { throw new Error('Fuel card import needs the live server.'); },
  async cardPurchases() { return []; },
  async billCardPurchase() { throw new Error('Fuel cards need the live server.'); },
  async loadFuel(loadId: string) { return { loadId, rate: 0, gallons: 0, amount: 0, afterFuel: 0, purchases: [] }; },
  async extraFuelCardMatches() { return { matches: [] }; },
  async connectFuelFeed() { throw new Error('The AtoB connection needs the live server.'); },
  async disconnectFuelFeed() { throw new Error('The AtoB connection needs the live server.'); },
  async myCardFuel() { return []; },
  booksStatus: booksLiveOnly,
  booksAccounts: booksLiveOnly,
  booksAddAccount: booksLiveOnly,
  booksProfitLoss: booksLiveOnly,
  booksBalanceSheet: booksLiveOnly,
  booksTrialBalance: booksLiveOnly,
  booksLedger: booksLiveOnly,
  booksChecks: booksLiveOnly,
  booksEntry: booksLiveOnly,
  booksJournal: booksLiveOnly,
  booksReverse: booksLiveOnly,
  booksClose: booksLiveOnly,
  booksAddRegister: booksLiveOnly,
  booksExpenses: booksLiveOnly,
  booksAddExpense: booksLiveOnly,
  booksVoidExpense: booksLiveOnly,
  booksRegisters: booksLiveOnly,
  booksPreviewImport: booksLiveOnly,
  booksImport: booksLiveOnly,
  booksBankLines: booksLiveOnly,
  booksMatch: booksLiveOnly,
  booksAddBankLine: booksLiveOnly,
  booksExclude: booksLiveOnly,
  booksUndoBankLine: booksLiveOnly,
  booksApplyRules: booksLiveOnly,
  booksRules: booksLiveOnly,
  booksAddRule: booksLiveOnly,
  booksDeleteRule: booksLiveOnly,
  booksReconcileView: booksLiveOnly,
  booksReconcile: booksLiveOnly,
  booksReconciliations: booksLiveOnly,
  booksReopen: booksLiveOnly,
  booksVendors: booksLiveOnly,
  booksUpdateVendor: booksLiveOnly,
  booksBills: booksLiveOnly,
  booksAddBill: booksLiveOnly,
  booksVoidBill: booksLiveOnly,
  booksBillPayments: booksLiveOnly,
  booksPayBills: booksLiveOnly,
  booksVoidBillPayment: booksLiveOnly,
  booksApAging: booksLiveOnly,
  booksReceivables: booksLiveOnly,
  booksAdjustInvoice: booksLiveOnly,
  booksVoidAdjustment: booksLiveOnly,
  booksDrivers: booksLiveOnly,
  booksGiveAdvance: booksLiveOnly,
  booksUpdateAdvance: booksLiveOnly,
  booksPayBillFromBank: booksLiveOnly,
  booksBankLineAdvance: booksLiveOnly,
  booksUpdateVendor1099: booksLiveOnly,
  booksAssets: booksLiveOnly,
  booksAddAsset: booksLiveOnly,
  booksUpdateAsset: booksLiveOnly,
  booksDisposeAsset: booksLiveOnly,
  booksUndoDisposal: booksLiveOnly,
  booksVoidAsset: booksLiveOnly,
  booksLoans: booksLiveOnly,
  booksAddLoan: booksLiveOnly,
  booksPayLoan: booksLiveOnly,
  booksVoidLoanPayment: booksLiveOnly,
  booksVoidLoan: booksLiveOnly,
  booksPayLoanFromBank: booksLiveOnly,
  booksHvut: booksLiveOnly,
  booksRecordHvut: booksLiveOnly,
  booksVoidHvut: booksLiveOnly,
  books1099: booksLiveOnly,
  books1099Csv: booksLiveOnly,
  booksTaxWorksheet: booksLiveOnly,
  booksMapTaxLine: booksLiveOnly,
  booksPayroll: booksLiveOnly,
  booksAddEmployee: booksLiveOnly,
  booksUpdateEmployee: booksLiveOnly,
  booksRecordRun: booksLiveOnly,
  booksVoidRun: booksLiveOnly,
  booksRecordRemittance: booksLiveOnly,
  booksVoidRemittance: booksLiveOnly,
  booksCutoverPreview: booksLiveOnly,
  booksCutover: booksLiveOnly,
  booksCutovers: booksLiveOnly,
  booksUndoCutover: booksLiveOnly,
  booksMonth: booksLiveOnly,
  booksCloseMonth: booksLiveOnly,
  booksMonthCloses: booksLiveOnly,
  booksExport: booksLiveOnly,
};

export function resetOfflineDemo() {
  db = fresh();
  postings = [];
}

// ---------------------------------------------------------------------------
// The active implementation

let current: HaulbookApi = mockApi;
export const getApi = () => current;
export const setApi = (a: HaulbookApi) => {
  current = a;
};
