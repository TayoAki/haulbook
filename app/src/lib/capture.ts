import * as ImagePicker from 'expo-image-picker';
import { Alert, Platform } from 'react-native';
import type { DocPage } from '../types';

/**
 * Photograph a page of paperwork. Returns null if the user cancels.
 * Edge detection, de-skew and contrast cleanup are planned for the backend (or a native
 * document-scanner module, e.g. VisionKit on iOS / ML Kit on Android) once a dev build exists.
 */
export async function capturePage(source: 'camera' | 'library', how: { pdf?: boolean; allowSample?: boolean } = {}): Promise<DocPage | null> {
  // The browser's image picker only takes images. A rate con is usually a PDF, so the web picks files directly.
  if (source === 'library' && how.pdf && Platform.OS === 'web') return pickFileOnWeb('image/*,application/pdf');
  if (source === 'camera' && Platform.OS !== 'web') {
    // Mobbin MD §6 (Expensify "Take a photo — camera access is required"): explain before the phone's own prompt, once.
    const now = await ImagePicker.getCameraPermissionsAsync();
    if (!now.granted && now.canAskAgain && now.status === 'undetermined') {
      const go = await new Promise<boolean>((resolve) => Alert.alert(
        'Scan paperwork with your camera',
        'HaulBook uses the camera only when you tap Scan, to photograph a POD, BOL or receipt for this load. Next, your phone will ask to allow it.',
        [{ text: 'Not now', style: 'cancel', onPress: () => resolve(false) }, { text: 'Continue', onPress: () => resolve(true) }],
        { cancelable: true, onDismiss: () => resolve(false) },
      ));
      if (!go) return null;
    }
    const perm = now.granted ? now : await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Camera access needed', 'Turn on camera access in Settings to scan paperwork.');
      return null;
    }
  }
  // Compatible: iPhone library photos come back as JPEG, not HEIC (HEIC can't go into the invoice PDF).
  const opts: ImagePicker.ImagePickerOptions = {
    mediaTypes: ['images'], quality: 0.7, allowsEditing: false,
    preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
  };
  try {
    const res = source === 'camera' ? await ImagePicker.launchCameraAsync(opts) : await ImagePicker.launchImageLibraryAsync(opts);
    if (res.canceled || !res.assets?.length) return null;
    const a = res.assets[0];
    return { uri: a.uri, width: a.width, height: a.height };
  } catch {
    // Simulators have no camera: the demo falls back to a sample page so the flow can still be tried.
    // A real company never gets a sample page in place of real paperwork.
    if (how.allowSample) return samplePage('pod');
    const text = source === 'camera' ? "Couldn't open the camera. Try again, or choose a photo instead." : "Couldn't open your photos. Try again.";
    if (Platform.OS === 'web') globalThis.alert?.(text);
    else Alert.alert('Not opened', text);
    return null;
  }
}

/** Web: a file input that takes the given types. Resolves null when the person cancels. */
function pickFileOnWeb(accept: string): Promise<DocPage | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.display = 'none';
    let done = false;
    const finish = (page: DocPage | null) => { if (done) return; done = true; input.remove(); resolve(page); };
    input.addEventListener('change', () => {
      const f = input.files?.[0];
      if (!f) return finish(null);
      if (!/^image\/|application\/pdf/.test(f.type)) { globalThis.alert?.('Choose a PDF or a photo of the rate con.'); return finish(null); }
      finish({ uri: URL.createObjectURL(f), pdf: f.type === 'application/pdf' });
    });
    input.addEventListener('cancel', () => finish(null));
    document.body.appendChild(input);
    input.click();
  });
}

/** True for a PDF page: picked on the web, or stored on the server as .pdf. */
export const isPdfPage = (p: DocPage) => !!p.pdf || /\.pdf($|\?)/i.test(p.key ?? '') || /\.pdf($|\?)/i.test(p.uri);

/** Sample pages ("use a sample page") are for the demo only; the server refuses them for real companies. */
export const samplesAllowed = (session: { mode: 'live' | 'offline'; demo?: boolean } | null | undefined) => !!session && (session.mode === 'offline' || !!session.demo);

export const samplePage = (kind: 'pod' | 'ratecon' | 'receipt'): DocPage => ({ uri: `sample:${kind}` });
