# Product

<!-- impeccable:product-schema 1 -->

## Platform

adaptive

One Expo (React Native) app. Drivers use it as an iOS or Android app in the cab; the office uses the same app in a browser (react-native-web), on a desktop-width layout.

## Users

Small and mid-size trucking carriers, from a few trucks to fleets of 100+.

- **Owner / dispatcher (office, web):** books loads (from DAT or directly with brokers), assigns drivers, watches the week's loads, approves extra charges, chases missing paperwork.
- **Biller (office, web):** turns delivered loads into invoice packets, hands them to the factoring company (RTS Pro and others) or bills brokers directly, records submitted / funded / paid. In mid-size fleets this is a separate person or team.
- **Driver (phone):** sees today's load, marks picked up and delivered, scans the rate con, BOL and signed POD, reports detention, lumper and other extras. Often in poor signal, gloved or in a hurry; some prefer Spanish.

## Product Purpose

Take a fleet from booked load to paid invoice in one app: booking, driver scanning, extra-charge approval, missing-paperwork requests and batch invoice packets the factor accepts. Success is a load that is billed the day it delivers, with nothing missing, and fewer phone calls between office and drivers.

## Positioning

Booked load to paid, in one app. Invoicing is built in; QuickBooks Online is an optional automatic sync, not a requirement. The packet (invoice + rate con + signed POD + receipts) is the unit of work, and every invoice's handoff is tracked separately: exported, submitted, funded, paid.

## Operating Context

- Loads come from DAT (booked on DAT One, then entered here by hand or by scanning the broker's rate confirmation) and from brokers directly.
- Rate cons arrive as emailed PDFs or photos; PDFs are read from their text first, then by an AI model if needed. The dispatcher always checks highlighted fields.
- Drivers scan on the phone (on-device OCR); POD signature checks run after upload.
- Factoring: most factors (RTS Pro) take packets uploaded in their portal: HaulBook exports one PDF per batch plus a CSV schedule. Email and FTP are used only where the factor has set them up.
- QuickBooks Online: connected in Settings by an admin; approved invoices sync, the packet is attached, webhooks reconcile payments.
- Weekly rhythm: the schedule is viewed by week; an end-of-day email lists delivered loads, missing paperwork and invoices sent.

## Capabilities and Constraints

- Roles: office (owner, dispatcher, biller) and driver. Several office logins per company.
- Terminology: load number, pickup (PU) number, rate con, BOL, POD, lumper, detention, layover, TONU, accessorials ("extras"), packet, factor, schedule, short pay.
- Drivers do not see the broker rate.
- Offline uploads queue on the phone and send when signal returns.
- DAT: link-out only today. In-app DAT search needs DAT's licensed API, display rights and certification: undecided, do not promise it.
- Factor submission APIs: none verified; do not imply automatic submission to RTS.
- Undecided: pricing, onboarding of mid-size fleets (bulk driver import, multiple billers' permissions).

## Brand Commitments

Name: HaulBook. Voice: plain, short, working-language of carriers ("rate con", "POD", "packet"); says exactly what is missing and what to do next. Spanish on driver screens.

## Evidence on Hand

- Demo company "Reed Transport LLC" with sample loads, brokers (Bluewater Logistics), drivers and paperwork, in the offline demo and the live demo logins.
- Persona simulation report (1,000 simulated users) and rate con reading benchmark (40 generated rate cons) in the project's out/ folder.
- No customer testimonials, logos, pricing or usage numbers exist: do not invent them.

## Product Principles

1. Every screen answers "what's missing, and who does it next?"
2. The driver's job is a few big taps, even offline and in Spanish.
3. Nothing reaches a factor or broker without the office seeing it first.
4. Track money states honestly: exported, submitted, funded and paid are different facts.
5. Integrations are optional; the core loop works on its own.

## Accessibility & Inclusion

Driver screens: large touch targets, high contrast for sun glare, readable at arm's length, Spanish translation. Office screens: keyboard-usable on desktop web.
