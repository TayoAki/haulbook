# Releasing the HaulBook phone app

The app is built and shipped with EAS (Expo's cloud). Run EAS commands from `app/` as `npx eas-cli@latest <command>`.

## One-time setup (owner, needs accounts)

1. Pick the bundle ID / Android package. It is `com.haulbook.app` in `app.config.js` (`BUNDLE_ID`). It can never change after the first store upload.
2. `npx eas-cli@latest init`, then put the project id in `app.config.js` (`EAS_PROJECT_ID`) and the account in `EAS_OWNER`. Push tokens and updates need the project id.
3. Firebase: create a project with an Android app using the package above, download `google-services.json`, and add it to EAS as a file env var named `GOOGLE_SERVICES_JSON` (or commit it to `app/`; Expo's docs say it is public). Upload the FCM V1 service account key with `eas credentials` (Android > push notifications).
4. iOS: the first `eas build --platform ios` logs in to Apple and creates the distribution certificate and the push key.
5. Store submission keys live in EAS, not git: `eas credentials` > App Store Connect API key (iOS) and Google service account key (Android). Put the App Store Connect app id in `eas.json` (`submit.production.ios.ascAppId`).
6. Expo push security: turn on "enhanced security for push" in the Expo project, create an access token, and set `EXPO_ACCESS_TOKEN` on the API (Railway). Without it the API sends no pushes.
7. Add the cron job: `POST /v1/cron/push-receipts` with header `x-cron-secret: $CRON_SECRET`, every 15 minutes. It turns off phones that deleted the app.

## Build profiles and update channels

| Profile | Who | Channel |
|---|---|---|
| `development` | developers (dev client, installed by link) | `development` |
| `preview` | internal testers (installed by link) | `preview` |
| `production` | App Store and Google Play | `production` |

`runtimeVersion` follows the app `version` in `app.json`. An EAS Update only reaches phones on the same version.

## Ship a store release (native change, or a new version)

1. Bump `version` in `app.json` (e.g. 1.1.0). Build numbers go up by themselves (`autoIncrement`).
2. `npx eas-cli@latest build --profile production --platform all`
3. `npx eas-cli@latest submit --profile production --platform ios` (goes to TestFlight) and `--platform android` (Play internal testing track, as a draft).
4. Test the TestFlight / internal build on a real iPhone and Android phone (checklist below), then promote it in App Store Connect / Play Console.
5. Once most phones have updated, raise `MIN_APP_VERSION` on the API if old versions must stop (they see "Update HaulBook"). Set `IOS_STORE_URL` and `ANDROID_STORE_URL` so the button opens the store page.

A native change means: a new or upgraded package with native code, a config plugin change, or anything in `app.json` / `app.config.js` other than text. Those always need a new `version` and a store build.

## Ship a JavaScript-only fix (same day, no store review)

```
npx eas-cli@latest update --channel production --message "Fix trip screen crash"
```

Try it first on `--channel preview` with a preview build.

## Roll back an update

```
npx eas-cli@latest update:list --branch production
npx eas-cli@latest update:roll-back-to-embedded --channel production   # back to what the store build shipped with
# or republish an earlier good update:
npx eas-cli@latest update:republish --group <group id>
```

## Manual check before each store release

On a real iPhone and a real Android phone with the preview build, signed in as a driver (Spanish on one phone):

- [ ] "Turn on notifications" card shows on My loads; allowing it turns the driver to "Push on" in the office Drivers page.
- [ ] New load assigned: push arrives, tap opens the trip.
- [ ] Office changes pickup number: "load changed" push arrives.
- [ ] Office asks for paperwork, and asks for a rescan: tap opens the scanner.
- [ ] Office approves an extra charge: push arrives, no amounts.
- [ ] Kill the app, assign another load: push arrives; tap opens the trip from a cold start.
- [ ] Sign out: the next assignment does not reach that phone.
- [ ] Scan screen uses the native scanner (page edges found) and reads text on the phone.

For App Review, put the demo driver and office logins (DEMO_MODE) in the review notes.
