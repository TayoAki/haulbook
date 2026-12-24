// Office: a load's documents in HaulBook PDF. Edit one (saved as a new version, the original kept), see and restore
// versions, combine several into one new document, or edit a copy of the invoice packet. E-signed PODs are locked.
import { router } from 'expo-router';
import { useState, type ReactNode } from 'react';
import { Linking, StyleSheet, View } from 'react-native';
import { getApi } from '../api';
import { DOC_LABELS } from '../lib/billing';
import { editorsApi, type DocVersions } from '../lib/editors';
import { fmtDayTime } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';
import type { Load, LoadDocument } from '../types';
import { EditorModal, type EditorFrameProps } from './EditorFrame';
import { Banner, Body, Button, Card, Checkbox, Chips, Field, HStack, Icon, Muted, Pill, Row, SectionTitle, useWide, type IconName } from './ui';

const SOURCE: Record<string, string> = { original: 'Original', edit: 'Edited', combine: 'Combined', packet: 'Edited packet', restore: 'Restored', upload: 'Uploaded' };
type SaveType = 'other' | 'bol' | 'lumper' | 'scale';

/** A list row with actions on the right (not a button itself, so its buttons stay separate controls). */
export function ItemRow({ icon, label, sub, right, last }: { icon?: IconName; label: string; sub?: string; right?: ReactNode; last?: boolean }) {
  const wide = useWide();
  return (
    <View style={{ flexDirection: wide ? 'row' : 'column', alignItems: wide ? 'center' : 'stretch', gap: 10, paddingVertical: 12, borderBottomWidth: last ? 0 : StyleSheet.hairlineWidth, borderBottomColor: colors.line }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: wide ? 1 : undefined }}>
        {icon ? <Icon name={icon} size={18} color={colors.ink2} /> : null}
        <View style={{ flex: 1 }}>
          <Body>{label}</Body>
          {sub ? <Muted style={{ marginTop: 2 }}>{sub}</Muted> : null}
        </View>
      </View>
      {right ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: wide ? 'flex-end' : 'flex-start' }}>{right}</View> : null}
    </View>
  );
}

export const docName = (d: LoadDocument) => d.title || DOC_LABELS[d.type] || d.type;
export const lockReason = (d: LoadDocument) =>
  d.esign ? `E-signed on the driver's phone. The pages and signature are locked by the signature record's hashes, so it can't be edited. Ask the driver for a new ${d.type === 'bol' ? 'BOL' : 'POD'} if something is wrong.` : null;

