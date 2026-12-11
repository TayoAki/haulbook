// Missing pages in paperwork. A POD that says "Page 1 of 2" but came in as one photo is not billable when the rate con
// or the broker wants every page, and if the receiver signed page 2 the factor will bounce it. This reads the page
// markers ("Page 1 of 2", "Pg 1/2", a bare "1/2" line) from the text layer or the phone's OCR text, and from the AI
// POD check's structured answer (pages: number, count, signature block), compares them with the pages received, and
// says precisely what is missing: "POD page 2 of 2 is missing", "POD signature is on page 2, which we don't have".
// When the missing page arrives (driver scan, scan anything, office upload or the inbox), it is merged into the same
// document in page order and the check runs again.
import { extractText, getDocumentProxy } from 'unpdf';
import { json, row, sql } from './db';
import { getFile } from './storage';

export interface PageMarker { page: number; of: number | null }

/** What one received page tells us. null = unknown. */
export interface PageInfo {
  marker: PageMarker | null;
  /** The page has a receiver / consignee signature block. */
  signatureBlock: boolean | null;
  /** The receiver signed on this page. */
  signed: boolean | null;
  /** The page says the signature is on another page ("Receiver signature: see page 2"). */
  signatureRef: number | null;
}

export interface PageCheck {
  total: number;
  received: number;
  /** The page number of each received page, in stored order (null = not printed / not read). */
  pageNumbers: (number | null)[];
  have: number[];
  missing: number[];
  /** false when some received pages had no number, so which page is missing is a best guess. */
  exact: boolean;
  signaturePage: number | null;
  signatureMissing: boolean;
  /** The rate con or the broker wants every page. */
  required: boolean;
  requiredBy: 'broker' | 'rate_con' | null;
  /** "POD page 2 of 2 is missing" */
  note: string;
  /** "POD signature is on page 2, which we don't have" */
  signatureNote: string;
  /** Prefill for "Ask the driver": "Please send POD page 2 with the receiver's signature" */
  ask: string;
  by: string;
  checkedAt: string;
}

// ---------------------------------------------------------------- text

const PAGE_SEP = /\n*-{3}\s*page\s*-{3}\n*|\f/i;
/** The phone joins its per-page OCR text with "--- page ---"; PDFs from unpdf come per page already. */
export const splitPages = (text: string) => (text ? text.split(PAGE_SEP) : []);

const ok = (p: number, of: number | null) => p >= 1 && p <= 50 && (of === null || (of >= p && of <= 50));

/** Every page marker in a page's text, in order. */
export function parsePageMarkers(text: string): PageMarker[] {
  const out: PageMarker[] = [];
  const add = (p: string, of?: string) => {
    const m = { page: Number(p), of: of ? Number(of) : null };
    if (ok(m.page, m.of)) out.push(m);
  };
  // "Page 1 of 2", "PAGE 1/2", "Pg. 2 of 3", "p. 1 of 2", "Página 1 de 2"
  for (const m of text.matchAll(/\b(?:page|pg|p[aá]gina|p)\.?\s*(\d{1,2})\s*(?:of|de|\/)\s*(\d{1,2})\b/gi)) add(m[1], m[2]);
  // "1 of 2" or "1/2" alone on a line, or "(1/2)"
  for (const m of text.matchAll(/^[ \t]*(\d{1,2})[ \t]*(?:of|\/)[ \t]*(\d{1,2})[ \t]*$/gim)) add(m[1], m[2]);
  for (const m of text.matchAll(/\((\d{1,2})\s*\/\s*(\d{1,2})\)/g)) add(m[1], m[2]);
  // "Page 2" with no total
  if (!out.length) for (const m of text.matchAll(/\bpage\s+(\d{1,2})\b(?!\s*(?:of|de|\/))/gi)) add(m[1]);
  return out;
}

/** The marker for one page: one with a total wins over a bare "Page 2". */
export function markerOf(text: string): PageMarker | null {
  const all = parsePageMarkers(text);
  return all.find((m) => m.of !== null) ?? all[0] ?? null;
}

