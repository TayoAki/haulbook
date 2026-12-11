// All configuration comes from environment variables. Only DATABASE_URL and JWT_SECRET are required.
const e = (k: string, d = '') => (Bun.env[k] ?? d).trim();

export const env = {
  port: Number(e('PORT', '3000')),
  databaseUrl: e('DATABASE_URL'),
  jwtSecret: e('JWT_SECRET'),
  /** Public base URL of this API, e.g. https://haulbook-api.up.railway.app. Used for file links and the QuickBooks redirect. */
  publicUrl: e('PUBLIC_URL').replace(/\/$/, ''),
  /** Needed once to create the first company and office user (POST /v1/auth/setup). */
  setupKey: e('SETUP_KEY'),
  /** One-tap demo logins into a sample company. Turn off for a real launch. */
  demoMode: e('DEMO_MODE') === 'true',
  /** Let new carriers create their own company without the setup key. */
  openSignup: e('OPEN_SIGNUP') === 'true',

  // Object storage (Railway bucket / any S3). Without it, files are kept in Postgres.
  s3: {
    endpoint: e('S3_ENDPOINT'),
    bucket: e('S3_BUCKET'),
    region: e('S3_REGION', 'auto'),
    accessKeyId: e('S3_ACCESS_KEY_ID'),
    secretAccessKey: e('S3_SECRET_ACCESS_KEY'),
  },

  // AI document reading through OpenRouter (preferred): one key, any model, automatic fallbacks.
  openrouterKey: e('OPENROUTER_API_KEY'),
  /** Cheap vision model that reads most rate cons (and checks PODs Jev isn't sure about). */
  aiModelFast: e('AI_MODEL_FAST', 'google/gemini-3.5-flash-lite'),
  /** Stronger model for a second try when the cheap answer doesn't hold together. */
  aiModelStrong: e('AI_MODEL_STRONG', 'anthropic/claude-sonnet-5.5'),
  /** Comma-separated models OpenRouter falls back to if the fast model is down. */
  aiFallbackModels: e('AI_FALLBACK_MODELS', 'anthropic/claude-haiku-5.5').split(',').map((s) => s.trim()).filter(Boolean),
  /** TypeSafe's decision model, for POD checks and sorting scans. */
  jevModel: e('JEV_MODEL', 'jev-latest'),
  /** Jev answers at or beyond this probability (or 1 minus it) are trusted; in between, a vision model decides. */
  jevThreshold: Number(e('JEV_THRESHOLD', '0.85')),
  // Legacy: direct Claude API, used only when OPENROUTER_API_KEY isn't set.
  anthropicKey: e('ANTHROPIC_API_KEY'),
  aiModel: e('AI_MODEL', 'claude-sonnet-5-5'),

  // Email (Resend) for factor packets and the end-of-day report
  resendKey: e('RESEND_API_KEY'),
  emailFrom: e('EMAIL_FROM'),

  // QuickBooks Online
  qbo: {
    clientId: e('QBO_CLIENT_ID'),
    clientSecret: e('QBO_CLIENT_SECRET'),
    environment: e('QBO_ENVIRONMENT', 'sandbox') as 'sandbox' | 'production',
    /** Verifier token from the Intuit developer portal (Webhooks). Without it, webhooks are refused and the cron poll reconciles instead. */
    webhookVerifier: e('QBO_WEBHOOK_VERIFIER'),
    /** Tests only: point the API at a fake QuickBooks. */
    apiBase: e('QBO_API_BASE'),
  },
  /** Where "Open DAT" goes. Booking happens on DAT; the load is entered here by hand (or from the rate con). */
  datUrl: e('DAT_URL', 'https://one.dat.com/search-loads'),

  cronSecret: e('CRON_SECRET'),
  // HaulBook's own subscription billing (Stripe). Prices come from pricing/catalog.json, not from here.
  stripe: {
    secretKey: e('STRIPE_SECRET_KEY'),
    webhookSecret: e('STRIPE_WEBHOOK_SECRET'),
    /** Tests only: point at a fake Stripe. */
    apiBase: e('STRIPE_API_BASE'),
    /** Stripe Tax on Checkout. Turn on once tax registrations are set up. */
    tax: e('STRIPE_TAX') === 'true',
  },
  /** Plan limits and features block actions only when this is on. Off: everything is counted and shown, nothing blocked. */
  billingEnforce: e('BILLING_ENFORCE') === 'true',
  /** Lets HaulBook's own team change pricing and company plans through /v1/admin. Unset = admin API off. */
  platformAdminToken: e('PLATFORM_ADMIN_TOKEN'),

  // Truck miles and rate per mile (plan 11). HERE Routing v8 (truck mode) + HERE Geocoding.
  mileage: {
    /** here | fake | off. Unset: here when HERE_API_KEY is set, otherwise off (typed miles only). fake = built-in table, for demos. */
    provider: e('MILEAGE_PROVIDER', e('HERE_API_KEY') ? 'here' : 'off') as 'here' | 'fake' | 'off',
    hereKey: e('HERE_API_KEY'),
    /** Tests point these at a fake HERE. */
    hereGeocodeUrl: e('HERE_GEOCODE_URL', 'https://geocode.search.hereapi.com/v1').replace(/\/$/, ''),
    hereRouterUrl: e('HERE_ROUTER_URL', 'https://router.hereapi.com/v8').replace(/\/$/, ''),
    /** Saving a load waits this long for miles, then saves without them. */
    timeoutMs: Number(e('MILEAGE_TIMEOUT_MS', '4000')),
    /** How long geocodes and routes are kept. Set to what HERE's terms allow. */
    cacheDays: Number(e('MILEAGE_CACHE_DAYS', '30')),
  },

  /** Seals integration tokens and passwords at rest (AES-256-GCM). Required for ELD connections. */
  integrationsKey: e('INTEGRATIONS_KEY'),

  // ELD / telematics (plan 13). Providers are off unless listed here and their keys are set.
  telematics: {
    /** Comma list: samsara, motive, geotab. */
    providers: e('TELEMATICS_PROVIDERS').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    samsara: {
      clientId: e('SAMSARA_CLIENT_ID'),
      clientSecret: e('SAMSARA_CLIENT_SECRET'),
      /** API and OAuth host. Tests point it at a fake Samsara. */
      apiBase: e('SAMSARA_API_BASE', 'https://api.samsara.com').replace(/\/$/, ''),
    },
    motive: {
      clientId: e('MOTIVE_CLIENT_ID'),
      clientSecret: e('MOTIVE_CLIENT_SECRET'),
      apiBase: e('MOTIVE_API_BASE', 'https://api.gomotive.com').replace(/\/$/, ''),
      /** OAuth authorize and token host. Defaults to MOTIVE_API_BASE when that is overridden (tests). */
      oauthBase: e('MOTIVE_OAUTH_BASE', e('MOTIVE_API_BASE') || 'https://gomotive.com').replace(/\/$/, ''),
    },
    geotab: {
      /** Server a fleet's database starts on when they don't name one. */
      server: e('GEOTAB_SERVER', 'my.geotab.com'),
      /** Tests only: every Geotab call goes to <base>/<server>/apiv1 on a fake. */
      apiBase: e('GEOTAB_API_BASE').replace(/\/$/, ''),
    },
  },
};

export const has = {
  s3: () => !!(env.s3.endpoint && env.s3.bucket && env.s3.accessKeyId && env.s3.secretAccessKey),
  ai: () => !!(env.openrouterKey || env.anthropicKey),
  jev: () => !!env.openrouterKey,
  email: () => !!(env.resendKey && env.emailFrom),
  qbo: () => !!(env.qbo.clientId && env.qbo.clientSecret && env.publicUrl),
  stripe: () => !!env.stripe.secretKey,
  mileage: () => env.mileage.provider === 'fake' || (env.mileage.provider === 'here' && !!env.mileage.hereKey),
  /** An ELD provider can be connected: listed in TELEMATICS_PROVIDERS, keys set, secrets can be sealed. */
  telematics: (p: 'samsara' | 'motive' | 'geotab') => {
    const t = env.telematics;
    if (!t.providers.includes(p) || !env.integrationsKey) return false;
    if (p === 'geotab') return true;
    return !!(t[p].clientId && t[p].clientSecret && env.publicUrl);
  },
};
