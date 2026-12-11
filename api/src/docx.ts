// Minimal .docx writer for HaulBook's starter documents and default templates (opened and edited in HaulBook Docs).
// Paragraphs, bold/size runs, Word merge fields («Field») and simple tables. Stored (uncompressed) zip.
import { zip } from './zip';

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A piece of a paragraph: text, or `{ field: 'Name' }` for a merge field. */
export type Part = string | { field: string } | { text: string; bold?: boolean; size?: number; color?: string; italic?: boolean };
export interface Para { parts: Part[]; bold?: boolean; size?: number; align?: 'left' | 'right' | 'center'; color?: string; spaceAfter?: number; spaceBefore?: number; italic?: boolean; pageBreakBefore?: boolean }
export type Block = Para | { table: { widths: number[]; rows: { cells: Para[][]; header?: boolean }[]; borders?: boolean } };

const isTable = (b: Block): b is Extract<Block, { table: unknown }> => 'table' in b;

function rPr(o: { bold?: boolean; size?: number; color?: string; italic?: boolean }) {
  const x = `${o.bold ? '<w:b/>' : ''}${o.italic ? '<w:i/>' : ''}${o.color ? `<w:color w:val="${o.color}"/>` : ''}${o.size ? `<w:sz w:val="${o.size * 2}"/><w:szCs w:val="${o.size * 2}"/>` : ''}`;
  return x ? `<w:rPr>${x}</w:rPr>` : '';
}

function run(text: string, o: { bold?: boolean; size?: number; color?: string; italic?: boolean }) {
  // Line breaks inside a run become <w:br/>.
  return text.split('\n').map((t, i) => `<w:r>${rPr(o)}${i ? '<w:br/>' : ''}<w:t xml:space="preserve">${esc(t)}</w:t></w:r>`).join('');
}

function para(p: Para) {
  const ppr = `<w:pPr>${p.pageBreakBefore ? '<w:pageBreakBefore/>' : ''}<w:spacing w:before="${(p.spaceBefore ?? 0) * 20}" w:after="${(p.spaceAfter ?? 6) * 20}"/>${p.align && p.align !== 'left' ? `<w:jc w:val="${p.align === 'center' ? 'center' : 'right'}"/>` : ''}</w:pPr>`;
  const base = { bold: p.bold, size: p.size, color: p.color, italic: p.italic };
  const body = p.parts
    .map((x) => {
      if (typeof x === 'string') return run(x, base);
      if ('field' in x) {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(x.field)) throw new Error(`bad field name ${x.field}`);
        return `<w:fldSimple w:instr=" MERGEFIELD ${x.field} \\* MERGEFORMAT ">${run(`«${x.field}»`, base)}</w:fldSimple>`;
      }
      return run(x.text, { ...base, ...x });
    })
    .join('');
  return `<w:p>${ppr}${body}</w:p>`;
}

function table(t: Extract<Block, { table: unknown }>['table']) {
  const border = t.borders === false ? '' : '<w:tblBorders><w:top w:val="single" w:sz="4" w:color="D9D6CF"/><w:bottom w:val="single" w:sz="4" w:color="D9D6CF"/><w:insideH w:val="single" w:sz="4" w:color="D9D6CF"/></w:tblBorders>';
  const grid = `<w:tblGrid>${t.widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`;
  const rows = t.rows
    .map((r) => `<w:tr>${r.header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${r.cells.map((c, i) => `<w:tc><w:tcPr><w:tcW w:w="${t.widths[i]}" w:type="dxa"/></w:tcPr>${(c.length ? c : [{ parts: [''] }]).map(para).join('')}</w:tc>`).join('')}</w:tr>`)
    .join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="${t.widths.reduce((a, b) => a + b, 0)}" w:type="dxa"/>${border}<w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/></w:tblCellMar></w:tblPr>${grid}${rows}</w:tbl>`;
}

/** Build a Letter-size .docx (1" margins) from blocks. */
export function buildDocx(blocks: Block[], meta: { title: string }) {
  const body = blocks.map((b) => (isTable(b) ? table(b.table) + '<w:p/>' : para(b))).join('');
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:color w:val="16181D"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`;
  const ct = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>';
  const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>';
  const docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>';
  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(meta.title)}</dc:title><dc:creator>HaulBook</dc:creator></cp:coreProperties>`;
  return zip([
    { name: '[Content_Types].xml', data: ct },
    { name: '_rels/.rels', data: rels },
    { name: 'word/document.xml', data: doc },
    { name: 'word/_rels/document.xml.rels', data: docRels },
    { name: 'word/styles.xml', data: styles },
    { name: 'docProps/core.xml', data: core },
  ]);
}

/** Is this a .docx (zip with word/document.xml)? Cheap check on the first bytes and the central directory names. */
export function looksLikeDocx(b: Uint8Array) {
  if (b.length < 30 || b[0] !== 0x50 || b[1] !== 0x4b) return false;
  return new TextDecoder('latin1').decode(b.subarray(Math.max(0, b.length - 65536))).includes('word/document.xml') || new TextDecoder('latin1').decode(b.subarray(0, 4096)).includes('word/');
}
export const looksLikePdf = (b: Uint8Array) => b.length > 5 && new TextDecoder('latin1').decode(b.subarray(0, 1024)).includes('%PDF-');

export const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// ---------------------------------------------------------------- small helpers for writing blocks
export const P = (text: string, o: Omit<Para, 'parts'> = {}): Para => ({ parts: [text], ...o });
export const F = (field: string): Part => ({ field });
export const L = (...parts: Part[]): Para => ({ parts });