/** "Receiver signature: see page 2", "Consignee sign on page 2". */
export function signatureRef(text: string): number | null {
  const m = text.match(/sign\w*[^\n]{0,40}?\b(?:see|on|continued on)\s+(?:page|pg\.?)\s*(\d{1,2})\b/i);
  return m ? Number(m[1]) : null;
}

/** Does this page's text have a receiver's signature block? null when there is no text to tell. */
export function hasSignatureBlock(text: string): boolean | null {
  if (text.replace(/\s/g, '').length < 20) return null;
  if (signatureRef(text)) return false;
  return /\b(receiver|consignee|received\s+by|delivered\s+to)\b[^\n]{0,40}\b(sign|signature|signed)/i.test(text) || /\b(signature|signed)\b[^\n]{0,30}\b(receiver|consignee)\b/i.test(text);
}

export const textPageInfo = (text: string | null | undefined): PageInfo =>
  text ? { marker: markerOf(text), signatureBlock: hasSignatureBlock(text), signed: null, signatureRef: signatureRef(text) } : { marker: null, signatureBlock: null, signed: null, signatureRef: null };

// ---------------------------------------------------------------- the check

const list = (ns: number[]) => (ns.length === 1 ? String(ns[0]) : `${ns.slice(0, -1).join(', ')} and ${ns[ns.length - 1]}`);

/**
 * Compare the page markers with the pages received. null when no page says how many pages there are.
 * label: "POD", "BOL".
 */
export function analyzePages(pages: PageInfo[], received: number, label = 'POD', by = 'text'): PageCheck | null {
  const total = Math.max(0, ...pages.map((p) => p.marker?.of ?? 0), ...pages.map((p) => p.signatureRef ?? 0));
  if (!total || !pages.some((p) => p.marker)) return null;
  const pageNumbers = Array.from({ length: received }, (_, i) => pages[i]?.marker?.page ?? null);
  const have = [...new Set(pageNumbers.filter((n): n is number => n !== null && n <= total))].sort((a, b) => a - b);
  const unknown = pageNumbers.filter((n) => n === null).length;
  let missing = Array.from({ length: total }, (_, i) => i + 1).filter((n) => !have.includes(n));
  let exact = true;
  if (unknown) {
    // Pages with no number fill gaps: assume they are the lower ones, so the last pages are the ones to ask for.
    missing = received >= total ? [] : missing.slice(unknown);
    exact = false;
  }
  const signed = pages.some((p) => p.signed === true);
  const ref = pages.find((p) => p.signatureRef)?.signatureRef ?? null;
  let signaturePage: number | null = null;
  if (!signed && missing.length) {
    if (ref && missing.includes(ref)) signaturePage = ref;
    else if (pages.length && pages.slice(0, received).every((p) => p.signatureBlock === false)) signaturePage = missing[missing.length - 1];
  }
  const many = missing.length > 1;
  const note = missing.length ? `${label} page${many ? 's' : ''} ${list(missing)} of ${total} ${many ? 'are' : 'is'} missing` : '';
  const signatureNote = signaturePage ? `${label} signature is on page ${signaturePage}, which we don't have` : '';
  const ask = missing.length ? `Please send ${label} page${many ? 's' : ''} ${list(missing)}${signaturePage ? " with the receiver's signature" : ''}` : '';
  return { total, received, pageNumbers, have, missing, exact, signaturePage, signatureMissing: !!signaturePage, required: false, requiredBy: null, note, signatureNote, ask, by, checkedAt: new Date().toISOString() };
}

/** Billing blockers from a document's page check: missing pages when required, and a signature on a missing page. */
export function pageBlockers(pc: PageCheck | null | undefined) {
  if (!pc?.missing?.length) return [];
  const out: string[] = [];
  if (pc.required || pc.signatureMissing) out.push(pc.note);
  if (pc.signatureMissing) out.push(pc.signatureNote);
  return out;
}

// ---------------------------------------------------------------- files

type Stored = { key: string; contentType: string; sample?: string };

