# Plan 17: Books (HaulBook's own accounting)

HaulBook gets a double-entry ledger, so a carrier can run its books in HaulBook instead of QuickBooks. The accounting
rules are ported from MCPBooks (Node/SQLite) into HaulBook's API (Bun, Hono, Postgres) and app. They are adapted to
trucking: loads, factoring, driver settlements, fuel and IFTA post to the books on their own, and every ledger line can
carry a truck, load and driver, so profit per truck and per load comes from the same ledger.

Books is off unless a company's `booksBeta` flag is on (set from the admin API, like `quickbooksBeta`).

## Design

**Money and signs.** The ledger stores integer cents (`bigint`) and a signed amount per line: + is a debit, − is a
credit (MCPBooks' convention). HaulBook's `numeric(12,2)` dollars are converted at the boundary with
`Math.round(x * 100)`.

**Entries can't be changed.** `books_entries` and `books_lines` reject UPDATE and DELETE (Postgres triggers). A
mistake is fixed with a reversing entry, which negates every line and can be made once per entry. Every entry is
balanced: the lines sum to zero, with at least two lines and nonzero amounts. Posting happens under a per-company row
lock (`select … for update` on `books_settings`), so concurrent posts can't interleave.

**Period lock.** `books_settings.closedThrough`: no entry can be dated on or before it. A reversal is dated on or after
the original, in an open period.

**HaulBook events sync into the ledger; they aren't hand-posted.** HaulBook already records every money event as
state on its own rows: an invoice's `status`, `fundedAt`, `amountPaid`; a settlement's `status`; a fuel purchase's
`status`, `paidBy`. So Books doesn't hook every route. For each source object it computes the **desired** ledger
effect of each component, compares it with what is already **posted** under that component's key, and posts only the
difference as a new entry:

| Component key | Desired lines | Dated |
|---|---|---|
| `invoice:<id>` | Invoice is not a draft: Dr A/R total; Cr Linehaul revenue (linehaul lines); Cr Accessorial revenue (other lines) | sentAt, else exportedAt, else createdAt |
| `funded:<id>` | Factored and funded: Dr Bank (advance); Dr Factoring fees (fee); Dr Factor reserve (reserve = total − advance − fee when not given); Cr A/R | fundedAt |
| `reserve:<id>` | Factored, funded and paid: Dr Bank; Cr Factor reserve (the reserve) | paidAt |
| `paid:<id>` | Billed to the broker and paid: Dr Bank amountPaid; Cr A/R amountPaid | paidAt |
| `settlement:<id>` | Approved or paid: Dr Driver pay (employee or contractor account by `payType`) gross; Dr reimbursement expense lines (fuel, lumper, other); Cr deduction accounts (escrow, advances, fuel card recovery, other); Cr Driver pay payable net | approvedAt |
| `settlement-paid:<id>` | Paid: Dr Driver pay payable; Cr Bank | paidAt |
| `fuel:<id>` | Confirmed and paid by the company: Dr Fuel; Cr Fuel card payable | purchasedAt |
| `ifta:<id>` | IFTA quarter with amountPaid: Dr IFTA fuel tax; Cr Bank | the filing date |

Posted entries carry `source = 'sync'` and `sourceKey = <component key>`. A change upstream (a factor import undone,
a settlement voided, a QuickBooks payment arriving, a rate fixed before sending) changes the desired state, and the
next sync posts the difference: a full reversal when the component no longer applies. The delta is dated on the
event date when that period is open, else on the first open day. A sweep runs before every Books report, from the
`books` cron job every 15 minutes, and after the money routes as a nicety. Entries the office makes (journals,
expenses, bank lines) use other sources, and the sync never touches them.

**Dimensions.** `books_lines` has nullable `truckId`, `loadId`, `driverId`. Invoice and funding lines take the load's
truck and driver; settlement lines the driver; fuel lines the truck and driver. Profit and loss can be filtered or
grouped by any of them.

**History.** Books covers a company's whole HaulBook history, since HaulBook is where its invoices started. Balances
from before HaulBook (bank balance, loans, owner equity) go in as an opening journal: Dr the asset / Cr Opening
balance equity.

## Default chart of accounts (trucking)

| Code | Name | Type | Purpose |
|---|---|---|---|
| 1000 | Operating checking | asset | bank |
| 1100 | Accounts receivable | asset | ar (control) |
| 1150 | Factor reserve receivable | asset | factor-reserve (control) |
| 1200 | Driver advances | asset | driver-advances |
| 1500 | Trucks and trailers | asset | equipment |
| 1510 | Accumulated depreciation | asset | accumulated-depreciation |
| 2000 | Accounts payable | liability | ap (control) |
| 2100 | Driver pay payable | liability | driver-pay-payable (control) |
| 2150 | Driver escrow held | liability | escrow |
| 2200 | Fuel card payable | liability | fuel-card |
| 2400 | Equipment loans | liability | equipment-loans |
| 3000 | Owner equity | equity | equity |
| 3900 | Opening balance equity | equity | opening |
| 4000 | Linehaul revenue | income | linehaul |
| 4100 | Accessorial revenue | income | accessorial |
| 4900 | Other income | income | other-income |
| 5000 | Driver pay: employees | expense | driver-pay-employee |
| 5010 | Driver pay: contractors and owner-operators | expense | driver-pay-contractor |
| 5100 | Fuel | expense | fuel |
| 5200 | Lumper and unloading | expense | lumper |
| 5250 | Other driver reimbursements | expense | reimbursements |
| 5300 | Tolls and scales | expense | tolls |
| 5400 | Repairs and maintenance | expense | repairs |
| 5500 | Insurance | expense | insurance |
| 5600 | Truck and trailer payments | expense | equipment-payments |
| 5700 | Permits, licenses and HVUT | expense | permits |
| 5800 | IFTA fuel tax | expense | ifta |
| 6000 | Factoring fees | expense | factoring-fees |
| 6100 | Office and software | expense | office |
| 6200 | Bad debt and short pays | expense | bad-debt |
| 6300 | Depreciation | expense | depreciation |

Control accounts (`ar`, `factor-reserve`, `ap`, `driver-pay-payable`) are written only by their subledgers. Manual
journals can't touch them, and Books Check compares each with its subledger.

## Reports

- **Trial balance:** cumulative to a date; debit and credit columns.
- **Profit and loss:** income and expense over a period, optionally by truck, load or driver.
- **Balance sheet:** cumulative to a date, with one "Earnings to date" line (−Σ income and expense), as MCPBooks does.
- **General ledger:** lines by account, with running balance.
- **A/R aging:** from open invoices (`collections.aging`), tied to the A/R account.
- **Books Check:** compares A/R with the open balances of sent, unfunded invoices; Factor reserve with
  funded-but-unpaid reserves; Driver pay payable with approved, unpaid settlements; and confirms every entry balances.
  All differences zero = the ledger agrees with HaulBook.

## Phases

1. **Ledger and automatic posting (this phase).**
   - Ledger core: schema, chart, post, reverse, period lock, manual journals.
   - Sync for invoices, factoring, broker payments, settlements, fuel and IFTA.
   - Reports and Books Check; `/books` routes behind the flag; a Books screen in the office app.
2. **Expenses and bank.** Split in two:
   - **2a (this phase): expenses and bank import.**
     - **Bank and card registers:** accounts flagged `register = 'bank' | 'card'`. 1000 Operating checking and 2200 Fuel card payable come flagged; more can be added.
     - **Expenses paid now:** a payee, the bank or card it came from, split lines to any account but a control account, and truck, load and driver tags. Void = reversal.
     - **Bank import:** CSV or Excel with flexible columns (one signed amount, or separate debit and credit columns; ISO or US dates), and OFX/QFX. Duplicates are keyed on the bank's id, the OFX FITID, or a hash of date, description and amount plus its count within the file. Preview first, then import.
     - **Review queue:**
       - match a bank line to one register line, or to a group whose total equals it (a factor deposit covering several invoices, one payroll run);
       - add it with a category (posts the entry);
       - exclude or restore it;
       - undo a match or an add.
     - **Rules:** case-insensitive "contains", by direction and optionally by account. Rules only suggest a category; "apply rules" adds every suggested line in one transaction.
     - **Reconciliation (MCPBooks rules):** opening (the last statement's ending) + the cleared lines must equal the statement's ending balance exactly. Only the latest statement can be reopened, by the owner. Matched or reconciled lines can't be reversed.
   - **2b (next):**
     - vendor bills with due dates and bill payments (A/P);
     - short-pay write-off and credit memo (rebill) for invoices;
     - driver advances and escrow returns posted properly;
     - cash-basis reports.
3. **Assets, loans and taxes.**
   - Trucks and trailers as fixed assets with depreciation (straight-line and MACRS-style declining), and equipment
     loans with interest.
   - IFTA and HVUT (Form 2290) postings.
   - 1099 totals from the ledger; tax worksheet mapping.
4. **Payroll and migration.**
   - Payroll for office staff (MCPBooks `payroll.js` posting).
   - QuickBooks Online cutover: journal and aging import from MCPBooks' migration tools.
   - Month close packet and accountant export.

## Gaps in HaulBook found while planning

| Gap | Effect on Books | Fix (phase) |
|---|---|---|
| Released reserve and extra factor fees are only in `paymentNote` text. | The reserve release posts the full reserve. | Numeric columns from factor import (2) |
| Chargebacks (recourse) are text, with no amount. | Not posted. | Numeric chargeback column (2) |
| One `amountPaid` per invoice, with no payment history. | Each payment change posts as a delta on the latest paid date. | Payments table (2) |
| No void, credit memo or rebill. | A rebill posts a second invoice; the first stays in A/R. | Void and credit memo (2) |
| No expense table for tolls or repairs. | Phase 1 has no such expenses. | Expenses (2) |
| No truck cost data. | No depreciation. | Assets (3) |
| Cash advances paid to drivers aren't recorded (only the deduction is). | The advance deduction credits Driver advances, so enter the payout as a journal: Dr Driver advances / Cr bank. | Advances in expenses and bank (2) |
| An escrow return is an adjustment line with no link to the escrow. | It posts as driver pay instead of reducing Driver escrow held. | Escrow returns (2) |

## Testing

- **Ledger unit tests:** balance, immutability, reversal once, period lock, control-account guard.
- **Sync tests against the local API:**
  - send, then fund, then factor-pay an invoice; Books Check stays at zero after each step;
  - direct billing paid in full and short paid;
  - factor import, then undo, reverses;
  - settlement approve, then pay, then a void that reverses;
  - company-paid fuel.
- **Report tests:** trial balance balances; P&L by truck sums to the total; balance sheet assets = liabilities +
  equity + earnings.
