// QuickBooks in Settings and Billing: the connect row, the lost-connection banner and the account / item choice.
import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { View } from 'react-native';
import { getApi } from '../api';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import type { QuickBooksMapping, Settings } from '../types';
import { Banner, Button, Chips, Field, Muted, Pill, Row, Toggle } from './ui';

const day = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

/** Opens Intuit's approval page, then refreshes. */
export function useQuickBooksConnect() {
  const { refresh } = useStore();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function connect(startFresh = false) {
    setBusy(true);
    setError(null);
    try {
      const url = await getApi().quickBooksConnectUrl({ startFresh });
      await WebBrowser.openBrowserAsync(url);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open QuickBooks');
    } finally {
      setBusy(false);
    }
  }
  return { connect, busy, error };
}

/** Red when the connection broke, amber when QuickBooks will soon ask for a reconnect. Nothing otherwise. */
export function QuickBooksBanner({ s }: { s: Settings }) {
  const { connect, busy, error } = useQuickBooksConnect();
  const i = s.integrations;
  if (error) return <Banner tone="red" title={error} />;
  if (i.quickbooksStatus === 'needs_reconnect')
    return <Banner tone="red" title="Reconnect QuickBooks" body="The connection was lost. Invoices wait and sync when you reconnect." action={busy ? 'Opening…' : 'Reconnect'} onAction={() => connect()} />;
  if (i.quickbooks && i.quickbooksReconnectBy)
    return <Banner tone="amber" title={`Reconnect QuickBooks before ${day(i.quickbooksReconnectBy)}`} body="QuickBooks asks every connected app to sign in again from time to time." action={busy ? 'Opening…' : 'Reconnect'} onAction={() => connect()} />;
  return null;
}

