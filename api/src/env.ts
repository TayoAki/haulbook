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

  // Object storage (Railway bucket / any S3). Without it, files are kept in Postgres.
  s3: {
    endpoint: e('S3_ENDPOINT'),
    bucket: e('S3_BUCKET'),
    region: e('S3_REGION', 'auto'),
    accessKeyId: e('S3_ACCESS_KEY_ID'),
    secretAccessKey: e('S3_SECRET_ACCESS_KEY'),
  },

  // AI document reading (Claude API)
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
  },

  cronSecret: e('CRON_SECRET'),
};

export const has = {
  s3: () => !!(env.s3.endpoint && env.s3.bucket && env.s3.accessKeyId && env.s3.secretAccessKey),
  ai: () => !!env.anthropicKey,
  email: () => !!(env.resendKey && env.emailFrom),
  qbo: () => !!(env.qbo.clientId && env.qbo.clientSecret && env.publicUrl),
};
