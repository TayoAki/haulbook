// Company templates at render time: which version applies to a document, and filling it in with the HaulBook Docs CLI.
// Anything that goes wrong here falls back to the built-in pdf-lib page (and is logged), so a bad template or a missing
// CLI never stops an invoice or a statement from going out.
import { sql } from './db';
import { CliError, cliStatus, mergeToPdf } from './docmerge';
import { getFile } from './storage';
import { coverRecord, invoiceRecord, statementRecord, type InvoiceData, type TemplateKind } from './templates';
import type { Statement } from './settlements';

/** The template version in use for `kind` at time `at` (null = built-in). */
export async function templateVersionAt(companyId: string, kind: TemplateKind, at: Date): Promise<string | null> {
  const [a] = await sql`select "versionId" from template_activations where "companyId" = ${companyId} and kind = ${kind} and at <= ${at.toISOString()} order by at desc, id desc limit 1`;
  return a?.versionId ?? null;
}

export async function versionBytes(versionId: string) {
  const [v] = await sql`select key from company_document_versions where id = ${versionId}`;
  if (!v) return null;
  return (await getFile(v.key))?.data ?? null;
}

async function fill(companyId: string, kind: TemplateKind, at: Date, record: () => Record<string, string>) {
  const versionId = await templateVersionAt(companyId, kind, at);
  if (!versionId) return null;
  if (!(await cliStatus()).docsCli) {
    console.warn(`templates: ${kind} template for ${companyId} not used, DOCS_CLI_PATH is not set up`);
    return null;
  }
  const bytes = await versionBytes(versionId);
  if (!bytes) return null;
  try {
    return await mergeToPdf(bytes, record());
  } catch (e) {
    console.error(`templates: ${kind} template for ${companyId} failed, using the built-in page`, e instanceof CliError ? `${e.message} ${e.detail ?? ''}` : e);
    return null;
  }
}

/** When was this invoice's paperwork fixed? Drafts follow the current template; sent/exported invoices keep theirs. */
export function invoiceTime(inv: { status?: string; sentAt?: string; exportedAt?: string; createdAt?: string }) {
  if (!inv.status || inv.status === 'draft') return new Date();
  return new Date(inv.sentAt ?? inv.exportedAt ?? inv.createdAt ?? Date.now());
}

/** Invoice page and cover page from the company's templates (each undefined = built-in). */
export async function packetPages(companyId: string, data: InvoiceData, at: Date) {
  const [invoicePdf, coverPdf] = await Promise.all([
    fill(companyId, 'invoice', at, () => invoiceRecord(data)),
    fill(companyId, 'packet_cover', at, () => coverRecord(data)),
  ]);
  return { invoicePdf: invoicePdf ?? undefined, coverPdf: coverPdf ?? undefined };
}

/** The English driver statement from the company's template, or null for the built-in one. Approved/paid statements keep the template of their approval. */
export async function statementFromTemplate(companyId: string, company: { name: string; mcNumber: string }, s: Statement) {
  const at = s.status === 'draft' || !s.approvedAt ? new Date() : new Date(s.approvedAt);
  return fill(companyId, 'statement', at, () => statementRecord(company, s));
}
