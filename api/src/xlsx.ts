// Minimal XLSX reader: the first worksheet as rows of strings. Enough for a factor's purchase / remittance report.
// An .xlsx is a ZIP of XML files; we read the central directory, inflate the parts we need (node:zlib) and pick the
// cells out of the XML. Dates (numbers in a date format) come back as YYYY-MM-DD. No formulas are evaluated: Excel
// saves the last value with each formula, and that is what we read.
import { inflateRawSync } from 'node:zlib';

export class XlsxError extends Error {}

function unzip(buf: Uint8Array): Map<string, Uint8Array> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new XlsxError('This is not an Excel (.xlsx) file.');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map<string, Uint8Array>();
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new XlsxError('The Excel file is damaged.');
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!/^(xl\/|\[Content_Types\])/.test(name)) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const raw = buf.subarray(start, start + size);
    if (method === 0) out.set(name, raw);
    else if (method === 8) out.set(name, new Uint8Array(inflateRawSync(raw)));
    else throw new XlsxError('The Excel file uses a compression HaulBook cannot read. Save it again as .xlsx or CSV.');
  }
  return out;
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
  e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e.toLowerCase()]);
/** Text of every <t> inside a fragment (rich text runs are split into several). */
const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unescape(m[1])).join('');
const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];

const colIndex = (ref: string) => {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

/** Excel serial day -> YYYY-MM-DD (1900 date system; serial 60 is Excel's fake Feb 29 1900). */
export function serialToDay(serial: number) {
  const ms = Date.UTC(1899, 11, 30) + Math.round(serial * 86400) * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

const BUILTIN_DATE = new Set([14, 15, 16, 17, 22, 27, 30, 36, 45, 46, 47, 50, 57]);

function dateStyles(styles: string | undefined): Set<number> {
  const out = new Set<number>();
  if (!styles) return out;
  const custom = new Map<number, string>();
  for (const m of styles.matchAll(/<numFmt\s[^>]*>/g)) custom.set(Number(attr(m[0], 'numFmtId')), unescape(attr(m[0], 'formatCode') ?? ''));
  const xfs = styles.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1] ?? '';
  let i = 0;
  for (const m of xfs.matchAll(/<xf\s[^>]*?\/?>/g)) {
    const id = Number(attr(m[0], 'numFmtId') ?? 0);
    const code = custom.get(id)?.replace(/"[^"]*"|\[[^\]]*\]/g, '') ?? '';
    if (BUILTIN_DATE.has(id) || /[dy]/i.test(code)) out.add(i);
    i++;
  }
  return out;
}

/** The first worksheet as rows of cell text. Empty cells are ''. */
export function readXlsx(data: Uint8Array): string[][] {
  const files = unzip(data);
  const dec = new TextDecoder();
  const text = (n: string) => (files.has(n) ? dec.decode(files.get(n)) : undefined);
  const wb = text('xl/workbook.xml');
  if (!wb) throw new XlsxError('This is not an Excel (.xlsx) file.');
  // First sheet in the workbook's order, through the workbook relationships.
  const first = wb.match(/<sheet\s[^>]*>/)?.[0];
  const rid = first ? attr(first, 'r:id') : undefined;
  let path = 'xl/worksheets/sheet1.xml';
  const rels = text('xl/_rels/workbook.xml.rels');
  if (rid && rels) {
    const rel = [...rels.matchAll(/<Relationship\s[^>]*>/g)].map((m) => m[0]).find((r) => attr(r, 'Id') === rid);
    const target = rel ? attr(rel, 'Target') : undefined;
    if (target) path = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
  }
  const sheet = text(path);
  if (!sheet) throw new XlsxError('The Excel file has no sheet HaulBook can read.');
  const shared = [...(text('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]));
  const dates = dateStyles(text('xl/styles.xml'));

  const out: string[][] = [];
  for (const r of sheet.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const rowNum = Number(attr(r[1], 'r') ?? out.length + 1);
    while (out.length < rowNum - 1) out.push([]);
    const cells: string[] = [];
    for (const c of r[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = c[1], inner = c[2] ?? '';
      const ref = attr(a, 'r');
      const idx = ref ? colIndex(ref) : cells.length;
      const t = attr(a, 't');
      const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let val = '';
      if (t === 's') val = v !== undefined ? shared[Number(v)] ?? '' : '';
      else if (t === 'inlineStr') val = texts(inner);
      else if (t === 'b') val = v === '1' ? 'TRUE' : 'FALSE';
      else if (v !== undefined) {
        val = unescape(v);
        const s = Number(attr(a, 's') ?? -1);
        if ((t === undefined || t === 'n') && dates.has(s) && Number.isFinite(Number(val))) val = serialToDay(Number(val));
      }
      while (cells.length < idx) cells.push('');
      cells[idx] = val.trim();
    }
    out.push(cells);
  }
  return out;
}

/** An .xlsx starts with a ZIP header ("PK\x03\x04"). */
export const isXlsx = (data: Uint8Array) => data.length > 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 3 && data[3] === 4;
