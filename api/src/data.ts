// Reads that several routes share, plus the shapes sent to the app.
import { emailConfirmed } from './confirm';
import { sql, row, rows } from './db';
import { planFor } from './plans';
import { env, has } from './env';
import { fileUrl, storageKind } from './storage';
import { defaultSettings } from './billing';
import { draftsFor, inboundInfo, verificationsFor } from './intake';
import { invoiceEmailStates } from './mail';
import { integrationInfo as quickbooksInfo } from './qbo';
import { driverLoad, mileageSettingsOut, mileageStatus } from './mileage-routes';
import { listTrucks } from './trucks';
import { snapshotPart } from './settlements';
import { brokerChecks, brokerOut, brokerProblems, problemLine } from './brokers';
import { fmcsaConfigured } from './fmcsa';
import { boardLinks } from './boards';
import { eldBrief, eldSettingsOut } from './telematics';
import { esignAllowed, esignOut } from './esign';
import { readingOut } from './tickets';
import { gpsSettingsOut } from './gps';
import { facilitiesByIds } from './facilities';
import { sharesFor, trackingSettingsOut } from './tracking';
import { settingsOut as driverEmailOut } from './driver-email';

/** Plan 07: the facilities the snapshot's loads point at (address and pin of each pickup, stop and delivery). */
const facilitiesFor = (companyId: string, loads: any[]) =>
  facilitiesByIds(companyId, loads.flatMap((l) => [l.pickupFacilityId, l.deliveryFacilityId, ...((l.stops ?? []) as any[]).map((s) => s.facilityId)]));

export async function company(companyId: string) {
  const [c] = await sql`select * from companies where id = ${companyId}`;
  return c ? row<any>(c) : null;
}

// Sample pages (demo) have no file: the app draws them from the "sample:" uri.
const pagesOut = (pages?: { key?: string; sample?: string; width?: number; height?: number }[]) =>
  (pages ?? []).map((p) => (p.sample || !p.key ? { uri: `sample:${p.sample ?? 'pod'}` } : { uri: fileUrl(p.key), key: p.key, width: p.width, height: p.height }));

export const docOut = (d: any) => ({ ...d, pages: pagesOut(d.pages), esign: d.esign ? esignOut(d.esign) : undefined, reading: readingOut(d.reading) });
// reading: what the receipt photo says, with mismatch = the driver's amount differs by $1 or more.
export const accOut = (a: any) => ({ ...a, receipt: a.receipt ? pagesOut(a.receipt) : undefined, reading: readingOut(a.reading, a.amountPaid) });

export async function integrationsFor(companyId: string) {
  const r = await sql`select provider from integrations where "companyId" = ${companyId}`;
  const set = new Set(r.map((x: any) => x.provider));
  return {
    ...(await quickbooksInfo(companyId)),
    factorFtp: set.has('factor_ftp'),
    email: has.email(),
    /** False while a company that signed itself up has not confirmed its email: no sending or document reading yet. */
    emailConfirmed: await emailConfirmed(companyId),
    /** Rate cons by email (Resend Receiving). */
    inboundEmail: has.inbound(),
    ai: has.ai(),
    /** POD checks and scan sorting with Jev (needs OpenRouter). */
    jev: has.jev(),
    /** DAT: link out to DAT One and book by hand. The licensed DAT API (in-app search) is not connected. */
    dat: { mode: 'link' as const, url: env.datUrl, api: false },
    /** Every load board: link-out today ("Open board"). Settings.loadBoards says which ones the fleet uses. */
    boards: boardLinks(),
    quickbooksWebhooks: !!env.qbo.webhookVerifier,
    storage: storageKind(),
    /** FMCSA broker checks (plan 15). Off: no FMCSA pill and no weekly recheck. */
    fmcsa: fmcsaConfigured(),
  };
}

export async function settingsOut(companyId: string) {
  const c = await company(companyId);
  if (!c) return null;
  const d = defaultSettings();
  return {
    companyName: c.name,
    mcNumber: c.mcNumber,
    ...d,
    ...c.settings,
    // Charge types added later (lumper, TONU) get their defaults on older companies.
    rules: { ...d.rules, ...(c.settings?.rules ?? {}) },
    brokerChecks: brokerChecks({ ...d, ...c.settings }),
    ...(await mileageSettingsOut(companyId, c.settings)),
    ...eldSettingsOut(c.settings),
    ...(await gpsSettingsOut(companyId, c.settings)),
    ...trackingSettingsOut(c.settings),
    integrations: { ...(await integrationsFor(companyId)), mileage: mileageStatus(), eld: await eldBrief(companyId) },
    /** The company's rate con address. Missing when rate cons by email is off. */
    inboundEmail: (await inboundInfo(companyId)) ?? undefined,
    /** Driver paperwork by email: the address drivers send to and the two switches. */
    driverEmail: driverEmailOut(c.settings, await inboundInfo(companyId)),
  };
}

