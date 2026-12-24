import '../lib/webStyles';
import { t, useLang } from '../lib/i18n';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { Platform, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { PushRouter, UpdateGate } from '../components/PushAndUpdate';
import { FeedbackButton, FeedbackProvider } from '../components/Feedback';
import { SearchButton, SearchProvider } from '../components/Search';
import { SignInGuard } from '../components/SignInGuard';
import { AppStoreProvider } from '../store/AppStore';
// Plan 07: defines the background location tasks at the top level (the OS may start the app just to run them).
import '../lib/tripLocation';
import { colors } from '../theme';

export default function RootLayout() {
  useLang(); // re-render screen titles when the driver switches language
  return (
    <SafeAreaProvider>
      <AppStoreProvider>
        <StatusBar style="dark" />
        {Platform.OS !== 'web' ? <PushRouter /> : null}
        {/* In-app feedback: knows the current screen; the form opens from the Feedback buttons. */}
        <FeedbackProvider>
        {/* Search loads and invoices from any office screen (drivers and signed-out visitors never get it). */}
        <SearchProvider>
        <UpdateGate>
          <Stack
            screenOptions={{
              headerStyle: { backgroundColor: colors.bg },
              headerShadowVisible: false,
              headerTintColor: colors.ink,
              headerTitleStyle: { fontWeight: '700' },
              headerBackButtonDisplayMode: 'minimal',
              contentStyle: { backgroundColor: colors.bg },
              // Feedback from any screen with a header (screens without one, e.g. the scanner, don't get it).
              headerRight: () => <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}><SearchButton variant="header" /><FeedbackButton variant="icon" /></View>,
            }}
          >
            <Stack.Screen name="index" options={{ headerShown: false }} />
            <Stack.Screen name="setup" options={{ title: 'Set up your company' }} />
            <Stack.Screen name="(office)" options={{ headerShown: false }} />
            <Stack.Screen name="(driver)" options={{ headerShown: false }} />
            <Stack.Screen name="load/new" options={{ title: 'Book a load', presentation: 'modal' }} />
            <Stack.Screen name="load/[id]" options={{ title: 'Load' }} />
            <Stack.Screen name="extra/[id]" options={{ title: 'Review extra charge', presentation: 'modal' }} />
            <Stack.Screen name="invoice/[loadId]" options={{ title: 'Invoice packet' }} />
            <Stack.Screen name="send" options={{ title: 'Invoice packets', presentation: 'modal' }} />
            <Stack.Screen name="submitted" options={{ title: 'Record submission', presentation: 'modal' }} />
            <Stack.Screen name="factor-import" options={{ title: 'Factor statement' }} />
            <Stack.Screen name="plan" options={{ title: 'Plan and billing' }} />
            <Stack.Screen name="request/[loadId]" options={{ title: 'Ask for paperwork', presentation: 'modal' }} />
            <Stack.Screen name="eod" options={{ title: 'End of day' }} />
            <Stack.Screen name="books" options={{ title: 'Books' }} />
            <Stack.Screen name="broker/[id]" options={{ title: 'Broker' }} />
            <Stack.Screen name="rates" options={{ title: 'Extra charge rates' }} />
            <Stack.Screen name="miles" options={{ title: 'Miles and rate per mile' }} />
            <Stack.Screen name="routes" options={{ title: 'Routes' }} />
            <Stack.Screen name="optimize/[loadId]" options={{ title: 'Stop order' }} />
            <Stack.Screen name="eld" options={{ title: 'ELD' }} />
            <Stack.Screen name="ifta" options={{ title: 'IFTA fuel tax' }} />
            <Stack.Screen name="fuel-cards" options={{ title: 'Fuel cards' }} />
            <Stack.Screen name="fuel" options={{ title: t('Add fuel'), presentation: 'modal' }} />
            <Stack.Screen name="settlements" options={{ title: 'Driver statements' }} />
            <Stack.Screen name="statement/[id]" options={{ title: t('Statement') }} />
            <Stack.Screen name="driver-pay/[id]" options={{ title: 'Driver pay' }} />
            <Stack.Screen name="doc/[id]" options={{ title: 'Document' }} />
            <Stack.Screen name="sign/[id]" options={{ title: 'Sign and fill' }} />
            <Stack.Screen name="file/[id]" options={{ title: 'Load file' }} />
            <Stack.Screen name="templates" options={{ title: 'Templates' }} />
            <Stack.Screen name="company-documents" options={{ title: 'Documents' }} />
            <Stack.Screen name="editor/[app]" options={{ title: 'Editor' }} />
            <Stack.Screen name="trip/[id]" options={{ title: t('Load') }} />
            <Stack.Screen name="scan/[loadId]" options={{ title: 'Scan paperwork', presentation: 'fullScreenModal', headerShown: false }} />
            <Stack.Screen name="esign/[loadId]" options={{ title: t('Receiver signs'), presentation: 'fullScreenModal', headerShown: false, gestureEnabled: false }} />
            <Stack.Screen name="report/[loadId]" options={{ title: t('Report an extra'), presentation: 'modal' }} />
            <Stack.Screen name="location" options={{ title: t('Location'), presentation: 'modal' }} />
            <Stack.Screen name="visit/[loadId]" options={{ title: t('Fix time'), presentation: 'modal' }} />
            <Stack.Screen name="feedback" options={{ title: "Feedback you've sent", headerRight: () => null }} />
          </Stack>
          {/* Signed out on a page link: sign in first, then open that page. */}
          <SignInGuard />
        </UpdateGate>
        </SearchProvider>
        </FeedbackProvider>
      </AppStoreProvider>
    </SafeAreaProvider>
  );
}
