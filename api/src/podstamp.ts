// E-signed POD document (plan 06): the receiver's signature, printed name, time and GPS stamped onto the last
// POD page, then a signature certificate page. Pure: bytes in, bytes out (no database), so it is tested as a function.
// The same stamp serves the bill of lading signed by the shipper at pickup (signerRole 'shipper', with BOL fields).
import { createHash } from 'node:crypto';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { placeFile, safe } from './packet';

export type ESignFlag = 'clock_skew' | 'hash_mismatch' | 'no_gps' | 'receipt_differs';
export type StrokePoint = { x: number; y: number; t: number };

/** The delivery receipt made from the load when there is no paper. The receiver signs this. */
export interface Receipt {
  carrier: string;
  loadNumber: string;
  pickupNumber: string;
  from: string;
  to: string;
  commodity?: string;
  weightLbs?: number;
}

/** What the shipper confirms on an e-signed BOL at pickup (all optional except what the shipper filled in). */
export interface BolFields {
  pieces?: number;
  pallets?: number;
  weightLbs?: number;
  sealNumber?: string;
  /** "Shipper load and count": the driver didn't count the freight; the shipper loaded and counted it. */
  shipperLoadCount?: boolean;
}

export type SignerRole = 'receiver' | 'shipper';

/** documents.esign: present only for e-signed (or refused) PODs and BOLs. */
export interface ESignRecord {
  signerName: string;
  /** receiver = POD at delivery; shipper = BOL at pickup. */
  signerRole: SignerRole;
  bol?: BolFields;
  consentText: string;
  consentLang: 'en' | 'es';
  consentedAt?: string;
  shownAt?: string;
  /** Phone clock. */
  signedAt: string;
  /** Server clock at upload. */
  receivedAt: string;
  /** Phone clock when the upload was sent (judges skew; signedAt may be hours older when the phone was offline). */
  uploadClock?: string;
  tz: string;
  gps?: { lat: number; lng: number; accuracyM: number; at: string };
  exceptions?: string;
  refused?: { reason: string };
  /** Normalised 0..1 inside the pad, t = ms from the first touch. */
  strokes: StrokePoint[][];
  /** Width / height of the signature pad on the phone. */
  padAspect?: number;
  receipt?: Receipt;
  pagesSha256: string[];
  strokesSha256: string;
  stampedKey: string;
  stampedSha256: string;
  /** Driver user id: whose phone collected it. */
  handedBy: string;
  appVersion: string;
  deviceId: string;
  flags: ESignFlag[];
}

export const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
/** Same string on the phone (app/src/lib/esignCore.ts) and here. */
export const strokesCanon = (strokes: StrokePoint[][]) => JSON.stringify(strokes.map((s) => s.map((p) => [p.x, p.y, p.t])));
export const receiptCanon = (r: Receipt) => JSON.stringify([r.carrier, r.loadNumber, r.pickupNumber, r.from, r.to, r.commodity ?? '', r.weightLbs ?? null]);

const LETTER: [number, number] = [612, 792];
export const STAMP_H = 176;
const ink = rgb(0.086, 0.094, 0.114);
const grey = rgb(0.45, 0.47, 0.5);
const pen = rgb(0.08, 0.2, 0.62);
const red = rgb(0.7, 0.12, 0.1);
const line = rgb(0.75, 0.74, 0.71);

export function when(iso: string | undefined, tz: string) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' }).format(d);
  } catch {
    return d.toISOString();
  }
}
/** Words that change between the receiver's POD and the shipper's BOL. */
export function roleWords(role: SignerRole | undefined) {
  return role === 'shipper'
    ? { doc: 'Bill of lading', docShort: 'BOL', who: 'shipper', Who: 'Shipper', sigLabel: 'SHIPPED BY (SHIPPER SIGNATURE)', refusedLabel: 'SHIPPER REFUSED TO SIGN' }
    : { doc: 'Proof of delivery', docShort: 'POD', who: 'receiver', Who: 'Receiver', sigLabel: 'RECEIVED BY (CONSIGNEE SIGNATURE)', refusedLabel: 'RECEIVER REFUSED TO SIGN' };
}

