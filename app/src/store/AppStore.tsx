import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { getApi, mockApi, resetOfflineDemo, setApi, type AccessorialReport, type DocumentReview, type FtpSettings, type NewLoad, type Snapshot } from '../api';
import { ApiError, httpApi, type AuthResult } from '../api/http';
import { loadSession, saveSession, type StoredSession } from '../api/session';
import { readiness, type Readiness } from '../lib/billing';
import type { Accessorial, Broker, DocPage, DocType, Driver, Load, LoadDocument, Role, Settings, SubmitMethod } from '../types';

export type Session = StoredSession;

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
  refresh(): Promise<void>;
  // selectors
  load(id: string): Load | undefined;
  readinessOf(load: Load): Readiness;
  // actions
  createLoad(input: NewLoad, rateCon?: DocPage[]): Promise<Load>;
  updateLoad(id: string, patch: Partial<Load>): Promise<void>;
  addDocument(loadId: string, type: DocType, pages: DocPage[], ocrText?: string): Promise<LoadDocument>;
  uploadScan(type: DocType, pages: DocPage[], ocrText?: string): Promise<LoadDocument>;
  reviewDocument(id: string, review: DocumentReview): Promise<void>;
  reportAccessorial(r: AccessorialReport): Promise<void>;
  reviewAccessorial(id: string, patch: Partial<Accessorial>): Promise<void>;
  draftInvoice(loadId: string): Promise<void>;
  sendPackets(loadIds: string[], method: SubmitMethod): Promise<void>;
  markPaid(invoiceId: string): Promise<void>;
  updateSettings(patch: Partial<Settings> & { companyName?: string; mcNumber?: string }): Promise<void>;
  saveFactorFtp(cfg: FtpSettings): Promise<void>;
  addDriver(input: { name: string; phone: string; pin: string; truck?: string }): Promise<Driver>;
  updateDriver(id: string, patch: Partial<Driver> & { pin?: string }): Promise<void>;
  addBroker(input: { name: string; email?: string; mc?: string }): Promise<Broker>;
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
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;

  const signOut = useCallback(async () => {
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

  // Restore the last session on launch.
  useEffect(() => {
    (async () => {
      const s = await loadSession();
      if (s) await start(s);
      setReady(true);
    })();
  }, [start]);

  // Keep the office inbox and driver load list current: poll while open, refresh when the app comes back.
  useEffect(() => {
    if (!session) return;
    const t = setInterval(refresh, POLL_MS);
    const sub = AppState.addEventListener('change', (st) => st === 'active' && refresh());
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

  const value = useMemo<Store>(
    () => ({
      ready,
      loading,
      error,
      data,
      session,
      signInLive: (r, opts) =>
        start({ mode: 'live', token: r.token, role: r.user.role, driverId: r.user.driverId, name: r.user.name, demo: opts?.demo }),
      signInOffline: async (r, driverId) => {
        resetOfflineDemo();
        await start({ mode: 'offline', role: r, driverId, demo: true });
      },
      signOut,
      refresh,
      load: (id) => data.loads.find((l) => l.id === id),
      readinessOf: (load) => readiness(load, data.documents, data.accessorials),
      createLoad: after((input: NewLoad, rateCon?: DocPage[]) => getApi().createLoad(input, rateCon)),
      updateLoad: after(async (id: string, patch: Partial<Load>) => void (await getApi().updateLoad(id, patch))),
      addDocument: after((loadId: string, type: DocType, pages: DocPage[], ocrText?: string) => getApi().addDocument(loadId, type, pages, role(), ocrText)),
      uploadScan: after((type: DocType, pages: DocPage[], ocrText?: string) => getApi().uploadScan(type, pages, role(), ocrText)),
      reviewDocument: after(async (id: string, r: DocumentReview) => void (await getApi().reviewDocument(id, r))),
      reportAccessorial: after(async (r: AccessorialReport) => void (await getApi().reportAccessorial(r))),
      reviewAccessorial: after(async (id: string, patch: Partial<Accessorial>) => void (await getApi().reviewAccessorial(id, patch))),
      draftInvoice: after(async (loadId: string) => void (await getApi().draftInvoice(loadId))),
      sendPackets: after(async (ids: string[], m: SubmitMethod) => void (await getApi().sendPackets(ids, m))),
      markPaid: after(async (id: string) => void (await getApi().markPaid(id))),
      updateSettings: after(async (p: Partial<Settings>) => void (await getApi().updateSettings(p))),
      saveFactorFtp: after(async (cfg: FtpSettings) => void (await getApi().saveFactorFtp(cfg))),
      addDriver: after((input: { name: string; phone: string; pin: string; truck?: string }) => getApi().addDriver(input)),
      updateDriver: after(async (id: string, patch: Partial<Driver> & { pin?: string }) => void (await getApi().updateDriver(id, patch))),
      addBroker: after((input: { name: string; email?: string; mc?: string }) => getApi().addBroker(input)),
    }),
    [ready, loading, error, data, session, start, signOut, refresh, after],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStore() {
  const s = useContext(Ctx);
  if (!s) throw new Error('useStore outside AppStoreProvider');
  return s;
}
