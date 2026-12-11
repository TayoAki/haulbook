# HaulBook pricing decisions

*December 11, 2026 · built into the app as an editable pricing catalog*

**Decision:** four plans: **Solo $39**, **Fleet $99**, **Pro $299**, **Enterprise from $799**, plus **Track from $27 a month** (3 trucks included, then $9 per truck) for tracking only (below). Pay yearly and get two months free. Every plan clears the **90% gross margin** target even at its full load allowance, with card payments.

What decides HaulBook's margin is Stripe's fees and support time, not servers. Serving one load (AI reading, mileage, email, storage, downloads) costs about **2 cents**. So the rules that protect margin are:
1. Encourage bank (ACH) payments and yearly billing.
2. Keep support self-serve on Solo and Fleet.
3. Bill extra loads instead of giving unlimited loads.

## The plans

| | Solo | Fleet | Pro | Enterprise |
|---|---|---|---|---|
| Price | $39/mo · $390/yr | $99/mo · $990/yr | $299/mo · $2,990/yr | Custom (guide price from $799/mo) |
| For | Owner-operators, 1–2 trucks | Small fleets, 3–10 trucks | Growing fleets, 10–30 trucks | 30+ trucks |
| Drivers | 2 (hard limit) | 3 included, then $12/mo each | 10 included, then $10/mo each | Unlimited |
| Office seats | 1 | 2, then $15/mo each | 5, then $15/mo each | Unlimited |
| Loads a month | 50, then $0.40 each | 200, then $0.40 each | 600, then $0.40 each | Custom |
| Scanning, packets, AI rate con reading and POD checks, QuickBooks sync, DAT/Truckstop links | ✓ | ✓ | ✓ | ✓ |
| Factor-ready packets, extra charges, paperwork requests, settlements*, mileage* | | ✓ | ✓ | ✓ |
| End-of-day reports, automatic detention*, ELD*, priority support | | | ✓ | ✓ |
| Custom factor and API integrations | | | | ✓ |

\* Marked "coming soon" on the plan screen until the feature ships.

**Changes from the first draft, and why:**

| Draft | Decision | Why |
|---|---|---|
| Solo 40 loads | **50 loads** | About 2 cents a load costs nothing; 50 covers a busy 2-truck month without upsell friction. |
| Fleet: drivers included not set, 150 loads | **3 drivers included, $12 each after; 200 loads** | A typical 8-truck fleet runs about 152 loads a month, which would hit 150 every month. 8 drivers come to $99 + 5 × $12 = $159. |
| Pro $249, 500 loads, driver limit not set | **$299, 10 drivers included, $10 each after, 600 loads** | Priority support costs real time. At $249 with 15 minutes of support a month, Pro fell under 90% on cards. $299 holds it, and still sits close to the $290/month minimum one competitor publishes. |
| "AI assistant" (Fleet) | **"AI rate con reading and POD checks" on every plan** | That's what exists, and it costs under half a cent a load, so it's a selling point for Solo too. |
| "ELD detention capture", "load board integration" (Pro) | **"Automatic detention capture (coming)", "ELD connection (coming)", "DAT and Truckstop links" (live)** | Don't sell what isn't built; the catalog marks coming features. |
| "Factoring submission" | **"Factor-ready packets (export, email or FTP)"** | No factor offers an automatic submission API. |
| Unlimited loads | **$0.40 per extra load, billed on the next invoice; booking never stops** | Protects margin without stopping a fleet mid-week. |
| No trial set | **14-day trial on Fleet, no card** | Shows the factoring workflow, the main reason to pay. |

## Track plan: $27 a month for up to 3 trucks, then $9 per truck (catalog 2026-12-11.10; per-truck only in 2026-12-11.8)

**For fleets that only want to see their trucks.** $27 a month (or $270 a year) covers up to 3 active trucks; each truck after that is $9 a month ($90 a year), the same two-months-free rule. In the catalog: `monthlyCents: 2700`, `trucks: { included: 3, extraCents: 900 }`. Stripe has a base line (`hb_track_<interval>_c<id>`) and a truck line (`hb_track_truck_<interval>_c<id>`) with quantity = active trucks past 3, synced like extra drivers; a paying company confirms the 4th truck and each one after. 2 office seats, unlimited drivers, the live truck map (`truck_tracking`), DAT/Truckstop links and route planning from addresses (`route_optimization`: plan, export CSV and a printable list per truck; turning routes into loads needs Fleet). No loads, billing or settlements: those screens are hidden and their API answers 402 "upgrade". 14-day trial, picked at sign-up ("Track my trucks"). Upgrading to Fleet keeps every truck, driver, position and link. Fleet, Pro and Enterprise get the truck map too.

Positions come from the ELD when it's connected and the truck is matched (Track can connect an ELD for positions only; detention drafts and IFTA from the ELD stay on Pro), otherwise from the driver's phone while on duty.

