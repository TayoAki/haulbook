// App identity and build settings on top of app.json. See RELEASING.md.
const { existsSync } = require('node:fs');

/**
 * Store identity. The owner decides these before the first upload: Apple and Google never let them change after.
 * Placeholders until then; override with env vars to try another value without editing this file.
 */
const BUNDLE_ID = process.env.APP_BUNDLE_ID || 'com.haulbook.app';
/** From `eas init` (Expo account > project). Push tokens and updates need it. Empty = not set up yet. */
const EAS_PROJECT_ID = process.env.EAS_PROJECT_ID || 'e24e9559-5e78-48f2-9e32-b13a9ca76091';
/** Expo account or organization that owns the project. */
const EAS_OWNER = process.env.EAS_OWNER || 'tayom';
/** Firebase config for Android push. Public file (Expo docs); on EAS it comes from a file env var. */
const GOOGLE_SERVICES = process.env.GOOGLE_SERVICES_JSON || (existsSync('./google-services.json') ? './google-services.json' : undefined);

/** @param {import('expo/config').ConfigContext} ctx @returns {import('expo/config').ExpoConfig} */
module.exports = ({ config }) => ({
  ...config,
  owner: EAS_OWNER,
  ios: { ...config.ios, bundleIdentifier: BUNDLE_ID },
  android: { ...config.android, package: BUNDLE_ID, ...(GOOGLE_SERVICES ? { googleServicesFile: GOOGLE_SERVICES } : {}) },
  // JS-only fixes go out with EAS Update to phones on the same app version; a native change means a new version (and store build).
  ...(EAS_PROJECT_ID ? { updates: { url: `https://u.expo.dev/${EAS_PROJECT_ID}` } } : {}),
  extra: { ...config.extra, eas: { ...(config.extra?.eas ?? {}), ...(EAS_PROJECT_ID ? { projectId: EAS_PROJECT_ID } : {}) } },
});
