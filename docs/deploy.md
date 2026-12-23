# How HaulBook is deployed

HaulBook runs on Railway, project `haulbook`, environment `production`. Merging to `main` deploys the API and the web
app. This page records the settings that live in the Railway dashboard, so a change there can be reviewed here too.
It lists variable names only, never values. Last checked against Railway on 2026-12-22.

## Services

| Service | What it is | Source | Build | Start | Health check |
|---|---|---|---|---|---|
| `haulbook-api` | The server (Bun, Hono) | this repo, `main`, root `/api` | Railpack, `bun scripts/fetch-cli.ts` | `bun src/index.ts` | `/v1/health` |
| `haulbook-web` | The office web app | this repo, `main`, root `/app` | Railpack, `npm run build:web` | `node web/server.mjs` | `/` |
| `haulbook-cron` | Scheduled jobs | a Railway function (copy in `ops/railway/haulbook-cron.ts`) | none | runs every 5 minutes (`*/5 * * * *`) | none |
| `Postgres` | The database | Railway Postgres | | | daily, weekly and monthly backups |

Each service runs one copy in `sfo`. "Wait for CI" is off on both repo services: turn it on once the CI workflow
(`.github/workflows/ci.yml`) has passed on `main`, so a failing test stops a deploy.

`haulbook-cron` is edited in the Railway dashboard, not deployed from this repo. When it changes there, copy the new
code into `ops/railway/haulbook-cron.ts` in the same pull request.

## Variables on `haulbook-api`

Required: `DATABASE_URL`, `JWT_SECRET`, `PUBLIC_URL`.

Who may sign up:

- `SETUP_KEY`: needed to create a company while `OPEN_SIGNUP` is not `true`. A company made with the key is trusted
  as it is.
- `OPEN_SIGNUP`: `true` lets anyone create a company. Such a company confirms its email from a link before HaulBook
  sends email or reads documents for it.
- `DEMO_MODE`: `true` turns on the one-tap demo company. While it is off, demo sessions are refused.

Partners (each feature is off until its variables are set): `OPENROUTER_API_KEY`, `AI_MODEL`, `RESEND_API_KEY`,
`EMAIL_FROM`, `RESEND_WEBHOOK_SECRET`, `INBOUND_EMAIL_DOMAIN`, `EXPO_ACCESS_TOKEN`, `MAPBOX_PUBLIC_TOKEN`,
`MAPBOX_SERVER_TOKEN`, `TELEMATICS_PROVIDERS`, `INTEGRATIONS_KEY`, `QBO_ENVIRONMENT`, `QBO_TOKEN_KEY`,
`S3_*` and `EDITORS_S3_*` (file storage), `FEEDBACK_EMAIL`, `PLATFORM_ADMIN_TOKEN`, `CRON_SECRET`.

`OAUTH_CONNECTIONS`: leave it unset. QuickBooks, Samsara and Motive connect through the partner's own sign-in page,
and that connection is not yet tied to the person signed in to HaulBook (audit finding S14). Until that is fixed,
those three stay off even when their keys are set; setting this to `on` switches them on. Geotab is not affected.

`INTEGRATIONS_KEY` seals ELD connections and the factor FTP password in the database. Changing it makes the sealed
values unreadable: the affected carriers would have to enter them again.

Limits (all optional; the defaults are in `api/src/env.ts`):

- `CAP_AI_DEMO`, `CAP_AI_TRIAL`, `CAP_AI_PAID`: AI document reads per company per day (10, 50, 300).
- `CAP_EMAIL_NEW`, `CAP_EMAIL`: emails per company per day in its first 30 days, and after (100, 500).
- `CLIENT_IP_HEADER`: the request header that names the caller's network address, for the per-address limits on
  sign-in and sign-up. On Railway it defaults to `x-real-ip`, which Railway's proxy sets.
- `FTP_ALLOWED_HOSTS`: FTP hosts that may be private addresses. For the test harness only; leave it unset.

## Variables on `haulbook-web`

`EXPO_PUBLIC_API_URL` (the API's public address, built into the web app), `NODE_ENV`, `CI`, and `EDITORS_S3_*`
(where the build fetches the document editors from).

## Variables on `haulbook-cron`

`API_URL`, `CRON_SECRET` (a reference to the API's), `RESEND_API_KEY`, `ALERT_FROM`, `ALERT_EMAIL`.

## Checks before a deploy

`.github/workflows/ci.yml` runs on every push to `main` and every pull request:

- API: typecheck, then the whole test suite against fake partners (`scripts/test-env.sh`), the plan suite and the
  open sign-up suite.
- App: typecheck, lint, and the app's logic tests (`app/test`).

To run the same checks on your own machine, with Postgres on `127.0.0.1:5432` (user `hb`, password `hb`, database
`haulbook_fint`):

```
./scripts/test-env.sh api        # one shell: the server with every feature on, against fakes
./scripts/test-env.sh test       # another shell: the tests
./scripts/test-env.sh plans-api  # and plans-test, open-api and open-test, for the two smaller suites
cd api && bun run typecheck
cd app && npm run typecheck && npm run lint && npm test
```
