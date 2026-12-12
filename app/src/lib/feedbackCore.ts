// In-app feedback, the parts with no React Native in them (tested in api/test/app-feedback.test.ts):
// which screen the user is on (expo-router path → a name people use), the last 5 screens, the last API error they saw,
// and the context sent with each item. Never form contents, rates, tokens or passwords: only paths, ids and device facts.

export type FeedbackType = 'bug' | 'idea' | 'change' | 'question' | 'praise';
export type FeedbackImpact = 'nice' | 'slows' | 'blocks';
export type FeedbackStatus = 'new' | 'triaged' | 'planned' | 'done' | 'wont_do';
export type Lang = 'en' | 'es';

export const FEEDBACK_TYPES: { value: FeedbackType; label: string }[] = [
  { value: 'bug', label: 'Bug' }, { value: 'idea', label: 'Idea' }, { value: 'change', label: 'Change request' }, { value: 'question', label: 'Question' }, { value: 'praise', label: 'Praise' },
];
export const IMPACTS: { value: FeedbackImpact; label: string }[] = [
  { value: 'nice', label: 'Nice to have' }, { value: 'slows', label: 'Slows me down' }, { value: 'blocks', label: 'Blocks my work' },
];

// ---------------------------------------------------------------- Spanish (driver side and the driver sign-in)

const ES: Record<string, string> = {
  'Feedback': 'Comentarios',
  'Send feedback': 'Enviar comentarios',
  'Send': 'Enviar',
  'Cancel': 'Cancelar',
  'Close': 'Cerrar',
  'Bug': 'Error',
  'Idea': 'Idea',
  'Change request': 'Pedir un cambio',
  'Question': 'Pregunta',
  'Praise': 'Felicitación',
  'Type': 'Tipo',
  'What would you like to see or change?': '¿Qué le gustaría ver o cambiar?',
  'What were you trying to do? (optional)': '¿Qué estaba tratando de hacer? (opcional)',
  'How much does it matter?': '¿Qué tan importante es?',
  'Nice to have': 'Estaría bien',
  'Slows me down': 'Me hace ir más lento',
  'Blocks my work': 'No me deja trabajar',
  'Screenshot (optional)': 'Captura de pantalla (opcional)',
  'Capture this screen': 'Capturar esta pantalla',
  'Attach a picture': 'Adjuntar una imagen',
  'Take a photo': 'Tomar una foto',
  'Remove': 'Quitar',
  'OK to contact me about this': 'Pueden contactarme sobre esto',
  'Your email': 'Su correo electrónico',
  "We'll include": 'Incluiremos',
  'screen': 'pantalla',
  'load': 'carga',
  'invoice': 'factura',
  'your browser and app version': 'su navegador y la versión de la app',
  'your phone type and app version': 'el tipo de teléfono y la versión de la app',
  'the last error you saw': 'el último error que vio',
  'your screenshot': 'su captura',
  'your name and company': 'su nombre y empresa',
  'Thanks! We got it.': '¡Gracias! Lo recibimos.',
  'Thanks! We got it. We read every one.': '¡Gracias! Lo recibimos. Leemos cada mensaje.',
  "Thanks! We got it. We read every one, and replies show in Settings › Feedback you've sent.": '¡Gracias! Lo recibimos. Leemos cada mensaje y las respuestas aparecen en Ajustes › Comentarios enviados.',
  'Sent (demo)': 'Enviado (demo)',
  'Saved on this phone. It sends by itself when you have signal.': 'Guardado en este teléfono. Se envía solo cuando tenga señal.',
  'Tell us what you would like to see or change.': 'Díganos qué le gustaría ver o cambiar.',
  'Add your email so we can get back to you.': 'Agregue su correo para poder responderle.',
  "Can't sign in? Tell us": '¿No puede entrar? Díganos',
  'Could not send. Try again.': 'No se pudo enviar. Intente de nuevo.',
  'Sign in': 'Iniciar sesión',
  'Driver': 'Chofer',
  'My loads': 'Mis cargas',
  'Pay': 'Pago',
};
export const ft = (s: string, lang: Lang) => (lang === 'es' ? ES[s] ?? s : s);

// ---------------------------------------------------------------- route → screen name

