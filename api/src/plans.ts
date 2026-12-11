import catalogFile from '../pricing/catalog.json';
import { id, json, row, rows, sql } from './db';
import { env } from './env';

/**
 * Plans and pricing: one module. Everything about prices, limits and features lives in the pricing catalog
 * (pricing/catalog.json, versioned in the database). The rest of the API only asks:
 *   planFor(companyId)          what the company has, what it uses, any notices
 *   allows(companyId, feature)  may it use this feature
 *   checkLimit(companyId, kind) may it add one more office seat / driver / load
 * Changing pricing = a new catalog version. Each company stays on the catalog version it signed up on
 * (grandfathered) until it's moved. Per-company overrides cover deals and Enterprise.
 */

export type LimitKind = 'officeSeats' | 'drivers' | 'loadsPerMonth';
type Allowance = { included: number | null; extraCents?: number | null; overageCents?: number | null };
export interface CatalogPlan {
  key: string;
  name: string;
  tagline?: string;
  public: boolean;
  contactSales?: boolean;
  monthlyCents: number;
  annualCents?: number;
  officeSeats: Allowance;
  drivers: Allowance;
  loadsPerMonth: Allowance;
  features: string[];
}
export interface Catalog {
  version: string;
  note?: string;
  currency: string;
  trial: { days: number; plan: string };
  annualMonthsCharged: number;
  costModel: { perLoadCents: number; hostingPerFleetCents: number; stripePercent: number; stripeFixedCents: number; targetMarginPercent: number };
  features: Record<string, { label: string; status: 'live' | 'coming' }>;
  plans: CatalogPlan[];
}
export type PlanStatus = 'trialing' | 'active' | 'past_due' | 'canceled' | 'expired' | 'comped';

export class PlanError extends Error {
  constructor(public status: number, message: string, public detail: Record<string, unknown> = {}) {
    super(message);
  }
}

// ---------------------------------------------------------------- catalog

/** Checks a catalog before it's stored, so a typo can't break billing. Returns problems (empty = fine). */
export function validateCatalog(c: any): string[] {
  const bad: string[] = [];
  if (!c || typeof c !== 'object') return ['Catalog must be an object'];
  if (!c.version) bad.push('version is required');
  if (!Array.isArray(c.plans) || !c.plans.length) bad.push('plans must be a non-empty list');
  if (!c.trial?.plan || !(c.trial?.days >= 0)) bad.push('trial.plan and trial.days are required');
  const keys = new Set<string>();
  for (const p of c.plans ?? []) {
    if (!/^[a-z][a-z0-9_]*$/.test(p.key ?? '')) bad.push(`plan key "${p.key}" must be lowercase letters, digits or _`);
    if (keys.has(p.key)) bad.push(`plan key "${p.key}" is listed twice`);
    keys.add(p.key);
    if (!Number.isInteger(p.monthlyCents) || p.monthlyCents < 0) bad.push(`${p.key}: monthlyCents must be a whole number of cents`);
    for (const k of ['officeSeats', 'drivers', 'loadsPerMonth'] as const) {
      const a = p[k];
      if (!a || !('included' in a)) bad.push(`${p.key}: ${k}.included is required (null = unlimited)`);
      else if (a.included !== null && !(Number.isInteger(a.included) && a.included >= 0)) bad.push(`${p.key}: ${k}.included must be a whole number or null`);
    }
    for (const f of p.features ?? []) if (!c.features?.[f]) bad.push(`${p.key}: feature "${f}" is not in the features list`);
  }
  if (c.plans && c.trial?.plan && !keys.has(c.trial.plan)) bad.push(`trial.plan "${c.trial.plan}" is not a plan`);
  return bad;
}

let cache: { latest: number; byVersion: Map<number, Catalog> } | null = null;

