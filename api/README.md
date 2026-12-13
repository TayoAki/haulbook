# HaulBook API

Backend for the HaulBook app. Bun + Hono + Postgres. Files go to an S3-compatible bucket (Railway Buckets), or to Postgres when no bucket is set.

Live: https://haulbook-api-production.up.railway.app (Railway project `haulbook`: service `haulbook-api`, `Postgres`, bucket `haulbook-files`).

## What it does

| Area | Endpoints (all under `/v1`) |
| --- | --- |
| Sign-in | `POST /auth/office/login` (email + password), `POST /auth/driver/login` (phone + PIN), `POST /auth/setup` (first company, needs `SETUP_KEY`), `POST /auth/demo` + `/auth/demo/reset` (when `DEMO_MODE=true`) |
| Data | `GET /snapshot`: everything the app shows. Drivers only get their own loads, without the broker rate |
| Loads | `POST /loads`, `PATCH /loads/:id` (drivers can only go booked → in transit → delivered), `DELETE /loads/:id` |
| Paperwork | `POST /loads/:id/documents` (pages + the phone's OCR text), `POST /documents` (scan with no load: matched from the OCR text, else it waits in the office inbox), `PATCH /documents/:id` (accept, ask for a rescan, reject, move, change type) |
| AI | `POST /ai/rate-con` reads a rate confirmation into load fields. POD uploads get a readable/signed check. Both use the Claude API with structured JSON output |
| Extras | `POST /loads/:id/accessorials` (driver report, priced from the company's rules), `PATCH /accessorials/:id` (office decision) |
| Billing | `POST /loads/:id/invoice/draft`, `POST /loads/:id/packet` (one PDF: invoice + rate con + POD), `POST /packets/send` (email via Resend, or FTP batch + CSV schedule for RTS), `POST /invoices/:id/paid` |
| QuickBooks Online | `GET /integrations/quickbooks/connect` → OAuth → `/callback`. Sending packets creates the customer and invoice in QBO. `POST /integrations/quickbooks/sync` marks invoices paid when the QBO balance is 0 |
| People | `POST/PATCH /drivers`, `POST/PATCH /brokers`, `PATCH /settings`, `PUT /settings/factor-ftp` |
| Reports & jobs | `GET /reports/eod`, `POST /cron/eod` and `/cron/quickbooks-payments` (header `x-cron-secret`) |
| Push | `POST /me/push-devices` (phone's Expo token, language, app version; same token from another user moves to them), `DELETE /me/push-devices/:token` (sign-out), `GET/PATCH /me/notifications` (office push choices), `POST /cron/push-receipts` (every 15 min: turns off phones that deleted the app). Sends go through `src/push.ts` only |
| Store readiness | `POST /me/company/delete` (owner, confirm with the company name: all logins stop, purge queued in `company_deletions`), `GET /privacy` (text in `legal/privacy.ts`), `/health` has `minAppVersion` and `storeUrls` |
| Files | `GET /files/:key?exp&sig`: signed links that expire, so images load without an auth header |

## Environment

| Variable | Needed | What for |
| --- | --- | --- |
| `DATABASE_URL` | yes | Postgres (`${{Postgres.DATABASE_URL}}` on Railway) |
| `JWT_SECRET` | yes | Signs sessions and file links |
| `PUBLIC_URL` | yes | This API's public URL (file links, QuickBooks redirect) |
| `SETUP_KEY` | first run | Lets `/auth/setup` create the first company |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | recommended | Bucket for scans and packets |
| `ANTHROPIC_API_KEY`, `AI_MODEL` | optional | Rate-con reading and POD checks |
| `RESEND_API_KEY`, `EMAIL_FROM` | optional | Emailing packets to the factor and the end-of-day report |
| `QBO_CLIENT_ID`, `QBO_CLIENT_SECRET`, `QBO_ENVIRONMENT` | optional | QuickBooks Online (sandbox or production). Redirect URI to register at Intuit: `${PUBLIC_URL}/v1/integrations/quickbooks/callback` |
| `CRON_SECRET` | optional | Protects `/cron/*` |
| `EXPO_ACCESS_TOKEN` | optional | Expo push (enhanced security). Unset = no pushes sent; phones still register |
| `MIN_APP_VERSION`, `IOS_STORE_URL`, `ANDROID_STORE_URL` | optional | Older app versions show "Update HaulBook" with a store link |
| `MAPBOX_PUBLIC_TOKEN` | optional | Track plan: public (pk.) Mapbox token for the live web truck map. URL-restrict it to the app's domain in Mapbox. Unset = map picture + list |
| `HERE_REVGEOCODE_URL` | optional | Track plan: HERE reverse geocode base for the truck card's nearest city (defaults to HERE's revgeocode host; to `HERE_GEOCODE_URL` when that is a local fake); uses `HERE_API_KEY` |
| `PRIVACY_POLICY_URL` | optional | Send `/v1/privacy` to a page hosted elsewhere |
| `DEMO_MODE` | optional | `true` adds the demo company and one-tap demo logins. Turn off for a real launch |
| `SAMPLE_PAGES` | test servers only | `true` lets every company file drawn sample pages ("use a sample page"). Off, only the demo company can; real companies must upload a photo or PDF |

## Run locally

```bash
bun install
DATABASE_URL=postgres://... JWT_SECRET=dev PUBLIC_URL=http://localhost:3000 SETUP_KEY=dev DEMO_MODE=true bun src/index.ts
bun test        # end-to-end tests against API_URL (default http://127.0.0.1:3100); FTP test needs a local FTP server, or FTP_HOST= to skip
```

## Deploying

The live service is a Railway Function: one file of code that Railway runs with Bun. Today that file is a merged copy of `src/`, pasted in through Railway. For ongoing work, put this folder in a GitHub repo and connect it to the `haulbook-api` service: Railway builds it with Bun and runs `bun src/index.ts`. Keep the same variables.

`scripts/upload.ts` copies a local folder into the bucket, for example the app's web build into `web/` so the API serves it at `/`. Run it with the bucket credentials from Railway's dashboard.

## Factoring notes

- **RTS Pro** has no public API. Other trucking apps send invoice batches to RTS by **FTP**. Ask your RTS rep to open an FTP integration ticket for your MC number. Confirm with them the file naming and the schedule format they want; the CSV here is a starting point.
- Payment status from RTS comes from reports downloaded from the RTS Pro portal. That isn't automated here.
- **DAT** needs a DAT One plan with API access, plus integration credentials from DAT support. The endpoint is a placeholder until then.
