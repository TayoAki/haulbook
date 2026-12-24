// Where the side window for a load board goes, and what it is called. No React Native here, so it can be tested.

export interface ScreenBox { availWidth: number; availHeight: number; availLeft?: number; availTop?: number }

/**
 * Size and place of the side window: the right half of the screen, full height, at least 520 wide.
 * null on small screens (a phone or tablet browser), where a new tab is the only choice.
 */
export function sideWindowFeatures(s: ScreenBox): string | null {
  if (!(s.availWidth >= 1000) || !(s.availHeight >= 500)) return null;
  const width = Math.max(520, Math.round(s.availWidth / 2));
  const left = (s.availLeft ?? 0) + s.availWidth - width;
  return `popup=yes,width=${width},height=${s.availHeight},left=${left},top=${s.availTop ?? 0}`;
}

/** A window name that is the same on every click for one site. */
export const sideWindowName = (key: string) => `haulbook-side-${key.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
