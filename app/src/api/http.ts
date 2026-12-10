// HaulBook API client: implements HaulbookApi against the server in haulbook-api/.
import { Platform } from 'react-native';
import type { Accessorial, Broker, DocPage, Driver, Invoice, Load, LoadDocument, Settings } from '../types';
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

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function request<T>(token: string | null, method: string, path: string, body?: unknown): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/v1${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body && !isForm ? { 'content-type': 'application/json' } : {}),
      },
      body: isForm ? (body as FormData) : body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, "Can't reach the HaulBook server. Check your connection.");
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`);
  return data as T;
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
}

export const auth = {
  office: (email: string, password: string) => request<AuthResult>(null, 'POST', '/auth/office/login', { email, password }),
  driver: (phone: string, pin: string) => request<AuthResult>(null, 'POST', '/auth/driver/login', { phone, pin }),
  demo: (as: 'office' | 'd1' | 'd2' | 'd3') => request<AuthResult>(null, 'POST', '/auth/demo', { as }),
  resetDemo: () => request<{ ok: boolean }>(null, 'POST', '/auth/demo/reset'),
  setup: (b: { setupKey: string; companyName: string; mcNumber?: string; name: string; email: string; password: string; sampleData?: boolean }) =>
    request<AuthResult>(null, 'POST', '/auth/setup', b),
  health: () => request<{ ok: boolean; ai: boolean; email: boolean; quickbooks: boolean; demo?: boolean }>(null, 'GET', '/health'),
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

    async addDocument(loadId, type, pages, _by, ocrText) {
      const fd = new FormData();
      fd.append('type', type);
      if (ocrText) fd.append('ocrText', ocrText);
      await appendPages(fd, pages);
      return call<LoadDocument>('POST', `/loads/${loadId}/documents`, fd);
    },

    async uploadScan(type, pages, _by, ocrText) {
      const fd = new FormData();
      fd.append('type', type);
      if (ocrText) fd.append('ocrText', ocrText);
      await appendPages(fd, pages);
      return call<LoadDocument>('POST', '/documents', fd);
    },

    reviewDocument: (id, review) => call<LoadDocument>('PATCH', `/documents/${id}`, review),

    async reportAccessorial(report) {
      const { receipt, loadId, ...rest } = report;
      const fd = new FormData();
      fd.append('data', JSON.stringify(rest));
      if (receipt?.length) await appendPages(fd, receipt);
      return call<Accessorial>('POST', `/loads/${loadId}/accessorials`, fd);
    },

    reviewAccessorial: (id, patch) => call<Accessorial>('PATCH', `/accessorials/${id}`, patch),
    draftInvoice: (loadId) => call<Invoice>('POST', `/loads/${loadId}/invoice/draft`),
    sendPackets: (loadIds) => call<Invoice[]>('POST', '/packets/send', { loadIds }),
    markPaid: (id) => call<Invoice>('POST', `/invoices/${id}/paid`),
    packetUrl: async (loadId) => (await call<{ url: string }>('POST', `/loads/${loadId}/packet`)).url,

    async extractRateCon(pages) {
      const fd = new FormData();
      await appendPages(fd, pages);
      return call('POST', '/ai/rate-con', fd);
    },

    updateSettings: (patch) => call<Settings>('PATCH', '/settings', patch),
    saveFactorFtp: (cfg) => call<Settings>('PUT', '/settings/factor-ftp', cfg),
    quickBooksConnectUrl: async () => (await call<{ url: string }>('GET', '/integrations/quickbooks/connect')).url,
    addDriver: (input) => call<Driver>('POST', '/drivers', input),
    updateDriver: (id, patch) => call<Driver>('PATCH', `/drivers/${id}`, patch),
    addBroker: (input) => call<Broker>('POST', '/brokers', input),
  };
}

export const registerPushToken = (token: string, pushToken: string) => request(token, 'POST', '/me/push-token', { token: pushToken });
