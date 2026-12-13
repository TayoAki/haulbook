// Books sync (plan 17): HaulBook's own records drive the ledger. HaulBook already keeps every money event as state on
// its rows (an invoice's status, fundedAt and amountPaid; a settlement's status; a fuel purchase's status and paidBy).
// For each source object we build the DESIRED ledger lines of each component, compare them with what is already POSTED
// under that component's key (entries with source 'sync'), and post only the difference. So every path that changes
// those rows (sending, factor import and its undo, QuickBooks payments, settlement voids) is reflected on the next
// sweep without hooking each route. A component that no longer applies is reversed the same way.
//
//   invoice:<id>            Dr A/R / Cr linehaul + accessorial revenue          (invoice no longer a draft)
//   funded:<id>             Dr bank (advance), factoring fees, factor reserve / Cr A/R   (factored and funded)
//   reserve:<id>            Dr bank / Cr factor reserve                          (factored, funded and paid)
//   paid:<id>               Dr bank / Cr A/R amountPaid                          (paid without a factor advance)
//   settlement:<id>         Dr driver pay, reimbursements / Cr deductions, driver pay payable   (approved or paid)
//   settlement-paid:<id>    Dr driver pay payable / Cr bank                     (paid)
//   fuel:<id>               Dr fuel / Cr fuel card payable                       (confirmed, paid by the company)
//   ifta:<quarter>          Dr IFTA fuel tax / Cr bank                           (amount paid at filing)
//   advance:<deduction>     Dr driver advances / Cr the register it was paid from (a cash advance recorded, phase 2b)
//   escrow-applied:<id>     Dr driver escrow held / Cr other income              (escrow kept for a charge, phase 2b)
//   depreciation:<asset>:<YYYY-MM>  Dr depreciation / Cr accumulated depreciation (each month ended, phase 3)
import { accountsByPurpose, ensureBooks, localDay, lockBooks, nextDay, postIn, toCents } from './books';
import { assetRowOf, postedMonths } from './books-depreciation';
import { sql } from './db';

type Tx = any;

/** One desired ledger line, by account purpose (or a given account), with its dimensions. */
export interface Want { purpose: string; accountId?: string; cents: number; truckId?: string | null; loadId?: string | null; driverId?: string | null; memo?: string }
export interface Component { key: string; date: string; description: string; lines: Want[] }

const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
const settingsOf = (v: unknown): any => {
  const s = parse(v);
  return typeof s === 'string' ? JSON.parse(s) : s ?? {};
};

// ---------------------------------------------------------------- desired state (pure)

export interface InvoiceRow {
  id: string; number: string; status: string; total: unknown; lines: unknown;
  sentAt?: unknown; exportedAt?: unknown; createdAt: unknown;
  fundedAt?: unknown; fundedAmount?: unknown; fundedFee?: unknown; reserveAmount?: unknown;
  paidAt?: unknown; amountPaid?: unknown; billedTo?: string | null;
  loadId: string; loadNumber?: string; truckId?: string | null; driverId?: string | null;
}

const day = (v: unknown, tz: string) => localDay(v instanceof Date ? v : String(v), tz);

