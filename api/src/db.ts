import { SQL } from 'bun';
import { env } from './env';

export const sql = new SQL(env.databaseUrl);

/** Idempotent schema. Runs on every boot. Columns use camelCase so rows map straight to the app's types. */
export async function migrate() {
  await sql.unsafe(`
  create table if not exists companies (
    id text primary key,
    name text not null,
    "mcNumber" text not null default '',
    settings jsonb not null,
    "nextInvoice" integer not null default 1001,
    "createdAt" timestamptz not null default now()
  );
  create table if not exists users (
    id text primary key,
    "companyId" text not null references companies(id),
    role text not null check (role in ('office','driver')),
    name text not null,
    email text unique,
    phone text,
    "passwordHash" text,
    truck text not null default '',
    "pushToken" text,
    active boolean not null default true,
    "createdAt" timestamptz not null default now()
  );
  -- Driver phones are unique per company (see the gap fixes below), not globally.
  create table if not exists brokers (
    id text primary key,
    "companyId" text not null references companies(id),
    name text not null,
    email text not null default '',
    mc text not null default '',
    "qboCustomerId" text
  );
  create table if not exists loads (
    id text primary key,
    "companyId" text not null references companies(id),
    "loadNumber" text not null,
    "pickupNumber" text not null default '',
    "brokerId" text references brokers(id),
    "driverId" text references users(id),
    "pickupCity" text not null,
    "pickupAt" timestamptz not null,
    "deliveryCity" text not null,
    "deliveryAt" timestamptz not null,
    rate numeric(12,2) not null,
    "driverPay" numeric(12,2),
    miles integer,
    commodity text,
    "weightLbs" integer,
    notes text,
    status text not null default 'booked',
    "pickedUpAt" timestamptz,
    "deliveredAt" timestamptz,
    "invoiceId" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists loads_company_pickup on loads ("companyId", "pickupAt");
  create table if not exists documents (
    id text primary key,
    "companyId" text not null references companies(id),
    "loadId" text not null references loads(id) on delete cascade,
    type text not null,
    pages jsonb not null,
    "uploadedBy" text not null,
    "uploadedAt" timestamptz not null default now(),
    "check" jsonb
  );
  create index if not exists documents_load on documents ("loadId");
  create table if not exists accessorials (
    id text primary key,
    "companyId" text not null references companies(id),
    "loadId" text not null references loads(id) on delete cascade,
    type text not null,
    "reportedAt" timestamptz not null default now(),
    "arrivedAt" timestamptz,
    "departedAt" timestamptz,
    days integer,
    "amountPaid" numeric(12,2),
    "minutesOff" integer,
    "stopCity" text,
    note text,
    receipt jsonb,
    status text not null default 'pending',
    unit text not null,
    quantity numeric(10,2) not null,
    "customerRate" numeric(12,2) not null,
    "driverRate" numeric(12,2) not null,
    "billCustomer" boolean not null,
    "payDriver" boolean not null
  );
  create table if not exists invoices (
    id text primary key,
    "companyId" text not null references companies(id),
    number text not null,
    "loadId" text not null references loads(id),
    lines jsonb not null,
    total numeric(12,2) not null,
    status text not null default 'draft',
    "sentAt" timestamptz,
    "sentVia" text,
    quickbooks text not null default 'not_connected',
    "qboId" text,
    "packetKey" text,
    "paidAt" timestamptz,
    "createdAt" timestamptz not null default now()
  );
  -- Document inbox: on-device OCR text, review state, and uploads not yet matched to a load.
  alter table documents alter column "loadId" drop not null;
  alter table documents add column if not exists "ocrText" text;
  alter table documents add column if not exists fields jsonb;
  alter table documents add column if not exists "reviewStatus" text not null default 'new';
  alter table documents add column if not exists "reviewNote" text;
  alter table documents add column if not exists "reviewedAt" timestamptz;
  alter table documents add column if not exists "matchedBy" text;
  alter table documents add column if not exists "uploadedById" text;
  create index if not exists documents_inbox on documents ("companyId", "reviewStatus", "uploadedAt");
  create table if not exists files (
    key text primary key,
    "contentType" text not null,
    data bytea not null
  );
  create table if not exists integrations (
    "companyId" text not null references companies(id),
    provider text not null,
    data jsonb not null,
    primary key ("companyId", provider)
  );
  -- Gap fixes (persona simulation, Dec 2026)
  -- Lease drivers can work for more than one carrier: phone is unique per company, not globally.
  drop index if exists users_driver_phone;
  create unique index if not exists users_driver_phone_co on users ("companyId", phone) where role = 'driver';
  alter table loads add column if not exists stops jsonb not null default '[]';
  alter table loads add column if not exists "coDriverId" text references users(id);
  alter table invoices add column if not exists "amountPaid" numeric(12,2);
  alter table invoices add column if not exists "paymentNote" text;
  create table if not exists idempotency (
    "companyId" text not null,
    key text not null,
    status integer not null default 0,
    body jsonb,
    "createdAt" timestamptz not null default now(),
    primary key ("companyId", key)
  );
  create table if not exists password_resets (
    "tokenHash" text primary key,
    "userId" text not null references users(id),
    "expiresAt" timestamptz not null,
    used boolean not null default false
  );
  create table if not exists submissions (
    id text primary key,
    "companyId" text not null,
    method text not null,
    "invoiceIds" jsonb not null,
    ok boolean not null,
    detail text,
    "createdAt" timestamptz not null default now()
  );
  -- Billing handoff (Dec 2026): exported, submitted and funded are tracked separately.
  -- invoice.status: draft -> exported (packet downloaded for manual upload) -> sent (submitted) -> paid.
  alter table invoices add column if not exists "exportedAt" timestamptz;
  alter table invoices add column if not exists "submissionRef" text;
  alter table invoices add column if not exists "fundedAt" timestamptz;
  alter table invoices add column if not exists "fundedAmount" numeric(12,2);
  alter table invoices add column if not exists "qboAttachableId" text;
  alter table invoices add column if not exists "qboError" text;
  alter table invoices add column if not exists "qboSyncedAt" timestamptz;
  create table if not exists exports (
    id text primary key,
    "companyId" text not null,
    "invoiceIds" jsonb not null,
    "pdfKey" text not null,
    "csvKey" text not null,
    total numeric(12,2) not null,
    "createdAt" timestamptz not null default now()
  );
  -- Manual booking: where the load came from (DAT, broker direct, ...) and the posting / reference number.
  alter table loads add column if not exists source text;
  alter table loads add column if not exists "sourceRef" text;
  -- Pricing (Dec 2026). The catalog is versioned: a company stays on the version it signed up on until moved.
  create table if not exists pricing_catalogs (
    id serial primary key,
    label text not null,
    data jsonb not null,
    note text,
    "createdAt" timestamptz not null default now()
  );
  create table if not exists company_plans (
    "companyId" text primary key references companies(id) on delete cascade,
    "planKey" text not null,
    "catalogId" integer not null references pricing_catalogs(id),
    status text not null default 'trialing',
    interval text not null default 'month',
    "trialEndsAt" timestamptz,
    "stripeCustomerId" text,
    "stripeSubscriptionId" text,
    "currentPeriodEnd" timestamptz,
    "cancelAtPeriodEnd" boolean not null default false,
    overrides jsonb not null default '{}'::jsonb,
    "updatedAt" timestamptz not null default now()
  );
  -- What HaulBook paid to serve each company (AI calls today), for the margin report.
  create table if not exists usage_costs (
    id text primary key,
    "companyId" text not null,
    kind text not null,
    "costMicros" bigint not null,
    at timestamptz not null default now()
  );
  create index if not exists usage_costs_company on usage_costs ("companyId", at);
  -- Extra loads billed once per company per month.
  create table if not exists overage_billed (
    "companyId" text not null,
    month text not null,
    loads integer not null,
    "stripeItemId" text,
    primary key ("companyId", month)
  );
  create table if not exists stripe_events (id text primary key, type text, "receivedAt" timestamptz not null default now());
  -- Office asks a driver for missing paperwork; closed when that document type is uploaded.
  create table if not exists paperwork_requests (
    id text primary key,
    "companyId" text not null,
    "loadId" text not null references loads(id) on delete cascade,
    "driverId" text,
    types jsonb not null,
    note text,
    "requestedBy" text,
    "createdAt" timestamptz not null default now(),
    "closedAt" timestamptz
  );
  create index if not exists paperwork_requests_open on paperwork_requests ("companyId", "closedAt");
  -- Email in and out (plan 01). Every email HaulBook sends, with its Resend id and delivery state.
  create table if not exists email_messages (
    id text primary key,
    "companyId" text,
    "resendId" text unique,
    kind text not null,
    "to" jsonb not null,
    "invoiceIds" jsonb not null default '[]'::jsonb,
    status text not null default 'sent',
    error text,
    "createdAt" timestamptz not null default now(),
    "lastEventAt" timestamptz
  );
  create index if not exists email_messages_company on email_messages ("companyId", "createdAt");
  -- Resend (Svix) webhook deliveries already handled, so a replay changes nothing.
  create table if not exists resend_events (id text primary key, type text, "receivedAt" timestamptz not null default now());
  -- A broker's billing email that bounced (cleared when the email is changed).
  alter table brokers add column if not exists "emailBouncedAt" timestamptz;
  -- Each company's rate con address: <slug>-<token>@INBOUND_EMAIL_DOMAIN. The token routes; rotating retires the old one.
  alter table companies add column if not exists "inboundToken" text default substr(md5(random()::text || clock_timestamp()::text), 1, 12);
  update companies set "inboundToken" = substr(md5(random()::text || id || clock_timestamp()::text), 1, 12) where "inboundToken" is null;
  create unique index if not exists companies_inbound_token on companies ("inboundToken");
  alter table companies add column if not exists "inboundRetired" jsonb not null default '[]'::jsonb;
  create table if not exists inbound_emails (
    id text primary key,
    "companyId" text not null,
    "resendEmailId" text not null unique,
    "fromAddr" text not null default '',
    subject text not null default '',
    "receivedAt" timestamptz not null default now(),
    status text not null default 'new',
    kind text not null default 'mail',
    "verifyLink" text,
    tries integer not null default 0,
    error text
  );
  create index if not exists inbound_emails_company on inbound_emails ("companyId", "receivedAt");
  create table if not exists rate_con_drafts (
    id text primary key,
    "companyId" text not null,
    "inboundEmailId" text,
    "attachmentId" text,
    "fileName" text,
    "pageKeys" jsonb not null default '[]'::jsonb,
    fields jsonb not null default '{}'::jsonb,
    "lowConfidence" jsonb not null default '[]'::jsonb,
    stops jsonb not null default '[]'::jsonb,
    source text,
    reason text,
    "fromAddr" text not null default '',
    subject text not null default '',
    "knownSender" boolean not null default false,
    "brokerId" text,
    "duplicateOfLoadId" text,
    status text not null default 'open',
    "loadId" text,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists rate_con_drafts_attachment on rate_con_drafts ("inboundEmailId", "attachmentId");
  create index if not exists rate_con_drafts_open on rate_con_drafts ("companyId", status, "createdAt");
  -- Collections and days-to-pay (plan 09).
  alter table brokers add column if not exists "termsDays" integer not null default 30;
  alter table brokers add column if not exists "dotNumber" text;
  alter table brokers add column if not exists fmcsa jsonb;
  alter table brokers add column if not exists "fmcsaCheckedAt" timestamptz;
  alter table invoices add column if not exists "dueAt" timestamptz;
  -- Who the invoice was billed to when it went out: 'broker' (direct billing) or 'factor'. Reminders only go for 'broker'.
  alter table invoices add column if not exists "billedTo" text;
  update invoices set "billedTo" = case when "sentVia" = 'broker_email' then 'broker' else 'factor' end where "billedTo" is null and "sentAt" is not null;
  update invoices set "dueAt" = "sentAt" + interval '30 days' where "dueAt" is null and "sentAt" is not null;
  create index if not exists invoices_open on invoices ("companyId", status, "dueAt");
  create table if not exists reminders (
    id text primary key,
    "companyId" text not null,
    "invoiceId" text not null references invoices(id) on delete cascade,
    "brokerId" text,
    kind text not null,
    "dueOn" date not null,
    status text not null default 'queued',
    subject text,
    message text,
    "sentAt" timestamptz,
    "sentBy" text,
    "emailId" text,
    error text,
    "claimedAt" timestamptz,
    "createdAt" timestamptz not null default now(),
    unique ("invoiceId", kind)
  );
  create index if not exists reminders_company on reminders ("companyId", status, "dueOn");
  create table if not exists statements (
    id text primary key,
    "companyId" text not null,
    "brokerId" text not null,
    "pdfKey" text not null,
    total numeric(12,2) not null,
    "invoiceCount" integer not null,
    "emailedTo" jsonb,
    "emailId" text,
    "sentBy" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists statements_broker on statements ("companyId", "brokerId", "createdAt");
  `);
}

