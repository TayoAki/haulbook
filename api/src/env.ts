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
  /** Sample pages ("use a sample page") for every company, not just the demo. Test servers only. */
  samplePages: e('SAMPLE_PAGES') === 'true',
  /** Let new carriers create their own company without the setup key. */
  openSignup: e('OPEN_SIGNUP') === 'true',
  /**
   * Daily caps per company on partner costs (usage.ts). AI document reads: demo, trial, paying. Emails: a company's
   * first 30 days, and after. Raise a number here when a real customer needs more.
   */
  caps: {
    aiDemo: Number(e('CAP_AI_DEMO', '10')),
    aiTrial: Number(e('CAP_AI_TRIAL', '50')),
    aiPaid: Number(e('CAP_AI_PAID', '300')),
    emailNew: Number(e('CAP_EMAIL_NEW', '100')),
    email: Number(e('CAP_EMAIL', '500')),
  },
  /**
   * Connections made through a partner's own sign-in page (QuickBooks, Samsara, Motive) stay off until this is "on".
   * They are not yet tied to the person signed in to HaulBook (audit finding S14): someone could be talked into
   * approving a link that connects their partner account to another carrier's company. Leave it unset in production
   * until that is fixed. The test harness sets it, to run those flows against fakes. Geotab is not affected: it
   * connects with an API user typed into Settings.
   */
  oauthConnections: e('OAUTH_CONNECTIONS') === 'on',
  /** FTP hosts that may be private addresses (comma-separated). For the test harness's local FTP server only. */
  ftpAllowedHosts: e('FTP_ALLOWED_HOSTS').toLowerCase().split(',').map((h) => h.trim()).filter(Boolean),
  /**
   * Request header that names the caller's network address, for per-address limits (limits.ts). Railway's proxy
   * sets X-Real-IP, so that is the default there. Empty elsewhere: the connection's own address is used.
   */
  clientIpHeader: e('CLIENT_IP_HEADER', e('RAILWAY_ENVIRONMENT') ? 'x-real-ip' : '').toLowerCase(),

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
  /** OpenRouter API base. Tests point it at a fake OpenRouter. */
  openrouterBase: e('OPENROUTER_API_BASE', 'https://openrouter.ai/api/v1').replace(/\/$/, ''),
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
  /** Sending address on the verified domain, e.g. billing@mail.haulbook.app. Mail goes out as "<Company> via HaulBook". */
  emailFrom: e('EMAIL_FROM'),
  /** Tests only: point the API at a fake Resend. */
  resendApiBase: e('RESEND_API_BASE', 'https://api.resend.com').replace(/\/$/, ''),
  /** Signing secret of the Resend webhook (whsec_...). Without it, delivery events and inbound mail are refused. */
  /** Where people open the web app (e.g. https://haulbook-web-production.up.railway.app). Optional: emails to drivers link to their load when it is set. */
  webUrl: e('WEB_URL').replace(/\/$/, ''),
  resendWebhookSecret: e('RESEND_WEBHOOK_SECRET'),
  /** Receiving domain with its MX at Resend, e.g. in.haulbook.app. Set = rate cons by email is on. */
  inboundDomain: e('INBOUND_EMAIL_DOMAIN').toLowerCase(),
  /** Most drafts one company can get by email in 24 hours (stops mail loops and spam). */
  inboundDailyCap: Number(e('INBOUND_DAILY_CAP', '200')),

  // QuickBooks Online
  qbo: {
    clientId: e('QBO_CLIENT_ID'),
    clientSecret: e('QBO_CLIENT_SECRET'),
    environment: e('QBO_ENVIRONMENT', 'sandbox') as 'sandbox' | 'production',
    /** Verifier token from the Intuit developer portal (Webhooks). Without it, webhooks are refused and the cron poll reconciles instead. */
    webhookVerifier: e('QBO_WEBHOOK_VERIFIER'),
    /** Tests only: point the API at a fake QuickBooks. */
    apiBase: e('QBO_API_BASE'),
    /** Tests only: point the OAuth token and revoke calls at a fake Intuit. Defaults to QBO_API_BASE when that is set. */
    oauthBase: e('QBO_OAUTH_BASE') || e('QBO_API_BASE'),
    /** Secret (32+ characters) that encrypts QuickBooks tokens at rest. Without it, Connect is off. */
    tokenKey: e('QBO_TOKEN_KEY'),
    /** Old token keys (comma-separated) still accepted while rows are re-encrypted with the new one on boot. */
    tokenKeyPrevious: e('QBO_TOKEN_KEY_PREVIOUS'),
    /** Only companies with the QuickBooks beta flag may connect. Defaults to on in production. */
    betaOnly: e('QBO_BETA_ONLY', e('QBO_ENVIRONMENT') === 'production' ? 'true' : 'false') === 'true',
    /** Webhook events for one company are gathered this long before one reconcile runs (and at most once a minute). */
    webhookDebounceMs: Number(e('QBO_WEBHOOK_DEBOUNCE_MS', '2000')),
  },
  /** Where "Open DAT" goes. Booking happens on DAT; the load is entered here by hand (or from the rate con). */
  datUrl: e('DAT_URL', 'https://one.dat.com/search-loads'),
  /** Where "Open Truckstop" and "Open 123Loadboard" go (link-out only; booking happens on the board). */
  truckstopUrl: e('TRUCKSTOP_URL', 'https://truckstop.com/'),
  lb123Url: e('LB123_URL', 'https://www.123loadboard.com/'),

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
    /** Track plan: nearest city on the truck card. Defaults to HERE_GEOCODE_URL when that is a local fake, else HERE's host. */
    hereRevgeocodeUrl: e('HERE_REVGEOCODE_URL', /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(e('HERE_GEOCODE_URL')) ? e('HERE_GEOCODE_URL') : 'https://revgeocode.search.hereapi.com/v1').replace(/\/$/, ''),
    hereRouterUrl: e('HERE_ROUTER_URL', 'https://router.hereapi.com/v8').replace(/\/$/, ''),
    /** Saving a load waits this long for miles, then saves without them. */
    timeoutMs: Number(e('MILEAGE_TIMEOUT_MS', '4000')),
    /** How long geocodes and routes are kept. Set to what HERE's terms allow. */
    cacheDays: Number(e('MILEAGE_CACHE_DAYS', '30')),
  },
  // Push notifications through Expo's push service (one API in front of APNs and FCM).
  expoPush: {
    /** Expo access token with "enhanced security for push" on. Unset = no pushes are sent (phones still register). */
    accessToken: e('EXPO_ACCESS_TOKEN'),
    /** Tests only: point at a fake Expo push service. */
    apiBase: e('EXPO_PUSH_API_BASE', 'https://exp.host').replace(/\/$/, ''),
  },
  /** Oldest app version the API still supports, e.g. 1.2.0. Older installs show "Update HaulBook". Unset = no gate. */
  minAppVersion: e('MIN_APP_VERSION'),
  /** Store pages for the update screen. */
  iosStoreUrl: e('IOS_STORE_URL'),
  androidStoreUrl: e('ANDROID_STORE_URL'),
  // Broker tracking link (plan 08): Mapbox Static Images (map picture) and Directions (driving-traffic ETA), server side only.
  mapbox: {
    /** Secret token restricted to Static Images and Directions. Unset = no map picture; ETA is a labelled straight-line estimate. */
    token: e('MAPBOX_SERVER_TOKEN'),
    /** Tests point this at a fake Mapbox. */
    apiBase: e('MAPBOX_API_BASE', 'https://api.mapbox.com').replace(/\/$/, ''),
    style: e('MAPBOX_STYLE', 'mapbox/streets-v12'),
    /** Track plan: public (pk.) token for Mapbox GL JS on the web map. URL-restricted to the app's domains in production.
     *  Unset = the map screen shows the static map picture and the list. */
    publicToken: e('MAPBOX_PUBLIC_TOKEN'),
  },
  /** Public tracking page: most requests an hour per link and per IP (page and map picture both count). */
  trackingRatePerHour: Number(e('TRACKING_RATE_PER_HOUR', '60')),
  /** Optional: send /v1/privacy to a privacy policy hosted elsewhere instead of api/legal/privacy.html. */
  privacyPolicyUrl: e('PRIVACY_POLICY_URL'),
  /** Network days-to-pay across fleets that opted in (plan 09). Off until enough fleets share. */
  networkDaysToPay: e('NETWORK_DTP') === 'true',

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

  // Fuel card live feed (plan 16 ticket 08): AtoB Partner API. Credentials come from an AtoB partnership (human step).
  // Off unless both the key and the webhook secret are set; statement file import works without them.
  atob: {
    apiKey: e('ATOB_API_KEY'),
    /** Production https://partner-api.atob.com, sandbox https://partner-api-sandbox.atob.com; tests point it at a fake. */
    apiBase: e('ATOB_API_BASE', 'https://partner-api.atob.com').replace(/\/$/, ''),
    /** Standard Webhooks signing secret (whsec_...). */
    webhookSecret: e('ATOB_WEBHOOK_SECRET'),
  },
};