/** The ledger components of one invoice (accrual basis). */
export function invoiceComponents(i: InvoiceRow, billingMode: string, tz: string, today: string): Component[] {
  // A voided invoice (void and reissue) never happened in the books: what it posted is reversed.
  if (i.status === 'draft' || i.status === 'void') return [];
  const dims = { truckId: i.truckId ?? null, loadId: i.loadId, driverId: i.driverId ?? null };
  const label = `Invoice ${i.number}${i.loadNumber ? ` · load ${i.loadNumber}` : ''}`;
  const out: Component[] = [];
  const total = toCents(i.total);
  if (total !== 0) {
    const lines = (parse(i.lines) as { kind?: string; amount?: number }[] | null) ?? [];
    const linehaul = lines.filter((l) => l.kind !== 'accessorial').reduce((s, l) => s + toCents(l.amount), 0);
    out.push({
      key: `invoice:${i.id}`, date: day(i.sentAt ?? i.exportedAt ?? i.createdAt, tz), description: label,
      lines: [
        { purpose: 'ar', cents: total, ...dims },
        { purpose: 'linehaul', cents: -linehaul, ...dims },
        { purpose: 'accessorial', cents: -(total - linehaul), ...dims },
      ],
    });
  }
  const factored = i.billedTo === 'factor' || !!i.fundedAt || (!i.billedTo && billingMode !== 'direct');
  const paid = i.status === 'paid';
  let reserve = 0;
  if (i.fundedAt) {
    const advance = toCents(i.fundedAmount ?? i.total), fee = toCents(i.fundedFee ?? 0);
    reserve = i.reserveAmount != null ? toCents(i.reserveAmount) : Math.max(0, total - advance - fee);
    out.push({
      key: `funded:${i.id}`, date: day(i.fundedAt, tz), description: `${label}: funded by the factor`,
      lines: [
        { purpose: 'bank', cents: advance, ...dims },
        { purpose: 'factoring-fees', cents: fee, ...dims },
        { purpose: 'factor-reserve', cents: reserve, ...dims },
        { purpose: 'ar', cents: -(advance + fee + reserve), ...dims },
      ],
    });
    if (paid && reserve) {
      out.push({
        key: `reserve:${i.id}`, date: day(i.paidAt ?? today, tz), description: `${label}: reserve released`,
        lines: [{ purpose: 'bank', cents: reserve, ...dims }, { purpose: 'factor-reserve', cents: -reserve, ...dims }],
      });
    }
  } else {
    // Paid without a factor advance: billed straight to the broker, or a factor that paid in one go.
    const amount = i.amountPaid != null ? toCents(i.amountPaid) : paid ? total : 0;
    if (amount) {
      out.push({
        key: `paid:${i.id}`, date: i.paidAt ? day(i.paidAt, tz) : today, description: `${label}: payment${factored ? ' from the factor' : ''}`,
        lines: [{ purpose: 'bank', cents: amount, ...dims }, { purpose: 'ar', cents: -amount, ...dims }],
      });
    }
  }
  return out;
}

export interface SettlementRow {
  id: string; number: string; status: string; lines: unknown; driverId: string; driverName?: string; payType?: string | null;
  approvedAt?: unknown; paidAt?: unknown; createdAt: unknown;
}

/** Where a settlement line goes. Deductions are negative lines, so they land as credits. */
export function settlementPurpose(line: { key?: string; kind: string; deductionId?: string }, payType: string | null | undefined,
  deductions: Map<string, { kind: string; source: string }>, extras: Map<string, string>): string {
  const pay = payType === 'employee' ? 'driver-pay-employee' : 'driver-pay-contractor';
  if (line.kind === 'reimbursement') {
    if (line.key?.startsWith('fuel:')) return 'fuel';
    if (line.key?.startsWith('extra:')) {
      const t = extras.get(line.key.slice(6));
      return t === 'lumper' ? 'lumper' : t === 'fuel' ? 'fuel' : 'reimbursements';
    }
    return 'reimbursements';
  }
  // An escrow return reaches the driver as an adjustment; it comes out of escrow held, not driver pay (phase 2b).
  if (line.kind === 'adjustment' && line.deductionId && deductions.get(line.deductionId)?.source === 'escrow') return 'escrow';
  if (line.kind === 'deduction') {
    const d = line.deductionId ? deductions.get(line.deductionId) : undefined;
    if (d?.kind === 'escrow') return 'escrow';
    if (d?.kind === 'advance') return 'driver-advances';
    if (d?.kind === 'chargeback' && d.source === 'fuel_card') return 'fuel';
    return 'other-income';
  }
  return pay; // load pay, extras, adjustments
}

