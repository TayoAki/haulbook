// HaulBook Docs and HaulBook PDF: API calls (live server only) and helpers shared by the editor screens.
import { Platform } from 'react-native';
import { ApiError, apiBase } from '../api/http';
import type { LoadDocument } from '../types';

export type EditorApp = 'docs' | 'pdf';
export const EDITOR_NAME: Record<EditorApp, string> = { docs: 'HaulBook Docs', pdf: 'HaulBook PDF' };

export interface DocVersion { version: number; source: 'original' | 'edit' | 'combine' | 'packet' | 'restore' | 'upload'; note?: string; createdAt: string; createdByName: string; current: boolean; url?: string }
export interface DocVersions { documentId: string; current: number; editBlocked?: string; versions: DocVersion[] }
export interface CompanyDocVersion { id: string; version: number; fileName: string; size: number; note?: string; createdByName: string; createdAt: string }
export interface CompanyDoc {
  id: string; name: string; kind: string; format: 'docx' | 'pdf'; template?: string; currentVersion: number; updatedAt: string; createdAt: string;
  fileName?: string; size?: number; updatedByName?: string; versions?: CompanyDocVersion[];
}
export interface Starter { key: string; name: string; kind: string; about: string }
export interface TemplateInfo {
  kind: 'invoice' | 'statement' | 'packet_cover'; label: string; about: string; fileName: string; fields: { name: string; about: string }[]; notes: string[];
  custom: boolean; currentVersion?: number; versions: CompanyDocVersion[]; renderer: 'template' | 'built-in';
}

export const KIND_LABELS: Record<string, string> = { letter: 'Letter', agreement: 'Agreement', carrier_packet: 'Carrier packet', form: 'Form', other: 'Other' };

async function req(token: string, method: string, path: string, body?: BodyInit | object, type?: string): Promise<Response> {
  const raw = body instanceof ArrayBuffer || body instanceof Uint8Array || (typeof Blob !== 'undefined' && body instanceof Blob) || (typeof FormData !== 'undefined' && body instanceof FormData);
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body && !raw ? { 'content-type': 'application/json' } : type ? { 'content-type': type } : {}) },
      body: body === undefined ? undefined : raw ? (body as BodyInit) : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Can't reach the HaulBook server. Check your connection.");
  }
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try { msg = (await res.json()).error ?? msg; } catch { /* not JSON */ }
    throw new ApiError(res.status, msg);
  }
  return res;
}
const j = async <T>(p: Promise<Response>) => (await (await p).json()) as T;
const bytes = async (p: Promise<Response>) => (await p).arrayBuffer();

export function editorsApi(token: string) {
  return {
    // (a) load documents
    documentPdf: (id: string) => bytes(req(token, 'GET', `/documents/${id}/pdf`)),
    versions: (id: string) => j<DocVersions>(req(token, 'GET', `/documents/${id}/versions`)),
    saveVersion: (id: string, pdf: ArrayBuffer, note?: string) => j<LoadDocument & { version: number }>(req(token, 'POST', `/documents/${id}/versions${note ? `?note=${encodeURIComponent(note)}` : ''}`, pdf, 'application/pdf')),
    restore: (id: string, version: number) => j<LoadDocument>(req(token, 'POST', `/documents/${id}/versions/${version}/restore`)),
    combine: (loadId: string, documentIds: string[]) => bytes(req(token, 'POST', `/loads/${loadId}/combine`, { documentIds })),
    savePdfDocument: (loadId: string, pdf: ArrayBuffer, o: { type: string; title: string; source: 'combine' | 'packet'; from?: string[] }) =>
      j<LoadDocument>(req(token, 'POST', `/loads/${loadId}/pdf-documents?${new URLSearchParams({ type: o.type, title: o.title, source: o.source, from: (o.from ?? []).join(',') })}`, pdf, 'application/pdf')),
    // (b) company documents
    companyDocs: () => j<{ documents: CompanyDoc[]; starters: Starter[]; kinds: string[] }>(req(token, 'GET', '/company-documents')),
    companyDoc: (id: string) => j<CompanyDoc>(req(token, 'GET', `/company-documents/${id}`)),
    newFromStarter: (starter: string, name?: string) => j<CompanyDoc>(req(token, 'POST', '/company-documents', { starter, name })),
    uploadCompanyDoc: (file: Blob, name: string, kind: string) => j<CompanyDoc>(req(token, 'POST', `/company-documents?${new URLSearchParams({ name, kind })}`, file, 'application/octet-stream')),
    companyDocFile: (id: string, version?: number) => bytes(req(token, 'GET', `/company-documents/${id}/file${version ? `?version=${version}` : ''}`)),
    saveCompanyDoc: (id: string, data: ArrayBuffer) => j<CompanyDoc>(req(token, 'POST', `/company-documents/${id}/versions`, data, 'application/octet-stream')),
    renameCompanyDoc: (id: string, patch: { name?: string; kind?: string }) => j<CompanyDoc>(req(token, 'PATCH', `/company-documents/${id}`, patch)),
    deleteCompanyDoc: async (id: string) => void (await req(token, 'DELETE', `/company-documents/${id}`)),
    // (c) templates
    templates: () => j<{ templates: TemplateInfo[]; docsCli: boolean }>(req(token, 'GET', '/templates')),
    templateFile: (kind: string, useDefault = false) => bytes(req(token, 'GET', `/templates/${kind}/file${useDefault ? '?default=1' : ''}`)),
    saveTemplate: (kind: string, data: ArrayBuffer) => j<TemplateInfo>(req(token, 'POST', `/templates/${kind}/versions`, data, 'application/octet-stream')),
    resetTemplate: (kind: string) => j<TemplateInfo>(req(token, 'POST', `/templates/${kind}/reset`)),
    previewTemplate: (kind: string) => j<{ url: string; renderer: string; note?: string }>(req(token, 'POST', `/templates/${kind}/preview`)),
  };
}

/** Where the editors are served: same origin as the web app (their bridge only talks to a same-origin parent). */
export function editorUrl(app: EditorApp, author?: string, host = true) {
  const q: string[] = [];
  if (host) q.push('host=parent');
  // `embedded` (PDF only) hides links that would leave the app.
  if (app === 'pdf') q.push('embedded');
  if (author?.trim()) q.push(`author=${encodeURIComponent(author.trim().slice(0, 200))}`);
  return `/editors/${app}/${q.length ? `?${q.join('&')}` : ''}`;
}

/** Desktop browsers only: the editors are desktop-class apps (about 70 MB each). */
export function canEditHere(width: number) {
  return Platform.OS === 'web' && width >= 700;
}

/** Web: save bytes as a file download. */
export function download(data: ArrayBuffer | Uint8Array, name: string, type = 'application/octet-stream') {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return false;
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return true;
}

/** Web: pick a local file. Resolves null when cancelled. */
export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return resolve(null);
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

export const extOf = (name: string) => (name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '');
