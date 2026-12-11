import { Redirect } from 'expo-router';
import { Tabs } from 'expo-router/js-tabs';
import { useWindowDimensions } from 'react-native';
import { Sidebar, type NavItem } from '../../components/Sidebar';
import { Icon, type IconName } from '../../components/ui';
import { useStore } from '../../store/AppStore';
import { WIDE, colors } from '../../theme';

const tab = (icon: IconName) => ({ color }: { color: unknown }) => <Icon name={icon} size={22} color={String(color)} />;


/**
 * Office / admin. Phones get bottom tabs. Wide screens (web, tablets) get the admin layout:
 * a sidebar with every section, including Drivers and Brokers.
 */
export default function OfficeLayout() {
  const { ready: loaded, session, data, readinessOf } = useStore();
  const { width } = useWindowDimensions();
  // Wait for the saved session to load before deciding, so a refresh on a deep link keeps you signed in.
  if (!loaded) return null;
  if (session?.role !== 'office') return <Redirect href="/" />;
  const wide = width >= WIDE;

  const toReview = data.accessorials.filter((a) => a.status === 'pending').length;
  const inbox = data.documents.filter((d) => d.uploadedBy === 'driver' && (d.reviewStatus ?? 'new') === 'new').length;
  const ready = data.loads.filter((l) => l.status === 'delivered' && readinessOf(l).ready).length;

  const items: NavItem[] = [
    { name: 'home', label: 'Today', icon: 'today-outline', badge: toReview, section: 'Work' },
    { name: 'inbox', label: 'Document inbox', icon: 'file-tray-full-outline', badge: inbox, section: 'Work' },
    { name: 'schedule', label: 'Loads', icon: 'calendar-outline', section: 'Work' },
    { name: 'dispatch', label: 'Dispatch', icon: 'grid-outline', section: 'Work' },
    { name: 'routes', label: 'Routes', icon: 'git-network-outline', section: 'Work', href: '/routes' },
    { name: 'billing', label: 'Billing', icon: 'receipt-outline', badge: ready, section: 'Work' },
    { name: 'drivers', label: 'Drivers', icon: 'people-outline', section: 'Company' },
    { name: 'brokers', label: 'Brokers', icon: 'business-outline', section: 'Company' },
    { name: 'documents', label: 'Documents', icon: 'folder-open-outline', section: 'Company' },
    { name: 'settings', label: 'Settings', icon: 'settings-outline', section: 'Company' },
    { name: 'editor-docs', label: 'HaulBook Docs', icon: 'document-text-outline', section: 'Tools', href: '/editor/docs' },
    { name: 'editor-pdf', label: 'HaulBook PDF', icon: 'document-attach-outline', section: 'Tools', href: '/editor/pdf' },
  ];

  return (
    <Tabs
      tabBar={wide ? (props) => <Sidebar {...props} items={items} /> : undefined}
      screenOptions={{
        headerShown: false,
        tabBarPosition: wide ? 'left' : 'bottom',
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.ink3,
        tabBarStyle: { backgroundColor: colors.surface, borderTopColor: colors.line },
        tabBarLabelStyle: { fontWeight: '600' },
        sceneStyle: { backgroundColor: colors.bg },
      }}
    >
      <Tabs.Screen name="home" options={{ title: 'Today', tabBarIcon: tab('today-outline'), tabBarBadge: toReview || undefined }} />
      <Tabs.Screen name="inbox" options={{ title: 'Inbox', tabBarIcon: tab('file-tray-full-outline'), tabBarBadge: inbox || undefined }} />
      <Tabs.Screen name="schedule" options={{ title: 'Loads', tabBarIcon: tab('calendar-outline') }} />
      <Tabs.Screen name="billing" options={{ title: 'Billing', tabBarIcon: tab('receipt-outline'), tabBarBadge: ready || undefined }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings', tabBarIcon: tab('settings-outline') }} />
      {/* Reached from Settings on phones (no tab button there), from the sidebar on wide screens. A null href would make
          the route unreachable on phones, so only the button is hidden. */}
      <Tabs.Screen name="drivers" options={{ title: 'Drivers', tabBarButton: wide ? undefined : () => null, tabBarIcon: tab('people-outline') }} />
      <Tabs.Screen name="brokers" options={{ title: 'Brokers', tabBarButton: wide ? undefined : () => null, tabBarIcon: tab('business-outline') }} />
      <Tabs.Screen name="dispatch" options={{ title: 'Dispatch', tabBarButton: wide ? undefined : () => null, tabBarIcon: tab('grid-outline') }} />
      <Tabs.Screen name="documents" options={{ title: 'Documents', tabBarButton: wide ? undefined : () => null, tabBarIcon: tab('folder-open-outline') }} />
    </Tabs>
  );
}