/** One line for the BOL fields the shipper confirmed (empty when none). */
export function bolLine(b?: BolFields) {
  if (!b) return '';
  return [
    b.pieces != null ? `${b.pieces.toLocaleString('en-US')} pieces` : '',
    b.pallets != null ? `${b.pallets.toLocaleString('en-US')} pallets` : '',
    b.weightLbs != null ? `${b.weightLbs.toLocaleString('en-US')} lbs` : '',
    b.sealNumber ? `Seal # ${b.sealNumber}` : '',
    b.shipperLoadCount ? 'Shipper load and count' : '',
  ].filter(Boolean).join(' · ');
}

const gpsText = (g?: ESignRecord['gps']) => (g ? `${g.lat.toFixed(5)}, ${g.lng.toFixed(5)} (within ${Math.round(g.accuracyM)} m)` : 'Not available');

function wrap(text: string, font: PDFFont, size: number, maxW: number, maxLines = 99) {
  const out: string[] = [];
  for (const para of safe(text).split(/\n/)) {
    let cur = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      let w = word;
      // Hashes and other long words: break them.
      while (font.widthOfTextAtSize(w, size) > maxW) {
        let n = w.length;
        while (n > 1 && font.widthOfTextAtSize(w.slice(0, n), size) > maxW) n--;
        if (cur) { out.push(cur); cur = ''; }
        out.push(w.slice(0, n));
        w = w.slice(n);
      }
      const next = cur ? `${cur} ${w}` : w;
      if (font.widthOfTextAtSize(next, size) > maxW) { out.push(cur); cur = w; } else cur = next;
    }
    out.push(cur);
  }
  if (out.length > maxLines) return [...out.slice(0, maxLines - 1), `${out[maxLines - 1].slice(0, Math.max(0, out[maxLines - 1].length - 3))}...`];
  return out;
}

/** SVG path of the strokes, fitted into a w x h box (y down, as SVG). */
export function strokesPath(strokes: StrokePoint[][], w: number, h: number) {
  const f = (n: number) => (Math.round(n * 100) / 100).toString();
  return strokes
    .filter((s) => s.length)
    .map((s) => {
      const pts = s.map((p) => [Math.min(1, Math.max(0, p.x)) * w, Math.min(1, Math.max(0, p.y)) * h]);
      if (pts.length === 1) pts.push([pts[0][0] + 0.6, pts[0][1] + 0.6]);
      return pts.map(([x, y], i) => `${i ? 'L' : 'M'}${f(x)} ${f(y)}`).join(' ');
    })
    .join(' ');
}

interface Ctx {
  docId: string;
  load: { loadNumber: string; pickupNumber?: string; pickupCity: string; deliveryCity: string };
  company: { name: string; timeZone: string };
  driverName: string;
  events: { kind: string; at: string; actor?: string; detail?: Record<string, unknown> }[];
}