export function settlementComponents(s: SettlementRow, deductions: Map<string, { kind: string; source: string }>, extras: Map<string, string>, tz: string, today: string,
  truckOf: (line: { key?: string; loadId?: string }) => string | null = () => null): Component[] {
  if (s.status !== 'approved' && s.status !== 'paid') return [];
  const lines = (parse(s.lines) as { key?: string; kind: string; amount: number; loadId?: string; deductionId?: string; label?: string }[] | null) ?? [];
  const wants: Want[] = lines.map((l) => ({
    purpose: settlementPurpose(l, s.payType, deductions, extras), cents: toCents(l.amount), driverId: s.driverId, loadId: l.loadId ?? null, truckId: truckOf(l), memo: l.label,
  }));
  const net = wants.reduce((sum, w) => sum + w.cents, 0);
  const label = `Settlement ${s.number}${s.driverName ? ` · ${s.driverName}` : ''}`;
  const out: Component[] = [{
    key: `settlement:${s.id}`, date: day(s.approvedAt ?? s.createdAt, tz), description: label,
    lines: [...wants, { purpose: 'driver-pay-payable', cents: -net, driverId: s.driverId }],
  }];
  if (s.status === 'paid' && net) {
    out.push({
      key: `settlement-paid:${s.id}`, date: s.paidAt ? day(s.paidAt, tz) : today, description: `${label}: paid`,
      lines: [{ purpose: 'driver-pay-payable', cents: net, driverId: s.driverId }, { purpose: 'bank', cents: -net, driverId: s.driverId }],
    });
  }
  return out;
}

// ---------------------------------------------------------------- the sweep

