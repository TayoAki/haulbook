// Native-only pieces of the root layout: open the right screen when a push is tapped, and stop
// an app that is too old for the API with an "Update HaulBook" screen.
import * as Notifications from 'expo-notifications';
import { router, usePathname } from 'expo-router';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Linking, Platform, View } from 'react-native';
import { auth } from '../api/http';
import { t } from '../lib/i18n';
import { appVersion, setPushContext } from '../lib/push';
import { olderThan, routeTap } from '../lib/pushCore';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import { Body, Button, H1, Icon, Muted } from './ui';

/** Tap on a push → that load, trip, scan, document or extra. Handles cold start (app was closed) and warm start. */
export function PushRouter() {
  const { ready, session } = useStore();
  const pathname = usePathname();
  const last = Notifications.useLastNotificationResponse();
  const seen = useRef(new Set<string>());
  useEffect(() => { setPushContext(pathname, session?.role); }, [pathname, session?.role]);
  useEffect(() => {
    // Wait until the saved session is back, so the tap isn't lost to the sign-in redirect.
    if (!ready || !session || !last || last.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    routeTap(last, session.role, seen.current, (href) => router.push(href as never));
  }, [ready, session, last]);
  return null;
}

/** Shown instead of the app when the server says this version is too old (MIN_APP_VERSION). Web is always current. */
export function UpdateGate({ children }: { children: ReactNode }) {
  const [store, setStore] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (Platform.OS === 'web') return;
    auth.health().then((h) => {
      if (olderThan(appVersion, h.minAppVersion)) setStore((Platform.OS === 'ios' ? h.storeUrls?.ios : h.storeUrls?.android) ?? null);
    }).catch(() => {});
  }, []);
  if (store === undefined) return <>{children}</>;
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 14 }}>
      <Icon name="arrow-up-circle-outline" size={56} color={colors.accent} />
      <H1 style={{ textAlign: 'center' }}>{t('Update HaulBook')}</H1>
      <Body style={{ textAlign: 'center' }}>{t('This version is too old to work with the server. Update to keep scanning and getting loads.')}</Body>
      {store ? <Button title={t('Update')} icon="download-outline" onPress={() => Linking.openURL(store)} /> : <Muted style={{ textAlign: 'center' }}>{t('Open the App Store or Google Play and update HaulBook.')}</Muted>}
      <Muted>{t('Version')} {appVersion}</Muted>
    </View>
  );
}
