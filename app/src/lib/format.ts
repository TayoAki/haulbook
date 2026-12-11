import { t } from './i18n';
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const moneyRound = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});

export const formatMoney = (n: number) => money.format(n);
export const formatMoneyShort = (n: number) => moneyRound.format(n);

export function formatDuration(mins: number) {
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  if (!h) return `${m}m`;
  if (!m) return `${h}h`;
  return `${h}h ${m}m`;
}

/** "Dallas, TX" stays as is; anything with more parts is trimmed to city, state. */
export const shortCity = (c: string) => c.split(',').slice(0, 2).join(',').trim();

const DAY = 864e5;

export function startOfDay(d: Date) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

/** Monday of the week containing d. */
export function startOfWeek(d: Date) {
  const x = startOfDay(d);
  const dow = (x.getDay() + 6) % 7; // Mon = 0
  return new Date(x.getTime() - dow * DAY);
}

export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY);

export const sameDay = (a: Date | string, b: Date | string) =>
  startOfDay(new Date(a)).getTime() === startOfDay(new Date(b)).getTime();

export const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

export const fmtDay = (iso: string | Date) =>
  new Date(iso).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

export const fmtDayTime = (iso: string) => `${fmtDay(iso)}, ${fmtTime(iso)}`;

export function relativeDay(iso: string | Date, now = new Date()) {
  const diff = Math.round((startOfDay(new Date(iso)).getTime() - startOfDay(now).getTime()) / DAY);
  if (diff === 0) return t('Today');
  if (diff === 1) return t('Tomorrow');
  if (diff === -1) return t('Yesterday');
  return fmtDay(iso);
}

let seq = 0;
export const uid = (prefix: string) => `${prefix}_${Date.now().toString(36)}${(seq++).toString(36)}`;

/** Where "Open DAT" goes: the server's DAT_URL, else DAT One's load search. */
export const datUrl = (s?: { integrations?: { dat?: unknown } }) => {
  const d = s?.integrations?.dat;
  return d && typeof d === 'object' && 'url' in d && typeof d.url === 'string' ? d.url : 'https://one.dat.com/search-loads';
};

/** Short label for how a rate con was read. */
export const rateConSourceLabel = (source?: string) =>
  !source ? '' : source === 'rules' ? "Read from the PDF's text" : source === 'sample' ? 'Sample reading (demo)' : `Read by AI (${source.split('/').pop()})`;
