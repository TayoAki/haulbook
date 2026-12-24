// A copy of the code that runs in the Railway function "haulbook-cron" (bun 1.4.4, cron */5 * * * *).
// Railway runs the function's own copy, edited in the Railway dashboard: changing this file changes nothing by itself.
// When the function is edited there, paste the new code here in the same pull request, so the two stay the same.
// Copied from production on 2026-12-22.
//
// HaulBook scheduled jobs. Railway runs this every 5 minutes (cron "*/5 * * * *"); it calls the API's
// POST /v1/cron/<job> endpoints, each on its own schedule. Times are UTC: 00:00 UTC is 6pm Central in winter, 7pm in summer.
// Each run also checks GET /v1/health, and emails ALERT_EMAIL when the API is down or a job fails
// (at most one email per problem per hour: Resend drops repeats with the same idempotency key).
//
// Variables: API_URL (the API's public URL) and CRON_SECRET (same value as on haulbook-api; set as a reference).
// Alerts: RESEND_API_KEY and ALERT_FROM (references to haulbook-api's RESEND_API_KEY and EMAIL_FROM), and ALERT_EMAIL
// (comma-separated). Without ALERT_EMAIL, problems are only logged.
// Optional: JOBS=eod,reminders runs only those jobs on the next run, whatever the time (for a one-off "Run now").

const API = (Bun.env.API_URL ?? '').replace(/\/$/, '');
const SECRET = Bun.env.CRON_SECRET ?? '';
if (!API || !SECRET) {
  console.error('API_URL and CRON_SECRET must both be set.');
  process.exit(1);
}

const now = new Date();
const hour = now.getUTCHours();
const slot = now.getUTCMinutes() - (now.getUTCMinutes() % 5); // the 5-minute slot this run belongs to
const weekday = now.getUTCDay(); // 0 Sunday, 1 Monday
const at = (h: number) => hour === h && slot === 0;

const due: string[] = [
  'free-time-alerts', // "free time ends in 30 minutes" and detention notices: every 5 minutes
  'telematics', //       ELD positions, stops, detention drafts: every 5 minutes
];
if (slot % 15 === 0) due.push('push-receipts', 'inbound', 'books'); // every 15 minutes (books: ledger sync, plan 17)
if (slot === 0) due.push('fuel-cards', 'quickbooks-payments'); // hourly
if (at(0)) due.push('eod'); // end-of-day email, 6pm Central
if (at(14)) due.push('reminders'); // payment reminders, 8am Central
if (at(9)) due.push('location-purge', 'fmcsa', 'plans', 'quickbooks-keepalive'); // daily, 3am Central
if (weekday === 1 && at(11)) due.push('settlements', 'brokers'); // Mondays, 5am Central

const only = (Bun.env.JOBS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const jobs = only.length ? only : due;

async function run(job: string): Promise<string | null> {
  const started = Date.now();
  try {
    const res = await fetch(`${API}/v1/cron/${job}`, {
      method: 'POST',
      headers: { 'x-cron-secret': SECRET },
      signal: AbortSignal.timeout(240_000),
    });
    const body = (await res.text()).replace(/\s+/g, ' ').slice(0, 400);
    console.log(`${job}: ${res.status} in ${Date.now() - started}ms ${body}`);
    return res.ok ? null : `${job}: HTTP ${res.status} ${body.slice(0, 200)}`;
  } catch (e) {
    console.error(`${job}: failed after ${Date.now() - started}ms: ${e}`);
    return `${job}: ${e}`;
  }
}

async function health(): Promise<string | null> {
  try {
    const res = await fetch(`${API}/v1/health`, { signal: AbortSignal.timeout(20_000) });
    const body = await res.json().catch(() => null);
    return res.ok && body?.ok === true ? null : `GET /v1/health answered HTTP ${res.status}`;
  } catch (e) {
    return `GET /v1/health failed: ${e}`;
  }
}

async function alert(kind: string, subject: string, lines: string[]) {
  const to = (Bun.env.ALERT_EMAIL ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const key = Bun.env.RESEND_API_KEY ?? '';
  const from = Bun.env.ALERT_FROM ?? '';
  if (!to.length || !key || !from) return console.error(`alert not emailed (ALERT_EMAIL, RESEND_API_KEY or ALERT_FROM unset): ${subject}`);
  const hourKey = now.toISOString().slice(0, 13); // e.g. 2026-12-13T03: one email per problem per hour
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': `haulbook-alert-${kind}-${hourKey}` },
      body: JSON.stringify({ from, to, subject, text: `${lines.join('\n')}\n\nChecked at ${now.toISOString()} by haulbook-cron on Railway.` }),
      signal: AbortSignal.timeout(20_000),
    });
    console.log(`alert "${subject}" emailed: HTTP ${res.status}`);
  } catch (e) {
    console.error(`alert "${subject}" could not be emailed: ${e}`);
  }
}

console.log(`${now.toISOString()} running: ${jobs.join(', ')}`);
const [failures, down] = await Promise.all([Promise.all(jobs.map(run)), health()]);
const failed = failures.filter((f): f is string => !!f);

if (down) {
  console.error(`API health check failed: ${down}`);
  await alert('api-down', 'HaulBook API is down', [down, `API: ${API}`]);
}
if (failed.length) {
  await alert(`jobs-${failed.map((f) => f.split(':')[0]).sort().join('-')}`, `HaulBook: ${failed.length} scheduled job${failed.length === 1 ? '' : 's'} failed`, failed);
}
if (down || failed.length) process.exit(1);
