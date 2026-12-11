// Push notifications on the phone: wires pushCore to expo-notifications and the API. Does nothing on the web.
import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { AndroidImportance } from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { pushDevices } from '../api/http';
import { createPush, isOpen, type PushData } from './pushCore';

export const appVersion = Constants.expoConfig?.version ?? '0.0.0';
const projectId: string | undefined = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
const SAVED = 'haulbook.pushToken';

/** Push for one signed-in user (the API token decides who the phone belongs to). */
export function pushFor(apiToken: string) {
  return createPush({
    os: Platform.OS,
    isDevice: Device.isDevice,
    projectId,
    appVersion,
    notifications: Notifications,
    importanceHigh: AndroidImportance.HIGH,
    server: {
      register: (b) => pushDevices.register(apiToken, b),
      unregister: (t) => pushDevices.unregister(apiToken, t),
      denied: () => pushDevices.denied(apiToken),
    },
    saved: {
      get: () => SecureStore.getItemAsync(SAVED),
      set: async (v) => { if (v) await SecureStore.setItemAsync(SAVED, v); else await SecureStore.deleteItemAsync(SAVED); },
    },
  });
}

/** Status only (no token needed): for showing the "Turn on notifications" card. */
export const pushStatus = () => pushFor('').status();

// The screen on top and who is signed in, so a push for the open screen is quiet.
let current = { pathname: '', role: undefined as 'office' | 'driver' | undefined };
export const setPushContext = (pathname: string, role?: 'office' | 'driver') => { current = { pathname, role }; };

if (Platform.OS !== 'web') {
  // Since SDK 58 a push is shown while the app is open unless the handler says otherwise:
  // always show it, but without sound when it's about the screen already open.
  Notifications.setNotificationHandler({
    handleNotification: async (n) => {
      const quiet = !!current.role && isOpen(n.request.content.data as PushData, current.role, current.pathname);
      return { shouldShowBanner: true, shouldShowList: true, shouldPlaySound: !quiet, shouldSetBadge: false };
    },
  });
}
