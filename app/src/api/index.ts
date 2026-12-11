// The contract between the app and the backend. Two implementations:
//   httpApi (src/api/http.ts) talks to the HaulBook API on Railway.
//   mockApi (below) keeps everything in memory, for offline demos and tests.
// The store picks one at sign-in with setApi().
import * as seed from '../data/mock';
import { buildInvoiceLines, priceFromRule, sumLines } from '../lib/billing';
import { uid } from '../lib/format';
import type {
  Accessorial,
  Broker,
  DocPage,
  DocType,
  Driver,
  EmailStatus,
  EmailVerification,
  BrokerStatement,
  CollectionsLogItem,
  CollectionsView,
  DaysToPay,
  Invoice,
  Reminder,
  ReminderQueue,
  Load,
  LoadDocument,
  OfficeUser,
  PaperworkRequest,
  PlanInfo,
  PlanView,
  RateConDraft,
  Role,
  Settlement,
  Settings,
  SubmitMethod,
} from '../types';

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
  /** Office only: rate cons that came by email, waiting to be booked. */
  rateConDrafts?: RateConDraft[];
  /** Office only: Gmail forwarding confirmations to open. */
  emailVerifications?: EmailVerification[];
}

export interface PacketExport { id: string; count: number; total: number; pdfUrl: string; csvUrl: string; invoices: Invoice[] }

/** draftId: booking a rate con that came by email (its pages become the rate con, the draft closes). */
export type NewLoad = Omit<Load, 'id' | 'status'> & { allowDuplicate?: boolean; draftId?: string };
export type AccessorialReport = Omit<
  Accessorial,
  'id' | 'status' | 'unit' | 'quantity' | 'customerRate' | 'driverRate' | 'billCustomer' | 'payDriver' | 'reportedAt'
>;

