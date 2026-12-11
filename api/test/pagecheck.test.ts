// Missing-page detection (pagecheck.ts): page markers from text fixtures, the comparison with pages received, the
// AI answer combined with the text, and the billing blockers. Pure: no server needed.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { analyzePages, combine, hasSignatureBlock, markerOf, pageBlockers, parsePageMarkers, signatureRef, splitPages, textPageInfo } from '../src/pagecheck';
import { blockers } from '../src/billing';

const fx = (n: string) => readFileSync(`${import.meta.dir}/fixtures/pages/${n}.txt`, 'utf8');

describe('page markers', () => {
  test('"Page 1 of 2", "Pg. 1/3", a bare "1/2" line, Spanish "Página 2 de 2", "Page 2" with no total', () => {
    expect(markerOf(fx('pod-1of2-see-page2'))).toEqual({ page: 1, of: 2 });
    expect(markerOf(fx('pod-2of2-signed'))).toEqual({ page: 2, of: 2 });
    expect(markerOf(fx('bol-pg-slash'))).toEqual({ page: 1, of: 3 });
    expect(markerOf(fx('bare-line'))).toEqual({ page: 1, of: 2 });
    expect(markerOf(fx('spanish'))).toEqual({ page: 2, of: 2 });
    expect(markerOf(fx('page-no-total'))).toEqual({ page: 2, of: null });
  });

  test('dates, fractions and weights are not page markers', () => {
    expect(parsePageMarkers(fx('dates-only'))).toEqual([]);
    expect(parsePageMarkers('Page 3 of 2')).toEqual([]); // page past the total
    expect(parsePageMarkers('Delivered 12/10, page 1 of 1')).toEqual([{ page: 1, of: 1 }]);
    expect(parsePageMarkers('(2/3)')).toEqual([{ page: 2, of: 3 }]);
  });

  test('signature hints: "see page 2", a receiver signature block, no text', () => {
    expect(signatureRef(fx('pod-1of2-see-page2'))).toBe(2);
    expect(hasSignatureBlock(fx('pod-1of2-see-page2'))).toBe(false);
    expect(hasSignatureBlock(fx('pod-2of2-signed'))).toBe(true);
    expect(hasSignatureBlock(fx('bare-line'))).toBe(true);
    expect(hasSignatureBlock('')).toBeNull();
  });

  test("the phone's OCR text splits per page", () => {
    expect(splitPages(`${fx('pod-1of2-see-page2')}\n\n--- page ---\n\n${fx('pod-2of2-signed')}`).map(markerOf)).toEqual([{ page: 1, of: 2 }, { page: 2, of: 2 }]);
  });
});

describe('what is missing', () => {
  test('page 1 of 2 in, signature on page 2: precise note, signature note and the request text', () => {
    const pc = analyzePages([textPageInfo(fx('pod-1of2-see-page2'))], 1)!;
    expect(pc).toMatchObject({ total: 2, have: [1], missing: [2], exact: true, signaturePage: 2, signatureMissing: true });
    expect(pc.note).toBe('POD page 2 of 2 is missing');
    expect(pc.signatureNote).toBe("POD signature is on page 2, which we don't have");
    expect(pc.ask).toBe("Please send POD page 2 with the receiver's signature");
  });

  test('both pages in: nothing missing', () => {
    const pc = analyzePages([textPageInfo(fx('pod-1of2-see-page2')), textPageInfo(fx('pod-2of2-signed'))], 2)!;
    expect(pc.missing).toEqual([]);
    expect(pc.note).toBe('');
    expect(pageBlockers(pc)).toEqual([]);
  });

  test('page 1 of 3 with a signature block on it: pages 2 and 3 missing, no signature claim', () => {
    const pc = analyzePages([{ ...textPageInfo(fx('bol-pg-slash')), signatureBlock: true }], 1, 'BOL')!;
    expect(pc.note).toBe('BOL pages 2 and 3 of 3 are missing');
    expect(pc.signatureMissing).toBe(false);
    expect(pc.ask).toBe('Please send BOL pages 2 and 3');
  });

  test('a page with no number fills a gap: 2 of 3 received means one page short, best guess the last', () => {
    const pc = analyzePages([textPageInfo('Page 1 of 3'), textPageInfo('')], 2)!;
    expect(pc).toMatchObject({ missing: [3], exact: false });
    expect(analyzePages([textPageInfo('Page 1 of 2'), textPageInfo('')], 2)!.missing).toEqual([]);
  });

  test('no marker anywhere: no answer (signed/unsigned stays the only check)', () => {
    expect(analyzePages([textPageInfo(fx('dates-only'))], 1)).toBeNull();
  });

  test("the AI's page answer fills in when there is no text; text markers win when both exist", () => {
    const ai = [{ photo: 1, pageNumber: 1, pageCount: 2, receiverSignatureBlock: false, receiverSigned: false, signatureOnPage: 0 }];
    const pc = analyzePages(combine([null], ai), 1, 'POD', 'ai')!;
    expect(pc).toMatchObject({ missing: [2], signaturePage: 2, by: 'ai' });
    const both = combine([fx('pod-2of2-signed')], [{ photo: 1, pageNumber: 1, pageCount: 1, receiverSignatureBlock: true, receiverSigned: true, signatureOnPage: 0 }]);
    expect(both[0].marker).toEqual({ page: 2, of: 2 });
    expect(both[0].signed).toBe(true);
    // Signed on the page we have: a missing page is reported, but not as the signature page.
    expect(analyzePages(both, 1)!).toMatchObject({ missing: [1], signatureMissing: false });
  });

  test('billing blockers: missing page only when required, the signature page always, and it replaces "POD not signed"', () => {
    const pc = analyzePages([textPageInfo(fx('pod-1of2-see-page2'))], 1)!;
    const load = { id: 'l1', status: 'delivered', pickupNumber: 'PU1' };
    const docs = (p: any) => [{ loadId: 'l1', type: 'rate_con' }, { loadId: 'l1', type: 'pod', check: { signed: false, legible: true }, pageCheck: p }];
    expect(blockers(load, docs(pc), [])).toEqual(['POD page 2 of 2 is missing', "POD signature is on page 2, which we don't have"]);
    const notSig = { ...pc, signatureMissing: false, signaturePage: null, signatureNote: '' };
    expect(blockers(load, docs(notSig), [])).toEqual(['POD not signed']);
    expect(blockers(load, docs({ ...notSig, required: true }), [])).toEqual(['POD page 2 of 2 is missing', 'POD not signed']);
  });
});
