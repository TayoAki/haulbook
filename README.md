# HaulBook

Trucking back office, from booking to billing.

| Folder | What | Runs on |
| --- | --- | --- |
| `app/` | Expo (React Native) app: office/admin view and driver app. Also builds for the web | Railway service `haulbook-web` (web build) |
| `api/` | Bun + Hono + Postgres API | Railway service `haulbook-api` |

- Web app: built with `npm run build:web` in `app/` and served by `app/web/server.mjs`. Railway sets `EXPO_PUBLIC_API_URL` at build time.
- Demo logins (office and three drivers) are on the sign-in screen while the API has `DEMO_MODE=true`.

See `app/README.md` and `api/README.md`.
