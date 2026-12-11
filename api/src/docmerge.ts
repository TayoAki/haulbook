// The HaulBook Docs / HaulBook PDF command-line tools, run by the API.
// DOCS_CLI_PATH: mail-merge a .docx template into a PDF (invoice page, packet cover, driver statement).
// PDF_CLI_PATH: combine PDFs (pdf-lib is the fallback). Unset = "not set up" and the built-in pdf-lib output is used.
// Each run: its own temp dir (removed after), args as an array (no shell), a timeout, a minimal environment
// (none of the API's secrets), and size limits on what goes in and comes out.
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const e = (k: string, d = '') => (Bun.env[k] ?? d).trim();

/** Read at call time, so tests in one process can point at a fake. */
// Falls back to bin/<name> installed at build time by scripts/fetch-cli.ts.
const installed = (name: string) => {
  const p = join(import.meta.dir, '..', 'bin', name);
  return existsSync(p) ? p : '';
};
export const cliConfig = () => ({
  docs: e('DOCS_CLI_PATH') || installed('haulbook-docs-cli'),
  pdf: e('PDF_CLI_PATH') || installed('haulbook-pdf-cli'),
  timeoutMs: Number(e('EDITOR_CLI_TIMEOUT_MS', '30000')),
});

export const MAX_TEMPLATE = 5 * 1024 * 1024;
export const MAX_OUTPUT = 25 * 1024 * 1024;

export class CliError extends Error {
  constructor(message: string, public detail?: string) {
    super(message);
  }
}

async function usable(path: string) {
  if (!path) return false;
  try {
    const s = await stat(path);
    return s.isFile() && (s.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** For /health and the Templates screen: is each tool set up? */
export async function cliStatus() {
  const c = cliConfig();
  return { docsCli: await usable(c.docs), pdfCli: await usable(c.pdf) };
}

/** Run a CLI in `cwd` with a timeout. Output streams are capped; the process is killed on timeout. */
async function run(bin: string, args: string[], cwd: string, timeoutMs: number) {
  const proc = Bun.spawn([bin, ...args], {
    cwd,
    // Nothing from the API's environment (database URL, keys): only what a CLI needs to start.
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, LANG: 'C.UTF-8' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A CLI that forks could keep the pipes open after the kill: stop waiting at the timeout either way.
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new CliError(`The ${bin.split('/').pop()} run took longer than ${Math.round(timeoutMs / 1000)} s and was stopped.`));
    }, timeoutMs);
  });
  const cap = async (s: ReadableStream<Uint8Array>) => {
    const chunks: Uint8Array[] = [];
    let n = 0;
    for await (const c of s) { if (n < 64 * 1024) chunks.push(c); n += c.length; }
    return new TextDecoder().decode(Buffer.concat(chunks)).slice(0, 4000);
  };
  const [out, err, code] = await Promise.race([Promise.all([cap(proc.stdout), cap(proc.stderr), proc.exited]), timeout]).finally(() => clearTimeout(timer));
  return { code, out, err };
}

async function withTemp<T>(fn: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'hb-editors-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function readOut(path: string) {
  const s = await stat(path).catch(() => null);
  if (!s) throw new CliError('The tool finished but wrote no PDF.');
  if (s.size > MAX_OUTPUT) throw new CliError('The PDF the tool wrote is too large.');
  const b = new Uint8Array(await readFile(path));
  if (!new TextDecoder('latin1').decode(b.subarray(0, 1024)).includes('%PDF-')) throw new CliError('The tool wrote something that is not a PDF.');
  return b;
}

/**
 * Mail-merge one record into a .docx template and return the PDF (HaulBook Docs CLI: `run --script job.json`).
 * Values are data in the job file, never command-line text.
 */
export async function mergeToPdf(template: Uint8Array, record: Record<string, string>, opts: { cliPath?: string; timeoutMs?: number } = {}) {
  const c = cliConfig();
  const bin = opts.cliPath ?? c.docs;
  if (!(await usable(bin))) throw new CliError('HaulBook Docs command-line tool is not set up (DOCS_CLI_PATH).');
  if (template.length > MAX_TEMPLATE) throw new CliError('The template is over 5 MB.');
  const problem = templateProblem(template);
  if (problem) throw new CliError(problem);
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) if (/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(k)) clean[k] = String(v ?? '').slice(0, 20000);
  return withTemp(async (dir) => {
    await writeFile(join(dir, 'template.docx'), template);
    const job = { file: 'template.docx', commands: [{ command: 'mailings.recipients', params: { rows: [clean] } }, { command: 'mailings.finish', params: {} }], save: ['out.pdf'] };
    await writeFile(join(dir, 'job.json'), JSON.stringify(job));
    const r = await run(bin, ['run', '--script', join(dir, 'job.json')], dir, opts.timeoutMs ?? c.timeoutMs);
    if (r.code !== 0) throw new CliError(`HaulBook Docs could not fill in the template (exit ${r.code}).`, r.err || r.out);
    return readOut(join(dir, 'out.pdf'));
  });
}

