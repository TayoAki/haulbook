import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { getApi, mockApi, resetOfflineDemo, setApi, type AccessorialReport, type DocumentReview, type FtpSettings, type NewLoad, type PacketExport, type Snapshot } from '../api';
import { ApiError, httpApi, type AuthResult } from '../api/http';
import { feedbackApi } from '../api/feedback';
import { loadSession, saveSession, type StoredSession } from '../api/session';
import { readiness, type Readiness } from '../lib/billing';
import { useLang } from '../lib/i18n';
import { pushFor } from '../lib/push';
import type { PushStatus } from '../lib/pushCore';
import { enqueue, newKey, noteFailure, readJobs, removeJob, type OutboxJob } from '../lib/outbox';
import { sendOrQueue, type EsignPayload } from '../lib/esignCore';
import { TripLocation } from '../lib/tripLocation';
import type { Accessorial, Broker, CreditStatus, DocPage, DocType, Driver, ESignRecord, FuelEntry, FmcsaCheck, Load, LoadDocument, Role, Settings, SubmitMethod } from '../types';

export type Session = StoredSession;
/** An upload that had no signal: saved on the phone, sent later by the outbox. */
export type Queued = { queued: true };
export const isQueued = (x: unknown): x is Queued => !!x && (x as Queued).queued === true;
const offline = (e: unknown) => e instanceof ApiError && e.status === 0;

interface Store {
  /** True once the saved session has been read and, if signed in, the first data has loaded. */
  ready: boolean;
  loading: boolean;
  error: string | null;
  data: Snapshot;
  session: Session | null;
  signInLive(r: AuthResult, opts?: { demo?: boolean }): Promise<void>;
  signInOffline(role: Role, driverId?: string): Promise<void>;
  signOut(): Promise<void>;
  /** After the explainer card: ask the phone for permission and register it. */
  enablePush(): Promise<PushStatus>;
  refresh(): Promise<void>;
  // selectors
  load(id: string): Load | undefined;
  readinessOf(load: Load): Readiness;
  // actions
  createLoad(input: NewLoad, rateCon?: DocPage[]): Promise<Load>;
  updateLoad(id: string, patch: Partial<Load>): Promise<void>;
  /** esign: the receiver signed on this phone (plan 06). Offline, it waits in the outbox like any scan. */
  addDocument(loadId: string, type: DocType, pages: DocPage[], ocrText?: string, esign?: EsignPayload): Promise<LoadDocument | Queued>;
  /** Office: the full e-sign record and its event log. */
  esignRecord(documentId: string): Promise<ESignRecord>;
  uploadScan(type: DocType, pages: DocPage[], ocrText?: string): Promise<LoadDocument | Queued>;
  reviewDocument(id: string, review: DocumentReview): Promise<void>;
  reportAccessorial(r: AccessorialReport): Promise<'sent' | 'queued'>;
  /** A fuel receipt (IFTA). With no signal it waits in the outbox. */
  addFuel(entry: FuelEntry, receipt: DocPage[], ocrText?: string): Promise<'sent' | 'queued'>;
  reviewAccessorial(id: string, patch: Partial<Accessorial>): Promise<void>;
  draftInvoice(loadId: string): Promise<void>;
  sendPackets(loadIds: string[], method: SubmitMethod): Promise<void>;
  markPaid(invoiceId: string, amount?: number, note?: string): Promise<void>;
  unmarkPaid(invoiceId: string): Promise<void>;
  exportPackets(loadIds: string[]): Promise<PacketExport>;
  markSubmitted(invoiceIds: string[], reference?: string): Promise<void>;
  markFunded(invoiceId: string, amount?: number, split?: { fee?: number; reserve?: number }): Promise<void>;
  voidInvoice(invoiceId: string, reason: string): Promise<void>;
  syncQuickBooks(invoiceId: string, opts?: { usePrefix?: boolean }): Promise<void>;
  requestPaperwork(loadId: string, types: DocType[], note?: string): Promise<void>;
  closePaperworkRequest(id: string): Promise<void>;
  /** Uploads waiting for signal. */
  outbox: OutboxJob[];
  flushOutbox(): Promise<void>;
  dropOutboxJob(id: string): void;
  updateSettings(patch: Partial<Settings> & { companyName?: string; mcNumber?: string }): Promise<void>;
  saveFactorFtp(cfg: FtpSettings): Promise<void>;
  addDriver(input: { name: string; phone: string; pin: string; truck?: string; emails?: string[]; confirmExtraSeat?: boolean }): Promise<Driver>;
  updateDriver(id: string, patch: Partial<Driver> & { pin?: string }): Promise<void>;
  addBroker(input: { name: string; email?: string; mc?: string; termsDays?: number; needsPaperPod?: boolean; autoTrackingLink?: boolean }): Promise<Broker>;
  updateBroker(id: string, patch: { name?: string; email?: string; mc?: string; termsDays?: number; needsPaperPod?: boolean; autoTrackingLink?: boolean }): Promise<void>;
  resendInvoice(invoiceId: string, to?: string): Promise<void>;
  // Rate cons by email
  dismissRateConDraft(id: string): Promise<void>;
  attachRateConDraft(id: string, loadId?: string): Promise<void>;
  sampleRateConDraft(): Promise<void>;
  rotateInboundAddress(): Promise<void>;
  dismissEmailVerification(id: string): Promise<void>;
  checkBrokerFmcsa(id: string): Promise<{ check: FmcsaCheck | null; broker: Broker }>;
  recordBrokerCredit(id: string, input: { status: CreditStatus; source?: string; note?: string }): Promise<Broker>;
}

