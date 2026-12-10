export const colors = {
  bg: '#F4F2EE',
  surface: '#FFFFFF',
  surfaceAlt: '#EFECE6',
  ink: '#16181D',
  ink2: '#4A4F59',
  ink3: '#8A8F98',
  line: '#E2DED6',
  accent: '#E8590C', // safety orange
  accentSoft: '#FDE9DD',
  navy: '#1B2A41',
  green: '#1F8A4C',
  greenSoft: '#E1F3E8',
  amber: '#B7791F',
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
  accent: { fg: colors.accent, bg: colors.accentSoft },
};

/** At this width and up the office gets the admin layout (sidebar, split panes, tables). */
export const WIDE = 900;