/** Every component HaulBook's records call for, for one company. */
export async function desiredFor(companyId: string, tz: string, today: string): Promise<Component[]> {
  const [co] = await sql`select settings from companies where id = ${companyId}`;
  const billingMode = settingsOf(co?.settings)?.billingMode === 'direct' ? 'direct' : 'factor';
  const out: Component[] = [];

  const invoices = await sql`select i.id, i.number, i.status, i.total, i.lines, i."sentAt", i."exportedAt", i."createdAt",
      i."fundedAt", i."fundedAmount", i."fundedFee", i."reserveAmount", i."paidAt", i."amountPaid", i."billedTo",
      l.id as "loadId", l."loadNumber", l."truckId", l."driverId"
    from invoices i join loads l on l.id = i."loadId" where i."companyId" = ${companyId} and i.status <> 'draft'`;
  for (const i of invoices) out.push(...invoiceComponents(i as InvoiceRow, billingMode, tz, today));

  const settlements = await sql`select s.id, s.number, s.status, s.lines, s."driverId", s."approvedAt", s."paidAt", s."createdAt", u.name as "driverName", u."payType"
    from settlements s join users u on u.id = s."driverId" where s."companyId" = ${companyId} and s.status in ('approved', 'paid')`;
  if (settlements.length) {
    const deductions = new Map<string, { kind: string; source: string }>(
      (await sql`select id, kind, source from deductions where "companyId" = ${companyId}`).map((d: any) => [d.id, { kind: d.kind, source: d.source }]));
    const extras = new Map<string, string>(
      (await sql`select id, type from accessorials where "companyId" = ${companyId}`).map((a: any) => [a.id, a.type]));
    // Pay on a load goes to that load's truck, driver-paid fuel to the purchase's truck, so profit by truck includes them.
    const loadTruck = new Map<string, string>(
      (await sql`select id, "truckId" from loads where "companyId" = ${companyId} and "truckId" is not null`).map((l: any) => [l.id, l.truckId]));
    const fuelTruck = new Map<string, string>(
      (await sql`select id, "truckId" from fuel_purchases where "companyId" = ${companyId} and "truckId" is not null`).map((f: any) => [f.id, f.truckId]));
    const truckOf = (l: { key?: string; loadId?: string }) =>
      (l.loadId ? loadTruck.get(l.loadId) : l.key?.startsWith('fuel:') ? fuelTruck.get(l.key.slice(5)) : undefined) ?? null;
    for (const s of settlements) out.push(...settlementComponents(s as SettlementRow, deductions, extras, tz, today, truckOf));
  }

  const fuel = await sql`select id, "truckId", "driverId", "loadId", "purchasedAt", "totalAmount", jurisdiction from fuel_purchases
    where "companyId" = ${companyId} and status = 'confirmed' and "paidBy" = 'company' and "totalAmount" is not null and "totalAmount" <> 0`;
  for (const f of fuel) {
    const cents = toCents(f.totalAmount);
    const dims = { truckId: f.truckId ?? null, driverId: f.driverId ?? null, loadId: f.loadId ?? null };
    out.push({
      key: `fuel:${f.id}`, date: day(f.purchasedAt, tz), description: `Fuel${f.jurisdiction ? ` · ${f.jurisdiction}` : ''}`,
      lines: [{ purpose: 'fuel', cents, ...dims }, { purpose: 'fuel-card', cents: -cents, ...dims }],
    });
  }

  // Cash advances: each advance HaulBook records was paid out to the driver. The settlement's advance deduction
  // credits it back. Paid from Operating checking unless the office picked another register.
  const advances = await sql`select d.id, d."driverId", d.amount, d.note, d."createdAt", u.name as "driverName", f."accountId", f.date::text as "paidOn"
    from deductions d join users u on u.id = d."driverId" left join books_advance_funding f on f."deductionId" = d.id
    where d."companyId" = ${companyId} and d.kind = 'advance' and d.active and d.amount > 0`;
  for (const a of advances) {
    const cents = toCents(a.amount);
    out.push({
      key: `advance:${a.id}`, date: a.paidOn ?? day(a.createdAt, tz), description: `Advance to ${a.driverName}${a.note ? ` · ${a.note}` : ''}`,
      lines: [
        { purpose: 'driver-advances', cents, driverId: a.driverId },
        { purpose: 'bank', ...(a.accountId ? { accountId: a.accountId } : {}), cents: -cents, driverId: a.driverId },
      ],
    });
  }

  // Escrow applied to a charge outside a statement (escrowOut 'withdrawal'). A voided statement's withdrawal carries
  // its settlementId and is undone with the settlement itself.
  const applied = await sql`select e.id, e."driverId", e.amount, e.note, e."createdAt", u.name as "driverName" from escrow_ledger e join users u on u.id = e."driverId"
    where e."companyId" = ${companyId} and e.kind = 'withdrawal' and e."settlementId" is null and e.amount < 0`;
  for (const e of applied) {
    const cents = -toCents(e.amount);
    out.push({
      key: `escrow-applied:${e.id}`, date: day(e.createdAt, tz), description: `Escrow applied · ${e.driverName}${e.note ? ` · ${e.note}` : ''}`,
      lines: [{ purpose: 'escrow', cents, driverId: e.driverId }, { purpose: 'other-income', cents: -cents, driverId: e.driverId }],
    });
  }

  // Depreciation of trucks and trailers on the books: one entry per asset per month that has ended, tagged with
  // the truck. A changed method or life, a sale or a void changes these, and the difference posts.
  const assets = await sql`select *, "acquiredOn"::text as "acquiredDay", "openingDate"::text as "openingDay", "disposedOn"::text as "disposedDay"
    from books_assets where "companyId" = ${companyId} and "voidedAt" is null`;
  for (const r of assets) {
    const a = assetRowOf(r);
    for (const p of postedMonths(a, today)) {
      out.push({
        key: `depreciation:${a.id}:${p.month}`, date: p.date, description: `Depreciation · ${a.name} · ${p.month}`,
        lines: [{ purpose: 'depreciation', cents: p.cents, truckId: a.truckId }, { purpose: 'accumulated-depreciation', cents: -p.cents, truckId: a.truckId }],
      });
    }
  }

  const ifta = await sql`select quarter, "filedAt", "amountPaid" from ifta_quarters
    where "companyId" = ${companyId} and "amountPaid" is not null and "amountPaid" <> 0`;
  for (const q of ifta) {
    const cents = toCents(q.amountPaid);
    out.push({
      key: `ifta:${q.quarter}`, date: q.filedAt ? day(q.filedAt, tz) : today, description: `IFTA ${q.quarter}`,
      lines: [{ purpose: 'ifta', cents }, { purpose: 'bank', cents: -cents }],
    });
  }
  return out;
}

const dimKey = (accountId: string, w: { truckId?: string | null; loadId?: string | null; driverId?: string | null }) =>
  [accountId, w.truckId ?? '', w.loadId ?? '', w.driverId ?? ''].join('|');

/**
 * Bring one company's ledger in line with its records. Posts one entry per component that changed, dated on the
 * event when that period is open, else on the first open day. Returns how many entries were posted.
 */
