import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { DOC_LABELS, type Line } from './billing';
import { getFile } from './storage';

const LETTER: [number, number] = [612, 792];
const ink = rgb(0.086, 0.094, 0.114);
const grey = rgb(0.54, 0.56, 0.6);
const rule = rgb(0.886, 0.871, 0.839);

// pdf-lib's standard fonts are WinAnsi only: swap characters they can't draw.
export const safe = (s: string) => s.replace(/→/g, '->').replace(/×/g, 'x').replace(/[–—]/g, '-').replace(/[^\x20-\x7E\xA0-\xFF]/g, '');
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' }) : '-');

interface PacketInput {
  company: { name: string; mcNumber: string; factorName: string; address?: string; phone?: string; remitInstructions?: string; direct?: boolean };
  broker?: { name: string; email: string; mc: string; address?: string | null; termsDays?: number };
  load: { loadNumber: string; pickupNumber: string; pickupCity: string; deliveryCity: string; pickupAt: string; deliveredAt?: string; deliveryAt: string };
  invoice: { number: string; lines: Line[]; total: number; date: string };
  /** rate con pages first, then POD pages */
  docs: { type: string; pages: { key: string; contentType?: string; sample?: string }[] }[];
  /** Plan 07: approved detention with GPS evidence. One "Detention record" page each, right after the POD. */
  detention?: DetentionRecord[];
  /** For the times on the detention record. */
  timeZone?: string;
  /** The company's own invoice page (Templates, filled in by HaulBook Docs). Replaces the built-in invoice page. */
  invoicePdf?: Uint8Array;
  /** The company's own cover page (Templates). The built-in packet has none. */
  coverPdf?: Uint8Array;
}

export interface DetentionRecord {
  arrivedAt?: string;
  departedAt?: string;
  /** Hours billed (undefined when the broker's cap made it one flat amount). */
  quantity?: number;
  amount?: number;
  /** The detention notice the office sent the broker for this stop (detention-notices.ts). */
  notice?: { sentAt: string; sentTo?: string[]; sentByName?: string } | null;
  evidence: {
    visit: { arrivedAt?: string; departedAt?: string; arrivedBy?: string; departedBy?: string; distanceM?: number; accuracyM?: number; verified: boolean; flags: string[]; onSiteMinutes?: number; editReason?: string };
    stop: { label: string; city: string; name?: string | null; address?: string | null; lat?: number | null; lng?: number | null; radiusM?: number };
    freeHours: number;
    matchesGps: boolean;
  };
}

/** One PDF per load: invoice page, then the rate confirmation, then the signed POD. */
export async function buildPacket(p: PacketInput): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Invoice ${p.invoice.number}`);
  pdf.setProducer('HaulBook');
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  if (p.coverPdf) await placeFile(pdf, bold, p.coverPdf, 'application/pdf', '');
  if (p.invoicePdf) await placeFile(pdf, bold, p.invoicePdf, 'application/pdf', '');
  else drawInvoice(pdf.addPage(LETTER), font, bold, p);

  const lastPod = p.docs.map((d) => d.type).lastIndexOf('pod');
  const detentionPages = () => (p.detention ?? []).forEach((d) => drawDetention(pdf.addPage(LETTER), font, bold, p, d));
  // After the POD; with no POD yet, after the rate confirmation; with neither, right after the invoice.
  const after = lastPod >= 0 ? lastPod : p.docs.map((d) => d.type).lastIndexOf('rate_con');
  if (after < 0) detentionPages();
  for (const [di, doc] of p.docs.entries()) {
    for (const pg of doc.pages as { key: string; contentType?: string; sample?: string }[]) {
      if (pg.sample) {
        drawSamplePage(pdf.addPage(LETTER), font, bold, doc.type, p.load);
        continue;
      }
      const f = await getFile(pg.key);
      if (!f) continue;
      const type = f.contentType || pg.contentType || '';
      try {
        await placeFile(pdf, bold, f.data, type, `${DOC_LABELS[doc.type] ?? doc.type} - Load #${p.load.loadNumber}`);
      } catch {
        const page = pdf.addPage(LETTER);
        page.drawText(safe(`${DOC_LABELS[doc.type] ?? doc.type}: this page could not be embedded (${type}).`), { x: 48, y: 700, size: 12, font, color: ink });
      }
    }
    if (di === after) detentionPages();
  }
  return pdf.save();
}

