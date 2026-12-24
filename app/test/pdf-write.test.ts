// The signed-copy PDF writer: a valid file whose cross-reference table points at every object.
import { describe, expect, test } from 'bun:test';
import { jpegPagesToPdf, type JpegPage } from '../src/lib/pdfWrite';

/** Not a real picture: the writer only checks that it starts like a JPEG and copies the bytes. */
const fakeJpeg = (n: number, fill: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(n).fill(fill), 0xff, 0xd9]);
const page = (jpeg: Uint8Array, ptWidth = 612, ptHeight = 792): JpegPage => ({ jpeg, pxWidth: 1700, pxHeight: 2200, ptWidth, ptHeight });
const latin = (b: Uint8Array) => Buffer.from(b).toString('latin1');

describe('pdf writer', () => {
  test('one page: header, sizes, the picture as it was given, and an end marker', () => {
    const jpeg = fakeJpeg(500, 7);
    const pdf = jpegPagesToPdf([page(jpeg)], { title: 'Rate confirmation (signed) #BW-1' });
    const text = latin(pdf);
    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('/MediaBox [0 0 612 792]');
    expect(text).toContain('/Width 1700 /Height 2200');
    expect(text).toContain(`/Filter /DCTDecode /Length ${jpeg.length} >>`);
    expect(text).toContain('q 612 0 0 792 0 0 cm /Im0 Do Q');
    expect(text).toContain('/Title (Rate confirmation \\(signed\\) #BW-1)');
    // The picture's bytes are in the file unchanged.
    const at = text.indexOf('stream\n') + 'stream\n'.length;
    expect(Array.from(pdf.slice(at, at + jpeg.length))).toEqual(Array.from(jpeg));
  });

  test('every cross-reference entry points at its object, for several pages of different sizes', () => {
    const pdf = jpegPagesToPdf([page(fakeJpeg(300, 1)), page(fakeJpeg(9000, 2), 792, 612), page(fakeJpeg(40, 3), 595.28, 841.89)]);
    const text = latin(pdf);
    const xrefAt = Number(text.match(/startxref\n(\d+)\n%%EOF/)![1]);
    expect(text.slice(xrefAt, xrefAt + 5)).toBe('xref\n');
    const lines = text.slice(xrefAt).split('\n');
    const count = Number(lines[1].split(' ')[1]);
    // Catalog, page list, 3 objects per page, info, plus the free entry.
    expect(count).toBe(1 + 2 + 3 * 3 + 1);
    expect(lines[2]).toBe('0000000000 65535 f ');
    for (let n = 1; n < count; n++) {
      const entry = lines[2 + n];
      expect(entry).toMatch(/^\d{10} 00000 n $/);
      const off = Number(entry.slice(0, 10));
      expect(text.slice(off, off + `${n} 0 obj\n`.length)).toBe(`${n} 0 obj\n`);
    }
    expect(text).toContain('/Count 3 /Kids [3 0 R 6 0 R 9 0 R]');
    expect(text).toContain('/MediaBox [0 0 792 612]');
    expect(text).toContain('/MediaBox [0 0 595.28 841.89]');
    expect(text).toContain(`/Size ${count} /Root 1 0 R /Info ${count - 1} 0 R`);
  });

  test('refuses nothing, a page that is not a JPEG, and a page with no size', () => {
    expect(() => jpegPagesToPdf([])).toThrow();
    expect(() => jpegPagesToPdf([page(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))])).toThrow('not a JPEG');
    expect(() => jpegPagesToPdf([{ ...page(fakeJpeg(10, 1)), ptWidth: 0 }])).toThrow('no size');
    expect(() => jpegPagesToPdf([{ ...page(fakeJpeg(10, 1)), pxHeight: Number.NaN }])).toThrow('no size');
  });

  test('a title with odd characters cannot break the file', () => {
    const text = latin(jpegPagesToPdf([page(fakeJpeg(10, 1))], { title: 'Load #7 ) >> endobj \\ ñ' }));
    expect(text).toContain('/Title (Load #7 \\) >> endobj \\\\ ?)');
  });
});