/** One entry per page received (a PDF counts each of its pages), with that page's text when we have it. */
export async function pageTexts(pages: Stored[], ocrText = ''): Promise<{ received: number; texts: (string | null)[] }> {
  const ocr = splitPages(ocrText);
  let o = 0;
  const texts: (string | null)[] = [];
  for (const p of pages) {
    if (p.sample || !p.key) { texts.push(ocr[o++] ?? null); continue; }
    if (p.contentType.includes('pdf')) {
      const f = await getFile(p.key);
      try {
        const pdf = await getDocumentProxy(new Uint8Array(f!.data));
        const { text } = await extractText(pdf, { mergePages: false });
        const per = Array.isArray(text) ? text : [text];
        for (let i = 0; i < pdf.numPages; i++) texts.push(per[i] ?? null);
      } catch {
        texts.push(null);
      }
      continue;
    }
    texts.push(ocr[o++] ?? null);
  }
  return { received: texts.length, texts };
}

const ALL_PAGES = /\ball\s+pages\b|\bevery\s+page\b|\bcomplete\s+(?:and\s+legible\s+)?(?:copy\s+of\s+(?:the\s+)?)?(?:signed\s+)?(?:pod|bol|bills?\s+of\s+lading|proof\s+of\s+delivery)/i;

/** Does the rate con or the broker want every page of the POD? */
export async function requirement(loadId: string): Promise<{ required: boolean; by: 'broker' | 'rate_con' | null }> {
  const [b] = await sql`select b."podAllPages" from loads l join brokers b on b.id = l."brokerId" where l.id = ${loadId}`;
  if (b?.podAllPages) return { required: true, by: 'broker' };
  const rc = await sql`select pages, "ocrText" from documents where "loadId" = ${loadId} and type = 'rate_con'`;
  for (const d of rc) {
    if (d.ocrText && ALL_PAGES.test(d.ocrText)) return { required: true, by: 'rate_con' };
    const pages = (typeof d.pages === 'string' ? JSON.parse(d.pages) : d.pages) as Stored[];
    const { texts } = await pageTexts(pages.filter((p) => p.contentType?.includes('pdf')));
    if (texts.some((t) => t && ALL_PAGES.test(t))) return { required: true, by: 'rate_con' };
  }
  return { required: false, by: null };
}

/** AI answer for one page (ai.ts PodCheck.pages), 1-based in the order the pages were sent. */
export interface AiPage { photo: number; pageNumber: number; pageCount: number; receiverSignatureBlock: boolean; receiverSigned: boolean; signatureOnPage: number }

/** Text markers first; the AI's reading fills what the text doesn't say. */
export function combine(texts: (string | null)[], ai?: AiPage[] | null): PageInfo[] {
  return texts.map((t, i) => {
    const tp = textPageInfo(t);
    const a = ai?.find((x) => x.photo === i + 1);
    if (!a) return tp;
    const aiMarker = a.pageNumber > 0 ? { page: a.pageNumber, of: a.pageCount > 0 ? a.pageCount : null } : null;
    return {
      marker: tp.marker?.of ? tp.marker : aiMarker?.of ? aiMarker : tp.marker ?? aiMarker,
      signatureBlock: a.receiverSignatureBlock,
      signed: a.receiverSigned,
      signatureRef: tp.signatureRef ?? (a.signatureOnPage > 0 && a.signatureOnPage !== a.pageNumber ? a.signatureOnPage : null),
    };
  });
}

const LABEL: Record<string, string> = { pod: 'POD', bol: 'BOL' };

/** Run (or re-run) the page check on a stored document and save it. ai: the AI check's page answers, when it ran. */
export async function runCheck(docId: string, ai?: AiPage[] | null): Promise<PageCheck | null> {
  const [d] = await sql`select id, type, "loadId", pages, "ocrText" from documents where id = ${docId}`;
  if (!d || !LABEL[d.type]) return null;
  const pages = (typeof d.pages === 'string' ? JSON.parse(d.pages) : d.pages) as Stored[];
  const { received, texts } = await pageTexts(pages, d.ocrText ?? '');
  const pc = analyzePages(combine(texts, ai), received, LABEL[d.type], ai?.length ? 'ai' : 'text');
  if (pc && d.loadId) {
    const r = await requirement(d.loadId);
    pc.required = r.required;
    pc.requiredBy = r.by;
  }
  await sql`update documents set "pageCheck" = ${pc ? json(pc) : null}::jsonb where id = ${docId}`;
  return pc;
}