/**
 * Add one uploaded file to a PDF: PDF pages are copied as they are, photos are fitted onto a Letter page under a small header.
 * reserveBottom keeps a band free at the bottom of photo pages (the e-signature stamp goes there). Returns the pages added.
 */
export async function placeFile(pdf: PDFDocument, bold: PDFFont, data: Uint8Array, type: string, header: string, reserveBottom = 0): Promise<PDFPage[]> {
  if (type.includes('pdf')) {
    const src = await PDFDocument.load(data, { ignoreEncryption: true });
    const copied = await pdf.copyPages(src, src.getPageIndices());
    return copied.map((c) => pdf.addPage(c));
  }
  const img = type.includes('png') ? await pdf.embedPng(data) : await pdf.embedJpg(data);
  const page = pdf.addPage(LETTER);
  const margin = 24;
  const head = 22;
  const maxW = LETTER[0] - margin * 2;
  const maxH = LETTER[1] - margin * 2 - head - reserveBottom;
  const s = Math.min(maxW / img.width, maxH / img.height);
  const w = img.width * s;
  const h = img.height * s;
  page.drawText(safe(header), { x: margin, y: LETTER[1] - margin - 10, size: 9, font: bold, color: grey });
  page.drawImage(img, { x: (LETTER[0] - w) / 2, y: margin + reserveBottom + (maxH - h) / 2, width: w, height: h });
  return [page];
}

const HOW: Record<string, string> = { geofence: 'Automatic (geofence)', tap: 'Driver tap with GPS', driver_edit: 'Corrected by the driver' };
const FLAG: Record<string, string> = {
  clock_skew: "Phone clock was off at upload", no_exit: 'Departure not recorded', far_from_facility: 'GPS point outside the facility radius',
  edited: 'Time corrected by the driver', no_pin: 'Facility had no map pin',
};