const NUMERIC = new Set(['rate', 'driverPay', 'amountPaid', 'fundedAmount', 'quantity', 'customerRate', 'driverRate', 'total']);

/** Normalise a row: numeric strings -> numbers, Dates -> ISO strings, null -> undefined. */
export function row<T = any>(r: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === null || v === undefined) continue;
    if (v instanceof Date) out[k] = v.toISOString();
    else if (NUMERIC.has(k)) out[k] = Number(v);
    else if (typeof v === 'string' && (k === 'pages' || k === 'check' || k === 'receipt' || k === 'lines' || k === 'settings' || k === 'data' || k === 'invoiceIds' || k === 'fields' || k === 'stops' || k === 'body' || k === 'types' || k === 'pageKeys' || k === 'lowConfidence' || k === 'to' || k === 'inboundRetired' || k === 'fmcsa' || k === 'emailedTo')) out[k] = JSON.parse(v);
    else out[k] = v;
  }
  return out as T;
}
export const rows = <T = any>(rs: Record<string, unknown>[]) => rs.map((r) => row<T>(r));

export const json = (v: unknown) => JSON.stringify(v ?? null);

let n = 0;
export const id = (p: string) => `${p}_${Date.now().toString(36)}${(n++ % 1296).toString(36).padStart(2, '0')}${Math.random().toString(36).slice(2, 6)}`;