/** The broker's "all pages" switch changed: update the open POD checks on its loads. */
export async function refreshRequirement(loadId: string) {
  const r = await requirement(loadId);
  for (const d of await sql`select id, "pageCheck" from documents where "loadId" = ${loadId} and "pageCheck" is not null`) {
    const pc = (typeof d.pageCheck === 'string' ? JSON.parse(d.pageCheck) : d.pageCheck) as PageCheck;
    await sql`update documents set "pageCheck" = ${json({ ...pc, required: r.required, requiredBy: r.by })}::jsonb where id = ${d.id}`;
  }
}

/**
 * A new upload of a POD for a load whose POD is missing pages: is it the missing page? Yes when its page numbers are
 * all missing ones, or when it has no page numbers and no more pages than are missing. Returns the document to merge
 * into, and the page numbers to give the new pages.
 */
export async function mergeTarget(loadId: string, type: string, newPages: Stored[], ocrText: string, exceptId?: string) {
  if (!LABEL[type]) return null;
  const [d] = await sql`select * from documents where "loadId" = ${loadId} and type = ${type} and "pageCheck" is not null and esign is null
    and (${exceptId ?? null}::text is null or id <> ${exceptId ?? null}) order by "uploadedAt" desc limit 1`;
  if (!d) return null;
  const doc = row<any>(d);
  const pc = doc.pageCheck as PageCheck;
  if (!pc?.missing?.length) return null;
  const { received, texts } = await pageTexts(newPages, ocrText);
  if (!received) return null;
  const markers = texts.map((t) => (t ? markerOf(t) : null));
  const numbered = markers.filter((m): m is PageMarker => !!m);
  if (numbered.length) {
    if (!numbered.every((m) => pc.missing.includes(m.page) && (m.of === null || m.of === pc.total))) return null;
  } else if (received > pc.missing.length) return null;
  // Number each new page: its own marker, else the next missing page.
  const left = pc.missing.filter((n) => !numbered.some((m) => m.page === n));
  const numbers = markers.map((m) => m?.page ?? left.shift() ?? null);
  return { doc, pc, numbers };
}

/** Put the new pages into the document in page order and keep both texts. The caller re-runs the checks. */
export async function mergeInto(target: NonNullable<Awaited<ReturnType<typeof mergeTarget>>>, newPages: Stored[], ocrText: string) {
  const { doc, pc, numbers } = target;
  const old = (doc.pages ?? []) as Stored[];
  // A PDF page counts as several pages; keep each stored file with the first page number it carries.
  const entries = [
    ...old.map((p, i) => ({ p, n: pc.pageNumbers[i] ?? null, i })),
    ...newPages.map((p, i) => ({ p, n: numbers[i] ?? null, i: old.length + i })),
  ];
  if (old.length === pc.pageNumbers.length) entries.sort((a, b) => (a.n ?? 999) - (b.n ?? 999) || a.i - b.i);
  // OCR text in the same order, so the page markers line up with the pages on the next check.
  const oldText = splitPages(doc.ocrText ?? ''), newText = splitPages(ocrText);
  const textOf = (e: { i: number }) => (e.i < old.length ? oldText[e.i] : newText[e.i - old.length]) ?? '';
  const text = entries.some((e) => textOf(e)) ? entries.map(textOf).join('\n\n--- page ---\n\n') : null;
  await sql`update documents set pages = ${json(entries.map((e) => e.p))}::jsonb, "ocrText" = ${text}, "check" = null,
    "reviewStatus" = case when "reviewStatus" in ('rescan', 'rejected') then 'new' else "reviewStatus" end where id = ${doc.id}`;
  return doc.id as string;
}