### Cost to serve a tracked truck (per month, list prices after free tiers)

| Item | Cost | Assumption |
|---|---|---|
| Phone points | $0.0004 | At most 1 a minute while on duty (11 h × 22 days ≈ 14,500 rows, ~200 bytes each), kept 30 days, Postgres volume $0.15/GB-month |
| ELD positions | $0.0008 | 1 per 5 minutes, kept 90 days (plan 13) |
| Uploads and map requests | ~$0.009 | Batches every 3 minutes on duty; inside the hosting share |
| Nearest city (HERE reverse geocode) | $0.025 | $0.83 per 1,000, only when a truck card or tracking page opens, one lookup per ~10 km square, cached 30 days; budget 30 a truck. Recorded per call (`here_revgeocode`) |
| Stripe (card) | $0.37 | 4.1% of $9 (Billing 0.7% + Tax 0.5% + card 2.9%) |
| **Per truck** | **≈ $0.40 → 95.5% margin** | |

Per fleet, whatever its size: hosting $0.75 (as above), map $0.40 (Mapbox GL web map loads at $5 per 1,000 after 50,000 free a month, budget 60 a fleet; Static Images at $1 per 1,000 for native and the fallback, cached 2 minutes, budget 100; recorded per picture as `mapbox_image`), and Stripe's $0.30 per invoice. In the catalog's cost model: `perTrackedTruckCents: 1`, `mapPerFleetCents: 40`.

Card monthly: $1.45 per fleet + $0.0352 per truck + 4.1% of revenue. ACH monthly (as recomputed here): the same fixed costs + 2.0% (ACH 0.8% + Billing 0.7% + Tax 0.5%).

| Fleet | Revenue | Cost, card monthly | Margin, card | Margin, ACH monthly |
|---|---|---|---|---|
| 1 truck | $27 | $2.59 | **90.4%** | 92.5% |
| 2 trucks | $27 | $2.63 | **90.3%** | 92.4% |
| 3 trucks | $27 | $2.66 | **90.1%** | 92.2% |
| 4 trucks | $36 | $3.07 | **91.5%** | 93.6% |
| 5 trucks | $45 | $3.47 | **92.3%** | 94.4% |
| 10 trucks | $90 | $5.49 | **93.9%** | 96.0% |
| 25 trucks | $225 | $11.55 | **94.9%** | 97.0% |

**With the $27 minimum every Track fleet clears 90% on card, including 1–3 trucks** (owner decision, catalog 2026-12-11.10). Before it, at $9 a truck with no minimum, 1 truck was 79.4% and 2 trucks 87.5% on card. Each truck past 3 adds $9 at about $0.40 cost (95.5%). Owner-operators who also want loads and billing have Solo at $39. Watch the map loads: the office leaving the map open all day is one GL load per page visit, not per refresh (the screen refreshes data every 60 seconds, the picture every 10 minutes).

**Mapbox public token:** `MAPBOX_PUBLIC_TOKEN` (pk.…) is sent to the browser for the live web map. In production restrict it in the Mapbox account to the app's URLs (the web app's domain, and nothing else) and to the styles scope. Without it the map screen shows the static map picture (server token, `MAPBOX_SERVER_TOKEN`) and the list; without either, a plain drawn map with the trucks to scale.

## The market (December 2026)

| Product | Published price | Model |
|---|---|---|
| TruckingOffice | $25–$35/mo for 1–2 trucks; about $90/mo for 8+ | Per truck band |
| TruckLogics | $39.95/mo (1–2 trucks), $79.95 (3–7), $199.96 (8–14) | Per truck band |
| Truxello | $29 first truck, $15 each for 2–10, $12 after | Per truck |
| Datatruck | From $99/mo for 1–6 trucks | Flat by size |
| AscendTMS | $69 / $119 / $149 per office user | Per user |
| Tailwind TMS | $99 / $149 / $199 per user | Per user |
| Truckbase | $290/mo minimum, billed yearly | Per truck and others |
| Alvys | Per load (third-party listings start about $500/mo) | Per load |

HaulBook's position: priced like the per-truck tools at the small end ($39 for 1–2 trucks matches TruckLogics), with unlimited-feeling office use. Seats are cheap; the load allowance is the meter. Pro sits just above Truckbase's minimum.

## Cost to serve (per load)

| Item | Cost | Source / assumption |
|---|---|---|
| AI rate con reading | $0.0025 | Gemini 3.5 Flash Lite $0.77 per 1,000 photos, plus 20% retried on Sonnet 5.5 at $8.40 per 1,000 (our benchmark, real OpenRouter charges). Worst case: every rate con needs AI. |
| POD check (Jev) | $0.0005 | About $0.00019 a page × 2 pages, plus 10% fallback to a vision model (benchmark) |
| Truck miles (HERE) | $0.0099 | 3 route calls at $2.75 per 1,000 + 2 geocodes at $0.83 per 1,000, after the free tiers (plan 11) |
| Email (Resend) | $0.0031 | About 3.4 emails a load at $0.90 per 1,000 over the plan (plan 01) |
| Storage | $0.0043 | About 3.5 MB a load, kept 7 years, in Railway object storage at $0.015 per GB-month |
| Downloads | $0.0005 | About 10 MB a load at $0.05 per GB |
| **Total** | **≈ $0.021** | |

