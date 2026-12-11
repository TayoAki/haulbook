// Equipment a truck pulls and a load can need (truck match). Keys match the API (api/src/trucks.ts EQUIPMENT).
import type { Equipment } from '../types';

export const EQUIPMENT_OPTIONS: { value: Equipment; label: string }[] = [
  { value: 'van', label: 'Dry van' }, { value: 'reefer', label: 'Reefer' }, { value: 'flatbed', label: 'Flatbed' }, { value: 'step_deck', label: 'Step deck' },
  { value: 'tanker', label: 'Tanker' }, { value: 'power_only', label: 'Power only' }, { value: 'other', label: 'Other' },
];
export const equipmentLabel = (e?: string | null) => EQUIPMENT_OPTIONS.find((o) => o.value === e)?.label ?? null;

/** Rate con text ("53' Reefer", "Dry Van", "Flatbed/Stepdeck") to a key. Null when it doesn't say. */
export function equipmentFromText(t?: string | null): Equipment | null {
  const s = String(t ?? '').toLowerCase();
  if (!s.trim()) return null;
  if (/reefer|refrigerat|temp/.test(s)) return 'reefer';
  if (/step\s*-?\s*deck|stepdeck|drop\s*deck/.test(s)) return 'step_deck';
  if (/flat\s*bed|flatbed/.test(s)) return 'flatbed';
  if (/tank/.test(s)) return 'tanker';
  if (/power\s*only/.test(s)) return 'power_only';
  if (/van|dry/.test(s)) return 'van';
  return null;
}
/** "13", "6" (feet, inches) to cm; null when blank. */
export const ftInToCm = (ft: string, inch: string) => (ft.trim() ? Math.round((Number(ft) * 12 + Number(inch || 0)) * 2.54) : null);
export const cmText = (cm: number) => { const i = Math.round(cm / 2.54); return `${Math.floor(i / 12)}'${i % 12}"`; };
