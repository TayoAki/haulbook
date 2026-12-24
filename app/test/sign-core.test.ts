// Sign and fill: where a signature or text lands, how it moves and grows, and the saved signature.
import { describe, expect, test } from 'bun:test';
import { SIGNATURE_SIZE, TEXT_SIZE, exportPixelWidth, itemBox, keepOnPage, moveItem, photoPageSize, placeItem, quickTexts, readSignature, resizeItem, signaturePath, tightSignature, usDate, writeSignature, type SignItem, type Signature } from '../src/lib/signCore';

const LETTER = 612 / 792;
const sig: Signature = { strokes: [[[0, 1], [0.5, 0], [1, 1]]], aspect: 3 };

describe('the drawn signature', () => {
  test('is cut down to its ink and keeps its shape', () => {
    // Drawn in the middle of a pad twice as wide as it is tall.
    const s = tightSignature([[{ x: 0.4, y: 0.4 }, { x: 0.6, y: 0.6 }], [{ x: 0.5, y: 0.4 }]], 2)!;
    expect(s.strokes[0][0]).toEqual([0, 0]);
    expect(s.strokes[0][1]).toEqual([1, 1]);
    expect(s.strokes[1][0]).toEqual([0.5, 0]);
    // Ink box: 0.2 of the width by 0.2 of the height of a 2:1 pad.
    expect(s.aspect).toBeCloseTo(2, 5);
  });

  test('nothing drawn is no signature; a dot still gets a box', () => {
    expect(tightSignature([], 2)).toBeNull();
    expect(tightSignature([[{ x: 0.5, y: 0.5 }]], 2)).toBeNull();
    const dot = tightSignature([[{ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }]], 2)!;
    expect(dot.aspect).toBeGreaterThan(0.2);
    expect(dot.strokes[0][0][0]).toBeCloseTo(0.5, 5);
  });

  test('a very long scribble is thinned, never dropped', () => {
    const long = Array.from({ length: 20000 }, (_, i) => ({ x: (i % 100) / 100, y: ((i * 7) % 100) / 100 }));
    const s = tightSignature([long], 3)!;
    expect(s.strokes[0].length).toBeLessThanOrEqual(6001);
    expect(s.strokes[0].length).toBeGreaterThan(1000);
  });

  test('saves and reads back; anything else in storage is ignored', () => {
    const back = readSignature(writeSignature(sig))!;
    expect(back).toEqual(sig);
    for (const bad of [null, undefined, '', 'not json', '{}', '{"strokes":[],"aspect":3}', '{"strokes":[[[0,0]]],"aspect":3}', '{"strokes":[[[0,0],[1,"x"]]],"aspect":3}', '{"strokes":[[[0,0],[1,1]]],"aspect":0}', '{"strokes":"x","aspect":3}', '{"strokes":[[[0,0,0],[1,1,1]]],"aspect":3}'])
      expect(readSignature(bad)).toBeNull();
    // Out-of-range numbers are pulled back into the box.
    expect(readSignature('{"strokes":[[[-4,0.5],[9,2]]],"aspect":3}')!.strokes[0]).toEqual([[0, 0.5], [1, 1]]);
    expect(readSignature(JSON.stringify({ aspect: 3, strokes: [Array.from({ length: 7000 }, () => [0.1, 0.1])] }))).toBeNull();
  });

  test('draws as an SVG path', () => {
    expect(signaturePath(sig, 300, 100)).toBe('M0.0 100.0 L150.0 0.0 L300.0 100.0');
    expect(signaturePath({ strokes: [[[0.5, 0.5]]], aspect: 3 }, 100, 100)).toBe('M50.0 50.0 l0.5 0.5');
  });
});