/** Static paths (expo-router pathname, groups like (office) removed). */
const STATIC: Record<string, string> = {
  '/': 'Sign in', '/setup': 'Set up your company',
  '/home': 'Today', '/inbox': 'Document inbox', '/schedule': 'Loads', '/dispatch': 'Dispatch board', '/map': 'Map', '/billing': 'Billing',
  '/drivers': 'Drivers', '/trucks': 'Trucks', '/brokers': 'Brokers', '/documents': 'Documents', '/settings': 'Settings',
  '/trips': 'My loads', '/pay': 'Pay',
  '/load/new': 'Book a load', '/send': 'Send invoice packets', '/submitted': 'Record submission', '/factor-import': 'Factor statement',
  '/plan': 'Plan and billing', '/eod': 'End of day', '/rates': 'Extra charge rates', '/miles': 'Miles and rate per mile', '/routes': 'Routes',
  '/eld': 'ELD', '/ifta': 'IFTA fuel tax', '/fuel-cards': 'Fuel cards', '/fuel': 'Add fuel', '/settlements': 'Driver statements',
  '/templates': 'Templates', '/company-documents': 'Company documents', '/location': 'Location', '/feedback': "Feedback you've sent",
};

/** Dynamic paths: pattern, screen name, and which context param the [id] segment is. */
const DYNAMIC: { re: RegExp; name: string; param?: ParamKey }[] = [
  { re: /^\/load\/([^/]+)$/, name: 'Load page', param: 'loadId' },
  { re: /^\/trip\/([^/]+)$/, name: 'Load', param: 'loadId' },
  { re: /^\/invoice\/([^/]+)$/, name: 'Invoice packet', param: 'loadId' },
  { re: /^\/scan\/([^/]+)$/, name: 'Scan paperwork', param: 'loadId' },
  { re: /^\/esign\/([^/]+)$/, name: 'Receiver signs', param: 'loadId' },
  { re: /^\/report\/([^/]+)$/, name: 'Report an extra', param: 'loadId' },
  { re: /^\/request\/([^/]+)$/, name: 'Ask for paperwork', param: 'loadId' },
  { re: /^\/visit\/([^/]+)$/, name: 'Fix time', param: 'loadId' },
  { re: /^\/optimize\/([^/]+)$/, name: 'Stop order', param: 'loadId' },
  { re: /^\/extra\/([^/]+)$/, name: 'Review extra charge', param: 'extraId' },
  { re: /^\/statement\/([^/]+)$/, name: 'Driver statement', param: 'statementId' },
  { re: /^\/driver-pay\/([^/]+)$/, name: 'Driver pay', param: 'driverId' },
  { re: /^\/broker\/([^/]+)$/, name: 'Broker page', param: 'brokerId' },
  { re: /^\/doc\/([^/]+)$/, name: 'Document', param: 'docId' },
  { re: /^\/editor\/([^/]+)$/, name: 'Editor', param: 'app' },
];

export type ParamKey = 'loadId' | 'loadNumber' | 'invoiceId' | 'invoiceNumber' | 'driverId' | 'brokerId' | 'statementId' | 'docId' | 'truckId' | 'extraId' | 'app';
const EDITORS: Record<string, string> = { docs: 'HaulBook Docs', pdf: 'HaulBook PDF' };

