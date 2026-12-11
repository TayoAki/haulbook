// HaulBook Docs (word processor) and HaulBook PDF (PDF editor), server side. Office only.
// (a) load documents: open as one PDF, save an edited copy as a new version (the original is kept), combine several
//     of a load's documents into one; e-signed PODs can't be edited (their hashes are the evidence, plan 06).
// (b) company documents: letters, agreements, carrier packet... (.docx / .pdf) with versions, starters, upload.
// (c) templates: the company's own invoice page, driver statement and packet cover as .docx with merge fields.
import type { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { officeOnly, type Env } from './auth';
import { DOC_LABELS } from './billing';
import { company, docOut } from './data';
import { id, json, row, rows, sql } from './db';
import { CliError, cliStatus, combineWithCli, mergeToPdf, templateProblem } from './docmerge';
import { DOCX_TYPE, looksLikeDocx, looksLikePdf } from './docx';
import { buildPacket, drawSamplePage, placeFile } from './packet';
import { statementPdf } from './settlements';
import { fileUrl, getFile, putFile } from './storage';
import { DOC_KINDS, SAMPLE_INVOICE, SAMPLE_STATEMENT, STARTERS, TEMPLATES, TEMPLATE_KINDS, coverRecord, defaultTemplate, invoiceRecord, isTemplateKind, starterDocx, statementRecord, type TemplateKind } from './templates';

export const MAX_EDITOR_FILE = 25 * 1024 * 1024;
/** Combined or edited load documents can be saved as these types (a POD or rate con only comes from a scan). */
const SAVE_TYPES = new Set(['bol', 'lumper', 'scale', 'other']);

export class EditorError extends Error {
  constructor(public status: 403 | 404 | 409 | 413 | 422 | 501, msg: string) {
    super(msg);
  }
}

export async function editorsStatus() {
  const s = await cliStatus();
  return { docsCli: s.docsCli, pdfCli: s.pdfCli };
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const cleanName = (s: unknown, fallback: string) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\\/]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) : '') || fallback;
const userName = async (userId: string) => ((await sql`select name from users where id = ${userId}`)[0]?.name as string | undefined) ?? 'Office';

/** Request body as bytes: a raw body (what the editors' save message carries) or a multipart `file`. */
async function bodyBytes(c: any): Promise<{ bytes: Uint8Array; name?: string }> {
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > MAX_EDITOR_FILE + 64 * 1024) throw new EditorError(413, 'The file is over 25 MB.');
  const type = c.req.header('content-type') ?? '';
  let bytes: Uint8Array;
  let name: string | undefined;
  if (type.includes('multipart/form-data')) {
    const body = await c.req.parseBody();
    const f = body.file;
    if (!(f instanceof File)) throw new EditorError(422, 'Choose a file to upload.');
    bytes = new Uint8Array(await f.arrayBuffer());
    name = f.name;
  } else bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) throw new EditorError(422, 'The file is empty.');
  if (bytes.length > MAX_EDITOR_FILE) throw new EditorError(413, 'The file is over 25 MB.');
  return { bytes, name };
}

async function checkPdf(bytes: Uint8Array) {
  if (!looksLikePdf(bytes)) throw new EditorError(422, 'This is not a PDF.');
  try {
    const d = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    return d.getPageCount();
  } catch {
    throw new EditorError(422, 'This PDF could not be read. Save it again in HaulBook PDF and retry.');
  }
}

