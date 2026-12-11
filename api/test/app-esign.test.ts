// The phone's e-sign flow (plan 06, seam 3): app/src/lib/esignCore.ts with the hash, GPS and outbox mocked at
// their boundary. A signature taken with no signal becomes one outbox job carrying the hashes, and the retry
// reuses its key. No server needed: `bun test test/app-esign.test.ts`.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { buildEsign, canOfferEsign, CONSENT, esignPart, receiptCanon, receiptFromLoad, sendOrQueue, strokesCanon, type EsignDeps, type EsignPayload } from '../../app/src/lib/esignCore';
import { receiptCanon as serverReceiptCanon, strokesCanon as serverStrokesCanon } from '../src/podstamp';

const sha = (d: string | Uint8Array) => createHash('sha256').update(d).digest('hex');
const page = new Uint8Array([1, 2, 3, 4]);
const deps = (o: Partial<EsignDeps> = {}): EsignDeps => ({
  sha256Hex: async (d) => sha(d),
  readPage: async () => page,
  gps: async () => ({ lat: 41.1, lng: -87.2, accuracyM: 25, at: '2026-12-10T20:02:00.000Z' }),
  appVersion: '1.3.0',
  deviceId: 'Pixel 8 Android 16',
  tz: 'America/Chicago',
  ...o,
});
const capture = { signerName: '  J. Ruiz ', lang: 'en' as const, shownAt: '2026-12-10T20:00:00.000Z', consentedAt: '2026-12-10T20:01:00.000Z', signedAt: '2026-12-10T20:02:00.000Z',
  strokes: [[{ x: 0.123456, y: 1.4, t: 10.6 }, { x: 0.2, y: 0.3, t: 40 }], []], padAspect: 2.54321 };

describe('phone e-sign flow', () => {
  test('the record carries page and stroke hashes the server computes the same way', async () => {
    const p = await buildEsign(deps(), capture, [{ uri: 'file:///a.jpg' }, { uri: 'file:///b.jpg' }]);
    expect(p.signerName).toBe('J. Ruiz');
    expect(p.pagesSha256).toEqual([sha(page), sha(page)]);
    expect(p.strokes).toEqual([[{ x: 0.1235, y: 1, t: 11 }, { x: 0.2, y: 0.3, t: 40 }]]);
    expect(p.strokesSha256).toBe(sha(serverStrokesCanon(p.strokes)));
    expect(strokesCanon(p.strokes)).toBe(serverStrokesCanon(JSON.parse(JSON.stringify(p.strokes))));
    expect(p.consentText).toBe(CONSENT.en);
    expect(p.gps?.accuracyM).toBe(25);
  });

  test('no GPS (denied or no fix) leaves it out; a refusal has no strokes or consent', async () => {
    const p = await buildEsign(deps({ gps: async () => null }), { ...capture, refused: { reason: 'Paper only' } }, [{ uri: 'file:///a.jpg' }]);
    expect(p.gps).toBeUndefined();
    expect(p.strokes).toEqual([]);
    expect(p.consentedAt).toBeUndefined();
    expect(p.refused?.reason).toBe('Paper only');
  });

  test('a delivery receipt is hashed by its content, the same string as the server', async () => {
    const r = receiptFromLoad({ loadNumber: 'BW-1', pickupNumber: 'PU 9', pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY', commodity: 'Canned goods', weightLbs: 41000 }, 'Marcus Trucking');
    const p = await buildEsign(deps(), { ...capture, lang: 'es', receipt: r }, []);
    expect(p.pagesSha256).toEqual([sha(serverReceiptCanon(r))]);
    expect(receiptCanon(r)).toBe(serverReceiptCanon(r));
    expect(p.consentText).toBe(CONSENT.es);
  });

  test('signed with no signal: one outbox job with the hashes; the retry uses the same key; a later success never duplicates', async () => {
    const payload = await buildEsign(deps(), capture, [{ uri: 'file:///a.jpg' }]);
    const outbox: any[] = [];
    const offline = Object.assign(new Error("Can't reach the HaulBook server."), { status: 0 });
    const keys: string[] = [];
    let n = 0;
    const r = await sendOrQueue(
      async (key) => { keys.push(key); throw offline; },
      (key) => ({ id: key, kind: 'document', loadId: 'l_1', type: 'pod', pages: [{ uri: 'file:///a.jpg' }], esign: payload }),
      { newKey: () => `k${++n}`, enqueue: async (j) => { outbox.push(j); }, isOffline: (e) => (e as any).status === 0 },
    );
    expect(r).toEqual({ queued: true });
    expect(outbox).toHaveLength(1);
    expect(outbox[0].id).toBe(keys[0]);
    expect((outbox[0].esign as EsignPayload).pagesSha256).toEqual([sha(page)]);
    expect((outbox[0].esign as EsignPayload).strokesSha256).toBe(payload.strokesSha256);
    // The outbox later sends with the job's id as the idempotency key, and the phone's clock at that moment.
    const later = JSON.parse(esignPart(outbox[0].esign, new Date('2026-12-10T23:00:00.000Z')));
    expect(later.uploadClock).toBe('2026-12-10T23:00:00.000Z');
    expect(later.signedAt).toBe(capture.signedAt);
  });

  test('a refusal by the server is not queued', async () => {
    const outbox: any[] = [];
    const refused = Object.assign(new Error('E-signed POD is off'), { status: 403 });
    expect(sendOrQueue(async () => { throw refused; }, (k) => ({ id: k }), { newKey: () => 'k', enqueue: async (j) => { outbox.push(j); }, isOffline: (e) => (e as any).status === 0 })).rejects.toThrow('off');
    expect(outbox).toHaveLength(0);
  });

  test('the option shows only for a driver on the installed app, with the setting on and a broker that takes it', () => {
    const base = { role: 'driver', platform: 'ios', type: 'pod', esignPod: true, brokerNeedsPaper: false, hasLoad: true };
    expect(canOfferEsign(base)).toBe(true);
    expect(canOfferEsign({ ...base, esignPod: false })).toBe(false);
    expect(canOfferEsign({ ...base, brokerNeedsPaper: true })).toBe(false);
    expect(canOfferEsign({ ...base, platform: 'web' })).toBe(false);
    expect(canOfferEsign({ ...base, role: 'office' })).toBe(false);
    expect(canOfferEsign({ ...base, type: 'lumper' })).toBe(false);
    expect(canOfferEsign({ ...base, hasLoad: false })).toBe(false);
  });
});
