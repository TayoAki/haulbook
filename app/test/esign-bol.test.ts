// The phone's e-signed BOL flow (shipper signs at pickup): app/src/lib/esignCore.ts with hashes, GPS and the outbox
// mocked at their boundary, like app-esign.test.ts. No server needed: `bun test test/esign-bol.test.ts`.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { buildEsign, canOfferEsign, cleanBol, CONSENT, CONSENT_BOL, consentFor, esignBolOn, esignPart, sendOrQueue, type EsignDeps } from '../src/lib/esignCore';
import { bolLine, strokesCanon as serverStrokesCanon } from '../../api/src/podstamp';
import { esignAllowed, parseEsign } from '../../api/src/esign';

const sha = (d: string | Uint8Array) => createHash('sha256').update(d).digest('hex');
const page = new Uint8Array([9, 8, 7]);
const deps: EsignDeps = { sha256Hex: async (d) => sha(d), readPage: async () => page, gps: async () => ({ lat: 34.7, lng: -92.3, accuracyM: 8, at: '2026-12-11T15:00:00.000Z' }), appVersion: '1.4.0', deviceId: 'Pixel 8', tz: 'America/Chicago' };
const capture = { signerName: ' María Peña ', lang: 'es' as const, shownAt: '2026-12-11T15:00:00.000Z', consentedAt: '2026-12-11T15:01:00.000Z', signedAt: '2026-12-11T15:02:00.000Z',
  strokes: [[{ x: 0.1, y: 0.2, t: 0 }, { x: 0.5, y: 0.6, t: 70 }]], padAspect: 2.5 };

describe('phone e-signed BOL', () => {
  test('a BOL record carries the shipper consent, the BOL fields and hashes the server computes the same way', async () => {
    const bol = cleanBol({ pieces: '1,200', pallets: '22', weightLbs: '41000', sealNumber: ' SL-1 ', shipperLoadCount: true });
    expect(bol).toEqual({ pieces: 1200, pallets: 22, weightLbs: 41000, sealNumber: 'SL-1', shipperLoadCount: true });
    const p = await buildEsign(deps, { ...capture, bol }, [{ uri: 'file:///bol.jpg' }], 'bol');
    expect(p.consentText).toBe(CONSENT_BOL.es);
    expect(p.signerName).toBe('María Peña');
    expect(p.bol).toEqual(bol);
    expect(p.pagesSha256).toEqual([sha(page)]);
    expect(p.strokesSha256).toBe(sha(serverStrokesCanon(p.strokes)));
    // What the server reads back from the part: same BOL fields, shipper wording.
    const back = parseEsign(esignPart(p), 'shipper');
    expect(back.bol).toEqual(bol);
    expect(bolLine(back.bol)).toBe('1,200 pieces · 22 pallets · 41,000 lbs · Seal # SL-1 · Shipper load and count');
  });

  test('empty BOL fields are dropped; a POD never carries BOL fields or BOL consent', async () => {
    expect(cleanBol({ pieces: '', pallets: 'x', weightLbs: '-3', sealNumber: '  ' })).toEqual({});
    const pod = await buildEsign(deps, { ...capture, lang: 'en', bol: { pieces: 3 } }, [{ uri: 'file:///pod.jpg' }]);
    expect(pod.bol).toBeUndefined();
    expect(pod.consentText).toBe(CONSENT.en);
    expect(consentFor('bol', 'en')).toBe(CONSENT_BOL.en);
    const noFields = await buildEsign(deps, { ...capture, bol: {} }, [{ uri: 'file:///b.jpg' }], 'bol');
    expect(noFields.bol).toBeUndefined();
  });

  test('signed with no signal: one outbox job of type bol with the hashes and BOL fields', async () => {
    const payload = await buildEsign(deps, { ...capture, bol: { sealNumber: 'S9' } }, [{ uri: 'file:///bol.jpg' }], 'bol');
    const outbox: any[] = [];
    const r = await sendOrQueue(async () => { throw Object.assign(new Error('offline'), { status: 0 }); },
      (key) => ({ id: key, kind: 'document', loadId: 'l_1', type: 'bol', pages: [{ uri: 'file:///bol.jpg' }], esign: payload }),
      { newKey: () => 'k1', enqueue: async (j) => { outbox.push(j); }, isOffline: (e) => (e as any).status === 0 });
    expect(r).toEqual({ queued: true });
    expect(outbox).toEqual([expect.objectContaining({ id: 'k1', type: 'bol' })]);
    expect(outbox[0].esign.bol).toEqual({ sealNumber: 'S9' });
    expect(outbox[0].esign.pagesSha256).toEqual([sha(page)]);
  });

  test('esignBol follows esignPod until set on its own (phone and server agree)', () => {
    const cases: [any, boolean][] = [[{}, false], [{ esignPod: true }, true], [{ esignPod: true, esignBol: false }, false], [{ esignPod: false, esignBol: true }, true]];
    for (const [s, on] of cases) {
      expect(esignBolOn(s)).toBe(on);
      expect(esignAllowed(s, 'bol')).toBe(on);
    }
    expect(esignAllowed({ esignPod: true }, 'lumper')).toBe(false);
  });

  test('"Shipper signs on this phone" shows only for a driver on the installed app, setting on, broker takes it', () => {
    const base = { role: 'driver', platform: 'android', type: 'bol', esignPod: false, esignBol: true, brokerNeedsPaper: false, hasLoad: true };
    expect(canOfferEsign(base)).toBe(true);
    expect(canOfferEsign({ ...base, esignBol: undefined, esignPod: true })).toBe(true);
    expect(canOfferEsign({ ...base, esignBol: false, esignPod: true })).toBe(false);
    expect(canOfferEsign({ ...base, brokerNeedsPaper: true })).toBe(false);
    expect(canOfferEsign({ ...base, platform: 'web' })).toBe(false);
    expect(canOfferEsign({ ...base, role: 'office' })).toBe(false);
    // The POD option is still gated by esignPod alone.
    expect(canOfferEsign({ ...base, type: 'pod' })).toBe(false);
  });
});
