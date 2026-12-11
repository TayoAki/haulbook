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
  -- Driver settlements (plan 10): pay type and default pay basis per driver, team split on the load,
  -- weekly statements, deductions (generic: office entries, recurring, escrow, later fuel card imports), escrow ledger.
  alter table users add column if not exists "payType" text;
  alter table users add column if not exists "payBasis" jsonb;
  alter table loads add column if not exists "coDriverPay" numeric(12,2);
  create table if not exists settlements (
    id text primary key,
    "companyId" text not null references companies(id),
    "driverId" text not null references users(id),
    number text not null,
    "periodStart" date not null,
    "periodEnd" date not null,
    status text not null default 'draft' check (status in ('draft','approved','paid','void')),
    lines jsonb not null default '[]'::jsonb,
    held jsonb not null default '[]'::jsonb,
    gross numeric(12,2) not null default 0,
    reimbursements numeric(12,2) not null default 0,
    deductions numeric(12,2) not null default 0,
    net numeric(12,2) not null default 0,
    "approvedBy" text,
    "approvedAt" timestamptz,
    "paidAt" timestamptz,
    "paidMethod" text,
    "paidRef" text,
    "pdfKey" text,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists settlements_driver_period on settlements ("driverId", "periodStart") where status <> 'void';
  create index if not exists settlements_company_period on settlements ("companyId", "periodStart");
  create table if not exists deductions (
    id text primary key,
    "companyId" text not null references companies(id),
    "driverId" text not null references users(id),
    kind text not null check (kind in ('advance','escrow','chargeback','recurring','adjustment')),
    amount numeric(12,2) not null,
    note text,
    receipt jsonb,
    recurring jsonb,
    active boolean not null default true,
    "settlementId" text,
    "refStatementId" text,
    source text not null default 'office',
    "sourceRef" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists deductions_driver on deductions ("companyId", "driverId");
  create unique index if not exists deductions_source_ref on deductions ("companyId", source, "sourceRef") where "sourceRef" is not null;
  create table if not exists escrow_ledger (
    id text primary key,
    "companyId" text not null references companies(id),
    "driverId" text not null references users(id),
    amount numeric(12,2) not null,
    kind text not null check (kind in ('deposit','withdrawal','return')),
    "settlementId" text,
    note text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists escrow_ledger_driver on escrow_ledger ("companyId", "driverId");
  `);
}

const NUMERIC = new Set(['rate', 'driverPay', 'coDriverPay', 'amountPaid', 'fundedAmount', 'quantity', 'customerRate', 'driverRate', 'total']);

/** Normalise a row: numeric strings -> numbers, Dates -> ISO strings, null -> undefined. */
export function row<T = any>(r: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === null || v === undefined) continue;
    if (v instanceof Date) out[k] = v.toISOString();
    else if (NUMERIC.has(k)) out[k] = Number(v);
    else if (typeof v === 'string' && (k === 'pages' || k === 'check' || k === 'receipt' || k === 'lines' || k === 'settings' || k === 'data' || k === 'invoiceIds' || k === 'fields' || k === 'stops' || k === 'body' || k === 'types')) out[k] = JSON.parse(v);
    else out[k] = v;
  }
  return out as T;
}
export const rows = <T = any>(rs: Record<string, unknown>[]) => rs.map((r) => row<T>(r));

export const json = (v: unknown) => JSON.stringify(v ?? null);

let n = 0;
export const id = (p: string) => `${p}_${Date.now().toString(36)}${(n++ % 1296).toString(36).padStart(2, '0')}${Math.random().toString(36).slice(2, 6)}`;
