// Draws PDF pages in the browser with pdf.js (Mozilla, Apache-2.0). The library is not part of the app bundle:
// scripts/copy-pdfjs.mjs copies it to /assets/pdfjs-<version>/ and it loads the first time a PDF is opened.
// Phones running the native app can't draw PDF pages; they open the file in the phone's own viewer instead.
import type { DocPage } from '../types';

/** The pdfjs-dist version pinned in package.json (test/pdf.test.ts keeps the two in step). */
export const PDFJS_VERSION = '6.5.438';
export const PDFJS_DIR = `/assets/pdfjs-${PDFJS_VERSION}`;

/** The few pdf.js calls used here. */
interface PdfViewport { width: number; height: number }
interface PdfPage { getViewport(o: { scale: number }): PdfViewport; render(o: { canvasContext: unknown; canvas: unknown; viewport: PdfViewport }): { promise: Promise<void> }; cleanup(): void }
export interface PdfDoc { numPages: number; getPage(n: number): Promise<PdfPage>; loadingTask?: { destroy(): Promise<void> } }
interface PdfJs { getDocument(src: Record<string, unknown>): { promise: Promise<PdfDoc> } }
type Loaded = { lib: PdfJs; base: string };

/** A PDF among a document's pages (a whole PDF is stored as one "page"). Same test as the paper thumbnail. */
export const isPdfPage = (page: Pick<DocPage, 'uri' | 'key' | 'pdf'>) => !!page.pdf || /\.pdf($|\?)/i.test(page.key ?? '') || /\.pdf($|\?)/i.test(page.uri);

/** True in a browser. The phone app has no page to draw on. */
export const canDrawPdf = () => typeof document !== 'undefined' && typeof document.createElement === 'function';

let loading: Promise<Loaded> | null = null;

/** Loads pdf.js once. Rejects when the files are not on this server (old build) or the browser is too old. */
export function loadPdfJs(): Promise<Loaded> {
  if (!canDrawPdf()) return Promise.reject(new Error('PDF pages can only be drawn in a browser.'));
  loading ??= new Promise<Loaded>((resolve, reject) => {
    const w = globalThis as unknown as { __haulbookPdfjs?: Loaded };
    if (w.__haulbookPdfjs) return resolve(w.__haulbookPdfjs);
    const fail = () => { loading = null; reject(new Error('The PDF viewer could not load.')); };
    const timer = setTimeout(fail, 20_000);
    globalThis.addEventListener('haulbook-pdfjs', () => { clearTimeout(timer); if (w.__haulbookPdfjs) resolve(w.__haulbookPdfjs); else fail(); }, { once: true });
    const s = document.createElement('script');
    s.type = 'module';
    s.src = `${PDFJS_DIR}/loader.mjs`;
    s.onerror = () => { clearTimeout(timer); fail(); };
    document.head.appendChild(s);
  });
  return loading;
}

/** The file's bytes. A link from the server is fetched without credentials (it is signed); a just-picked file is a blob: link. */
export async function pdfBytes(uri: string): Promise<Uint8Array> {
  const res = await fetch(uri);
  if (!res.ok) throw new Error(res.status === 403 ? 'This link has expired. Reload the page and open it again.' : `The file could not be loaded (${res.status}).`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Opens a PDF. Scripts inside the file never run, and fonts are not turned into code. */
export async function openPdf(data: Uint8Array): Promise<PdfDoc> {
  const { lib, base } = await loadPdfJs();
  return lib.getDocument({
    // pdf.js keeps the bytes it is given, so it gets its own copy.
    data: data.slice(),
    isEvalSupported: false,
    enableXfa: false,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    iccUrl: `${base}iccs/`,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
  }).promise;
}

/** Lets go of an opened PDF (its worker memory). Safe to call more than once. */
export function closePdf(doc: PdfDoc) {
  try {
    void doc.loadingTask?.destroy().catch(() => undefined);
  } catch {
    // Nothing to free.
  }
}

export interface DrawnPage { uri: string; width: number; height: number }

/** A page's size in points (1/72 inch), the way a viewer shows it (rotation applied). */
export async function pageSize(doc: PdfDoc, pageNumber: number) {
  const v = (await doc.getPage(pageNumber)).getViewport({ scale: 1 });
  return { width: v.width, height: v.height };
}

/**
 * One page drawn on a canvas `pixelWidth` pixels wide, within a pixel budget so a huge page can't exhaust memory.
 * The caller owns the canvas.
 */
export async function renderPage(doc: PdfDoc, pageNumber: number, pixelWidth: number): Promise<HTMLCanvasElement> {
  const page = await doc.getPage(pageNumber);
  const natural = page.getViewport({ scale: 1 });
  let scale = pixelWidth / natural.width;
  const MAX_PIXELS = 6_000_000;
  const pixels = natural.width * scale * natural.height * scale;
  if (pixels > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / pixels);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser could not draw the page.');
  // White paper under the page: a PDF with no background of its own would otherwise come out black as a JPEG.
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport }).promise;
  page.cleanup();
  return canvas;
}

export const canvasBlob = (canvas: HTMLCanvasElement, type: 'image/png' | 'image/jpeg', quality?: number) =>
  new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('This browser could not draw the page.'))), type, quality));

/**
 * One page as a picture, `width` CSS pixels wide (drawn sharper on dense screens). The caller revokes `uri` when
 * it is done with it.
 */
export async function drawPage(doc: PdfDoc, pageNumber: number, width: number): Promise<DrawnPage> {
  const density = Math.min(2, (globalThis as { devicePixelRatio?: number }).devicePixelRatio || 1);
  const canvas = await renderPage(doc, pageNumber, width * density);
  const blob = await canvasBlob(canvas, 'image/png');
  const height = Math.round((width * canvas.height) / canvas.width);
  canvas.width = canvas.height = 0;
  return { uri: URL.createObjectURL(blob), width, height };
}
