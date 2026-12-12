// Paperwork as billers see it (Billing's "Needs work" list and the invoice packet page): each document on the load with
// its review state, which ones can be sent back to the driver for a rescan, what's missing, and the open request.
// Pure (no React Native), so it is tested with bun from api/test/app-billing-docs.test.ts. The actions reuse the
// document inbox's endpoints: PATCH /documents/:id {reviewStatus:'rescan'} and POST /loads/:id/paperwork-request.
import type { DocType, Load, LoadDocument, PaperworkRequest, ReviewStatus } from '../types';
import { DOC_LABELS, REQUIRED_DOCS } from './billing';
import { askForPages, pageProblem } from './detention';

/** The order billers read a packet in: rate con, POD, BOL, then receipts. */
export const PAPER_ORDER: DocType[] = ['rate_con', 'pod', 'bol', 'lumper', 'scale', 'other'];

/** Quick reasons for a rescan (same list as the document inbox). */
export const RESCAN_REASONS = ['Signature is missing', 'Page is blurry', 'Part of the page is cut off', 'Wrong document', 'Scan every page'];
export const REJECT_REASONS = ['Wrong load', 'Duplicate', 'Not a delivery document'];
export const rescanReasons = (type: DocType) => (type === 'pod' || type === 'bol' ? RESCAN_REASONS : RESCAN_REASONS.filter((r) => r !== 'Signature is missing'));

export interface PaperRow {
  doc: LoadDocument;
  label: string;
  status: ReviewStatus;
  /** What's wrong with it, from the pre-billing check (unsigned, unreadable, refused to sign). */
  problem?: string;
  /** The driver scanned it, so "Ask for rescan" reaches them (the push goes to whoever scanned it). */
  canRescan: boolean;
}

export interface Paperwork {
  rows: PaperRow[];
  missing: DocType[];
  /** The open "send me this" request to the driver, if any. */
  request?: PaperworkRequest;
  /** Rows waiting on the driver for a rescan. */
  rescans: PaperRow[];
  /** Ticked by default in "Ask the driver": what's already asked for plus what's missing (POD when nothing is). */
  askTypes: DocType[];
  /** "Ask the driver" needs a driver on the load. */
  canAsk: boolean;
  /** Prefilled note when the POD is missing a page: "Please send POD page 2 with the receiver's signature". */
  askNote: string;
}

function problemOf(d: LoadDocument): string | undefined {
  if (d.esign?.refused) return `${d.esign.signerRole === 'shipper' ? 'Shipper' : 'Receiver'} refused to sign`;
  // "POD page 2 of 2 is missing. The signature is on page 2, which we don't have."
  const pages = pageProblem(d);
  if (pages) return pages;
  if (!d.check) return undefined;
  if (!d.check.legible) return d.check.note || 'Hard to read';
  if (!d.check.signed && (d.type === 'pod' || d.type === 'bol')) return d.check.note || 'Not signed';
  return undefined;
}

export function paperworkFor(load: Load, docs: LoadDocument[], requests: PaperworkRequest[]): Paperwork {
  const mine = docs
    .filter((d) => d.loadId === load.id)
    .sort((a, b) => PAPER_ORDER.indexOf(a.type) - PAPER_ORDER.indexOf(b.type) || String(a.uploadedAt).localeCompare(String(b.uploadedAt)));
  const rows: PaperRow[] = mine.map((d) => {
    const status = d.reviewStatus ?? 'new';
    return {
      doc: d,
      label: `${DOC_LABELS[d.type] ?? d.type}${d.esign && !d.esign.refused ? ' (e-signed)' : ''}`,
      status,
      problem: problemOf(d),
      canRescan: d.uploadedBy === 'driver' && status !== 'rescan',
    };
  });
  const have = new Set(mine.map((d) => d.type));
  const missing = REQUIRED_DOCS.filter((t) => !have.has(t));
  const request = requests.find((r) => r.loadId === load.id && r.types.length);
  const askNote = askForPages(mine, load.id);
  const ask = [...new Set([...(request?.types ?? []), ...missing, ...(askNote ? (['pod'] as DocType[]) : [])])];
  return {
    rows,
    missing,
    request,
    rescans: rows.filter((r) => r.status === 'rescan'),
    askTypes: ask.length ? ask : ['pod'],
    canAsk: !!load.driverId,
    askNote,
  };
}

/** "Asked Dana for proof of delivery, bill of lading" */
export const requestText = (r: PaperworkRequest, driverName?: string) =>
  `Asked ${driverName?.split(' ')[0] ?? 'the driver'} for ${r.types.map((t) => (DOC_LABELS[t] ?? t).toLowerCase()).join(', ')}`;

/** The checks shown before billing (packet page and Billing's side panel). */
export function packetChecks(load: Pick<Load, 'id' | 'pickupNumber'>, docs: LoadDocument[], pendingExtras: number) {
  const mine = docs.filter((d) => d.loadId === load.id);
  const rateCon = mine.find((d) => d.type === 'rate_con');
  const pod = mine.find((d) => d.type === 'pod');
  return [
    { ok: !!rateCon, label: 'Rate confirmation attached' },
    { ok: !!pod, label: 'Proof of delivery attached' },
    { ok: !!pod?.check?.legible, label: 'POD is readable', pending: !!pod && !pod.check },
    { ok: !!pod?.check?.signed, label: 'POD is signed by the receiver', pending: !!pod && !pod.check, note: pod?.check?.note },
    { ok: !!load.pickupNumber, label: 'Pickup number on file' },
    { ok: pendingExtras === 0, label: 'Extra charges reviewed' },
  ];
}

/** Pages in packet order, labelled for thumbnails ("POD 2"). */
export function packetPages(loadId: string, docs: LoadDocument[]) {
  const mine = docs.filter((d) => d.loadId === loadId);
  return PAPER_ORDER.flatMap((t) => mine.filter((d) => d.type === t).flatMap((d) =>
    d.pages.map((page, i) => ({ key: `${d.id}-${i}`, docId: d.id, page, label: `${DOC_LABELS[t] ?? t}${d.pages.length > 1 ? ` ${i + 1}` : ''}` }))));
}
