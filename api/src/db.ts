import { SQL } from 'bun';
import { env } from './env';

export const sql = new SQL(env.databaseUrl);

/** Idempotent schema. Runs on every boot. Columns use camelCase so rows map straight to the app's types. */
/** An update was asked for with no fields to change. Answered as 422 "Nothing to change." (routes.ts onError). */
export class NothingToChange extends Error {
  constructor() { super('Nothing to change.'); }
}

/**
 * The "set ..." part of an update, from a patch object: update t set ${setFields(patch)} where ...
 * An empty patch is the caller's mistake, not a server error: it throws NothingToChange instead of sending
 * SQL that cannot run.
 */
export function setFields(patch: Record<string, unknown>) {
  if (!Object.keys(patch).length) throw new NothingToChange();
  return sql(patch);
}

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
  -- QuickBooks go-live (plan 03): one-time OAuth states, CorePlus call counter, Intuit error log, number clash.
  create table if not exists qbo_oauth_states (
    "nonceHash" text primary key,
    "companyId" text not null,
    "userId" text not null,
    "startFresh" boolean not null default false,
    "expiresAt" timestamptz not null
  );
  create table if not exists qbo_calls (
    "companyId" text not null,
    day date not null,
    reads integer not null default 0,
    writes integer not null default 0,
    primary key ("companyId", day)
  );
  create table if not exists qbo_errors (
    id serial primary key,
    "companyId" text not null,
    at timestamptz not null default now(),
    status integer,
    code text,
    "intuitTid" text,
    message text,
    what text
  );
  create index if not exists qbo_errors_company on qbo_errors ("companyId", at);
  alter table invoices add column if not exists "qboErrorCode" text;
  alter table invoices add column if not exists "qboDocNumber" text;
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
  -- Push notifications (plan 02). One row per phone; a token moves to whoever signs in on that phone.
  -- Expand step: users."pushToken" stays (unused) until old builds are gone, then gets dropped.
  create table if not exists push_devices (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "userId" text not null references users(id) on delete cascade,
    token text not null unique,
    platform text check (platform in ('ios', 'android')),
    "appVersion" text,
    lang text not null default 'en' check (lang in ('en', 'es')),
    "createdAt" timestamptz not null default now(),
    "lastSeenAt" timestamptz not null default now(),
    "disabledAt" timestamptz,
    "disabledReason" text
  );
  create index if not exists push_devices_user on push_devices ("userId") where "disabledAt" is null;
  insert into push_devices (id, "companyId", "userId", token)
    select 'pd_' || md5(u."pushToken"), u."companyId", u.id, u."pushToken" from users u
    where u."pushToken" like 'ExponentPushToken[%' on conflict do nothing;
  create table if not exists push_tickets (
    id text primary key,
    "ticketId" text,
    "deviceId" text references push_devices(id) on delete cascade,
    "companyId" text not null,
    kind text not null,
    status text not null default 'pending',
    error text,
    "sentAt" timestamptz not null default now(),
    "checkedAt" timestamptz
  );
  create index if not exists push_tickets_pending on push_tickets ("sentAt") where status = 'pending';
  alter table users add column if not exists "notifyPrefs" jsonb not null default '{}'::jsonb;
  alter table users add column if not exists "pushDeniedAt" timestamptz;
  -- Store readiness (plan 02): the owner asks for the company to be deleted; logins stop at once, the data purge is queued.
  alter table companies add column if not exists "deletionRequestedAt" timestamptz;
  create table if not exists company_deletions (
    "companyId" text primary key,
    "requestedBy" text not null,
    "requestedAt" timestamptz not null default now(),
    "purgeAfter" timestamptz not null,
    status text not null default 'queued',
    note text
  );
  -- Broker vetting (plan 15). FMCSA answers are public data, shared by all companies (no company id), keyed by MC.
  create table if not exists fmcsa_checks (
    mc text primary key,
    dot text,
    "check" jsonb not null,
    "checkedAt" timestamptz not null
  );
  alter table brokers add column if not exists dot text;
  alter table brokers add column if not exists "legalName" text;
  alter table brokers add column if not exists "fmcsaStatus" text;
  alter table brokers add column if not exists "fmcsaAuthority" text;
  alter table brokers add column if not exists "fmcsaCheckedAt" timestamptz;
  alter table brokers add column if not exists "fmcsaChangedAt" timestamptz;
  -- Credit answer from the factor: company-private.
  alter table brokers add column if not exists "creditStatus" text not null default 'unknown';
  alter table brokers add column if not exists "creditSource" text;
  alter table brokers add column if not exists "creditCheckedAt" timestamptz;
  alter table brokers add column if not exists "creditBy" text;
  alter table brokers add column if not exists "creditNote" text;
  -- History of FMCSA status changes and credit entries, kept for disputes.
  create table if not exists broker_events (
    id text primary key,
    "companyId" text not null,
    "brokerId" text not null references brokers(id) on delete cascade,
    kind text not null,
    status text not null,
    "prevStatus" text,
    detail jsonb,
    "by" text,
    at timestamptz not null default now()
  );
  create index if not exists broker_events_broker on broker_events ("brokerId", at);
  -- Load boards (plan 14): postings the office is calling on, saved by hand. Company-private; unbooked ones
  -- drop off the list after 5 days. loadId is set when the load is booked from it.
  create table if not exists saved_postings (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    board text not null,
    ref text not null,
    origin text not null,
    destination text not null,
    "pickupDate" text,
    equipment text,
    "brokerName" text,
    "brokerMc" text,
    contact text,
    "postedRate" numeric(12,2),
    "savedBy" text,
    "savedAt" timestamptz not null default now(),
    "dismissedAt" timestamptz,
    "loadId" text references loads(id) on delete set null,
    unique ("companyId", board, ref)
  );
  create index if not exists saved_postings_open on saved_postings ("companyId", "savedAt");
  -- Collections and days-to-pay (plan 09).
  alter table brokers add column if not exists "termsDays" integer not null default 30;
  -- Authority as Collections shows it (legal name, broker authority). Plan 15 checks keep it current; DOT number and
  -- the check time use plan 15's dot and "fmcsaCheckedAt" columns.
  alter table brokers add column if not exists fmcsa jsonb;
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
  await migrateTrucksAndMileage();
  // Repair: an earlier Jev type merge turned document fields stored as a JSON string into a 2-item array
  // ["<json text>", {typeFrom, typeConfidence}]. Fold such arrays back into one object. Safe to re-run.
  await sql.unsafe(`
    update documents set fields =
      coalesce(case when jsonb_typeof(fields -> 0) = 'string' then (fields ->> 0)::jsonb when jsonb_typeof(fields -> 0) = 'object' then fields -> 0 end, '{}'::jsonb)
      || coalesce(case when jsonb_typeof(fields -> 1) = 'object' then fields -> 1 end, '{}'::jsonb)
    where jsonb_typeof(fields) = 'array' and jsonb_array_length(fields) = 2
      and (jsonb_typeof(fields -> 0) in ('string', 'object')) and jsonb_typeof(fields -> 1) = 'object'
      and (jsonb_typeof(fields -> 0) <> 'string' or left(fields ->> 0, 1) = '{')`);
  await migrateTelematics();
  await migrateGps();
  await migrateTracking();
  await migrateIfta();
  await migrateFuelCards();
  // Truck match: what a truck can pull and what a load needs (all optional; blank = not known, no check).
  await sql.unsafe(`
  alter table trucks add column if not exists equipment text;
  alter table loads add column if not exists "needsEquipment" text;
  alter table loads add column if not exists "needsHazmat" boolean not null default false;
  -- Beta fixes: fuel surcharge kept apart from line haul (pay, invoice), and what the driver needs at delivery.
  alter table loads add column if not exists "fuelSurcharge" numeric(12,2);
  alter table loads add column if not exists "deliveryNumber" text;
  alter table loads add column if not exists temperature text;
  -- The broker's billing (mailing) address, printed under Bill to on invoices.
  alter table brokers add column if not exists address text;
  -- A factoring carrier that bills this one broker directly (by email) instead of through the factor.
  alter table brokers add column if not exists "billDirect" boolean not null default false;
  -- Void and reissue: a sent invoice that was wrong keeps its number, marked void; the load is billed again.
  alter table invoices add column if not exists "voidedAt" timestamptz;
  alter table invoices add column if not exists "voidReason" text;
  alter table loads add column if not exists "maxHeightCm" integer;
  `);
  await migrateTrackPlan();
  await migrateRouting();
  await migrateFeedback();
  await migrateBooks();
  await migrateBooksBank();
  await migrateBooksPayables();
  await migrateBooksAssets();
  await migrateBooksClose();
}

