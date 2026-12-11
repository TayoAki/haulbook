// The app's receipt reading helpers (app/src/lib/receiptCore.ts): amount prefill, the office's "Read from receipt"
// line, scale weights and the document inbox rows. No server: `bun test test/app-receipt.test.ts`.
import { describe, expect, test } from 'bun:test';
import { fuelNeedsPhoto, markUploaded, prefillAmount, readAmountLine, readingRows, scaleSummary } from '../../app/src/lib/receiptCore';
import type { TicketReading } from '../../app/src/types';

const r = (o: Partial<TicketReading> = {}): TicketReading => ({ status: 'read', kind: 'lumper', fields: { amount: 185 }, confidence: { amount: 0.95 }, lowConfidence: [], source: 'fake/fast', cost: 0.001, readAt: '', ...o });

describe('driver: amount prefill', () => {
  test('fills an empty amount, flagged only when unsure', () => {
    expect(prefillAmount(r(), '')).toEqual({ amount: '185.00', filled: true, flagged: false });
    expect(prefillAmount(r({ lowConfidence: ['amount'] }), '')).toEqual({ amount: '185.00', filled: true, flagged: true });
  });
  test("never overwrites what the driver typed; nothing when not read", () => {
    expect(prefillAmount(r(), '150')).toEqual({ amount: '150', filled: false, flagged: false });
    expect(prefillAmount(r({ status: 'not_read', fields: {} }), '')).toEqual({ amount: '', filled: false, flagged: false });
    expect(prefillAmount(null, '')).toEqual({ amount: '', filled: false, flagged: false });
  });
  test('read pages carry the server key so they are not uploaded twice', () => {
    const out = markUploaded([{ uri: 'file:///a.jpg' }], { readingId: 'tr_1', reading: r(), pages: [{ uri: 'https://x/f', key: 'co/receipts/f.jpg' }] });
    expect(out).toEqual([{ uri: 'file:///a.jpg', key: 'co/receipts/f.jpg' }]);
  });
});

describe('office', () => {
  test('"Read from receipt" with the mismatch flag', () => {
    expect(readAmountLine({ ...r(), mismatch: true }, 150)).toEqual({ text: 'Read from receipt: $185.00', mismatch: true, unsure: false });
    expect(readAmountLine(r(), 185)?.mismatch).toBe(false);
    expect(readAmountLine(r({ status: 'not_read', fields: {} }), 185)).toBeNull();
  });
  test('scale weights, over 80,000 flagged', () => {
    const s = scaleSummary(r({ kind: 'scale', fields: { grossLbs: 81240, netLbs: 48140, axleLbs: [12040, 34420, 34780] }, overweight: true }));
    expect(s).toEqual({ line: '81,240 lb gross · 48,140 lb net', axles: 'Steer 12,040 lb · Drive 34,420 lb · Trailer 34,780 lb', overweight: true, warning: 'Over 80,000 lb gross by 1,240 lb' });
    expect(scaleSummary(r({ kind: 'scale', fields: { grossLbs: 79880 } }))?.overweight).toBe(false);
    expect(scaleSummary(r())).toBeNull();
  });
  test('inbox rows with low-confidence fields marked', () => {
    const rows = readingRows(r({ fields: { amount: 185, vendor: 'Capstone', date: '2026-12-09' }, lowConfidence: ['vendor'] }));
    expect(rows).toEqual([
      { label: 'Amount', value: '$185.00', low: false },
      { label: 'Date', value: '2026-12-09', low: false },
      { label: 'Vendor', value: 'Capstone', low: true },
    ]);
  });
  test('fuel: the photo is read only when the text missed something', () => {
    expect(fuelNeedsPhoto({ gallons: 100, jurisdiction: 'OK', totalAmount: 400 })).toBe(false);
    expect(fuelNeedsPhoto({ totalAmount: 400 })).toBe(true);
  });
});
