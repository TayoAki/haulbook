// The PDF page viewer: which stored pages are PDFs, and the copied pdf.js folder matches the pinned version.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFJS_DIR, PDFJS_VERSION, canDrawPdf, isPdfPage } from '../src/lib/pdf';

const root = join(import.meta.dir, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

describe('pdf viewer', () => {
  test('the app asks for the pdf.js version that package.json pins', () => {
    // An exact version, not a range: the folder name is part of a link that browsers cache for a year.
    expect(pkg.dependencies['pdfjs-dist']).toBe(PDFJS_VERSION);
    expect(PDFJS_DIR).toBe(`/assets/pdfjs-${PDFJS_VERSION}`);
  });

  test('install and the web build both copy pdf.js into public/', () => {
    expect(pkg.scripts.postinstall).toContain('copy-pdfjs.mjs');
    expect(pkg.scripts['build:web']).toMatch(/^node scripts\/copy-pdfjs\.mjs && expo export/);
    const script = readFileSync(join(root, 'scripts', 'copy-pdfjs.mjs'), 'utf8');
    for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs', 'loader.mjs', 'standard_fonts', 'wasm']) expect(script).toContain(f);
  });

  test('a PDF is known by its flag, its storage key or its link', () => {
    expect(isPdfPage({ uri: 'blob:http://x/1', pdf: true })).toBe(true);
    expect(isPdfPage({ uri: 'https://api.example/v1/files/co%2Frc.pdf?exp=1&sig=2' })).toBe(true);
    expect(isPdfPage({ uri: 'https://api.example/v1/files/abc?exp=1', key: 'co_1/docs/ratecon.PDF' })).toBe(true);
    expect(isPdfPage({ uri: 'https://api.example/v1/files/co%2Fpod.jpg?exp=1&sig=2', key: 'co_1/docs/pod.jpg' })).toBe(false);
    expect(isPdfPage({ uri: 'sample:ratecon' })).toBe(false);
    // "pdf" somewhere else in the link is not a PDF.
    expect(isPdfPage({ uri: 'https://api.example/v1/files/pdf-scans%2Fpage.png?exp=1' })).toBe(false);
  });

  test('pages are only drawn where there is a browser page', () => {
    expect(canDrawPdf()).toBe(false);
  });
});