/**
 * Plan 11 (truck mileage) and the shared trucks table (used by plans 12 IFTA and 13 ELD).
 * Trucks are records; drivers are assigned to a truck by date; loads carry the truck they ran on.
 */
async function migrateTrucksAndMileage() {
  await sql.unsafe(`
  create table if not exists trucks (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    unit text not null,
    vin text,
    plate text,
    "plateState" text,
    "fuelType" text not null default 'diesel',
    "iftaQualified" boolean not null default true,
    "eldProvider" text,
    "eldVehicleId" text,
    -- Routing profile. Null = the company default (settings.truckProfile).
    "heightCm" integer,
    "grossWeightKg" integer,
    "axleCount" integer,
    hazmat text,
    active boolean not null default true,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists trucks_unit on trucks ("companyId", lower(unit)) where active;
  create unique index if not exists trucks_vin on trucks ("companyId", upper(vin)) where vin is not null and active;
  create unique index if not exists trucks_eld on trucks ("companyId", "eldProvider", "eldVehicleId") where "eldVehicleId" is not null;
  create table if not exists truck_assignments (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "truckId" text not null references trucks(id) on delete cascade,
    "driverId" text not null references users(id) on delete cascade,
    "startsAt" timestamptz not null default now(),
    "endsAt" timestamptz
  );
  create unique index if not exists truck_assignments_open on truck_assignments ("driverId") where "endsAt" is null;
  create index if not exists truck_assignments_truck on truck_assignments ("truckId", "startsAt");
  -- Drivers' free-text truck ("Truck 12 · Freightliner") becomes a truck record ("Truck 12"), without loss: the text stays on the driver.
  insert into trucks (id, "companyId", unit)
    select 'tk_' || substr(md5(u."companyId" || lower(trim(split_part(u.truck, '·', 1)))), 1, 16), u."companyId", min(trim(split_part(u.truck, '·', 1)))
    from users u
    where u.role = 'driver' and trim(split_part(u.truck, '·', 1)) <> ''
      and not exists (select 1 from trucks t where t."companyId" = u."companyId" and lower(t.unit) = lower(trim(split_part(u.truck, '·', 1))))
    group by u."companyId", lower(trim(split_part(u.truck, '·', 1)))
    on conflict do nothing;
  insert into truck_assignments (id, "companyId", "truckId", "driverId", "startsAt")
    select 'ta_' || substr(md5(u.id || t.id), 1, 16), u."companyId", t.id, u.id, u."createdAt"
    from users u join trucks t on t."companyId" = u."companyId" and t.active and lower(t.unit) = lower(trim(split_part(u.truck, '·', 1)))
    where u.role = 'driver' and not exists (select 1 from truck_assignments a where a."driverId" = u.id and a."endsAt" is null)
    on conflict do nothing;
  -- Loads get the truck they ran on (backfilled once, from the driver's truck, when the column is added).
  do $$ begin
    if not exists (select 1 from information_schema.columns where table_name = 'loads' and column_name = 'truckId') then
      alter table loads add column "truckId" text references trucks(id) on delete set null;
      update loads l set "truckId" = a."truckId" from truck_assignments a where a."driverId" = l."driverId" and a."endsAt" is null;
    end if;
  end $$;
  create index if not exists loads_truck on loads ("truckId", "deliveryAt");
  -- Mileage: miles stays the number RPM uses; the rest says where it came from.
  alter table loads add column if not exists "milesSource" text;
  alter table loads add column if not exists "rateConMiles" integer;
  alter table loads add column if not exists "routedMiles" integer;
  alter table loads add column if not exists "deadheadMiles" integer;
  alter table loads add column if not exists "deadheadFrom" text;
  alter table loads add column if not exists "routedAt" timestamptz;
  alter table loads add column if not exists "routeVersion" text;
  alter table loads add column if not exists "routeHash" text;
  alter table loads add column if not exists "milesNote" text;
  alter table loads add column if not exists "milesLocked" boolean not null default false;
  -- Geocodes and routes are cached (time-limited, see MILEAGE_CACHE_DAYS) so repeat saves don't call the provider.
  create table if not exists places (
    key text primary key,
    lat double precision not null,
    lng double precision not null,
    label text,
    provider text not null,
    "fetchedAt" timestamptz not null default now()
  );
  create table if not exists route_cache (
    hash text primary key,
    meters integer not null,
    provider text not null,
    version text,
    "fetchedAt" timestamptz not null default now()
  );
  -- E-signed POD (plan 06): the signature record on the document, and an append-only event log.
  alter table documents add column if not exists esign jsonb;
  alter table brokers add column if not exists "needsPaperPod" boolean not null default false;
  create table if not exists signature_events (
    id text primary key,
    "companyId" text not null,
    "documentId" text not null,
    "loadId" text,
    kind text not null,
    at timestamptz not null,
    "actorUserId" text,
    detail jsonb not null default '{}'::jsonb,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists signature_events_doc on signature_events ("companyId", "documentId", at);
  -- No foreign keys on purpose: the log outlives a replaced or deleted document. Rows can't be changed or removed.
  create or replace function signature_events_append_only() returns trigger language plpgsql as $$
    begin raise exception 'signature_events is append-only'; end $$;
  do $t$ begin
    if not exists (select 1 from pg_trigger where tgname = 'signature_events_no_change') then
      create trigger signature_events_no_change before update or delete on signature_events for each row execute function signature_events_append_only();
    end if;
  end $t$;
  `);
}

/**
 * Plan 13 (ELD and telematics): truck positions, stop arrive/depart events, the vendor's vehicles and drivers
 * for matching, and IFTA miles by jurisdiction (stored as the vendor sent them, for plan 12).
 */
async function migrateTelematics() {
  await sql.unsafe(`
  create table if not exists truck_positions (
    "companyId" text not null references companies(id) on delete cascade,
    "truckId" text not null references trucks(id) on delete cascade,
    at timestamptz not null,
    -- 5-minute slot: positions are thinned to one per truck per slot (the first one kept).
    slot bigint not null,
    lat double precision not null,
    lng double precision not null,
    "odometerMi" double precision,
    source text not null,
    primary key ("truckId", at)
  );
  create unique index if not exists truck_positions_slot on truck_positions ("truckId", slot);
  create index if not exists truck_positions_company on truck_positions ("companyId", at);
  create table if not exists stop_events (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "loadId" text not null references loads(id) on delete cascade,
    "stopIndex" integer not null,
    kind text not null check (kind in ('arrive', 'depart')),
    at timestamptz not null,
    source text not null check (source in ('eld', 'phone', 'driver')),
    "truckId" text,
    evidence jsonb,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists stop_events_one on stop_events ("loadId", "stopIndex", kind, source);
  create table if not exists eld_vehicles (
    "companyId" text not null references companies(id) on delete cascade,
    provider text not null,
    "externalId" text not null,
    name text not null default '',
    vin text,
    "seenAt" timestamptz not null default now(),
    primary key ("companyId", provider, "externalId")
  );
  create table if not exists eld_drivers (
    "companyId" text not null references companies(id) on delete cascade,
    provider text not null,
    "externalId" text not null,
    "driverId" text references users(id) on delete set null,
    name text not null default '',
    "seenAt" timestamptz not null default now(),
    primary key ("companyId", provider, "externalId")
  );
  -- IFTA miles by jurisdiction, unedited vendor rows. mayChange: the vendor can still revise them (last 72 hours).
  -- keepUntil: set when plan 12 files the quarter (filed + 4 years, IFTA P510). Null = keep.
  create table if not exists eld_ifta (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    provider text not null,
    "externalVehicleId" text not null,
    "truckId" text references trucks(id) on delete set null,
    jurisdiction text not null,
    "periodStart" date not null,
    "periodEnd" date not null,
    miles double precision not null,
    "taxableMiles" double precision,
    ref text not null default '',
    raw jsonb,
    "mayChange" boolean not null default false,
    "fetchedAt" timestamptz not null default now(),
    "keepUntil" date
  );
  create unique index if not exists eld_ifta_row on eld_ifta ("companyId", provider, "externalVehicleId", jurisdiction, "periodStart", "periodEnd", ref);
  create index if not exists eld_ifta_truck on eld_ifta ("companyId", "truckId", "periodStart");
  -- Extra charges drafted from ELD times say so, and which stop they're for.
  alter table accessorials add column if not exists source text;
  alter table accessorials add column if not exists "stopIndex" integer;
  `);
}

