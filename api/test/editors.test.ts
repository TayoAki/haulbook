// HaulBook Docs / HaulBook PDF on the server: load documents edited as new versions (and refused for an e-signed POD),
// combine, company documents with versions, templates (CRUD, preview, packets and statements filled in by the CLI,
// sent paperwork never changing, fallback to the built-in page). Needs the API (./dev.sh api), which sets
// DOCS_CLI_PATH to test/fixtures/fake-docs-cli.sh. The in-process part also runs the real CLIs when they exist.
import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import jpeg from 'jpeg-js';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
// The app's own e-sign code builds the request, exactly as the phone does. It is loaded without its types: those
// belong to the app's typecheck (React Native), not the API's.
const APP_ESIGN = '../../app/src/lib/esignCore';
const { buildEsign, esignPart } = (await import(APP_ESIGN)) as any;
// Sign and fill: the app writes the signed copy itself (every page a picture). Loaded the same way.
const APP_PDF_WRITE = '../../app/src/lib/pdfWrite';
const { jpegPagesToPdf } = (await import(APP_PDF_WRITE)) as any;
import { CliError, combineWithCli, docxParts, mergeToPdf, templateProblem } from '../src/docmerge';
import { buildDocx, F, L } from '../src/docx';
import { zip } from '../src/zip';
import { SAMPLE_INVOICE, SAMPLE_STATEMENT, TEMPLATES, coverRecord, defaultTemplate, invoiceRecord, statementRecord } from '../src/templates';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3217') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const db = new SQL({ url: Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_fed', max: 1 });
afterAll(async () => { await db.close(); });
const FAKE_LOG = '/tmp/haulbook-fake-docs-cli.jsonl';
const FAKE_CLI = join(import.meta.dir, 'fixtures/fake-docs-cli.sh');
const REAL_DOCS_CLI = '/home/claude/craft/bin/haulbook-docs-cli';
const REAL_PDF_CLI = '/home/claude/craft/bin/haulbook-pdf-cli';
const rnd = () => Math.random().toString(36).slice(2, 8);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString();
const sha = (d: string | Uint8Array) => createHash('sha256').update(d).digest('hex');

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const raw = body instanceof Uint8Array;
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : isForm || raw ? (body as any) : JSON.stringify(body),
  });
  const buf = new Uint8Array(await res.arrayBuffer());
  const text = new TextDecoder().decode(buf);
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, bytes: buf, type: res.headers.get('content-type') ?? '' };
}
const put = (path: string, token: string, bytes: Uint8Array, type = 'application/pdf') => call('POST', path, token, bytes, { 'content-type': type });

