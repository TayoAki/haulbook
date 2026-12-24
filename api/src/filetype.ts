// What an uploaded or stored file really is, decided from its bytes, and how it is safe to serve.
// The type a sender claims (a form field, an email header) is never used: an SVG or HTML page labelled as a photo
// would otherwise be handed back to browsers as a page that can run script.

export type PaperType = 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/** JPEG, PNG, WebP or PDF, from the file's first bytes; null for anything else. */
export function sniffType(b: Uint8Array): PaperType | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && ascii(b, 1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'image/webp';
  // PDF readers accept a little junk before the header, and so do scanners that add it.
  if (ascii(b, 0, Math.min(b.length, 1024)).includes('%PDF-')) return 'application/pdf';
  return null;
}

export const UPLOAD_KINDS = 'Only photos (JPEG, PNG or WebP) and PDFs can be uploaded.';

/** Files the server makes itself that are meant to be downloaded, by what they were stored as. */
const DOWNLOADS = /^(text\/csv|application\/vnd\.openxmlformats-officedocument\.[a-z.]+|application\/zip)\b/i;

/**
 * Response headers for a stored file. Photos and PDFs (by their bytes) open in the browser. A page the server
 * made (the printable route list) opens too, but boxed in: no script, no access to anything. Everything else is a
 * download. Every answer tells the browser not to guess a different type.
 */
export function fileHeaders(key: string, storedType: string, data: Uint8Array): Record<string, string> {
  const base = { 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  const real = sniffType(data);
  if (real) return { ...base, 'content-type': real };
  const boxed = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
  if (/^text\/html\b/i.test(storedType)) return { ...base, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': boxed };
  const name = (key.split('/').pop() ?? 'file').replace(/[^\w.-]+/g, '_') || 'file';
  return {
    ...base,
    'content-type': DOWNLOADS.test(storedType) ? storedType : 'application/octet-stream',
    'content-disposition': `attachment; filename="${name}"`,
    'content-security-policy': boxed,
  };
}
