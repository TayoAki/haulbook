import { Redirect, usePathname } from 'expo-router';
import { Tabs } from 'expo-router/js-tabs';
import { View, useWindowDimensions } from 'react-native';
import { FeedbackButton } from '../../components/Feedback';
import { SearchButton } from '../../components/Search';
import { isTrackOffice } from '../../api/track';
import { Sidebar, type NavItem } from '../../components/Sidebar';
import { Icon, ScreenTopContext, type IconName } from '../../components/ui';
import { useStore } from '../../store/AppStore';
import { WIDE, colors } from '../../theme';

/** Track plan: full-office screens that redirect to the map. */
const TRACK_HIDDEN = new Set(['/home', '/inbox', '/schedule', '/dispatch', '/billing', '/brokers', '/documents', '/reports']);

const tab = (icon: IconName) => {
  const TabIcon = ({ color }: { color: unknown }) => <Icon name={icon} size={22} color={String(color)} />;
  return TabIcon;
};


/**
 * Office / admin. Phones get bottom tabs. Wide screens (web, tablets) get the admin layout:
 * a sidebar with every section, including Drivers and Brokers.
 */
export default function OfficeLayout() {
  const { ready: loaded, session, data, readinessOf } = useStore();
  const { width } = useWindowDimensions();
  const path = usePathname();
  // Wait for the saved session to load before deciding, so a refresh on a deep link keeps you signed in.
  if (!loaded) return null;
  // Signed out: SignInGuard sends you to sign in and back here. Signed in as the other role: your own home.
  if (!session) return null;
  if (session.role !== 'office') return <Redirect href="/" />;
  const wide = width >= WIDE;
  // Track plan: a tracking-only office (Map, Trucks, Drivers, Routes, Settings). The rest is hidden until they upgrade.
  const track = isTrackOffice(data.plan);
  if (track && TRACK_HIDDEN.has(path)) return <Redirect href="/map" />;
  // The offline demo shows Map too (with its sample fleet), so people trying it can see tracking.
  const mapOn = track || !!data.plan?.features?.includes('truck_tracking') || session.mode !== 'live';

  const toReview = data.accessorials.filter((a) => a.status === 'pending').length;
  const inbox = data.documents.filter((d) => d.uploadedBy === 'driver' && (d.reviewStatus ?? 'new') === 'new').length;
  const ready = data.loads.filter((l) => l.status === 'delivered' && readinessOf(l).ready).length;

  const items: NavItem[] = track ? [
    { name: 'map', label: 'Map', icon: 'map-outline', section: 'Fleet' },
    { name: 'trucks', label: 'Trucks', icon: 'bus-outline', section: 'Fleet' },
    { name: 'drivers', label: 'Drivers', icon: 'people-outline', section: 'Fleet' },
    // Track includes route optimization: plan routes from addresses and export them (loads need Fleet).
    { name: 'routes', label: 'Routes', icon: 'git-network-outline', section: 'Fleet', href: '/routes' },
    { name: 'settings', label: 'Settings', icon: 'settings-outline', section: 'Company' },
  ] : [
    { name: 'home', label: 'Today', icon: 'today-outline', badge: toReview, section: 'Work' },
    { name: 'inbox', label: 'Document inbox', icon: 'file-tray-full-outline', badge: inbox, section: 'Work' },
    { name: 'schedule', label: 'Loads', icon: 'calendar-outline', section: 'Work' },
    { name: 'dispatch', label: 'Dispatch', icon: 'grid-outline', section: 'Work' },
    ...(mapOn ? [{ name: 'map', label: 'Map', icon: 'map-outline' as const, section: 'Work' }] : []),
    { name: 'routes', label: 'Routes', icon: 'git-network-outline', section: 'Work', href: '/routes' },
    { name: 'billing', label: 'Billing', icon: 'receipt-outline', badge: ready, section: 'Work' },
    // Finished loads in folders by driver, with their paperwork from any day.
    { name: 'reports', label: 'Reports', icon: 'archive-outline', section: 'Work' },
    // Books (plan 17): the company's own ledger, while it is in beta for this company.
    ...(data.settings?.booksBeta ? [{ name: 'books', label: 'Books', icon: 'calculator-outline' as const, section: 'Work', href: '/books' }] : []),
    { name: 'drivers', label: 'Drivers', icon: 'people-outline', section: 'Company' },
    { name: 'trucks', label: 'Trucks', icon: 'bus-outline', section: 'Company' },
    { name: 'brokers', label: 'Brokers', icon: 'business-outline', section: 'Company' },
    { name: 'documents', label: 'Documents', icon: 'folder-open-outline', section: 'Company' },
    { name: 'settings', label: 'Settings', icon: 'settings-outline', section: 'Company' },
    { name: 'editor-docs', label: 'HaulBook Docs', icon: 'document-text-outline', section: 'Tools', href: '/editor/docs' },
    { name: 'editor-pdf', label: 'HaulBook PDF', icon: 'document-attach-outline', section: 'Tools', href: '/editor/pdf' },
  ];

  // A hidden tab button still gets a stretching wrapper, so the 5 phone tabs were squeezed into 11 slots
  // ("To…", "Inb…"). Hiding the wrapper too gives them the full width.
  const phoneHidden = wide ? {} : { tabBarButton: () => null, tabBarItemStyle: { display: 'none' as const } };

  return (
    // Phones: the Feedback link sits at the top of each tab's content (in the page flow), so it never covers the
    // screen's own buttons like Today's "+". Wide screens have it in the sidebar footer.
    <ScreenTopContext.Provider value={wide ? null : <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}><SearchButton variant="icon" /><FeedbackButton variant="icon" /></View>}>
    <View style={{ flex: 1 }}>
    <Tabs
      tabBar={wide ? (props) => <Sidebar {...props} items={items} cta={track ? { label: 'Add a truck', href: '/trucks?add=1' } : undefined} /> : undefined}
      screenOptions={{
        headerShown: false,
        tabBarPosition: wide ? 'left' : 'bottom',
        tabBarActiveTintColor: colors.accentInk,
        tabBarInactiveTintColor: colors.ink3,
        tabBarStyle: { backgroundColor: colors.surface, borderTopColor: colors.line },
        // Label under the icon on phones: beside it, five tabs cut the labels to "To…", "Inb…".
        tabBarLabelPosition: wide ? undefined : 'below-icon',
        tabBarLabelStyle: { fontWeight: '600', fontSize: 11 },
        tabBarBadgeStyle: { fontSize: 10, minWidth: 16, height: 16, lineHeight: 16, borderRadius: 8 },
        sceneStyle: { backgroundColor: colors.bg },
      }}
    >
      {/* Track plan: Map and Trucks are its first tabs; the full office's screens are hidden (href null). */}
      <Tabs.Screen name="map" options={{ title: 'Map', tabBarIcon: tab('map-outline'), ...(track ? {} : (wide && mapOn ? {} : phoneHidden)) }} />
      <Tabs.Screen name="trucks" options={{ title: 'Trucks', tabBarIcon: tab('bus-outline'), ...(track ? {} : { ...phoneHidden }) }} />
      <Tabs.Screen name="home" options={{ title: 'Today', tabBarIcon: tab('today-outline'), tabBarBadge: toReview || undefined, ...(track ? { href: null } : {}) }} />
      <Tabs.Screen name="inbox" options={{ title: 'Inbox', tabBarIcon: tab('file-tray-full-outline'), tabBarBadge: inbox || undefined, ...(track ? { href: null } : {}) }} />
      <Tabs.Screen name="schedule" options={{ title: 'Loads', tabBarIcon: tab('calendar-outline'), ...(track ? { href: null } : {}) }} />
      <Tabs.Screen name="billing" options={{ title: 'Billing', tabBarIcon: tab('receipt-outline'), tabBarBadge: ready || undefined, ...(track ? { href: null } : {}) }} />
      <Tabs.Screen name="drivers" options={{ title: 'Drivers', tabBarIcon: tab('people-outline'), ...(track ? {} : { ...phoneHidden }) }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings', tabBarIcon: tab('settings-outline') }} />
      {/* Reached from Settings on phones (no tab button there), from the sidebar on wide screens. A null href would make
          the route unreachable on phones, so only the button is hidden. */}
      <Tabs.Screen name="brokers" options={track ? { title: 'Brokers', href: null } : { title: 'Brokers', ...phoneHidden, tabBarIcon: tab('business-outline') }} />
      <Tabs.Screen name="dispatch" options={track ? { title: 'Dispatch', href: null } : { title: 'Dispatch', ...phoneHidden, tabBarIcon: tab('grid-outline') }} />
      <Tabs.Screen name="documents" options={track ? { title: 'Documents', href: null } : { title: 'Documents', ...phoneHidden, tabBarIcon: tab('folder-open-outline') }} />
      <Tabs.Screen name="reports" options={track ? { title: 'Reports', href: null } : { title: 'Reports', ...phoneHidden, tabBarIcon: tab('archive-outline') }} />
    </Tabs>
    </View>
    </ScreenTopContext.Provider>
  );
}
