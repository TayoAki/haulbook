// E-signed POD on the phone: wires esignCore to expo-crypto (SHA-256), expo-file-system (page bytes) and
// expo-location (one foreground GPS fix). Also holds the pages between the scan screen and the signing screens.
import * as Crypto from 'expo-crypto';
import * as Device from 'expo-device';
import * as Location from 'expo-location';
import { Platform } from 'react-native';
import type { DocPage } from '../types';
import type { EsignDeps, Gps } from './esignCore';
import { appVersion } from './push';

const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');

async function readPage(uri: string): Promise<Uint8Array> {
  if (Platform.OS === 'web' || !uri.startsWith('file:')) return new Uint8Array(await (await fetch(uri)).arrayBuffer());
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs: typeof import('expo-file-system') = require('expo-file-system');
  return new Uint8Array(await new fs.File(uri).arrayBuffer());
}

/** One GPS fix, foreground permission only. Gives up after 10 seconds (a dock with no sky): the server flags no_gps. */
async function gps(): Promise<Gps | null> {
  try {
    const p = await Location.requestForegroundPermissionsAsync();
    if (p.status !== 'granted') return null;
    const fix = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
      new Promise<null>((r) => setTimeout(() => r(null), 10_000)),
    ]);
    if (!fix) return null;
    return { lat: fix.coords.latitude, lng: fix.coords.longitude, accuracyM: Math.round(fix.coords.accuracy ?? 0), at: new Date(fix.timestamp).toISOString() };
  } catch {
    return null;
  }
}

export const esignDeps: EsignDeps = {
  sha256Hex: async (data) => hex(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, (typeof data === 'string' ? new TextEncoder().encode(data) : data) as Uint8Array<ArrayBuffer>)),
  readPage,
  gps,
  appVersion,
  deviceId: [Device.modelName ?? Device.deviceName ?? 'phone', Device.osName, Device.osVersion].filter(Boolean).join(' '),
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
};

/** Pages scanned for signing, handed from the scan screen to the signing screens. */
let draft: { loadId: string; pages: DocPage[] } | null = null;
export const setSignDraft = (loadId: string, pages: DocPage[]) => { draft = { loadId, pages }; };
export const takeSignDraft = (loadId: string) => (draft?.loadId === loadId ? draft.pages : []);
export const clearSignDraft = () => { draft = null; };
/** Set when the POD was signed (or the refusal saved): the scan screen underneath closes itself. */
let finished: string | null = null;
export const markSigned = (loadId: string) => { finished = loadId; };
export const takeSigned = (loadId: string) => { const hit = finished === loadId; if (hit) finished = null; return hit; };
