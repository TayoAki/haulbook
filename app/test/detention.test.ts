// The app's side of detention terms and missing POD pages (app/src/lib/detention.ts, billing.ts readiness, billingDocs.ts):
// the same blocker text as the server, the "Ask the driver" prefill, the paperwork row problem and the terms line.
// No server needed: `bun test test/detention.test.ts`.
import { describe, expect, mock, test } from 'bun:test';
import { analyzePages, textPageInfo } from '../../api/src/pagecheck';
import { blockers } from '../../api/src/billing';
import { termsLine as serverTermsLine } from '../../api/src/detention-terms';

mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('expo-localization', () => ({ getLocales: () => [{ languageCode: 'en' }] }));
mock.module('expo-secure-store', () => ({ getItem: () => null, setItem: () => undefined, getItemAsync: async () => null, setItemAsync: async () => undefined }));
const app = (m: string) => import(`../src/lib/${m}`);
const { readiness } = (await app('billing')) as any;
const { paperworkFor } = (await app('billingDocs')) as any;
const { termsLine, docsLine, pageProblem } = (await app('detention')) as any;

const load: any = { id: 'l1', loadNumber: 'A-1', pickupNumber: 'PU1', status: 'delivered', driverId: 'd1', rate: 1000, pickupCity: 'A', deliveryCity: 'B' };
const pc = analyzePages([textPageInfo('Consignee signature: see page 2\nPage 1 of 2')], 1)!;
const docs = (p: any) => [{ id: 'rc', loadId: 'l1', type: 'rate_con', pages: [], uploadedBy: 'office' }, { id: 'pod', loadId: 'l1', type: 'pod', pages: [{ uri: 'x' }], uploadedBy: 'driver', check: { signed: false, legible: true }, pageCheck: p }];

describe('missing pages in the app', () => {
  test('the load blocker line matches the server, word for word', () => {
    const r = readiness(load, docs(pc), []);
    expect(r.blockers).toEqual(["POD page 2 of 2 is missing", "POD signature is on page 2, which we don't have"]);
    expect(r.blockers).toEqual(blockers(load, docs(pc), []));
    expect(r.ready).toBe(false);
  });

  test('Billing > Needs work: the POD row says what is missing; "Ask the driver" asks for the POD with the page note', () => {
    const p = paperworkFor(load, docs(pc), []);
    expect(p.rows.find((x: any) => x.doc.id === 'pod').problem).toBe("POD page 2 of 2 is missing. The signature is on page 2, which we don't have");
    expect(p.askTypes).toContain('pod');
    expect(p.askNote).toBe("Please send POD page 2 with the receiver's signature");
    expect(pageProblem({ pageCheck: null })).toBe('');
  });
});

describe('detention terms line', () => {
  test('same words as the server', () => {
    const t = { freeHours: 2, rate: 75, incrementMinutes: 60, maxAmount: 300, noticeMinutes: 30, noticeFrom: 'free_end', noticeEmail: 'tt@b.example', noticeTo: '', docs: ['signed_in_out'], note: '' };
    expect(termsLine(t)).toBe('2 h free, then $75/h by the whole hour, up to $300. Notice 30 min before free time ends to tt@b.example.');
    expect(termsLine(t)).toBe(serverTermsLine(t as any));
    expect(docsLine(t)).toBe('Wants: signed in/out sheet from the facility');
  });
});
