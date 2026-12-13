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
| 1200 | Driver advances | asset | driver-advances (control from 2b) |
| 1500 | Trucks and trailers | asset | equipment (control from 3) |
| 1510 | Accumulated depreciation | asset | accumulated-depreciation (control from 3) |
| 2000 | Accounts payable | liability | ap (control) |
| 2100 | Driver pay payable | liability | driver-pay-payable (control) |
| 2150 | Driver escrow held | liability | escrow (control from 2b) |
| 2200 | Fuel card payable | liability | fuel-card |
| 2300 | Payroll taxes payable | liability | payroll-taxes-payable (control, from 4) |
| 2310 | Payroll deductions payable | liability | payroll-deductions-payable (control, from 4) |
| 2400 | Equipment loans | liability | equipment-loans (control from 3) |
| 3000 | Owner equity | equity | equity |
| 3900 | Opening balance equity | equity | opening |
| 4000 | Linehaul revenue | income | linehaul |
| 4100 | Accessorial revenue | income | accessorial |
| 4900 | Other income | income | other-income |
| 4950 | Gain or loss on equipment sold | income | asset-sale (from 3) |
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
| 6400 | Interest expense | expense | interest (from 3) |
| 6500 | Office wages | expense | office-wages (from 4) |
| 6510 | Employer payroll taxes | expense | payroll-taxes (from 4) |

Control accounts (`ar`, `factor-reserve`, `ap`, `driver-pay-payable`, and from 2b `driver-advances` and `escrow`) are written only by their subledgers. Manual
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

1. **Ledger and automatic posting (done).**
   - Ledger core: schema, chart, post, reverse, period lock, manual journals.
   - Sync for invoices, factoring, broker payments, settlements, fuel and IFTA.
   - Reports and Books Check; `/books` routes behind the flag; a Books screen in the office app.