function drawStamp(page: PDFPage, font: PDFFont, bold: PDFFont, rec: ESignRecord, ctx: Ctx) {
  const { width } = page.getSize();
  const x0 = 24;
  const y0 = 12;
  const w = width - 48;
  const h = STAMP_H - 18;
  page.drawRectangle({ x: x0, y: y0, width: w, height: h, color: rgb(1, 1, 1), borderColor: ink, borderWidth: 1 });
  const t = (s: string, x: number, y: number, size = 9, f = font, color = ink) => page.drawText(safe(s), { x, y, size, font: f, color });
  const top = y0 + h;
  const sigW = Math.min(230, w * 0.42);
  const lx = x0 + 12;
  const rx = x0 + 24 + sigW;
  const rw = x0 + w - 10 - rx;

  const rw0 = roleWords(rec.signerRole);
  t(rec.refused ? rw0.refusedLabel : rw0.sigLabel, lx, top - 16, 8, bold, rec.refused ? red : grey);
  if (rec.refused) {
    wrap(`Reason: ${rec.refused.reason}`, font, 10, sigW, 5).forEach((l, i) => t(l, lx, top - 40 - i * 13, 10));
  } else {
    // The signature as vector paths, fitted into the box with the pad's shape.
    const boxH = 84;
    const a = rec.padAspect && rec.padAspect > 0.3 && rec.padAspect < 10 ? rec.padAspect : 3;
    const sw = Math.min(sigW, boxH * a);
    const sh = sw / a;
    const path = strokesPath(rec.strokes, sw, sh);
    if (path) page.drawSvgPath(path, { x: lx, y: top - 24 - (boxH - sh) / 2, borderColor: pen, borderWidth: 1.6 });
  }
  page.drawLine({ start: { x: lx, y: y0 + 46 }, end: { x: lx + sigW, y: y0 + 46 }, thickness: 0.8, color: ink });
  t(rec.signerName, lx, y0 + 30, 12, bold);
  t(rec.refused ? `Name given by the ${rw0.who}` : `Printed name (${rw0.who})`, lx, y0 + 16, 8, font, grey);

  let y = top - 16;
  const right = (s: string, size = 9, f = font, color = ink) => {
    for (const l of wrap(s, f, size, rw, 3)) {
      t(l, rx, y, size, f, color);
      y -= size + 3.5;
    }
  };
  right(rec.refused ? 'Refusal recorded on HaulBook' : 'Signed electronically on HaulBook', 11, bold);
  y -= 2;
  right(`Time: ${when(rec.signedAt, ctx.company.timeZone)}`);
  right(`GPS: ${gpsText(rec.gps)}`);
  right(`Load #${ctx.load.loadNumber}${ctx.load.pickupNumber ? `   Pickup ${ctx.load.pickupNumber}` : ''}`);
  right(`Collected on ${ctx.driverName}'s phone for ${ctx.company.name}`);
  if (bolLine(rec.bol)) right(bolLine(rec.bol), 9, bold);
  if (rec.exceptions) {
    y -= 2;
    for (const l of wrap(`Exceptions: ${rec.exceptions}`, bold, 9, rw, 3)) {
      t(l, rx, y, 9, bold, red);
      y -= 12.5;
    }
  }
  if (rec.flags.length) right(`Flags: ${rec.flags.join(', ')}`, 8, font, red);
  t(`Record ${ctx.docId}. Signature certificate on the next page.`, rx, y0 + 8, 7, font, grey);
}

const eventLabels = (role?: SignerRole): Record<string, string> => ({
  shown: `Pages shown to the ${roleWords(role).who}`,
  consented: `${roleWords(role).Who} agreed to sign electronically`,
  signed: `${roleWords(role).Who} signed`,
  refused: `${roleWords(role).Who} refused to sign`,
  uploaded: 'Received by the HaulBook server',
  stamped: `Signed ${roleWords(role).docShort} document made`,
  viewed: 'Viewed by the office',
  sent_in_packet: 'Sent in an invoice packet',
  rejected: 'Rejected by the office',
});

