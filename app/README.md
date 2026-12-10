# HaulBook

Trucking back office, from booking to billing. Expo (SDK 58) + Expo Router + TypeScript.
Talks to the HaulBook API (../haulbook-api), live at https://haulbook-api-production.up.railway.app.
Also runs fully offline on sample data (the "offline demo"), which is what the web demo link uses.

## Run it

```bash
npm install
npx expo start        # scan the QR code with Expo Go (iOS or Android)
npx expo start --web  # or in a browser
npm run typecheck
```

On the sign-in screen pick a demo login: **Office / admin** or one of three drivers. They sign into a demo
company on the live server. Real accounts: office = email + password, driver = phone + PIN (the office
adds drivers). A new carrier uses "Set up your company" with the server's SETUP_KEY.

No camera (simulator, browser)? On the scan screen tap "use a sample page". In Book a load, use
"Try with a sample rate con".

Point the app at another server with `EXPO_PUBLIC_API_URL=http://192.168.1.20:3000 npx expo start`.

## Scanning and on-device OCR

The scan screen uses the phone's own tools:
- **Document scanner**: Apple VisionKit on iPhone, Google ML Kit on Android (`react-native-document-scanner-plugin`).
  Finds the page edges, straightens and cleans the page, multi-page.
- **Text recognition**: Apple Vision on iPhone, ML Kit on Android (`expo-text-extractor`). Runs on the phone.
  The text is sent with the scan. The server reads the reference numbers (BOL, PRO, PU, PO) and files the
  scan on the right load, or puts it in the office's Document inbox to file by hand.

Both are native modules, so they need a **development build** (they are not in Expo Go):

```bash
npx expo prebuild         # or: npx eas-cli@latest build --profile development
npx expo run:ios          # / run:android
```

In Expo Go, the simulator and the browser, the app falls back to the plain camera / photo picker without OCR.

## Admin view

On a computer or tablet (900 px wide and up) the office gets the admin layout: a sidebar with Today,
Document inbox, Loads, Billing, Drivers, Brokers and Settings. Tables for loads, drivers and brokers, and a
two-pane inbox (scans on the left; the page, the OCR text, the AI check, the load and Accept / Ask for
rescan / Reject on the right). Phones keep the bottom tabs.

## Web demo (single file)

`npx expo export -p web --output-dir dist-artifact`, then `python3 tools/inline_web.py dist-artifact index.html`
builds one self-contained HTML page (used for the shared demo link). Inside that page the app can't reach
the server, so it runs the offline demo.

## Structure

```
src/
  app/                    routes (Expo Router)
    index.tsx             demo sign-in (pick office or a driver)
    (office)/             tabs: home (Today), inbox, schedule (Loads), billing, settings, drivers, brokers
                          (sidebar admin layout on wide screens: components/Sidebar.tsx)
    setup.tsx             create a company (needs SETUP_KEY)
    (driver)/             tabs: trips (My loads), pay
    load/new.tsx          book a load, with AI prefill from the rate con
    load/[id].tsx         office load detail
    extra/[id].tsx        review an extra charge (approve or reject, bill or pay)
    invoice/[loadId].tsx  invoice packet: lines, packet pages, checks, PDF preview
    send.tsx              send packets to the factor
    eod.tsx               end-of-day summary
    rates.tsx             extra charge rates and who pays
    doc/[id].tsx          document viewer
    trip/[id].tsx         driver load view (no rate shown)
    scan/[loadId].tsx     multi-page paperwork scanner
    report/[loadId].tsx   driver reports detention, layover, extra stop, fuel, early or late pickup
  api/index.ts            HaulbookApi interface + offline mockApi
  api/http.ts             httpApi: the live server client, sign-in calls
  api/session.ts          remembers the signed-in user (keychain / localStorage)
  lib/scanner.ts          native document scanner + on-device OCR, with fallbacks
  lib/billing.ts          detention hours, invoice lines, ready-to-invoice rules
  lib/packet.ts           invoice packet HTML -> PDF (expo-print)
  lib/capture.ts          camera and photo-library capture
  data/mock.ts            sample loads, documents, extras, invoices, settings
  store/AppStore.tsx      app state; every action goes through the api
  components/             UI kit and domain components
```

## Data flow

Every screen reads from the store (src/store/AppStore.tsx), which calls whichever `HaulbookApi` is active:
`httpApi` after a live sign-in, `mockApi` for the offline demo. The store refreshes every 20 seconds and when
the app comes back to the foreground, so the office sees new scans without reloading.

Open decisions are listed in the review doc: who pays for each extra, how driver pay is set,
RTS Pro submission method, QuickBooks Online or Desktop, and whether the scanner cleanup runs on the phone or the server.

## Hosting the web app (Railway service `haulbook-web`)

Root directory `/app`, build `npm run build:web`, start `node web/server.mjs`, variable
`EXPO_PUBLIC_API_URL=https://haulbook-api-production.up.railway.app`. Pushes that change `app/` redeploy it.