2. **Expenses and bank.** Split in two:
   - **2a (done): expenses and bank import.**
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
   - **2b (done): payables, invoice corrections, driver money, cash basis.**
     - **Vendors and bills (A/P):**
       - A vendor is a name with optional payment terms in days. Typing a new name on a bill adds the vendor.
       - A bill has a vendor, the vendor's bill number, a date, a due date (the vendor's terms, else the bill date)
         and split lines with truck, load and driver tags. It posts Dr each line / Cr Accounts payable (source
         `bill`).
       - A bill number can be entered once per vendor, so a bill isn't entered twice.
       - A bill payment pays one vendor's open bills from a bank or card register, as one check, ACH or card charge:
         Dr Accounts payable per bill / Cr the register (source `bill-payment`). It can't pay more than a bill's
         open balance.
       - Voiding:
         - a bill can be voided only while no payment is applied to it;
         - a payment can be voided unless it is matched to a bank line or reconciled.
         - Both void with a reversal, from Bills only.
       - In the bank review, a money-out line that equals an open bill offers "Pay bill N". It records the payment
         from that register and matches the line.
       - **A/P aging:** open bills by vendor, in buckets by days past due: current, 1–30, 31–60, 61–90, over 90.
       - Books Check: Accounts payable vs the open balances of bills.
     - **Invoice corrections:**
       - **Credit memo:** lowers what a broker owes on an invoice: Dr a revenue account (linehaul by default) /
         Cr A/R. A rebilled load is fixed with a credit memo for the first invoice's whole open balance.
         The Receivables list flags loads that were billed again.
       - **Short-pay write-off:** clears what a broker won't pay: Dr Bad debt and short pays / Cr A/R.
       - Both are allowed only up to the invoice's open A/R in the ledger. Once the factor funds an invoice, its
         A/R is cleared, so factored invoices are refused. Factor short pays and chargebacks stay a gap.
       - Both carry the load's truck, load and driver tags, and are voided by reversal.
       - Collections stops chasing what was credited or written off: an invoice's balance there is its total less
         payments, credits and write-offs.
       - Books Check: A/R vs open invoices less credits and write-offs.
     - **Driver advances:**
       - Every cash advance HaulBook records (a deduction of kind `advance`) posts its payout: component
         `advance:<deduction>`, Dr Driver advances / Cr the account it was paid from, tagged with the driver. The
         account is Operating checking unless the office picks another register, such as the fuel card for an
         express code.
       - The settlement's advance deduction credits Driver advances back, as in phase 1.
       - From Books, "Give an advance" adds the deduction (it lands on the driver's next statement) and the payout.
         In the bank review, a money-out line can be added as a driver advance the same way, and is matched.
       - The account can't be changed once the payout is matched or reconciled.
       - Driver advances becomes a control account. Books Check: its balance vs advances not yet taken back on an
         approved statement. Phase 1 told offices to post payouts as journals; those now count twice and should be
         reversed. The check shows the difference until they are.
     - **Escrow:**
       - An escrow return reaches the driver as an adjustment on their next statement. That line now posts
         Dr Driver escrow held instead of driver pay: the deduction it comes from is marked `source = 'escrow'`, and
         older escrow returns are recognized by their "Escrow returned" note.
       - Escrow applied to a charge (a withdrawal outside a statement) posts `escrow-applied:<id>`:
         Dr Driver escrow held / Cr Other income.
       - Driver escrow held becomes a control account. Books Check: its balance vs HaulBook's escrow balances,
         plus returns not yet on an approved statement.
       - **Drivers tab:** per driver, advances outstanding and escrow held from the ledger.
     - **Cash basis** (MCPBooks' method): profit and loss (also by truck, load or driver) and the balance sheet can
       be run on a cash basis.
       - Document entries (invoices, bills, settlements and credit memos) leave the cash ledger.
       - Payment entries keep their bank and fee lines. Their receivable and payable lines are replaced by the
         document's own lines, in proportion to the part of the document settled.
       - Shares are cumulative and rounded by largest remainder, so a document paid in parts recognizes exactly its
         amounts once paid in full.
       - Settling events are broker payments, factor funding (less the reserve held), reserve releases, bill payments
         and settlement payouts.
       - Credit memos change the document, so the revenue mix stays exact. Write-offs are left out entirely: cash
         basis shows the cash that came in, with no bad debt.
       - Documents with a zero total pass through unchanged.
       - Shares use each document's final state, so a credit memo added later can move cash revenue in earlier
         periods. QuickBooks recomputes the same way.
3. **Assets, loans and taxes (done).**
   - **New accounts:** 4950 Gain or loss on equipment sold (income, `asset-sale`) and 6400 Interest expense
     (`interest`). Companies that already have Books get any missing chart account the next time Books opens.
   - **New control accounts:** Trucks and trailers (1500), Accumulated depreciation (1510) and Equipment loans (2400)
     become control accounts, kept by the assets and loans below.
   - **Fixed assets** (trucks, trailers, other equipment; a truck can be linked to its HaulBook truck):
     - **Methods** (MCPBooks' first two, plus MACRS):
       - straight-line over a life in months, less salvage;
       - double-declining balance, switching to straight-line;
       - MACRS 3, 5 or 7 years (200% declining balance, half-year convention, IRS Table A-1, no salvage). A year's
         amount is spread over its months; year one runs from the purchase month to December.
     - **Buying:**
       - paid from a register;
       - financed (a new loan for the financed part, any down payment from a register);
       - put in by the owner (owner equity);
       - owned before Books (an opening asset). Dr Trucks and trailers, Cr Accumulated depreciation by the
         depreciation before the opening date, Cr Opening balance equity. The prior depreciation defaults to the
         schedule's. Depreciation after the opening date spreads what is left over the rest of the schedule.
     - **Depreciation posts itself** through the sync: one component per asset per month,
       `depreciation:<asset>:<YYYY-MM>`, dated at month end once the month has ended. Dr Depreciation tagged with
       the truck / Cr Accumulated depreciation. Changing the method, life or salvage re-posts the difference.
     - **Selling or scrapping** (after a sweep) posts the disposal:
       - Dr Accumulated depreciation by what the schedule posted before the disposal month, Cr the cost;
       - Dr the register by the proceeds;
       - the difference to Gain or loss on equipment sold.
       - Depreciation stops at the disposal month. The sale can be undone (a reversal), and depreciation resumes.
     - A purchase can be voided only before it is sold. Its depreciation is then reversed by the sync.
   - **Equipment loans:**
     - **Amortized monthly:** payment = P·r / (1 − (1 + r)^−n), with r the annual rate / 12.
     - **A loan comes in three ways:** with the asset it finances; as cash deposited in a register; or as an
       opening balance (Cr Equipment loans / Dr Opening balance equity).
     - **A payment splits itself:**
       - interest = the balance × r, rounded to the cent;
       - the rest is principal, never more than the balance;
       - it posts Dr Equipment loans, Dr Interest expense / Cr the register, tagged with the truck.
     - Only the latest payment can be voided, since each payment's interest depends on the one before.
     - In the bank review, a money-out line equal to a loan's monthly payment offers "Loan payment". It records the
       payment and matches the line.
   - **Books Check:** Trucks and trailers vs the cost of assets on the books; Accumulated depreciation vs their
     schedules (opening depreciation included); Equipment loans vs loan balances.
   - **HVUT (Form 2290):**
     - **The tax:** per truck and tax period (July to June). It comes from the taxable gross weight (default: the
       truck's routing weight in pounds) and the month first used.
       - $100 at 55,000 lb, plus $22 for each 1,000 lb or part over that, up to $550 over 75,000 lb.
       - Prorated by the months left when first used after July (Table I).
       - $0 for suspended vehicles (5,000 miles or less). Logging rates aren't covered.
       - Due by August 31 for vehicles first used in July, else the end of the month after the first use.
     - **Recording the payment** posts Dr Permits, licenses and HVUT per truck / Cr the register (source `hvut`).
       It is voided from the same screen.
   - **IFTA:** the quarterly payment already posts through the sync (`ifta:<quarter>`). A refund (a negative amount)
     posts the other way. No change.
   - **1099 totals** for a calendar year, from the ledger:
     - Contractor and owner-operator drivers: driver pay to contractors on a cash basis (paid that year), per
       driver. Reimbursements are shown apart and left out.
     - Vendors marked for 1099 (a flag, and whether a W-9 is on file): bill payments and expenses paid to them that
       year. Card payments are left out, since card companies report those on 1099-K.
     - The threshold is $600 through 2025 and $2,000 from 2026 (payments after 2025). The office can change it.
     - It downloads as CSV. Taxpayer ID numbers are not stored.
   - **Tax worksheet** (MCPBooks' method):
     - Each income and expense account maps to a line of Schedule C, Form 1065, 1120 or 1120-S. Line numbers are
       from the 2025 forms.
     - Defaults come from the account's purpose. The office can change any account's line.
     - Totals per line for a tax year, on a cash or accrual basis. Unmapped accounts are listed with their total.
4. **Payroll, QuickBooks cutover, month close (this phase).**
   - **New accounts:** 6500 Office wages (`office-wages`), 6510 Employer payroll taxes (`payroll-taxes`), 2300
     Payroll taxes payable and 2310 Payroll deductions payable. The two payables are control accounts kept by
     payroll. Existing companies get them when Books next opens.
   - **Payroll for office staff** (MCPBooks `payroll.js`):
     - HaulBook records the payroll register from the payroll provider (Gusto, ADP, a CPA). It doesn't calculate
       withholding. Employees are names, optionally linked to their HaulBook office user.
     - A payroll run has a pay date, a period, the provider's reference (once per company), the register it was paid
       from, and per employee: gross, employee taxes withheld, other deductions, employer taxes. Net is worked out.
     - It posts Dr Office wages (gross), Dr Employer payroll taxes / Cr the register (net), Cr Payroll taxes payable
       (withheld + employer), Cr Payroll deductions payable. With "taxes paid with the run" (most providers debit
       them the same day), the register is credited the taxes too and nothing stays payable.
     - A remittance pays the payables: Dr Payroll taxes payable, Dr Payroll deductions payable / Cr the register.
     - Runs and remittances are voided by reversal, from Payroll only.
     - Year-to-date totals per employee (for W-2s). Books Check: both payables vs runs less remittances.
     - The bank review matches payroll debits to the run's register line, as for any entry.
     - Tax worksheet defaults: office wages to the wages line; employer payroll taxes to taxes and licenses.
     - Employee drivers paid through a payroll provider are a gap (below).
   - **QuickBooks Online cutover:**
     - **The source:** QuickBooks' trial balance at a cutover date, read through HaulBook's QuickBooks connection
       (`reports/TrialBalance`, accrual), or uploaded as QuickBooks' Trial Balance export (Excel or CSV).
     - **Matching, not copying:** Books already holds everything HaulBook did before the cutover (invoices, factoring,
       settlements, fuel). So each QuickBooks account is matched to a Books account, and the cutover entry posts only
       the difference between QuickBooks' balance and Books' balance at that date. For income and expense accounts
       that is the year to date; QuickBooks' Retained Earnings is compared with Books' earnings before the year.
       What is left over goes to Opening balance equity.
     - **Control accounts aren't posted:** receivables, payables, equipment, loans, driver advances and escrow. The
       preview shows QuickBooks' balance beside Books' so the office can see the gap. Open QuickBooks bills can be
       brought over as bills (from the connection): Dr Opening balance equity / Cr Accounts payable, keeping each
       bill's number and due date, so they are paid in Books. Trucks and loans go in through Assets as opening
       assets and loans.
     - **Suggestions:** each QuickBooks account gets a suggested Books account by name and QuickBooks account type; a
       non-control account can also be added to the chart as a new account.
     - **Posting:** the cutover posts one entry (source `opening`), dated the cutover day, and can close the books
       through that day. It can be undone (a reversal, and the imported bills voided if unpaid) until the books are
       closed after it.
   - **Month close** (MCPBooks `month-close.js`):
     - **Before a month closes, HaulBook lists what is still open:**
       - the month hasn't ended;
       - bank lines from the month still in review;
       - registers with activity but no reconciliation through the month end;
       - loads delivered in the month with no invoice sent;
       - settlements for periods ending in the month still in draft;
       - Books Check differences.
     - Closing sets the period lock (closed through the month end; only moves forward) and records who closed it.
   - **Accountant export:** a ZIP of CSV files for any date range (a month for the close packet), with a README:
     trial balance, profit and loss (accrual and cash), balance sheet, general ledger, open receivables, A/P aging,
     fixed assets, loans, payroll runs, 1099 totals, reconciliations and Books Check. ZIP is written by a small
     built-in writer (stored, CRC-32), with no new dependency.

## Gaps in HaulBook found while planning

| Gap | Effect on Books | Fix (phase) |
|---|---|---|
| Released reserve and extra factor fees are only in `paymentNote` text. | The reserve release posts the full reserve. | Numeric columns from factor import (2) |
| Chargebacks (recourse) are text, with no amount. | Not posted. | Numeric chargeback column (2) |
| One `amountPaid` per invoice, with no payment history. | Each payment change posts as a delta on the latest paid date. | Payments table (2) |
| No void, credit memo or rebill. | A rebill posts a second invoice; the first stays in A/R. | Credit memo and write-off in Books (2b) |
| No expense table for tolls or repairs. | Phase 1 has no such expenses. | Expenses (2) |
| No truck cost data. | No depreciation. | Fixed assets in Books (3) |
| Cash advances paid to drivers aren't recorded (only the deduction is). | The advance deduction credits Driver advances. | Each advance deduction posts its payout (2b) |
| An escrow return is an adjustment line with no link to the escrow. | It posts as driver pay instead of reducing Driver escrow held. | Marked `source = 'escrow'` (2b) |
| Employee drivers paid through a payroll provider (settlement paidMethod `payroll`). | The settlement payout credits the bank for the net; the provider's withholding and employer taxes aren't recorded. | Payroll clearing for driver statements (later) |
| Factor short pays and chargebacks after funding. | A/R was cleared at funding, so there is nothing to write off. | Numeric columns from factor import (later) |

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
