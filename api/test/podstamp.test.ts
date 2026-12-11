// stampPod as a function (plan 06, seam 2): stamp placement on portrait and landscape pages and on PDFs,
// long names, Spanish characters, refusals and the certificate. No server needed: `bun test test/podstamp.test.ts`.
import { describe, expect, test } from 'bun:test';
import jpeg from 'jpeg-js';
import { PDFDocument } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
import { drawReceipt, sha256, stampPod, strokesPath, STAMP_H, type ESignRecord } from '../src/podstamp';

function photo(w: number, h: number) {
  const data = Buffer.alloc(w * h * 4, 220);
  return new Uint8Array(jpeg.encode({ data, width: w, height: h }, 80).data);
}
async function pdfOf(sizes: [number, number][]) {
  const d = await PDFDocument.create();
  for (const s of sizes) d.addPage(s).drawText('Original BOL text', { x: 40, y: 40, size: 12 });
  return d.save();
}
async function text(bytes: Uint8Array) {
  const { text, totalPages } = await extractText(await getDocumentProxy(bytes.slice()), { mergePages: false });
  return { pages: text as string[], totalPages };
}

const rec = (o: Partial<ESignRecord> = {}): ESignRecord => ({
  signerName: 'María José Peña-Núñez', signerRole: 'receiver', consentText: 'Acepto firmar este recibo de entrega de forma electrónica.', consentLang: 'es',
  consentedAt: '2026-12-10T20:01:00.000Z', signedAt: '2026-12-10T20:02:00.000Z', receivedAt: '2026-12-10T20:02:05.000Z', tz: 'America/Chicago',
  gps: { lat: 38.25271, lng: -85.75853, accuracyM: 40, at: '2026-12-10T20:02:00.000Z' }, exceptions: '2 cajas dañadas → rechazadas',
  strokes: [[{ x: 0.1, y: 0.5, t: 0 }, { x: 0.4, y: 0.2, t: 50 }, { x: 0.8, y: 0.7, t: 120 }], [{ x: 0.5, y: 0.5, t: 300 }]], padAspect: 2.5,
  pagesSha256: ['a'.repeat(64)], strokesSha256: 'b'.repeat(64), stampedKey: '', stampedSha256: '', handedBy: 'u_1', appVersion: '1.3.0', deviceId: 'Pixel 8', flags: [], ...o,
});
const ctx = { docId: 'doc_test', load: { loadNumber: 'BW-11088', pickupNumber: 'PU 55377', pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY' }, company: { name: 'Marcus Trucking', timeZone: 'America/Chicago' }, driverName: 'Marcus', events: [{ kind: 'signed', at: '2026-12-10T20:02:00.000Z', actor: 'Marcus' }] };

describe('stampPod', () => {
  test('photo pages: signature stamped on the last page only, photo shrunk above the band, certificate last', async () => {
    const out = await stampPod({ ...ctx, pages: [{ data: photo(300, 400), contentType: 'image/jpeg' }, { data: photo(400, 300), contentType: 'image/jpeg' }], esign: rec() });
    expect(out.pageCount).toBe(3);
    expect(out.sha256).toBe(sha256(out.pdf));
    const t = await text(out.pdf);
    expect(t.pages[0]).not.toContain('Signed electronically');
    expect(t.pages[1]).toContain('Signed electronically on HaulBook');
    expect(t.pages[1]).toContain('María José Peña-Núñez');
    expect(t.pages[1]).toContain('Exceptions: 2 cajas dañadas -> rechazadas');
    expect(t.pages[1]).toContain('38.25271, -85.75853 (within 40 m)');
    expect(t.pages[1]).toContain('CST');
    expect(t.pages[2]).toContain('Signature certificate');
    expect(t.pages[2]).toContain('a'.repeat(64));
    expect(t.pages[2]).toContain('Receiver signed');
  });

  test('PDF pages keep their size (portrait and landscape); the last one is redrawn above the stamp', async () => {
    const src = await pdfOf([[612, 792], [792, 612]]);
    const out = await stampPod({ ...ctx, pages: [{ data: src, contentType: 'application/pdf' }], esign: rec() });
    const d = await PDFDocument.load(out.pdf);
    expect(d.getPageCount()).toBe(3);
    expect(d.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    expect(d.getPage(1).getSize()).toEqual({ width: 792, height: 612 });
    const t = await text(out.pdf);
    expect(t.pages[1]).toContain('Original BOL text');
    expect(t.pages[1]).toContain('Signed electronically on HaulBook');
    expect(STAMP_H).toBeLessThan(612 / 3);
  });

  test('a very long name and exceptions stay inside the stamp; refusals say so', async () => {
    const long = 'Bartholomew Maximilian Fitzgerald-Worthington the Third of Louisville Distribution';
    const out = await stampPod({ ...ctx, pages: [{ data: photo(300, 400), contentType: 'image/jpeg' }], esign: rec({ signerName: long, exceptions: 'damaged '.repeat(60) }) });
    expect((await text(out.pdf)).pages[0]).toContain('...');
    const refused = await stampPod({ ...ctx, pages: [{ data: photo(300, 400), contentType: 'image/jpeg' }], esign: rec({ refused: { reason: 'Paper only' }, strokes: [], consentedAt: undefined }) });
    const t = await text(refused.pdf);
    expect(t.pages[0]).toContain('RECEIVER REFUSED TO SIGN');
    expect(t.pages[0]).toContain('Reason: Paper only');
    expect(t.pages[1]).toContain('Not given');
  });

  test('strokes become vector paths fitted to the box; a tap is a dot', () => {
    expect(strokesPath([[{ x: 0, y: 0, t: 0 }, { x: 1, y: 1, t: 9 }]], 200, 80)).toBe('M0 0 L200 80');
    expect(strokesPath([[{ x: 0.5, y: 0.5, t: 0 }]], 100, 40)).toBe('M50 20 L50.6 20.6');
  });

  test('delivery receipt has the load, not the rate', async () => {
    const bytes = await drawReceipt({ carrier: 'Marcus Trucking', loadNumber: 'BW-1', pickupNumber: 'PU 9', from: 'Little Rock, AR', to: 'Louisville, KY', commodity: 'Canned goods', weightLbs: 41000 }, '2026-12-10T20:02:00.000Z', 'America/Chicago');
    const t = (await text(bytes)).pages[0];
    expect(t).toContain('DELIVERY RECEIPT');
    expect(t).toContain('41,000 lbs');
    expect(t).not.toContain('$');
  });
});