function drawCertificate(pdf: PDFDocument, font: PDFFont, bold: PDFFont, rec: ESignRecord, ctx: Ctx) {
  let page = pdf.addPage(LETTER);
  const L = 54;
  const W = LETTER[0] - 108;
  let y = LETTER[1] - 64;
  const t = (s: string, x: number, yy: number, size = 9.5, f = font, color = ink) => page.drawText(safe(s), { x, y: yy, size, font: f, color });
  const room = (n: number) => {
    if (y - n > 48) return;
    page = pdf.addPage(LETTER);
    y = LETTER[1] - 64;
    t('Signature certificate (continued)', L, y, 12, bold);
    y -= 26;
  };
  t('Signature certificate', L, y, 22, bold);
  y -= 18;
  const rw = roleWords(rec.signerRole);
  t(rec.refused ? `${rw.doc}: ${rw.who} refused to sign` : `${rw.doc} signed electronically on HaulBook`, L, y, 10, font, grey);
  y -= 26;
  const tz = ctx.company.timeZone;
  const rows: [string, string][] = [
    ['Load', `#${ctx.load.loadNumber}${ctx.load.pickupNumber ? `, pickup ${ctx.load.pickupNumber}` : ''}`],
    ['Route', `${ctx.load.pickupCity} -> ${ctx.load.deliveryCity}`],
    ['Carrier', ctx.company.name],
    ['Signer', `${rec.signerName} (${rec.signerRole})`],
    ...(rec.refused ? [['Refused', rec.refused.reason] as [string, string]] : []),
    ['Signed at', `${when(rec.signedAt, tz)}  (${rec.signedAt}, phone clock)`],
    ['Received at', `${when(rec.receivedAt, tz)}  (${rec.receivedAt}, server clock)`],
    ['Consent', rec.consentedAt ? `"${rec.consentText}" (${rec.consentLang === 'es' ? 'Spanish' : 'English'}), agreed ${when(rec.consentedAt, tz)}` : 'Not given'],
    ['GPS', rec.gps ? `${gpsText(rec.gps)}, fix at ${when(rec.gps.at, tz)}` : 'Not available (location off or denied)'],
    ...(rec.bol ? [['Shipment', bolLine(rec.bol) || 'Nothing filled in'] as [string, string]] : []),
    ['Exceptions', rec.exceptions || 'None written'],
    ['Collected by', `${ctx.driverName} (driver, ${rec.handedBy}), on the driver's phone`],
    ['Device', `${rec.deviceId}, HaulBook ${rec.appVersion}, phone time zone ${rec.tz}`],
    ['Paperwork', rec.receipt ? `${rec.signerRole === 'shipper' ? 'Bill of lading' : 'Delivery receipt'} made from the load (no paper at the dock)` : `${rec.pagesSha256.length} scanned page${rec.pagesSha256.length === 1 ? '' : 's'}`],
    ['Flags', rec.flags.length ? rec.flags.join(', ') : 'None'],
    ['Record', ctx.docId],
  ];
  for (const [k, v] of rows) {
    const ls = wrap(v, font, 9.5, W - 110);
    room(ls.length * 13 + 6);
    t(k, L, y, 9, bold, grey);
    ls.forEach((l, i) => t(l, L + 110, y - i * 13, 9.5));
    y -= ls.length * 13 + 6;
  }
  y -= 8;
  room(60);
  t('Hashes (SHA-256)', L, y, 11, bold);
  y -= 16;
  const hashRows: [string, string][] = [...rec.pagesSha256.map((h, i) => [rec.receipt ? 'Receipt' : `Page ${i + 1}`, h] as [string, string]), ['Signature', rec.strokesSha256 || '-']];
  for (const [k, v] of hashRows) {
    room(14);
    t(k, L, y, 8.5, bold, grey);
    t(v, L + 110, y, 8);
    y -= 13;
  }
  y -= 4;
  wrap("This PDF's own SHA-256 is kept in HaulBook's record of this signature; it can't be printed inside the same file. A changed copy won't match it.", font, 8, W).forEach((l) => {
    room(12);
    t(l, L, y, 8, font, grey);
    y -= 11;
  });
  y -= 12;
  room(40);
  t('Event log', L, y, 11, bold);
  y -= 16;
  for (const e of ctx.events) {
    room(14);
    t(when(e.at, tz), L, y, 8.5, font, grey);
    t(`${eventLabels(rec.signerRole)[e.kind] ?? e.kind}${e.actor ? ` (${e.actor})` : ''}`, L + 170, y, 9);
    y -= 13;
  }
}

/**
 * Stamp the receiver's signature on the last POD page and add a signature certificate page.
 * Nothing on the paperwork is covered: the last page is shrunk to leave a band at the bottom for the stamp.
 */