/** The QuickBooks rows inside Settings → Connections. */
export function QuickBooksRows({ s, live, wide }: { s: Settings; live: boolean; wide: boolean }) {
  const { updateSettings, refresh } = useStore();
  const { connect, busy, error } = useQuickBooksConnect();
  const [mapping, setMapping] = useState<QuickBooksMapping | null>(null);
  const [mapOpen, setMapOpen] = useState(false);
  const [prefix, setPrefix] = useState(s.quickbooksNumberPrefix ?? '');
  const [note, setNote] = useState<{ tone: 'green' | 'red'; text: string } | null>(null);
  const [confirmFresh, setConfirmFresh] = useState(false);
  const i = s.integrations;
  const status = i.quickbooksStatus ?? null;

  async function act(fn: () => Promise<unknown>, ok?: string) {
    setNote(null);
    try {
      await fn();
      if (ok) setNote({ tone: 'green', text: ok });
    } catch (e) {
      setNote({ tone: 'red', text: e instanceof Error ? e.message : 'Something went wrong' });
    }
  }
  const openMapping = () => act(async () => { setMapOpen(true); setMapping(await getApi().quickBooksMapping()); });
  const choose = (c: { incomeAccountId?: string | null; itemId?: string | null }) => act(async () => setMapping(await getApi().setQuickBooksMapping(c)), 'Saved. The next invoice uses it.');

  const sub = status === 'connected' ? `Connected to ${i.quickbooksCompany || 'your QuickBooks company'}`
    : status === 'needs_reconnect' ? 'Connection lost. Invoices wait until you reconnect.'
    : i.quickbooksComingSoon ? 'Coming soon. Invoicing, packets and factoring work without it.'
    : !i.quickbooksAvailable ? (i.quickbooksSetupNote ?? 'Not set up on the server yet')
    : 'Optional. Invoicing works without it';
  const right = status === 'connected' ? <Pill label="Connected" tone="green" />
    : i.quickbooksComingSoon ? <Pill label="Coming soon" tone="neutral" />
    : <Button small variant="secondary" title={status === 'needs_reconnect' ? 'Reconnect' : 'Connect'} loading={busy} disabled={!live || !i.quickbooksAvailable} onPress={() => connect()} />;

  const itemName = mapping?.items.find((x) => x.id === mapping.itemId)?.name;
  const accountName = mapping?.accounts.find((x) => x.id === mapping.incomeAccountId)?.name;

  return (
    <>
      <Row label="QuickBooks Online" sub={sub} icon="calculator-outline" right={right} />
      {error ? <View style={{ paddingVertical: 8 }}><Banner tone="red" title={error} /></View> : null}
      {note ? <View style={{ paddingVertical: 8 }}><Banner tone={note.tone} title={note.text} /></View> : null}
      {status === 'connected' ? (
        <>
          <Row label="Sync approved invoices automatically" sub="When you export or send a packet" icon="sync-outline" right={<Toggle value={s.quickbooksAutoSync !== false} onChange={(v) => updateSettings({ quickbooksAutoSync: v })} />} />
          <Row label="Attach the packet PDF" sub="Rate con and signed POD go on the QuickBooks invoice" icon="attach-outline" right={<Toggle value={s.quickbooksAttachPacket !== false} onChange={(v) => updateSettings({ quickbooksAttachPacket: v })} />} />
          <Row label="Income account and product" sub={mapping ? `${itemName ?? (accountName ? 'HaulBook Freight' : 'Freight')}${accountName ? ` on ${accountName}` : ''}` : 'Where freight revenue lands in QuickBooks'} icon="git-branch-outline" onPress={mapOpen ? undefined : openMapping} />
          {mapOpen && mapping ? (
            <View style={{ gap: 8, paddingVertical: 10 }}>
              <Muted>Product/service on each invoice line</Muted>
              <Chips<string> value={mapping.itemId ?? ''} onChange={(v) => choose({ itemId: v || null })} options={[{ value: '', label: 'Freight (HaulBook default)' }, ...mapping.items.map((x) => ({ value: x.id, label: x.name }))]} />
              {mapping.itemId ? null : (
                <>
                  <Muted>Income account for the default item</Muted>
                  <Chips<string> value={mapping.incomeAccountId ?? ''} onChange={(v) => choose({ incomeAccountId: v || null })} options={[{ value: '', label: 'First income account' }, ...mapping.accounts.map((x) => ({ value: x.id, label: x.name }))]} />
                </>
              )}
            </View>
          ) : null}
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10, paddingVertical: 10, alignItems: wide ? 'flex-end' : 'stretch' }}>
            <Field style={wide ? { flex: 1 } : undefined} label="Number prefix in QuickBooks" value={prefix} onChangeText={setPrefix} autoCapitalize="characters" placeholder="HB-" hint="Only if your QuickBooks already has invoices with the same numbers." />
            <Button small variant="secondary" title="Save prefix" style={{ alignSelf: 'flex-start' }} onPress={() => act(() => updateSettings({ quickbooksNumberPrefix: prefix.trim() }), 'Prefix saved.')} />
          </View>
        </>
      ) : null}
      {status && live ? (
        <>
          {status !== 'disconnected' ? (
            <Row label="Disconnect QuickBooks" sub="Stops syncing. Your invoices stay in HaulBook." icon="close-circle-outline" onPress={() => act(async () => { await getApi().disconnectQuickBooks(); await refresh(); }, 'QuickBooks is disconnected.')} />
          ) : null}
          <Row label="Start fresh with another company" sub="Connect a different QuickBooks company" icon="swap-horizontal-outline" onPress={() => setConfirmFresh(true)} />
          {confirmFresh ? (
            <View style={{ paddingVertical: 8 }}>
              <Banner tone="amber" title="Switch QuickBooks company?" body="HaulBook forgets its links to the old company. Open invoices go to the new one." action="Switch" onAction={() => { setConfirmFresh(false); connect(true); }} />
            </View>
          ) : null}
        </>
      ) : null}
      {status === 'needs_reconnect' && i.quickbooksError ? <Muted style={{ color: colors.red, paddingBottom: 8 }}>{i.quickbooksError}</Muted> : null}
    </>
  );
}
