import * as ImagePicker from 'expo-image-picker';
import { Alert, Platform } from 'react-native';
import type { DocPage } from '../types';

/**
 * Photograph a page of paperwork. Returns null if the user cancels.
 * Edge detection, de-skew and contrast cleanup are planned for the backend (or a native
 * document-scanner module, e.g. VisionKit on iOS / ML Kit on Android) once a dev build exists.
 */
export async function capturePage(source: 'camera' | 'library'): Promise<DocPage | null> {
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
    // Simulators have no camera. Fall back to a sample page so the flow can still be tried.
    return samplePage('pod');
  }
}

export const samplePage = (kind: 'pod' | 'ratecon' | 'receipt'): DocPage => ({ uri: `sample:${kind}` });