export function LoadEditorsCard({ load }: { load: Load }) {
  const { data, session, refresh } = useStore();
  const [editor, setEditor] = useState<Omit<EditorFrameProps, 'onClose'> | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [versions, setVersions] = useState<Record<string, DocVersions>>({});
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [saveAs, setSaveAs] = useState<SaveType>('other');
  const [title, setTitle] = useState('');
  const [msg, setMsg] = useState<{ tone: 'green' | 'red' | 'amber'; text: string; body?: string } | null>(null);
  if (session?.role !== 'office') return null;
  const live = session.mode === 'live' && !!session.token;
  const docs = data.documents.filter((d) => d.loadId === load.id && d.pages.length);
  const api = live ? editorsApi(session.token!) : null;
  const number = `#${load.loadNumber}`;
  const invoice = (data.invoices ?? []).find((i) => i.loadId === load.id);

  async function loadVersions(id: string) {
    if (!api) return;
    try {
      setVersions((v) => ({ ...v, [id]: undefined as unknown as DocVersions }));
      const r = await api.versions(id);
      setVersions((v) => ({ ...v, [id]: r }));
    } catch (e) {
      setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Could not load versions' });
    }
  }

  function edit(d: LoadDocument) {
    const why = lockReason(d);
    if (why) return setMsg({ tone: 'amber', text: `${docName(d)} can't be edited`, body: why });
    setEditor({
      app: 'pdf', title: `${docName(d)} - Load ${number}`, name: `${docName(d)} ${load.loadNumber}.pdf`.replace(/[^\w .-]+/g, ''),
      load: () => api!.documentPdf(d.id),
      onSave: async (m) => {
        const r = await api!.saveVersion(d.id, m.bytes);
        await refresh();
        if (open === d.id) await loadVersions(d.id);
        return `Saved as version ${r.version}. The original is kept.`;
      },
    });
  }

  function combine() {
    const chosen = picked.map((id) => docs.find((d) => d.id === id)!).filter(Boolean);
    const name = title.trim() || `Combined: ${chosen.map(docName).join(' + ')}`.slice(0, 120);
    setEditor({
      app: 'pdf', title: `${name} - Load ${number}`, name: `${name.replace(/[^\w .+-]+/g, '')}.pdf`,
      load: () => api!.combine(load.id, picked),
      onSave: async (m) => {
        await api!.savePdfDocument(load.id, m.bytes, { type: saveAs, title: name, source: 'combine', from: picked });
        await refresh();
        return `Saved "${name}" on load ${number}. The originals are unchanged.`;
      },
    });
  }

  function editPacket() {
    let packetNo = invoice?.number ?? '';
    const name = () => `Edited packet ${packetNo}`.trim();
    setEditor({
      app: 'pdf', title: `Invoice packet - Load ${number}`, name: `Invoice packet ${load.loadNumber}.pdf`,
      load: async () => {
        const url = await getApi().packetUrl(load.id);
        if (!url) throw new Error('the packet could not be built');
        packetNo = packetNo || (data.invoices ?? []).find((i) => i.loadId === load.id)?.number || '';
        const r = await fetch(url);
        if (!r.ok) throw new Error(`packet download failed (${r.status})`);
        return r.arrayBuffer();
      },
      onSave: async (m) => {
        await api!.savePdfDocument(load.id, m.bytes, { type: 'other', title: name(), source: 'packet' });
        await refresh();
        return `Saved "${name()}" on the load. Invoices already sent don't change.`;
      },
    });
  }

  return (
    <>
      <SectionTitle title="Sign and fix PDFs" action={live && docs.length > 1 && !picking ? 'Combine' : undefined} onAction={() => { setPicking(true); setPicked([]); setMsg(null); }} />
      {!live ? <Card><Muted>HaulBook PDF needs the live server.</Muted></Card> : (
        <Card style={{ paddingVertical: 0 }}>
          {msg ? <View style={{ paddingTop: 10 }}><Banner tone={msg.tone} title={msg.text} body={msg.body} /></View> : null}
          {docs.length ? docs.map((d, i) => {
            const locked = lockReason(d);
            const v = versions[d.id];
            return (
              <View key={d.id}>
                <ItemRow
                  icon={picking ? undefined : d.esign ? 'lock-closed-outline' : 'document-outline'}
                  label={docName(d)}
                  sub={`${d.version && d.version > 1 ? `Version ${d.version} · edited ${fmtDayTime(d.editedAt ?? d.uploadedAt)}` : `Added ${fmtDayTime(d.uploadedAt)}`}${locked ? ' · e-signed, locked' : ''}`}
                  last={i === docs.length - 1 && open !== d.id}
                  right={picking ? (
                    <Checkbox label={`Pick ${docName(d)}`} checked={picked.includes(d.id)} onPress={() => setPicked((p) => (p.includes(d.id) ? p.filter((x) => x !== d.id) : [...p, d.id]))} />
                  ) : (
                    <>
                      {locked ? <Pill label="Locked" icon="lock-closed-outline" /> : null}
                      {/* The everyday job: a signature and a few typed words. The full editor stays for the rare bigger one. */}
                      {locked ? null : <Button small variant="secondary" icon="pencil-outline" title="Sign or add text" onPress={() => router.push(`/sign/${d.id}`)} />}
                      <Button small variant="ghost" icon="create-outline" title="Full editor" onPress={() => edit(d)} />
                      <Button small variant="ghost" title={open === d.id ? 'Hide versions' : 'Versions'} onPress={() => { const next = open === d.id ? null : d.id; setOpen(next); if (next) loadVersions(d.id); }} />
                    </>
                  )}
                />
                {open === d.id ? (
                  <View style={{ paddingLeft: 28, paddingBottom: 10, gap: 6 }}>
                    {v?.editBlocked ? <Muted style={{ color: colors.amber }}>{v.editBlocked}</Muted> : null}
                    {!v ? <Muted>Loading…</Muted> : v.versions.length ? v.versions.map((x) => (
                      <HStack key={x.version} style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                        <Muted style={{ flex: 1, minWidth: 200 }}>v{x.version} · {SOURCE[x.source] ?? x.source} by {x.createdByName} · {fmtDayTime(x.createdAt)}{x.note ? ` · ${x.note}` : ''}{x.current ? ' · current' : ''}</Muted>
                        <HStack gap={6}>
                          {x.url ? <Button small variant="ghost" title="Open" icon="open-outline" onPress={() => Linking.openURL(x.url!)} /> : null}
                          {!x.current && !v.editBlocked ? <Button small variant="ghost" title="Make current" onPress={async () => { try { await api!.restore(d.id, x.version); await refresh(); await loadVersions(d.id); } catch (e) { setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Restore failed' }); } }} /> : null}
                        </HStack>
                      </HStack>
                    )) : <Muted>Only the original. Edits made in HaulBook PDF show here, newest first.</Muted>}
                  </View>
                ) : null}
              </View>
            );
          }) : <Row label="No documents yet" sub="Scans and uploads show here." last />}
        </Card>
      )}
      {picking ? (
        <Card style={{ gap: 10 }}>
          <Muted>Pick the documents in the order they should appear ({picked.length} picked). The combined file is saved as a new document; the originals stay as they are.</Muted>
          <Field label="Name" value={title} onChangeText={setTitle} placeholder={picked.length ? `Combined: ${picked.map((id) => docName(docs.find((d) => d.id === id)!)).join(' + ')}` : 'Combined documents'} />
          <Chips<SaveType> value={saveAs} onChange={setSaveAs} options={[{ value: 'other', label: 'Other' }, { value: 'bol', label: 'Bill of lading' }, { value: 'lumper', label: 'Lumper receipt' }, { value: 'scale', label: 'Scale ticket' }]} />
          <HStack style={{ flexWrap: 'wrap' }}>
            <Button small title={`Combine ${picked.length || ''} in HaulBook PDF`.replace('  ', ' ')} icon="albums-outline" disabled={picked.length < 2} onPress={combine} />
            <Button small variant="ghost" title="Cancel" onPress={() => { setPicking(false); setPicked([]); }} />
          </HStack>
        </Card>
      ) : null}
      {live && ['delivered', 'invoiced', 'paid'].includes(load.status) ? (
        <Button small variant="secondary" icon="documents-outline" title="Edit a copy of the invoice packet" style={{ alignSelf: 'flex-start' }} onPress={editPacket} />
      ) : null}
      <EditorModal visible={!!editor} {...(editor ?? { app: 'pdf', title: '' })} onClose={() => setEditor(null)} />
    </>
  );
}