describe('placing, moving and sizing', () => {
  test('a signature sits on the point that was clicked', () => {
    const it = placeItem({ id: 'a', page: 1, kind: 'signature', at: { x: 0.4, y: 0.7 }, pageAspect: LETTER, sig });
    const b = itemBox(it, LETTER, sig);
    expect(it.page).toBe(1);
    expect(it.size).toBe(SIGNATURE_SIZE.start);
    expect(it.x + b.w / 2).toBeCloseTo(0.4, 5);
    // Most of the signature is above the click, a little below (it stands on the line).
    expect(it.y).toBeLessThan(0.7);
    expect(it.y + b.h).toBeGreaterThan(0.7);
  });

  test('text starts at the click and stands just above it', () => {
    const it = placeItem({ id: 't', page: 0, kind: 'text', at: { x: 0.25, y: 0.5 }, pageAspect: LETTER, sig: null, text: 'Luis Ortega' });
    expect(it.x).toBeCloseTo(0.25, 5);
    expect(it.text).toBe('Luis Ortega');
    expect(it.size).toBe(TEXT_SIZE.start);
    // The words stand just above the clicked point: their box ends a hair under it, with the letters above.
    const h = itemBox(it, LETTER, null).h;
    expect(it.y + h * 0.8).toBeLessThan(0.5);
    expect(it.y + h).toBeGreaterThan(0.5);
  });

  test('nothing can be placed, dragged or grown off the page', () => {
    const corner = placeItem({ id: 'a', page: 0, kind: 'signature', at: { x: 0.99, y: 0.999 }, pageAspect: LETTER, sig });
    const b = itemBox(corner, LETTER, sig);
    expect(corner.x + b.w).toBeLessThanOrEqual(1 + 1e-9);
    expect(corner.y + b.h).toBeLessThanOrEqual(1 + 1e-9);
    const top = placeItem({ id: 'b', page: 0, kind: 'text', at: { x: -1, y: -1 }, pageAspect: LETTER, sig: null, text: 'x' });
    expect(top.x).toBe(0);
    expect(top.y).toBe(0);
    const dragged = moveItem(corner, 5, 5, LETTER, sig);
    expect(dragged.x + b.w).toBeLessThanOrEqual(1 + 1e-9);
    expect(moveItem(corner, -5, -5, LETTER, sig)).toMatchObject({ x: 0, y: 0 });
    let big: SignItem = corner;
    for (let i = 0; i < 40; i++) big = resizeItem(big, true, LETTER, sig);
    expect(big.size).toBe(SIGNATURE_SIZE.max);
    const bb = itemBox(big, LETTER, sig);
    expect(big.x + bb.w).toBeLessThanOrEqual(1 + 1e-9);
    let small: SignItem = corner;
    for (let i = 0; i < 40; i++) small = resizeItem(small, false, LETTER, sig);
    expect(small.size).toBe(SIGNATURE_SIZE.min);
    // An item wider than the page is pinned to the left edge rather than pushed off it.
    expect(keepOnPage({ id: 'w', page: 0, kind: 'text', x: 0.5, y: 0.5, size: 0.06, text: 'x'.repeat(200) }, LETTER, null).x).toBe(0);
  });

  test('a small drag moves by exactly that much', () => {
    const it: SignItem = { id: 'a', page: 0, kind: 'signature', x: 0.3, y: 0.3, size: 0.2 };
    const moved = moveItem(it, 0.05, -0.1, LETTER, sig);
    expect(moved.x).toBeCloseTo(0.35, 9);
    expect(moved.y).toBeCloseTo(0.2, 9);
  });
});

describe('quick text and page sizes', () => {
  test('dates are written the US way', () => {
    expect(usDate(new Date(2026, 11, 24))).toBe('12/24/2026');
    expect(usDate(new Date(2027, 0, 5))).toBe('01/05/2027');
  });

  test('only the blanks we can fill are offered', () => {
    const all = quickTexts({ today: new Date(2026, 11, 24), driverName: ' Luis Ortega ', driverPhone: '5550100002', truck: 'Truck 7', company: 'Reed Transport LLC', mc: '1048837', myName: 'Dana' });
    expect(all.map((x) => x.label)).toEqual(["Today's date", 'Driver name', 'Driver phone', 'Truck', 'My name', 'Company', 'MC number']);
    expect(all[1].text).toBe('Luis Ortega');
    expect(all[6].text).toBe('MC 1048837');
    expect(quickTexts({ today: new Date(2026, 11, 24), mc: 'MC 1048837', driverName: '  ' }).map((x) => x.text)).toEqual(['12/24/2026', 'MC 1048837']);
  });

  test('signed pages are drawn at about 200 dots per inch, within limits', () => {
    expect(exportPixelWidth(612)).toBe(1700);
    expect(exportPixelWidth(200)).toBe(1000);
    expect(exportPixelWidth(3000)).toBe(2200);
  });

  test('a photo goes on a Letter-wide page, upright or sideways', () => {
    expect(photoPageSize(3000, 4000)).toEqual({ ptWidth: 612, ptHeight: 816 });
    expect(photoPageSize(4000, 3000)).toEqual({ ptWidth: 792, ptHeight: 594 });
  });
});
