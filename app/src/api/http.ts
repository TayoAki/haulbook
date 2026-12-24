// HaulBook API client: implements HaulbookApi against the server in haulbook-api/.
import { Platform } from 'react-native';
import type { Truck, AppliedSuggestion, AssignSuggestions, TruckMatch, TruckMatchBoard, DetentionNotice, LoadDetention, DispatchBoard, Accessorial, Broker, BrokerStatement, Facility, LoadStops, NewTrackingLink, WhereIsTruck, CollectionsLogItem, CollectionsView, DaysToPay, DocPage, Driver, DriverFuel, FuelImportResult, FuelPurchase, IftaOverview, IftaQuarter, IftaRatesPreview, IftaTripSheet, ReceiptFields, ReceiptRead, CardPurchase, FuelCardFeed, FuelCardLink, FuelCardsView, FuelStatementImport, FuelStatementPreview, LoadFuel, MyCardFuel, ESignRecord, EldHours, EldLoadView, EldOverview, EldPosition, EmailStatus, Invoice, Load, LoadDocument, MileageQuote, MilesReport, OfficeUser, PlanInfo, PlanView, PostingDraft, QuickBooksMapping, Reminder, ReminderQueue, SavedPosting, Settings, Settlement, BooksAccount, BooksBalanceSheet, BooksChecks, BooksEntry, BooksLedger, BooksProfitLoss, BooksStatus, BooksTrialBalance, BooksBankLine, BooksExpense, BooksImportPreview, BooksReconcileView, BooksReconciliation, BooksRegister, BooksRule, BooksVendor, BooksBill, BooksBillPayment, BooksApAging, BooksReceivable, BooksDriverMoney, BooksAsset, BooksLoan, BooksHvut, Books1099, BooksTaxWorksheet, BooksPayroll, BooksCutoverPreview, BooksCutover, BooksMonth, BooksMonthClose } from '../types';
import { newKey } from '../lib/outbox';
import { esignPart } from '../lib/esignCore';
import { noteApiError } from '../lib/feedbackCore';
import type { HaulbookApi, Snapshot } from './index';

/** Production API. Override with EXPO_PUBLIC_API_URL (e.g. a local server while developing). */
export const PRODUCTION_API = 'https://haulbook-api-production.up.railway.app';

export function apiBase() {
  const fromEnv = process.env.EXPO_PUBLIC_API_URL;
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  // The web build is served by the API itself, so same origin works there (except the local dev server).
  if (Platform.OS === 'web' && typeof window !== 'undefined' && !/localhost:8081|127\.0\.0\.1:8081/.test(window.location.host)) {
    return window.location.origin;
  }
  return PRODUCTION_API;
}

/** Production web app (company sign-up and the office). Override with EXPO_PUBLIC_WEB_URL. It is a separate service from the API. */
export const PRODUCTION_WEB = 'https://haulbook-web-production.up.railway.app';

export function webBase() {
  const fromEnv = process.env.EXPO_PUBLIC_WEB_URL;
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  if (Platform.OS === 'web' && typeof window !== 'undefined') return window.location.origin;
  return PRODUCTION_WEB;
}

/** This device's time zone name (America/Chicago), or nothing when it can't be told. */
const timeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
};

/** Query string from the defined values of an object. */
const qs = (q: Record<string, string | undefined>) => new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]).toString();

export class ApiError extends Error {
  /** status 0 = no connection (the request may or may not have reached the server). */
  constructor(public status: number, message: string, public data?: any) {
    super(message);
  }
}