/**
 * Plan 07 (GPS arrival and departure). Facilities are reusable pickup / delivery places with an address and a pin;
 * loads point at them. location_events is the raw upload from the phone (taps, geofence enter / exit, fixes);
 * stop visits are worked out from it (src/visits.ts). Raw fixes are purged after the company's retention days.
 */
async function migrateGps() {
  await sql.unsafe(`
  create table if not exists facilities (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    name text not null default '',
    address text not null,
    "addressKey" text not null,
    lat double precision,
    lng double precision,
    "radiusM" integer not null default 300,
    source text check (source in ('geocode', 'office_pin', 'driver_fix')),
    "geocodeError" text,
    "createdAt" timestamptz not null default now(),
    "updatedAt" timestamptz not null default now()
  );
  create unique index if not exists facilities_address on facilities ("companyId", "addressKey");
  alter table loads add column if not exists "pickupFacilityId" text references facilities(id) on delete set null;
  alter table loads add column if not exists "deliveryFacilityId" text references facilities(id) on delete set null;
  create table if not exists location_events (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "loadId" text not null references loads(id) on delete cascade,
    "userId" text not null references users(id) on delete cascade,
    kind text not null check (kind in ('fix', 'enter', 'exit', 'tap_arrive', 'tap_depart', 'edit_arrive', 'edit_depart')),
    at timestamptz not null,
    "receivedAt" timestamptz not null default now(),
    lat double precision,
    lng double precision,
    "accuracyM" double precision,
    -- '' for points that belong to no stop (raw fixes).
    "stopKey" text not null default '',
    source text not null check (source in ('geofence', 'tap', 'update', 'driver_edit')),
    "batchId" text,
    "skewMs" bigint not null default 0,
    reason text
  );
  create unique index if not exists location_events_once on location_events ("loadId", "userId", kind, at, "stopKey");
  create index if not exists location_events_load on location_events ("loadId", at);
  create index if not exists location_events_purge on location_events (kind, at);
  -- One office alert per visit and kind (truck arrived, free time ending), whoever's phone sent it.
  create table if not exists visit_alerts (
    "visitKey" text not null,
    kind text not null,
    "companyId" text not null,
    "sentAt" timestamptz not null default now(),
    primary key ("visitKey", kind)
  );
  alter table accessorials add column if not exists "visitId" text;
  alter table accessorials add column if not exists evidence jsonb;
  `);
}

/**
 * Plan 08 (broker tracking link). A link is a long random token shown once; only its SHA-256 is stored. One active
 * link per load; it expires 2 hours after delivery (7 days after scheduled delivery if never delivered) and the office
 * can revoke it. tracking_events is the link history kept on the load (created, sent, opened, revoked, prompts).
 */
async function migrateTracking() {
  await sql.unsafe(`
  create table if not exists tracking_links (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "loadId" text not null references loads(id) on delete cascade,
    "tokenHash" text not null unique,
    "createdBy" text,
    "createdAt" timestamptz not null default now(),
    "sentTo" jsonb not null default '[]',
    "expiresAt" timestamptz not null,
    "revokedAt" timestamptz,
    "revokedBy" text,
    "lastViewedAt" timestamptz,
    views integer not null default 0
  );
  create index if not exists tracking_links_load on tracking_links ("loadId", "createdAt");
  create unique index if not exists tracking_links_one_active on tracking_links ("loadId") where "revokedAt" is null;
  create table if not exists tracking_events (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "loadId" text not null references loads(id) on delete cascade,
    "linkId" text references tracking_links(id) on delete cascade,
    kind text not null check (kind in ('created', 'sent', 'opened', 'revoked', 'prompt', 'email_failed')),
    at timestamptz not null default now(),
    "userId" text,
    detail jsonb not null default '{}'
  );
  create index if not exists tracking_events_load on tracking_events ("loadId", at);
  -- ETA from Mapbox Directions, kept 10 minutes per load so a refreshing broker doesn't cost a route each time.
  create table if not exists tracking_eta (
    "loadId" text primary key references loads(id) on delete cascade,
    "stopKey" text not null,
    "fetchedAt" timestamptz not null,
    "fixAt" timestamptz not null,
    minutes integer not null,
    "distanceM" integer not null,
    source text not null,
    geometry text
  );
  alter table brokers add column if not exists "autoTrackingLink" boolean not null default false;
  -- What the driver's phone last said about location permission (the office card shows "location off").
  alter table users add column if not exists "locationLevel" text;
  alter table users add column if not exists "locationLevelAt" timestamptz;
  `);
}

/**
 * Plan 12 (IFTA): fuel purchases (receipt scans, typed, fuel card CSV; plan 16 card feeds write here too),
 * trip sheets, office mileage adjustments, uploaded rate matrices and quarter status (lock, filed, snapshot).
 */
async function migrateIfta() {
  await sql.unsafe(`
  create table if not exists fuel_purchases (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "truckId" text references trucks(id) on delete set null,
    "driverId" text references users(id) on delete set null,
    "loadId" text references loads(id) on delete set null,
    "purchasedAt" timestamptz not null,
    jurisdiction text,
    city text,
    gallons numeric(10,3),
    -- diesel, gasoline, propane... (IFTA fuels) or reefer, def, other (never on the IFTA return)
    "fuelType" text,
    "totalAmount" numeric(12,2),
    "pricePerGallon" numeric(8,4),
    seller text,
    "sellerAddress" text,
    "taxPaid" boolean not null default true,
    -- scan | typed | card_csv | card_feed | eld
    source text not null,
    receipt jsonb,
    "ocrText" text,
    "cardRef" text,
    -- card company (or file name) and its transaction id: re-importing the same line is a no-op
    provider text,
    "externalId" text,
    status text not null default 'new' check (status in ('new', 'confirmed', 'rejected')),
    "paidBy" text not null default 'company' check ("paidBy" in ('company', 'driver')),
    note text,
    "createdBy" text,
    "createdAt" timestamptz not null default now(),
    "reviewedAt" timestamptz,
    -- set when the quarter is filed: filed + 4 years (IFTA P510). The receipt can't be deleted before then.
    "keepUntil" date
  );
  create unique index if not exists fuel_purchases_ext on fuel_purchases ("companyId", provider, "externalId") where "externalId" is not null;
  create index if not exists fuel_purchases_when on fuel_purchases ("companyId", "purchasedAt");
  create index if not exists fuel_purchases_driver on fuel_purchases ("driverId", "purchasedAt");
  create table if not exists ifta_trip_sheets (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "truckId" text not null references trucks(id) on delete cascade,
    "driverId" text references users(id) on delete set null,
    "startedOn" date not null,
    "endedOn" date not null,
    "startOdometer" double precision not null,
    "startJurisdiction" text not null,
    crossings jsonb not null default '[]'::jsonb,
    "endOdometer" double precision not null,
    note text,
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists ifta_trip_sheets_truck on ifta_trip_sheets ("companyId", "truckId", "startedOn");
  -- Office changes to miles are stored as adjustments with a note; the ELD or trip sheet rows stay as they were.
  create table if not exists ifta_adjustments (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    quarter text not null,
    "truckId" text not null references trucks(id) on delete cascade,
    jurisdiction text not null,
    miles double precision not null,
    note text not null,
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists ifta_adjustments_q on ifta_adjustments ("companyId", quarter);
  create table if not exists ifta_rates (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    quarter text not null,
    jurisdiction text not null,
    "fuelType" text not null,
    rate numeric(8,4) not null,
    kind text not null default 'base' check (kind in ('base', 'surcharge')),
    note text,
    "uploadedAt" timestamptz not null default now()
  );
  create unique index if not exists ifta_rates_one on ifta_rates ("companyId", quarter, jurisdiction, "fuelType", kind);
  create table if not exists ifta_quarters (
    "companyId" text not null references companies(id) on delete cascade,
    quarter text not null,
    status text not null default 'open' check (status in ('open', 'locked', 'filed')),
    "lockedAt" timestamptz,
    "lockedBy" text,
    snapshot jsonb,
    "filedAt" timestamptz,
    "amountPaid" numeric(12,2),
    confirmation text,
    "keepUntil" date,
    primary key ("companyId", quarter)
  );
  `);
}

