// Billing's paperwork controls (app/src/lib/billingDocs.ts): which documents billers can send back for a rescan,
// what's missing, the open request, and that a POD sent back leaves "Ready" (as the server's blockers do).
// No server needed: `bun test test/app-billing-docs.test.ts`.
import { describe, expect, mock, test } from 'bun:test';
import { blockers } from '../src/billing';

// lib/billing → lib/format → lib/i18n touches React Native and Expo modules: stub them at that boundary.
mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('expo-localization', () => ({ getLocales: () => [{ languageCode: 'en' }] }));
mock.module('expo-secure-store', () => ({ getItem: () => null, setItem: () => undefined, getItemAsync: async () => null, setItemAsync: async () => undefined }));
// Imported by a computed path so the API's type check doesn't pull in React Native's global types.
const app = (m: string) => import(`../../app/src/lib/${m}`);
const { readiness } = (await app('billing')) as any;
const { paperworkFor, requestText, rescanReasons } = (await app('billingDocs')) as any;

const load: any = { id: 'l1', loadNumber: 'A-1', pickupNumber: 'PU1', status: 'delivered', driverId: 'd1', rate: 1000, pickupCity: 'A', deliveryCity: 'B' };
const doc = (id: string, type: string, o: any = {}): any => ({ id, loadId: 'l1', type, pages: [{ uri: 'x' }], uploadedBy: 'driver', uploadedAt: `2026-12-1${id.length}T00:00:00Z`, ...o });

describe('billing paperwork', () => {
  test('documents in packet order; driver scans can be sent back, office uploads and pending rescans cannot', () => {
    const docs = [doc('lump', 'lumper'), doc('pod', 'pod', { check: { legible: true, signed: false, note: 'No signature' } }), doc('rc', 'rate_con', { uploadedBy: 'office' }),
      doc('bol', 'bol', { reviewStatus: 'rescan', reviewNote: 'Blurry', esign: { signerRole: 'shipper', refused: undefined } }), doc('other', 'pod', { loadId: 'l2' })];
    const p = paperworkFor(load, docs, []);
    expect(p.rows.map((r: any) => r.doc.id)).toEqual(['rc', 'pod', 'bol', 'lump']);
    expect(p.rows.map((r: any) => r.canRescan)).toEqual([false, true, false, true]);
    expect(p.rows[1].problem).toBe('No signature');
    expect(p.rows[2].label).toBe('Bill of lading (e-signed)');
    expect(p.rescans.map((r: any) => r.doc.id)).toEqual(['bol']);
    expect(p.missing).toEqual([]);
  });

  test('missing paperwork and the open request decide what "Ask the driver" ticks', () => {
    const req = { id: 'pr', loadId: 'l1', types: ['bol'] as any, createdAt: '2026-12-10T00:00:00Z' };
    const p = paperworkFor(load, [doc('rc', 'rate_con')], [req]);
    expect(p.missing).toEqual(['pod']);
    expect(p.request?.id).toBe('pr');
    expect(p.askTypes).toEqual(['bol', 'pod']);
    expect(requestText(req, 'Dana Cole')).toBe('Asked Dana for bill of lading');
    expect(paperworkFor({ ...load, driverId: undefined }, [], []).canAsk).toBe(false);
    expect(paperworkFor(load, [doc('rc', 'rate_con'), doc('pod', 'pod')], []).askTypes).toEqual(['pod']);
  });

  test('a refusal to sign shows as the problem; receipts get no "signature" reason', () => {
    const p = paperworkFor(load, [doc('pod', 'pod', { esign: { refused: { reason: 'x' } }, check: { signed: false, legible: true } })], []);
    expect(p.rows[0].problem).toBe('Receiver refused to sign');
    expect(rescanReasons('lumper')).not.toContain('Signature is missing');
    expect(rescanReasons('bol')).toContain('Signature is missing');
  });

  test('a POD sent back for a rescan (or rejected) is not ready, same as the server', () => {
    for (const reviewStatus of ['rescan', 'rejected']) {
      const docs = [doc('rc', 'rate_con'), doc('pod', 'pod', { reviewStatus })];
      const app = readiness(load, docs, []);
      expect(app.ready).toBe(false);
      expect(app.blockers).toEqual(blockers(load, docs, []));
    }
    expect(readiness(load, [doc('rc', 'rate_con'), doc('pod', 'pod', { reviewStatus: 'accepted' })], []).ready).toBe(true);
  });
});
