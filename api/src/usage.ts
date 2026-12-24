// Daily caps on the work HaulBook pays partners for, per company: AI document reads and outgoing email.
// One place decides the cap and counts the use, so a runaway script, a stolen login or a throwaway account can
// spend at most one day's allowance. Numbers come from the environment (CAP_*), with the defaults below.
import { sql } from './db';
import { env } from './env';
import { CONFIRM_FIRST, emailConfirmed } from './confirm';

export type Metered = 'ai' | 'email';

const WHAT: Record<Metered, string> = { ai: 'document reads', email: 'emails' };

/** Metered work that may not be done right now. The message is written for the office and shown as it is. */
export class UsageStop extends Error {
  readonly status: 403 | 429 = 429;
}

/** The company signed itself up and has not confirmed its email yet (confirm.ts). */
export class EmailNotConfirmed extends UsageStop {
  override readonly status = 403;
  constructor() { super(CONFIRM_FIRST); }
}

/** Today's allowance is used up. */
export class UsageLimit extends UsageStop {
  constructor(readonly kind: Metered, readonly limit: number) {
    super(limit > 0
      ? `Today's limit of ${limit} ${WHAT[kind]} is used up. ${kind === 'ai' ? 'Fill in the details by hand, or try' : 'Try'} again tomorrow. To raise the limit, contact HaulBook support.`
      : kind === 'email' ? "The demo company doesn't send email." : 'Document reading is not available for this company.');
  }
}

const DEMO = 'co_demo';
const DAY = 864e5;

/**
 * Today's cap. AI reads: a small number for the demo, a trial allowance, more for a paying company.
 * Email: none from the demo, a lower number in a company's first 30 days, more after.
 */
export async function capFor(companyId: string, kind: Metered): Promise<number> {
  if (companyId === DEMO) return kind === 'ai' ? env.caps.aiDemo : 0;
  const [r] = await sql`select c."createdAt", p.status from companies c left join company_plans p on p."companyId" = c.id where c.id = ${companyId}`;
  if (!r) return 0;
  if (kind === 'ai') return ['active', 'past_due'].includes(r.status) ? env.caps.aiPaid : env.caps.aiTrial;
  return Date.now() - new Date(r.createdAt).getTime() >= 30 * DAY ? env.caps.email : env.caps.emailNew;
}

/**
 * Take `n` from today's allowance before doing the work. Throws a UsageStop when it may not be done: the company
 * has not confirmed its email, or the work does not fit in what is left today (nothing is taken then).
 * The count is raised in one statement, so requests sent at the same moment cannot all slip under the cap.
 */
export async function spend(companyId: string, kind: Metered, n = 1): Promise<void> {
  if (!(await emailConfirmed(companyId))) throw new EmailNotConfirmed();
  const cap = await capFor(companyId, kind);
  if (cap <= 0) throw new UsageLimit(kind, 0);
  const [r] = await sql`insert into usage_daily ("companyId", day, kind, n) values (${companyId}, current_date, ${kind}, ${n})
    on conflict ("companyId", day, kind) do update set n = usage_daily.n + ${n} returning n`;
  if (Number(r.n) > cap) {
    await refund(companyId, kind, n);
    throw new UsageLimit(kind, cap);
  }
}

/** Like spend, for work nobody is waiting on: false when today's allowance is used up. */
export async function trySpend(companyId: string, kind: Metered, n = 1): Promise<boolean> {
  try {
    await spend(companyId, kind, n);
    return true;
  } catch (e) {
    if (e instanceof UsageStop) return false;
    throw e;
  }
}

/** Give back what was taken when the work turned out to cost nothing (a rate con read from its own text, say). */
export async function refund(companyId: string, kind: Metered, n = 1): Promise<void> {
  await sql`update usage_daily set n = greatest(0, n - ${n}) where "companyId" = ${companyId} and day = current_date and kind = ${kind}`;
}

/** Today's use and cap, for Settings and support. */
export async function today(companyId: string) {
  const used = await sql`select kind, n from usage_daily where "companyId" = ${companyId} and day = current_date`;
  const n = (k: Metered) => Number(used.find((u: any) => u.kind === k)?.n ?? 0);
  return { ai: { used: n('ai'), limit: await capFor(companyId, 'ai') }, email: { used: n('email'), limit: await capFor(companyId, 'email') } };
}