/** Store the bundled catalog file as a new version if its "version" isn't stored yet. Runs on boot. */
export async function ensureCatalog() {
  const problems = validateCatalog(catalogFile);
  if (problems.length) throw new Error(`pricing/catalog.json is invalid: ${problems.join('; ')}`);
  const [have] = await sql`select id from pricing_catalogs where label = ${(catalogFile as Catalog).version}`;
  if (!have) await sql`insert into pricing_catalogs (label, data, note) values (${(catalogFile as Catalog).version}, ${json(catalogFile)}::jsonb, 'from pricing/catalog.json')`;
  cache = null;
  // Companies from before pricing existed (pilots) are comped on Pro. The demo company always is.
  const { id: catalogId } = await latestCatalog();
  await sql`insert into company_plans ("companyId", "planKey", "catalogId", status)
    select c.id, 'pro', ${catalogId}, 'comped' from companies c
    where not exists (select 1 from company_plans p where p."companyId" = c.id)
      and (c.id = 'co_demo' or c."createdAt" < (select min("createdAt") from pricing_catalogs))`;
}

async function catalogs() {
  if (cache) return cache;
  const all = rows<any>(await sql`select id, data from pricing_catalogs order by id`);
  const byVersion = new Map<number, Catalog>(all.map((r) => [Number(r.id), (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as Catalog]));
  cache = { latest: Math.max(...byVersion.keys()), byVersion };
  return cache;
}

export async function latestCatalog() {
  const c = await catalogs();
  return { id: c.latest, catalog: c.byVersion.get(c.latest)! };
}

/** Add a new catalog version (admin). Existing companies keep theirs. */
export async function addCatalog(data: unknown, note = '') {
  const problems = validateCatalog(data);
  if (problems.length) throw new PlanError(422, `Catalog has problems: ${problems.join('; ')}`, { problems });
  const [r] = await sql`insert into pricing_catalogs (label, data, note) values (${(data as Catalog).version}, ${json(data)}::jsonb, ${note || null}) returning id`;
  cache = null;
  return Number(r.id);
}

// ---------------------------------------------------------------- the company's plan

interface CompanyPlanRow {
  companyId: string;
  planKey: string;
  catalogId: number;
  status: PlanStatus;
  interval: 'month' | 'year';
  trialEndsAt: string | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  overrides: Partial<CatalogPlan> & { addFeatures?: string[]; removeFeatures?: string[] };
}

/** Every new company starts a trial on the catalog's trial plan. */
export async function startTrial(companyId: string) {
  const { id: catalogId, catalog } = await latestCatalog();
  const ends = new Date(Date.now() + catalog.trial.days * 864e5).toISOString();
  await sql`insert into company_plans ("companyId", "planKey", "catalogId", status, "trialEndsAt") values (${companyId}, ${catalog.trial.plan}, ${catalogId}, 'trialing', ${ends})
    on conflict ("companyId") do nothing`;
}

async function planRow(companyId: string): Promise<CompanyPlanRow> {
  let [r] = await sql`select * from company_plans where "companyId" = ${companyId}`;
  if (!r) {
    await startTrial(companyId);
    [r] = await sql`select * from company_plans where "companyId" = ${companyId}`;
  }
  const x = row<any>(r);
  return { ...x, catalogId: Number(x.catalogId), overrides: (typeof x.overrides === 'string' ? JSON.parse(x.overrides) : x.overrides) ?? {} };
}

/** The plan as it applies to this company: the catalog plan with any per-company overrides on top. */
function effectivePlan(cat: Catalog, r: CompanyPlanRow): CatalogPlan {
  const base = cat.plans.find((p) => p.key === r.planKey) ?? cat.plans.find((p) => p.key === cat.trial.plan)!;
  const o = r.overrides ?? {};
  const features = new Set([...(o.features ?? base.features), ...(o.addFeatures ?? [])]);
  for (const f of o.removeFeatures ?? []) features.delete(f);
  return {
    ...base,
    ...(o.monthlyCents !== undefined ? { monthlyCents: o.monthlyCents } : {}),
    officeSeats: { ...base.officeSeats, ...(o.officeSeats ?? {}) },
    drivers: { ...base.drivers, ...(o.drivers ?? {}) },
    loadsPerMonth: { ...base.loadsPerMonth, ...(o.loadsPerMonth ?? {}) },
    features: [...features],
  };
}

function effectiveStatus(r: CompanyPlanRow): PlanStatus {
  if (r.status === 'trialing' && !r.stripeSubscriptionId && r.trialEndsAt && Date.parse(r.trialEndsAt) < Date.now()) return 'expired';
  return r.status;
}

async function usage(companyId: string) {
  const [co] = await sql`select settings from companies where id = ${companyId}`;
  const tz = (typeof co?.settings === 'string' ? JSON.parse(co.settings) : co?.settings)?.timeZone || 'America/Chicago';
  const [u] = await sql`select
      (select count(*) from users where "companyId" = ${companyId} and role = 'office' and active) as "officeSeats",
      (select count(*) from users where "companyId" = ${companyId} and role = 'driver' and active) as drivers,
      (select count(*) from loads where "companyId" = ${companyId}
         and "createdAt" >= (date_trunc('month', now() at time zone ${tz}) at time zone ${tz})) as "loadsPerMonth"`;
  return { officeSeats: Number(u.officeSeats), drivers: Number(u.drivers), loadsPerMonth: Number(u.loadsPerMonth) };
}

const extraOf = (a: Allowance, used: number) => (a.included === null ? 0 : Math.max(0, used - a.included));

/** Monthly price for this company as it stands: base + extra seats and drivers (annual shown per month). */
export function priceFor(p: CatalogPlan, used: { officeSeats: number; drivers: number }, interval: 'month' | 'year', cat: Catalog) {
  const months = interval === 'year' ? cat.annualMonthsCharged : 12;
  const monthly =
    p.monthlyCents +
    extraOf(p.officeSeats, used.officeSeats) * (p.officeSeats.extraCents ?? 0) +
    extraOf(p.drivers, used.drivers) * (p.drivers.extraCents ?? 0);
  return { perMonthCents: Math.round((monthly * months) / 12), perIntervalCents: interval === 'year' ? monthly * months : monthly };
}

export async function planFor(companyId: string) {
  const r = await planRow(companyId);
  const cats = await catalogs();
  const cat = cats.byVersion.get(r.catalogId) ?? cats.byVersion.get(cats.latest)!;
  const plan = effectivePlan(cat, r);
  const status = effectiveStatus(r);
  const used = await usage(companyId);
  const notices: { kind: string; text: string }[] = [];
  const cap = plan.loadsPerMonth.included;
  if (cap !== null && used.loadsPerMonth >= cap)
    notices.push({ kind: 'loads', text: `${used.loadsPerMonth} of ${cap} loads this month.${plan.loadsPerMonth.overageCents ? ` Extra loads are $${(plan.loadsPerMonth.overageCents / 100).toFixed(2)} each.` : ''} Upgrade for more.` });
  else if (cap !== null && used.loadsPerMonth >= cap * 0.8) notices.push({ kind: 'loads', text: `${used.loadsPerMonth} of ${cap} loads used this month.` });
  if (status === 'trialing' && r.trialEndsAt) {
    const days = Math.ceil((Date.parse(r.trialEndsAt) - Date.now()) / 864e5);
    if (days <= 7) notices.push({ kind: 'trial', text: `Your trial ends in ${days} day${days === 1 ? '' : 's'}. Choose a plan in Settings.` });
  }
  if (status === 'expired') notices.push({ kind: 'trial', text: 'Your trial has ended. Choose a plan in Settings to keep booking and billing.' });
  if (status === 'past_due') notices.push({ kind: 'payment', text: 'Your last HaulBook payment failed. Update your payment method in Settings.' });
  return {
    key: plan.key,
    name: plan.name,
    status,
    interval: r.interval,
    catalogId: r.catalogId,
    latestCatalogId: cats.latest,
    trialEndsAt: r.trialEndsAt,
    currentPeriodEnd: r.currentPeriodEnd,
    cancelAtPeriodEnd: r.cancelAtPeriodEnd,
    subscribed: !!r.stripeSubscriptionId,
    limits: { officeSeats: plan.officeSeats, drivers: plan.drivers, loadsPerMonth: plan.loadsPerMonth },
    usage: used,
    features: plan.features,
    price: priceFor(plan, used, r.interval, cat),
    enforce: env.billingEnforce,
    notices,
  };
}
export type PlanView = Awaited<ReturnType<typeof planFor>>;

/** Can the office still write? Trials that ran out and canceled plans become read-only (drivers are never blocked). */
export async function canWrite(companyId: string) {
  if (!env.billingEnforce) return true;
  const s = effectiveStatus(await planRow(companyId));
  return !['expired', 'canceled'].includes(s);
}

export async function allows(companyId: string, feature: string) {
  const r = await planRow(companyId);
  const cats = await catalogs();
  const cat = cats.byVersion.get(r.catalogId) ?? cats.byVersion.get(cats.latest)!;
  return effectivePlan(cat, r).features.includes(feature);
}

/** Throws a friendly 402 when the plan doesn't include a feature (only while BILLING_ENFORCE is on). */
export async function requireFeature(companyId: string, feature: string) {
  if (!env.billingEnforce || (await allows(companyId, feature))) return;
  const { catalog } = await latestCatalog();
  const label = catalog.features[feature]?.label ?? feature;
  const on = catalog.plans.filter((p) => p.public && !p.contactSales && p.features.includes(feature)).map((p) => p.name);
  throw new PlanError(402, `${label} isn't on your plan.${on.length ? ` It's on ${on.join(' and ')}.` : ''} Upgrade in Settings → Plan.`, { upgrade: true, feature });
}

/**
 * Check before adding one more office seat, driver or load.
 *  - seats and drivers past the included count: allowed only if the plan sells extras, and only after the
 *    office confirms the extra charge (confirmed = true) when a paid subscription will be charged;
 *  - loads: never blocked (notices only), extra loads are billed at month end if the plan has an overage price.
 */
export async function checkLimit(companyId: string, kind: LimitKind, confirmed = false) {
  if (!env.billingEnforce || kind === 'loadsPerMonth') return;
  const p = await planFor(companyId);
  if (p.status === 'comped') return;
  const a = p.limits[kind];
  const used = p.usage[kind];
  if (a.included === null || used + 1 <= a.included) return;
  const noun = kind === 'drivers' ? 'drivers' : 'office seats';
  if (a.extraCents === null || a.extraCents === undefined)
    throw new PlanError(402, `Your ${p.name} plan includes ${a.included} ${noun}. Upgrade in Settings → Plan, or turn one off first.`, { upgrade: true, limit: kind });
  if (p.subscribed && !confirmed)
    throw new PlanError(402, `This adds an extra ${noun === 'drivers' ? 'driver' : 'office seat'} at $${(a.extraCents / 100).toFixed(2)} a month.`, { confirm: true, limit: kind, extraCents: a.extraCents });
}

// ---------------------------------------------------------------- admin and Stripe-facing updates

export async function setCompanyPlan(
  companyId: string,
  patch: { planKey?: string; catalogId?: number | 'latest'; status?: PlanStatus; interval?: 'month' | 'year'; overrides?: object; trialEndsAt?: string | null },
) {
  const r = await planRow(companyId);
  const cats = await catalogs();
  const catalogId = patch.catalogId === 'latest' ? cats.latest : (patch.catalogId ?? r.catalogId);
  const cat = cats.byVersion.get(catalogId);
  if (!cat) throw new PlanError(422, `No catalog version ${catalogId}`);
  const planKey = patch.planKey ?? r.planKey;
  if (!cat.plans.some((p) => p.key === planKey)) throw new PlanError(422, `Plan "${planKey}" isn't in catalog version ${catalogId}`);
  await sql`update company_plans set "planKey" = ${planKey}, "catalogId" = ${catalogId},
      status = ${patch.status ?? r.status}, interval = ${patch.interval ?? r.interval},
      overrides = ${json(patch.overrides ?? r.overrides ?? {})}::jsonb,
      "trialEndsAt" = ${patch.trialEndsAt === undefined ? r.trialEndsAt : patch.trialEndsAt}, "updatedAt" = now()
    where "companyId" = ${companyId}`;
  return planFor(companyId);
}

export async function applySubscription(companyId: string, s: { subscriptionId: string | null; customerId?: string | null; status: string; planKey?: string; catalogId?: number; interval?: 'month' | 'year'; currentPeriodEnd?: string | null; cancelAtPeriodEnd?: boolean }) {
  const r = await planRow(companyId);
  const status: PlanStatus =
    r.status === 'comped' ? 'comped'
      : ['active', 'trialing'].includes(s.status) ? (s.status === 'trialing' ? 'trialing' : 'active')
      : ['past_due', 'unpaid', 'incomplete'].includes(s.status) ? 'past_due'
      : 'canceled';
  await sql`update company_plans set "stripeSubscriptionId" = ${s.status === 'canceled' ? null : s.subscriptionId},
      "stripeCustomerId" = coalesce(${s.customerId ?? null}, "stripeCustomerId"), status = ${status},
      "planKey" = coalesce(${s.planKey ?? null}, "planKey"), "catalogId" = coalesce(${s.catalogId ?? null}, "catalogId"),
      interval = coalesce(${s.interval ?? null}, interval), "currentPeriodEnd" = ${s.currentPeriodEnd ?? null},
      "cancelAtPeriodEnd" = ${!!s.cancelAtPeriodEnd}, "updatedAt" = now()
    where "companyId" = ${companyId}`;
}

export async function stripeIds(companyId: string) {
  const r = await planRow(companyId);
  return { customerId: r.stripeCustomerId, subscriptionId: r.stripeSubscriptionId, catalogId: r.catalogId, planKey: r.planKey, interval: r.interval, trialEndsAt: r.trialEndsAt };
}
export async function setStripeCustomer(companyId: string, customerId: string) {
  await sql`update company_plans set "stripeCustomerId" = ${customerId} where "companyId" = ${companyId}`;
}
export async function catalogById(catalogId: number) {
  return (await catalogs()).byVersion.get(catalogId);
}

// ---------------------------------------------------------------- cost and margin (the 90% target)

/** Record a cost HaulBook paid for a company (AI calls today; mileage and email later). */
export async function recordCost(companyId: string, kind: string, costUsd: number) {
  if (!(costUsd > 0)) return;
  await sql`insert into usage_costs (id, "companyId", kind, "costMicros") values (${id('uc')}, ${companyId}, ${kind}, ${Math.round(costUsd * 1e6)})`;
}

/** Revenue, estimated cost and gross margin per company over the last 30 days, flagged below the target. */
export async function marginReport() {
  const { catalog } = await latestCatalog();
  const cm = catalog.costModel;
  const list = rows<any>(await sql`select c.id, c.name, cp.status from companies c left join company_plans cp on cp."companyId" = c.id order by c.name`);
  const out = [];
  for (const c of list) {
    const p = await planFor(c.id);
    const [{ loads }] = await sql`select count(*) as loads from loads where "companyId" = ${c.id} and "createdAt" > now() - interval '30 days'`;
    const [{ micros }] = await sql`select coalesce(sum("costMicros"), 0) as micros from usage_costs where "companyId" = ${c.id} and at > now() - interval '30 days'`;
    const revenue = ['active', 'past_due'].includes(p.status) ? p.price.perMonthCents : 0;
    const overage = p.limits.loadsPerMonth.included !== null && p.limits.loadsPerMonth.overageCents ? Math.max(0, Number(loads) - p.limits.loadsPerMonth.included) * p.limits.loadsPerMonth.overageCents : 0;
    const rev = revenue + overage;
    const measured = Number(micros) / 1e4; // cents
    const cost = Number(loads) * cm.perLoadCents + cm.hostingPerFleetCents + measured + (rev ? (rev * cm.stripePercent) / 100 + cm.stripeFixedCents : 0);
    const margin = rev ? Math.round(((rev - cost) / rev) * 1000) / 10 : null;
    out.push({ companyId: c.id, name: c.name, plan: p.key, status: p.status, loads30d: Number(loads), revenueCents: rev, costCents: Math.round(cost), measuredCostCents: Math.round(measured), marginPercent: margin, belowTarget: margin !== null && margin < cm.targetMarginPercent });
  }
  return { targetMarginPercent: cm.targetMarginPercent, companies: out };
}
