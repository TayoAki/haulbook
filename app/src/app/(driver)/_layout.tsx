import { Redirect } from 'expo-router';
import { Tabs } from 'expo-router/js-tabs';
import { View } from 'react-native';
import { FeedbackButton } from '../../components/Feedback';
import { DutyNotice } from '../../components/duty';
import { Icon, ScreenTopContext, type IconName } from '../../components/ui';
import { useLang } from '../../lib/i18n';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';

const tab = (icon: IconName) => {
  const TabIcon = ({ color }: { color: unknown }) => <Icon name={icon} size={22} color={String(color)} />;
  return TabIcon;
};

export default function DriverTabs() {
  const { ready: loaded, session, data, readinessOf } = useStore();
  const { t } = useLang();
  // Wait for the saved session to load before deciding, so a refresh on a deep link keeps you signed in.
  if (!loaded) return null;
  // Signed out: SignInGuard sends you to sign in and back here. Signed in as the other role: your own home.
  if (!session) return null;
  if (session.role !== 'driver') return <Redirect href="/" />;
  const needsPaper = data.loads.filter(
    (l) => (l.driverId === session.driverId || l.coDriverId === session.driverId) && l.status === 'delivered' && readinessOf(l).missingDocs.includes('pod'),
  ).length;
  return (
    <ScreenTopContext.Provider value={<FeedbackButton variant="icon" />}>
    <View style={{ flex: 1 }}>
    {/* Track plan: "Sharing location with <company>" on every screen while on duty. */}
    <DutyNotice />
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.accentInk,
        tabBarInactiveTintColor: colors.ink3,
        tabBarStyle: { backgroundColor: colors.surface, borderTopColor: colors.line },
        tabBarLabelPosition: 'below-icon',
        tabBarLabelStyle: { fontWeight: '600', fontSize: 11 },
      }}
    >
      <Tabs.Screen name="trips" options={{ title: t('My loads'), tabBarIcon: tab('bus-outline'), tabBarBadge: needsPaper || undefined }} />
      <Tabs.Screen name="pay" options={{ title: t('Pay'), tabBarIcon: tab('wallet-outline') }} />
    </Tabs>
    {/* Feedback (Spanish too) sits at the top of each tab's content, in the page flow, away from the scan buttons. */}
    </View>
    </ScreenTopContext.Provider>
  );
}