/** Text only (no map image): load, facility, times, on site, free hours, how each time was recorded, distance and accuracy. */
function drawDetention(page: PDFPage, font: PDFFont, bold: PDFFont, p: PacketInput, d: DetentionRecord) {
  const L = 54;
  let y = LETTER[1] - 64;
  const tz = p.timeZone || 'America/Chicago';
  const when = (iso?: string) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: tz, timeZoneName: 'short' }) : 'Not recorded');
  const t = (s: string, x: number, yy: number, size = 11, f = font, color = ink) => page.drawText(safe(s), { x, y: yy, size, font: f, color });
  const v = d.evidence.visit, st = d.evidence.stop;
  t('DETENTION RECORD', L, y, 22, bold);
  y -= 20;
  t(`Load #${p.load.loadNumber} - ${p.invoice.number}`, L, y, 11, font, grey);
  y -= 34;
  const onSite = d.arrivedAt && d.departedAt ? Math.round((Date.parse(d.departedAt) - Date.parse(d.arrivedAt)) / 6e4) : null;
  const rows: [string, string][] = [
    ['Facility', st.name || st.city],
    ['Address', st.address || st.city],
    ['Stop', st.label],
    ['Arrived', when(d.arrivedAt)],
    ['Departed', when(d.departedAt)],
    ['On site', onSite !== null ? `${Math.floor(onSite / 60)} h ${onSite % 60} min` : '-'],
    ['Free time', `${d.evidence.freeHours} hours`],
    ['Detention billed', d.quantity !== undefined ? `${d.quantity} hours` : `$${(d.amount ?? 0).toFixed(2)} (broker's maximum)`],
    ['Broker notified', d.notice ? `Broker notified at ${when(d.notice.sentAt)}${d.notice.sentTo?.length ? ` (${d.notice.sentTo.join(', ')})` : ''}` : ''],
    ['Arrival recorded by', HOW[v.arrivedBy ?? ''] ?? '-'],
    ['Departure recorded by', HOW[v.departedBy ?? ''] ?? '-'],
    ['Distance from facility', v.distanceM !== undefined ? `${v.distanceM} m (facility radius ${st.radiusM ?? 300} m)` : 'Inside the facility geofence'],
    ['GPS accuracy', v.accuracyM !== undefined ? `${Math.round(v.accuracyM)} m` : '-'],
    ['Facility pin', st.lat != null && st.lng != null ? `${st.lat.toFixed(5)}, ${st.lng.toFixed(5)}` : 'None'],
    ['GPS-verified', v.verified ? 'Yes' : 'No'],
  ];
  for (const [k, val] of rows) {
    if (!val) continue;
    t(k, L, y, 10, font, grey);
    t(val, L + 160, y, 11, bold);
    y -= 22;
  }
  const notes = [...v.flags.map((f) => FLAG[f] ?? f), ...(d.evidence.matchesGps ? [] : ['Times on the claim differ from the GPS times']), ...(v.editReason ? [`Driver's reason: ${v.editReason}`] : [])];
  if (notes.length) {
    y -= 8;
    t('Notes', L, y, 10, bold, grey);
    for (const n of notes) { y -= 16; t(`- ${n}`, L, y, 10); }
  }
  t('Times and positions were recorded by the HaulBook driver app on the driver\'s phone.', L, 60, 9, font, grey);
}

/** "MC 1234567" whether the number was typed with or without "MC". */
const mcText = (mc?: string | null) => (!mc?.trim() ? '' : /^\s*mc\b/i.test(mc) ? mc.trim() : `MC ${mc.trim()}`);
/** Simple word wrap by characters (the invoice font is close to fixed width at 9.5 pt). */
const wrap = (s: string, n: number) => s.split('\n').flatMap((para) => {
  const out: string[] = []; let cur = '';
  for (const w of para.split(/\s+/)) { if ((cur + ' ' + w).trim().length > n) { if (cur) out.push(cur); cur = w; } else cur = (cur + ' ' + w).trim(); }
  if (cur) out.push(cur);
  return out;
});

