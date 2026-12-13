// Store readiness: company deletion from inside the app (App Review 5.1.1(v)), the privacy policy page,
// and the minimum app version the API still supports.
import type { Hono } from 'hono';
import type { Env } from './auth';
import { sql } from './db';
import { DEMO_CO } from './demo';
import { env } from './env';
import { PRIVACY_HTML } from '../legal/privacy';

/** Days between the request and the data purge (time to undo a mistake, and for the purge job to run). */
const PURGE_AFTER_DAYS = 30;

/** What /health adds for the app: the version gate and where to send people to update. */
export const versionInfo = () => ({
  minAppVersion: env.minAppVersion || null,
  storeUrls: { ios: env.iosStoreUrl || null, android: env.androidStoreUrl || null },
});

/** The company's owner: its first office login. */
export async function ownerOf(companyId: string) {
  const [u] = await sql`select id from users where "companyId" = ${companyId} and role = 'office' order by "createdAt", id limit 1`;
  return u?.id as string | undefined;
}

export function publicAccountRoutes(api: Hono<Env>) {
  /** Privacy policy (App Store Connect and Play Data safety need a URL). Text lives in api/legal/privacy.ts. */
  api.get('/privacy', (c) => (env.privacyPolicyUrl ? c.redirect(env.privacyPolicyUrl) : c.html(PRIVACY_HTML)));
}

export function accountRoutes(app: Hono<Env>) {
  app.get('/me/company/deletion', async (c) => {
    const s = c.get('session');
    const owner = (await ownerOf(s.companyId)) === s.userId;
    return c.json({ canDelete: s.role === 'office' && owner && s.companyId !== DEMO_CO });
  });

  /**
   * The owner deletes the company: every login stops at once, phones stop getting pushes, and the data purge is
   * queued (company_deletions). Confirm by typing the company name.
   */
  app.post('/me/company/delete', async (c) => {
    const s = c.get('session');
    if (s.role !== 'office' || (await ownerOf(s.companyId)) !== s.userId) return c.json({ error: 'Only the company owner can delete the company.' }, 403);
    if (s.companyId === DEMO_CO) return c.json({ error: 'The demo company cannot be deleted.' }, 403);
    const b = await c.req.json<{ confirm?: string }>().catch(() => ({}) as { confirm?: string });
    const [co] = await sql`select name from companies where id = ${s.companyId}`;
    const norm = (x: string) => x.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!co || norm(b.confirm ?? '') !== norm(co.name)) return c.json({ error: 'Type the company name exactly to confirm.' }, 422);
    await sql.begin(async (tx) => {
      await tx`update users set active = false where "companyId" = ${s.companyId}`;
      await tx`delete from push_devices where "companyId" = ${s.companyId}`;
      await tx`update companies set "deletionRequestedAt" = now() where id = ${s.companyId}`;
      await tx`insert into company_deletions ("companyId", "requestedBy", "purgeAfter")
        values (${s.companyId}, ${s.userId}, now() + make_interval(days => ${PURGE_AFTER_DAYS}))
        on conflict ("companyId") do update set "requestedBy" = excluded."requestedBy", "requestedAt" = now(), "purgeAfter" = excluded."purgeAfter", status = 'queued'`;
    });
    console.log(`COMPANY DELETION requested: company ${s.companyId} by ${s.userId}. Logins turned off; purge queued for ${PURGE_AFTER_DAYS} days from now.`);
    return c.json({ ok: true, purgeAfterDays: PURGE_AFTER_DAYS });
  });
}
