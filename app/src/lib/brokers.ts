// Broker vetting (plan 15): plain labels for FMCSA status and the factor's credit answer.
import type { Tone } from '../theme';
import type { Broker, CreditStatus, FmcsaStatus, Settings } from '../types';

export const HIGHWAY_URL = 'https://highway.com/highway-for-carriers';

export function fmcsaLabel(status: FmcsaStatus, authority?: string) {
  switch (status) {
    case 'authorised': return authority === 'active' ? 'Authorised' : 'Allowed to operate';
    case 'not_authorised': return 'Not authorised';
    case 'out_of_service': return 'Out of service';
    case 'not_found': return 'Not found';
    default: return "Couldn't check FMCSA";
  }
}

export const fmcsaTone = (status?: FmcsaStatus): Tone =>
  status === 'authorised' ? 'green' : status === 'not_authorised' || status === 'out_of_service' ? 'red' : 'amber';

export const CREDIT_LABELS: Record<CreditStatus, string> = { approved: 'Approved', declined: 'Declined', call: 'Call the factor', unknown: 'Not checked' };
export const creditTone = (s?: CreditStatus): Tone => (s === 'approved' ? 'green' : s === 'declined' ? 'red' : s === 'call' ? 'amber' : 'neutral');

const shortDate = (iso?: string) => (iso ? new Date(iso).toLocaleDateString('en-US', { day: 'numeric', month: 'short' }) : '');
export const checkedOn = (iso?: string) => (iso ? `checked ${shortDate(iso)}` : '');

/** The credit nudge line for Book a load, e.g. "Declined by RTS on 3 Nov". */
export function creditNudgeText(b: Broker): string | null {
  switch (b.creditNudge) {
    case 'declined': return `Credit declined${b.creditSource ? ` by ${b.creditSource}` : ''}${b.creditCheckedAt ? ` on ${shortDate(b.creditCheckedAt)}` : ''}. The factor may not buy this invoice.`;
    case 'call': return `Call the factor about this broker's credit${b.creditCheckedAt ? ` (noted ${shortDate(b.creditCheckedAt)})` : ''}.`;
    case 'recheck': return `Recheck credit: last approved ${shortDate(b.creditCheckedAt)}.`;
    case 'unknown': return 'Credit not checked for this broker yet.';
    default: return null;
  }
}

/** Show credit at all: when the nudge is on (factoring fleets by default) or an answer was recorded. */
export const showCredit = (settings: Settings | undefined, b?: Broker) => !!settings?.brokerChecks?.creditNudge || (!!b?.creditStatus && b.creditStatus !== 'unknown');