export async function sweep(companyId: string, opts: { tz?: string; today?: string } = {}): Promise<{ posted: number; components: number }> {
  await ensureBooks(companyId);
  const [co] = await sql`select settings from companies where id = ${companyId}`;
  const tz = opts.tz ?? (settingsOf(co?.settings)?.timeZone || 'America/Chicago');
  const today = opts.today ?? localDay(Date.now(), tz);
  const wanted = await desiredFor(companyId, tz, today);
  let posted = 0;
  await sql.begin(async (tx: Tx) => {
    const { closedThrough } = await lockBooks(tx, companyId);
    const acct = await accountsByPurpose(tx, companyId);
    const firstOpen = closedThrough ? nextDay(closedThrough) : null;
    const openDay = (d: string) => (firstOpen && d < firstOpen ? firstOpen : d);

    // What is already posted, by component key and account + dimensions.
    const rows = await tx`select e."sourceKey" as key, l."accountId", l."truckId", l."loadId", l."driverId",
        sum(l."amountCents")::bigint as cents, max(e.date)::text as last, (array_agg(e.description order by e."createdAt"))[1] as first
      from books_lines l join books_entries e on e.id = l."entryId"
      where e."companyId" = ${companyId} and e.source = 'sync' group by 1, 2, 3, 4, 5`;
    const postedBy = new Map<string, Map<string, number>>();
    const lastBy = new Map<string, string>();
    const firstBy = new Map<string, string>();
    for (const r of rows) {
      const m = postedBy.get(r.key) ?? new Map<string, number>();
      const k = dimKey(r.accountId, r);
      m.set(k, (m.get(k) ?? 0) + Number(r.cents));
      postedBy.set(r.key, m);
      if (!lastBy.has(r.key) || r.last > lastBy.get(r.key)!) lastBy.set(r.key, r.last);
      if (!firstBy.has(r.key) && r.first) firstBy.set(r.key, r.first);
    }

    const seen = new Set<string>();
    const apply = async (key: string, date: string, description: string, want: Map<string, number>, memos: Map<string, string>) => {
      const delta = new Map(want);
      for (const [k, v] of postedBy.get(key) ?? []) delta.set(k, (delta.get(k) ?? 0) - v);
      const lines = [...delta].filter(([, v]) => v !== 0).map(([k, v]) => {
        const [accountId, truckId, loadId, driverId] = k.split('|');
        return { accountId, amountCents: v, truckId: truckId || null, loadId: loadId || null, driverId: driverId || null, memo: memos.get(k) };
      });
      if (!lines.length) return;
      await postIn(tx, companyId, { date: openDay(date), description, source: 'sync', sourceKey: key, lines }, { closedThrough, allowControl: true });
      posted++;
    };

    for (const c of wanted) {
      seen.add(c.key);
      const want = new Map<string, number>(), memos = new Map<string, string>();
      for (const w of c.lines) {
        const accountId = w.accountId ?? acct.get(w.purpose);
        if (!accountId) throw new Error(`Books account for "${w.purpose}" is missing`);
        const k = dimKey(accountId, w);
        want.set(k, (want.get(k) ?? 0) + w.cents);
        if (w.memo && !memos.has(k)) memos.set(k, w.memo);
      }
      const already = postedBy.has(c.key);
      await apply(c.key, already ? (c.date > (lastBy.get(c.key) ?? '') ? c.date : lastBy.get(c.key)!) : c.date, already ? `${c.description} (updated)` : c.description, want, memos);
    }
    // Components posted before that no longer apply (a factor import undone, a settlement voided): reverse them.
    for (const key of postedBy.keys()) {
      if (seen.has(key)) continue;
      const total = [...postedBy.get(key)!.values()].some((v) => v !== 0);
      if (!total) continue;
      await apply(key, lastBy.get(key) ?? today, `${firstBy.get(key) ?? key} (undone)`, new Map(), new Map());
    }
    await tx`update books_settings set "lastSyncAt" = now() where "companyId" = ${companyId}`;
  });
  return { posted, components: wanted.length };
}

/** Cron "books": sweep every company that has Books. */
export async function sweepAll() {
  const out: Record<string, unknown> = {};
  for (const { companyId } of await sql`select "companyId" from books_settings`) {
    try {
      out[companyId] = await sweep(companyId);
    } catch (e) {
      out[companyId] = String(e);
    }
  }
  return out;
}
