import type { Settings as SettingsT } from '../../types';
import { BOARD_NAMES, boardUrl, fleetBoards } from '../../lib/format';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { Platform, Share, Text, View } from 'react-native';
import { getApi } from '../../api';
import { ApiError, auth } from '../../api/http';
import { DeleteCompany, NotificationSettings, SignOutEverywhere } from '../../components/AccountSettings';
import { AdminPage, Banner, Body, Button, Card, Chips, Field, H1, HStack, Muted, Pill, Row, Screen, SectionTitle, Toggle, useWide } from '../../components/ui';
import { QuickBooksBanner, QuickBooksRows } from '../../components/QuickBooks';
import { TruckMilesSettings } from '../../components/miles';
import { TrucksCard } from '../../components/truckMatch';
import { basisLabel } from '../../lib/settlements';
import { openBeside } from '../../lib/sideWindow';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import type { EmailStatus, LoadBoard, OfficeUser, SubmitMethod } from '../../types';

const BOARDS: LoadBoard[] = ['dat', 'truckstop', '123loadboard'];
import { GpsSettingsCard } from '../../components/gps';
import { Tour } from '../../components/Tour';
import { TrackingSettingsCard } from '../../components/tracking';
import { esignBolOn } from '../../lib/esignCore';
import { isTrackOffice } from '../../api/track';
import { TrackOfficeSettings } from '../../components/trackSettings';

const ZONES = [
  { value: 'America/New_York', label: 'Eastern' }, { value: 'America/Chicago', label: 'Central' }, { value: 'America/Denver', label: 'Mountain' },
  { value: 'America/Phoenix', label: 'Arizona' }, { value: 'America/Los_Angeles', label: 'Pacific' },
];

