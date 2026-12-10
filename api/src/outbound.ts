import { Client } from 'basic-ftp';
import { Readable } from 'node:stream';
import { env, has } from './env';

// ---------------------------------------------------------------- email (Resend)

export interface Attachment { filename: string; content: Uint8Array }

export async function sendEmail(to: string[], subject: string, html: string, attachments: Attachment[] = []) {
  if (!has.email()) throw new Error('Email is not configured (set RESEND_API_KEY and EMAIL_FROM).');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.resendKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: env.emailFrom,
      to,
      subject,
      html,
      attachments: attachments.map((a) => ({ filename: a.filename, content: Buffer.from(a.content).toString('base64') })),
    }),
  });
  if (!res.ok) throw new Error(`Email failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as { id: string };
}

// ---------------------------------------------------------------- FTP (RTS and other factors that take batches by FTP)

export interface FtpConfig { host: string; user: string; password: string; folder?: string; secure?: boolean }

/** Uploads each packet PDF plus a CSV schedule of the batch. Confirm the file naming RTS expects with your rep. */
export async function uploadBatch(cfg: FtpConfig, files: Attachment[]) {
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

// ---------------------------------------------------------------- Expo push notifications

export async function pushToDevices(messages: { to: string; title: string; body: string; data?: Record<string, unknown> }[]) {
  const valid = messages.filter((m) => m.to?.startsWith('ExponentPushToken'));
  if (!valid.length) return;
  try {
    await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(valid.map((m) => ({ ...m, sound: 'default' }))),
    });
  } catch {
    // Notifications are best effort.
  }
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
