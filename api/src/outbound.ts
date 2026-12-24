import { Client } from 'basic-ftp';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { env } from './env';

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
/** "host" or "host:port", with an ftp:// prefix allowed. IPv6 addresses go in brackets: [2001:db8::1]:21. */
function hostAndPort(raw: string): { host: string; port: number } {
  const t = raw.trim().replace(/^s?ftps?:\/\//i, '').replace(/\/.*$/, '');
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(t) ?? /^([^:]+)(?::(\d+))?$/.exec(t);
  return m ? { host: m[1].toLowerCase(), port: m[2] ? Number(m[2]) : 21 } : { host: t.toLowerCase(), port: 21 };
}

/** The eight 16-bit groups of an IPv6 address, however it is written (long form, leading zeros, an IPv4 tail), or null. */
function ipv6Groups(ip: string): number[] | null {
  let t = ip.toLowerCase();
  const tail = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(t);
  if (tail) {
    const o = tail.slice(2).map(Number);
    if (o.some((n) => n > 255)) return null;
    t = `${tail[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = t.split('::');
  if (halves.length > 2) return null;
  const part = (x: string) => (x ? x.split(':') : []);
  const head = part(halves[0]), rest = halves.length === 2 ? part(halves[1]) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  return all.every((g) => /^[0-9a-f]{1,4}$/.test(g)) ? all.map((g) => parseInt(g, 16)) : null;
}

/**
 * An address on this machine, a private network or another range that is not the public internet. The address is
 * read as numbers, not as text: ::1 can also be written 0:0:0:0:0:0:0:1, and both must get the same answer.
 * Anything that cannot be read counts as private.
 */
export function privateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    if (!/^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(ip)) return true;
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (v === 6) {
    // A zone (fe80::1%eth0) only goes with a link-local address.
    const g = ip.includes('%') ? null : ipv6Groups(ip);
    if (!g) return true;
    // An IPv4 address written inside IPv6 (::ffff:10.0.0.1) is judged as that IPv4 address.
    if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return privateAddress(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
    // Public IPv6 is the range 2000::/3. Left out of it: the two ranges that carry an IPv4 address inside
    // (Teredo 2001:0::/32, 6to4 2002::/16) and the range kept for examples (2001:db8::/32).
    const global = (g[0] & 0xe000) === 0x2000;
    return !global || g[0] === 0x2002 || (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8));
  }
  return true; // not an address at all
}

const NOT_PUBLIC = 'The FTP host must be a public server on the internet, not a private or local address.';
const allowedHost = (host: string) => env.ftpAllowedHosts.includes(host);

/**
 * Is this FTP host one HaulBook may connect to? The server sits inside a private network; a host of "localhost",
 * 10.0.0.5 or something.internal would point its connection at machines only it can reach. Checked when the
 * details are saved (the name alone) and again on every send (what the name resolves to at that moment).
 */
export function ftpHostProblem(rawHost: string): string | null {
  const { host, port } = hostAndPort(rawHost);
  if (!host || !(port >= 1 && port <= 65535)) return 'Enter the FTP host as a server name, like ftp.yourfactor.com, or name:port.';
  if (allowedHost(host)) return null;
  if (isIP(host)) return privateAddress(host) ? NOT_PUBLIC : null;
  if (/(^|\.)(localhost|local|internal|lan|home|intranet|corp)$/.test(host)) return NOT_PUBLIC;
  // A server name ends in a part that starts with a letter (.com). 127.1 and 0x7f.0.0.1 are addresses in disguise.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host) || !/\.[a-z][a-z0-9-]*$/.test(host)) return 'Enter the FTP host as a server name, like ftp.yourfactor.com, or name:port.';
  return null;
}

/** What went wrong with an FTP send, in words that are safe to show: never the server's own text or an address. */
export class FtpProblem extends Error {}

/** The address to connect to: the host's own (when it is one) or what its name resolves to, and never a private one. */
async function publicAddress(host: string): Promise<string> {
  if (allowedHost(host) || isIP(host)) return host;
  let found: { address: string }[];
  try {
    found = await lookup(host, { all: true });
  } catch (e) {
    throw new FtpProblem('Could not find the FTP server. Check the host in Settings.', { cause: e });
  }
  if (!found.length) throw new FtpProblem('Could not find the FTP server. Check the host in Settings.');
  if (found.some((f) => privateAddress(f.address))) throw new FtpProblem(NOT_PUBLIC);
  return found[0].address;
}

function ftpFailure(e: unknown): string {
  const code = (e as { code?: unknown })?.code;
  if (code === 530 || code === 331 || code === 332) return 'The FTP server refused the user name or password. Check them in Settings.';
  if (typeof code === 'number') return 'The FTP server did not accept the files. Check the folder in Settings, or ask your factor.';
  return 'Could not connect to the FTP server. Check the host in Settings, or try again in a few minutes.';
}

export async function uploadBatch(cfg: FtpConfig, files: Attachment[]) {
  // The last step before the FTP library: see ftpConfigProblem and ftpHostProblem.
  const problem = ftpConfigProblem(cfg) ?? ftpHostProblem(cfg.host);
  if (problem) throw new FtpProblem(problem);
  const { host, port } = hostAndPort(cfg.host);
  // Connect to the address that was just checked, not to whatever the name resolves to a moment later.
  const address = await publicAddress(host);
  const client = new Client(30_000);
  try {
    // With TLS, the certificate is still checked against the server's name.
    const secureOptions = cfg.secure && !isIP(host) ? { host, servername: host } : undefined;
    await client.access({ host: address, port, user: cfg.user, password: cfg.password, secure: cfg.secure ?? false, secureOptions });
    if (cfg.folder) await client.ensureDir(cfg.folder);
    for (const f of files) await client.uploadFrom(Readable.from(Buffer.from(f.content)), f.filename);
  } catch (e) {
    // The library's own message can carry the server's banner or an address: keep it for the log only.
    console.error('FTP send failed:', e);
    throw new FtpProblem(ftpFailure(e), { cause: e });
  } finally {
    client.close();
  }
}

// Expo push notifications: see push.ts.

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
