// Opens another site (a load board) next to HaulBook instead of in a new tab.
// A computer gets one side window per site, found again by name so a second click brings it forward where the
// dispatcher left it instead of loading the site again. The phone app gets a browser sheet inside the app.
// Load boards can't be shown inside a HaulBook page: their sign-in pages refuse to load inside another site.
import { Linking, Platform } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { sideWindowFeatures, sideWindowName, type ScreenBox } from './sideWindowCore';

/** key: which site (e.g. the board's name), so each site keeps its own window. */
export async function openBeside(url: string, key: string) {
  if (Platform.OS !== 'web') {
    try {
      await WebBrowser.openBrowserAsync(url);
    } catch {
      await Linking.openURL(url).catch(() => undefined);
    }
    return;
  }
  const features = typeof window !== 'undefined' && window.screen ? sideWindowFeatures(window.screen as ScreenBox) : null;
  if (!features) return void Linking.openURL(url).catch(() => undefined);
  // An empty address finds the window with this name if it is still open, or opens a blank one.
  const w = window.open('', sideWindowName(key), features);
  if (!w) return void Linking.openURL(url).catch(() => undefined);
  let fresh = false;
  try {
    fresh = w.location.href === 'about:blank';
  } catch {
    // Already on the other site: leave it where the dispatcher was.
  }
  if (fresh) {
    // The other site gets no handle back to the HaulBook window.
    w.opener = null;
    w.location.href = url;
  }
  w.focus();
}
