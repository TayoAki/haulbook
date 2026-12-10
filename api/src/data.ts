// Reads that several routes share, plus the shapes sent to the app.
import { sql, row, rows } from './db';
import { env, has } from './env';
import { fileUrl, storageKind } from './storage';

export async function company(companyId: string) {
  const [c] = await sql`select * from companies where id = ${companyId}`;
  return c ? row<any>(c) : null;
}

// Sample pages (demo) have no file: the app draws them from the "sample:" uri.
const pagesOut = (pages?: { key?: string; sample?: string; width?: number; height?: number }[]) =>
  (pages ?? []).map((p) => (p.sample || !p.key ? { uri: `sample:${p.sample ?? 'pod'}` } : { uri: fileUrl(p.key), key: p.key, width: p.width, height: p.height }));

export const docOut = (d: any) => ({ ...d, pages: pagesOut(d.pages) });
export const accOut = (a: any) => ({ ...a, receipt: a.receipt ? pagesOut(a.receipt) : undefined });

export async function integrationsFor(companyId: string) {
  const r = await sql`select provider from integrations where "companyId" = ${companyId}`;
  const set = new Set(r.map((x: any) => x.provider));
  return {
    quickbooks: set.has('quickbooks'),
    quickbooksAvailable: has.qbo(),
    factorFtp: set.has('factor_ftp'),
    email: has.email(),
    ai: has.ai(),
    dat: false,
    storage: storageKind(),
  };
}

export async function settingsOut(companyId: string) {
  const c = await company(companyId);
  if (!c) return null;
  return {
    companyName: c.name,
    mcNumber: c.mcNumber,
    ...c.settings,
    integrations: await integrationsFor(companyId),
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
      sql`select id, number, "loadId", lines, total, status, "sentAt", "sentVia", quickbooks, "paidAt" from invoices where "companyId" = ${companyId} order by "createdAt" desc limit 500`,
      sql`select id, name, phone, truck, active from users where "companyId" = ${companyId} and role = 'driver' order by name`,
      sql`select id, name, email, mc from brokers where "companyId" = ${companyId} order by name`,
      settingsOut(companyId),
    ]);
    return {
      loads: rows(loads),
      documents: rows(documents).map(docOut),
      accessorials: rows(accessorials).map(accOut),
      invoices: rows(invoices),
      drivers: rows(drivers),
      brokers: rows(brokers),
      settings,
    };
  }
  const loads = rows<any>(await sql`select * from loads where "companyId" = ${companyId} and "driverId" = ${userId} order by "pickupAt" desc limit 200`)
    .map(({ rate, invoiceId, ...l }) => l);
  const ids = loads.map((l) => l.id);
  const [documents, accessorials, me, brokers, settings] = await Promise.all([
    ids.length
      ? sql`select * from documents where "loadId" in ${sql(ids)} or ("uploadedById" = ${userId} and "loadId" is null)`
      : sql`select * from documents where "uploadedById" = ${userId} and "loadId" is null`,
    ids.length ? sql`select * from accessorials where "loadId" in ${sql(ids)}` : [],
    sql`select id, name, phone, truck from users where id = ${userId}`,
    sql`select id, name from brokers where "companyId" = ${companyId}`,
    settingsOut(companyId),
  ]);
  return {
    loads,
    documents: rows(documents as any[]).map(docOut),
    accessorials: rows(accessorials as any[]).map(accOut),
    invoices: [],
    drivers: rows(me),
    brokers: rows(brokers).map((b: any) => ({ ...b, email: '', mc: '' })),
    // Drivers get the rules (for detention free time) but none of the factoring setup.
    settings: settings && { companyName: settings.companyName, mcNumber: settings.mcNumber, rules: settings.rules, requireApproval: true, factorName: '', factorMethod: 'email', factorEmail: '', integrations: settings.integrations },
  };
}

export const publicUrl = () => env.publicUrl;