export interface RateConExtraction {
  fields: Partial<NewLoad> & { brokerName?: string; brokerEmail?: string; brokerMc?: string };
  /** Field names the model was unsure about; the UI highlights them. */
  lowConfidence: (keyof NewLoad)[];
  /** The uploaded pages, so the new load can keep them as its rate confirmation. */
  pages?: DocPage[];
  stops?: { city: string; type: 'pickup' | 'delivery' }[];
  /** "rules" = read from the PDF's own text (no AI), "sample" = demo, otherwise the AI model that read it. */
  source?: string;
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
  /** Pages for a known load. ocrText is what the phone read from the pages. */
  addDocument(loadId: string, type: DocType, pages: DocPage[], by: Role, ocrText?: string, idempotencyKey?: string): Promise<LoadDocument>;
  /** A scan with no load picked: the server matches it from the OCR text, or it waits in the office inbox. */
  uploadScan(type: DocType, pages: DocPage[], by: Role, ocrText?: string, idempotencyKey?: string): Promise<LoadDocument>;
  reviewDocument(id: string, review: DocumentReview): Promise<LoadDocument>;
  reportAccessorial(report: AccessorialReport, idempotencyKey?: string): Promise<Accessorial>;
  reviewAccessorial(id: string, patch: Partial<Accessorial>): Promise<Accessorial>;
  draftInvoice(loadId: string): Promise<Invoice>;
  /** Merges rate con + POD + invoice into one PDF per load and submits them to the factor. */
  sendPackets(loadIds: string[], method: SubmitMethod): Promise<Invoice[]>;
  /** One merged PDF + CSV schedule for a factor you upload to by hand. Marks the invoices exported. */
  exportPackets(loadIds: string[]): Promise<PacketExport>;
  /** You uploaded the exported packets in the factor's portal. reference = their batch / schedule number. */
  markSubmitted(invoiceIds: string[], reference?: string): Promise<Invoice[]>;
  /** The factor advanced the money. */
  markFunded(invoiceId: string, amount?: number): Promise<Invoice>;
  /** Push (or re-push) one invoice to QuickBooks. Safe to retry. */
  syncQuickBooks(invoiceId: string): Promise<Invoice>;
  requestPaperwork(loadId: string, types: DocType[], note?: string): Promise<PaperworkRequest>;
  closePaperworkRequest(id: string): Promise<void>;
  /** amount below the total records a short pay. */
  markPaid(invoiceId: string, amount?: number, note?: string): Promise<Invoice>;
  /** Link to the packet PDF built on the server. null = build it on the phone instead. */
  packetUrl(loadId: string): Promise<string | null>;
  extractRateCon(pages: DocPage[]): Promise<RateConExtraction>;
  updateSettings(patch: Partial<Settings> & { companyName?: string; mcNumber?: string }): Promise<Settings>;
  saveFactorFtp(cfg: FtpSettings): Promise<Settings>;
  quickBooksConnectUrl(): Promise<string>;
  addDriver(input: { name: string; phone: string; pin: string; truck?: string; confirmExtraSeat?: boolean }): Promise<Driver>;
  /** HaulBook plan: what you have, what you use, and the plans you can pick. */
  getPlan(): Promise<PlanInfo>;
  /** Stripe Checkout (first subscription) → a URL to open. */
  planCheckout(planKey: string, interval: 'month' | 'year'): Promise<{ url: string }>;
  /** Switch an active subscription to another plan or interval (prorated). */
  planChange(planKey: string, interval: 'month' | 'year'): Promise<PlanView>;
  /** Stripe's billing portal: card, invoices, cancel. */
  planPortal(): Promise<{ url: string }>;
  updateDriver(id: string, patch: Partial<Driver> & { pin?: string }): Promise<Driver>;
  addBroker(input: { name: string; email?: string; mc?: string; termsDays?: number }): Promise<Broker>;
  /** Older loads than the snapshot carries (it has the latest 500). */
  loadHistory(offset: number, limit: number, q?: string): Promise<{ total: number; loads: Load[] }>;
  officeUsers(): Promise<OfficeUser[]>;
  addOfficeUser(input: { name: string; email: string; password: string; confirmExtraSeat?: boolean }): Promise<OfficeUser>;
  updateOfficeUser(id: string, patch: { name?: string; active?: boolean }): Promise<OfficeUser>;
  settlements(from: string, to: string): Promise<{ from: string; to: string; drivers: Settlement[] }>;
  updateBroker(id: string, patch: { name?: string; email?: string; mc?: string; termsDays?: number }): Promise<Broker>;
  /** Email a sent invoice again, to the broker's billing email as it is now. */
  resendInvoice(invoiceId: string): Promise<Invoice>;
  // Rate cons by email
  dismissRateConDraft(id: string): Promise<void>;
  /** A revised rate con: attach it to the booked load (default: the load with the same number). */
  attachRateConDraft(id: string, loadId?: string): Promise<void>;
  /** Demo: a sample "emailed rate con". */
  sampleRateConDraft(): Promise<void>;
  rotateInboundAddress(): Promise<void>;
  dismissEmailVerification(id: string): Promise<void>;
  emailStatus(): Promise<EmailStatus>;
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
}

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
    const { allowDuplicate, draftId, ...fields } = input;
    if (draftId) db.rateConDrafts = (db.rateConDrafts ?? []).filter((d) => d.id !== draftId);
    if (!allowDuplicate && db.loads.some((l) => l.loadNumber.toLowerCase() === fields.loadNumber.trim().toLowerCase()))
      throw Object.assign(new Error(`Load #${fields.loadNumber} is already booked. Book it again only if the broker reused the number.`), { status: 409, data: { duplicate: true } });
    if (new Date(fields.deliveryAt) < new Date(fields.pickupAt)) throw new Error('Delivery is before pickup. Check the dates.');
    const load: Load = { ...fields, id: uid('l'), status: 'booked' };
    db.loads.unshift(load);
    if (rateCon?.length) db.documents.push({ ...makeDoc(load.id, 'rate_con', rateCon, 'office'), reviewStatus: 'accepted' });
    return clone(load);
  },

  async updateLoad(id, patch) {
    await wait();
    const load = must(db.loads.find((l) => l.id === id), 'Load');
    Object.assign(load, patch);
    return clone(load);
  },

  async addDocument(loadId, type, pages, by, ocrText) {
    await wait(600);
    if (type === 'pod' || type === 'rate_con') db.documents = db.documents.filter((d) => !(d.loadId === loadId && d.type === type));
    const doc = makeDoc(loadId, type, pages, by, ocrText);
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

  async markFunded(invoiceId, amount) {
    await wait();
    const inv = must(db.invoices.find((i) => i.id === invoiceId), 'Invoice');
    if (inv.status !== 'sent' && inv.status !== 'paid') throw new Error('Record the submission first.');
    Object.assign(inv, { fundedAt: new Date().toISOString(), fundedAmount: amount ?? inv.total });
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

  async addDriver(input) {
    await wait();
    const d: Driver = { id: uid('d'), name: input.name, phone: input.phone, truck: input.truck ?? '', active: true };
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
    const b: Broker = { id: uid('b'), name: input.name, email: input.email ?? '', mc: input.mc ?? '', termsDays: input.termsDays ?? 30 };
    db.brokers.push(b);
    return clone(b);
  },

  async loadHistory(offset, limit, q) {
    await wait();
    const all = db.loads.filter((l) => !q || `${l.loadNumber} ${l.pickupCity} ${l.deliveryCity}`.toLowerCase().includes(q.toLowerCase()));
    return { total: all.length, loads: clone(all.slice(offset, offset + limit)) };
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
      drivers.push({ driverId: d.id, name: d.name, loads: loads.length, linePay, extrasPay, total: linePay + extrasPay, items });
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
};

export function resetOfflineDemo() {
  db = fresh();
}

// ---------------------------------------------------------------------------
// The active implementation

let current: HaulbookApi = mockApi;
export const getApi = () => current;
export const setApi = (a: HaulbookApi) => {
  current = a;
};
