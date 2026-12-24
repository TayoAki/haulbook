// Sign and fill, the browser part: a document's pages as pictures to place things on, and the signed copy as a PDF.
// The signed copy is every page as it looks on screen, with the signature and typed text drawn in, so what the
// office sees is exactly what is saved, whatever the original PDF was like (rotated pages, protected files).
import type { DocPage } from '../types';
import { canvasBlob, closePdf, isPdfPage, openPdf, pageSize, pdfBytes, renderPage } from './pdf';
import { jpegPagesToPdf, type JpegPage } from './pdfWrite';
import { INK, TEXT_LINE, exportPixelWidth, photoPageSize, type SignItem, type Signature } from './signCore';

/** More pages than this are left to the full editor. */
export const MAX_SIGN_PAGES = 25;
/** Typed text and the signature's ink. The same on screen and in the signed copy. */
export const SIGN_FONT = 'Helvetica, Arial, sans-serif';
export const TEXT_COLOR = '#111111';
export const INK_COLOR = '#14213D';
/** Where the letters' baseline sits inside a line box TEXT_LINE tall, the way a browser lays out Helvetica or Arial. */
const BASELINE = (TEXT_LINE - 1.117) / 2 + 0.905;

export interface SourcePage {
  /** Size in points (1/72 inch). */
  ptWidth: number;
  ptHeight: number;
  /** The page on a new canvas `pixelWidth` wide, on white. */
  draw(pixelWidth: number): Promise<HTMLCanvasElement>;
}
export interface Sources { pages: SourcePage[]; close(): void }

const loadImage = (url: string) =>
  new Promise<HTMLImageElement>((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('A page of this document could not be loaded.'));
    img.src = url;
  });

/** Opens every page of a document: each page of a PDF, and each photo or scan as one page. */
export async function openSources(docPages: DocPage[]): Promise<Sources> {
  const pages: SourcePage[] = [];
  const closers: (() => void)[] = [];
  const close = () => { for (const c of closers.splice(0)) c(); };
  try {
    for (const p of docPages) {
      if (p.uri.startsWith('sample:')) throw new Error('This is a sample page, not a real file. Upload the real document to sign it.');
      if (isPdfPage(p)) {
        const doc = await openPdf(await pdfBytes(p.uri));
        closers.push(() => closePdf(doc));
        for (let n = 1; n <= doc.numPages; n++) {
          const size = await pageSize(doc, n);
          pages.push({ ptWidth: size.width, ptHeight: size.height, draw: (w) => renderPage(doc, n, w) });
        }
      } else {
        // Fetched as a file first, so drawing it on a canvas is allowed whatever server it came from.
        const res = await fetch(p.uri);
        if (!res.ok) throw new Error(res.status === 403 ? 'This link has expired. Reload the page and open it again.' : `A page could not be loaded (${res.status}).`);
        const url = URL.createObjectURL(await res.blob());
        closers.push(() => URL.revokeObjectURL(url));
        const img = await loadImage(url);
        const size = photoPageSize(img.naturalWidth, img.naturalHeight);
        pages.push({
          ...size,
          draw: async (w) => {
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(w));
            canvas.height = Math.max(1, Math.round((w * img.naturalHeight) / img.naturalWidth));
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('This browser could not draw the page.');
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            return canvas;
          },
        });
      }
      if (pages.length > MAX_SIGN_PAGES) throw new Error(`This document has more than ${MAX_SIGN_PAGES} pages. Use the full editor for it.`);
    }
    if (!pages.length) throw new Error('This document has no pages.');
    return { pages, close };
  } catch (e) {
    close();
    throw e;
  }
}

/** A page as a picture for the screen, `cssWidth` wide. The caller revokes the link. */
export async function pagePreview(page: SourcePage, cssWidth: number) {
  const density = Math.min(2, (globalThis as { devicePixelRatio?: number }).devicePixelRatio || 1);
  const canvas = await page.draw(cssWidth * density);
  const blob = await canvasBlob(canvas, 'image/jpeg', 0.9);
  canvas.width = canvas.height = 0;
  return URL.createObjectURL(blob);
}

/** Draws the placed items of one page onto its canvas (W by H pixels). */
export function drawItems(ctx: CanvasRenderingContext2D, W: number, H: number, items: SignItem[], sig: Signature | null) {
  for (const it of items) {
    if (it.kind === 'signature') {
      if (!sig) continue;
      const w = it.size * W, h = w / sig.aspect, x0 = it.x * W, y0 = it.y * H;
      ctx.strokeStyle = INK_COLOR;
      ctx.lineWidth = Math.max(1.5, INK * W);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const s of sig.strokes) {
        if (!s.length) continue;
        ctx.beginPath();
        ctx.moveTo(x0 + s[0][0] * w, y0 + s[0][1] * h);
        for (let i = 1; i < s.length; i++) ctx.lineTo(x0 + s[i][0] * w, y0 + s[i][1] * h);
        if (s.length === 1) ctx.lineTo(x0 + s[0][0] * w + 0.5, y0 + s[0][1] * h + 0.5);
        ctx.stroke();
      }
    } else if (it.text) {
      const px = it.size * W;
      ctx.font = `${px}px ${SIGN_FONT}`;
      ctx.fillStyle = TEXT_COLOR;
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(it.text, it.x * W, it.y * H + px * BASELINE);
    }
  }
}

/** The signed copy: every page at print size with its items drawn in, as one PDF. */
export async function signedPdf(src: Sources, items: SignItem[], sig: Signature | null, title: string): Promise<Uint8Array> {
  const out: JpegPage[] = [];
  for (let i = 0; i < src.pages.length; i++) {
    const page = src.pages[i];
    const canvas = await page.draw(exportPixelWidth(page.ptWidth));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('This browser could not draw the page.');
    drawItems(ctx, canvas.width, canvas.height, items.filter((it) => it.page === i), sig);
    const blob = await canvasBlob(canvas, 'image/jpeg', 0.88);
    out.push({ jpeg: new Uint8Array(await blob.arrayBuffer()), pxWidth: canvas.width, pxHeight: canvas.height, ptWidth: page.ptWidth, ptHeight: page.ptHeight });
    canvas.width = canvas.height = 0;
  }
  return jpegPagesToPdf(out, { title });
}
