# Running our own domain registrar: what it takes, and what to do instead

*December 12, 2026. Prices and fees are current as of this date; sources are at the end.*

## Short answer

Becoming a registrar can't make domains cheaper than an at-cost registrar does today. Every registrar pays the same two fees for a .com: Verisign's registry fee and ICANN's fee. Cloudflare Registrar charges exactly those two fees and nothing else. Our own registrar would pay that same floor, plus thousands of dollars a year to stay accredited.

So the way to skip the markup is to **buy at cost from Cloudflare** (about $11.17 a year for a .com), not to build a registrar. Building one only pays off if selling domains is the business, and even then the first step is a reseller account, not ICANN accreditation.

## Where the money goes on a .com

| Layer | Who gets it | Per year |
|---|---|---|
| Registry fee | Verisign (runs .com) | $10.97 (since November 1, 2026; was $10.26) |
| ICANN fee | ICANN | $0.20 |
| **Floor every registrar pays** | | **$11.17** |
| Markup | The registrar you buy from | Anything on top of $11.17, usually most visible at renewal |

Verisign may raise the .com fee by up to 7% in each of the last four years of every six-year period. The current period began October 26, 2024, and the November 2026 increase was the first in it, so more increases are allowed through about 2030. Every registrar, at-cost or not, passes these on.

## Three ways to skip the markup

### 1. Buy at cost (recommended)

**Cloudflare Registrar** charges what the registry and ICANN charge, with no markup. For a .com that is $10.97 + $0.20 = **$11.17 a year**, for new registrations and renewals alike.

- Nothing to build, no deposits, no contracts.
- The domain has to use Cloudflare's DNS, which we want anyway: that's where the Resend email records would go.
- Cloudflare doesn't sell every ending (TLD). Check yours before you pick a name.

### 2. Become a reseller (only if we want to sell domains to customers)

If HaulBook ever sells domains inside the app (for example, a branded email domain for each carrier), a reseller account with an API does that without accreditation:

| Program | How it works |
|---|---|
| ResellerClub | Free account; fund it and register at wholesale right away |
| Name.com API | API is free; you add your margin on top of their retail price. Volume resellers can ask for wholesale pricing |
| OpenSRS (Tucows) | Reseller pricing; when customers pay through them, a fee of 3% + $0.95 per transaction |
| 101domain | Plans with non-refundable deposits of $1,500 or $3,000, or a no-deposit option |

A reseller still pays the wholesaler's price, which sits above the $11.17 floor. The point is to earn a margin from our customers, not to save money on our own domains.

### 3. Become an ICANN-accredited registrar (the full build)

**ICANN's fees and requirements:**

| Item | Amount |
|---|---|
| Application fee | $3,500, one time, non-refundable even if denied |
| Annual accreditation fee | $4,000 a year; the first year is paid before accreditation |
| Variable accreditation fee | A share of a $3.8 million-a-year pool (FY27) split among all registrars |
| Per-domain fee | $0.20 per domain per year |
| Working capital | $70,000 in liquid capital at the start, or proof that our business model doesn't need it |
| Liability insurance | The old $500,000 requirement was waived in 2015; it's now $0 |
| Timeline | ICANN replies within 30 days; the whole review has to finish within one year |

**Then, separately, a contract with every registry we want to sell.** For .com that's Verisign:

