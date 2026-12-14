import { router, usePathname, useRootNavigationState } from 'expo-router';
import { useEffect } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { isPublicPath, signInHref } from '../lib/nextPath';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';

/**
 * A page opened from a link (or a bookmark, or a refresh) while signed out goes to the sign-in page,
 * which then opens that page. Until it moves, a blank cover hides the page so nobody sees it filled
 * from the offline demo. Rendered after the navigator so the cover sits on top.
 */
export function SignInGuard() {
  const { session } = useStore();
  const path = usePathname();
  const navReady = !!useRootNavigationState()?.key;
  const blocked = !session && !isPublicPath(path);

  useEffect(() => {
    if (!navReady || !blocked) return;
    const search = Platform.OS === 'web' && typeof window !== 'undefined' ? window.location.search : '';
    router.replace(signInHref(path + search));
  }, [navReady, blocked, path]);

  return blocked ? <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.bg }]} /> : null;
}