/**
 * Plan 16 (fuel cards): cards linked to drivers (last 4 only), statement imports (parsed lines wait here between
 * preview and confirm; the file itself is never stored), remembered column maps, live card feeds (AtoB) and their
 * webhook deliveries. Purchases themselves are plan 12's fuel_purchases; deductions are plan 10's deductions.
 */
async function migrateFuelCards() {
  await sql.unsafe(`
  create table if not exists fuel_cards (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    provider text not null,
    last4 text not null check (last4 ~ '^[0-9]{4}$'),
    "driverId" text references users(id) on delete set null,
    "deductFromPay" boolean not null default false,
    active boolean not null default true,
    nickname text,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists fuel_cards_active on fuel_cards ("companyId", provider, last4) where active;
  create table if not exists fuel_imports (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    provider text not null,
    filename text,
    status text not null default 'preview' check (status in ('preview', 'saving', 'saved', 'deleted')),
    rows integer not null default 0,
    saved integer not null default 0,
    merged integer not null default 0,
    duplicates integer not null default 0,
    deductions integer not null default 0,
    "unknownCards" jsonb,
    problems jsonb,
    mapping jsonb,
    lines jsonb,
    "createdBy" text,
    "createdAt" timestamptz not null default now(),
    "confirmedAt" timestamptz
  );
  create index if not exists fuel_imports_company on fuel_imports ("companyId", "createdAt");
  create table if not exists fuel_card_maps (
    "companyId" text not null references companies(id) on delete cascade,
    provider text not null,
    mapping jsonb not null,
    "updatedAt" timestamptz not null default now(),
    primary key ("companyId", provider)
  );
  alter table fuel_purchases add column if not exists "batchId" text;
  alter table fuel_purchases add column if not exists "extraChargeId" text;
  create unique index if not exists fuel_purchases_extra on fuel_purchases ("extraChargeId") where "extraChargeId" is not null;
  create index if not exists fuel_purchases_batch on fuel_purchases ("batchId") where "batchId" is not null;
  create index if not exists fuel_purchases_load on fuel_purchases ("loadId") where "loadId" is not null;
  create table if not exists fuel_card_feeds (
    "companyId" text not null references companies(id) on delete cascade,
    provider text not null,
    "accountId" text not null,
    "accountName" text,
    status text not null default 'connected' check (status in ('connected', 'failing')),
    "connectedAt" timestamptz not null default now(),
    "syncedUntil" timestamptz,
    "lastOkAt" timestamptz,
    "lastError" text,
    "failingSince" timestamptz,
    "alertedAt" timestamptz,
    primary key ("companyId", provider)
  );
  create unique index if not exists fuel_card_feeds_account on fuel_card_feeds (provider, "accountId");
  create table if not exists fuel_feed_events (
    provider text not null,
    id text not null,
    "receivedAt" timestamptz not null default now(),
    primary key (provider, id)
  );
  -- HaulBook Docs / HaulBook PDF (editors). Load documents edited in HaulBook PDF keep every version here;
  -- the documents row always shows the current one. No foreign key: the history outlives a deleted document.
  create table if not exists document_versions (
    id text primary key,
    "companyId" text not null,
    "documentId" text not null,
    version integer not null,
    pages jsonb not null,
    sha256 text,
    source text not null,
    note text,
    "createdById" text,
    "createdByName" text,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists document_versions_doc on document_versions ("documentId", version);
  alter table documents add column if not exists version integer not null default 1;
  alter table documents add column if not exists title text;
  alter table documents add column if not exists "editedAt" timestamptz;
  alter table documents add column if not exists "editedById" text;
  -- Company files (letters, agreements, carrier packet...) and the per-company document templates (template = kind).
  create table if not exists company_documents (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    name text not null,
    kind text not null default 'other',
    format text not null check (format in ('docx', 'pdf')),
    template text,
    active boolean not null default true,
    "currentVersion" integer not null default 1,
    "createdById" text,
    "createdAt" timestamptz not null default now(),
    "updatedAt" timestamptz not null default now(),
    "deletedAt" timestamptz
  );
  create index if not exists company_documents_co on company_documents ("companyId", "updatedAt");
  create unique index if not exists company_documents_template on company_documents ("companyId", template) where template is not null;
  create table if not exists company_document_versions (
    id text primary key,
    "documentId" text not null references company_documents(id) on delete cascade,
    version integer not null,
    key text not null,
    "contentType" text not null,
    "fileName" text not null,
    size integer not null,
    sha256 text not null,
    note text,
    "createdById" text,
    "createdByName" text,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists company_document_versions_doc on company_document_versions ("documentId", version);
  -- Which template version was in use when: an invoice or statement is always rebuilt with the template of the
  -- moment it was sent / approved, so changing a template never changes paperwork already sent. versionId null = built-in.
  create table if not exists template_activations (
    id text primary key,
    "companyId" text not null,
    kind text not null,
    "versionId" text,
    "byUserId" text,
    at timestamptz not null default clock_timestamp()
  );
  create index if not exists template_activations_co on template_activations ("companyId", kind, at);
  `);
  // AI reading of tickets and receipts: lumper, scale, fuel and other receipts (tickets.ts).
  await sql.unsafe(`
  alter table documents add column if not exists reading jsonb;
  alter table accessorials add column if not exists reading jsonb;
  alter table fuel_purchases add column if not exists reading jsonb;
  create table if not exists ticket_readings (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "userId" text,
    kind text not null,
    pages jsonb not null,
    reading jsonb not null,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists ticket_readings_co on ticket_readings ("companyId", "createdAt");
  `);
  // Driver paperwork by email (driver-email.ts): drivers' own addresses, emailed scans, requests emailed to drivers.
  await sql.unsafe(`
  alter table users add column if not exists emails jsonb not null default '[]'::jsonb;
  alter table users add column if not exists "emailLang" text;
  create index if not exists users_driver_emails on users using gin (emails) where role = 'driver';
  alter table documents add column if not exists source text;
  alter table documents add column if not exists "inboundEmailId" text;
  alter table documents add column if not exists "rescanEmailedAt" timestamptz;
  alter table documents add column if not exists mail jsonb;
  create index if not exists documents_inbound_email on documents ("inboundEmailId") where "inboundEmailId" is not null;
  alter table paperwork_requests add column if not exists "emailedAt" timestamptz;
  alter table paperwork_requests add column if not exists "emailedTo" jsonb;
  alter table inbound_emails add column if not exists "driverId" text;
  alter table inbound_emails add column if not exists "loadId" text;
  alter table inbound_emails add column if not exists "bodyText" text;
  alter table inbound_emails add column if not exists "replyStatus" text;
  alter table inbound_emails add column if not exists "replyText" text;
  create table if not exists driver_mail_tags (
    tag text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    kind text not null,
    "driverId" text not null,
    "loadId" text,
    "requestId" text,
    "documentId" text,
    "inboundEmailId" text,
    "createdAt" timestamptz not null default now(),
    "usedAt" timestamptz
  );
  `);
  // Per-broker detention terms and the broker notice (detention-notices.ts); missing POD pages (pagecheck.ts).
  await sql.unsafe(`
  alter table brokers add column if not exists "detentionTerms" jsonb;
  alter table brokers add column if not exists "podAllPages" boolean not null default false;
  alter table documents add column if not exists "pageCheck" jsonb;
  create table if not exists detention_notices (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "loadId" text not null references loads(id) on delete cascade,
    "stopKey" text not null,
    place text not null default '',
    "arrivedAt" timestamptz not null,
    "arrivedFrom" text not null,
    "freeEndsAt" timestamptz not null,
    "dueAt" timestamptz,
    "alertedAt" timestamptz,
    "sentAt" timestamptz,
    "sentById" text,
    "sentByName" text,
    "sentTo" jsonb,
    subject text,
    message text,
    "emailId" text,
    "createdAt" timestamptz not null default now(),
    unique ("loadId", "stopKey")
  );
  create index if not exists detention_notices_open on detention_notices ("companyId", "sentAt", "alertedAt");
  `);
  // Factor statement import (factor-import.ts) and the billing lag report (billing-lag.ts).
  await sql.unsafe(`
  alter table invoices add column if not exists "fundedFee" numeric(12,2);
  alter table invoices add column if not exists "reserveAmount" numeric(12,2);
  alter table invoices add column if not exists "factorProblem" text;
  alter table invoices add column if not exists "factorProblemAt" timestamptz;
  -- Column map per factor name, remembered from the last import.
  create table if not exists factor_maps (
    "companyId" text not null,
    factor text not null,
    mapping jsonb not null,
    "updatedAt" timestamptz not null default now(),
    primary key ("companyId", factor)
  );
  -- One uploaded (or emailed) statement: preview -> applied -> undone. The file is kept for the audit trail.
  create table if not exists factor_imports (
    id text primary key,
    "companyId" text not null,
    factor text not null,
    filename text not null,
    "fileKey" text,
    "fileHash" text not null,
    source text not null default 'upload',
    "fromAddr" text,
    status text not null default 'preview',
    "table" jsonb not null,
    mapping jsonb,
    summary jsonb,
    "createdBy" text,
    "createdAt" timestamptz not null default now(),
    "appliedBy" text,
    "appliedAt" timestamptz,
    "undoneBy" text,
    "undoneAt" timestamptz
  );
  create index if not exists factor_imports_co on factor_imports ("companyId", "createdAt");
  -- Each statement row applied to an invoice, with the invoice before and after (for undo). A row key is applied once.
  create table if not exists factor_applied (
    id text primary key,
    "companyId" text not null,
    "importId" text not null references factor_imports(id) on delete cascade,
    "invoiceId" text not null references invoices(id) on delete cascade,
    "rowKey" text not null,
    line integer not null,
    action text not null,
    fields jsonb not null,
    before jsonb not null,
    after jsonb not null,
    "createdAt" timestamptz not null default now(),
    "undoneAt" timestamptz
  );
  create unique index if not exists factor_applied_key on factor_applied ("companyId", "rowKey") where "undoneAt" is null;
  create index if not exists factor_applied_import on factor_applied ("importId");

  -- Billing lag: document history that survives replaced and deleted scans (uploaded, rescan asked, accepted, rejected).
  create table if not exists doc_events (
    id bigserial primary key,
    "companyId" text not null,
    "loadId" text not null references loads(id) on delete cascade,
    "documentId" text,
    "docType" text not null,
    kind text not null,
    note text,
    at timestamptz not null default now()
  );
  create index if not exists doc_events_load on doc_events ("loadId", at);
  create index if not exists doc_events_doc on doc_events ("documentId", kind);
  -- When an extra charge was approved or rejected.
  alter table accessorials add column if not exists "decidedAt" timestamptz;
  do $$ begin
    if not exists (select 1 from pg_proc where proname = 'hb_doc_event_v1') then
      create function hb_doc_event_v1() returns trigger language plpgsql as $f$
      begin
        if tg_op = 'INSERT' then
          if new."loadId" is not null then
            insert into doc_events ("companyId", "loadId", "documentId", "docType", kind, at) values (new."companyId", new."loadId", new.id, new.type, 'uploaded', coalesce(new."uploadedAt", now()));
          end if;
        elsif new."loadId" is not null then
          if new."loadId" is distinct from old."loadId" or new.type is distinct from old.type then
            insert into doc_events ("companyId", "loadId", "documentId", "docType", kind, at) values (new."companyId", new."loadId", new.id, new.type, 'uploaded', now());
          end if;
          if new."reviewStatus" is distinct from old."reviewStatus" and new."reviewStatus" in ('rescan', 'accepted', 'rejected') then
            insert into doc_events ("companyId", "loadId", "documentId", "docType", kind, note, at) values (new."companyId", new."loadId", new.id, new.type, new."reviewStatus", new."reviewNote", now());
          end if;
        end if;
        return new;
      end $f$;
    end if;
    if not exists (select 1 from pg_proc where proname = 'hb_acc_decided_v1') then
      create function hb_acc_decided_v1() returns trigger language plpgsql as $f$
      begin
        if tg_op = 'INSERT' then
          if new.status <> 'pending' and new."decidedAt" is null then new."decidedAt" := coalesce(new."reportedAt", now()); end if;
        elsif new.status is distinct from old.status then
          new."decidedAt" := case when new.status = 'pending' then null else now() end;
        end if;
        return new;
      end $f$;
    end if;
    if not exists (select 1 from pg_trigger where tgname = 'documents_events_v1') then
      create trigger documents_events_v1 after insert or update on documents for each row execute function hb_doc_event_v1();
    end if;
    if not exists (select 1 from pg_trigger where tgname = 'accessorials_decided_v1') then
      create trigger accessorials_decided_v1 before insert or update on accessorials for each row execute function hb_acc_decided_v1();
    end if;
  end $$;
  -- Back-fill what the tables already know: every scan on a load, its last review, and extras decided before an invoice.
  insert into doc_events ("companyId", "loadId", "documentId", "docType", kind, at)
    select d."companyId", d."loadId", d.id, d.type, 'uploaded', d."uploadedAt" from documents d
    where d."loadId" is not null and not exists (select 1 from doc_events e where e."documentId" = d.id and e.kind = 'uploaded');
  insert into doc_events ("companyId", "loadId", "documentId", "docType", kind, note, at)
    select d."companyId", d."loadId", d.id, d.type, d."reviewStatus", d."reviewNote", d."reviewedAt" from documents d
    where d."loadId" is not null and d."reviewedAt" is not null and d."reviewStatus" in ('rescan', 'accepted', 'rejected')
      and not exists (select 1 from doc_events e where e."documentId" = d.id and e.kind = d."reviewStatus");
  update accessorials a set "decidedAt" = greatest(a."reportedAt", (select min(i."createdAt") from invoices i where i."loadId" = a."loadId"))
    where a.status <> 'pending' and a."decidedAt" is null and exists (select 1 from invoices i where i."loadId" = a."loadId");
  `);
}

