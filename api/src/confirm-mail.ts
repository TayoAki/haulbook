// The two emails that prove an address (see confirm.ts): the confirmation link for a company that signed itself up,
// and the invitation for an office login a colleague added.
import { makeToken } from './confirm';
import { env } from './env';
import * as mail from './mail';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The confirmation email for a company that signed itself up. HaulBook's own mail: no company allowance is used. */
export async function sendConfirmation(u: { id: string; name: string; email: string }) {
  const link = `${env.publicUrl}/v1/auth/email/confirm?token=${await makeToken(u.id, 'confirm', 24 * 7)}`;
  await mail.send({
    kind: 'confirm', to: [u.email], subject: 'Confirm your email for HaulBook',
    html: `<p>Hi ${esc(u.name)},</p><p><a href="${link}">Confirm this email address</a> to turn on email sending and document reading in HaulBook. The link works for 7 days.</p><p>If you didn't set up HaulBook, ignore this email.</p>`,
  });
}

/** The invitation for an office login a colleague added. Counts against the inviting company's email allowance. */
export async function sendInvitation(u: { id: string; name: string; email: string }, from: { companyId: string; companyName: string; inviterName: string }) {
  const link = `${env.publicUrl}/v1/auth/password/reset?token=${await makeToken(u.id, 'invite', 24 * 7)}`;
  await mail.send({
    kind: 'invite', companyId: from.companyId, to: [u.email], subject: `You were added to ${from.companyName.replace(/[\r\n]+/g, ' ').slice(0, 80)} on HaulBook`,
    html: `<p>Hi ${esc(u.name)},</p><p>${esc(from.inviterName)} added you to ${esc(from.companyName)} on HaulBook.</p><p><a href="${link}">Choose your password</a>, then sign in with this email address. The link works for 7 days.</p><p>If you weren't expecting this, ignore this email.</p>`,
  });
}
