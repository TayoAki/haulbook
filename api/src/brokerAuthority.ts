// Broker authority lookup (FMCSA) as Collections needs it: legal name and whether broker authority is active.
// HaulBook does not build its own FMCSA client here: plan 15 (broker vetting) owns the FMCSA QCMobile adapter.
// Until it is merged, the default lookup is a no-op (not configured, returns nothing), so Collections shows no
// authority badge and the nightly check does nothing. At merge, plug plan 15's client in with setBrokerAuthority().

export interface BrokerAuthority {
  legalName: string;
  dotNumber?: string;
  brokerAuthority: 'active' | 'inactive' | 'unknown';
  checkedAt: string;
}

export interface BrokerAuthorityLookup {
  /** True when the lookup can run (e.g. FMCSA_WEBKEY is set). */
  configured(): boolean;
  /** Look up by MC (docket) number or DOT number, as typed. null = not found or not configured. */
  lookup(mcOrDot: string): Promise<BrokerAuthority | null>;
}

const noop: BrokerAuthorityLookup = { configured: () => false, lookup: async () => null };
let current: BrokerAuthorityLookup = noop;

export const brokerAuthority = () => current;
/** Swap the implementation (plan 15's FMCSA module at merge; tests use a fake). */
export function setBrokerAuthority(l: BrokerAuthorityLookup | null) {
  current = l ?? noop;
}
