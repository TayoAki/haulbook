// Push notifications. Phones register Expo push tokens (push_devices); notify() decides who hears about each
// event and in which words; the Expo adapter is the only code that talks to Expo; checkReceipts() turns off
// phones that stopped accepting pushes. A push never fails the action that caused it.
import type { Hono } from 'hono';
import type { Env } from './auth';
import { id, json, sql } from './db';
import { env, has } from './env';

export type Lang = 'en' | 'es';
type Changed = 'pickupAt' | 'pickupNumber' | 'stops' | 'deliveryAt';

export type NotifyEvent =
  | { kind: 'load_assigned'; loadId: string; driverIds: (string | null | undefined)[]; actorUserId?: string }
  | { kind: 'load_changed'; loadId: string; driverIds: (string | null | undefined)[]; changed: Changed[]; actorUserId?: string }
  | { kind: 'paperwork_requested'; loadId: string; driverId: string; types: string[]; actorUserId?: string }
  | { kind: 'rescan_requested'; loadId?: string | null; driverId: string; docType: string; actorUserId?: string }
  | { kind: 'extra_decided'; accessorialId: string; status: 'approved' | 'rejected'; actorUserId?: string }
  | { kind: 'extra_reported'; accessorialId: string; actorUserId: string }
  | { kind: 'pod_arrived'; loadId: string; documentId: string; actorUserId: string }
  | { kind: 'scan_unmatched'; documentId: string; actorUserId: string }
  | { kind: 'load_delivered'; loadId: string; actorUserId: string }
  | { kind: 'statement_ready' | 'statement_paid'; statementId: string; driverId: string; actorUserId?: string }
  // Plan 07: GPS arrival times. place = facility name or city; time = local clock time, already formatted.
  | { kind: 'truck_arrived'; loadId: string; place: string; time: string; actorUserId: string }
  | { kind: 'free_time_ending'; loadId: string; place: string; time: string; actorUserId?: string }
  // Per-broker detention terms: the broker's notice deadline comes before the free-time warning.
  | { kind: 'detention_notice_due'; loadId: string; place: string; time: string; actorUserId?: string }
  // Plan 08: the driver hears when the load's location starts being shared with the broker.
  | { kind: 'tracking_started'; loadId: string; driverIds: (string | null | undefined)[]; actorUserId?: string };

/** Office events a user can turn on or off in Settings. Default: only "extra charge waiting". */
export const OFFICE_EVENTS = ['extra_reported', 'pod_arrived', 'scan_unmatched', 'load_delivered'] as const;
export type OfficeEvent = (typeof OFFICE_EVENTS)[number];
export const DEFAULT_PREFS: Record<OfficeEvent, boolean> = { extra_reported: true, pod_arrived: false, scan_unmatched: false, load_delivered: false };

/** Plan 07 office alerts. Off until the office user turns them on (Settings → Notifications). */
export const GPS_EVENTS = ['truck_arrived', 'free_time_ending'] as const;
export type GpsEvent = (typeof GPS_EVENTS)[number];

const TOKEN_RE = /^Expo(nent)?PushToken\[[^\]]{1,200}\]$/;
export const isPushToken = (t: unknown): t is string => typeof t === 'string' && TOKEN_RE.test(t);

// ---------------------------------------------------------------- messages (no rates, amounts or broker names, ever)

const DOC = {
  en: { rate_con: 'rate confirmation', pod: 'POD', bol: 'BOL', lumper: 'lumper receipt', scale: 'scale ticket', other: 'paperwork' } as Record<string, string>,
  es: { rate_con: 'confirmación de tarifa', pod: 'POD', bol: 'BOL', lumper: 'recibo de lumper', scale: 'boleta de báscula', other: 'documentos' } as Record<string, string>,
};
const EXTRA = {
  en: { detention: 'Detention', layover: 'Layover', extra_stop: 'Extra stop', fuel: 'Fuel', early_late: 'Early / late pickup', lumper: 'Lumper', tonu: 'TONU' } as Record<string, string>,
  es: { detention: 'Detención', layover: 'Layover', extra_stop: 'Parada extra', fuel: 'Combustible', early_late: 'Recogida temprana / tarde', lumper: 'Lumper', tonu: 'TONU' } as Record<string, string>,
};
const CHANGED = {
  en: { pickupAt: 'pickup time', pickupNumber: 'pickup number', stops: 'stops', deliveryAt: 'delivery time' },
  es: { pickupAt: 'hora de recogida', pickupNumber: 'número de recogida', stops: 'paradas', deliveryAt: 'hora de entrega' },
};
const city = (c?: string) => (c ?? '').split(',')[0].trim();

