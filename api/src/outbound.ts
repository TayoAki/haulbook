import { Client } from 'basic-ftp';
import { Readable } from 'node:stream';

// ---------------------------------------------------------------- email (Resend): see mail.ts

export type { Attachment } from './mail';
import type { Attachment } from './mail';

// ---------------------------------------------------------------- FTP (RTS and other factors that take batches by FTP)

export interface FtpConfig { host: string; user: string; password: string; folder?: string; secure?: boolean }

const FTP_FIELDS = [['host', 'host'], ['user', 'user name'], ['password', 'password'], ['folder', 'folder']] as const;
/** Line breaks, tabs, NUL and the other control characters (U+0000 to U+001F, and U+007F). */
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * What is wrong with these FTP details, in words for the office, or null when they can be used.
 *
 * An FTP command ends at a line break, so a line break (or another control character) inside the host, user, password
 * or folder would cut a command short or start a second one. The FTP library refuses such a command by throwing inside
 * a network callback, where no caller can catch it: one saved password with a line break ended the server process for
 * every customer. So nothing with a control character may reach the library. This is checked when the details are
 * saved (routes.ts) and again before every upload (uploadBatch), because a saved row can be older than the check.
 */
export function ftpConfigProblem(cfg: unknown): string | null {
  const c = (cfg && typeof cfg === 'object' ? cfg : {}) as Record<string, unknown>;
  for (const [key, label] of FTP_FIELDS) {
    const v = c[key];
    if (v === undefined || v === null || v === '') {
      if (key === 'folder') continue;
      return 'Host, user and password are required.';
    }
    if (typeof v !== 'string') return `The FTP ${label} must be text.`;
    if (CONTROL.test(v)) return `The FTP ${label} has a line break or other hidden character in it. Enter it again without one.`;
  }
  return null;
}

/** Uploads each packet PDF plus a CSV schedule of the batch. Confirm the file naming RTS expects with your rep. */
export async function uploadBatch(cfg: FtpConfig, files: Attachment[]) {
  // The last step before the FTP library: see ftpConfigProblem.
  const problem = ftpConfigProblem(cfg);
  if (problem) throw new Error(problem);
  const client = new Client(30_000);
  try {
    // Accept "host" or "host:port".
    const [host, port] = cfg.host.replace(/^s?ftps?:\/\//, '').split(':');
    await client.access({ host, port: port ? Number(port) : 21, user: cfg.user, password: cfg.password, secure: cfg.secure ?? false });
    if (cfg.folder) await client.ensureDir(cfg.folder);
    for (const f of files) await client.uploadFrom(Readable.from(Buffer.from(f.content)), f.filename);
  } finally {
    client.close();
  }
}

// Expo push notifications: see push.ts.

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
