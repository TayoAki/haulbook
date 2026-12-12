// Small per-device preferences (tour seen, setup checklist hidden). Web: localStorage (it can throw or be empty in
// private windows, so every call is guarded). Phones: SecureStore. Losing a value only means a hint shows again.
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

const safeKey = (k: string) => `hb.${k}`.replace(/[^A-Za-z0-9._-]/g, '_');

export async function getPref(key: string): Promise<string | null> {
  const k = safeKey(key);
  try {
    if (Platform.OS === 'web') return globalThis.localStorage?.getItem(k) ?? null;
    return await SecureStore.getItemAsync(k);
  } catch { return null; }
}

export async function setPref(key: string, value: string | null): Promise<void> {
  const k = safeKey(key);
  try {
    if (Platform.OS === 'web') { if (value === null) globalThis.localStorage?.removeItem(k); else globalThis.localStorage?.setItem(k, value); return; }
    if (value === null) await SecureStore.deleteItemAsync(k); else await SecureStore.setItemAsync(k, value);
  } catch { /* a hint shows again; nothing else depends on it */ }
}
