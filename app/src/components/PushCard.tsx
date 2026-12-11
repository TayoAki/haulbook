// "Turn on notifications": a plain explanation first, then the phone's own prompt. Native, live sign-in only.
import { useEffect, useState } from 'react';
import { Linking, View } from 'react-native';
import { useLang } from '../lib/i18n';
import { pushStatus } from '../lib/push';
import type { PushStatus } from '../lib/pushCore';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import { Body, Button, Card, HStack, Icon, Muted } from './ui';

let dismissed = false;

export function PushCard({ body, showWhenOff = false }: { body?: string; showWhenOff?: boolean }) {
  const { session, enablePush } = useStore();
  const { t } = useLang();
  const [st, setSt] = useState<PushStatus>('unsupported');
  const [hidden, setHidden] = useState(dismissed);
  const [busy, setBusy] = useState(false);
  useEffect(() => { pushStatus().then(setSt).catch(() => {}); }, []);
  if (session?.mode !== 'live' || hidden) return null;
  if (st === 'denied' && showWhenOff) {
    return (
      <Card style={{ gap: 8 }}>
        <Body style={{ fontWeight: '700' }}>{t('Notifications are off')}</Body>
        <Muted>{t('Turn them on in your phone settings to hear about new loads.')}</Muted>
        <Button small variant="secondary" title={t('Open settings')} onPress={() => Linking.openSettings()} style={{ alignSelf: 'flex-start' }} />
      </Card>
    );
  }
  if (st !== 'undetermined') return null;
  return (
    <Card style={{ backgroundColor: colors.accentSoft, borderColor: colors.accentSoft, gap: 10 }}>
      <HStack gap={10}>
        <Icon name="notifications-outline" size={22} color={colors.accent} />
        <View style={{ flex: 1 }}>
          <Body style={{ fontWeight: '800' }}>{t('Turn on notifications')}</Body>
          <Muted>{body ?? t('Get a message when the office assigns a load, changes one, or needs paperwork. No pay amounts are shown.')}</Muted>
        </View>
      </HStack>
      <HStack gap={8}>
        <Button small title={t('Turn on')} loading={busy} onPress={async () => { setBusy(true); setSt(await enablePush()); setBusy(false); }} />
        <Button small variant="ghost" title={t('Not now')} onPress={() => { dismissed = true; setHidden(true); }} />
      </HStack>
    </Card>
  );
}
