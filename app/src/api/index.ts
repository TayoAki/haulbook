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
  Invoice,
  Load,
  LoadDocument,
  Role,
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
}

export type NewLoad = Omit<Load, 'id' | 'status'>;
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
  addDocument(loadId: string, type: DocType, pages: DocPage[], by: Role, ocrText?: string): Promise<LoadDocument>;
  /** A scan with no load picked: the server matches it from the OCR text, or it waits in the office inbox. */
  uploadScan(type: DocType, pages: DocPage[], by: Role, ocrText?: string): Promise<LoadDocument>;
  reviewDocument(id: string, review: DocumentReview): Promise<LoadDocument>;
  reportAccessorial(report: AccessorialReport): Promise<Accessorial>;
  reviewAccessorial(id: string, patch: Partial<Accessorial>): Promise<Accessorial>;
  draftInvoice(loadId: string): Promise<Invoice>;
  /** Merges rate con + POD + invoice into one PDF per load and submits them to the factor. */
  sendPackets(loadIds: string[], method: SubmitMethod): Promise<Invoice[]>;
  markPaid(invoiceId: string): Promise<Invoice>;
  /** Link to the packet PDF built on the server. null = build it on the phone instead. */
  packetUrl(loadId: string): Promise<string | null>;
  extractRateCon(pages: DocPage[]): Promise<RateConExtraction>;
  updateSettings(patch: Partial<Settings> & { companyName?: string; mcNumber?: string }): Promise<Settings>;
  saveFactorFtp(cfg: FtpSettings): Promise<Settings>;
  quickBooksConnectUrl(): Promise<string>;
  addDriver(input: { name: string; phone: string; pin: string; truck?: string }): Promise<Driver>;
  updateDriver(id: string, patch: Partial<Driver> & { pin?: string }): Promise<Driver>;
  addBroker(input: { name: string; email?: string; mc?: string }): Promise<Broker>;
}

// ---------------------------------------------------------------------------
// Offline mock

const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

const fresh = (): Snapshot =>
  clone({
    loads: seed.loads,
    documents: seed.documents,
    accessorials: seed.accessorials,
    invoices: seed.invoices,
    drivers: seed.drivers,
    brokers: seed.brokers,
    settings: seed.settings,
  });

let db: Snapshot = fresh();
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

export const mockApi: HaulbookApi = {
  kind: 'offline',
  async snapshot() {
    await wait(150);
    return clone(db);
  },

  async createLoad(input, rateCon) {
    await wait();
    const load: Load = { ...input, id: uid('l'), status: 'booked' };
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

  async markPaid(invoiceId) {
    await wait();
    const inv = must(db.invoices.find((i) => i.id === invoiceId), 'Invoice');
    inv.status = 'paid';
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
    const b: Broker = { id: uid('b'), name: input.name, email: input.email ?? '', mc: input.mc ?? '' };
    db.brokers.push(b);
    return clone(b);
  },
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