const pdfResponse = (bytes: Uint8Array, name: string) =>
  new Response(bytes, { headers: { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="${name.replace(/[^\w.-]+/g, '_')}"`, 'cache-control': 'no-store' } });

// ---------------------------------------------------------------- (a) load documents

/** Why a load document can't be edited, or null. */
export function editBlock(doc: { esign?: unknown; type: string }) {
  if (doc.esign) {
    const d = doc.type === 'bol' ? 'BOL' : 'POD';
    const who = doc.type === 'bol' ? 'shipper' : 'receiver';
    return `This ${d} was e-signed by the ${who} on the driver's phone. Its pages and signature are locked by hashes in the signature record, so an edited copy would no longer match. Keep it as it is; if something is wrong, ask the driver for a new ${d}.`;
  }
  return null;
}

/** One PDF of a load document as it is now: PDF pages as they are, photos on Letter pages, the stamped copy of an e-signed POD. */
export async function documentPdf(doc: any, loadNumber?: string) {
  const esign = doc.esign ? (typeof doc.esign === 'string' ? JSON.parse(doc.esign) : doc.esign) : null;
  if (esign?.stampedKey) {
    const f = await getFile(esign.stampedKey);
    if (f) return f.data;
  }
  const pdf = await PDFDocument.create();
  pdf.setProducer('HaulBook');
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const label = `${DOC_LABELS[doc.type] ?? doc.type}${loadNumber ? ` - Load #${loadNumber}` : ''}`;
  for (const pg of doc.pages ?? []) {
    if (pg.sample) {
      drawSamplePage(pdf.addPage([612, 792]), font, bold, doc.type, { loadNumber: loadNumber ?? '', pickupNumber: '', pickupCity: '', deliveryCity: '', pickupAt: '', deliveryAt: '' });
      continue;
    }
    const f = await getFile(pg.key);
    if (!f) continue;
    await placeFile(pdf, bold, f.data, f.contentType || pg.contentType || '', label);
  }
  if (!pdf.getPageCount()) throw new EditorError(404, 'This document has no pages.');
  return pdf.save();
}

async function loadDoc(companyId: string, docId: string) {
  const [d] = await sql`select d.*, l."loadNumber" from documents d left join loads l on l.id = d."loadId" where d.id = ${docId} and d."companyId" = ${companyId}`;
  if (!d) throw new EditorError(404, 'Document not found');
  return row<any>(d);
}

async function versionsOf(docId: string) {
  return rows<any>(await sql`select * from document_versions where "documentId" = ${docId} order by version`);
}

/** The first edit keeps the document as it was as version 1. */
async function keepOriginal(doc: any) {
  const [has] = await sql`select 1 from document_versions where "documentId" = ${doc.id} limit 1`;
  if (has) return;
  const by = doc.uploadedById ? await userName(doc.uploadedById) : doc.uploadedBy === 'driver' ? 'Driver' : 'Office';
  await sql`insert into document_versions (id, "companyId", "documentId", version, pages, source, "createdById", "createdByName", "createdAt")
    values (${id('dv')}, ${doc.companyId}, ${doc.id}, ${doc.version ?? 1}, ${json(doc.pages)}::jsonb, 'original', ${doc.uploadedById ?? null}, ${by}, ${doc.uploadedAt})
    on conflict do nothing`;
}

// ---------------------------------------------------------------- (b)/(c) company documents and templates

const fmtOf = (bytes: Uint8Array): 'docx' | 'pdf' | null => (looksLikePdf(bytes) ? 'pdf' : looksLikeDocx(bytes) ? 'docx' : null);
const typeOf = (f: 'docx' | 'pdf') => (f === 'pdf' ? 'application/pdf' : DOCX_TYPE);
const withExt = (name: string, f: 'docx' | 'pdf') => (name.toLowerCase().endsWith(`.${f}`) ? name : `${name.replace(/\.(docx|pdf|doc)$/i, '')}.${f}`);

async function addVersion(s: { companyId: string; userId: string }, docId: string, version: number, bytes: Uint8Array, fmt: 'docx' | 'pdf', fileName: string, note?: string) {
  const key = `${s.companyId}/company-docs/${docId}/v${version}-${id('f')}.${fmt}`;
  await putFile(key, bytes, typeOf(fmt));
  const vid = id('cdv');
  await sql`insert into company_document_versions (id, "documentId", version, key, "contentType", "fileName", size, sha256, note, "createdById", "createdByName")
    values (${vid}, ${docId}, ${version}, ${key}, ${typeOf(fmt)}, ${fileName}, ${bytes.length}, ${sha256(bytes)}, ${note ?? null}, ${s.userId}, ${await userName(s.userId)})`;
  await sql`update company_documents set "currentVersion" = ${version}, "updatedAt" = now() where id = ${docId}`;
  return vid;
}

async function createCompanyDoc(s: { companyId: string; userId: string }, o: { name: string; kind: string; bytes: Uint8Array; fmt: 'docx' | 'pdf'; template?: TemplateKind; note?: string }) {
  const docId = id('cd');
  await sql`insert into company_documents (id, "companyId", name, kind, format, template, "createdById") values (${docId}, ${s.companyId}, ${o.name}, ${o.kind}, ${o.fmt}, ${o.template ?? null}, ${s.userId})`;
  const vid = await addVersion(s, docId, 1, o.bytes, o.fmt, withExt(o.name, o.fmt), o.note);
  return { docId, vid };
}

async function companyDoc(companyId: string, docId: string) {
  const [d] = await sql`select * from company_documents where id = ${docId} and "companyId" = ${companyId} and "deletedAt" is null`;
  if (!d) throw new EditorError(404, 'Document not found');
  return row<any>(d);
}

async function companyDocOut(d: any, withVersions = false) {
  const versions = rows<any>(await sql`select id, version, "fileName", size, "contentType", note, "createdByName", "createdAt" from company_document_versions where "documentId" = ${d.id} order by version desc`);
  const current = versions.find((v) => v.version === d.currentVersion) ?? versions[0];
  return {
    id: d.id, name: d.name, kind: d.kind, format: d.format, template: d.template ?? undefined, active: d.active,
    currentVersion: d.currentVersion, updatedAt: d.updatedAt, createdAt: d.createdAt,
    fileName: current?.fileName, size: current?.size, updatedByName: current?.createdByName,
    versions: withVersions ? versions : undefined,
  };
}

async function versionFile(docId: string, version?: number) {
  const [v] = version
    ? await sql`select * from company_document_versions where "documentId" = ${docId} and version = ${version}`
    : await sql`select v.* from company_document_versions v join company_documents d on d.id = v."documentId" and d."currentVersion" = v.version where v."documentId" = ${docId}`;
  if (!v) throw new EditorError(404, 'Version not found');
  const f = await getFile(v.key);
  if (!f) throw new EditorError(404, 'File missing from storage');
  return { bytes: f.data, fileName: v.fileName as string, contentType: v.contentType as string };
}

async function templateRow(companyId: string, kind: TemplateKind) {
  const [d] = await sql`select * from company_documents where "companyId" = ${companyId} and template = ${kind}`;
  return d ? row<any>(d) : null;
}

async function activate(companyId: string, kind: TemplateKind, versionId: string | null, userId: string) {
  await sql`insert into template_activations (id, "companyId", kind, "versionId", "byUserId") values (${id('ta')}, ${companyId}, ${kind}, ${versionId}, ${userId})`;
}

async function sampleCompany(companyId: string) {
  const co = await company(companyId);
  return { name: co.name as string, mcNumber: (co.mcNumber as string) ?? '', factorName: (co.settings?.billingMode === 'direct' ? co.name : co.settings?.factorName) || co.name };
}

// ---------------------------------------------------------------- routes

export function registerEditors(app: Hono<Env>, deps: { loadFor: (companyId: string, loadId: string) => Promise<any> }) {
  const fail = (c: any, e: unknown) => {
    if (e instanceof EditorError) return c.json({ error: e.message }, e.status);
    if (e instanceof CliError) return c.json({ error: e.message, detail: e.detail?.slice(0, 500) }, 422);
    throw e;
  };
  const guard = (h: (c: any) => Promise<Response>) => async (c: any) => {
    try {
      return await h(c);
    } catch (e) {
      return fail(c, e);
    }
  };

  app.get('/editors/status', officeOnly, async (c) => c.json(await editorsStatus()));

  // ---- (a) load documents
  app.get('/documents/:id/pdf', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const doc = await loadDoc(s.companyId, c.req.param('id'));
    return pdfResponse(await documentPdf(doc, doc.loadNumber), `${doc.type}-${doc.loadNumber ?? doc.id}.pdf`);
  }));

  app.get('/documents/:id/versions', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const doc = await loadDoc(s.companyId, c.req.param('id'));
    const list = await versionsOf(doc.id);
    return c.json({
      documentId: doc.id, current: doc.version ?? 1, editBlocked: editBlock(doc) ?? undefined,
      versions: list.map((v) => ({ version: v.version, source: v.source, note: v.note ?? undefined, createdAt: v.createdAt, createdByName: v.createdByName, sha256: v.sha256 ?? undefined, current: v.version === (doc.version ?? 1), url: v.pages?.[0]?.key ? fileUrl(v.pages[0].key, 1800) : undefined })).reverse(),
    });
  }));

  /** Save from HaulBook PDF: the edited PDF becomes the document's new version. The old pages stay in the history. */
  app.post('/documents/:id/versions', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const doc = await loadDoc(s.companyId, c.req.param('id'));
    const why = editBlock(doc);
    if (why) throw new EditorError(409, why);
    const { bytes } = await bodyBytes(c);
    await checkPdf(bytes);
    await keepOriginal(doc);
    const [{ n }] = await sql`select coalesce(max(version), 0) + 1 as n from document_versions where "documentId" = ${doc.id}`;
    const key = `${s.companyId}/${doc.loadId ? `loads/${doc.loadId}` : 'inbox'}/${id('f')}.pdf`;
    await putFile(key, bytes, 'application/pdf');
    const pages = [{ key, contentType: 'application/pdf' }];
    const note = cleanName(c.req.query('note'), '') || null;
    await sql`insert into document_versions (id, "companyId", "documentId", version, pages, sha256, source, note, "createdById", "createdByName")
      values (${id('dv')}, ${s.companyId}, ${doc.id}, ${n}, ${json(pages)}::jsonb, ${sha256(bytes)}, 'edit', ${note}, ${s.userId}, ${await userName(s.userId)})`;
    // The AI check (if any) was of the old pages: keep it, but say the pages were edited after it.
    await sql`update documents set pages = ${json(pages)}::jsonb, version = ${n}, "editedAt" = now(), "editedById" = ${s.userId},
      fields = coalesce(fields, '{}'::jsonb) || ${json({ editedInHaulBookPdf: true })}::jsonb where id = ${doc.id}`;
    return c.json(await docJson(doc.id), 201);
  }));

  /** Make an older version current again (as a new version, so the history only grows). */
  app.post('/documents/:id/versions/:version/restore', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const doc = await loadDoc(s.companyId, c.req.param('id'));
    const why = editBlock(doc);
    if (why) throw new EditorError(409, why);
    const [v] = await sql`select * from document_versions where "documentId" = ${doc.id} and version = ${Number(c.req.param('version'))}`;
    if (!v) throw new EditorError(404, 'Version not found');
    const [{ n }] = await sql`select coalesce(max(version), 0) + 1 as n from document_versions where "documentId" = ${doc.id}`;
    const pages = typeof v.pages === 'string' ? v.pages : json(v.pages);
    await sql`insert into document_versions (id, "companyId", "documentId", version, pages, sha256, source, note, "createdById", "createdByName")
      values (${id('dv')}, ${s.companyId}, ${doc.id}, ${n}, ${pages}::jsonb, ${v.sha256}, 'restore', ${`Back to version ${v.version}`}, ${s.userId}, ${await userName(s.userId)})`;
    await sql`update documents set pages = ${pages}::jsonb, version = ${n}, "editedAt" = now(), "editedById" = ${s.userId} where id = ${doc.id}`;
    return c.json(await docJson(doc.id));
  }));

  /** Combine: the picked documents of one load, in the order given, as one PDF to open in HaulBook PDF. */
  app.post('/loads/:id/combine', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const load = await deps.loadFor(s.companyId, c.req.param('id'));
    const b = (await c.req.json().catch(() => ({}))) as { documentIds?: string[] };
    const ids = Array.isArray(b.documentIds) ? [...new Set(b.documentIds.filter((x: unknown) => typeof x === 'string'))] : [];
    if (ids.length < 2) throw new EditorError(422, 'Pick at least two documents to combine.');
    if (ids.length > 30) throw new EditorError(422, 'Pick at most 30 documents.');
    const found = rows<any>(await sql`select * from documents where id in ${sql(ids)} and "companyId" = ${s.companyId} and "loadId" = ${load.id}`);
    if (found.length !== ids.length) throw new EditorError(404, 'One of those documents is not on this load.');
    const parts = await Promise.all(ids.map((x) => documentPdf(found.find((d) => d.id === x), load.loadNumber)));
    let out: Uint8Array | null = null;
    if ((await cliStatus()).pdfCli) {
      try {
        out = await combineWithCli(parts);
      } catch (e) {
        console.error('combine: HaulBook PDF CLI failed, using pdf-lib', e);
      }
    }
    if (!out) {
      const pdf = await PDFDocument.create();
      pdf.setProducer('HaulBook');
      for (const p of parts) {
        const src = await PDFDocument.load(p, { ignoreEncryption: true });
        (await pdf.copyPages(src, src.getPageIndices())).forEach((pg) => pdf.addPage(pg));
      }
      out = await pdf.save();
    }
    if (out.length > MAX_EDITOR_FILE) throw new EditorError(413, 'The combined PDF would be over 25 MB.');
    return pdfResponse(out, `load-${load.loadNumber}-combined.pdf`);
  }));

  /** Save a PDF made in HaulBook PDF (a combined set, or an edited invoice packet) as a new document on the load. */
  app.post('/loads/:id/pdf-documents', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const load = await deps.loadFor(s.companyId, c.req.param('id'));
    const type = c.req.query('type') ?? 'other';
    if (!SAVE_TYPES.has(type)) throw new EditorError(422, 'Save it as a bill of lading, lumper receipt, scale ticket or other document. A POD or rate confirmation comes from a scan.');
    const source = ['combine', 'packet', 'upload'].includes(c.req.query('source') ?? '') ? c.req.query('source')! : 'upload';
    const from = (c.req.query('from') ?? '').split(',').filter((x: string) => /^[\w-]{1,64}$/.test(x)).slice(0, 30);
    const { bytes } = await bodyBytes(c);
    await checkPdf(bytes);
    const key = `${s.companyId}/loads/${load.id}/${id('f')}.pdf`;
    await putFile(key, bytes, 'application/pdf');
    const pages = [{ key, contentType: 'application/pdf' }];
    const docId = id('doc');
    const title = cleanName(c.req.query('title'), source === 'combine' ? 'Combined documents' : source === 'packet' ? 'Edited invoice packet' : 'PDF');
    await sql`insert into documents (id, "companyId", "loadId", type, pages, "uploadedBy", "uploadedById", "reviewStatus", "matchedBy", title, fields)
      values (${docId}, ${s.companyId}, ${load.id}, ${type}, ${json(pages)}::jsonb, 'office', ${s.userId}, 'accepted', 'office', ${title}, ${json({ source, from })}::jsonb)`;
    await sql`insert into document_versions (id, "companyId", "documentId", version, pages, sha256, source, "createdById", "createdByName")
      values (${id('dv')}, ${s.companyId}, ${docId}, 1, ${json(pages)}::jsonb, ${sha256(bytes)}, ${source}, ${s.userId}, ${await userName(s.userId)})`;
    return c.json(await docJson(docId), 201);
  }));

  // ---- (b) company documents
  app.get('/company-documents', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const list = rows<any>(await sql`select * from company_documents where "companyId" = ${s.companyId} and template is null and "deletedAt" is null order by "updatedAt" desc`);
    return c.json({ documents: await Promise.all(list.map((d) => companyDocOut(d))), starters: STARTERS, kinds: DOC_KINDS });
  }));

  /** New document from a starter (JSON), or an upload (.docx / .pdf; raw body or multipart `file`, name and kind in the query). */
  app.post('/company-documents', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const type = c.req.header('content-type') ?? '';
    if (type.includes('application/json')) {
      const b = (await c.req.json()) as { starter?: string; name?: string; kind?: string };
      const st = STARTERS.find((x) => x.key === b.starter);
      if (!st) throw new EditorError(422, 'Pick a starter.');
      const co = await company(s.companyId);
      const bytes = starterDocx(st.key, { name: co.name, mcNumber: co.mcNumber })!;
      const kind = (DOC_KINDS as readonly string[]).includes(b.kind ?? '') ? b.kind! : st.kind;
      const { docId } = await createCompanyDoc(s, { name: cleanName(b.name, st.name), kind, bytes, fmt: 'docx', note: `From the "${st.name}" starter` });
      return c.json(await companyDocOut(await companyDoc(s.companyId, docId), true), 201);
    }
    const { bytes, name } = await bodyBytes(c);
    const fmt = fmtOf(bytes);
    if (!fmt) throw new EditorError(422, 'Upload a Word (.docx) or PDF file.');
    if (fmt === 'pdf') await checkPdf(bytes);
    const kind = (DOC_KINDS as readonly string[]).includes(c.req.query('kind') ?? '') ? c.req.query('kind')! : 'other';
    const docName = cleanName(c.req.query('name') ?? name?.replace(/\.(docx|pdf)$/i, ''), 'Untitled');
    const { docId } = await createCompanyDoc(s, { name: docName, kind, bytes, fmt, note: 'Uploaded' });
    return c.json(await companyDocOut(await companyDoc(s.companyId, docId), true), 201);
  }));

  app.get('/company-documents/:id', officeOnly, guard(async (c) => {
    const s = c.get('session');
    return c.json(await companyDocOut(await companyDoc(s.companyId, c.req.param('id')), true));
  }));

  app.get('/company-documents/:id/file', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const d = await companyDoc(s.companyId, c.req.param('id'));
    const v = c.req.query('version') ? Number(c.req.query('version')) : undefined;
    const f = await versionFile(d.id, v);
    return new Response(f.bytes, { headers: { 'content-type': f.contentType, 'content-disposition': `attachment; filename="${f.fileName.replace(/[^\w. -]+/g, '_')}"`, 'cache-control': 'no-store' } });
  }));

  /** Save from HaulBook Docs / PDF: a new version (same format as the document). */
  app.post('/company-documents/:id/versions', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const d = await companyDoc(s.companyId, c.req.param('id'));
    const { bytes } = await bodyBytes(c);
    const fmt = fmtOf(bytes);
    if (!fmt || fmt !== d.format) throw new EditorError(422, `This document is a ${d.format === 'docx' ? 'Word file' : 'PDF'}; save it in the same format (an export to another format is downloaded instead).`);
    if (fmt === 'pdf') await checkPdf(bytes);
    if (d.template) {
      const problem = templateProblem(bytes);
      if (problem) throw new EditorError(422, problem);
    }
    const vid = await addVersion(s, d.id, d.currentVersion + 1, bytes, fmt, withExt(d.name, fmt), cleanName(c.req.query('note'), '') || undefined);
    if (d.template) {
      await sql`update company_documents set active = true where id = ${d.id}`;
      await activate(s.companyId, d.template, vid, s.userId);
    }
    return c.json(await companyDocOut(await companyDoc(s.companyId, d.id), true), 201);
  }));

  app.patch('/company-documents/:id', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const d = await companyDoc(s.companyId, c.req.param('id'));
    if (d.template) throw new EditorError(409, 'Templates are renamed in Settings > Templates.');
    const b = (await c.req.json()) as { name?: string; kind?: string };
    const name = b.name !== undefined ? cleanName(b.name, d.name) : d.name;
    const kind = b.kind !== undefined && (DOC_KINDS as readonly string[]).includes(b.kind) ? b.kind : d.kind;
    await sql`update company_documents set name = ${name}, kind = ${kind}, "updatedAt" = now() where id = ${d.id}`;
    return c.json(await companyDocOut(await companyDoc(s.companyId, d.id), true));
  }));

  /** Delete: hidden from the list (versions stay stored, like other HaulBook records). */
  app.delete('/company-documents/:id', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const d = await companyDoc(s.companyId, c.req.param('id'));
    if (d.template) throw new EditorError(409, 'Use "Reset to default" for a template.');
    await sql`update company_documents set "deletedAt" = now() where id = ${d.id}`;
    return c.json({ ok: true });
  }));

  // ---- (c) templates
  app.get('/templates', officeOnly, guard(async (c) => {
    const s = c.get('session');
    return c.json({ templates: await templatesList(s.companyId), docsCli: (await cliStatus()).docsCli });
  }));

  /** The template file: the company's current one, or the default (?default=1, or when it has none). */
  app.get('/templates/:kind/file', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const kind = c.req.param('kind');
    if (!isTemplateKind(kind)) throw new EditorError(404, 'Unknown template');
    const d = await templateRow(s.companyId, kind);
    if (d && d.active && c.req.query('default') !== '1') {
      const f = await versionFile(d.id);
      return new Response(f.bytes, { headers: { 'content-type': DOCX_TYPE, 'content-disposition': `attachment; filename="${TEMPLATES[kind].fileName}"`, 'cache-control': 'no-store' } });
    }
    return new Response(defaultTemplate(kind), { headers: { 'content-type': DOCX_TYPE, 'content-disposition': `attachment; filename="${TEMPLATES[kind].fileName}"`, 'cache-control': 'no-store' } });
  }));

  /** Save a template (.docx from HaulBook Docs): a new version, in use from now on. */
  app.post('/templates/:kind/versions', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const kind = c.req.param('kind');
    if (!isTemplateKind(kind)) throw new EditorError(404, 'Unknown template');
    const { bytes } = await bodyBytes(c);
    if (!looksLikeDocx(bytes)) throw new EditorError(422, 'Save the template as a Word (.docx) file.');
    const problem = templateProblem(bytes);
    if (problem) throw new EditorError(422, problem);
    const d = await templateRow(s.companyId, kind);
    let vid: string;
    if (!d) vid = (await createCompanyDoc(s, { name: TEMPLATES[kind].label, kind: 'form', bytes, fmt: 'docx', template: kind, note: cleanName(c.req.query('note'), '') || undefined })).vid;
    else {
      vid = await addVersion(s, d.id, d.currentVersion + 1, bytes, 'docx', TEMPLATES[kind].fileName, cleanName(c.req.query('note'), '') || undefined);
      await sql`update company_documents set active = true where id = ${d.id}`;
    }
    await activate(s.companyId, kind, vid, s.userId);
    return c.json((await templatesList(s.companyId)).find((t) => t.kind === kind), 201);
  }));

  /** Back to the built-in page. The company's versions are kept (Customize starts from the last one again). */
  app.post('/templates/:kind/reset', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const kind = c.req.param('kind');
    if (!isTemplateKind(kind)) throw new EditorError(404, 'Unknown template');
    const d = await templateRow(s.companyId, kind);
    if (d?.active) {
      await sql`update company_documents set active = false, "updatedAt" = now() where id = ${d.id}`;
      await activate(s.companyId, kind, null, s.userId);
    }
    return c.json((await templatesList(s.companyId)).find((t) => t.kind === kind));
  }));

  /** Preview with a sample load: the page as HaulBook would make it now (template + CLI, or the built-in page). */
  app.post('/templates/:kind/preview', officeOnly, guard(async (c) => {
    const s = c.get('session');
    const kind = c.req.param('kind');
    if (!isTemplateKind(kind)) throw new EditorError(404, 'Unknown template');
    const co = await sampleCompany(s.companyId);
    const d = await templateRow(s.companyId, kind);
    const cli = await cliStatus();
    const sample = SAMPLE_INVOICE(co);
    let pdf: Uint8Array;
    let renderer: 'template' | 'built-in' = 'built-in';
    let note: string | undefined;
    const record = () => (kind === 'invoice' ? invoiceRecord(sample) : kind === 'packet_cover' ? coverRecord(sample) : statementRecord(co, SAMPLE_STATEMENT));
    if (d?.active && cli.docsCli) {
      pdf = await mergeToPdf((await versionFile(d.id)).bytes, record());
      renderer = 'template';
    } else {
      if (d?.active) note = 'Your template is saved, but the server has no HaulBook Docs tool (DOCS_CLI_PATH), so HaulBook still uses the built-in page.';
      if (kind === 'invoice') pdf = await buildPacket({ company: co, broker: sample.broker as any, load: sample.load as any, invoice: sample.invoice, docs: [] });
      else if (kind === 'statement') pdf = await statementPdf(co, SAMPLE_STATEMENT as any, 'en');
      else if (cli.docsCli) { pdf = await mergeToPdf(defaultTemplate('packet_cover'), record()); note = 'This is the default cover. It is only added to packets after you customize it.'; }
      else throw new EditorError(409, 'The built-in packet has no cover page. Customize this template to add one.');
    }
    const key = `${s.companyId}/template-previews/${kind}-${id('p')}.pdf`;
    await putFile(key, pdf, 'application/pdf');
    return c.json({ url: fileUrl(key, 1800), renderer, note });
  }));

  async function templatesList(companyId: string) {
    const cli = await cliStatus();
    const out = [];
    for (const kind of TEMPLATE_KINDS) {
      const d = await templateRow(companyId, kind);
      const doc = d ? await companyDocOut(d, true) : null;
      out.push({ ...TEMPLATES[kind], custom: !!d && d.active, documentId: d?.id, currentVersion: d?.active ? d.currentVersion : undefined, versions: doc?.versions ?? [], renderer: d?.active && cli.docsCli ? 'template' : 'built-in' });
    }
    return out;
  }
}

async function docJson(docId: string) {
  const [d] = await sql`select * from documents where id = ${docId}`;
  return docOut(row(d));
}