/**
 * Track plan: drivers' on-duty switch and the phone points sent while on duty (no load needed), thinned to one per
 * driver per minute and purged after the company's GPS retention days; per-truck tracking links (like plan 08's, with
 * an expiry the office picks).
 */
async function migrateTrackPlan() {
  await sql.unsafe(`
  alter table users add column if not exists "onDutyAt" timestamptz;
  create table if not exists duty_events (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "userId" text not null references users(id) on delete cascade,
    kind text not null check (kind in ('on', 'off')),
    reason text,
    at timestamptz not null default now()
  );
  create index if not exists duty_events_user on duty_events ("userId", at);
  create table if not exists duty_locations (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "userId" text not null references users(id) on delete cascade,
    "truckId" text references trucks(id) on delete set null,
    at timestamptz not null,
    slot bigint not null,
    lat double precision not null,
    lng double precision not null,
    "accuracyM" double precision,
    "speedMps" double precision,
    heading double precision,
    "receivedAt" timestamptz not null default now()
  );
  create unique index if not exists duty_locations_slot on duty_locations ("userId", slot);
  create index if not exists duty_locations_truck on duty_locations ("truckId", at);
  create index if not exists duty_locations_purge on duty_locations (at);
  create table if not exists truck_links (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    "truckId" text not null references trucks(id) on delete cascade,
    "tokenHash" text not null unique,
    "createdBy" text,
    "createdAt" timestamptz not null default now(),
    "expiresAt" timestamptz not null,
    "revokedAt" timestamptz,
    "revokedBy" text,
    note text not null default '',
    views integer not null default 0,
    "lastViewedAt" timestamptz
  );
  create index if not exists truck_links_truck on truck_links ("truckId", "createdAt");
  -- Nearest city for a ~10 km square (HERE reverse geocode), kept 30 days so a truck card costs a lookup at most once per square.
  create table if not exists near_cities (
    grid text primary key,
    name text,
    lat double precision,
    lng double precision,
    "fetchedAt" timestamptz not null default now()
  );
  `);
}