/** Combine PDFs with the HaulBook PDF CLI (`combine a.pdf b.pdf --out out.pdf`). */
export async function combineWithCli(files: Uint8Array[], opts: { cliPath?: string; timeoutMs?: number } = {}) {
  const c = cliConfig();
  const bin = opts.cliPath ?? c.pdf;
  if (!(await usable(bin))) throw new CliError('HaulBook PDF command-line tool is not set up (PDF_CLI_PATH).');
  return withTemp(async (dir) => {
    const names = await Promise.all(files.map(async (f, i) => { const n = join(dir, `in-${i + 1}.pdf`); await writeFile(n, f); return n; }));
    const r = await run(bin, ['combine', ...names, '--out', join(dir, 'out.pdf')], dir, opts.timeoutMs ?? c.timeoutMs);
    if (r.code !== 0) throw new CliError(`HaulBook PDF could not combine the files (exit ${r.code}).`, r.err || r.out);
    return readOut(join(dir, 'out.pdf'));
  });
}

// ---------------------------------------------------------------- template safety check

/** The parts of a .docx we look at (document, headers, footers, relationships). Deflate is inflated with a size cap. */
export function docxParts(b: Uint8Array): { name: string; text: string }[] | null {
  try {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let end = b.length - 22;
    while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) return null;
    const count = v.getUint16(end + 10, true);
    let p = v.getUint32(end + 16, true);
    const out: { name: string; text: string }[] = [];
    let total = 0;
    for (let i = 0; i < count; i++) {
      if (v.getUint32(p, true) !== 0x02014b50) return null;
      const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true), nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), lo = v.getUint32(p + 42, true);
      const name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nl));
      p += 46 + nl + xl + cl;
      if (!/^(word\/.*\.xml|word\/_rels\/.*\.rels|_rels\/\.rels|\[Content_Types\]\.xml)$/.test(name)) continue;
      const lnl = v.getUint16(lo + 26, true), lxl = v.getUint16(lo + 28, true);
      const raw = b.subarray(lo + 30 + lnl + lxl, lo + 30 + lnl + lxl + csize);
      const data = method === 0 ? raw : method === 8 ? inflateRawSync(raw, { maxOutputLength: 32 * 1024 * 1024 }) : null;
      if (!data) return null;
      total += data.length;
      if (total > 64 * 1024 * 1024) return null;
      out.push({ name, text: new TextDecoder().decode(data) });
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Templates are filled in on the server, so they may not pull in other files or links:
 * no INCLUDETEXT / INCLUDEPICTURE / LINK / DDE / IMPORT fields, no external relationships, no macros.
 * Returns why not, or null when the template is fine.
 */
export function templateProblem(b: Uint8Array): string | null {
  const parts = docxParts(b);
  if (!parts || !parts.some((x) => x.name === 'word/document.xml')) return 'This is not a Word (.docx) file.';
  for (const x of parts) {
    if (/vbaProject|macroEnabled/i.test(x.name) || (x.name === '[Content_Types].xml' && /macroEnabled|vbaProject/i.test(x.text))) return 'Templates with macros are not allowed.';
    // Plain hyperlinks are fine (nothing is fetched); linked pictures, objects, sub-documents and attached templates are not.
    if (x.name.endsWith('.rels'))
      for (const rel of x.text.match(/<Relationship\b[^>]*>/g) ?? [])
        if (/TargetMode\s*=\s*"External"/i.test(rel) && !/Type\s*=\s*"[^"]*\/hyperlink"/i.test(rel)) return 'Templates may not use linked pictures or files from outside the document (insert pictures instead of linking them).';
    // Field codes live in w:instrText runs or w:fldSimple w:instr attributes.
    const codes = [...x.text.matchAll(/<w:instrText[^>]*>([^<]*)<\/w:instrText>|w:instr="([^"]*)"/g)].map((m) => (m[1] ?? m[2] ?? '').trim().toUpperCase());
    const joined = codes.join(' ');
    if (/\b(INCLUDETEXT|INCLUDEPICTURE|INCLUDE|LINK|DDE|DDEAUTO|IMPORT|DATABASE|HYPERLINK\s+"?FILE:)/.test(joined)) return 'Templates may not include other files (INCLUDETEXT, INCLUDEPICTURE, LINK, DDE or DATABASE fields).';
  }
  return null;
}