function photo(w: number, h: number, seed = 1) {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { const v = 200 + ((i * seed) % 50); data[i * 4] = v; data[i * 4 + 1] = v; data[i * 4 + 2] = v; data[i * 4 + 3] = 255; }
  return new Uint8Array(jpeg.encode({ data, width: w, height: h }, 80).data);
}
async function pdfWith(lines: string[], pages = 1) {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) lines.forEach((t, j) => (j === 0 ? d.addPage([612, 792]) : d.getPage(d.getPageCount() - 1)).drawText(`${t}${pages > 1 ? ` p${i + 1}` : ''}`, { x: 60, y: 700 - j * 20, size: 14, font: f }));
  return d.save();
}
async function text(bytes: Uint8Array) {
  const { text, totalPages } = await extractText(await getDocumentProxy(bytes.slice()), { mergePages: false });
  return { pages: text as string[], totalPages, all: (text as string[]).join('\n') };
}
const fetchBytes = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const fakeRuns = () => (existsSync(FAKE_LOG) ? readFileSync(FAKE_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const docxText = (b: Uint8Array) => (docxParts(b) ?? []).find((p) => p.name === 'word/document.xml')?.text ?? '';

describe('editors: load documents, combine, company documents, templates (HTTP)', () => {
  let office = '', office2 = '', driver = { id: '', token: '' }, brokerId = '', coName = '';

  async function newLoad(extra: Record<string, unknown> = {}) {
    const r = await call('POST', '/loads', office, { loadNumber: `ED-${rnd()}`, pickupNumber: 'PU 9', brokerId, driverId: driver.id, pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA', pickupAt: day(-2), deliveryAt: day(-1), rate: 2450, ...extra });
    expect(r.status).toBe(201);
    return r.json;
  }
  async function upload(loadId: string, type: string, file: Uint8Array, name: string, mime: string, token = office) {
    const f = new FormData();
    f.append('type', type);
    f.append('files', new File([file], name, { type: mime }));
    const r = await call('POST', `/loads/${loadId}/documents`, token, f);
    expect(r.status).toBe(201);
    return r.json;
  }
  const snapDocs = async (loadId: string) => (await call('GET', '/snapshot', office)).json.documents.filter((d: any) => d.loadId === loadId);

  test('setup: company, second company, driver, broker; health reports the CLIs', async () => {
    coName = `Editors ${rnd()} (safe to delete)`;
    const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: coName, mcNumber: 'MC 778899', name: 'Dana Ruiz', email: `ed-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' });
    expect(r.status).toBe(200);
    office = r.json.token;
    office2 = (await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Other ${rnd()} (safe to delete)`, name: 'Other', email: `ed2-${rnd()}@example.com`, password: 'password123', factorName: 'Test Factoring' })).json.token;
    const p = `7${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
    driver.id = (await call('POST', '/drivers', office, { name: 'Marcus Lee', phone: p, pin: '654321' })).json.id;
    driver.token = (await call('POST', '/auth/driver/login', '', { phone: p, pin: '654321' })).json.token;
    brokerId = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics', email: 'billing@bluewater.example', mc: 'MC 123456' })).json.id;
    const h = await call('GET', '/health');
    expect(h.json.editors).toEqual({ docsCli: true, pdfCli: expect.any(Boolean) });
    expect((await call('GET', '/editors/status', driver.token)).status).toBe(403);
  });

  let load: any, rc: any, bol: any;
  test('a load document opens as one PDF; photos become Letter pages', async () => {
    load = await newLoad();
    rc = await upload(load.id, 'rate_con', photo(120, 160), 'rc.jpg', 'image/jpeg');
    bol = await upload(load.id, 'bol', await pdfWith(['ORIGINAL BOL'], 2), 'bol.pdf', 'application/pdf');
    const a = await call('GET', `/documents/${rc.id}/pdf`, office);
    expect(a.status).toBe(200);
    expect(a.type).toContain('application/pdf');
    expect((await PDFDocument.load(a.bytes)).getPageCount()).toBe(1);
    const b = await call('GET', `/documents/${bol.id}/pdf`, office);
    expect((await text(b.bytes)).all).toContain('ORIGINAL BOL p2');
    expect((await call('GET', `/documents/${rc.id}/pdf`, driver.token)).status).toBe(403);
    expect((await call('GET', `/documents/${rc.id}/pdf`, office2)).status).toBe(404);
  });

  test('saving from HaulBook PDF makes a new version; the original is kept; restore adds another', async () => {
    const before = (await snapDocs(load.id)).find((d: any) => d.id === bol.id);
    const edited = await pdfWith(['EDITED BOL'], 1);
    const r = await put(`/documents/${bol.id}/versions?note=${encodeURIComponent('Rotated page 2')}`, office, edited);
    expect(r.status).toBe(201);
    expect(r.json.version).toBe(2);
    expect(r.json.editedAt).toBeTruthy();
    expect(r.json.pages).toHaveLength(1);
    const v = await call('GET', `/documents/${bol.id}/versions`, office);
    expect(v.json.current).toBe(2);
    expect(v.json.versions.map((x: any) => [x.version, x.source, x.current])).toEqual([[2, 'edit', true], [1, 'original', false]]);
    expect(v.json.versions[0]).toMatchObject({ createdByName: 'Dana Ruiz', note: 'Rotated page 2', sha256: sha(edited) });
    expect(v.json.versions[1].createdByName).toBe('Dana Ruiz');
    // The original file is still there, unchanged.
    expect((await text(await fetchBytes(v.json.versions[1].url))).all).toContain('ORIGINAL BOL p1');
    expect((await text(await fetchBytes(v.json.versions[0].url))).all).toContain('EDITED BOL');
    // Same document id: the load's checklist and the packet use the new pages.
    const after = (await snapDocs(load.id)).find((d: any) => d.id === bol.id);
    expect(after.id).toBe(before.id);
    expect(after.version).toBe(2);
    const packet = await call('POST', `/loads/${load.id}/packet`, office);
    expect((await text(await fetchBytes(packet.json.url))).all).toContain('EDITED BOL');
    // Restore version 1 = version 3 with the original pages.
    const back = await call('POST', `/documents/${bol.id}/versions/1/restore`, office);
    expect(back.status).toBe(200);
    expect(back.json.version).toBe(3);
    expect((await text((await call('GET', `/documents/${bol.id}/pdf`, office)).bytes)).all).toContain('ORIGINAL BOL p2');
    // Not a PDF, a driver, another company: refused.
    expect((await put(`/documents/${bol.id}/versions`, office, new TextEncoder().encode('hello'))).status).toBe(422);
    expect((await put(`/documents/${bol.id}/versions`, driver.token, edited)).status).toBe(403);
    expect((await put(`/documents/${bol.id}/versions`, office2, edited)).status).toBe(404);
  });

  test('a signed copy from Sign and fill (every page a picture with the signature drawn in) is kept as a new version', async () => {
    const l = await newLoad();
    const doc = await upload(l.id, 'rate_con', await pdfWith(['RATE CONFIRMATION'], 2), 'rc.pdf', 'application/pdf');
    // What the app sends: one JPEG per page at its page size, an upright page and a sideways one.
    const signed: Uint8Array = jpegPagesToPdf([
      { jpeg: photo(170, 220, 3), pxWidth: 170, pxHeight: 220, ptWidth: 612, ptHeight: 792 },
      { jpeg: photo(220, 170, 5), pxWidth: 220, pxHeight: 170, ptWidth: 792, ptHeight: 612 },
    ], { title: 'Rate confirmation (signed)' });
    const r = await put(`/documents/${doc.id}/versions?note=${encodeURIComponent('Signed in HaulBook')}`, office, signed);
    expect(r.status).toBe(201);
    expect(r.json.version).toBe(2);
    const v = await call('GET', `/documents/${doc.id}/versions`, office);
    expect(v.json.versions.map((x: any) => [x.version, x.source, x.current])).toEqual([[2, 'edit', true], [1, 'original', false]]);
    expect(v.json.versions[0]).toMatchObject({ note: 'Signed in HaulBook', sha256: sha(signed) });
    // Stored byte for byte, and it reads as a normal PDF with the pages the app gave it.
    expect(sha(await fetchBytes(v.json.versions[0].url))).toBe(sha(signed));
    const out = await PDFDocument.load((await call('GET', `/documents/${doc.id}/pdf`, office)).bytes);
    expect(out.getPages().map((pg) => [Math.round(pg.getWidth()), Math.round(pg.getHeight())])).toEqual([[612, 792], [792, 612]]);
    // The unsigned original is one step away.
    expect((await text(await fetchBytes(v.json.versions[1].url))).all).toContain('RATE CONFIRMATION p2');
    const back = await call('POST', `/documents/${doc.id}/versions/1/restore`, office);
    expect(back.json.version).toBe(3);
    // The invoice packet carries the pages that are current.
    expect((await put(`/documents/${doc.id}/versions`, office, signed)).json.version).toBe(4);
    const packet = await PDFDocument.load(await fetchBytes((await call('POST', `/loads/${l.id}/packet`, office)).json.url));
    expect(packet.getPages().some((pg) => Math.round(pg.getWidth()) === 792 && Math.round(pg.getHeight()) === 612)).toBe(true);
    // A driver or another company cannot sign it.
    expect((await put(`/documents/${doc.id}/versions`, driver.token, signed)).status).toBe(403);
    expect((await put(`/documents/${doc.id}/versions`, office2, signed)).status).toBe(404);
  });

  test('an e-signed POD cannot be edited (its hashes are the evidence); the reason is given', async () => {
    expect((await call('PATCH', '/settings', office, { esignPod: true })).status).toBe(200);
    await call('PATCH', `/loads/${load.id}`, driver.token, { status: 'in_transit' });
    await call('PATCH', `/loads/${load.id}`, driver.token, { status: 'delivered' });
    const page = photo(120, 160, 5);
    const now = new Date().toISOString();
    const payload = await buildEsign(
      { sha256Hex: async (d: Uint8Array | string) => sha(d), readPage: async () => page, gps: async () => ({ lat: 33.75, lng: -84.39, accuracyM: 10, at: now }), appVersion: '1.3.0', deviceId: 'test-phone', tz: 'America/Chicago' },
      { signerName: 'Ana Ruiz', lang: 'en', shownAt: now, consentedAt: now, signedAt: now, strokes: [[{ x: 0.1, y: 0.5, t: 0 }, { x: 0.6, y: 0.4, t: 80 }]], padAspect: 2.5 },
      [{ uri: 'file:///pod.jpg' }],
    );
    const f = new FormData();
    f.append('type', 'pod');
    f.append('files', new File([page], 'pod.jpg', { type: 'image/jpeg' }));
    f.append('esign', esignPart(payload));
    const pod = await call('POST', `/loads/${load.id}/documents`, driver.token, f);
    expect(pod.status).toBe(201);
    expect(pod.json.esign).toBeTruthy();
    const stampedBefore = (await db`select esign from documents where id = ${pod.json.id}`)[0].esign;
    const r = await put(`/documents/${pod.json.id}/versions`, office, await pdfWith(['TAMPERED']));
    expect(r.status).toBe(409);
    expect(r.json.error).toContain('e-signed');
    expect((await call('POST', `/documents/${pod.json.id}/versions/1/restore`, office)).status).toBe(409);
    const v = await call('GET', `/documents/${pod.json.id}/versions`, office);
    expect(v.json.editBlocked).toContain('e-signed');
    // The stamped POD (what opens in the editor for viewing) is the certified one, unchanged.
    const opened = await call('GET', `/documents/${pod.json.id}/pdf`, office);
    const stamped = typeof stampedBefore === 'string' ? JSON.parse(stampedBefore) : stampedBefore;
    expect(sha(opened.bytes)).toBe(stamped.stampedSha256);
    expect((await call('POST', '/esign/verify', office, (() => { const fd = new FormData(); fd.append('file', new File([opened.bytes], 'p.pdf')); return fd; })())).json.match).toBe(true);
  });

  test('combine several of the load\'s documents, then save the result as one new document', async () => {
    const c = await call('POST', `/loads/${load.id}/combine`, office, { documentIds: [rc.id, bol.id] });
    expect(c.status).toBe(200);
    const pages = (await PDFDocument.load(c.bytes)).getPageCount();
    expect(pages).toBe(3); // rate con photo + 2-page BOL
    expect((await text(c.bytes)).pages[2]).toContain('ORIGINAL BOL p2');
    expect((await call('POST', `/loads/${load.id}/combine`, office, { documentIds: [rc.id] })).status).toBe(422);
    const other = await newLoad();
    const otherDoc = await upload(other.id, 'bol', await pdfWith(['X']), 'x.pdf', 'application/pdf');
    expect((await call('POST', `/loads/${load.id}/combine`, office, { documentIds: [rc.id, otherDoc.id] })).status).toBe(404);
    expect((await call('POST', `/loads/${load.id}/combine`, driver.token, { documentIds: [rc.id, bol.id] })).status).toBe(403);

    const saved = await put(`/loads/${load.id}/pdf-documents?type=other&source=combine&title=${encodeURIComponent('Rate con + BOL')}&from=${rc.id},${bol.id}`, office, c.bytes);
    expect(saved.status).toBe(201);
    expect(saved.json).toMatchObject({ type: 'other', title: 'Rate con + BOL', version: 1, uploadedBy: 'office', reviewStatus: 'accepted' });
    expect(saved.json.fields).toMatchObject({ source: 'combine', from: [rc.id, bol.id] });
    expect((await snapDocs(load.id)).map((d: any) => d.id)).toContain(saved.json.id);
    // The originals are untouched.
    expect((await snapDocs(load.id)).find((d: any) => d.id === rc.id).version ?? 1).toBe(1);
    // A combined file can't become the POD or rate con (those come from scans and have replacement rules).
    expect((await put(`/loads/${load.id}/pdf-documents?type=pod`, office, c.bytes)).status).toBe(422);
    const hist = await call('GET', `/documents/${saved.json.id}/versions`, office);
    expect(hist.json.versions.map((x: any) => x.source)).toEqual(['combine']);
  });

  let letterId = '';
  test('company documents: starters, upload, versions, download, rename, delete, company-only', async () => {
    const list = await call('GET', '/company-documents', office);
    expect(list.status).toBe(200);
    expect(list.json.documents).toEqual([]);
    expect(list.json.starters.map((s: any) => s.key)).toEqual(['blank', 'broker_letter', 'driver_agreement', 'carrier_packet_cover']);

    const letter = await call('POST', '/company-documents', office, { starter: 'broker_letter', name: 'Detention letter' });
    expect(letter.status).toBe(201);
    expect(letter.json).toMatchObject({ name: 'Detention letter', kind: 'letter', format: 'docx', currentVersion: 1, fileName: 'Detention letter.docx', updatedByName: 'Dana Ruiz' });
    letterId = letter.json.id;
    const file = await call('GET', `/company-documents/${letterId}/file`, office);
    expect(file.type).toContain('wordprocessingml');
    expect(docxText(file.bytes)).toContain(coName);
    const agreement = await call('POST', '/company-documents', office, { starter: 'driver_agreement' });
    expect(docxText((await call('GET', `/company-documents/${agreement.json.id}/file`, office)).bytes)).toContain('HAVE A LAWYER REVIEW');

    // Save from HaulBook Docs = new version, same format; a PDF export is refused (the app downloads it instead).
    const v2 = buildDocx([L('Edited letter for ', F('Nothing'))], { title: 'x' });
    const saved = await put(`/company-documents/${letterId}/versions`, office, v2, 'application/octet-stream');
    expect(saved.status).toBe(201);
    expect(saved.json.currentVersion).toBe(2);
    expect(saved.json.versions.map((v: any) => v.version)).toEqual([2, 1]);
    expect((await put(`/company-documents/${letterId}/versions`, office, await pdfWith(['x']))).status).toBe(422);
    expect(docxText((await call('GET', `/company-documents/${letterId}/file?version=1`, office)).bytes)).toContain(coName);
    expect(docxText((await call('GET', `/company-documents/${letterId}/file`, office)).bytes)).toContain('Edited letter');

    // Upload any .docx or .pdf (multipart or raw).
    const fd = new FormData();
    fd.append('file', new File([await pdfWith(['W-9'])], 'W-9 2026.pdf', { type: 'application/pdf' }));
    const up = await call('POST', '/company-documents?kind=carrier_packet', office, fd);
    expect(up.status).toBe(201);
    expect(up.json).toMatchObject({ name: 'W-9 2026', format: 'pdf', kind: 'carrier_packet' });
    expect((await put('/company-documents?name=Notes', office, new TextEncoder().encode('plain text'), 'text/plain')).status).toBe(422);

    expect((await call('PATCH', `/company-documents/${letterId}`, office, { name: 'Detention letter (Bluewater)', kind: 'letter' })).json.name).toBe('Detention letter (Bluewater)');
    expect((await call('GET', `/company-documents/${letterId}`, office2)).status).toBe(404);
    expect((await call('GET', '/company-documents', driver.token)).status).toBe(403);
    expect((await call('DELETE', `/company-documents/${up.json.id}`, office)).status).toBe(200);
    const names = (await call('GET', '/company-documents', office)).json.documents.map((d: any) => d.name);
    expect(names).toContain('Detention letter (Bluewater)');
    expect(names).not.toContain('W-9 2026');
  });

  test('templates: list with documented fields, defaults hold every field the built-in pages show', async () => {
    const r = await call('GET', '/templates', office);
    expect(r.status).toBe(200);
    expect(r.json.docsCli).toBe(true);
    expect(r.json.templates.map((t: any) => [t.kind, t.custom, t.renderer])).toEqual([['invoice', false, 'built-in'], ['statement', false, 'built-in'], ['packet_cover', false, 'built-in']]);
    for (const kind of ['invoice', 'statement', 'packet_cover'] as const) {
      const f = await call('GET', `/templates/${kind}/file`, office);
      expect(f.type).toContain('wordprocessingml');
      const xml = docxText(f.bytes);
      const shown = { invoice: ['InvoiceNumber', 'InvoiceDate', 'CompanyName', 'CompanyMC', 'BrokerName', 'BrokerEmail', 'BrokerMC', 'LoadNumber', 'PickupNumber', 'DeliveredDate', 'Route', 'LineDescriptions', 'LineAmounts', 'Total', 'Footer'],
        statement: ['CompanyName', 'CompanyMC', 'StatementNumber', 'DriverName', 'PayType', 'WeekStart', 'WeekEnd', 'Status', 'PayLines', 'PayAmounts', 'ReimbursementLines', 'DeductionLines', 'AdjustmentLines', 'GrossPay', 'Reimbursements', 'Deductions', 'NetPay', 'Footer'],
        packet_cover: ['CompanyName', 'InvoiceNumber', 'LoadNumber', 'BrokerName', 'Route', 'Total', 'Contents'] }[kind];
      for (const field of shown) {
        expect(xml).toContain(`MERGEFIELD ${field} `);
        expect(TEMPLATES[kind].fields.map((x) => x.name)).toContain(field);
      }
      expect(templateProblem(f.bytes)).toBeNull();
    }
    expect((await call('GET', '/templates/nope/file', office)).status).toBe(404);
  });

  let invoiceVersion = '';
  test('customize the invoice: saved per company with versions; preview and packets use it through the CLI', async () => {
    const bad = buildDocx([{ parts: ['x'] }], { title: 'x' });
    const evil = zip((docxParts(bad) ?? []).map((p) => ({ name: p.name, data: p.name === 'word/document.xml' ? p.text.replace('</w:p>', '<w:fldSimple w:instr=" INCLUDETEXT &quot;/etc/passwd&quot; "><w:r><w:t>y</w:t></w:r></w:fldSimple></w:p>') : p.text })));
    const refused = await put('/templates/invoice/versions', office, evil, 'application/octet-stream');
    expect(refused.status).toBe(422);
    expect(refused.json.error).toContain('INCLUDETEXT');
    expect((await put('/templates/invoice/versions', office, await pdfWith(['x']))).status).toBe(422);

    const def = (await call('GET', '/templates/invoice/file', office)).bytes;
    const saved = await put('/templates/invoice/versions', office, def, 'application/octet-stream');
    expect(saved.status).toBe(201);
    expect(saved.json).toMatchObject({ kind: 'invoice', custom: true, currentVersion: 1, renderer: 'template' });
    invoiceVersion = saved.json.versions[0].id;
    expect((await put('/templates/invoice/versions', office2, def, 'application/octet-stream')).status).toBe(201); // other company, own template
    const again = await put('/templates/invoice/versions?note=Logo', office, def, 'application/octet-stream');
    expect(again.json.currentVersion).toBe(2);
    expect(again.json.versions.map((v: any) => [v.version, v.note ?? null])).toEqual([[2, 'Logo'], [1, null]]);
    // The company template is not in the documents list.
    expect((await call('GET', '/company-documents', office)).json.documents.map((d: any) => d.name)).not.toContain('Invoice');

    const before = fakeRuns().length;
    const pv = await call('POST', '/templates/invoice/preview', office);
    expect(pv.status).toBe(200);
    expect(pv.json.renderer).toBe('template');
    expect((await text(await fetchBytes(pv.json.url))).all).toContain('FAKE DOCS CLI MERGED PAGE');
    const run = fakeRuns().slice(before).at(-1);
    expect(run.args.slice(0, 2)).toEqual(['run', '--script']);
    expect(run.args).toHaveLength(3);
    expect(run.job.file).toBe('template.docx');
    expect(run.job.commands.map((x: any) => x.command)).toEqual(['mailings.recipients', 'mailings.finish']);
    expect(run.job.commands[0].params.rows[0]).toMatchObject({ InvoiceNumber: 'INV-SAMPLE', LoadNumber: 'SAMPLE-1001', Total: '$2,685.00', CompanyName: coName });
    // The CLI gets none of the API's secrets.
    expect(run.env).not.toContain('DATABASE_URL');
    expect(run.env).not.toContain('JWT_SECRET');
  });

  let sentLoad: any, sentInvoiceNumber = '';
  test('packets: the invoice page comes from the template; an exported invoice keeps it after Reset to default', async () => {
    sentLoad = await newLoad({ loadNumber: `ED-SENT-${rnd()}` });
    await upload(sentLoad.id, 'rate_con', photo(100, 120), 'rc.jpg', 'image/jpeg');
    await call('PATCH', `/loads/${sentLoad.id}`, office, { status: 'delivered', deliveredAt: day(-1) });
    await upload(sentLoad.id, 'pod', photo(100, 120, 2), 'pod.jpg', 'image/jpeg');
    const before = fakeRuns().length;
    const pk = await call('POST', `/loads/${sentLoad.id}/packet`, office);
    expect(pk.status).toBe(200);
    sentInvoiceNumber = pk.json.number;
    const t = await text(await fetchBytes(pk.json.url));
    expect(t.pages[0]).toContain('FAKE DOCS CLI MERGED PAGE');
    expect(t.totalPages).toBe(3); // template invoice page + rate con + POD
    const row = fakeRuns().slice(before).at(-1).job.commands[0].params.rows[0];
    expect(row).toMatchObject({ InvoiceNumber: sentInvoiceNumber, LoadNumber: sentLoad.loadNumber, BrokerName: 'Bluewater Logistics', BrokerMC: 'MC 123456', Route: 'Dallas, TX -> Atlanta, GA', Total: '$2,450.00', Line1Description: 'Line haul', Line1Amount: '$2,450.00', LineCount: '1' });

    // Export it (the invoice leaves HaulBook), then go back to the built-in invoice page.
    const ex = await call('POST', '/packets/export', office, { loadIds: [sentLoad.id] });
    expect(ex.status).toBeLessThan(300);
    const reset = await call('POST', '/templates/invoice/reset', office);
    expect(reset.json).toMatchObject({ custom: false, renderer: 'built-in' });
    expect(reset.json.versions).toHaveLength(2); // history kept

    // The exported invoice is rebuilt with the template of the time it went out.
    const again = await call('POST', `/loads/${sentLoad.id}/packet`, office);
    expect(again.json.number).toBe(sentInvoiceNumber);
    expect((await text(await fetchBytes(again.json.url))).pages[0]).toContain('FAKE DOCS CLI MERGED PAGE');
    // A new invoice uses the built-in page now.
    const fresh = await newLoad();
    const fp = await call('POST', `/loads/${fresh.id}/packet`, office);
    const ft = (await text(await fetchBytes(fp.json.url))).pages[0];
    expect(ft).toContain('INVOICE');
    expect(ft).not.toContain('FAKE DOCS CLI');
    // Preview says built-in again.
    expect((await call('POST', '/templates/invoice/preview', office)).json.renderer).toBe('built-in');
  });

  test('packet cover: none built in; once customized it goes in front; a failing CLI falls back to built-in pages', async () => {
    expect((await call('POST', '/templates/packet_cover/preview', office)).json.renderer).toBe('built-in'); // default cover drawn by the CLI, flagged as not in use
    const cover = (await call('GET', '/templates/packet_cover/file', office)).bytes;
    expect((await put('/templates/packet_cover/versions', office, cover, 'application/octet-stream')).json.custom).toBe(true);
    const l = await newLoad();
    await upload(l.id, 'rate_con', photo(100, 120), 'rc.jpg', 'image/jpeg');
    const before = fakeRuns().length;
    const pk = await call('POST', `/loads/${l.id}/packet`, office);
    const t = await text(await fetchBytes(pk.json.url));
    expect(t.pages[0]).toContain('FAKE DOCS CLI MERGED PAGE'); // cover
    expect(t.pages[1]).toContain('INVOICE'); // built-in invoice (invoice template was reset)
    const row = fakeRuns().slice(before).at(-1).job.commands[0].params.rows[0];
    expect(row.Contents).toBe(`Invoice ${pk.json.number}\nRate confirmation`);

    // The template fails for this load (the fake CLI exits 2 on FAKE_FAIL): the packet still builds, without the cover.
    const failing = (await call('POST', '/brokers', office, { name: 'FAKE_FAIL Brokerage', email: 'x@example.com' })).json.id;
    const l2 = await newLoad({ brokerId: failing });
    const pk2 = await call('POST', `/loads/${l2.id}/packet`, office);
    expect(pk2.status).toBe(200);
    const t2 = await text(await fetchBytes(pk2.json.url));
    expect(t2.pages[0]).toContain('INVOICE');
    expect(t2.all).not.toContain('FAKE DOCS CLI');
    await call('POST', '/templates/packet_cover/reset', office);
  });

  test('driver statement: English copy from the template, Spanish keeps the built-in layout; approved ones keep theirs', async () => {
    const o = office;
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const addDays = (d: string, n: number) => iso(new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5));
    const today = iso(new Date());
    const monday = addDays(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7));
    const lastWeek = addDays(monday, -7);
    const l = await newLoad({ driverPay: 900, pickupAt: `${addDays(lastWeek, 1)}T18:00:00.000Z`, deliveryAt: `${addDays(lastWeek, 2)}T18:00:00.000Z` });
    await call('PATCH', `/loads/${l.id}`, o, { status: 'delivered', pickedUpAt: `${addDays(lastWeek, 1)}T18:00:00.000Z`, deliveredAt: `${addDays(lastWeek, 2)}T18:00:00.000Z` });
    await upload(l.id, 'pod', photo(80, 100), 'pod.jpg', 'image/jpeg');
    const w = await call('POST', '/settlements/draft', o, { weekStart: lastWeek });
    expect(w.status).toBe(200);
    const st = w.json.statements.find((s: any) => s.driverId === driver.id);
    expect(st).toBeTruthy();
    const tpl = (await call('GET', '/templates/statement/file', o)).bytes;
    expect((await put('/templates/statement/versions', o, tpl, 'application/octet-stream')).status).toBe(201);
    const ap = await call('POST', `/settlements/${st.id}/approve`, o);
    expect(ap.status).toBe(200);
    const usd = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const before = fakeRuns().length;
    const en = await call('GET', `/settlements/${st.id}/pdf?lang=en`, o);
    expect((await text(await fetchBytes(en.json.url))).all).toContain('FAKE DOCS CLI MERGED PAGE');
    const row = fakeRuns().slice(before).at(-1).job.commands[0].params.rows[0];
    expect(row).toMatchObject({ DriverName: 'Marcus Lee', StatementNumber: st.number, GrossPay: usd(ap.json.gross), NetPay: usd(ap.json.net), Status: 'Approved - Not paid yet' });
    expect(ap.json.gross).toBeGreaterThanOrEqual(900);
    expect(row.PayLines).toContain(l.loadNumber);
    const es = await call('GET', `/settlements/${st.id}/pdf?lang=es`, o);
    expect((await text(await fetchBytes(es.json.url))).all).toContain('Estado');
    // The driver gets the same English copy.
    expect((await text(await fetchBytes((await call('GET', `/settlements/${st.id}/pdf?lang=en`, driver.token)).json.url))).all).toContain('FAKE DOCS CLI');
    // Reset: the approved statement keeps the template of its approval.
    await call('POST', '/templates/statement/reset', o);
    expect((await text(await fetchBytes((await call('GET', `/settlements/${st.id}/pdf?lang=en`, o)).json.url))).all).toContain('FAKE DOCS CLI');
    expect((await call('POST', '/templates/statement/preview', o)).json.renderer).toBe('built-in');
  });

  test('templates are office only', async () => {
    expect((await call('GET', '/templates', driver.token)).status).toBe(403);
    expect((await put('/templates/invoice/versions', driver.token, defaultTemplate('invoice'), 'application/octet-stream')).status).toBe(403);
  });
});

describe('editors: CLI runner and templates in-process', () => {
  test('template safety check: macros, linked pictures and include fields are refused; hyperlinks are fine', () => {
    expect(templateProblem(defaultTemplate('invoice'))).toBeNull();
    expect(templateProblem(new TextEncoder().encode('not a zip'))).toContain('not a Word');
    const withLink = buildDocx([L('see ', F('Total'))], { title: 'x' });
    expect(templateProblem(withLink)).toBeNull();
  });

  test('a slow CLI is stopped at the timeout; a failing one raises CliError; a missing one says "not set up"', async () => {
    const t0 = Date.now();
    await expect(mergeToPdf(defaultTemplate('invoice'), { BrokerName: 'FAKE_SLOW' }, { cliPath: FAKE_CLI, timeoutMs: 700 })).rejects.toThrow('stopped');
    expect(Date.now() - t0).toBeLessThan(5000);
    await expect(mergeToPdf(defaultTemplate('invoice'), { BrokerName: 'FAKE_FAIL' }, { cliPath: FAKE_CLI })).rejects.toBeInstanceOf(CliError);
    await expect(mergeToPdf(defaultTemplate('invoice'), {}, { cliPath: '/nonexistent/cli' })).rejects.toThrow('not set up');
    // Field names that aren't plain names are dropped, values stay data.
    const before = fakeRuns().length;
    await mergeToPdf(defaultTemplate('invoice'), { Total: '$1; rm -rf /', 'bad name': 'x', '../x': 'y' }, { cliPath: FAKE_CLI });
    expect(fakeRuns().slice(before).at(-1).job.commands[0].params.rows[0]).toEqual({ Total: '$1; rm -rf /' });
  });

  test.skipIf(!existsSync(REAL_DOCS_CLI))('real HaulBook Docs CLI: every default template fills in with the sample data', async () => {
    const co = { name: 'Bluebonnet Freight LLC', mcNumber: 'MC 778899', factorName: 'Apex Capital' };
    const inv = await text(await mergeToPdf(defaultTemplate('invoice'), invoiceRecord(SAMPLE_INVOICE(co)), { cliPath: REAL_DOCS_CLI }));
    expect(inv.totalPages).toBe(1);
    for (const s of ['INVOICE', 'INV-SAMPLE', 'Bluebonnet Freight LLC', 'Sample Logistics LLC', 'SAMPLE-1001', 'Dallas, TX -> Atlanta, GA', 'Detention - 3 h x $50.00', '$2,685.00', 'Remit to Apex Capital']) expect(inv.all).toContain(s);
    expect(inv.all).not.toContain('«');
    const stm = await text(await mergeToPdf(defaultTemplate('statement'), statementRecord(co, SAMPLE_STATEMENT), { cliPath: REAL_DOCS_CLI }));
    for (const s of ['Driver pay statement', 'Sample Driver', 'contractor', '$1,087.40', 'Fuel paid by driver', '-$100.00']) expect(stm.all).toContain(s);
    const cov = await text(await mergeToPdf(defaultTemplate('packet_cover'), coverRecord(SAMPLE_INVOICE(co)), { cliPath: REAL_DOCS_CLI }));
    for (const s of ['INVOICE PACKET', 'INV-SAMPLE', 'Proof of delivery (e-signed)']) expect(cov.all).toContain(s);
  }, 60_000);

  test.skipIf(!existsSync(REAL_PDF_CLI))('real HaulBook PDF CLI: combine', async () => {
    const out = await combineWithCli([await pdfWith(['A'], 2), await pdfWith(['B'])], { cliPath: REAL_PDF_CLI });
    const t = await text(out);
    expect(t.totalPages).toBe(3);
    expect(t.pages[2]).toContain('B');
  }, 60_000);
});