interface Ctx { n: string; route: string; types?: string[]; docType?: string; extra?: string; status?: string; changed?: Changed[]; who?: string; place?: string; time?: string }
type Text = { title: string; body: string };

export const MESSAGES: Record<NotifyEvent['kind'], Record<Lang, (x: Ctx) => Text>> = {
  load_assigned: {
    en: (x) => ({ title: `New load #${x.n}`, body: x.route }),
    es: (x) => ({ title: `Nueva carga #${x.n}`, body: x.route }),
  },
  load_changed: {
    en: (x) => ({ title: `Load #${x.n} changed`, body: `New ${x.changed!.map((c) => CHANGED.en[c]).join(', ')}. Tap to see it.` }),
    es: (x) => ({ title: `Cambió la carga #${x.n}`, body: `Cambios: ${x.changed!.map((c) => CHANGED.es[c]).join(', ')}. Toque para verlos.` }),
  },
  paperwork_requested: {
    en: (x) => ({ title: `Paperwork needed for #${x.n}`, body: `Please scan: ${x.types!.map((t) => DOC.en[t] ?? t).join(', ')}` }),
    es: (x) => ({ title: `Faltan papeles de la carga #${x.n}`, body: `Escanee: ${x.types!.map((t) => DOC.es[t] ?? t).join(', ')}` }),
  },
  rescan_requested: {
    en: (x) => ({ title: 'Please rescan your paperwork', body: `${x.n ? `Load #${x.n}: ` : ''}the office needs a clearer ${DOC.en[x.docType!] ?? 'copy'}.` }),
    es: (x) => ({ title: 'Vuelva a escanear sus papeles', body: `${x.n ? `Carga #${x.n}: ` : ''}la oficina necesita una copia más clara (${DOC.es[x.docType!] ?? 'documento'}).` }),
  },
  extra_decided: {
    en: (x) => ({ title: `Extra charge ${x.status}`, body: `${EXTRA.en[x.extra!] ?? 'Extra'} on load #${x.n}` }),
    es: (x) => ({ title: `Cargo extra ${x.status === 'approved' ? 'aprobado' : 'rechazado'}`, body: `${EXTRA.es[x.extra!] ?? 'Extra'} en la carga #${x.n}` }),
  },
  extra_reported: {
    en: (x) => ({ title: 'Extra charge to review', body: `#${x.n}: ${EXTRA.en[x.extra!] ?? 'Extra'} reported by ${x.who}` }),
    es: (x) => ({ title: 'Cargo extra por revisar', body: `#${x.n}: ${EXTRA.es[x.extra!] ?? 'Extra'} reportado por ${x.who}` }),
  },
  pod_arrived: {
    en: (x) => ({ title: `POD in for #${x.n}`, body: `${x.route}. Ready to check and bill.` }),
    es: (x) => ({ title: `Llegó la POD de #${x.n}`, body: `${x.route}. Lista para revisar y facturar.` }),
  },
  scan_unmatched: {
    en: (x) => ({ title: 'Scan needs a load', body: `From ${x.who}. File it in the inbox.` }),
    es: (x) => ({ title: 'Escaneo sin carga', body: `De ${x.who}. Asígnelo en la bandeja.` }),
  },
  load_delivered: {
    en: (x) => ({ title: `#${x.n} delivered`, body: `${x.route} · ${x.who}` }),
    es: (x) => ({ title: `#${x.n} entregada`, body: `${x.route} · ${x.who}` }),
  },
  // Plan 10. No amounts on the lock screen: the driver opens the statement to see pay.
  statement_ready: {
    en: (x) => ({ title: 'Pay statement ready', body: `Week of ${x.n}. Tap to see it.` }),
    es: (x) => ({ title: 'Estado de pago listo', body: `Semana del ${x.n}. Toque para verlo.` }),
  },
  statement_paid: {
    en: (x) => ({ title: 'Pay recorded', body: `Week of ${x.n} is marked paid. Tap to see it.` }),
    es: (x) => ({ title: 'Pago registrado', body: `La semana del ${x.n} está marcada como pagada. Toque para verla.` }),
  },
  truck_arrived: {
    en: (x) => ({ title: `#${x.n} arrived`, body: `${x.who} at ${x.place}, ${x.time}` }),
    es: (x) => ({ title: `#${x.n} llegó`, body: `${x.who} en ${x.place}, ${x.time}` }),
  },
  tracking_started: {
    en: (x) => ({ title: `Location shared for #${x.n}`, body: 'Your office shared this load\'s location with the broker. It stops at delivery.' }),
    es: (x) => ({ title: `Ubicación compartida de #${x.n}`, body: 'Su oficina compartió la ubicación de esta carga con el bróker. Se detiene al entregar.' }),
  },
  detention_notice_due: {
    en: (x) => ({ title: `#${x.n}: tell the broker by ${x.time}`, body: `${x.place}. Their terms need a detention notice. Open the load to send it.` }),
    es: (x) => ({ title: `#${x.n}: avise al bróker antes de las ${x.time}`, body: `${x.place}. Sus términos piden aviso de detención. Abra la carga para enviarlo.` }),
  },
  free_time_ending: {
    en: (x) => ({ title: `#${x.n}: free time ends in 30 min`, body: `${x.place}. Detention starts at ${x.time}. Tell the broker now.` }),
    es: (x) => ({ title: `#${x.n}: el tiempo libre termina en 30 min`, body: `${x.place}. La detención empieza a las ${x.time}. Avise al bróker.` }),
  },
};

// ---------------------------------------------------------------- Expo push adapter

export interface ExpoMessage { to: string; title: string; body: string; data: Record<string, unknown>; sound: 'default' | null; priority: 'high'; channelId: 'loads' | 'paperwork' }
type Ticket = { status: 'ok'; id: string } | { status: 'error'; message?: string; details?: { error?: string } };
type Receipt = { status: 'ok' } | { status: 'error'; message?: string; details?: { error?: string } };

const expo = {
  async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${env.expoPush.apiBase}/--/api/v2/push/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.expoPush.accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Expo push ${path} failed (${res.status}): ${text.slice(0, 200)}`);
    return JSON.parse(text) as T;
  },
  /** At most 100 messages per request (Expo's limit). Tickets come back in message order. */
  send: (messages: ExpoMessage[]) => expo.post<{ data: Ticket[] }>('send', messages).then((r) => r.data ?? []),
  /** At most 1000 ids per request. */
  receipts: (ids: string[]) => expo.post<{ data: Record<string, Receipt> }>('getReceipts', { ids }).then((r) => r.data ?? {}),
};

const PER_REQUEST = 100;
/** Expo allows 600 notifications a second per project: at most 6 full requests, then wait a second. */
const REQUESTS_PER_SECOND = 6;

function loudErrors(code: string | undefined, detail: string) {
  if (code === 'InvalidCredentials') console.error(`PUSH ERROR InvalidCredentials: the APNs or FCM credentials in EAS are wrong. ${detail}`);
  else if (code === 'MessageRateExceeded') console.error(`PUSH ERROR MessageRateExceeded: sending too fast to one phone. ${detail}`);
}

async function disableDevice(deviceId: string, reason: string) {
  await sql`update push_devices set "disabledAt" = now(), "disabledReason" = ${reason} where id = ${deviceId} and "disabledAt" is null`;
}

/** Send to many devices: chunks of 100, paced under 600 a second, tickets stored for the receipts job. */
async function sendAll(companyId: string, kind: string, items: { deviceId: string; message: ExpoMessage }[]) {
  for (let i = 0, req = 0; i < items.length; i += PER_REQUEST, req++) {
    if (req > 0 && req % REQUESTS_PER_SECOND === 0) await Bun.sleep(1000);
    const chunk = items.slice(i, i + PER_REQUEST);
    let tickets: Ticket[];
    try {
      tickets = await expo.send(chunk.map((x) => x.message));
    } catch (e) {
      console.error('Push send failed', (e as Error).message);
      continue;
    }
    for (let j = 0; j < chunk.length; j++) {
      const t = tickets[j];
      if (!t) continue;
      const code = t.status === 'error' ? t.details?.error ?? 'Error' : null;
      await sql`insert into push_tickets (id, "ticketId", "deviceId", "companyId", kind, status, error, "checkedAt")
        values (${id('pt')}, ${t.status === 'ok' ? t.id : null}, ${chunk[j].deviceId}, ${companyId}, ${kind}, ${t.status === 'ok' ? 'pending' : 'error'}, ${code}, ${t.status === 'ok' ? null : new Date().toISOString()})`;
      if (code === 'DeviceNotRegistered') await disableDevice(chunk[j].deviceId, code);
      loudErrors(code ?? undefined, t.status === 'error' ? t.message ?? '' : '');
    }
  }
}

// ---------------------------------------------------------------- notify

/** In-flight sends (a test or a graceful shutdown can wait on them). */
export const pendingPushes = new Set<Promise<unknown>>();

/** Fire and forget: the caller's request never waits for, or fails because of, a push. */
export function notify(companyId: string, event: NotifyEvent) {
  if (!has.push()) return;
  const work = deliver(companyId, event).catch((e) => console.error(`Push ${event.kind} failed`, e));
  pendingPushes.add(work);
  work.finally(() => pendingPushes.delete(work));
}

async function loadInfo(companyId: string, loadId?: string | null) {
  if (!loadId) return null;
  const [l] = await sql`select id, "loadNumber", "pickupCity", "deliveryCity", "driverId", "coDriverId" from loads where id = ${loadId} and "companyId" = ${companyId}`;
  return l ?? null;
}
const nameOf = async (userId: string) => ((await sql`select name from users where id = ${userId}`)[0]?.name as string | undefined) ?? 'a driver';

async function officeRecipients(companyId: string, kind: OfficeEvent | GpsEvent, actorUserId: string) {
  const users = await sql`select id, "notifyPrefs" from users where "companyId" = ${companyId} and role = 'office' and active and id <> ${actorUserId}`;
  return users.filter((u: any) => {
    const p = typeof u.notifyPrefs === 'string' ? JSON.parse(u.notifyPrefs) : u.notifyPrefs ?? {};
    return p[kind] ?? (DEFAULT_PREFS as Record<string, boolean>)[kind] ?? false;
  }).map((u: any) => u.id as string);
}

/** Who gets it, what it says, where a tap goes. */
async function plan(companyId: string, ev: NotifyEvent): Promise<{ userIds: string[]; ctx: Ctx; data: Record<string, unknown>; channelId: 'loads' | 'paperwork' } | null> {
  const route = (l: any) => `${city(l.pickupCity)} → ${city(l.deliveryCity)}`;
  switch (ev.kind) {
    case 'load_assigned':
    case 'load_changed': {
      const l = await loadInfo(companyId, ev.loadId);
      if (!l) return null;
      return { userIds: ev.driverIds.filter(Boolean) as string[], ctx: { n: l.loadNumber, route: route(l), changed: ev.kind === 'load_changed' ? ev.changed : undefined }, data: { route: 'trip', loadId: l.id }, channelId: 'loads' };
    }
    case 'paperwork_requested': {
      const l = await loadInfo(companyId, ev.loadId);
      if (!l) return null;
      return { userIds: [ev.driverId], ctx: { n: l.loadNumber, route: route(l), types: ev.types }, data: { route: 'scan', loadId: l.id, type: ev.types[0] }, channelId: 'paperwork' };
    }
    case 'rescan_requested': {
      const l = await loadInfo(companyId, ev.loadId);
      return { userIds: [ev.driverId], ctx: { n: l?.loadNumber ?? '', route: l ? route(l) : '', docType: ev.docType }, data: { route: 'scan', loadId: l?.id ?? 'any', type: ev.docType }, channelId: 'paperwork' };
    }
    case 'extra_decided':
    case 'extra_reported': {
      const [a] = await sql`select id, "loadId", type from accessorials where id = ${ev.accessorialId} and "companyId" = ${companyId}`;
      const l = a && (await loadInfo(companyId, a.loadId));
      if (!l) return null;
      if (ev.kind === 'extra_decided')
        return { userIds: [l.driverId, l.coDriverId].filter(Boolean), ctx: { n: l.loadNumber, route: route(l), extra: a.type, status: ev.status }, data: { route: 'trip', loadId: l.id }, channelId: 'loads' };
      return { userIds: await officeRecipients(companyId, ev.kind, ev.actorUserId), ctx: { n: l.loadNumber, route: route(l), extra: a.type, who: await nameOf(ev.actorUserId) }, data: { route: 'extra', loadId: l.id, accessorialId: a.id }, channelId: 'loads' };
    }
    case 'pod_arrived':
    case 'load_delivered': {
      const l = await loadInfo(companyId, ev.loadId);
      if (!l) return null;
      return { userIds: await officeRecipients(companyId, ev.kind, ev.actorUserId), ctx: { n: l.loadNumber, route: route(l), who: await nameOf(ev.actorUserId) }, data: { route: 'load', loadId: l.id }, channelId: 'loads' };
    }
    case 'statement_ready':
    case 'statement_paid': {
      const [st] = await sql`select id, "periodStart"::text as "periodStart" from settlements where id = ${ev.statementId} and "companyId" = ${companyId}`;
      if (!st) return null;
      const d = new Date(`${st.periodStart}T12:00:00Z`);
      const week = `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
      return { userIds: [ev.driverId], ctx: { n: week, route: '' }, data: { route: 'statement', statementId: st.id }, channelId: 'loads' };
    }
    case 'truck_arrived':
    case 'detention_notice_due':
    case 'free_time_ending': {
      const l = await loadInfo(companyId, ev.loadId);
      if (!l) return null;
      // The broker-notice alert follows the "Free time ending" switch.
      return { userIds: await officeRecipients(companyId, ev.kind === 'detention_notice_due' ? 'free_time_ending' : ev.kind, ev.actorUserId ?? ''), ctx: { n: l.loadNumber, route: route(l), place: ev.place, time: ev.time, who: ev.actorUserId ? await nameOf(ev.actorUserId) : '' }, data: { route: 'load', loadId: l.id }, channelId: 'loads' };
    }
    case 'tracking_started': {
      const l = await loadInfo(companyId, ev.loadId);
      if (!l) return null;
      return { userIds: ev.driverIds.filter(Boolean) as string[], ctx: { n: l.loadNumber, route: route(l) }, data: { route: 'trip', loadId: l.id }, channelId: 'loads' };
    }
    case 'scan_unmatched':
      return { userIds: await officeRecipients(companyId, ev.kind, ev.actorUserId), ctx: { n: '', route: '', who: await nameOf(ev.actorUserId) }, data: { route: 'doc', documentId: ev.documentId }, channelId: 'paperwork' };
  }
}

async function deliver(companyId: string, ev: NotifyEvent) {
  const p = await plan(companyId, ev);
  if (!p) return;
  // Never tell people what they just did.
  const userIds = [...new Set(p.userIds)].filter((u) => u && u !== ev.actorUserId);
  if (!userIds.length) return;
  const devices = await sql`select id, token, lang from push_devices where "companyId" = ${companyId} and "userId" in ${sql(userIds)} and "disabledAt" is null`;
  if (!devices.length) return;
  const items = devices.map((d: any) => {
    const lang: Lang = d.lang === 'es' ? 'es' : 'en';
    const text = MESSAGES[ev.kind][lang](p.ctx);
    return { deviceId: d.id as string, message: { to: d.token as string, ...text, data: p.data, sound: 'default' as const, priority: 'high' as const, channelId: p.channelId } };
  });
  await sendAll(companyId, ev.kind, items);
}

// ---------------------------------------------------------------- receipts (cron "push-receipts", every 15 minutes)

/** Expo has receipts about 15 minutes after sending and keeps them 24 hours. */
export async function checkReceipts() {
  if (!has.push()) return { skipped: 'push not configured' };
  const due = await sql`select id, "ticketId", "deviceId", "sentAt" from push_tickets where status = 'pending' and "sentAt" < now() - interval '15 minutes' order by "sentAt" limit 10000`;
  let ok = 0, errors = 0, disabled = 0, expired = 0;
  for (let i = 0; i < due.length; i += 1000) {
    const chunk = due.slice(i, i + 1000);
    let receipts: Record<string, Receipt>;
    try {
      receipts = await expo.receipts(chunk.map((t: any) => t.ticketId));
    } catch (e) {
      console.error('Push receipts failed', (e as Error).message);
      break;
    }
    for (const t of chunk) {
      const r = receipts[t.ticketId];
      if (!r) {
        // Not ready yet; after a day Expo has dropped it.
        if (Date.now() - new Date(t.sentAt).getTime() > 24 * 3600_000) { await sql`update push_tickets set status = 'expired', "checkedAt" = now() where id = ${t.id}`; expired++; }
        continue;
      }
      if (r.status === 'ok') { await sql`update push_tickets set status = 'ok', "checkedAt" = now() where id = ${t.id}`; ok++; continue; }
      const code = r.details?.error ?? 'Error';
      errors++;
      await sql`update push_tickets set status = 'error', error = ${code}, "checkedAt" = now() where id = ${t.id}`;
      if (code === 'DeviceNotRegistered' && t.deviceId) { await disableDevice(t.deviceId, code); disabled++; }
      loudErrors(code, r.message ?? '');
    }
  }
  await sql`delete from push_tickets where "sentAt" < now() - interval '7 days'`;
  return { checked: due.length, ok, errors, disabled, expired };
}

// ---------------------------------------------------------------- devices and preferences

export async function registerDevice(s: { companyId: string; userId: string }, b: { token?: unknown; platform?: unknown; appVersion?: unknown; lang?: unknown }) {
  if (!isPushToken(b.token)) return { error: 'That is not an Expo push token.' };
  const platform = b.platform === 'ios' || b.platform === 'android' ? b.platform : null;
  const lang: Lang = b.lang === 'es' ? 'es' : 'en';
  const appVersion = typeof b.appVersion === 'string' ? b.appVersion.slice(0, 20) : null;
  // Same token from another user (a shared company phone, or a driver who switched carriers): the row moves to them.
  const [d] = await sql`insert into push_devices (id, "companyId", "userId", token, platform, "appVersion", lang)
    values (${id('pd')}, ${s.companyId}, ${s.userId}, ${b.token}, ${platform}, ${appVersion}, ${lang})
    on conflict (token) do update set "companyId" = excluded."companyId", "userId" = excluded."userId",
      platform = coalesce(excluded.platform, push_devices.platform), "appVersion" = coalesce(excluded."appVersion", push_devices."appVersion"),
      lang = excluded.lang, "lastSeenAt" = now(), "disabledAt" = null, "disabledReason" = null
    returning id, platform, lang, "appVersion"`;
  await sql`update users set "pushDeniedAt" = null where id = ${s.userId}`;
  return { device: d };
}

export async function prefsFor(userId: string): Promise<Record<OfficeEvent, boolean>> {
  const [u] = await sql`select "notifyPrefs" from users where id = ${userId}`;
  const p = typeof u?.notifyPrefs === 'string' ? JSON.parse(u.notifyPrefs) : u?.notifyPrefs ?? {};
  return Object.fromEntries(OFFICE_EVENTS.map((k) => [k, typeof p[k] === 'boolean' ? p[k] : DEFAULT_PREFS[k]])) as Record<OfficeEvent, boolean>;
}

export async function gpsPrefsFor(userId: string): Promise<Record<GpsEvent, boolean>> {
  const [u] = await sql`select "notifyPrefs" from users where id = ${userId}`;
  const p = typeof u?.notifyPrefs === 'string' ? JSON.parse(u.notifyPrefs) : u?.notifyPrefs ?? {};
  return Object.fromEntries(GPS_EVENTS.map((k) => [k, p[k] === true])) as Record<GpsEvent, boolean>;
}

export function pushRoutes(app: Hono<Env>) {
  /** The phone's Expo push token, with its language and app version. Called after sign-in, on app start and on a language change. */
  app.post('/me/push-devices', async (c) => {
    const s = c.get('session');
    const b = await c.req.json<any>().catch(() => ({}));
    // The driver said no to notifications on this phone: the office sees "Off".
    if (b.permission === 'denied' && !b.token) {
      await sql`update users set "pushDeniedAt" = now() where id = ${s.userId}`;
      return c.json({ ok: true });
    }
    const r = await registerDevice(s, b);
    if ('error' in r) return c.json({ error: r.error }, 422);
    return c.json(r.device);
  });

  /** Sign-out: this phone stops getting this user's pushes. */
  app.delete('/me/push-devices/:token', async (c) => {
    const s = c.get('session');
    const r = await sql`delete from push_devices where token = ${decodeURIComponent(c.req.param('token'))} and "userId" = ${s.userId} returning id`;
    return r.length ? c.json({ ok: true }) : c.json({ error: 'Not found' }, 404);
  });

  app.get('/me/notifications', async (c) => c.json({ prefs: await prefsFor(c.get('session').userId), gps: await gpsPrefsFor(c.get('session').userId), configured: has.push() }));

  /** Office users pick which office pushes they get. Drivers can't turn off driver events here (only in the phone's settings). */
  app.patch('/me/notifications', async (c) => {
    const s = c.get('session');
    if (s.role !== 'office') return c.json({ error: 'Office access only' }, 403);
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    const next = await prefsFor(s.userId);
    for (const k of OFFICE_EVENTS) if (typeof b[k] === 'boolean') next[k] = b[k] as boolean;
    const gps = await gpsPrefsFor(s.userId);
    for (const k of GPS_EVENTS) if (typeof b[k] === 'boolean') gps[k] = b[k] as boolean;
    await sql`update users set "notifyPrefs" = ${json({ ...next, ...gps })}::jsonb where id = ${s.userId}`;
    return c.json({ prefs: next, gps, configured: has.push() });
  });
}
