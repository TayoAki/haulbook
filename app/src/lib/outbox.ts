// Offline outbox: scans and extra charges taken without signal are kept on the phone and sent when it's back.
// Each job carries an idempotency key, so a retry after a timeout can never create a duplicate on the server.
import { Platform } from 'react-native';
import type { AccessorialReport } from '../api';
import type { FeedbackPayload } from '../api/feedback';
import type { DocPage, DocType, FuelEntry } from '../types';
import type { EsignPayload } from './esignCore';

export type OutboxJob =
  | { id: string; kind: 'document'; loadId: string; type: DocType; pages: DocPage[]; ocrText?: string; esign?: EsignPayload; createdAt: string; tries: number; lastError?: string }
  | { id: string; kind: 'scan'; type: DocType; pages: DocPage[]; ocrText?: string; createdAt: string; tries: number; lastError?: string }
  | { id: string; kind: 'extra'; report: AccessorialReport; createdAt: string; tries: number; lastError?: string }
  | { id: string; kind: 'fuel'; entry: FuelEntry; pages: DocPage[]; ocrText?: string; createdAt: string; tries: number; lastError?: string }
  // In-app feedback written with no signal: the form and its context; pages[0] = the screenshot, if any.
  | { id: string; kind: 'feedback'; payload: FeedbackPayload; pages: DocPage[]; createdAt: string; tries: number; lastError?: string };

export const newKey = (): string =>
  globalThis.crypto?.randomUUID?.() ?? `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// ---- storage: a JSON file in the app's documents folder (native), localStorage (web)
let fs: typeof import('expo-file-system') | null = null;
if (Platform.OS !== 'web') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    fs = require('expo-file-system');
  } catch {
    fs = null;
  }
}
const WEB_KEY = 'haulbook.outbox';

function dir() {
  const d = new fs!.Directory(fs!.Paths.document, 'outbox');
  if (!d.exists) d.create({ idempotent: true, intermediates: true });
  return d;
}

export function readJobs(): OutboxJob[] {
  try {
    if (Platform.OS === 'web') return JSON.parse(globalThis.localStorage?.getItem(WEB_KEY) ?? '[]');
    if (!fs) return memory;
    const f = new fs.File(dir(), 'jobs.json');
    return f.exists ? JSON.parse(f.textSync()) : [];
  } catch {
    return [];
  }
}

let memory: OutboxJob[] = [];
function writeJobs(jobs: OutboxJob[]) {
  memory = jobs;
  try {
    if (Platform.OS === 'web') globalThis.localStorage?.setItem(WEB_KEY, JSON.stringify(jobs));
    else if (fs) {
      const f = new fs.File(dir(), 'jobs.json');
      if (!f.exists) f.create();
      f.write(JSON.stringify(jobs));
    }
  } catch {
    // Storage full or unavailable: the job still lives in memory for this session.
  }
}

/** Copy scanned pages out of the cache folder, which the OS may clear, into the outbox folder. */
async function keepPages(pages: DocPage[]): Promise<DocPage[]> {
  if (!fs) return pages;
  const out: DocPage[] = [];
  for (const p of pages) {
    if (!p.uri.startsWith('file:')) { out.push(p); continue; }
    try {
      const src = new fs.File(p.uri);
      const dest = new fs.File(dir(), `${newKey()}-${src.name}`);
      await src.copy(dest);
      out.push({ ...p, uri: dest.uri });
    } catch {
      out.push(p);
    }
  }
  return out;
}

export async function enqueue(job: Omit<OutboxJob, 'createdAt' | 'tries'> & { id: string }) {
  const withPages: any = { ...job, createdAt: new Date().toISOString(), tries: 0 };
  if ('pages' in withPages) withPages.pages = await keepPages(withPages.pages);
  if (withPages.kind === 'extra' && withPages.report?.receipt) withPages.report = { ...withPages.report, receipt: await keepPages(withPages.report.receipt) };
  writeJobs([...readJobs().filter((j) => j.id !== job.id), withPages]);
}

export function removeJob(id: string) {
  const jobs = readJobs();
  const gone = jobs.find((j) => j.id === id);
  writeJobs(jobs.filter((j) => j.id !== id));
  // Clean up the copied pages.
  if (fs && gone) {
    const pages = gone.kind === 'extra' ? gone.report.receipt ?? [] : gone.pages;
    for (const p of pages) if (p.uri.includes('/outbox/')) try { new fs.File(p.uri).delete(); } catch { /* already gone */ }
  }
}

export function noteFailure(id: string, error: string) {
  writeJobs(readJobs().map((j) => (j.id === id ? { ...j, tries: j.tries + 1, lastError: error } : j)));
}
