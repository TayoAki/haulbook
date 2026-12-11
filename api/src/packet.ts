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
  company: { name: string; mcNumber: string; factorName: string };
  broker?: { name: string; email: string; mc: string };
  load: { loadNumber: string; pickupNumber: string; pickupCity: string; deliveryCity: string; pickupAt: string; deliveredAt?: string; deliveryAt: string };
  invoice: { number: string; lines: Line[]; total: number; date: string };
  /** rate con pages first, then POD pages */
  docs: { type: string; pages: { key: string; contentType?: string; sample?: string }[] }[];
}

/** One PDF per load: invoice page, then the rate confirmation, then the signed POD. */
export async function buildPacket(p: PacketInput): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Invoice ${p.invoice.number}`);
  pdf.setProducer('HaulBook');
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  drawInvoice(pdf.addPage(LETTER), font, bold, p);

  for (const doc of p.docs) {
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
  col('FROM', [p.company.name, p.company.mcNumber], L);
  col('BILL TO', [p.broker?.name ?? '', p.broker?.email ?? '', p.broker?.mc ?? ''].filter(Boolean), L + 180);
  col('LOAD', [`#${p.load.loadNumber}`, `Pickup ${p.load.pickupNumber || '-'}`, `Delivered ${day(p.load.deliveredAt ?? p.load.deliveryAt)}`], L + 360);
  y -= 70;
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
  text(`Remit to ${p.company.factorName}. Rate confirmation and signed proof of delivery are attached.`, L, y, 9, font, grey);
}

/** A drawn stand-in for demo pages that have no photo. Clearly marked as a sample. */
function drawSamplePage(page: PDFPage, font: PDFFont, bold: PDFFont, type: string, load: PacketInput['load']) {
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