Hosting is about $0.75 per fleet per month (API, Postgres and web on Railway, roughly $75 spread over 100 fleets; an assumption).

## Gross margin at the full load allowance

Stripe fees counted: Billing 0.7%, Stripe Tax 0.5%, then card 2.9% + $0.30 or ACH 0.8% (capped at $5).

| Plan at its load cap | Revenue | Cost, card | Margin, card | Margin, ACH |
|---|---|---|---|---|
| Solo, 50 loads | $39 | $3.68 | **90.6%** | 93.4% |
| Fleet, 8 drivers, 200 loads | $159 | $11.71 | **92.6%** | 94.9% |
| Pro, 10 drivers, 600 loads | $299 | $25.72 | **91.4%** | 93.6% |
| Pro, 25 drivers, 600 loads | $449 | $31.87 | **92.9%** | 95.1% |
| Extra load | $0.40 | $0.037 | **90.7%** | |

**Where it breaks:** support time. Thirty minutes a month of human support ($30 an hour, loaded) takes Solo from 90.6% to 52%, and Pro from 91% to 86%. So:
- Solo and Fleet get email support and in-app guides (the stakeholder guides are a start).
- Pro's "priority support" means a 4-business-hour reply target, budgeted at about 15 minutes a month.
- The margin report (below) flags any company that drops under 90%, so heavy support users are visible.

## How pricing works in the app (built)

- **One catalog file** (`api/pricing/catalog.json`) holds every plan, price, limit, overage price, trial, yearly discount and feature label, plus the cost model behind the margin report.
- **Versioned and grandfathered.** Each catalog version is stored, and each company stays on the version it signed up on. To raise prices:
  1. Edit the file and bump `version` (or POST it to the admin API).
  2. New sign-ups get the new prices.
  3. Existing customers stay put until you move them, one by one or in bulk.
- **Stripe follows the catalog.** One admin call creates the Stripe products and prices for a catalog version, each with a lookup key (for example `hb_fleet_month_c3`). A paying customer's price is never edited.
- **Deals and Enterprise are per-company overrides:** different limits, features added or removed, a custom price. No code changes.
- **Plan enforcement** (seats, drivers, loads, features, read-only after a trial ends) is off until `BILLING_ENFORCE=true`. Until then everything is counted and shown, and nothing is blocked.
- **Drivers are never blocked** on any plan.
- **Extra drivers and seats** are added to the subscription only after the office confirms the charge.
- **Extra loads** are billed once a month as one line on the next invoice.
- **The margin report** (`GET /v1/admin/companies`) shows revenue, estimated and measured cost (real AI charges are recorded per company), and margin per company, flagged under the 90% target.

## To switch billing on

1. Create the Stripe account, and turn on ACH Direct Debit and the Customer Portal.
2. In Railway, set `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `PLATFORM_ADMIN_TOKEN`.
3. Point a Stripe webhook at `/v1/integrations/stripe/webhook` for these events: `checkout.session.completed`, `customer.subscription.*`, `invoice.paid` and `invoice.payment_failed`.
4. Run the pricing sync once: `POST /v1/admin/pricing/<id>/sync-stripe`.
5. Schedule the `plans` cron job daily. It reconciles subscriptions and bills extra loads.
6. After two weeks of watching, set `BILLING_ENFORCE=true`. Set `STRIPE_TAX=true` once an accountant has confirmed the tax registrations.

## Sources

- TruckLogics, TruckingOffice, Truxello, AscendTMS and Tailwind prices: [Truxello's TMS pricing comparison](https://www.truxello.com/tms-pricing-comparison/) and [TransPlus](https://www.transplus.io/blog/best-transportation-management-system-tms-tools-for-small-freight-carriers)
- [Truckbase pricing page](https://www.truckbase.com/pricing): $290/month minimum, billed yearly
- [Datatruck](https://www.datatruck.io/blog/best-tms-for-owner-operators): from $99/month for 1–6 trucks
- [Alvys pricing](https://alvys.com/pricing): per-load pricing
- [Railway pricing](https://docs.railway.com/pricing) and [railway.com/pricing](https://railway.com/pricing): compute, egress, object storage
- Stripe, Resend, HERE and Expo prices: the sources listed in plans 04, 01, 11 and 02
- AI costs: HaulBook's rate con reading benchmark (real OpenRouter charges, December 10, 2026)
