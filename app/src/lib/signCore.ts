// Sign and fill: the pieces placed on a page (a signature, typed text) and the arithmetic around them.
// Positions and sizes are fractions of the page, so the same numbers work for the page on screen and for the
// full-size picture that becomes the signed copy. No React Native here, so it can be tested.

/** A drawn line: points from 0 to 1 inside the signature's box. */
export type Stroke = [number, number][];
/** aspect = the box's width divided by its height. */
export interface Signature { strokes: Stroke[]; aspect: number }

export interface SignItem {
  id: string;
  /** Page index, from 0. */
  page: number;
  kind: 'signature' | 'text';
  /** Left edge and top edge, as fractions of the page's width and height. */
  x: number;
  y: number;
  /** Signature: its width as a fraction of the page width. Text: the letter size as a fraction of the page width. */
  size: number;
  text?: string;
}

export const SIGNATURE_SIZE = { start: 0.26, min: 0.08, max: 0.8 };
/** 0.0185 of a Letter page's width is about 11 pt. */
export const TEXT_SIZE = { start: 0.0185, min: 0.011, max: 0.06 };
/** Line height of typed text, in letter sizes (the same on screen and in the signed copy). */
export const TEXT_LINE = 1.2;
/** Ink width as a fraction of the page width. */
export const INK = 0.0024;
const MAX_POINTS = 6000;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/**
 * The drawing cut down to its ink: the pad is wide and mostly empty, and a signature box that hugs the ink is easier
 * to place on a line. padAspect = the pad's width divided by its height. null when nothing was drawn.
 */
export function tightSignature(strokes: { x: number; y: number }[][], padAspect: number): Signature | null {
  const pts = strokes.flat().filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (pts.length < 2 || !(padAspect > 0)) return null;
  let x0 = Math.min(...pts.map((p) => p.x)), x1 = Math.max(...pts.map((p) => p.x));
  let y0 = Math.min(...pts.map((p) => p.y)), y1 = Math.max(...pts.map((p) => p.y));
  // A dot or a flat line still gets a box with some body.
  if (x1 - x0 < 0.02) { const m = (x0 + x1) / 2; x0 = m - 0.01; x1 = m + 0.01; }
  if (y1 - y0 < 0.04) { const m = (y0 + y1) / 2; y0 = m - 0.02; y1 = m + 0.02; }
  const w = x1 - x0, h = y1 - y0;
  // Keep at most MAX_POINTS points: a long scribble is thinned evenly.
  const step = Math.max(1, Math.ceil(pts.length / MAX_POINTS));
  const out: Stroke[] = strokes
    .map((s) => s.filter((_, i) => i % step === 0 || i === s.length - 1).map((p): [number, number] => [clamp((p.x - x0) / w, 0, 1), clamp((p.y - y0) / h, 0, 1)]))
    .filter((s) => s.length > 0);
  return { strokes: out, aspect: clamp((w * padAspect) / h, 0.2, 20) };
}

/** A saved signature read back from storage: anything that is not one comes back as null. */
export function readSignature(raw: unknown): Signature | null {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!v || typeof v !== 'object') return null;
    const { strokes, aspect } = v as { strokes?: unknown; aspect?: unknown };
    if (!Array.isArray(strokes) || typeof aspect !== 'number' || !(aspect > 0) || !Number.isFinite(aspect)) return null;
    let count = 0;
    const clean: Stroke[] = [];
    for (const s of strokes) {
      if (!Array.isArray(s)) return null;
      const line: [number, number][] = [];
      for (const p of s) {
        if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
        line.push([clamp(p[0], 0, 1), clamp(p[1], 0, 1)]);
        if (++count > MAX_POINTS) return null;
      }
      if (line.length) clean.push(line);
    }
    return count >= 2 ? { strokes: clean, aspect: clamp(aspect, 0.2, 20) } : null;
  } catch {
    return null;
  }
}

/** Rounded so the saved text stays small. */
export const writeSignature = (s: Signature) => JSON.stringify({ aspect: Math.round(s.aspect * 1000) / 1000, strokes: s.strokes.map((l) => l.map(([x, y]) => [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000])) });

/** SVG path of the signature inside a box w by h. A single point becomes a short tick so it shows. */
export function signaturePath(sig: Signature, w: number, h: number) {
  return sig.strokes.map((s) => s.map(([x, y], i) => `${i ? 'L' : 'M'}${(x * w).toFixed(1)} ${(y * h).toFixed(1)}`).join(' ') + (s.length === 1 ? ' l0.5 0.5' : '')).join(' ');
}