/** Strip expo-router groups, query and trailing slash: "/(office)/billing?x=1" → "/billing". */
export function cleanPath(pathname: string) {
  const p = (pathname || '/').split(/[?#]/)[0].replace(/\/\([^/)]+\)/g, '').replace(/\/+$/, '');
  return p || '/';
}

export interface ScreenInfo { route: string; screen: string; tab: string | null; params: Partial<Record<ParamKey, string>> }

/**
 * A name people use for the screen. Drivers' screens start with "Driver ›", a tab within the screen is added with "›"
 * ("Billing › Needs work"), and the ids in the path become params (load id → load number when the app knows it).
 */
export function screenFor(pathname: string, opts: { role?: 'office' | 'driver' | null; tab?: string | null; loadNumber?: (loadId: string) => string | undefined } = {}): ScreenInfo {
  const route = cleanPath(pathname);
  const params: Partial<Record<ParamKey, string>> = {};
  let name = STATIC[route];
  if (!name) {
    for (const d of DYNAMIC) {
      const m = d.re.exec(route);
      if (!m) continue;
      name = d.name;
      const v = decodeURIComponent(m[1]);
      if (d.param === 'app') name = EDITORS[v] ?? 'Editor';
      else if (d.param && v !== 'any' && v !== 'new') params[d.param] = v;
      break;
    }
  }
  if (!name) name = route.split('/').filter(Boolean)[0]?.replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase()) ?? 'Home';
  if (params.loadId && opts.loadNumber) { const n = opts.loadNumber(params.loadId); if (n) params.loadNumber = n; }
  const tab = opts.tab?.trim() || null;
  const base = opts.role === 'driver' && route !== '/' ? `Driver › ${name}` : name;
  return { route, screen: tab ? `${base} › ${tab}` : base, tab, params };
}

// ---------------------------------------------------------------- breadcrumb (memory only)

export interface Crumb { route: string; screen: string; tab?: string; at: string }

/** The screens visited, newest last. Same screen and tab twice in a row counts once. */
export function createBreadcrumb(max = 6) {
  let list: Crumb[] = [];
  return {
    visit(s: Pick<ScreenInfo, 'route' | 'screen' | 'tab'>, at = new Date()) {
      const last = list[list.length - 1];
      if (last && last.route === s.route && last.screen === s.screen) return;
      list = [...list, { route: s.route, screen: s.screen, ...(s.tab ? { tab: s.tab } : {}), at: at.toISOString() }].slice(-max);
    },
    /** Up to 5 screens before the current one. */
    previous(): Crumb[] {
      return list.slice(0, -1).slice(-5);
    },
    all: () => [...list],
    clear() { list = []; },
  };
}
export type Breadcrumb = ReturnType<typeof createBreadcrumb>;

// ---------------------------------------------------------------- last API error the user saw

export interface ApiErrorNote { message: string; endpoint: string; status: number; at: string }
let lastErr: ApiErrorNote | null = null;
/** Called by the API client on every failed request: path only, never the query (signed links, tokens). */
export function noteApiError(message: string, endpoint: string, status: number, at = new Date()) {
  if (/\/feedback(\/|$)/.test(endpoint)) return;
  lastErr = { message: String(message).slice(0, 300), endpoint: cleanPath(endpoint), status, at: at.toISOString() };
}
export function recentApiError(now = Date.now(), withinMs = 5 * 60_000): ApiErrorNote | null {
  return lastErr && now - Date.parse(lastErr.at) <= withinMs ? lastErr : null;
}
export const clearApiError = () => { lastErr = null; };

// ---------------------------------------------------------------- the context sent with each item

export interface Device { appVersion: string; build?: string | null; platform: 'web' | 'ios' | 'android'; userAgent?: string | null; width: number; height: number; scale?: number; language: string; timeZone: string; online: boolean | null }
export interface FeedbackContext {
  route: string; screen: string; tab: string | null; params: Partial<Record<ParamKey, string>>; breadcrumb: Crumb[];
  appVersion: string; build: string | null; platform: string; userAgent: string | null; screenSize: { width: number; height: number; scale?: number };
  language: string; timeZone: string; online: boolean | null; lastError: ApiErrorNote | null; demo: boolean;
}

export function buildContext(screen: ScreenInfo, crumbs: Crumb[], device: Device, demo: boolean, now = Date.now()): FeedbackContext {
  return {
    route: screen.route, screen: screen.screen, tab: screen.tab, params: screen.params, breadcrumb: crumbs.slice(-5),
    appVersion: device.appVersion, build: device.build ?? null, platform: device.platform, userAgent: device.userAgent ?? null,
    screenSize: { width: Math.round(device.width), height: Math.round(device.height), ...(device.scale ? { scale: device.scale } : {}) },
    language: device.language, timeZone: device.timeZone, online: device.online, lastError: recentApiError(now), demo,
  };
}

/** "We'll include: screen Billing › Needs work, load #BW-11092, your browser and app version": shown above Send. */
export function describeIncluded(cx: Pick<FeedbackContext, 'screen' | 'params' | 'platform' | 'lastError'>, o: { lang?: Lang; screenshot?: boolean; signedIn?: boolean } = {}) {
  const L = o.lang ?? 'en';
  const parts = [`${ft('screen', L)} ${cx.screen}`];
  if (cx.params.loadNumber) parts.push(`${ft('load', L)} #${cx.params.loadNumber}`);
  else if (cx.params.loadId) parts.push(`${ft('load', L)} ${cx.params.loadId}`);
  if (cx.params.invoiceId) parts.push(`${ft('invoice', L)} ${cx.params.invoiceNumber ?? cx.params.invoiceId}`);
  if (o.signedIn) parts.push(ft('your name and company', L));
  parts.push(ft(cx.platform === 'web' ? 'your browser and app version' : 'your phone type and app version', L));
  if (cx.lastError) parts.push(ft('the last error you saw', L));
  if (o.screenshot) parts.push(ft('your screenshot', L));
  return `${ft("We'll include", L)}: ${parts.join(', ')}`;
}

/** What the server takes: the form fields and the context above. Nothing else is sent. */
export interface FeedbackDraft { type: FeedbackType; message: string; trying?: string; impact?: FeedbackImpact | null; contactOk?: boolean; email?: string; website?: string }
export function payloadOf(d: FeedbackDraft, cx: FeedbackContext, clientKey?: string) {
  return {
    type: d.type, message: d.message.trim(), trying: d.trying?.trim() || undefined, impact: d.impact ?? undefined, contactOk: !!d.contactOk,
    ...(d.email ? { email: d.email.trim() } : {}), ...(d.website ? { website: d.website } : {}), ...(clientKey ? { clientKey } : {}), context: cx,
  };
}
