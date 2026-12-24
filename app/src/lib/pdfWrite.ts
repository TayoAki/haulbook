// Writes a PDF whose pages are JPEG pictures: the signed copy of a document, built in the browser from the
// pages as they look on screen with the signature and typed text drawn in. No dependencies, so the app bundle
// carries no PDF library for it. The server checks the file like any other PDF before it stores it.

export interface JpegPage {
  /** The JPEG file's bytes, as the canvas made them (baseline RGB). */
  jpeg: Uint8Array;
  pxWidth: number;
  pxHeight: number;
  /** Page size in points (1/72 inch). The picture fills the page. */
  ptWidth: number;
  ptHeight: number;
}

const ascii = (s: string) => new TextEncoder().encode(s);
const num = (n: number) => String(Math.round(n * 100) / 100);
/** A PDF text string: plain ASCII, with the three characters that need a backslash. */
const pdfString = (s: string) => `(${s.replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, (c) => `\\${c}`)})`;

export function jpegPagesToPdf(pages: JpegPage[], info: { title?: string } = {}): Uint8Array {
  if (!pages.length) throw new Error('A PDF needs at least one page.');
  for (const p of pages) {
    if (p.jpeg.length < 4 || p.jpeg[0] !== 0xff || p.jpeg[1] !== 0xd8) throw new Error('A page is not a JPEG picture.');
    if (![p.pxWidth, p.pxHeight, p.ptWidth, p.ptHeight].every((n) => Number.isFinite(n) && n > 0)) throw new Error('A page has no size.');
  }
  const parts: Uint8Array[] = [];
  let length = 0;
  const offsets: number[] = [];
  const put = (b: Uint8Array | string) => {
    const bytes = typeof b === 'string' ? ascii(b) : b;
    parts.push(bytes);
    length += bytes.length;
  };
  /** Object numbers: 1 catalog, 2 page list, then page / picture / drawing commands for each page, then the info. */
  const begin = (n: number) => { offsets[n] = length; put(`${n} 0 obj\n`); };
  const infoObj = 3 + pages.length * 3;

  // The second line marks the file as binary for tools that guess.
  put('%PDF-1.4\n');
  put(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  begin(1); put('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  begin(2); put(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] >>\nendobj\n`);
  pages.forEach((p, i) => {
    const page = 3 + i * 3, image = page + 1, content = page + 2;
    begin(page);
    put(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(p.ptWidth)} ${num(p.ptHeight)}] /Resources << /XObject << /Im0 ${image} 0 R >> >> /Contents ${content} 0 R >>\nendobj\n`);
    begin(image);
    put(`<< /Type /XObject /Subtype /Image /Width ${Math.round(p.pxWidth)} /Height ${Math.round(p.pxHeight)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`);
    put(p.jpeg);
    put('\nendstream\nendobj\n');
    const draw = `q ${num(p.ptWidth)} 0 0 ${num(p.ptHeight)} 0 0 cm /Im0 Do Q\n`;
    begin(content);
    put(`<< /Length ${draw.length} >>\nstream\n${draw}endstream\nendobj\n`);
  });
  begin(infoObj);
  put(`<< /Producer (HaulBook)${info.title ? ` /Title ${pdfString(info.title.slice(0, 200))}` : ''} >>\nendobj\n`);

  const xref = length;
  put(`xref\n0 ${infoObj + 1}\n0000000000 65535 f \n`);
  for (let n = 1; n <= infoObj; n++) put(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  put(`trailer\n<< /Size ${infoObj + 1} /Root 1 0 R /Info ${infoObj} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  const out = new Uint8Array(length);
  let at = 0;
  for (const b of parts) { out.set(b, at); at += b.length; }
  return out;
}
