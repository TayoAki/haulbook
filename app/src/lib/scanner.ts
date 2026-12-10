/**
 * Paperwork scanning with what the phone already has:
 *  - Document scanner: Apple VisionKit (iOS) / Google ML Kit (Android) via react-native-document-scanner-plugin.
 *    Finds the page edges, straightens it and cleans it up. Multi-page.
 *  - Text recognition (OCR): Apple Vision (iOS) / ML Kit (Android) via expo-text-extractor. Runs on the phone.
 * Both are native modules, so they need a development build. In Expo Go, the simulator and the browser
 * the app falls back to the plain camera / photo picker and skips OCR.
 */
import { Platform } from 'react-native';
import type { DocPage } from '../types';
import { capturePage } from './capture';

type ScannerModule = { scanDocument(o?: { croppedImageQuality?: number; maxNumDocuments?: number }): Promise<{ scannedImages?: string[]; status?: string }> };
type OcrModule = { isSupported: boolean; extractTextFromImage(uri: string): Promise<string[]> };

let scanner: ScannerModule | null | undefined;
let ocr: OcrModule | null | undefined;

function getScanner(): ScannerModule | null {
  if (scanner !== undefined) return scanner;
  scanner = null;
  if (Platform.OS === 'web') return scanner;
  try {
    // Throws when the native module isn't in this build (e.g. Expo Go).
    const mod = require('react-native-document-scanner-plugin');
    const s = (mod.default ?? mod) as ScannerModule;
    if (typeof s?.scanDocument === 'function') scanner = s;
  } catch {
    scanner = null;
  }
  return scanner;
}

function getOcr(): OcrModule | null {
  if (ocr !== undefined) return ocr;
  ocr = null;
  if (Platform.OS === 'web') return ocr;
  try {
    const mod = require('expo-text-extractor') as OcrModule;
    if (mod?.isSupported) ocr = mod;
  } catch {
    ocr = null;
  }
  return ocr;
}

export const scanCapabilities = () => ({ nativeScanner: !!getScanner(), onDeviceOcr: !!getOcr() });

/**
 * Open the phone's document scanner. Returns the cleaned-up pages, [] if cancelled,
 * or null when the native scanner isn't available (caller falls back to the camera).
 */
export async function scanWithNativeScanner(): Promise<DocPage[] | null> {
  const s = getScanner();
  if (!s) return null;
  try {
    const res = await s.scanDocument({ croppedImageQuality: 85 });
    if (res.status === 'cancel' || !res.scannedImages?.length) return [];
    return res.scannedImages.map((uri) => ({ uri: uri.startsWith('file://') || uri.startsWith('content://') ? uri : `file://${uri}` }));
  } catch {
    return null;
  }
}

/** One page from the camera or photo library (fallback path). */
export const capture = capturePage;

/** Read the text on each page, on the phone. Returns '' when OCR isn't available. */
export async function readText(pages: DocPage[]): Promise<string> {
  const o = getOcr();
  if (!o) return '';
  const parts: string[] = [];
  for (const p of pages) {
    if (p.uri.startsWith('sample:')) continue;
    try {
      parts.push((await o.extractTextFromImage(p.uri)).join('\n'));
    } catch {
      // A page OCR can't read still gets uploaded; the office sees it without text.
    }
  }
  return parts.join('\n\n--- page ---\n\n').trim();
}

/** The sample text a demo "scan" carries, so OCR matching can be tried without a camera. */
export function sampleText(kind: 'pod' | 'receipt', ref?: { loadNumber?: string; pickupNumber?: string }) {
  if (kind === 'receipt') return 'CAPSTONE LOGISTICS\nLUMPER RECEIPT\nDoor 14  Total 185.00\nPaid by Comchek';
  return ['STRAIGHT BILL OF LADING', 'BOL # 99812', ref?.pickupNumber ? `Pickup ${ref.pickupNumber}` : '', ref?.loadNumber ? `Load # ${ref.loadNumber}` : '', 'Received by: J. Ruiz', 'Consignee signature']
    .filter(Boolean)
    .join('\n');
}

/** What we can show the driver from the text before sending: reference numbers found on the page. */
export function quickRefs(text: string) {
  const find = (re: RegExp) => text.match(re)?.[1]?.toUpperCase();
  return {
    bol: find(/\b(?:B\/?L|BOL|BILL OF LADING)\s*(?:NO\.?|NUMBER|#)?\s*[:#.]?\s*([A-Z0-9][A-Z0-9-]{3,})/i),
    pickup: find(/\b(?:PU|PICK\s?UP)\s*(?:NO\.?|NUMBER|#)?\s*[:#.]?\s*([A-Z0-9][A-Z0-9-]{2,})/i),
    pro: find(/\bPRO\s*(?:NO\.?|NUMBER|#)?\s*[:#.]?\s*([A-Z0-9][A-Z0-9-]{3,})/i),
    signed: /RECEIVED BY|SIGNATURE|SIGNED/i.test(text),
  };
}

export function textMentions(text: string, load: { loadNumber: string; pickupNumber: string }) {
  const t = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const ln = load.loadNumber.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const pu = load.pickupNumber.replace(/\D/g, '');
  return (ln.length >= 4 && t.includes(ln)) || (pu.length >= 4 && t.includes(pu));
}