const empty: Snapshot = {
  loads: [], documents: [], accessorials: [], invoices: [], drivers: [], brokers: [],
  settings: undefined as unknown as Settings,
};

const Ctx = createContext<Store | null>(null);
const POLL_MS = 20_000;

export function AppStoreProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<Snapshot>(empty);
  const [ready, setReady] = useState(false);
  /** The saved sign-in is back (or there is none). Screens render only after this, so the first call they make goes to the right server. */
  const [restored, setRestored] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const sessionRef = useRef<Session | null>(null);
  // eslint-disable-next-line react-hooks/refs -- callbacks made earlier read the latest session from this ref
  sessionRef.current = session;
  const [outbox, setOutbox] = useState<OutboxJob[]>(() => readJobs());
  const flushing = useRef(false);
  const { lang } = useLang();

  const signOut = useCallback(async () => {
    // This phone stops getting this user's pushes (shared company phones).
    const prev = sessionRef.current;
    if (prev?.mode === 'live' && prev.token) await pushFor(prev.token).disable();
    // Plan 07: nothing is recorded for a signed-out phone.
    await TripLocation.stop().catch(() => undefined);
    TripLocation.setToken(null);
    setSession(null);
    setData(empty);
    setApi(mockApi);
    await saveSession(null);
  }, []);

  const refresh = useCallback(async () => {
    if (!sessionRef.current) return;
    try {
      setLoading(true);
      setData(await getApi().snapshot());
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) await signOut();
      else setError(e instanceof Error ? e.message : 'Could not load data');
    } finally {
      setLoading(false);
    }
  }, [signOut]);

  const start = useCallback(
    async (s: Session) => {
      setApi(s.mode === 'live' && s.token ? httpApi(s.token) : mockApi);
      sessionRef.current = s;
      setSession(s);
      await saveSession(s);
      await refresh();
    },
    [refresh],
  );

  // Restore the last session on launch. start() points getApi() at the live server before its first await, so screens
  // can mount right away; the data itself keeps loading (no wait on the network: a driver with no signal still gets in).
  useEffect(() => {
    (async () => {
      const s = await loadSession();
      if (s) {
        const loading = start(s);
        setRestored(true);
        await loading;
      } else setRestored(true);
      setReady(true);
    })();
  }, [start]);

  // Phones re-register on start and when the driver switches language, so pushes come in the right language.
  useEffect(() => {
    if (session?.mode === 'live' && session.token) pushFor(session.token).sync(lang);
  }, [session?.mode, session?.token, lang]);

  // Plan 07: drivers' phones arm (or stop) location for the loads the server says are active. Re-checked on every sync.
  useEffect(() => {
    if (session?.mode !== 'live' || session.role !== 'driver' || !session.token) return;
    TripLocation.setToken(session.token);
    TripLocation.watchStops(true).catch(() => undefined);
  }, [session?.mode, session?.role, session?.token]);

  // Send whatever the outbox is holding. Stops at the first "no signal"; a job the server refuses keeps its reason.
  const flushOutbox = useCallback(async () => {
    if (flushing.current || sessionRef.current?.mode !== 'live') return;
    flushing.current = true;
    let sent = 0;
    try {
      for (const job of readJobs()) {
        try {
          const api = getApi();
          if (job.kind === 'document') await api.addDocument(job.loadId, job.type, job.pages, 'driver', job.ocrText, job.id, job.esign);
          else if (job.kind === 'scan') await api.uploadScan(job.type, job.pages, 'driver', job.ocrText, job.id);
          else if (job.kind === 'fuel') await api.addFuel(job.entry, job.pages, job.ocrText, job.id);
          else if (job.kind === 'feedback') await feedbackApi.send(sessionRef.current!, job.payload, job.pages[0]?.uri);
          else await api.reportAccessorial(job.report, job.id);
          removeJob(job.id);
          sent++;
        } catch (e) {
          noteFailure(job.id, e instanceof Error ? e.message : 'Failed');
          if (offline(e)) break;
        }
      }
    } finally {
      flushing.current = false;
      setOutbox(readJobs());
      if (sent) await refresh();
    }
  }, [refresh]);

  // Keep the office inbox and driver load list current: poll while open, refresh when the app comes back.
  useEffect(() => {
    if (!session) return;
    const tick = () => {
      refresh();
      flushOutbox();
      if (sessionRef.current?.mode === 'live' && sessionRef.current.role === 'driver') TripLocation.watchStops().catch(() => undefined);
    };
    const t = setInterval(tick, POLL_MS);
    const sub = AppState.addEventListener('change', (st) => st === 'active' && tick());
    return () => {
      clearInterval(t);
      sub.remove();
    };
  }, [session, refresh]);

  // Every mutation goes to the API, then we re-read.
  const after = useCallback(
    <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
      async (...a: A) => {
        const r = await fn(...a);
        await refresh();
        return r;
      },
    [refresh],
  );

  const role = (): Role => sessionRef.current?.role ?? 'office';

  /** Try now; with no signal, keep it in the outbox (same key, so a late success can't duplicate). */
  const orQueue = useCallback(
    async <R,>(send: (key: string) => Promise<R>, job: (key: string) => Omit<OutboxJob, 'createdAt' | 'tries'>): Promise<R | Queued> => {
      const r = await sendOrQueue(send, job, { newKey, enqueue: (j) => enqueue(j as any), isOffline: (e) => offline(e) && sessionRef.current?.mode === 'live' });
      if (isQueued(r)) setOutbox(readJobs());
      else await refresh();
      return r;
    },
    [refresh],
  );

  const value = useMemo<Store>(
    () => ({
      ready,
      loading,
      error,
      data,
      session,
      signInLive: (r, opts) =>
        start({ mode: 'live', token: r.token, role: r.user.role, driverId: r.user.driverId, userId: r.user.id, name: r.user.name, demo: opts?.demo }),
      signInOffline: async (r, driverId) => {
        resetOfflineDemo();
        await start({ mode: 'offline', role: r, driverId, demo: true });
      },
      signOut,
      enablePush: async () => {
        const s = sessionRef.current;
        return s?.mode === 'live' && s.token ? pushFor(s.token).enable(lang) : 'unsupported';
      },
      refresh,
      load: (id) => data.loads.find((l) => l.id === id),
      readinessOf: (load) => readiness(load, data.documents, data.accessorials),
      createLoad: after((input: NewLoad, rateCon?: DocPage[]) => getApi().createLoad(input, rateCon)),
      updateLoad: after(async (id: string, patch: Partial<Load>) => void (await getApi().updateLoad(id, patch))),
      addDocument: (loadId: string, type: DocType, pages: DocPage[], ocrText?: string, esign?: EsignPayload) =>
        orQueue((k) => getApi().addDocument(loadId, type, pages, role(), ocrText, k, esign), (k) => ({ id: k, kind: 'document', loadId, type, pages, ocrText, ...(esign ? { esign } : {}) })),
      esignRecord: (id: string) => getApi().esignRecord(id),
      uploadScan: (type: DocType, pages: DocPage[], ocrText?: string) =>
        orQueue((k) => getApi().uploadScan(type, pages, role(), ocrText, k), (k) => ({ id: k, kind: 'scan', type, pages, ocrText })),
      reviewDocument: after(async (id: string, r: DocumentReview) => void (await getApi().reviewDocument(id, r))),
      reportAccessorial: async (r: AccessorialReport) =>
        isQueued(await orQueue((k) => getApi().reportAccessorial(r, k), (k) => ({ id: k, kind: 'extra', report: r }))) ? 'queued' : 'sent',
      addFuel: async (entry: FuelEntry, receipt: DocPage[], ocrText?: string) =>
        isQueued(await orQueue((k) => getApi().addFuel(entry, receipt, ocrText, k), (k) => ({ id: k, kind: 'fuel', entry, pages: receipt, ocrText }))) ? 'queued' : 'sent',
      reviewAccessorial: after(async (id: string, patch: Partial<Accessorial>) => void (await getApi().reviewAccessorial(id, patch))),
      draftInvoice: after(async (loadId: string) => void (await getApi().draftInvoice(loadId))),
      sendPackets: after(async (ids: string[], m: SubmitMethod) => void (await getApi().sendPackets(ids, m))),
      markPaid: after(async (id: string, amount?: number, note?: string) => void (await getApi().markPaid(id, amount, note))),
      unmarkPaid: after(async (id: string) => void (await getApi().unmarkPaid(id))),
      exportPackets: after((ids: string[]) => getApi().exportPackets(ids)),
      markSubmitted: after(async (ids: string[], ref?: string) => void (await getApi().markSubmitted(ids, ref))),
      markFunded: after(async (id: string, amount?: number, split?: { fee?: number; reserve?: number }) => void (await getApi().markFunded(id, amount, split))),
      voidInvoice: after(async (id: string, reason: string) => void (await getApi().voidInvoice(id, reason))),
      syncQuickBooks: after(async (id: string, opts?: { usePrefix?: boolean }) => void (await getApi().syncQuickBooks(id, opts))),
      requestPaperwork: after(async (loadId: string, types: DocType[], note?: string) => void (await getApi().requestPaperwork(loadId, types, note))),
      closePaperworkRequest: after(async (id: string) => void (await getApi().closePaperworkRequest(id))),
      outbox,
      flushOutbox,
      dropOutboxJob: (id: string) => { removeJob(id); setOutbox(readJobs()); },
      updateSettings: after(async (p: Partial<Settings>) => void (await getApi().updateSettings(p))),
      saveFactorFtp: after(async (cfg: FtpSettings) => void (await getApi().saveFactorFtp(cfg))),
      addDriver: after((input: { name: string; phone: string; pin: string; truck?: string; emails?: string[]; confirmExtraSeat?: boolean }) => getApi().addDriver(input)),
      updateDriver: after(async (id: string, patch: Partial<Driver> & { pin?: string }) => void (await getApi().updateDriver(id, patch))),
      addBroker: after((input: { name: string; email?: string; mc?: string; termsDays?: number; needsPaperPod?: boolean; autoTrackingLink?: boolean }) => getApi().addBroker(input)),
      updateBroker: after(async (id: string, patch: { name?: string; email?: string; mc?: string; termsDays?: number; needsPaperPod?: boolean; autoTrackingLink?: boolean }) => void (await getApi().updateBroker(id, patch))),
      resendInvoice: after(async (id: string, to?: string) => void (await getApi().resendInvoice(id, to))),
      dismissRateConDraft: after((id: string) => getApi().dismissRateConDraft(id)),
      attachRateConDraft: after((id: string, loadId?: string) => getApi().attachRateConDraft(id, loadId)),
      sampleRateConDraft: after(() => getApi().sampleRateConDraft()),
      rotateInboundAddress: after(() => getApi().rotateInboundAddress()),
      dismissEmailVerification: after((id: string) => getApi().dismissEmailVerification(id)),
      checkBrokerFmcsa: after((id: string) => getApi().checkBrokerFmcsa(id)),
      recordBrokerCredit: after((id: string, input: { status: CreditStatus; source?: string; note?: string }) => getApi().recordBrokerCredit(id, input)),
    }),
    [ready, loading, error, data, session, start, signOut, refresh, after, orQueue, outbox, flushOutbox, lang],
  );

  // Opened from a link or refreshed: hold the screens until the saved sign-in is back (milliseconds), so none of them
  // loads from the offline demo first ("needs the live server", "Broker not found", "Fuel tracking is off").
  return <Ctx.Provider value={value}>{restored ? children : null}</Ctx.Provider>;
}

export function useStore() {
  const s = useContext(Ctx);
  if (!s) throw new Error('useStore outside AppStoreProvider');
  return s;
}
