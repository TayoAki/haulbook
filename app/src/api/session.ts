// Remembers who is signed in between launches. Native: the keychain / keystore. Web: localStorage.
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import type { Role } from '../types';

export interface StoredSession {
  mode: 'live' | 'offline';
  token?: string;
  role: Role;
  driverId?: string;
  /** The signed-in user's id (office users can also be the driver on their own loads). */
  userId?: string;
  name?: string;
  demo?: boolean;
}

const KEY = 'haulbook.session';

export async function loadSession(): Promise<StoredSession | null> {
  try {
    const raw = Platform.OS === 'web' ? globalThis.localStorage?.getItem(KEY) : await SecureStore.getItemAsync(KEY);
    return raw ? (JSON.parse(raw) as StoredSession) : null;
  } catch {
    return null;
  }
}

export async function saveSession(s: StoredSession | null) {
  try {
    if (Platform.OS === 'web') {
      if (s) globalThis.localStorage?.setItem(KEY, JSON.stringify(s));
      else globalThis.localStorage?.removeItem(KEY);
    } else if (s) await SecureStore.setItemAsync(KEY, JSON.stringify(s));
    else await SecureStore.deleteItemAsync(KEY);
  } catch {
    // Storage can fail (private browsing); the session then lasts until the app closes.
  }
}
