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
  create unique index if not exists users_driver_phone on users (phone) where role = 'driver';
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
  create table if not exists submissions (
    id text primary key,
    "companyId" text not null,
    method text not null,
    "invoiceIds" jsonb not null,
    ok boolean not null,
    detail text,
    "createdAt" timestamptz not null default now()
  );
  `);
}

const NUMERIC = new Set(['rate', 'driverPay', 'amountPaid', 'quantity', 'customerRate', 'driverRate', 'total']);

/** Normalise a row: numeric strings -> numbers, Dates -> ISO strings, null -> undefined. */
export function row<T = any>(r: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === null || v === undefined) continue;
    if (v instanceof Date) out[k] = v.toISOString();
    else if (NUMERIC.has(k)) out[k] = Number(v);
    else if (typeof v === 'string' && (k === 'pages' || k === 'check' || k === 'receipt' || k === 'lines' || k === 'settings' || k === 'data' || k === 'invoiceIds' || k === 'fields')) out[k] = JSON.parse(v);
    else out[k] = v;
  }
  return out as T;
}
export const rows = <T = any>(rs: Record<string, unknown>[]) => rs.map((r) => row<T>(r));

export const json = (v: unknown) => JSON.stringify(v ?? null);

let n = 0;
export const id = (p: string) => `${p}_${Date.now().toString(36)}${(n++ % 1296).toString(36).padStart(2, '0')}${Math.random().toString(36).slice(2, 6)}`;
