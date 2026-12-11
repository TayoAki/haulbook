// Per-broker detention terms and missing POD pages, as the office screens show them. Pure (no React Native), so it is
// tested with bun from api/test/app-detention.test.ts. Same wording as the server (api/src/detention-terms.ts, pagecheck.ts).
import type { DetentionDocReq, DetentionTerms, LoadDocument, PageCheck } from '../types';

export const DOC_REQ_LABELS: Record<DetentionDocReq, string> = {
  in_out_times: 'In and out times on the BOL / POD',
  signed_in_out: 'Signed in/out sheet from the facility',
  gps_record: 'GPS or ELD record of arrival and departure',
  notice_in_time: 'Notice sent before detention starts',
};

export const BLANK_TERMS: DetentionTerms = { freeHours: 2, rate: 75, incrementMinutes: 15, maxAmount: null, noticeMinutes: null, noticeFrom: 'free_end', noticeEmail: '', noticeTo: '', docs: [], note: '' };

const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** "2 h free, then $75/h, up to $300. Notice within 30 min of arrival to tt@broker.com." */
export function termsLine(t: DetentionTerms) {
  let first = `${t.freeHours} h free, then ${money(t.rate)}/h`;
  if (t.incrementMinutes !== 15) first += t.incrementMinutes === 60 ? ' by the whole hour' : ` in ${t.incrementMinutes}-min steps`;
  if (t.maxAmount) first += `, up to ${money(t.maxAmount)}`;
  const parts = [first];
  if (t.noticeMinutes !== null && t.noticeMinutes !== undefined)
    parts.push(`Notice ${t.noticeFrom === 'arrival' ? `within ${t.noticeMinutes} min of arrival` : `${t.noticeMinutes} min before free time ends`}${t.noticeEmail ? ` to ${t.noticeEmail}` : ''}`);
  return parts.join('. ') + '.';
}

/** "Wants: in and out times on the BOL / POD, signed in/out sheet" */
export const docsLine = (t: DetentionTerms) => (t.docs?.length ? `Wants: ${t.docs.map((d) => lowerFirst(DOC_REQ_LABELS[d] ?? d)).join(', ')}` : '');

/** Billing blockers from a POD's page check: missing pages when required, and a signature on a missing page. */
export function pageBlockers(pc: PageCheck | null | undefined): string[] {
  if (!pc?.missing?.length) return [];
  const out: string[] = [];
  if (pc.required || pc.signatureMissing) out.push(pc.note);
  if (pc.signatureMissing) out.push(pc.signatureNote);
  return out;
}

/** What the paperwork rows and the inbox say about a document's pages ('' = nothing missing). */
export function pageProblem(d: Pick<LoadDocument, 'pageCheck'>): string {
  const pc = d.pageCheck;
  if (!pc?.missing?.length) return '';
  return [pc.note, pc.signatureMissing ? pc.signatureNote.replace(/^\w+ signature/, 'The signature') : ''].filter(Boolean).join('. ');
}

/** Prefill for "Ask the driver": "Please send POD page 2 with the receiver's signature". */
export function askForPages(docs: LoadDocument[], loadId: string): string {
  const pod = docs.find((d) => d.loadId === loadId && d.type === 'pod' && d.pageCheck?.missing?.length);
  return pod?.pageCheck?.ask ?? '';
}

/** Minutes until a time (negative = past). */
export const minutesUntil = (iso: string | null | undefined, now = Date.now()) => (iso ? Math.round((Date.parse(iso) - now) / 60000) : null);