/** The item's box as fractions of the page: pageAspect = page width / page height. Text width is an estimate (for keeping it on the page). */
export function itemBox(item: SignItem, pageAspect: number, sig: Signature | null) {
  if (item.kind === 'signature') return { w: item.size, h: (item.size / (sig?.aspect ?? 3)) * pageAspect };
  const chars = Math.max(1, (item.text ?? '').length);
  return { w: Math.min(1, item.size * 0.56 * chars), h: item.size * TEXT_LINE * pageAspect };
}

/** Keeps an item on its page. */
export function keepOnPage(item: SignItem, pageAspect: number, sig: Signature | null): SignItem {
  const b = itemBox(item, pageAspect, sig);
  return { ...item, x: clamp(item.x, 0, Math.max(0, 1 - b.w)), y: clamp(item.y, 0, Math.max(0, 1 - b.h)) };
}

/**
 * A new item where the page was clicked (fractions of the page). A signature sits on the click: centred across,
 * with its bottom edge a little under the point, the way a pen meets a line. Text starts at the click and stands
 * just above it.
 */
export function placeItem(o: { id: string; page: number; kind: 'signature' | 'text'; at: { x: number; y: number }; pageAspect: number; sig: Signature | null; text?: string }): SignItem {
  const size = o.kind === 'signature' ? SIGNATURE_SIZE.start : TEXT_SIZE.start;
  const draft: SignItem = { id: o.id, page: o.page, kind: o.kind, x: 0, y: 0, size, ...(o.kind === 'text' ? { text: o.text ?? '' } : {}) };
  const b = itemBox(draft, o.pageAspect, o.sig);
  if (o.kind === 'signature') return keepOnPage({ ...draft, x: o.at.x - b.w / 2, y: o.at.y - b.h * 0.8 }, o.pageAspect, o.sig);
  // The letters end just above the point: a click on a form's line puts the words on the line, not through it.
  return keepOnPage({ ...draft, x: o.at.x, y: o.at.y - b.h * 0.94 }, o.pageAspect, o.sig);
}

/** Bigger or smaller by one step, within limits, staying on the page. */
export function resizeItem(item: SignItem, up: boolean, pageAspect: number, sig: Signature | null): SignItem {
  const lim = item.kind === 'signature' ? SIGNATURE_SIZE : TEXT_SIZE;
  return keepOnPage({ ...item, size: clamp(item.size * (up ? 1.15 : 1 / 1.15), lim.min, lim.max) }, pageAspect, sig);
}

/** Moved by a drag given in fractions of the page. */
export const moveItem = (item: SignItem, dx: number, dy: number, pageAspect: number, sig: Signature | null) => keepOnPage({ ...item, x: item.x + dx, y: item.y + dy }, pageAspect, sig);

/** 12/24/2026, the way a date is written on US paperwork. */
export const usDate = (d: Date) => `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;

export interface QuickText { label: string; text: string }
/** One-tap text for the usual blanks on a rate con. Empty values are left out. */
export function quickTexts(o: { today: Date; driverName?: string; driverPhone?: string; truck?: string; company?: string; mc?: string; myName?: string }): QuickText[] {
  const list: (QuickText | null)[] = [
    { label: "Today's date", text: usDate(o.today) },
    o.driverName?.trim() ? { label: 'Driver name', text: o.driverName.trim() } : null,
    o.driverPhone?.trim() ? { label: 'Driver phone', text: o.driverPhone.trim() } : null,
    o.truck?.trim() ? { label: 'Truck', text: o.truck.trim() } : null,
    o.myName?.trim() ? { label: 'My name', text: o.myName.trim() } : null,
    o.company?.trim() ? { label: 'Company', text: o.company.trim() } : null,
    o.mc?.trim() ? { label: 'MC number', text: /^\s*mc\b/i.test(o.mc) ? o.mc.trim() : `MC ${o.mc.trim()}` } : null,
  ];
  return list.filter((x): x is QuickText => !!x);
}

/** The signed copy's page pictures: about 200 dots per inch, within sensible limits. */
export const exportPixelWidth = (ptWidth: number) => Math.round(clamp((ptWidth * 200) / 72, 1000, 2200));

/** A photo or scan (no page size of its own) goes on a Letter-wide page, upright or sideways. */
export function photoPageSize(pxWidth: number, pxHeight: number) {
  const wide = pxWidth > pxHeight;
  const ptWidth = wide ? 792 : 612;
  return { ptWidth, ptHeight: Math.round(((ptWidth * pxHeight) / pxWidth) * 100) / 100 };
}
