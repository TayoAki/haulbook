export const colors = {
  bg: '#F4F2EE',
  surface: '#FFFFFF',
  surfaceAlt: '#EFECE6',
  ink: '#16181D',
  ink2: '#4A4F59',
  // Darkened for 4.5:1 secondary text on bg, surface and surfaceAlt (was #8A8F98, 2.9:1 on bg).
  ink3: '#666B74',
  line: '#E2DED6',
  accent: '#E8590C', // safety orange: pins, bars, icons, outlines (3:1 non-text)
  /** Filled controls with white text (primary button, FAB, CTA): 4.5:1 with white. */
  accentStrong: '#CC4E0B',
  /** Orange text and links on bg, surface and accentSoft: 4.5:1+. */
  accentInk: '#B74609',
  accentSoft: '#FDE9DD',
  navy: '#1B2A41',
  green: '#1C7C44',
  greenSoft: '#E1F3E8',
  amber: '#966319',
  amberSoft: '#FBF0D9',
  red: '#C2362B',
  redSoft: '#FBE3E0',
  blue: '#2457C5',
  blueSoft: '#E2EAFB',
};

export const radius = { sm: 8, md: 12, lg: 16, xl: 22 };
export const space = (n: number) => n * 4;

export type Tone = 'neutral' | 'green' | 'amber' | 'red' | 'blue' | 'accent';

export const toneColors: Record<Tone, { fg: string; bg: string }> = {
  neutral: { fg: colors.ink2, bg: colors.surfaceAlt },
  green: { fg: colors.green, bg: colors.greenSoft },
  amber: { fg: colors.amber, bg: colors.amberSoft },
  red: { fg: colors.red, bg: colors.redSoft },
  blue: { fg: colors.blue, bg: colors.blueSoft },
  accent: { fg: colors.accentInk, bg: colors.accentSoft },
};

/** At this width and up the office gets the admin layout (sidebar, split panes, tables). */
export const WIDE = 900;