export const has = {
  s3: () => !!(env.s3.endpoint && env.s3.bucket && env.s3.accessKeyId && env.s3.secretAccessKey),
  ai: () => !!(env.openrouterKey || env.anthropicKey),
  jev: () => !!env.openrouterKey,
  email: () => !!(env.resendKey && env.emailFrom),
  /** Rate cons by email: receiving domain, webhook secret and the API key to fetch the mail. */
  inbound: () => !!(env.inboundDomain && env.resendWebhookSecret && env.resendKey),
  qbo: () => !!(env.oauthConnections && env.qbo.clientId && env.qbo.clientSecret && env.publicUrl && env.qbo.tokenKey.length >= 32),
  stripe: () => !!env.stripe.secretKey,
  mileage: () => env.mileage.provider === 'fake' || (env.mileage.provider === 'here' && !!env.mileage.hereKey),
  push: () => !!env.expoPush.accessToken,
  /**
   * An ELD provider can be connected: listed in TELEMATICS_PROVIDERS, keys set, secrets can be sealed. Samsara and
   * Motive connect through their sign-in pages, so they also need OAUTH_CONNECTIONS (see oauthConnections above).
   */
  telematics: (p: 'samsara' | 'motive' | 'geotab') => {
    const t = env.telematics;
    if (!t.providers.includes(p) || !env.integrationsKey) return false;
    if (p === 'geotab') return true;
    return !!(env.oauthConnections && t[p].clientId && t[p].clientSecret && env.publicUrl);
  },
  mapbox: () => !!env.mapbox.token,
  /** AtoB live fuel card feed (plan 16). */
  atob: () => !!(env.atob.apiKey && env.atob.webhookSecret),
};