function drawInvoice(page: PDFPage, font: PDFFont, bold: PDFFont, p: PacketInput) {
  const L = 54;
  const R = LETTER[0] - 54;
  let y = LETTER[1] - 64;
  const text = (s: string, x: number, yy: number, size = 10, f = font, color = ink) => page.drawText(safe(s), { x, y: yy, size, font: f, color });
  const right = (s: string, xr: number, yy: number, size = 10, f = font) => text(s, xr - f.widthOfTextAtSize(safe(s), size), yy, size, f);

  text('INVOICE', L, y, 26, bold);
  right(p.invoice.number, R, y + 4, 14, bold);
  y -= 18;
  right(`Date ${day(p.invoice.date)}`, R, y, 10);
  y -= 36;

  const col = (title: string, lines: string[], x: number) => {
    text(title, x, y, 8, bold, grey);
    lines.forEach((l, i) => text(l, x, y - 14 - i * 13, 10, i === 0 ? bold : font));
  };
  const addr = (a?: string | null) => (a ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const from = [p.company.name, ...addr(p.company.address), p.company.phone ?? '', mcText(p.company.mcNumber)].filter(Boolean);
  const to = [p.broker?.name ?? '', ...addr(p.broker?.address), p.broker?.email ?? '', mcText(p.broker?.mc)].filter(Boolean);
  col('FROM', from, L);
  col('BILL TO', to, L + 180);
  // Payment terms and the due date: the broker's terms from the invoice date.
  const terms = p.broker?.termsDays ?? 30;
  const due = new Date(Date.parse(p.invoice.date) + terms * 864e5).toISOString();
  col('LOAD', [`#${p.load.loadNumber}`, `Pickup ${p.load.pickupNumber || '-'}`, `Delivered ${day(p.load.deliveredAt ?? p.load.deliveryAt)}`, `Terms Net ${terms}`, `Due ${day(due)}`], L + 360);
  y -= 14 + 13 * Math.max(from.length, to.length, 5) + 8;
  text(`${p.load.pickupCity}  ->  ${p.load.deliveryCity}`, L, y, 11, bold);
  y -= 28;

  text('DESCRIPTION', L, y, 8, bold, grey);
  right('AMOUNT', R, y, 8, bold);
  y -= 8;
  page.drawLine({ start: { x: L, y }, end: { x: R, y }, thickness: 1, color: rule });
  for (const l of p.invoice.lines) {
    y -= 20;
    text(l.label, L, y, 11, bold);
    right(money(l.amount), R, y, 11);
    if (l.detail) {
      y -= 13;
      text(l.detail, L, y, 9, font, grey);
    }
    y -= 8;
    page.drawLine({ start: { x: L, y }, end: { x: R, y }, thickness: 0.5, color: rule });
  }
  y -= 26;
  text('Total due', L, y, 14, bold);
  right(money(p.invoice.total), R, y, 16, bold);
  y -= 40;
  text(`Remit to ${p.company.factorName || '(add your factoring company in Settings)'}. Rate confirmation and signed proof of delivery are attached.`, L, y, 9, font, grey);
  // Billing the broker directly: how to pay (ACH details or a check address), as the carrier wrote it in Settings.
  if (p.company.direct && p.company.remitInstructions?.trim()) {
    y -= 18;
    text('HOW TO PAY', L, y, 8, bold, grey);
    for (const l of wrap(p.company.remitInstructions.trim(), 95).slice(0, 6)) { y -= 13; text(l, L, y, 9.5); }
  }
}

/** A drawn stand-in for demo pages that have no photo. Clearly marked as a sample. */
export function drawSamplePage(page: PDFPage, font: PDFFont, bold: PDFFont, type: string, load: PacketInput['load']) {
  const L = 60;
  let y = LETTER[1] - 80;
  const t = (s: string, x: number, yy: number, size = 11, f = font, color = ink) => page.drawText(safe(s), { x, y: yy, size, font: f, color });
  t(type === 'rate_con' ? 'LOAD CONFIRMATION' : type === 'pod' ? 'BILL OF LADING' : (DOC_LABELS[type] ?? 'DOCUMENT').toUpperCase(), L, y, 22, bold);
  t('SAMPLE PAGE (demo, no photo)', LETTER[0] - 250, y + 4, 9, bold, grey);
  y -= 40;
  for (const [k, v] of [['Load #', load.loadNumber], ['Pickup #', load.pickupNumber || '-'], ['From', load.pickupCity], ['To', load.deliveryCity]]) {
    t(k, L, y, 10, font, grey);
    t(v, L + 110, y, 12, bold);
    y -= 26;
  }
  y -= 10;
  for (let i = 0; i < 14; i++) page.drawLine({ start: { x: L, y: y - i * 24 }, end: { x: LETTER[0] - L, y: y - i * 24 }, thickness: 0.5, color: rule });
  if (type === 'pod') {
    t('RECEIVED BY (CONSIGNEE SIGNATURE)', L, 150, 10, bold, grey);
    page.drawLine({ start: { x: L, y: 110 }, end: { x: 320, y: 110 }, thickness: 1, color: ink });
    t('J. Ruiz', L + 20, 118, 26, bold, rgb(0.12, 0.24, 0.67));
  }
}
