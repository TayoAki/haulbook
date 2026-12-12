// In-app feedback calls. Kept out of HaulbookApi: the offline demo keeps feedback on this device ("Sent (demo)"),
// and a live send with no signal waits in the outbox like a scan.
import { Platform } from 'react-native';
import type { FeedbackImpact, FeedbackStatus, FeedbackType } from '../lib/feedbackCore';
import { ApiError, apiBase } from './http';
import type { StoredSession } from './session';

export type FeedbackPayload = ReturnType<typeof import('../lib/feedbackCore').payloadOf>;

export interface SentFeedback {
  id: string; type: FeedbackType; impact: FeedbackImpact | null; message: string; trying: string | null; screen: string | null; route: string | null;
  status: FeedbackStatus; statusLabel: string; reply: string | null; statusChangedAt: string | null; createdAt: string; userName: string | null; role: string; hasScreenshot: boolean;
}

async function send<T>(token: string | null, method: string, path: string, body?: FormData | object): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/v1${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && !isForm ? { 'content-type': 'application/json' } : {}) },
      body: body ? (isForm ? (body as FormData) : JSON.stringify(body)) : undefined,
    });
  } catch {
    throw new ApiError(0, "Can't reach the HaulBook server. Check your connection.");
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`, data);
  return data as T;
}

/** Web capture: a data URL in the JSON. Native photo: multipart with the file. */
function bodyFor(payload: FeedbackPayload, screenshot?: string | null): FormData | object {
  if (!screenshot) return payload;
  if (screenshot.startsWith('data:')) return { ...payload, screenshot };
  // Web screenshots are always data URLs (see toDataUrl in components/Feedback.tsx); a file uri is a phone photo.
  if (Platform.OS === 'web') return payload;
  const fd = new FormData();
  fd.append('payload', JSON.stringify(payload));
  const type = screenshot.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
  fd.append('screenshot', { uri: screenshot, name: type === 'image/png' ? 'screenshot.png' : 'screenshot.jpg', type } as unknown as Blob);
  return fd;
}

// ---- offline demo: kept on this device
const DEMO_KEY = 'haulbook.feedback.demo';
let demoMemory: SentFeedback[] = [];
function readDemo(): SentFeedback[] {
  try { if (Platform.OS === 'web') return JSON.parse(globalThis.localStorage?.getItem(DEMO_KEY) ?? '[]'); } catch { /* private mode */ }
  return demoMemory;
}
function writeDemo(list: SentFeedback[]) {
  demoMemory = list;
  try { if (Platform.OS === 'web') globalThis.localStorage?.setItem(DEMO_KEY, JSON.stringify(list)); } catch { /* private mode */ }
}

export const feedbackApi = {
  /** Signed in (live): office or driver. Offline demo: stored on this device. */
  async send(session: StoredSession, payload: FeedbackPayload, screenshot?: string | null): Promise<{ id: string; demo?: boolean }> {
    if (session.mode !== 'live' || !session.token) {
      const item: SentFeedback = {
        id: `demo-${Date.now().toString(36)}`, type: payload.type, impact: payload.impact ?? null, message: payload.message, trying: payload.trying ?? null,
        screen: payload.context.screen, route: payload.context.route, status: 'new', statusLabel: 'New', reply: null, statusChangedAt: null,
        createdAt: new Date().toISOString(), userName: session.name ?? null, role: session.role, hasScreenshot: !!screenshot,
      };
      writeDemo([item, ...readDemo()].slice(0, 50));
      return { id: item.id, demo: true };
    }
    return send(session.token, 'POST', '/feedback', bodyFor(payload, screenshot));
  },
  /** Sign-in screen: no account, email required. */
  sendPublic: (payload: FeedbackPayload, screenshot?: string | null) => send<{ id: string }>(null, 'POST', '/feedback/public', bodyFor(payload, screenshot)),
  /** Office: the company's items and their status. Drivers: their own. */
  async list(session: StoredSession | null): Promise<SentFeedback[]> {
    if (!session) return [];
    if (session.mode !== 'live' || !session.token) return readDemo();
    return (await send<{ items: SentFeedback[] }>(session.token, 'GET', '/feedback')).items;
  },
};
