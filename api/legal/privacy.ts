// Privacy policy page served at /v1/privacy (App Store Connect and Play Data safety need a URL).
// Edit the HTML below (it is bundled into the server), or set PRIVACY_POLICY_URL to a page hosted elsewhere.
// Keep it true to the code: what is collected (gps.ts, truck-map.ts, esign.ts, feedback.ts, intake.ts, telematics.ts),
// how long location is kept (visits.ts DEFAULT_RULES.retentionDays), and company deletion (src/account.ts).

const SUPPORT_EMAIL = 'tayo@ugcmediakits.com';
const EFFECTIVE = 'December 13, 2026';

export const PRIVACY_HTML = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>HaulBook privacy policy</title>
<body style="font:17px/1.5 system-ui;max-width:720px;margin:40px auto;padding:0 20px;color:#1a1a1a">
<h1>HaulBook privacy policy</h1>
<p>Effective ${EFFECTIVE}. HaulBook is in beta.</p>

<h2>Who we are</h2>
<p>HaulBook is software for trucking companies: loads, paperwork, billing, dispatch and truck tracking. Your trucking
company (the carrier) decides what goes into HaulBook and who can use it, and we run the service for them.
Questions or requests: <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>

<h2>What we collect</h2>
<ul>
  <li><b>Account details:</b> names, work email addresses and phone numbers of office staff and drivers, and the company's
  details (name, MC and DOT numbers, address, settings).</li>
  <li><b>Load and billing records your company enters:</b> loads and stops, rates, brokers, invoices, payments,
  settlements, driver pay, fuel and IFTA records.</li>
  <li><b>Paperwork</b> scanned, uploaded or emailed to HaulBook: rate confirmations, bills of lading, proofs of delivery,
  receipts and other documents, and the text read from them.</li>
  <li><b>Email sent to your company's HaulBook address</b> (for example a broker's rate confirmation or a driver's POD):
  the message, its sender and its attachments.</li>
  <li><b>E-signatures,</b> when your company turns on e-signed PODs or bills of lading: the signer's name and role, the
  signature, the time it was signed and received, and where the phone was when the receiver tapped Sign, if available.</li>
  <li><b>Driver location,</b> described below.</li>
  <li><b>ELD data,</b> when your company connects Samsara, Motive or Geotab: truck positions, stops and the miles used for
  IFTA. Positions logged as personal conveyance or off duty are never stored.</li>
  <li><b>Fuel card transactions,</b> when your company connects AtoB.</li>
  <li><b>Feedback you send from the app:</b> what you write, a screenshot if you include one, the screen you were on, and
  basic device details (screen size, language, time zone).</li>
  <li><b>Notifications:</b> a push token for each phone that allows notifications, with the app's language and version.</li>
</ul>
<p>HaulBook has no advertising or analytics tools, and doesn't track you across other apps or websites.</p>

<h2>Driver location</h2>
<p>Only the driver app collects location, and only in these cases:</p>
<ul>
  <li><b>On a load:</b> when your company turns on GPS arrival times, the phone records arrivals at and departures from
  pickups and deliveries, as proof for detention pay. This happens when the driver taps "I'm here" or "Leaving", and, if
  the driver allows location "Always", in the background, but only while they are on an active load assigned to them.</li>
  <li><b>On duty:</b> when your company turns on "Share location while on duty", the phone shares its location while the
  driver is on duty, and shows "Sharing location with" the company while it does. Never while off duty.</li>
  <li><b>At an e-signature:</b> once, where the receiver signs.</li>
</ul>
<p>Raw location points are deleted after your company's retention period: 30 days unless your company sets another
period between 1 and 365 days. Arrival and departure times, stop visits and detention evidence stay with the load.
Drivers can turn location off in the phone's settings at any time; the office then sees that location is off.</p>
<p>Your company's office sees driver locations. A broker or customer sees a truck's location and arrival estimate only
through a tracking link your company sends them. Links expire, and your company can revoke them at any time.</p>

<h2>How we use it</h2>
<p>To run your company's loads, paperwork, billing, dispatch, tracking and notifications; to read documents for you; to
send the email your company asks for (invoices and paperwork to your factor, brokers or customers, payment reminders,
end-of-day reports); and to fix problems and improve HaulBook from the feedback you send. We do not sell personal
information or use it for advertising.</p>

<h2>Who we share it with</h2>
<ul>
  <li><b>Services that run HaulBook:</b> Railway (hosting, database and file storage), Resend (email), Expo (push
  notifications), Mapbox (maps and drive times), and for reading documents OpenRouter, the AI model providers it sends
  them to (such as Google and Anthropic), and TypeSafe. These services process the data only to provide their part of
  HaulBook.</li>
  <li><b>Services your company chooses to connect:</b> QuickBooks, Samsara, Motive, Geotab and AtoB. HaulBook's own
  subscription billing runs on Stripe, so card details go to Stripe, not to us.</li>
  <li><b>Your factor, brokers and customers:</b> the invoices, paperwork, emails and tracking links your company sends them.</li>
  <li><b>Broker payment times:</b> if your company opts in, how long brokers take to pay its invoices is combined with
  other carriers' into averages per broker. The averages never show which carrier they came from.</li>
  <li><b>When the law requires it.</b></li>
</ul>
<p>When broker checks are on, we also look up brokers in the FMCSA's public records by MC or DOT number.</p>

<h2>Keeping and deleting data</h2>
<p>Your company's data is kept while it uses HaulBook. The company owner can delete the company from Settings in the
app: every login stops at once, phones stop getting notifications, and all of the company's data is deleted within 30
days. The 30 days leave time to undo a mistake. Drivers and staff can ask their company's office to remove them, or
email us. If you ask us for a copy of your data or for its deletion, we may check with your company first, because it
controls its records.</p>

<h2>Security</h2>
<p>All connections to HaulBook are encrypted (HTTPS). The tokens and passwords your company gives HaulBook to connect
QuickBooks and ELD accounts are encrypted when stored. Files are opened through signed links that expire.</p>

<h2>Children</h2>
<p>HaulBook is a business tool and isn't meant for anyone under 18.</p>

<h2>Changes</h2>
<p>We will update this page and its date when this policy changes, and tell company owners in the app or by email
about important changes.</p>
</body>
</html>
`;