export async function stampPod(input: Ctx & { pages: { data: Uint8Array; contentType: string }[]; esign: ESignRecord }): Promise<{ pdf: Uint8Array; sha256: string; pageCount: number }> {
  const pdf = await PDFDocument.create();
  const rw = roleWords(input.esign.signerRole);
  pdf.setTitle(`${rw.doc}, load ${safe(input.load.loadNumber)}`);
  pdf.setProducer('HaulBook');
  pdf.setSubject(input.esign.refused ? `${rw.Who} refused to sign` : `Signed electronically by ${safe(input.esign.signerName)}`);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const header = `${rw.doc} - Load #${input.load.loadNumber}`;

  const files = input.pages;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const last = i === files.length - 1;
    if (!last) {
      await placeFile(pdf, bold, f.data, f.contentType, header).catch(() => unreadable(pdf, font, f.contentType, rw.doc));
      continue;
    }
    if (!f.contentType.includes('pdf')) {
      const added = await placeFile(pdf, bold, f.data, f.contentType, header, STAMP_H).catch(() => null);
      const page = added?.[0] ?? unreadable(pdf, font, f.contentType, rw.doc);
      drawStamp(page, font, bold, input.esign, input);
      continue;
    }
    // PDF: copy all but its last page; the last page is redrawn smaller above the stamp band.
    const src = await PDFDocument.load(f.data, { ignoreEncryption: true }).catch(() => null);
    if (!src || !src.getPageCount()) {
      drawStamp(unreadable(pdf, font, f.contentType, rw.doc), font, bold, input.esign, input);
      continue;
    }
    const idx = src.getPageIndices();
    const before = await pdf.copyPages(src, idx.slice(0, -1));
    before.forEach((p) => pdf.addPage(p));
    const lastSrc = src.getPage(idx[idx.length - 1]);
    let page: PDFPage;
    try {
      const emb = await pdf.embedPage(lastSrc);
      const { width, height } = lastSrc.getSize();
      page = pdf.addPage([width, height]);
      const s = (height - STAMP_H) / height;
      page.drawPage(emb, { x: (width - width * s) / 2, y: STAMP_H, width: width * s, height: height * s });
    } catch {
      // Can't redraw it: copy the page and stamp over its bottom band.
      [page] = await pdf.copyPages(src, [idx[idx.length - 1]]);
      pdf.addPage(page);
    }
    drawStamp(page, font, bold, input.esign, input);
  }
  if (!files.length) drawStamp(pdf.addPage(LETTER), font, bold, input.esign, input);
  drawCertificate(pdf, font, bold, input.esign, input);
  const bytes = await pdf.save();
  return { pdf: bytes, sha256: sha256(bytes), pageCount: pdf.getPageCount() };
}

function unreadable(pdf: PDFDocument, font: PDFFont, type: string, doc = 'Proof of delivery') {
  const page = pdf.addPage(LETTER);
  page.drawText(safe(`${doc}: this page could not be embedded (${type}). The original file is kept with the load.`), { x: 48, y: 700, size: 11, font, color: ink });
  return page;
}

/**
 * One-page delivery receipt filled from the load (no rate), for deliveries with no paper to sign.
 * kind 'bol': the same page as a short-form bill of lading for a pickup with no paper BOL.
 */
export async function drawReceipt(r: Receipt, deliveredAt: string, tz: string, kind: 'pod' | 'bol' = 'pod'): Promise<Uint8Array> {
  const bol = kind === 'bol';
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${bol ? 'Bill of lading' : 'Delivery receipt'}, load ${safe(r.loadNumber)}`);
  pdf.setProducer('HaulBook');
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage(LETTER);
  const L = 60;
  let y = LETTER[1] - 80;
  const t = (s: string, x: number, yy: number, size = 11, f = font, color = ink) => page.drawText(safe(s), { x, y: yy, size, font: f, color });
  t(bol ? 'BILL OF LADING' : 'DELIVERY RECEIPT', L, y, 22, bold);
  y -= 20;
  t(bol ? `Short form, made on HaulBook for ${r.carrier}. No paper bill of lading at pickup. Not negotiable.` : `Made on HaulBook for ${r.carrier}. No paper bill of lading at delivery.`, L, y, 9, font, grey);
  y -= 34;
  const rows: [string, string][] = [
    ['Carrier', r.carrier],
    ['Load #', r.loadNumber],
    ['Pickup #', r.pickupNumber || '-'],
    ['From', r.from],
    ['To', r.to],
    ['Commodity', r.commodity || '-'],
    ['Weight', r.weightLbs ? `${r.weightLbs.toLocaleString('en-US')} lbs` : '-'],
    [bol ? 'Shipped' : 'Delivered', when(deliveredAt, tz)],
  ];
  for (const [k, v] of rows) {
    t(k, L, y, 10, font, grey);
    t(v, L + 110, y, 12, bold);
    y -= 26;
  }
  y -= 10;
  for (let i = 0; i < 6; i++) page.drawLine({ start: { x: L, y: y - i * 24 }, end: { x: LETTER[0] - L, y: y - i * 24 }, thickness: 0.5, color: line });
  t(bol ? 'Received by the carrier from the shipper in apparent good order, except as noted.' : 'Received the goods above in apparent good order, except as noted.', L, y - 6 * 24 - 10, 10);
  return pdf.save();
}
