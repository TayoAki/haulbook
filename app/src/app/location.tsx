import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import { Banner, Body, Button, Card, H2, HStack, Icon, Muted, Screen } from '../components/ui';
import { t } from '../lib/i18n';
import { TripLocation } from '../lib/tripLocation';
import type { Level } from '../lib/tripLocationCore';
import { colors } from '../theme';

/**
 * Prominent disclosure (Google Play) and consent (App Store 5.1.5), shown in the trip flow before any location prompt.
 * Asks "while using" first, then "all the time", the order both stores require. Saying no keeps everything else working.
 */
export default function LocationConsent() {
  const [level, setLevel] = useState<Level | null>(null);
  const [busy, setBusy] = useState<'fg' | 'bg' | null>(null);
  useEffect(() => { TripLocation.status().then((s) => setLevel(s.level)); }, []);

  async function ask(want: 'while_using' | 'always') {
    setBusy(want === 'always' ? 'bg' : 'fg');
    try {
      const l = await TripLocation.ask(want);
      setLevel(l);
      if (l !== 'denied') await TripLocation.watchStops(true);
      if (l === 'always' || (want === 'while_using' && l === 'while_using')) router.back();
    } finally {
      setBusy(null);
    }
  }

  const point = (icon: 'time-outline' | 'location-outline' | 'eye-off-outline' | 'trash-outline', text: string) => (
    <HStack gap={12} style={{ alignItems: 'flex-start' }}>
      <Icon name={icon} size={20} color={colors.ink2} />
      <Body style={{ flex: 1 }}>{text}</Body>
    </HStack>
  );

  return (
    <Screen
      footer={
        level === 'unsupported' ? (
          <Button title={t('Done')} variant="dark" onPress={() => router.back()} />
        ) : level === 'while_using' ? (
          <View style={{ gap: 8 }}>
            <Button title={Platform.OS === 'android' ? t('Choose "Allow all the time"') : t('Choose "Always"')} icon="location" loading={busy === 'bg'} onPress={() => ask('always')} />
            <Button title={t('Keep tapping at each stop')} variant="ghost" onPress={() => router.back()} />
          </View>
        ) : level === 'denied' ? (
          <View style={{ gap: 8 }}>
            <Button title={t('Open phone settings')} icon="settings-outline" onPress={() => TripLocation.openSettings()} />
            <Button title={t('Not now')} variant="ghost" onPress={() => router.back()} />
          </View>
        ) : level === 'always' ? (
          <Button title={t('Done')} variant="dark" onPress={() => router.back()} />
        ) : (
          <View style={{ gap: 8 }}>
            <Button title={t('Continue')} icon="location" loading={busy === 'fg'} onPress={() => ask('while_using')} />
            <Button title={t('Not now')} variant="ghost" onPress={() => router.back()} />
          </View>
        )
      }
    >
      <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: colors.blueSoft, alignItems: 'center', justifyContent: 'center' }}>
        <Icon name="location" size={30} color={colors.blue} />
      </View>
      <H2>{t('Arrival times from your location')}</H2>
      <Card style={{ gap: 14 }}>
        <Body style={{ fontWeight: '700' }}>
          {t("HaulBook collects location data to record arrival and departure times at your pickups and deliveries, and to share your truck's location with the broker when your office turns on tracking, even when the app is closed or not in use. Only while you're on a load, or while you're on duty if your company turns on location sharing.")}
        </Body>
        {point('time-outline', t('Your check-in and check-out times become proof for detention pay.'))}
        {point('location-outline', t('Only on loads assigned to you, from pickup to delivery, or while you\'re on duty if your company turns on sharing. Never off duty.'))}
        {point('eye-off-outline', t('Your office sees your truck\'s location and your arrival and departure times at stops. A notification shows while it is on.'))}
        {point('trash-outline', t('Raw GPS points are deleted after 30 days, or the period your company sets.'))}
      </Card>
      {level === 'while_using' ? (
        <Banner tone="blue" icon="information-circle-outline" title={t('One more step for automatic times')}
          body={Platform.OS === 'android' ? t('On the next screen, pick "Allow all the time". Or keep tapping "I\'m here" and "Leaving" at each stop.') : t('Pick "Change to Always Allow". Or keep tapping "I\'m here" and "Leaving" at each stop.')} />
      ) : null}
      {level === 'denied' ? <Banner tone="amber" title={t('Location is off for HaulBook')} body={t("Everything else works. Your taps at each stop still record the time, without GPS. Turn it on in the phone's settings if you change your mind.")} /> : null}
      {level === 'always' ? <Banner tone="green" icon="checkmark-circle" title={t('Automatic arrival times are on')} body={t('HaulBook records arrival and departure at your stops while you are on a load.')} /> : null}
      {level === 'unsupported' ? <Muted>{t('Location works in the HaulBook phone app. On the web, your taps record the time only.')}</Muted> : null}
    </Screen>
  );
}