export default function Settings() {
  const { data, updateSettings, saveFactorFtp, signOut, session, refresh, rotateInboundAddress, sampleRateConDraft } = useStore();
  const [tourOpen, setTourOpen] = useState(0);
  const [mailStatus, setMailStatus] = useState<EmailStatus | null>(null);
  const [rotateAsk, setRotateAsk] = useState(false);
  const [seatConfirm, setSeatConfirm] = useState<string | null>(null);
  const wide = useWide();
  // Intuit's reconnect link opens Settings with ?quickbooks=reconnect.
  const reconnectLink = useLocalSearchParams<{ quickbooks?: string }>().quickbooks === 'reconnect';
  const s = data.settings;
  const [company, setCompany] = useState({ name: s?.companyName ?? '', mc: s?.mcNumber ?? '', address: s?.companyAddress ?? '', phone: s?.companyPhone ?? '', remit: s?.remitInstructions ?? '' });
  const [factorEmail, setFactorEmail] = useState(s?.factorEmail ?? '');
  const [factorName, setFactorName] = useState(s?.factorName ?? '');
  const [checks, setChecks] = useState({ days: String(s?.brokerChecks?.recheckDays ?? 30), url: s?.brokerChecks?.factorCreditUrl ?? '' });
  const [ftp, setFtp] = useState({ host: '', user: '', password: '', folder: '' });
  const [msg, setMsg] = useState<{ tone: 'green' | 'red'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [team, setTeam] = useState<OfficeUser[]>([]);
  const [invite, setInvite] = useState({ name: '', email: '', password: '' });
  // With email on, an added login is an invitation: the person chooses their own password from the link.
  const byInvite = !!s.integrations.email && session?.mode === 'live';
  const [inviteNote, setInviteNote] = useState<string | null>(null);
  /** Add an office login. Past the plan's included seats the server asks to confirm the extra seat charge first. */
  async function addLogin(confirmExtraSeat: boolean) {
    try {
      const added = await getApi().addOfficeUser({ ...invite, confirmExtraSeat });
      setSeatConfirm(null);
      if (added.warning) setInviteNote(added.warning);
    } catch (e) {
      if (e instanceof ApiError && e.data?.confirm) {
        setSeatConfirm(e.message);
        throw new Error('Confirm the extra office seat below.');
      }
      throw e;
    }
    setInvite({ name: '', email: '', password: '' });
    setTeam(await getApi().officeUsers());
  }
  useEffect(() => { getApi().officeUsers().then(setTeam).catch(() => {}); }, [session?.token]);
  useEffect(() => { if (session?.mode === 'live') getApi().emailStatus().then(setMailStatus).catch(() => {}); }, [session?.token]);
  useEffect(() => {
    if (s) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- fills the form when the settings arrive
      setCompany({ name: s.companyName, mc: s.mcNumber, address: s.companyAddress ?? '', phone: s.companyPhone ?? '', remit: s.remitInstructions ?? '' });
      setFactorEmail(s.factorEmail);
      setFactorName(s.factorName ?? '');
      setChecks({ days: String(s.brokerChecks?.recheckDays ?? 30), url: s.brokerChecks?.factorCreditUrl ?? '' });
    }
  }, [s?.companyName, s?.mcNumber, s?.companyAddress, s?.companyPhone, s?.remitInstructions, s?.factorEmail, s?.factorName, s?.brokerChecks?.recheckDays, s?.brokerChecks?.factorCreditUrl]);
  if (!s) return null;
  // Track plan: tracking-only settings.
  if (isTrackOffice(data.plan)) return <TrackOfficeSettings />;
  const live = session?.mode === 'live';

  async function run(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    setMsg(null);
    try {
      await fn();
      setMsg({ tone: 'green', text: ok });
    } catch (e) {
      setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Something went wrong' });
    } finally {
      setBusy(null);
    }
  }

  // Drivers who can still be put on loads. Their pay rules are set from here.
  const payDrivers = data.drivers.filter((d) => d.active !== false);

  const body = (
    <View style={{ gap: 12 }}>
      {s.integrations.quickbooksStatus === 'needs_reconnect' || s.integrations.quickbooksReconnectBy ? <QuickBooksBanner s={s} /> : reconnectLink && !s.integrations.quickbooks && s.integrations.quickbooksAvailable ? (
        <Banner tone="amber" title="Reconnect QuickBooks" body="Tap Connect next to QuickBooks Online below." />
      ) : null}
      {msg ? <Banner tone={msg.tone} icon={msg.tone === 'green' ? 'checkmark-circle' : 'alert-circle'} title={msg.text} /> : null}

      {data.plan ? (
        <Card style={{ gap: 8 }}>
          <Row
            label={`${data.plan.name} plan`}
            sub={data.plan.status === 'trialing' && data.plan.trialEndsAt
              ? `Free trial until ${new Date(data.plan.trialEndsAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`
              : data.plan.status === 'comped' ? 'Complimentary during the pilot'
              : `${data.plan.usage.loadsPerMonth}${data.plan.limits.loadsPerMonth.included === null ? '' : ` of ${data.plan.limits.loadsPerMonth.included}`} loads this month`}
            icon="ribbon-outline"
            right={<Button small variant="secondary" title="Plan and billing" onPress={() => router.push('/plan')} />}
          />
        </Card>
      ) : null}

      <SectionTitle title="Company" />
      <Card style={{ gap: 10 }}>
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
          <Field style={wide ? { flex: 2 } : undefined} label="Carrier name (on invoices)" value={company.name} onChangeText={(v) => setCompany({ ...company, name: v })} />
          <Field style={wide ? { flex: 1 } : undefined} label="MC number" value={company.mc} onChangeText={(v) => setCompany({ ...company, mc: v })} />
        </View>
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
          <Field style={wide ? { flex: 2 } : undefined} label="Mailing address (on invoices)" value={company.address} onChangeText={(v) => setCompany({ ...company, address: v })} multiline placeholder={'4120 Commerce St\nDallas, TX 75226'} />
          <Field style={wide ? { flex: 1 } : undefined} label="Billing phone" value={company.phone} onChangeText={(v) => setCompany({ ...company, phone: v })} keyboardType="phone-pad" placeholder="(214) 555-0100" />
        </View>
        {s.billingMode === 'direct' || data.brokers.some((b) => b.billDirect) ? (
          <Field label="How brokers pay you (on invoices)" value={company.remit} onChangeText={(v) => setCompany({ ...company, remit: v })} multiline
            placeholder={'ACH: First National Bank, routing 111000025, account ending 4321\nChecks: mail to the address above'} hint="Printed under How to pay on every invoice you email to a broker." />
        ) : null}
        <Button small variant="secondary" title="Save company" style={{ alignSelf: 'flex-start' }} loading={busy === 'co'}
          onPress={() => run('co', () => updateSettings({ companyName: company.name, mcNumber: company.mc, companyAddress: company.address.trim(), companyPhone: company.phone.trim(), remitInstructions: company.remit.trim() }), 'Company saved.')} />
      </Card>

      <SectionTitle title="Invoicing" />
      <Card style={{ paddingVertical: 0 }}>
        <Row label="Extra charge rates" sub="Detention, layover, stops, fuel, early/late — and who pays" icon="pricetags-outline" onPress={() => router.push('/rates')} />
        <Row label="Review before sending" sub="Tick each packet before it goes to the factor" icon="eye-outline" right={<Toggle value={s.requireApproval} onChange={(v) => updateSettings({ requireApproval: v })} />} />
        <Row
          label="Share days-to-pay with other fleets"
          sub={s.shareDaysToPay?.on
            ? `On since ${new Date(s.shareDaysToPay.at).toLocaleDateString()}. Only totals leave HaulBook: never your name, amounts or invoices. You see other fleets' figures for your brokers.`
            : 'Off. Turn on to see how fast brokers paid other fleets. Only totals are shared, never your name, amounts or invoices.'}
          icon="people-outline"
          right={<Toggle value={!!s.shareDaysToPay?.on} onChange={(v) => run('share', async () => { await getApi().setShareDaysToPay(v); await refresh(); }, v ? 'Sharing is on.' : 'Sharing is off. Your history leaves the network figure now.')} />}
        />
        <Row label="E-signed POD" sub="The receiver can sign on the driver's phone. Ask your factor and brokers first; mark brokers that need paper on the Brokers page." icon="create-outline" right={<Toggle value={!!s.esignPod} onChange={(v) => updateSettings({ esignPod: v })} />} />
        <Row label="E-signed BOL at pickup" sub={typeof s.esignBol === 'boolean' ? "The shipper can sign the bill of lading on the driver's phone. Set on its own." : 'Follows E-signed POD until you change it here.'} icon="cube-outline" right={<Toggle value={esignBolOn(s)} onChange={(v) => updateSettings({ esignBol: v })} />} last />
      </Card>

      <SectionTitle title="Connections" />
      {/* Mobbin MD §9 (Mintlify "Enabled / Available", Dropbox Dash "My apps (4)"): what's connected first, then the rest grouped by job. */}
      <Card style={{ gap: 8 }}>
        <HStack gap={6} style={{ flexWrap: 'wrap' }}>
          <Body style={{ fontWeight: '700' }}>Connected</Body>
          {connectedNames(s).length ? connectedNames(s).map((n) => <Pill key={n} label={n} tone="green" icon="checkmark-circle" />) : <Muted>Nothing yet</Muted>}
        </HStack>
        <Muted>Everything below is optional. Grouped by what it helps with.</Muted>
      </Card>
      <Card style={{ paddingVertical: 0 }}>
        <GroupLabel text="Location and hours" />
        <Row
          label="ELD (Samsara, Motive, Geotab)"
          sub={s.integrations.eld?.connected.length ? `Connected: ${s.integrations.eld.connected.map((p) => p[0].toUpperCase() + p.slice(1)).join(', ')}. Truck location, detention times, hours and IFTA miles` : 'Optional. Truck location, detention times, hours left and IFTA miles'}
          icon="hardware-chip-outline"
          onPress={() => router.push('/eld')}
        />
        {/* No heading over nothing: QuickBooks is the only thing under Accounting. */}
        {s.integrations.quickbooksComingSoon && !s.integrations.quickbooks ? null : <><GroupLabel text="Accounting" /><QuickBooksRows s={s} live={live} wide={wide} /></>}
        <GroupLabel text="Fuel and routing" />
        <Row label="Fuel cards" sub="Link cards to drivers, import statements, fuel off owner-operator pay" icon="card-outline" onPress={() => router.push('/fuel-cards')} />
        <Row label="Routes" sub="Daily multi-drop routes, stop order, fuel and toll costs" icon="git-network-outline" onPress={() => router.push('/routes')} />
 <GroupLabel text="Paperwork" />
        <Row label="AI document reading" sub="Rate confirmation fill-in and POD checks" icon="sparkles-outline" right={<Pill label={s.integrations.ai ? 'On' : 'Off'} tone={s.integrations.ai ? 'green' : 'neutral'} />} />
        <GroupLabel text="Load boards" />
        {BOARDS.map((b) => {
          const used = fleetBoards(s).includes(b);
          return (
            <Row
              key={b}
              label={`${BOARD_NAMES[b]} load board`}
              sub={used ? 'Shown in Book a load. Book on the board, then add the load here' : 'Not used'}
              icon="cloud-download-outline"
              right={
                <HStack gap={10}>
                  {wide ? <Button small variant="ghost" title="Open" icon="open-outline" onPress={() => openBeside(boardUrl(s, b), b)} /> : null}
                  <Toggle value={used} onChange={(v) => run(`board-${b}`, () => updateSettings({ loadBoards: v ? [...fleetBoards(s), b] : fleetBoards(s).filter((x) => x !== b) }), v ? `${BOARD_NAMES[b]} added to Book a load.` : `${BOARD_NAMES[b]} hidden from Book a load.`)} />
                </HStack>
              }
            />
          );
        })}
        <GroupLabel text="Reports and tax" />
        <Row label="End-of-day email" sub="Delivered, missing paperwork, invoices sent" icon="mail-unread-outline" onPress={() => router.push('/eod')} />
        <Row label="IFTA fuel tax" sub={s.ifta ? 'Drivers scan fuel receipts. Quarterly worksheet, gaps and audit pack. You file with your base state.' : 'Off. Turn on to collect fuel receipts and build the quarterly worksheet.'} icon="calculator-outline"
          right={<Toggle value={!!s.ifta} onChange={(v) => updateSettings({ ifta: v })} />} />
        {s.ifta ? <Row label="IFTA report" sub="Worksheet, fuel inbox, trip sheets, rates" icon="document-text-outline" onPress={() => router.push('/ifta')} last /> : null}
      </Card>

      {/* How each driver is paid. Booking a load fills the driver's pay from this, so nobody types it per load. */}
      <SectionTitle title="Driver pay" />
      <Card style={{ paddingVertical: 0 }}>
        {payDrivers.length ? payDrivers.map((d) => (
          <Row key={d.id} label={d.name} sub={d.payBasis ? basisLabel(d.payBasis) : 'No pay rule yet. Pay is typed on each load.'} icon="person-outline"
            right={<Button small variant={d.payBasis ? 'ghost' : 'secondary'} title={d.payBasis ? 'Change' : 'Set pay'} onPress={() => router.push(`/driver-pay/${d.id}`)} />} />
        )) : (
          <Row label="No drivers yet" sub="Add a driver, then choose how they are paid" icon="person-add-outline" onPress={() => router.push('/drivers')} />
        )}
        {s.settlements?.enabled !== false ? <Row label="Pay statements" sub="Weekly statements, the pay week and the POD rule" icon="receipt-outline" onPress={() => router.push('/settlements')} last /> : null}
      </Card>
      <Muted>Pay a driver per mile, a percent of the load (a split), or a flat amount per load. Deductions and escrow are set there too.</Muted>

      <SectionTitle title="Documents and templates" />
      <Card style={{ paddingVertical: 0 }}>
        <Row label="Templates" sub="Your own invoice, driver statement and packet cover (Word files, HaulBook Docs)" icon="color-palette-outline" onPress={() => router.push('/templates')} />
        <Row label="Company documents" sub="Letters, agreements, carrier packet and forms" icon="folder-open-outline" onPress={() => router.push(wide ? '/documents' : '/company-documents')} last={!wide} />
        {wide ? <Row label="HaulBook Docs and HaulBook PDF" sub="Open a file from this computer in the editors" icon="create-outline" right={<HStack gap={6}><Button small variant="ghost" title="Docs" onPress={() => router.push('/editor/docs')} /><Button small variant="ghost" title="PDF" onPress={() => router.push('/editor/pdf')} /></HStack>} last /> : null}
      </Card>

      <SectionTitle title="GPS arrival times" />
      <GpsSettingsCard s={s} save={updateSettings} />
      <TrackingSettingsCard s={s} save={updateSettings} />
      <Card style={{ paddingVertical: 0 }}>
        <Row label="Share location while on duty" icon="phone-portrait-outline"
          sub="Trucks without an ELD show on the Map from the driver's phone, only while the driver is on duty. Drivers need the HaulBook phone app for this."
          right={<Toggle label="Share location while on duty" value={!!s.shareOnDuty} onChange={(v) => run('duty', () => updateSettings({ shareOnDuty: v }), v ? 'Drivers can go on duty in the app now.' : 'Phone location sharing is off. Every driver went off duty.')} />} last />
      </Card>

      <SectionTitle title="Truck miles" />
      <TruckMilesSettings settings={s} wide={wide} save={updateSettings} />
      {session?.mode === 'live' ? <TrucksCard wide={wide} /> : null}

      <SectionTitle title="How you get paid" />
      <Card style={{ gap: 10 }}>
        <Chips<'factor' | 'direct'>
          value={s.billingMode ?? 'factor'}
          onChange={(v) => run('mode', () => updateSettings({ billingMode: v }), v === 'direct' ? 'Invoices will be emailed to each broker.' : 'Packets will go to your factoring company.')}
          options={[{ value: 'factor', label: 'Factoring company', icon: 'business-outline' }, { value: 'direct', label: 'Bill brokers directly', icon: 'mail-outline' }]}
        />
        {s.billingMode === 'direct' ? (
          <Muted>Each invoice packet is emailed to the broker's billing email (set it on the Brokers page). Payments are tracked here; mark short pays with the amount received.</Muted>
        ) : null}
        <Muted>End-of-day report time zone</Muted>
        <Chips<string> value={s.timeZone ?? 'America/Chicago'} onChange={(v) => run('tz', () => updateSettings({ timeZone: v }), 'Time zone saved.')} options={ZONES} />
      </Card>

      {s.billingMode === 'direct' ? null : <SectionTitle title="Factoring" />}
      {s.billingMode === 'direct' ? null : <Card style={{ gap: 12 }}>
        <Muted>Factoring company</Muted>
        <Chips<string>
          value={COMMON_FACTORS.includes(s.factorName ?? '') ? s.factorName! : s.factorName?.trim() ? 'other' : ''}
          onChange={(v) => {
            if (v === 'other' || !v) { setFactorName(COMMON_FACTORS.includes(factorName) ? '' : factorName); return; }
            setFactorName(v);
            run('fn', () => updateSettings({ factorName: v }), `${v} saved as your factoring company.`);
          }}
          options={[...COMMON_FACTORS.map((f) => ({ value: f, label: f })), { value: 'other', label: 'Another factor' }]}
        />
        <Field label="Factoring company name" value={factorName} onChangeText={setFactorName} placeholder="e.g. Apex Capital, RTS Pro, Triumph"
          hint={'Printed as "Remit to" on every invoice. Packets can\'t go to a factor until it\'s set.'} flagged={!s.factorName?.trim()} />
        <Button small variant="secondary" title="Save factoring company" style={{ alignSelf: 'flex-start' }} loading={busy === 'fn'} disabled={!factorName.trim() || factorName.trim() === (s.factorName ?? '')}
          onPress={() => run('fn', () => updateSettings({ factorName: factorName.trim() }), 'Factoring company saved.')} />
        <Muted>How packets reach them</Muted>
        <Chips<SubmitMethod>
          value={s.factorMethod}
          onChange={(v) => run('method', () => updateSettings({ factorMethod: v }), v === 'export' ? 'You will export packets and upload them in the factor portal.' : v === 'ftp' ? 'Packets will go by FTP.' : 'Packets will go by email.')}
          options={[
            { value: 'export', label: 'Export & upload', icon: 'download-outline' },
            { value: 'email', label: 'Email', icon: 'mail-outline' },
            { value: 'ftp', label: 'FTP', icon: 'server-outline' },
          ]}
        />
        {s.factorMethod === 'export' ? (
          <Muted>
            HaulBook builds one PDF for the batch (invoice, rate con and signed POD for each load) plus a CSV schedule. Upload them in {s.factorName || 'your factor'}'s portal, then record the schedule number in Billing. Use FTP only once {s.factorName || 'your factor'} has set up a transfer for your MC number.
          </Muted>
        ) : s.factorMethod === 'email' ? (
          <>
            <Field label="Factor's submission email" value={factorEmail} onChangeText={setFactorEmail} autoCapitalize="none" keyboardType="email-address" placeholder="schedules@yourfactor.com" />
            <Button small variant="secondary" title="Save email" style={{ alignSelf: 'flex-start' }} loading={busy === 'fe'} onPress={() => run('fe', () => updateSettings({ factorEmail }), 'Factor email saved.')} />
            {live && s.integrations.email === false ? <Muted style={{ color: colors.amber }}>Sending email isn't turned on yet. Export the packets instead, or contact HaulBook support.</Muted> : null}
          </>
        ) : (
          <>
            <Muted>Only if {s.factorName || 'your factor'} has set up a file transfer for your MC number. They give you the host, user, password and folder, and confirm how they acknowledge a batch.</Muted>
            {s.integrations.factorFtp ? <Pill label="FTP login saved" tone="green" icon="checkmark" /> : null}
            <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
              <Field style={wide ? { flex: 2 } : undefined} label="Host" value={ftp.host} onChangeText={(v) => setFtp({ ...ftp, host: v })} autoCapitalize="none" placeholder="ftp.example.com" />
              <Field style={wide ? { flex: 1 } : undefined} label="Folder" value={ftp.folder} onChangeText={(v) => setFtp({ ...ftp, folder: v })} autoCapitalize="none" placeholder="optional" />
            </View>
            <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
              <Field style={wide ? { flex: 1 } : undefined} label="User" value={ftp.user} onChangeText={(v) => setFtp({ ...ftp, user: v })} autoCapitalize="none" />
              <Field style={wide ? { flex: 1 } : undefined} label="Password" value={ftp.password} onChangeText={(v) => setFtp({ ...ftp, password: v })} secureTextEntry />
            </View>
            <Button small variant="secondary" title="Save FTP login" style={{ alignSelf: 'flex-start' }} loading={busy === 'ftp'} disabled={!ftp.host || !ftp.user || !ftp.password}
              onPress={() => run('ftp', async () => { await saveFactorFtp(ftp); setFtp({ host: '', user: '', password: '', folder: '' }); }, 'FTP login saved. The password is stored on the server and never shown again.')} />
          </>
        )}
      </Card>}

      <SectionTitle title="Email" />
      <Card style={{ gap: 8 }}>
        <HStack style={{ justifyContent: 'space-between' }}>
          <Body style={{ fontWeight: '700', flex: 1 }}>{mailStatus?.title ?? (s.integrations.email ? 'Email is on' : 'Email is off')}</Body>
          <Pill label={mailStatus?.state === 'working' ? 'Working' : mailStatus?.state === 'ready' ? 'Ready' : mailStatus?.state === 'warning' ? 'Check' : mailStatus?.state === 'setup' ? 'Set up' : s.integrations.email ? 'On' : 'Off'}
            tone={mailStatus?.state === 'working' || mailStatus?.state === 'ready' ? 'green' : mailStatus?.state === 'warning' ? 'red' : mailStatus?.state === 'setup' ? 'amber' : s.integrations.email ? 'green' : 'neutral'} />
        </HStack>
        <Muted>{mailStatus?.detail ?? (live ? 'Invoices, password resets and the end-of-day email.' : 'Email needs the live server.')}</Muted>
        {mailStatus?.from ? <Muted>Sent from {mailStatus.from} as "{s.companyName} via HaulBook". Replies go to {s.officeEmails?.length ? s.officeEmails.join(', ') : 'the office user who sent it'}.</Muted> : null}
      </Card>

      {s.inboundEmail ? <SectionTitle title="Rate cons by email" /> : null}
      {s.inboundEmail ? (
        <Card style={{ gap: 10 }}>
          <Muted>Forward rate con emails to this address. HaulBook reads the PDF and puts a draft load on Today for you to check and book.</Muted>
          <Text selectable style={{ fontSize: 15, fontWeight: '700', color: colors.ink }}>{s.inboundEmail.address}</Text>
          {s.inboundEmail.sample ? (
            <>
              <Muted>Demo address: mail sent to it is not received. Try a sample emailed rate con instead.</Muted>
              <Button small variant="secondary" title="Send me a sample rate con" icon="mail-outline" style={{ alignSelf: 'flex-start' }} loading={busy === 'sample'}
                onPress={() => run('sample', sampleRateConDraft, 'A sample rate con is waiting on Today.')} />
            </>
          ) : (
            <>
              <HStack gap={8} style={{ flexWrap: 'wrap' }}>
                <Button small variant="secondary" title={Platform.OS === 'web' ? 'Copy' : 'Share'} icon="copy-outline"
                  onPress={() => run('copy', () => (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard.writeText(s.inboundEmail!.address) : Share.share({ message: s.inboundEmail!.address })), Platform.OS === 'web' ? 'Address copied.' : 'Shared.')} />
                <Button small variant="secondary" title="New address" icon="refresh-outline" onPress={() => setRotateAsk(true)} />
              </HStack>
              {rotateAsk ? (
                <Banner tone="amber" title="Make a new address?" body="The old one stops working at once. Update your Gmail or Outlook forwarding after." action="Make new"
                  onAction={() => { setRotateAsk(false); run('rot', rotateInboundAddress, 'New address made. Update your forwarding.'); }} />
              ) : null}
              {s.inboundEmail.retired.length ? <Muted>Retired: {s.inboundEmail.retired.map((r) => r.address).join(', ')}</Muted> : null}
              {!s.inboundEmail.enabled ? <Muted style={{ color: colors.amber }}>Receiving rate con emails isn't turned on yet.</Muted> : null}
              <Body style={{ fontWeight: '700' }}>Gmail</Body>
              <Muted>Settings → Forwarding and POP/IMAP → Add a forwarding address → paste the address. A "Confirm Gmail forwarding" card shows up on Today: open its link. Then make a filter (for example, from your brokers, has attachment) → Forward it to this address.</Muted>
              <Body style={{ fontWeight: '700' }}>Outlook</Body>
              <Muted>Settings → Mail → Rules → Add new rule → Forward to this address. Microsoft 365 often blocks forwarding outside your company; your admin may need to allow it. You can always forward by hand.</Muted>
            </>
          )}
        </Card>
      ) : null}

      {s.driverEmail ? <SectionTitle title="Driver paperwork by email" /> : null}
      {s.driverEmail ? (
        <Card style={{ gap: 10 }}>
          <Muted>Drivers who email photos of their paperwork can keep doing it. Mail sent to this address from an email on a driver's record is filed on their load (POD, BOL, lumper, scale, fuel), checked like an app scan, and the driver gets a short reply.</Muted>
          {s.driverEmail.address ? <Text selectable style={{ fontSize: 15, fontWeight: '700', color: colors.ink }}>{s.driverEmail.address}</Text> : null}
          {s.driverEmail.address && !s.inboundEmail?.sample ? (
            <Button small variant="secondary" title={Platform.OS === 'web' ? 'Copy address' : 'Share address'} icon="copy-outline" style={{ alignSelf: 'flex-start' }}
              onPress={() => run('dcopy', () => (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard.writeText(s.driverEmail!.address!) : Share.share({ message: s.driverEmail!.address! })), Platform.OS === 'web' ? 'Address copied. Send it to your drivers.' : 'Shared.')} />
          ) : null}
          <View>
            <Row label="Driver paperwork by email" sub={s.driverEmail.enabled ? "On: mail from a driver's email is filed on their load." : 'Off: mail from drivers is treated like any other email (rate cons).'} icon="mail-open-outline"
              right={<Toggle value={s.driverEmail.enabled} onChange={(v) => updateSettings({ driverEmail: { ...s.driverEmail!, enabled: v } })} />} />
            <Row label="Also email requests to drivers" sub={s.driverEmail.alsoEmailRequests ? 'Paperwork and rescan requests go by email to every driver with an email, as well as by push.' : 'Off: only drivers without push notifications get requests by email.'} icon="paper-plane-outline"
              right={<Toggle value={s.driverEmail.alsoEmailRequests} onChange={(v) => updateSettings({ driverEmail: { ...s.driverEmail!, alsoEmailRequests: v } })} />} />
            <Row label="Email drivers their new loads" sub={s.driverEmail.newLoads !== false ? 'On: when you put a driver on a load, they get an email with the pickup and delivery details. No rate or pay is in it.' : 'Off: drivers only see new loads in the app.'} icon="mail-outline"
              right={<Toggle value={s.driverEmail.newLoads !== false} onChange={(v) => updateSettings({ driverEmail: { ...s.driverEmail!, newLoads: v } })} />} last />
          </View>
          <Muted>Add each driver's email on the Drivers page. Replies are in English or Spanish, set per driver.</Muted>
          {!s.driverEmail.available ? <Muted style={{ color: colors.amber }}>Driver email isn't turned on yet, so nothing is filed or sent.</Muted> : null}
          {wide ? null : <Button small variant="ghost" title="Drivers" icon="people-outline" style={{ alignSelf: 'flex-start' }} onPress={() => router.push('/drivers')} />}
        </Card>
      ) : null}

      <SectionTitle title="Broker checks" />
      <Card style={{ gap: 10 }}>
        <Row label="Credit nudge in Book a load" sub="When credit is unknown, declined or old. Never blocks a booking." icon="card-outline" right={<Toggle value={!!s.brokerChecks?.creditNudge} onChange={(v) => updateSettings({ brokerChecks: { ...s.brokerChecks!, creditNudge: v } })} />} last />
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
          <Field style={wide ? { flex: 1 } : undefined} label="Recheck credit after" suffix="days" value={checks.days} onChangeText={(v) => setChecks({ ...checks, days: v })} keyboardType="number-pad" />
          <Field style={wide ? { flex: 3 } : undefined} label={`${s.factorName || 'Factor'} credit check link`} value={checks.url} onChangeText={(v) => setChecks({ ...checks, url: v })} autoCapitalize="none" placeholder="https://" />
        </View>
        <Button small variant="secondary" title="Save broker checks" style={{ alignSelf: 'flex-start' }} loading={busy === 'bc'}
          onPress={() => run('bc', () => updateSettings({ brokerChecks: { ...s.brokerChecks!, recheckDays: Number(checks.days) || 30, factorCreditUrl: checks.url.trim() } }), 'Broker checks saved.')} />
        <Muted>{s.integrations.fmcsa ? 'FMCSA authority is checked when you add a broker, when a rate con is read, and weekly for brokers with open loads.' : 'FMCSA authority checks aren\'t turned on yet. Check new brokers on the FMCSA website meanwhile.'}</Muted>
      </Card>

      <SectionTitle title="Office team" />
      <Card style={{ gap: 10 }}>
        {team.map((u) => (
          <HStack key={u.id} style={{ justifyContent: 'space-between' }}>
            <View style={{ flex: 1 }}>
              <Body style={{ fontWeight: '600', opacity: u.active ? 1 : 0.5 }}>{u.name}</Body>
              <Muted>{u.email}{u.pending ? ' · invited, has not chosen a password yet' : ''}</Muted>
            </View>
            {live && u.pending && u.active ? (
              <Button small variant="ghost" title="Send again" onPress={() => run('u', async () => { await getApi().inviteOfficeUser(u.id); }, `Invitation sent to ${u.email} again.`)} />
            ) : null}
            {live && team.length > 1 ? (
              <Toggle value={u.active} onChange={(v) => run('u', async () => { await getApi().updateOfficeUser(u.id, { active: v }); setTeam(await getApi().officeUsers()); }, v ? `${u.name} can sign in.` : `${u.name} can no longer sign in.`)} />
            ) : null}
          </HStack>
        ))}
        <Muted>Give a bookkeeper or second dispatcher their own login instead of sharing yours.</Muted>
        <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10 }}>
          <Field style={wide ? { flex: 1 } : undefined} label="Name" value={invite.name} onChangeText={(v) => setInvite({ ...invite, name: v })} />
          <Field style={wide ? { flex: 1 } : undefined} label="Email" value={invite.email} onChangeText={(v) => setInvite({ ...invite, email: v })} autoCapitalize="none" keyboardType="email-address" />
          {byInvite ? null : (
            <Field style={wide ? { flex: 1 } : undefined} label="Temporary password" value={invite.password} onChangeText={(v) => setInvite({ ...invite, password: v })} secureTextEntry hint="8+ characters. Share it with them directly." />
          )}
        </View>
        {byInvite ? <Muted>They get an email with a link to choose their own password. You never see it.</Muted> : null}
        <Button small variant="secondary" title={byInvite ? 'Send invitation' : 'Add office login'} style={{ alignSelf: 'flex-start' }} loading={busy === 'inv'}
          disabled={!invite.name || !invite.email.includes('@') || (!byInvite && invite.password.length < 8)}
          onPress={() => { const to = invite.email; setInviteNote(null); run('inv', () => addLogin(false), byInvite ? `Invitation sent to ${to}.` : 'Office login added.'); }} />
        {inviteNote ? <Banner tone="amber" title={inviteNote} /> : null}
        {seatConfirm ? (
          <Banner tone="amber" title={seatConfirm} body="Your plan's included office seats are all in use." action="Add it" onAction={() => run('inv', () => addLogin(true), byInvite ? 'Invitation sent.' : 'Office login added.')} />
        ) : null}
      </Card>

      {!wide ? (
        <>
          <SectionTitle title="Team" />
          <Card style={{ paddingVertical: 0 }}>
            <Row label="Drivers" sub={`${data.drivers.length} drivers`} icon="people-outline" onPress={() => router.push('/drivers')} />
            <Row label="Brokers" sub={`${data.brokers.length} brokers`} icon="business-outline" onPress={() => router.push('/brokers')} />
            <Row label="Documents" sub="Letters, agreements, carrier packet" icon="folder-open-outline" onPress={() => router.push('/company-documents')} />
            <Row label="Reports" sub="Finished loads by driver, with their paperwork" icon="archive-outline" onPress={() => router.push('/reports')} last />
          </Card>
        </>
      ) : null}

      <NotificationSettings />

      <SectionTitle title="Account" />
      <Card style={{ paddingVertical: 0 }}>
        <Row label={session?.name ?? 'Office'} sub={live ? 'Signed in to the HaulBook server' : 'Offline demo'} icon="person-circle-outline" />
        {session?.demo && live ? (
          <Row label="Reset the demo" sub="Puts the demo company back to its starting data" icon="refresh-outline" onPress={() => run('reset', async () => { await auth.resetDemo(); await refresh(); }, 'Demo data reset.')} />
        ) : null}
        <Row label="Feedback you've sent" sub="What you asked for and where it stands" icon="chatbubble-ellipses-outline" onPress={() => router.push('/feedback')} />
        <Row label="Show the tour again" sub="A one-minute walk through the main screens" icon="compass-outline" onPress={() => setTourOpen((n) => n + 1)} />
        {tourOpen ? <Tour key={tourOpen} force /> : null}
        <Row label="Sign out" icon="log-out-outline" onPress={async () => { await signOut(); router.replace('/'); }} last />
      </Card>
      {session?.demo ? <Text style={{ color: colors.ink3, fontSize: 12 }}>The demo company is shared by everyone trying the demo.</Text> : null}
      <SignOutEverywhere />
      <DeleteCompany />
    </View>
  );

  if (wide) return <AdminPage title="Settings">{body}</AdminPage>;
  return (
    <Screen safeTop>
      <H1 style={{ marginTop: 4 }}>Settings</H1>
      <Body style={{ color: colors.ink2 }}>{s.companyName}</Body>
      {body}
    </Screen>
  );
}

/** One tap for the factors most carriers use; anyone else is typed. RTS Pro also turns on the RTS credit-check link. */
const COMMON_FACTORS = ['RTS Pro', 'Triumph', 'Apex Capital', 'OTR Solutions', 'TAFS'];

function GroupLabel({ text }: { text: string }) {
  return <Muted style={{ fontSize: 11, fontWeight: '800', letterSpacing: 0.6, textTransform: 'uppercase', paddingTop: 14, paddingBottom: 2 }}>{text}</Muted>;
}

/** Names for the "Connected" line: only things that are switched on or linked. */
function connectedNames(s: SettingsT): string[] {
  const out: string[] = [];
  for (const p of s.integrations.eld?.connected ?? []) out.push(p[0].toUpperCase() + p.slice(1));
  if (s.integrations.quickbooks) out.push('QuickBooks');
  if (s.integrations.ai) out.push('AI reading');
  for (const b of fleetBoards(s)) out.push(BOARD_NAMES[b]);
  if (s.ifta) out.push('IFTA');
  if (s.shareOnDuty) out.push('Phone location');
  return out;
}