export async function request<T>(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/v1${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body && !isForm ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: isForm ? (body as FormData) : body ? JSON.stringify(body) : undefined,
    });
  } catch {
    noteApiError("Can't reach the HaulBook server. Check your connection.", path, 0);
    throw new ApiError(0, "Can't reach the HaulBook server. Check your connection.");
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    // In-app feedback includes the last error the user saw (message, path, status; never the query or body).
    noteApiError(data?.error ?? `Request failed (${res.status})`, path, res.status);
    throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`, data);
  }
  return data as T;
}

/** Uploads: one idempotency key per submission, and one quiet retry if the connection drops mid-way. */
async function upload<T>(token: string, path: string, build: () => Promise<FormData>, key: string = newKey()): Promise<T> {
  try {
    return await request<T>(token, 'POST', path, await build(), { 'idempotency-key': key });
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 0) throw e;
    await new Promise((r) => setTimeout(r, 1500));
    return request<T>(token, 'POST', path, await build(), { 'idempotency-key': key });
  }
}

/** Append scanned pages to a form. Native: file uri objects. Web: blobs. Sample pages: a marker. */
async function appendPages(fd: FormData, pages: DocPage[]) {
  let i = 0;
  for (const p of pages) {
    const name = `page-${++i}.jpg`;
    if (p.uri.startsWith('sample:')) {
      // Demo "scan" with no camera: the server stores a sample-page marker.
      fd.append('samples', p.uri.slice(7));
    } else if (Platform.OS === 'web') {
      const blob = await (await fetch(p.uri)).blob();
      appendBlob(fd, blob, blob.type.includes('pdf') ? name.replace('.jpg', '.pdf') : name);
    } else {
      const type = p.uri.toLowerCase().endsWith('.pdf') ? 'application/pdf' : p.uri.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
      fd.append('files', { uri: p.uri, name, type } as unknown as Blob);
    }
  }
}

function appendBlob(fd: FormData, blob: Blob, name: string) {
  if (Platform.OS === 'web') fd.append('files', new File([blob], name, { type: blob.type || 'image/jpeg' }));
  else fd.append('files', blob, name);
}

// ---------------------------------------------------------------- sign-in (no token yet)

export interface AuthResult {
  token: string;
  user: { id: string; name: string; role: 'office' | 'driver'; driverId?: string };
  sample?: { drivers: { name: string; phone: string; pin: string }[] };
  /** Driver sign-in with a PIN from before the 6-digit rule: the app asks for a new PIN before going on. */
  pinTooShort?: boolean;
}

export const auth = {
  office: (email: string, password: string) => request<AuthResult>(null, 'POST', '/auth/office/login', { email, password }),
  /** A lease driver at two carriers gets ApiError 409 with data.choices; call again with companyId. */
  driver: (phone: string, pin: string, companyId?: string) => request<AuthResult>(null, 'POST', '/auth/driver/login', { phone, pin, companyId }),
  /** A driver chooses a new PIN. Every other phone is signed out; the answer carries this phone's new session. */
  changePin: (token: string, current: string, pin: string) => request<{ ok: boolean; token: string }>(token, 'POST', '/auth/driver/pin', { current, pin }),
  /** Send the email confirmation link again (a company that signed itself up). */
  resendConfirmation: (token: string) => request<{ ok: boolean; confirmed: boolean; sentTo?: string }>(token, 'POST', '/auth/email/resend'),
  /** Ends every session of the signed-in user, this one included. */
  signOutEverywhere: (token: string) => request<{ ok: boolean }>(token, 'POST', '/auth/sign-out-everywhere'),
  forgotPassword: (email: string) => request<{ ok: boolean }>(null, 'POST', '/auth/password/forgot', { email }),
  demo: (as: 'office' | 'd1' | 'd2' | 'd3') => request<AuthResult>(null, 'POST', '/auth/demo', { as }),
  resetDemo: () => request<{ ok: boolean }>(null, 'POST', '/auth/demo/reset'),
  /** use: "track" = the Track plan (tracking only); otherwise the full office's trial. */
  setup: (b: { setupKey?: string; companyName: string; mcNumber?: string; name: string; email: string; password: string; sampleData?: boolean; use?: 'track' | 'full' }) =>
    request<AuthResult>(null, 'POST', '/auth/setup', b),
  health: () => request<{ ok: boolean; ai: boolean; email: boolean; quickbooks: boolean; demo?: boolean; signup?: boolean; billingEnforced?: boolean; push?: boolean; minAppVersion?: string | null; storeUrls?: { ios: string | null; android: string | null } }>(null, 'GET', '/health'),
};

// ---------------------------------------------------------------- signed in

export function httpApi(token: string): HaulbookApi {
  const call = <T,>(method: string, path: string, body?: unknown) => request<T>(token, method, path, body);
  return {
    kind: 'live',
    snapshot: () => call<Snapshot>('GET', '/snapshot'),

    async createLoad(input, rateCon) {
      const rateConKeys = (rateCon ?? []).map((p) => p.key).filter(Boolean);
      const load = await call<Load>('POST', '/loads', { ...input, rateConKeys });
      // Pages picked but not yet uploaded (no AI read): upload them now.
      const local = (rateCon ?? []).filter((p) => !p.key);
      if (local.length) await this.addDocument(load.id, 'rate_con', local, 'office');
      return load;
    },

    updateLoad: (id, patch) => call<Load>('PATCH', `/loads/${id}`, patch),
    dispatchBoard: (from, days) => call<DispatchBoard>('GET', `/dispatch/board?days=${days}${from ? `&from=${from}` : ''}`),
    dispatchMove: (loadId, move) => call<Load>('PATCH', `/loads/${loadId}`, move),
    listTrucks: () => call<{ trucks: Truck[] }>('GET', '/trucks').then((r) => r.trucks),
    updateTruck: (id, patch) => call<Truck>('PATCH', `/trucks/${id}`, patch),
    truckMatch: (loadId) => call<TruckMatch>('GET', `/loads/${loadId}/truck-match`),
    truckMatchQuote: (input) => call<TruckMatch>('POST', '/truck-match/quote', input),
    truckMatchBoard: (from, days) => call<TruckMatchBoard>('GET', `/truck-match/board?from=${from}&days=${days}`),
    suggestAssignments: (from, days) => call<AssignSuggestions>('POST', '/truck-match/suggest', { from, days }),
    applySuggestions: (items) => call<{ applied: number; results: AppliedSuggestion[] }>('POST', '/truck-match/apply', { items }),

    addDocument(loadId, type, pages, _by, ocrText, key, esign) {
      return upload<LoadDocument>(token, `/loads/${loadId}/documents`, async () => {
        const fd = new FormData();
        fd.append('type', type);
        if (ocrText) fd.append('ocrText', ocrText);
        await appendPages(fd, pages);
        // E-signed POD: the signature record, with this phone's clock at the moment of sending (every try).
        if (esign) fd.append('esign', esignPart(esign));
        return fd;
      }, key);
    },

    esignRecord: (id) => call<ESignRecord>('GET', `/documents/${id}/esign`),

    uploadScan(type, pages, _by, ocrText, key) {
      return upload<LoadDocument>(token, '/documents', async () => {
        const fd = new FormData();
        fd.append('type', type);
        if (ocrText) fd.append('ocrText', ocrText);
        await appendPages(fd, pages);
        return fd;
      }, key);
    },

    reviewDocument: (id, review) => call<LoadDocument>('PATCH', `/documents/${id}`, review),

    reportAccessorial(report, key) {
      const { receipt, loadId, ...rest } = report;
      // Pages already stored by readTicket travel as readingId; only new photos are uploaded.
      const fresh = (receipt ?? []).filter((p) => !(rest.readingId && p.key));
      return upload<Accessorial>(token, `/loads/${loadId}/accessorials`, async () => {
        const fd = new FormData();
        fd.append('data', JSON.stringify(rest));
        if (fresh.length) await appendPages(fd, fresh);
        return fd;
      }, key);
    },

    readTicket(kind, pages, ocrText) {
      return upload<ReceiptRead>(token, '/ai/receipt', async () => {
        const fd = new FormData();
        fd.append('kind', kind);
        if (ocrText) fd.append('ocrText', ocrText);
        await appendPages(fd, pages);
        return fd;
      });
    },

    reviewAccessorial: (id, patch) => call<Accessorial>('PATCH', `/accessorials/${id}`, patch),
    loadStops: (loadId) => call<LoadStops>('GET', `/loads/${loadId}/stops`),
    updateFacility: (id, patch) => call<Facility>('PATCH', `/facilities/${id}`, patch),
    whereIsTruck: (loadId) => call<WhereIsTruck>('GET', `/loads/${loadId}/where`),
    createTrackingLink: (loadId, emailTo) => call<NewTrackingLink>('POST', `/loads/${loadId}/tracking-links`, emailTo?.length ? { emailTo } : {}),
    revokeTrackingLink: async (linkId) => { await call('DELETE', `/tracking-links/${linkId}`); },
    trackingLinkSent: async (linkId, via) => { await call('POST', `/tracking-links/${linkId}/sent`, { via }); },
    draftInvoice: (loadId) => call<Invoice>('POST', `/loads/${loadId}/invoice/draft`),
    sendPackets: (loadIds) => call<Invoice[]>('POST', '/packets/send', { loadIds }),
    exportPackets: (loadIds) => call('POST', '/packets/export', { loadIds }),
    markSubmitted: (invoiceIds, reference) => call<Invoice[]>('POST', '/invoices/submitted', { invoiceIds, reference }),
    markFunded: (id, amount, split) => call<Invoice>('POST', `/invoices/${id}/funded`, { amount, fee: split?.fee, reserve: split?.reserve }),
    voidInvoice: (id, reason) => call<Invoice>('POST', `/invoices/${id}/void`, { reason }),
    syncQuickBooks: (id, opts) => call<Invoice>('POST', `/invoices/${id}/quickbooks`, opts?.usePrefix ? { usePrefix: true } : {}),
    requestPaperwork: (loadId, types, note) => call('POST', `/loads/${loadId}/paperwork-request`, { types, note }),
    closePaperworkRequest: async (id) => void (await call('POST', `/paperwork-requests/${id}/close`)),
    markPaid: (id, amount, note) => call<Invoice>('POST', `/invoices/${id}/paid`, { amount, note }),
    unmarkPaid: (id) => call<Invoice>('POST', `/invoices/${id}/unpaid`),
    packetUrl: async (loadId) => (await call<{ url: string }>('POST', `/loads/${loadId}/packet`)).url,

    async extractRateCon(pages) {
      const fd = new FormData();
      await appendPages(fd, pages);
      return call('POST', '/ai/rate-con', fd);
    },

    updateSettings: (patch) => call<Settings>('PATCH', '/settings', patch),
    savedPostings: () => call<SavedPosting[]>('GET', '/postings'),
    savePosting: (input) => call<SavedPosting>('POST', '/postings', input),
    dismissPosting: async (id) => void (await call('POST', `/postings/${id}/dismiss`)),
    bookPosting: (id) => call<PostingDraft>('POST', `/postings/${id}/book`),
    saveFactorFtp: (cfg) => call<Settings>('PUT', '/settings/factor-ftp', cfg),
    quickBooksConnectUrl: async (opts) => (await call<{ url: string }>('GET', `/integrations/quickbooks/connect${opts?.startFresh ? '?startFresh=1' : ''}`)).url,
    disconnectQuickBooks: async () => void (await call('POST', '/integrations/quickbooks/disconnect', {})),
    quickBooksMapping: () => call<QuickBooksMapping>('GET', '/integrations/quickbooks/mapping'),
    setQuickBooksMapping: (choice) => call<QuickBooksMapping>('PUT', '/integrations/quickbooks/mapping', choice),
    addDriver: (input) => call<Driver>('POST', '/drivers', input),
    updateDriver: (id, patch) => call<Driver>('PATCH', `/drivers/${id}`, patch),
    addBroker: (input) => call<Broker>('POST', '/brokers', input),
    brokerDetail: (id) => call('GET', `/brokers/${id}`),
    checkBrokerFmcsa: (id) => call('POST', `/brokers/${id}/fmcsa-check`),
    recordBrokerCredit: (id, input) => call<Broker>('PUT', `/brokers/${id}/credit`, input),
    saveBrokerDetentionTerms: (id, patch) => call<Broker>('PUT', `/brokers/${id}/detention-terms`, patch),
    loadDetention: (loadId) => call<LoadDetention>('GET', `/loads/${loadId}/detention`),
    detentionNotices: () => call<DetentionNotice[]>('GET', '/detention-notices'),
    sendDetentionNotice: (id, email) => call<DetentionNotice>('POST', `/detention-notices/${id}/send`, email),
    loadHistory: (offset, limit, q) => call('GET', `/loads?offset=${offset}&limit=${limit}${q ? `&q=${encodeURIComponent(q)}` : ''}`),
    searchLoads: (q) => call('GET', `/search?${qs({ q })}`),
    // The office's own time zone decides which month or week a pickup belongs to, so folders match the dates on screen.
    finishedGroups: (by, f = {}) => call('GET', `/reports/finished/groups?${qs({ by, ...f, tz: timeZone() })}`),
    finishedLoads: (f, offset = 0, limit = 100) => call('GET', `/reports/finished?${qs({ ...f, tz: timeZone(), offset: String(offset), limit: String(limit) })}`),
    loadFile: (loadId) => call('GET', `/loads/${encodeURIComponent(loadId)}/file`),
    officeUsers: () => call<OfficeUser[]>('GET', '/users'),
    addOfficeUser: (input) => call<OfficeUser>('POST', '/users', input),
    inviteOfficeUser: (id) => call<{ ok: boolean; sentTo: string }>('POST', `/users/${id}/invite`),
    getPlan: () => call<PlanInfo>('GET', '/plan'),
    planCheckout: (planKey, interval) => call<{ url: string }>('POST', '/plan/checkout', { planKey, interval }),
    planChange: (planKey, interval) => call<PlanView>('POST', '/plan/change', { planKey, interval }),
    planPortal: () => call<{ url: string }>('POST', '/plan/portal', {}),
    updateOfficeUser: (id, patch) => call<OfficeUser>('PATCH', `/users/${id}`, patch),
    settlements: (from, to) => call<{ from: string; to: string; drivers: Settlement[] }>('GET', `/reports/settlements?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    updateBroker: (id, patch) => call<Broker>('PATCH', `/brokers/${id}`, patch),
    resendInvoice: (id, to) => call<Invoice>('POST', `/invoices/${id}/resend`, to ? { to } : {}),
    dismissRateConDraft: async (id) => void (await call('POST', `/rate-con-drafts/${id}/dismiss`)),
    attachRateConDraft: async (id, loadId) => void (await call('POST', `/rate-con-drafts/${id}/attach`, { loadId })),
    sampleRateConDraft: async () => void (await call('POST', '/rate-con-drafts/sample', {})),
    rotateInboundAddress: async () => void (await call('POST', '/settings/inbound-address/rotate', {})),
    dismissEmailVerification: async (id) => void (await call('POST', `/inbound-emails/${id}/dismiss`)),
    emailStatus: () => call<EmailStatus>('GET', '/email/status'),
    quoteMiles: (input) => call<MileageQuote>('POST', '/mileage/quote', input),
    retryMiles: (loadId) => call<Load>('POST', `/loads/${loadId}/miles`),
    milesReport: (from, to, group) => call<MilesReport>('GET', `/reports/miles?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&group=${group}`),
    milesCsv: (from, to, group) => call<{ url: string }>('GET', `/reports/miles/csv?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&group=${group}`),
    setDriverPay: (driverId, pay) => call('PUT', `/drivers/${driverId}/pay`, pay),
    saveSettlementSettings: (patch) => call('PUT', '/settlements/settings', patch),
    draftSettlements: (weekStart) => call('POST', '/settlements/draft', { weekStart }),
    statement: (id) => call('GET', `/settlements/${id}`),
    editStatement: (id, lines) => call('PUT', `/settlements/${id}/lines`, { lines }),
    approveStatement: (id) => call('POST', `/settlements/${id}/approve`),
    voidStatement: (id) => call('POST', `/settlements/${id}/void`),
    adjustStatement: (id, amount, note) => call('POST', `/settlements/${id}/adjust`, { amount, note }),
    markStatementsPaid: (ids, paid) => request(token, 'POST', '/settlements/paid', { ids, ...paid }, { 'idempotency-key': newKey() }),
    exportSettlements: (weekStart) => call('POST', '/settlements/export', { weekStart }),
    settlementYear: (year) => call('GET', `/settlements/year/${year}`),
    statementPdf: async (id, lang) => (await call<{ url: string }>('GET', `/settlements/${id}/pdf?lang=${lang}`)).url,
    driverDeductions: (driverId) => call('GET', `/drivers/${driverId}/deductions`),
    addDeduction: (driverId, d) => request(token, 'POST', `/drivers/${driverId}/deductions`, d, { 'idempotency-key': newKey() }),
    removeDeduction: (id) => call('DELETE', `/deductions/${id}`),
    escrowOut: (driverId, b) => call('POST', `/drivers/${driverId}/escrow`, b),
    collections: (asOf) => call<CollectionsView>('GET', `/collections${asOf ? `?asOf=${encodeURIComponent(asOf)}` : ''}`),
    reminders: () => call<ReminderQueue>('GET', '/collections/reminders'),
    sendReminders: (ids) => call('POST', '/collections/reminders/send', { ids }),
    skipReminders: async (ids) => void (await call('POST', '/collections/reminders/skip', { ids })),
    editReminder: (id, patch) => call<Reminder>('PATCH', `/collections/reminders/${id}`, patch),
    setReminderSettings: (patch) => call('PUT', '/collections/settings', patch),
    collectionsLog: (brokerId) => call<CollectionsLogItem[]>('GET', `/collections/log${brokerId ? `?brokerId=${encodeURIComponent(brokerId)}` : ''}`),
    buildStatement: (brokerId) => call<BrokerStatement>('POST', '/collections/statements', { brokerId }),
    emailStatement: (id) => call('POST', `/collections/statements/${id}/email`, {}),
    daysToPay: () => call<Record<string, DaysToPay>>('GET', '/collections/days-to-pay'),
    setShareDaysToPay: async (on) => void (await call('PUT', '/settings/share-days-to-pay', { on })),
    eldOverview: () => call<EldOverview>('GET', '/eld'),
    eldConnectUrl: async (p) => (await call<{ url: string }>('GET', `/eld/connect/${p}`)).url,
    eldConnectGeotab: (input) => call<EldOverview>('POST', '/eld/geotab', input),
    eldDisconnect: (p, deleteData) => call<EldOverview>('POST', `/eld/disconnect/${p}`, { deleteData: !!deleteData }),
    eldMatch: (input) => call<EldOverview>('POST', '/eld/match', input),
    eldSync: () => call('POST', '/eld/sync', {}),
    eldPositions: async () => (await call<{ positions: (EldPosition & { loadId: string; loadNumber: string; truckId: string; unit: string })[] }>('GET', '/eld/positions')).positions,
    loadEld: (loadId) => call<EldLoadView>('GET', `/loads/${loadId}/eld`),
    eldHours: (driverIds) => call<{ hours: EldHours[]; error: string | null }>('GET', `/eld/hours?driverIds=${driverIds.map(encodeURIComponent).join(',')}`),

    driverFuel: () => call<DriverFuel>('GET', '/fuel'),
    addFuel(entry, receipt, ocrText, key) {
      return upload<FuelPurchase>(token, '/fuel', async () => {
        const fd = new FormData();
        fd.append('data', JSON.stringify(entry));
        if (ocrText) fd.append('ocrText', ocrText);
        if (receipt.length) await appendPages(fd, receipt);
        return fd;
      }, key);
    },
    readReceipt: (ocrText, pages) => pages?.length
      ? upload<ReceiptFields>(token, '/fuel/read', async () => {
        const fd = new FormData();
        fd.append('ocrText', ocrText);
        await appendPages(fd, pages);
        return fd;
      })
      : call<ReceiptFields>('POST', '/fuel/read', { ocrText }),
    fuelList: async (quarter, status) => (await call<{ purchases: FuelPurchase[] }>('GET', `/fuel?${new URLSearchParams({ ...(quarter ? { quarter } : {}), ...(status ? { status } : {}) })}`)).purchases,
    reviewFuel: (id, patch) => call<FuelPurchase>('PATCH', `/fuel/${id}`, patch),
    deleteFuel: async (id) => void (await call('DELETE', `/fuel/${id}`)),
    importFuelCsv: (input) => call<FuelImportResult>('POST', '/fuel/import', input),
    iftaOverview: () => call<IftaOverview>('GET', '/ifta'),
    iftaQuarter: (q) => call<IftaQuarter>('GET', `/ifta/${q}`),
    iftaTripSheets: async (q) => (await call<{ tripSheets: IftaTripSheet[] }>('GET', `/ifta/${q}/trip-sheets`)).tripSheets,
    addTripSheet: async (input) => void (await call('POST', '/ifta/trip-sheets', input)),
    deleteTripSheet: async (id) => void (await call('DELETE', `/ifta/trip-sheets/${id}`)),
    addIftaAdjustment: async (q, input) => void (await call('POST', `/ifta/${q}/adjustments`, input)),
    deleteIftaAdjustment: async (id) => void (await call('DELETE', `/ifta/adjustments/${id}`)),
    uploadIftaRates: (q, csv, save, note) => call<IftaRatesPreview>('POST', `/ifta/${q}/rates`, { csv, save, note }),
    lockIfta: (q) => call<IftaQuarter>('POST', `/ifta/${q}/lock`, {}),
    unlockIfta: (q) => call<IftaQuarter>('POST', `/ifta/${q}/unlock`, {}),
    markIftaFiled: (q, input) => call<IftaQuarter>('POST', `/ifta/${q}/filed`, input),
    iftaDownload: (q, kind) => call<{ url: string }>('GET', `/ifta/${q}/${kind}`),

    fuelCards: () => call<FuelCardsView>('GET', '/fuel-cards'),
    addFuelCard: (input) => call<FuelCardLink>('POST', '/fuel-cards', input),
    updateFuelCard: (id, patch) => call<FuelCardLink>('PATCH', `/fuel-cards/${id}`, patch),
    previewStatement: (input) => call<FuelStatementPreview>('POST', '/fuel-cards/imports', input),
    confirmStatement: (batchId) => call<FuelStatementImport>('POST', `/fuel-cards/imports/${batchId}/confirm`, {}),
    statementImports: async () => (await call<{ imports: FuelStatementImport[] }>('GET', '/fuel-cards/imports')).imports,
    deleteStatementImport: async (batchId) => void (await call('DELETE', `/fuel-cards/imports/${batchId}`)),
    cardPurchases: async (f = {}) => (await call<{ purchases: CardPurchase[] }>('GET', `/fuel-cards/purchases?${new URLSearchParams({ card: '1', ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)) as Record<string, string> })}`)).purchases,
    billCardPurchase: (id, loadId) => call<Accessorial>('POST', `/fuel-cards/purchases/${id}/bill`, loadId ? { loadId } : {}),
    loadFuel: (loadId) => call<LoadFuel>('GET', `/loads/${loadId}/fuel`),
    extraFuelCardMatches: (id) => call<{ matches: CardPurchase[]; warning?: string }>('GET', `/accessorials/${id}/fuel-card`),
    connectFuelFeed: (provider, accountId) => call<FuelCardFeed>('POST', `/fuel-cards/feeds/${provider}`, { accountId }),
    disconnectFuelFeed: async (provider) => void (await call('DELETE', `/fuel-cards/feeds/${provider}`)),
    myCardFuel: async () => (await call<{ purchases: MyCardFuel[] }>('GET', '/fuel-cards/mine')).purchases,
    booksStatus: () => call<BooksStatus>('GET', '/books'),
    booksAccounts: async () => (await call<{ accounts: BooksAccount[] }>('GET', '/books/accounts')).accounts,
    booksAddAccount: (a) => call<{ id: string }>('POST', '/books/accounts', a),
    booksProfitLoss: (q) => call<BooksProfitLoss>('GET', `/books/reports/profit-loss?${qs(q)}`),
    booksBalanceSheet: (q) => call<BooksBalanceSheet>('GET', `/books/reports/balance-sheet?${qs(q)}`),
    booksTrialBalance: (q) => call<BooksTrialBalance>('GET', `/books/reports/trial-balance?${qs(q)}`),
    booksLedger: (q) => call<BooksLedger>('GET', `/books/reports/general-ledger?${qs(q)}`),
    booksChecks: () => call<BooksChecks>('GET', '/books/reports/checks'),
    booksEntry: (id) => call<BooksEntry>('GET', `/books/entries/${encodeURIComponent(id)}`),
    booksJournal: (j) => call<{ id: string }>('POST', '/books/journal', j),
    booksReverse: (id) => call<{ id: string }>('POST', `/books/entries/${encodeURIComponent(id)}/reverse`, {}),
    booksClose: (through) => call<{ closedThrough: string }>('PUT', '/books/close', { through }),
    booksAddRegister: (a) => call<{ id: string }>('POST', '/books/accounts', { ...a, type: a.register === 'bank' ? 'asset' : 'liability' }),
    booksExpenses: async (q) => (await call<{ expenses: BooksExpense[] }>('GET', `/books/expenses?${qs(q)}`)).expenses,
    booksAddExpense: (x) => call<{ id: string }>('POST', '/books/expenses', x),
    booksVoidExpense: async (id) => void (await call('POST', `/books/expenses/${encodeURIComponent(id)}/void`, {})),
    booksRegisters: async () => (await call<{ registers: BooksRegister[] }>('GET', '/books/bank')).registers,
    booksPreviewImport: (f) => call<BooksImportPreview>('POST', '/books/bank/preview', f),
    booksImport: (f) => call<{ importId: string; newRows: number; duplicateRows: number }>('POST', '/books/bank/import', f),
    booksBankLines: async (accountId, state) => (await call<{ lines: BooksBankLine[] }>('GET', `/books/bank/${encodeURIComponent(accountId)}/lines?${qs({ state })}`)).lines,
    booksMatch: async (id, lineIds) => void (await call('POST', `/books/bank/lines/${encodeURIComponent(id)}/match`, { lineIds })),
    booksAddBankLine: async (id, a) => void (await call('POST', `/books/bank/lines/${encodeURIComponent(id)}/add`, a)),
    booksExclude: async (id, on) => void (await call('POST', `/books/bank/lines/${encodeURIComponent(id)}/${on ? 'exclude' : 'restore'}`, {})),
    booksUndoBankLine: async (id) => void (await call('POST', `/books/bank/lines/${encodeURIComponent(id)}/undo`, {})),
    booksApplyRules: (accountId) => call<{ added: number; left: number }>('POST', `/books/bank/${encodeURIComponent(accountId)}/apply-rules`, {}),
    booksRules: async () => (await call<{ rules: BooksRule[] }>('GET', '/books/bank/rules')).rules,
    booksAddRule: (r) => call<{ id: string }>('POST', '/books/bank/rules', r),
    booksDeleteRule: async (id) => void (await call('DELETE', `/books/bank/rules/${encodeURIComponent(id)}`)),
    booksReconcileView: (accountId, date) => call<BooksReconcileView>('GET', `/books/bank/${encodeURIComponent(accountId)}/reconcile?${qs({ date })}`),
    booksReconcile: (accountId, r) => call<{ id: string }>('POST', `/books/bank/${encodeURIComponent(accountId)}/reconcile`, r),
    booksReconciliations: async (accountId) => (await call<{ reconciliations: BooksReconciliation[] }>('GET', `/books/bank/${encodeURIComponent(accountId)}/reconciliations`)).reconciliations,
    booksReopen: async (id) => void (await call('DELETE', `/books/bank/reconciliations/${encodeURIComponent(id)}`)),
    booksVendors: async () => (await call<{ vendors: BooksVendor[] }>('GET', '/books/vendors')).vendors,
    booksUpdateVendor: async (id, v) => void (await call('PATCH', `/books/vendors/${encodeURIComponent(id)}`, v)),
    booksBills: async (status) => (await call<{ bills: BooksBill[] }>('GET', `/books/bills?${qs({ status })}`)).bills,
    booksAddBill: (b) => call<{ id: string; dueDate: string }>('POST', '/books/bills', b),
    booksVoidBill: async (id) => void (await call('POST', `/books/bills/${encodeURIComponent(id)}/void`, {})),
    booksBillPayments: async () => (await call<{ payments: BooksBillPayment[] }>('GET', '/books/bill-payments')).payments,
    booksPayBills: (p) => call<{ id: string }>('POST', '/books/bill-payments', p),
    booksVoidBillPayment: async (id) => void (await call('POST', `/books/bill-payments/${encodeURIComponent(id)}/void`, {})),
    booksApAging: (asOf) => call<BooksApAging>('GET', `/books/ap-aging?${qs({ asOf })}`),
    booksReceivables: async () => (await call<{ invoices: BooksReceivable[] }>('GET', '/books/receivables')).invoices,
    booksAdjustInvoice: (invoiceId, a) => call<{ id: string; openCents: number }>('POST', `/books/receivables/${encodeURIComponent(invoiceId)}/adjust`, a),
    booksVoidAdjustment: async (id) => void (await call('POST', `/books/adjustments/${encodeURIComponent(id)}/void`, {})),
    booksDrivers: async () => (await call<{ drivers: BooksDriverMoney[] }>('GET', '/books/drivers')).drivers,
    booksGiveAdvance: (a) => call<{ id: string }>('POST', '/books/advances', a),
    booksUpdateAdvance: async (id, a) => void (await call('PATCH', `/books/advances/${encodeURIComponent(id)}`, a)),
    booksPayBillFromBank: async (id, billId) => void (await call('POST', `/books/bank/lines/${encodeURIComponent(id)}/pay-bill`, { billId })),
    booksBankLineAdvance: async (id, a) => void (await call('POST', `/books/bank/lines/${encodeURIComponent(id)}/advance`, a)),
    booksUpdateVendor1099: async (id, v) => void (await call('PATCH', `/books/vendors/${encodeURIComponent(id)}`, v)),
    booksAssets: async (scheduleFor) => (await call<{ assets: BooksAsset[] }>('GET', `/books/assets?${qs({ schedule: scheduleFor })}`)).assets,
    booksAddAsset: (a) => call<{ id: string; loanId: string | null }>('POST', '/books/assets', a),
    booksUpdateAsset: async (id, a) => void (await call('PATCH', `/books/assets/${encodeURIComponent(id)}`, a)),
    booksDisposeAsset: (id, d) => call<{ gainCents: number }>('POST', `/books/assets/${encodeURIComponent(id)}/dispose`, d),
    booksUndoDisposal: async (id) => void (await call('POST', `/books/assets/${encodeURIComponent(id)}/undo-disposal`, {})),
    booksVoidAsset: async (id) => void (await call('POST', `/books/assets/${encodeURIComponent(id)}/void`, {})),
    booksLoans: async () => (await call<{ loans: BooksLoan[] }>('GET', '/books/loans')).loans,
    booksAddLoan: (l) => call<{ id: string }>('POST', '/books/loans', l),
    booksPayLoan: (id, p) => call<{ interestCents: number; principalCents: number }>('POST', `/books/loans/${encodeURIComponent(id)}/payments`, p),
    booksVoidLoanPayment: async (id) => void (await call('POST', `/books/loan-payments/${encodeURIComponent(id)}/void`, {})),
    booksVoidLoan: async (id) => void (await call('POST', `/books/loans/${encodeURIComponent(id)}/void`, {})),
    booksPayLoanFromBank: async (id, loanId) => void (await call('POST', `/books/bank/lines/${encodeURIComponent(id)}/loan-payment`, { loanId })),
    booksHvut: (periodYear) => call<BooksHvut>('GET', `/books/hvut?${qs({ period: periodYear ? String(periodYear) : undefined })}`),
    booksRecordHvut: (h) => call<{ id: string; totalCents: number }>('POST', '/books/hvut', h),
    booksVoidHvut: async (id) => void (await call('POST', `/books/hvut/${encodeURIComponent(id)}/void`, {})),
    books1099: (year, threshold) => call<Books1099>('GET', `/books/1099?${qs({ year: String(year), threshold: threshold === undefined ? undefined : String(threshold) })}`),
    books1099Csv: (year, threshold) => call<string>('GET', `/books/1099?${qs({ year: String(year), threshold: threshold === undefined ? undefined : String(threshold), format: 'csv' })}`),
    booksTaxWorksheet: (q) => call<BooksTaxWorksheet>('GET', `/books/tax-worksheet?${qs({ form: q.form, year: String(q.year), basis: q.basis })}`),
    booksMapTaxLine: async (m) => void (await call('PUT', '/books/tax-worksheet/mappings', m)),
    booksPayroll: (year) => call<BooksPayroll>('GET', `/books/payroll?${qs({ year: year ? String(year) : undefined })}`),
    booksAddEmployee: (e) => call<{ id: string }>('POST', '/books/payroll/employees', e),
    booksUpdateEmployee: async (id, e) => void (await call('PATCH', `/books/payroll/employees/${encodeURIComponent(id)}`, e)),
    booksRecordRun: (r) => call<{ id: string }>('POST', '/books/payroll/runs', r),
    booksVoidRun: async (id) => void (await call('POST', `/books/payroll/runs/${encodeURIComponent(id)}/void`, {})),
    booksRecordRemittance: (r) => call<{ id: string }>('POST', '/books/payroll/remittances', r),
    booksVoidRemittance: async (id) => void (await call('POST', `/books/payroll/remittances/${encodeURIComponent(id)}/void`, {})),
    booksCutoverPreview: (b) => call<BooksCutoverPreview>('POST', '/books/cutover/preview', b),
    booksCutover: (b) => call<{ id: string; posted: number; plugCents: number; bills: number }>('POST', '/books/cutover', b),
    booksCutovers: async () => (await call<{ cutovers: BooksCutover[] }>('GET', '/books/cutovers')).cutovers,
    booksUndoCutover: async (id) => void (await call('POST', `/books/cutovers/${encodeURIComponent(id)}/undo`, {})),
    booksMonth: (period) => call<BooksMonth>('GET', `/books/months/${encodeURIComponent(period)}`),
    booksCloseMonth: (period) => call<{ closedThrough: string; warnings: string[] }>('POST', `/books/months/${encodeURIComponent(period)}/close`, {}),
    booksMonthCloses: async () => (await call<{ closes: BooksMonthClose[] }>('GET', '/books/months')).closes,
    // A ZIP: read as bytes, not text.
    async booksExport(from, to) {
      const res = await fetch(`${apiBase()}/v1/books/export?${qs({ from, to })}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }).catch(() => null);
      if (!res) throw new ApiError(0, "Can't reach the HaulBook server. Check your connection.");
      if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as any).error ?? 'The export didn’t work.');
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}

/** This phone's Expo push token, per signed-in user (live server only). */
export const pushDevices = {
  register: (token: string, b: { token: string; platform: string; appVersion: string; lang: 'en' | 'es' }) => request(token, 'POST', '/me/push-devices', b),
  unregister: (token: string, pushToken: string) => request(token, 'DELETE', `/me/push-devices/${encodeURIComponent(pushToken)}`),
  denied: (token: string) => request(token, 'POST', '/me/push-devices', { permission: 'denied' }),
};

export type OfficeEvent = 'extra_reported' | 'pod_arrived' | 'scan_unmatched' | 'load_delivered';
export type NotifyPrefs = Record<OfficeEvent, boolean>;
/** Plan 07 alerts (off until turned on). */
export type GpsEvent = 'truck_arrived' | 'free_time_ending';
type PrefsAnswer = { prefs: NotifyPrefs; gps?: Record<GpsEvent, boolean>; configured: boolean };
/** Office pushes this user gets on their phone. */
export const notificationPrefs = {
  get: (token: string) => request<PrefsAnswer>(token, 'GET', '/me/notifications'),
  save: (token: string, patch: Partial<NotifyPrefs & Record<GpsEvent, boolean>>) => request<PrefsAnswer>(token, 'PATCH', '/me/notifications', patch),
};

/** Plan 07: the phone's trip location module talks to the server through these (also from the background task). */
export const tripLocationApi = {
  active: (token: string) => request<{ on: boolean; reason: string | null; loads: { loadId: string; loadNumber: string; status: string; regions: { identifier: string; latitude: number; longitude: number; radius: number; place?: string }[]; share?: { until: string } | null }[] }>(token, 'GET', '/me/trip-location'),
  /** Plan 08: this phone's location permission, so the office card can say "location off on driver's phone". */
  level: (token: string, level: string) => request<{ ok: boolean }>(token, 'POST', '/me/location-level', { level }).then(() => undefined),
  /** ok / stop (the server won't take location for this load) / drop (refused as bad) / retry (no signal or server trouble). */
  async upload(token: string, loadId: string, body: unknown, batchId: string): Promise<'ok' | 'stop' | 'drop' | 'retry'> {
    try {
      await request(token, 'POST', `/loads/${loadId}/location`, body, { 'idempotency-key': batchId });
      return 'ok';
    } catch (e) {
      if (!(e instanceof ApiError) || e.status === 0 || e.status >= 500 || e.status === 401) return 'retry';
      if (e.status === 409 || e.status === 403 || e.status === 404 || e.status === 402) return 'stop';
      return 'drop';
    }
  },
};

/** The owner deletes the company (App Store rule): every login stops at once, the data purge is queued. */
export const companyDeletion = {
  allowed: (token: string) => request<{ canDelete: boolean }>(token, 'GET', '/me/company/deletion'),
  request: (token: string, confirm: string) => request<{ ok: boolean; purgeAfterDays: number }>(token, 'POST', '/me/company/delete', { confirm }),
};

// ---------------------------------------------------------------- factor statements and billing speed

export type FactorField = 'invoiceNumber' | 'loadNumber' | 'scheduleNumber' | 'debtor' | 'status' | 'invoiceAmount' | 'advance' | 'reserve' | 'fees' | 'paidAmount' | 'fundedDate' | 'paidDate' | 'date';
export interface FactorImport {
  id: string; factor: string; filename: string; source: 'upload' | 'email'; fromAddr: string | null; status: 'preview' | 'applied' | 'undone';
  summary: { rows: number; funded: number; paid: number; chargebacks: number; skipped: number; undone?: number; keptAsIs?: string[] } | null;
  fileUrl: string | null; createdAt: string; createdBy: string | null; appliedAt: string | null; appliedBy: string | null; undoneAt: string | null; undoneBy: string | null;
}
export interface FactorRow {
  line: number; invoiceNumber: string; loadNumber: string; scheduleNumber: string; debtor: string; status: string;
  invoiceAmount: number | null; advance: number | null; reserve: number | null; fees: number | null; paidAmount: number | null;
  fundedDate: string | null; paidDate: string | null; date: string | null; kind: 'funded' | 'paid' | 'chargeback' | null;
  match: { invoiceId: string; number: string; loadNumber: string; broker: string; total: number; status: string; tier: 'invoice' | 'load' | 'amount' | 'picked' } | null;
  candidates: { invoiceId: string; number: string; loadNumber: string; total: number }[];
  action: 'fund' | 'pay' | 'chargeback' | 'none'; note: string;
}
export interface FactorPreview extends FactorImport {
  headers: string[]; mapping: Partial<Record<FactorField, string>>; layout: 'given' | 'saved' | 'guessed'; sameFileAppliedAt: string | null; problems: string[];
  counts: { rows: number; fund: number; pay: number; chargeback: number; none: number; unmatched: number };
  rows: FactorRow[];
}
export interface FactorProblem { invoiceId: string; number: string; loadId: string; loadNumber: string; problem: string; at: string; total: number }
export type FactorPick = { pick?: Record<number, string>; skip?: number[] };

/** Billing › Invoiced › Import factor statement. Needs the live server. */
export const factorApi = {
  list: (token: string) => request<{ imports: FactorImport[]; fields: { key: FactorField; label: string }[] }>(token, 'GET', '/factor/imports'),
  upload: (token: string, b: { file?: string; csv?: string; filename?: string; factor?: string }) => request<FactorPreview>(token, 'POST', '/factor/imports', b),
  get: (token: string, id: string) => request<FactorPreview>(token, 'GET', `/factor/imports/${id}`),
  preview: (token: string, id: string, b: { mapping?: Partial<Record<FactorField, string>>; factor?: string } & FactorPick) => request<FactorPreview>(token, 'POST', `/factor/imports/${id}/preview`, b),
  apply: (token: string, id: string, b: FactorPick) => request<FactorImport>(token, 'POST', `/factor/imports/${id}/apply`, b),
  undo: (token: string, id: string) => request<{ undone: number; keptAsIs: string[]; status: string }>(token, 'POST', `/factor/imports/${id}/undo`),
  clearProblem: (token: string, invoiceId: string) => request<{ ok: boolean }>(token, 'POST', `/invoices/${invoiceId}/factor-problem/clear`),
};

export type BlockerKind = 'missing_rate_con' | 'missing_pod' | 'unsigned' | 'rescan' | 'missing_page' | 'missing_doc' | 'extras' | 'ready_not_billed';
export interface SpeedStats { loads: number; billed: number; medianDays: number | null; sameDayPct: number | null; driverHours: number; officeHours: number }
export interface SpeedBlocker { kind: BlockerKind; label: string; waitingOn: 'driver' | 'office'; who: string; openedAt: string; closedAt: string | null; hours: number }
export interface SpeedLoad {
  loadId: string; loadNumber: string; broker: string; driver: string; invoiceNumber: string | null; deliveredAt: string; deliveredEstimated: boolean;
  paperworkCompleteAt: string | null; exportedAt: string | null; submittedAt: string | null; billedAt: string | null; fundedAt: string | null; paidAt: string | null;
  daysToBill: number | null; sameDay: boolean; held: boolean; driverHours: number; officeHours: number; blockers: SpeedBlocker[];
}
export type SpeedPeriod = 'this_month' | 'last_month' | '30d' | '90d';
export interface SpeedGroup extends SpeedStats { id: string; name: string; topBlocker: { kind: BlockerKind; label: string; hours: number } | null }
export interface BillingSpeed {
  asOf: string; timeZone: string; period: SpeedPeriod; current: SpeedStats; thisMonth: SpeedStats; lastMonth: SpeedStats;
  clean: { loads: number; medianDays: number | null; officeHours: number | null; driverHours: number | null };
  held: { loads: number; medianDays: number | null; officeHours: number | null; driverHours: number | null };
  topBlockers: { kind: BlockerKind; label: string; waitingOn: 'driver' | 'office'; loads: number; open: number; hours: number }[];
  readyNotBilled: { hours: number; loads: number; open: number } | null;
  byBroker: SpeedGroup[]; byDriver: SpeedGroup[]; loads: SpeedLoad[];
}
export interface TodayBilling { billing: SpeedStats & { line: string | null }; factorProblems: FactorProblem[]; pendingStatements: number }

/** Billing › Billing speed, and the line on Today. */
export const billingSpeedApi = {
  report: (token: string, period: SpeedPeriod) => request<BillingSpeed>(token, 'GET', `/reports/billing-speed?period=${period}`),
  csv: (token: string, period: SpeedPeriod, rows: 'loads' | 'blockers') => request<string>(token, 'GET', `/reports/billing-speed.csv?period=${period}&rows=${rows}`),
  today: (token: string) => request<TodayBilling>(token, 'GET', '/reports/billing-speed/today'),
};