- Sign Verisign's Registry-Registrar Agreement.
- Put down a payment security deposit, sized to the number of domains we expect to register each month (Verisign doesn't publish the amount).
- Pass Verisign's test environment (OT&E) before connecting to its live registration system.

Each other ending (.io, .app, .co and so on) is another registry and another contract.

**What we'd have to build and run.** These are ICANN's ongoing contract duties (the Registrar Accreditation Agreement); I haven't priced them:

- A connection to each registry for registering, renewing, transferring and deleting domains (EPP).
- Billing, renewals, expiry reminders, and the grace and redemption periods after a domain expires.
- Transfers in and out: auth codes, transfer locks and the 60-day rules.
- A public lookup service for domain ownership (RDAP).
- Registration data escrow with an ICANN-approved provider.
- An abuse contact that answers reports, and responses to ICANN compliance requests within 14 days.
- DNS hosting and a customer dashboard.

### Break-even

- **Against Cloudflare:** we save nothing per domain, because Cloudflare already charges the floor. Accreditation is pure extra cost.
- **Against a registrar that marks up:** suppose the markup is $5 a domain a year (an example, not a quote). Just the $4,000 annual fee takes 800 domains to cover. That's before the variable fee, escrow, Verisign's deposit, the $70,000 we'd have to tie up, and the engineering and support time.
- **Our own volume:** even if every one of our ~90 Railway projects had a domain, that's about $450 a year in avoided markup at $5 each, and $0 against Cloudflare.

Accreditation makes sense when domains are the product and volume reaches tens of thousands of domains a year. Start as a reseller, and only consider accreditation once reseller margins at that volume clearly exceed the fixed costs above.

## What to do now for HaulBook

1. **Pick a name.** Every HaulBook .com we checked is already registered:

   | Domain | Registered | Registrar |
   |---|---|---|
   | haulbook.com | 2013-08-16 | Name.com |
   | haulbookapp.com | 2026-06-04 | Squarespace Domains |
   | myhaulbook.com | 2026-09-01 | Porkbun |
   | gethaulbook.com, tryhaulbook.com, usehaulbook.com, haulbookhq.com | 2026-10-10 (same day) | OpusDNS |
   | haulbooktms.com | 2026-11-25 | Squarespace Domains |

   If you registered the four OpusDNS names on October 10, check that account, because you may already own a usable domain. haulbook.io looked unregistered, but that lookup was rate-limited, so confirm it on Cloudflare before counting on it.

2. **Register it on Cloudflare:** sign up, then Domain Registration → Register Domains. A .com costs $11.17 a year at cost; other endings vary.
3. **Set up email in Resend:** Domains → Add domain → use `mail.<yourdomain>`. Copy the DNS records Resend shows into Cloudflare DNS, then click Verify in Resend.
4. **Hand it back:** once Resend shows the domain as verified, set `EMAIL_FROM` (for example `billing@mail.<yourdomain>`) on `haulbook-api`. That turns on factor packets, end-of-day reports, payment reminders and feedback emails. Later, `INBOUND_EMAIL_DOMAIN` (for example `in.<yourdomain>`) turns on rate cons by email and driver email. The web app and API can move to the same domain on Railway at any time.

## Sources

- [ICANN: Registrar accreditation application](https://www.icann.org/en/contracted-parties/accredited-registrars/how-to-become-a-registrar/registrar-application): $3,500 non-refundable application fee, 30-day reply, one-year review limit
- [ICANN: Registrar billing FAQ, May 28, 2026](https://itp.cdn.icann.org/en/files/accredited-registrars/registrar-billing-faq-28-05-2026-en.pdf): $4,000 annual accreditation fee, paid before accreditation
- [ICANN: FY27 registrar fees approved](https://itp.cdn.icann.org/en/files/communications/registrar-fee-approved-fy27-30-07-2026-en.pdf) and [FY27 fee approval request](https://itp.cdn.icann.org/en/files/communications/registrar-fee-approval-request-fy27-10-06-2026-en.pdf): $0.20 per domain-year, $3.8 million variable fee pool
- [ICANN: Accreditation financial requirements](https://www.icann.org/en/resources/registrars/accreditation/financials): $70,000 liquid capital
- [ICANN: RAA insurance FAQs](https://icann.org/resources/pages/raa-insurance-faqs-2015-09-30-en): $500,000 liability insurance requirement waived to $0
- [Verisign: Become a registrar](https://www.verisign.com/en_US/channel-resources/become-a-registrar/index.xhtml): separate Registry-Registrar Agreement, payment security, OT&E testing
- [Verisign Q1 2026 results (SEC filing)](https://www.sec.gov/Archives/edgar/data/1014473/000101447326000019/q12026earningsrelease.htm): .com fee from $10.26 to $10.97 on November 1, 2026
- [Verisign Q1 2026 10-Q](https://www.sec.gov/Archives/edgar/data/1014473/000101447326000020/vrsn-20260331.htm): up to 7% a year in the last four years of each six-year period, current period from October 26, 2024
- [Cloudflare Registrar docs](https://developers.cloudflare.com/registrar) and [Cloudflare: .com with no added fees](https://www.cloudflare.com/application-services/products/registrar/buy-com-domains): at-cost pricing
- [ResellerClub](https://www.resellerclub.com/domain-reseller), [Name.com API pricing](https://www.name.com/nameapi/pricing), [OpenSRS](https://opensrs.com/domains/overview), [101domain reseller program](https://www.101domain.com/domain_reseller_program.htm): reseller terms
- Domain availability: Verisign's public RDAP lookup (`rdap.verisign.com`), checked December 12, 2026