const NUMERIC = new Set(['rate', 'driverPay', 'coDriverPay', 'amountPaid', 'fundedAmount', 'fundedFee', 'reserveAmount', 'fuelSurcharge', 'quantity', 'customerRate', 'driverRate', 'total']);

/** Normalise a row: numeric strings -> numbers, Dates -> ISO strings, null -> undefined. */
export function row<T = any>(r: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === null || v === undefined) continue;
    if (v instanceof Date) out[k] = v.toISOString();
    else if (NUMERIC.has(k)) out[k] = Number(v);
    else if (typeof v === 'string' && (k === 'pages' || k === 'check' || k === 'receipt' || k === 'lines' || k === 'settings' || k === 'data' || k === 'invoiceIds' || k === 'fields' || k === 'stops' || k === 'body' || k === 'types' || k === 'pageKeys' || k === 'lowConfidence' || k === 'to' || k === 'inboundRetired' || k === 'fmcsa' || k === 'emailedTo' || k === 'esign' || k === 'detail' || k === 'emails' || k === 'evidence' || k === 'detentionTerms' || k === 'pageCheck' || k === 'sentTo')) out[k] = JSON.parse(v);
    else out[k] = v;
  }
  return out as T;
}
export const rows = <T = any>(rs: Record<string, unknown>[]) => rs.map((r) => row<T>(r));

export const json = (v: unknown) => JSON.stringify(v ?? null);

let n = 0;
export const id = (p: string) => `${p}_${Date.now().toString(36)}${(n++ % 1296).toString(36).padStart(2, '0')}${Math.random().toString(36).slice(2, 6)}`;

/**
 * Route optimization: travel-time matrix cache (HERE Matrix Routing), toll/fuel route options cache, saved daily
 * route plans, and per-truck fuel economy and capacity.
 */
async function migrateRouting() {
  await sql.unsafe(`
  create table if not exists route_matrix_cache (
    hash text primary key,
    seconds integer not null,
    meters integer not null,
    provider text not null,
    "fetchedAt" timestamptz not null default now()
  );
  create table if not exists route_cost_cache (
    hash text primary key,
    data jsonb not null,
    "fetchedAt" timestamptz not null default now()
  );
  create table if not exists route_plans (
    id text primary key,
    "companyId" text not null references companies(id) on delete cascade,
    day date not null,
    input jsonb not null,
    result jsonb not null,
    "createdBy" text,
    "createdAt" timestamptz not null default now(),
    "committedAt" timestamptz,
    committed jsonb
  );
  create index if not exists route_plans_day on route_plans ("companyId", day);
  alter table trucks add column if not exists mpg numeric(5,2);
  alter table trucks add column if not exists "capacityPallets" integer;
  alter table trucks add column if not exists "capacityLbs" integer;
  `);
}

/** In-app feedback (api/src/feedback.ts): one row per item; companyId null = sent from the sign-in screen. */
async function migrateFeedback() {
  await sql.unsafe(`
  create table if not exists feedback (
    id text primary key,
    "companyId" text references companies(id) on delete cascade,
    "companyName" text,
    "planKey" text,
    "planStatus" text,
    "userId" text,
    "userName" text,
    "userEmail" text,
    role text not null,
    email text,
    type text not null check (type in ('bug', 'idea', 'change', 'question', 'praise')),
    message text not null,
    trying text,
    impact text check (impact in ('nice', 'slows', 'blocks')),
    "contactOk" boolean not null default false,
    route text,
    screen text,
    tab text,
    context jsonb not null default '{}'::jsonb,
    "screenshotKey" text,
    "clientKey" text,
    "ipHash" text,
    demo boolean not null default false,
    status text not null default 'new' check (status in ('new', 'triaged', 'planned', 'done', 'wont_do')),
    notes text,
    reply text,
    "statusChangedAt" timestamptz,
    "emailedAt" timestamptz,
    "notifiedAt" timestamptz,
    "notifiedStatus" text,
    "createdAt" timestamptz not null default now(),
    "updatedAt" timestamptz not null default now()
  );
  create index if not exists feedback_company on feedback ("companyId", "createdAt");
  create index if not exists feedback_user on feedback ("userId", "createdAt");
  create index if not exists feedback_status on feedback (status, "createdAt");
  create index if not exists feedback_ip on feedback ("ipHash", "createdAt");
  create unique index if not exists feedback_client_key on feedback ("companyId", "userId", "clientKey") where "clientKey" is not null;
  `);
}

/**
 * Books (plan 17): HaulBook's own double-entry ledger. Integer cents, signed lines (+ debit, - credit).
 * Entries and lines never change: a mistake is fixed with a reversing entry. Every entry balances (checked at commit).
 * Deletes are refused unless the session sets hb.books_purge = 'on' (the company purge job).
 */
async function migrateBooks() {
  await sql.unsafe(`
  create table if not exists books_settings (
    "companyId" text primary key references companies(id),
    "closedThrough" date,
    "lastSyncAt" timestamptz,
    "createdAt" timestamptz not null default now()
  );
  create table if not exists books_accounts (
    id text primary key,
    "companyId" text not null references companies(id),
    code text not null,
    name text not null,
    type text not null check (type in ('asset', 'liability', 'equity', 'income', 'expense')),
    purpose text,
    active boolean not null default true,
    "createdAt" timestamptz not null default now(),
    unique ("companyId", code)
  );
  create unique index if not exists books_accounts_purpose on books_accounts ("companyId", purpose) where purpose is not null;
  create table if not exists books_entries (
    id text primary key,
    "companyId" text not null references companies(id),
    date date not null,
    description text not null default '',
    -- sync (from HaulBook events, keyed by sourceKey) | journal | reverse | opening
    source text not null,
    "sourceKey" text,
    "reversesId" text references books_entries(id),
    "actorId" text,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists books_entries_reverses on books_entries ("reversesId") where "reversesId" is not null;
  create index if not exists books_entries_key on books_entries ("companyId", "sourceKey");
  create index if not exists books_entries_date on books_entries ("companyId", date);
  create table if not exists books_lines (
    id text primary key,
    "companyId" text not null references companies(id),
    "entryId" text not null references books_entries(id),
    "accountId" text not null references books_accounts(id),
    "amountCents" bigint not null check ("amountCents" <> 0 and abs("amountCents") <= 100000000000),
    memo text not null default '',
    "truckId" text,
    "loadId" text,
    "driverId" text
  );
  create index if not exists books_lines_entry on books_lines ("entryId");
  create index if not exists books_lines_account on books_lines ("companyId", "accountId");
  create index if not exists books_lines_truck on books_lines ("companyId", "truckId") where "truckId" is not null;
  create index if not exists books_lines_load on books_lines ("companyId", "loadId") where "loadId" is not null;
  do $$ begin
    if not exists (select 1 from pg_proc where proname = 'hb_books_immutable_v1') then
      create function hb_books_immutable_v1() returns trigger language plpgsql as $f$
      begin
        if tg_op = 'DELETE' and current_setting('hb.books_purge', true) = 'on' then return old; end if;
        raise exception 'Books entries cannot be changed or deleted. Post a reversal instead.';
      end $f$;
    end if;
    if not exists (select 1 from pg_proc where proname = 'hb_books_balanced_v1') then
      create function hb_books_balanced_v1() returns trigger language plpgsql as $f$
      declare total bigint; n integer;
      begin
        select coalesce(sum("amountCents"), 0), count(*) into total, n from books_lines where "entryId" = new."entryId";
        if total <> 0 or n < 2 then raise exception 'Books entry % does not balance (% cents over % lines).', new."entryId", total, n; end if;
        return null;
      end $f$;
    end if;
    if not exists (select 1 from pg_trigger where tgname = 'books_entries_immutable_v1') then
      create trigger books_entries_immutable_v1 before update or delete on books_entries for each row execute function hb_books_immutable_v1();
    end if;
    if not exists (select 1 from pg_trigger where tgname = 'books_lines_immutable_v1') then
      create trigger books_lines_immutable_v1 before update or delete on books_lines for each row execute function hb_books_immutable_v1();
    end if;
    if not exists (select 1 from pg_trigger where tgname = 'books_lines_balanced_v1') then
      create constraint trigger books_lines_balanced_v1 after insert on books_lines deferrable initially deferred
        for each row execute function hb_books_balanced_v1();
    end if;
  end $$;
  `);
}

