// Broker statement PDF (plan 09): one page (or more) listing every open invoice billed to one broker, with aging.
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';

const LETTER: [number, number] = [612, 792];
const ink = rgb(0.086, 0.094, 0.114);
const grey = rgb(0.54, 0.56, 0.6);
const red = rgb(0.76, 0.21, 0.17);
const rule = rgb(0.886, 0.871, 0.839);

const safe = (s: string) => s.replace(/→/g, '->').replace(/[–—]/g, '-').replace(/[^\x20-\x7E\xA0-\xFF]/g, '');
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '-');

export interface StatementInput {
  company: { name: string; mcNumber: string; remitTo: string; replyTo?: string };
  broker: { name: string; mc?: string; email?: string };
  /** Calendar day the statement is for (YYYY-MM-DD). */
  asOf: string;
  invoices: { number: string; loadNumber: string; sentAt?: string; dueAt?: string; daysLate: number; total: number; paid: number; balance: number }[];
  buckets: Record<string, number>;
  total: number;
  /** Plan 05: a link where the broker can pay online. */
  payLink?: string;
}

export async function buildStatement(p: StatementInput): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Statement for ${p.broker.name}`);
  pdf.setProducer('HaulBook');
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const L = 48, R = LETTER[0] - 48;
  // Columns: invoice, load, sent, due, days late, amount, paid, balance
  const cols = [L, L + 70, L + 160, L + 225, L + 290, R - 150, R - 80, R];

  let page = pdf.addPage(LETTER);
  let y = LETTER[1] - 60;
  const text = (pg: PDFPage, s: string, x: number, yy: number, size = 9, f: PDFFont = font, color = ink) => pg.drawText(safe(s), { x, y: yy, size, font: f, color });
  const right = (pg: PDFPage, s: string, xr: number, yy: number, size = 9, f: PDFFont = font, color = ink) => text(pg, s, xr - f.widthOfTextAtSize(safe(s), size), yy, size, f, color);

  text(page, 'STATEMENT', L, y, 24, bold);
  right(page, `As of ${day(p.asOf)}`, R, y + 4, 11, bold);
  y -= 34;
  const block = (title: string, lines: string[], x: number) => {
    text(page, title, x, y, 8, bold, grey);
    lines.forEach((l, i) => text(page, l, x, y - 14 - i * 13, 10, i === 0 ? bold : font));
  };
  block('FROM', [p.company.name, p.company.mcNumber].filter(Boolean), L);
  block('TO', [p.broker.name, p.broker.mc ?? '', p.broker.email ?? ''].filter(Boolean), L + 250);
  y -= 70;

  // Aging summary
  const labels: [string, string][] = [['current', 'Not yet due'], ['1-30', '1-30 days late'], ['31-60', '31-60'], ['61-90', '61-90'], ['90+', 'Over 90']];
  const w = (R - L) / labels.length;
  labels.forEach(([k, label], i) => {
    text(page, label, L + i * w, y, 8, bold, grey);
    text(page, money(p.buckets[k] ?? 0), L + i * w, y - 14, 11, bold, k !== 'current' && (p.buckets[k] ?? 0) > 0 ? red : ink);
  });
  y -= 44;

  const header = (pg: PDFPage) => {
    ['INVOICE', 'LOAD', 'SENT', 'DUE'].forEach((h, i) => text(pg, h, cols[i], y, 8, bold, grey));
    right(pg, 'DAYS LATE', cols[5] - 14, y, 8, bold, grey);
    right(pg, 'AMOUNT', cols[5] + 50, y, 8, bold, grey);
    right(pg, 'PAID', cols[6] + 30, y, 8, bold, grey);
    right(pg, 'BALANCE', cols[7], y, 8, bold, grey);
    y -= 8;
    pg.drawLine({ start: { x: L, y }, end: { x: R, y }, thickness: 1, color: rule });
  };
  header(page);
  for (const inv of p.invoices) {
    if (y < 110) {
      page = pdf.addPage(LETTER);
      y = LETTER[1] - 60;
      text(page, `Statement for ${p.broker.name} (continued)`, L, y, 10, bold, grey);
      y -= 24;
      header(page);
    }
    y -= 16;
    text(page, inv.number, cols[0], y, 9, bold);
    text(page, `#${inv.loadNumber}`, cols[1], y);
    text(page, day(inv.sentAt), cols[2], y);
    text(page, day(inv.dueAt), cols[3], y);
    right(page, inv.daysLate > 0 ? String(inv.daysLate) : '-', cols[5] - 14, y, 9, font, inv.daysLate > 0 ? red : ink);
    right(page, money(inv.total), cols[5] + 50, y);
    right(page, inv.paid ? money(inv.paid) : '-', cols[6] + 30, y);
    right(page, money(inv.balance), cols[7], y, 9, bold);
    y -= 6;
    page.drawLine({ start: { x: L, y }, end: { x: R, y }, thickness: 0.5, color: rule });
  }
  y -= 26;
  text(page, `Total open: ${p.invoices.length} invoice${p.invoices.length === 1 ? '' : 's'}`, L, y, 12, bold);
  right(page, money(p.total), R, y, 14, bold);
  y -= 34;
  text(page, `Remit to ${p.company.remitTo}.`, L, y, 9, font, grey);
  if (p.payLink) { y -= 14; text(page, `Pay online: ${p.payLink}`, L, y, 9, font, grey); }
  if (p.company.replyTo) { y -= 14; text(page, `Questions or copies of any invoice: ${p.company.replyTo}`, L, y, 9, font, grey); }
  return pdf.save();
}