/** Everything the app needs on launch. Drivers only see their own loads, without the broker rate. */
export async function snapshot(companyId: string, role: 'office' | 'driver', userId: string) {
  if (role === 'office') {
    const [loads, documents, accessorials, invoices, drivers, brokers, settings] = await Promise.all([
      sql`select * from loads where "companyId" = ${companyId} order by "pickupAt" desc limit 500`,
      sql`select d.* from documents d left join loads l on l.id = d."loadId" where d."companyId" = ${companyId}
          and (l."pickupAt" > now() - interval '120 days' or (d."loadId" is null and d."uploadedAt" > now() - interval '60 days'))`,
      sql`select a.* from accessorials a join loads l on l.id = a."loadId" where a."companyId" = ${companyId} and l."pickupAt" > now() - interval '120 days'`,
      sql`select id, number, "loadId", lines, total, status, "voidedAt", "voidReason", "exportedAt", "sentAt", "sentVia", "submissionRef", "fundedAt", "fundedAmount", quickbooks, "qboError", "qboErrorCode", "qboDocNumber", "paidAt", "amountPaid", "dueAt", "billedTo", "fundedFee", "reserveAmount", "factorProblem", "factorProblemAt" from invoices where "companyId" = ${companyId} order by "createdAt" desc limit 500`,
      // push: can this driver's phone get notifications? on / off (turned off or phone gone) / never (never set up)
      sql`select id, name, phone, truck, active, "payType", "payBasis", emails, "emailLang",
          case when exists (select 1 from push_devices p where p."userId" = users.id and p."disabledAt" is null) then 'on'
               when users."pushDeniedAt" is not null or exists (select 1 from push_devices p where p."userId" = users.id) then 'off'
               else 'never' end as push
          from users where "companyId" = ${companyId} and role = 'driver' order by name`,
      sql`select * from brokers where "companyId" = ${companyId} order by name`,
      settingsOut(companyId),
    ]);
    const requests = await sql`select * from paperwork_requests where "companyId" = ${companyId} and "closedAt" is null order by "createdAt" desc`;
    const plan = await planFor(companyId);
    const [mailStates, rateConDrafts, emailVerifications] = await Promise.all([invoiceEmailStates(companyId), draftsFor(companyId), verificationsFor(companyId)]);
    const trucks = await listTrucks(companyId);
    const problems = await brokerProblems(companyId);
    return {
      loads: rows(loads),
      documents: rows(documents).map(docOut),
      accessorials: rows(accessorials).map(accOut),
      // emailStatus: what happened to the last email carrying this invoice (delivered, bounced, ...).
      invoices: rows<any>(invoices).map((i) => (mailStates.has(i.id) ? { ...i, emailStatus: mailStates.get(i.id) } : i)),
      rateConDrafts,
      emailVerifications,
      drivers: rows(drivers),
      brokers: brokers.map((b: any) => brokerOut(b, settings)),
      brokerProblems: problems.map((p) => ({ ...p, line: problemLine(p, settings?.timeZone) })),
      settings,
      paperworkRequests: rows(requests),
      plan,
      trucks,
      facilities: await facilitiesFor(companyId, rows(loads)),
      ...(await snapshotPart(companyId, role, userId)),
    };
  }
  const loads = rows<any>(await sql`select * from loads where "companyId" = ${companyId} and ("driverId" = ${userId} or "coDriverId" = ${userId}) order by "pickupAt" desc limit 200`)
    .map((l) => driverLoad(l));
  const ids = loads.map((l) => l.id);
  // Plan 08: the driver sees when a load's location is shared with the broker, and until when (never the link itself).
  const shares = await sharesFor(ids as string[]);
  for (const l of loads as any[]) if (shares.has(l.id)) l.sharingUntil = shares.get(l.id)!.until;
  const [documents, accessorials, me, brokers, settings, requests] = await Promise.all([
    ids.length
      ? sql`select * from documents where "loadId" in ${sql(ids)} or ("uploadedById" = ${userId} and "loadId" is null)`
      : sql`select * from documents where "uploadedById" = ${userId} and "loadId" is null`,
    ids.length ? sql`select * from accessorials where "loadId" in ${sql(ids)}` : [],
    sql`select id, name, phone, truck from users where id = ${userId}`,
    sql`select id, name, "needsPaperPod" from brokers where "companyId" = ${companyId}`,
    settingsOut(companyId),
    ids.length ? sql`select * from paperwork_requests where "loadId" in ${sql(ids)} and "closedAt" is null order by "createdAt" desc` : [],
  ]);
  return {
    loads,
    documents: rows(documents as any[]).map(docOut),
    accessorials: rows(accessorials as any[]).map(accOut),
    invoices: [],
    drivers: rows(me),
    brokers: rows(brokers).map((b: any) => ({ ...b, email: '', mc: '' })),
    paperworkRequests: rows(requests as any[]),
    facilities: await facilitiesFor(companyId, loads),
    ...(await snapshotPart(companyId, role, userId)),
    // Drivers get the rules (for detention free time) but none of the factoring setup.
    settings: settings && { companyName: settings.companyName, mcNumber: settings.mcNumber, rules: settings.rules, requireApproval: true, factorName: '', factorMethod: 'email', factorEmail: '', integrations: settings.integrations, ifta: !!(settings as any).ifta, esignPod: settings.esignPod === true, esignBol: esignAllowed(settings, 'bol'), gpsArrival: settings.gpsArrival, gps: settings.gps, timeZone: settings.timeZone, shareOnDuty: !!(settings as any).shareOnDuty },
  };
}

export const publicUrl = () => env.publicUrl;