/**
 * Books phase 2a (plan 17): bank and card registers, expenses paid now, bank and card statement import with a review
 * queue (match, add, exclude), category rules, and statement reconciliation.
 */
async function migrateBooksBank() {
  await sql.unsafe(`
  alter table books_accounts add column if not exists register text check (register in ('bank', 'card'));
  update books_accounts set register = 'bank' where purpose = 'bank' and register is null;
  update books_accounts set register = 'card' where purpose = 'fuel-card' and register is null;
  create table if not exists books_expenses (
    id text primary key,
    "companyId" text not null references companies(id),
    date date not null,
    payee text not null default '',
    "fundingAccountId" text not null references books_accounts(id),
    "totalCents" bigint not null check ("totalCents" > 0),
    lines jsonb not null,
    memo text not null default '',
    reference text not null default '',
    "entryId" text not null references books_entries(id),
    "voidedAt" timestamptz,
    "voidEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists books_expenses_company on books_expenses ("companyId", date desc);
  create table if not exists books_bank_imports (
    id text primary key,
    "companyId" text not null references companies(id),
    "accountId" text not null references books_accounts(id),
    filename text not null default '',
    format text not null,
    rows integer not null,
    "newRows" integer not null,
    "duplicateRows" integer not null,
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create table if not exists books_bank_lines (
    id text primary key,
    "companyId" text not null references companies(id),
    "accountId" text not null references books_accounts(id),
    "importId" text references books_bank_imports(id),
    -- id:<bank id> | ofx:<FITID> | row:<hash of date, description, amount>:<count in its file>
    "sourceKey" text not null,
    date date not null,
    description text not null default '',
    -- + money into the account (a debit to it), - money out
    "amountCents" bigint not null check ("amountCents" <> 0),
    state text not null default 'review' check (state in ('review', 'matched', 'added', 'excluded')),
    -- added: the entry it made
    "entryId" text references books_entries(id),
    "createdAt" timestamptz not null default now(),
    unique ("accountId", "sourceKey")
  );
  create index if not exists books_bank_lines_queue on books_bank_lines ("companyId", "accountId", state, date);
  -- Which register lines a bank line stands for (one, or a group that adds up to it). A register line is linked once.
  create table if not exists books_bank_matches (
    "lineId" text primary key references books_lines(id),
    "bankLineId" text not null references books_bank_lines(id),
    "companyId" text not null references companies(id)
  );
  create index if not exists books_bank_matches_bank on books_bank_matches ("bankLineId");
  create table if not exists books_bank_rules (
    id text primary key,
    "companyId" text not null references companies(id),
    "accountId" text references books_accounts(id),
    phrase text not null,
    direction text not null default 'either' check (direction in ('in', 'out', 'either')),
    "categoryAccountId" text not null references books_accounts(id),
    "truckId" text,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists books_bank_rules_unique on books_bank_rules ("companyId", coalesce("accountId", ''), lower(phrase), direction);
  create table if not exists books_reconciliations (
    id text primary key,
    "companyId" text not null references companies(id),
    "accountId" text not null references books_accounts(id),
    "statementDate" date not null,
    "openingCents" bigint not null,
    "endingCents" bigint not null,
    "createdBy" text,
    "createdAt" timestamptz not null default now(),
    unique ("accountId", "statementDate")
  );
  create table if not exists books_reconciled (
    "lineId" text primary key references books_lines(id),
    "companyId" text not null references companies(id),
    "reconciliationId" text not null references books_reconciliations(id)
  );
  create index if not exists books_reconciled_rec on books_reconciled ("reconciliationId");
  `);
}

/**
 * Books phase 2b (plan 17): vendors, bills and bill payments (A/P), invoice credit memos and short-pay write-offs,
 * the account each driver advance was paid from, and the document a ledger line belongs to (for A/P, A/R per invoice
 * and cash-basis reports).
 */
async function migrateBooksPayables() {
  await sql.unsafe(`
  -- The document a line belongs to: bill:<id> or invoice:<id> on payable and receivable lines. Sync lines don't
  -- carry it; books_doc_v1 derives theirs from the entry's sourceKey.
  alter table books_lines add column if not exists "docKey" text;
  create index if not exists books_lines_doc on books_lines ("companyId", "docKey") where "docKey" is not null;
  do $$ begin
    if not exists (select 1 from pg_proc where proname = 'books_doc_v1') then
      create function books_doc_v1(sk text, dk text) returns text language sql immutable as $f$
        select coalesce(dk, case
          when sk ~ '^(invoice|funded|paid|reserve):' then 'invoice:' || substr(sk, strpos(sk, ':') + 1)
          when sk ~ '^(settlement|settlement-paid):' then 'settlement:' || substr(sk, strpos(sk, ':') + 1)
        end)
      $f$;
    end if;
  end $$;
  create table if not exists books_vendors (
    id text primary key,
    "companyId" text not null references companies(id),
    name text not null,
    "termsDays" integer check ("termsDays" between 0 and 365),
    active boolean not null default true,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists books_vendors_name on books_vendors ("companyId", lower(name));
  create table if not exists books_bills (
    id text primary key,
    "companyId" text not null references companies(id),
    "vendorId" text not null references books_vendors(id),
    number text not null default '',
    date date not null,
    "dueDate" date not null,
    "totalCents" bigint not null check ("totalCents" > 0),
    lines jsonb not null,
    memo text not null default '',
    "entryId" text not null references books_entries(id),
    "voidedAt" timestamptz,
    "voidEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists books_bills_number on books_bills ("companyId", "vendorId", lower(number)) where number <> '' and "voidedAt" is null;
  create index if not exists books_bills_company on books_bills ("companyId", "dueDate");
  create table if not exists books_bill_payments (
    id text primary key,
    "companyId" text not null references companies(id),
    "vendorId" text not null references books_vendors(id),
    date date not null,
    "fundingAccountId" text not null references books_accounts(id),
    "totalCents" bigint not null check ("totalCents" > 0),
    reference text not null default '',
    memo text not null default '',
    "entryId" text not null references books_entries(id),
    "voidedAt" timestamptz,
    "voidEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists books_bill_payments_company on books_bill_payments ("companyId", date desc);
  create table if not exists books_bill_applications (
    "paymentId" text not null references books_bill_payments(id),
    "billId" text not null references books_bills(id),
    "companyId" text not null references companies(id),
    "amountCents" bigint not null check ("amountCents" > 0),
    primary key ("paymentId", "billId")
  );
  create index if not exists books_bill_applications_bill on books_bill_applications ("billId");
  create table if not exists books_invoice_adjustments (
    id text primary key,
    "companyId" text not null references companies(id),
    "invoiceId" text not null references invoices(id),
    kind text not null check (kind in ('credit', 'write-off')),
    date date not null,
    "amountCents" bigint not null check ("amountCents" > 0),
    "accountId" text not null references books_accounts(id),
    reason text not null default '',
    "entryId" text not null references books_entries(id),
    "voidedAt" timestamptz,
    "voidEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists books_invoice_adjustments_invoice on books_invoice_adjustments ("companyId", "invoiceId");
  -- How a driver advance was paid, when not from Operating checking on the day it was recorded: the register (an
  -- express code on the fuel card) and the day the money left (the bank line's date).
  create table if not exists books_advance_funding (
    "deductionId" text primary key,
    "companyId" text not null references companies(id),
    "accountId" text references books_accounts(id),
    date date
  );
  -- Escrow returns reach the driver as an adjustment on the next statement. Mark them so Books posts them against
  -- Driver escrow held; ones made before this carry the "Escrow returned" note escrowOut gives them.
  update deductions set source = 'escrow' where kind = 'adjustment' and source = 'office' and "sourceRef" is null and note like 'Escrow returned%';
  `);
}

