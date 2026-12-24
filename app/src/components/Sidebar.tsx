import type { BottomTabBarProps } from 'expo-router/js-tabs';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';
import { Icon, type IconName } from './ui';
import { FeedbackButton } from './Feedback';
import { SearchButton } from './Search';

/** href: a stack screen outside the tabs (e.g. the stand-alone editors). */
export interface NavItem { name: string; label: string; icon: IconName; badge?: number; section?: string; href?: string }

/** Admin sidebar for wide screens (web, tablets). Same routes as the phone's bottom tabs. */
/** cta: the orange button at the top (default "Book a load"; the Track plan's is "Add a truck"). */
export function Sidebar({ state, navigateToTab, items, cta }: BottomTabBarProps & { items: NavItem[]; cta?: { label: string; href: string } }) {
  const { data, session, signOut, loading } = useStore();
  const active = state.routes[state.index]?.name;
  // A section name is shown above the first item of each section. Worked out here, before drawing.
  const headers: (string | null)[] = [];
  let lastSection: string | undefined;
  for (const it of items) {
    headers.push(it.section && it.section !== lastSection ? it.section : null);
    lastSection = it.section ?? lastSection;
  }
  return (
    <View style={st.side}>
      <View style={st.brand}>
        <View style={st.logo}><Icon name="bus" size={18} color="#fff" /></View>
        <View style={{ flex: 1 }}>
          <Text style={st.brandName}>HaulBook</Text>
          <Text style={st.company} numberOfLines={1}>{data.settings?.companyName ?? ''}</Text>
        </View>
      </View>

      <Pressable accessibilityRole="button" onPress={() => router.push((cta?.href ?? '/load/new') as never)} style={({ pressed }) => [st.cta, pressed && { opacity: 0.85 }]}>
        <Icon name="add" size={18} color="#fff" />
        <Text style={st.ctaText}>{cta?.label ?? 'Book a load'}</Text>
      </Pressable>
      <SearchButton variant="sidebar" />

      <View style={{ gap: 2, marginTop: 8 }}>
        {items.map((it, i) => {
          const on = it.name === active;
          const header = headers[i];
          return (
            <View key={it.name}>
              {header ? <Text style={st.section}>{header}</Text> : null}
              <Pressable accessibilityRole="button"
                onPress={() => { if (it.href) return router.push(it.href as never); const r = state.routes.find((x) => x.name === it.name); if (r) navigateToTab(r.key); }}
                style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [st.item, on && st.itemOn, (hovered || pressed) && !on && { backgroundColor: 'rgba(255,255,255,0.06)' }]}
              >
                <Icon name={it.icon} size={18} color={on ? colors.ink : 'rgba(255,255,255,0.75)'} />
                <Text style={[st.itemText, on && { color: colors.ink }]}>{it.label}</Text>
                {it.badge ? (
                  <View style={[st.badge, on && { backgroundColor: colors.accentStrong }]}>
                    <Text style={st.badgeText}>{it.badge}</Text>
                  </View>
                ) : null}
              </Pressable>
            </View>
          );
        })}
      </View>

      <View style={{ flex: 1 }} />
      <FeedbackButton variant="sidebar" />
      {session?.demo ? (
        <View style={st.demo}>
          <Icon name="flask-outline" size={14} color={colors.amber} />
          <Text style={st.demoText}>Demo company{session.mode === 'offline' ? ' (offline)' : ''}</Text>
        </View>
      ) : null}
      <View style={st.user}>
        <View style={st.avatar}><Text style={st.avatarText}>{(session?.name ?? 'O').slice(0, 1)}</Text></View>
        <View style={{ flex: 1 }}>
          <Text style={st.userName} numberOfLines={1}>{session?.name ?? 'Office'}</Text>
          <Text style={st.userSub}>{loading ? 'Syncing…' : session?.mode === 'live' ? 'Connected' : 'Offline'}</Text>
        </View>
        <Pressable accessibilityRole="button" onPress={async () => { await signOut(); router.replace('/'); }} hitSlop={8} accessibilityLabel="Sign out">
          <Icon name="log-out-outline" size={18} color="rgba(255,255,255,0.7)" />
        </Pressable>
      </View>
    </View>
  );
}

const st = StyleSheet.create({
  side: { width: 248, backgroundColor: colors.navy, paddingHorizontal: 14, paddingTop: 18, paddingBottom: 14 },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 4, marginBottom: 16 },
  logo: { width: 32, height: 32, borderRadius: 9, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  brandName: { color: '#fff', fontSize: 16, fontWeight: '800' },
  company: { color: 'rgba(255,255,255,0.6)', fontSize: 12 },
  cta: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: colors.accentStrong, borderRadius: radius.md, height: 40 },
  ctaText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  section: { color: 'rgba(255,255,255,0.6)', fontSize: 11, fontWeight: '700', letterSpacing: 0.8, textTransform: 'uppercase', marginTop: 14, marginBottom: 4, marginLeft: 10 },
  item: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 10, height: 38, borderRadius: 9 },
  itemOn: { backgroundColor: '#fff' },
  itemText: { flex: 1, color: 'rgba(255,255,255,0.85)', fontSize: 14, fontWeight: '600' },
  badge: { minWidth: 20, height: 20, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  badgeText: { color: '#fff', fontSize: 11, fontWeight: '800' },
  demo: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(183,121,31,0.18)', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, marginBottom: 10 },
  demoText: { color: '#F5D08A', fontSize: 12, fontWeight: '700' },
  user: { flexDirection: 'row', alignItems: 'center', gap: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(255,255,255,0.15)', paddingTop: 12 },
  avatar: { width: 32, height: 32, borderRadius: 16, backgroundColor: 'rgba(255,255,255,0.15)', alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#fff', fontWeight: '800' },
  userName: { color: '#fff', fontSize: 13, fontWeight: '700' },
  userSub: { color: 'rgba(255,255,255,0.55)', fontSize: 11 },
});
