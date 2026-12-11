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
  `);
  await migrateTrucksAndMileage();
  await migrateTelematics();
  await migrateIfta();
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

const NUMERIC = new Set(['rate', 'driverPay', 'amountPaid', 'fundedAmount', 'quantity', 'customerRate', 'driverRate', 'total']);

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