/**
 * Books phase 3 (plan 17): fixed assets (trucks, trailers) with depreciation schedules, equipment loans and their
 * payments, HVUT (Form 2290) payments, 1099 flags on vendors, and tax worksheet line mappings.
 */
async function migrateBooksAssets() {
  await sql.unsafe(`
  create table if not exists books_assets (
    id text primary key,
    "companyId" text not null references companies(id),
    name text not null,
    kind text not null default 'truck' check (kind in ('truck', 'trailer', 'other')),
    "truckId" text,
    "acquiredOn" date not null,
    "costCents" bigint not null check ("costCents" > 0),
    "salvageCents" bigint not null default 0 check ("salvageCents" >= 0),
    method text not null check (method in ('straight-line', 'double-declining', 'macrs-3', 'macrs-5', 'macrs-7')),
    "lifeMonths" integer not null check ("lifeMonths" between 1 and 600),
    -- An asset owned before Books: depreciation through openingDate came in with it.
    "openingDate" date,
    "priorCents" bigint not null default 0 check ("priorCents" >= 0),
    "entryId" text not null references books_entries(id),
    "loanId" text,
    "voidedAt" timestamptz,
    "voidEntryId" text references books_entries(id),
    "disposedOn" date,
    "proceedsCents" bigint,
    "disposalEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists books_assets_company on books_assets ("companyId");
  create table if not exists books_loans (
    id text primary key,
    "companyId" text not null references companies(id),
    lender text not null,
    name text not null default '',
    "assetId" text,
    "truckId" text,
    "principalCents" bigint not null check ("principalCents" > 0),
    "rateBp" integer not null check ("rateBp" between 0 and 10000),
    "termMonths" integer not null check ("termMonths" between 1 and 600),
    "paymentCents" bigint not null check ("paymentCents" > 0),
    "startDate" date not null,
    "firstPaymentDate" date not null,
    funding text not null check (funding in ('asset', 'cash', 'opening')),
    "entryId" text references books_entries(id),
    "voidedAt" timestamptz,
    "voidEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists books_loans_company on books_loans ("companyId");
  create table if not exists books_loan_payments (
    id text primary key,
    "companyId" text not null references companies(id),
    "loanId" text not null references books_loans(id),
    date date not null,
    "amountCents" bigint not null check ("amountCents" > 0),
    "interestCents" bigint not null check ("interestCents" >= 0),
    "principalCents" bigint not null check ("principalCents" >= 0),
    "fundingAccountId" text not null references books_accounts(id),
    "entryId" text not null references books_entries(id),
    "voidedAt" timestamptz,
    "voidEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists books_loan_payments_loan on books_loan_payments ("loanId", date);
  create table if not exists books_hvut (
    id text primary key,
    "companyId" text not null references companies(id),
    -- The tax period starting July 1 of this year.
    "periodYear" integer not null check ("periodYear" between 2000 and 2100),
    "paidOn" date not null,
    "fundingAccountId" text not null references books_accounts(id),
    lines jsonb not null,
    "totalCents" bigint not null check ("totalCents" >= 0),
    "entryId" text references books_entries(id),
    "voidedAt" timestamptz,
    "voidEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create index if not exists books_hvut_company on books_hvut ("companyId", "periodYear");
  alter table books_vendors add column if not exists "is1099" boolean not null default false;
  alter table books_vendors add column if not exists "w9OnFile" boolean not null default false;
  create table if not exists books_tax_mappings (
    "companyId" text not null references companies(id),
    form text not null,
    "accountId" text not null references books_accounts(id),
    -- null: deliberately left off the worksheet
    line text,
    primary key ("companyId", form, "accountId")
  );
  `);
}

/** Books phase 4 (plan 17): payroll for office staff, the QuickBooks cutover, and month closes. */
async function migrateBooksClose() {
  await sql.unsafe(`
  create table if not exists books_employees (
    id text primary key,
    "companyId" text not null references companies(id),
    name text not null,
    title text not null default '',
    "userId" text,
    active boolean not null default true,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists books_employees_name on books_employees ("companyId", lower(name));
  create table if not exists books_payroll_runs (
    id text primary key,
    "companyId" text not null references companies(id),
    "payDate" date not null,
    "periodStart" date not null,
    "periodEnd" date not null,
    reference text not null,
    provider text not null default '',
    "fundingAccountId" text not null references books_accounts(id),
    "taxesPaidNow" boolean not null default false,
    lines jsonb not null,
    "grossCents" bigint not null,
    "withheldCents" bigint not null,
    "deductionsCents" bigint not null,
    "employerCents" bigint not null,
    "netCents" bigint not null,
    "entryId" text not null references books_entries(id),
    "voidedAt" timestamptz,
    "voidEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create unique index if not exists books_payroll_runs_ref on books_payroll_runs ("companyId", lower(reference)) where "voidedAt" is null;
  create table if not exists books_payroll_remittances (
    id text primary key,
    "companyId" text not null references companies(id),
    date date not null,
    "fundingAccountId" text not null references books_accounts(id),
    "taxesCents" bigint not null default 0,
    "deductionsCents" bigint not null default 0,
    memo text not null default '',
    "entryId" text not null references books_entries(id),
    "voidedAt" timestamptz,
    "voidEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create table if not exists books_cutovers (
    id text primary key,
    "companyId" text not null references companies(id),
    date date not null,
    source text not null check (source in ('quickbooks', 'file')),
    lines jsonb not null,
    "billIds" jsonb not null default '[]'::jsonb,
    "entryId" text references books_entries(id),
    "undoneAt" timestamptz,
    "undoEntryId" text references books_entries(id),
    "createdBy" text,
    "createdAt" timestamptz not null default now()
  );
  create table if not exists books_month_closes (
    "companyId" text not null references companies(id),
    period text not null,
    "closedAt" timestamptz not null default now(),
    "closedBy" text,
    summary jsonb not null,
    primary key ("companyId", period)
  );
  `);
  // Security fixes from the December 2026 audit.
  await sql.unsafe(`
  -- Wrong PINs and passwords are counted on the user record itself (auth.ts takeTry).
  alter table users add column if not exists "failedLogins" integer not null default 0;
  alter table users add column if not exists "failedSince" timestamptz;
  alter table users add column if not exists "lockedUntil" timestamptz;
  -- Raised to end every session of the user (auth.ts endSessions).
  alter table users add column if not exists "sessionEpoch" integer not null default 0;
  -- A proven email address (confirm.ts). Logins that existed before this was added count as proven: the column is
  -- added with a default of now, which fills the existing rows once, and the default is then removed.
  alter table users add column if not exists "emailVerifiedAt" timestamptz default now();
  alter table users alter column "emailVerifiedAt" drop default;
  -- One-time link tokens: password reset, email confirmation, invitation.
  alter table password_resets add column if not exists kind text not null default 'reset';
  alter table password_resets add column if not exists "createdAt" timestamptz not null default now();
  -- Daily use of AI reads and email per company (usage.ts).
  create table if not exists usage_daily (
    "companyId" text not null references companies(id) on delete cascade,
    day date not null,
    kind text not null,
    n integer not null default 0,
    primary key ("companyId", day, kind)
  );
  `);
}
