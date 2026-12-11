import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import { EditorModal, isExportOf, type EditorFrameProps } from '../../components/EditorFrame';
import { AdminPage, Banner, Body, Button, Card, Chips, Empty, Field, HStack, Muted, Pill, Row, Screen, SectionTitle, useWide } from '../../components/ui';
import { KIND_LABELS, canEditHere, download, editorsApi, pickFile, type CompanyDoc, type Starter } from '../../lib/editors';
import { fmtDayTime } from '../../lib/format';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';
import { useWindowDimensions } from 'react-native';

const KINDS = ['letter', 'agreement', 'carrier_packet', 'form', 'other'] as const;
type Kind = (typeof KINDS)[number];
const size = (n?: number) => (n === undefined ? '' : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

/** Documents: company letters, agreements, the carrier packet and forms, edited in HaulBook Docs / HaulBook PDF. */
export default function Documents() {
  const { session } = useStore();
  const wide = useWide();
  const { width } = useWindowDimensions();
  const live = session?.mode === 'live' && !!session.token && session.role === 'office';
  const api = live ? editorsApi(session!.token!) : null;
  const [docs, setDocs] = useState<CompanyDoc[] | null>(null);
  const [starters, setStarters] = useState<Starter[]>([]);
  const [filter, setFilter] = useState<Kind | 'all'>('all');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<CompanyDoc | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string; kind: Kind } | null>(null);
  const [editor, setEditor] = useState<Omit<EditorFrameProps, 'onClose'> | null>(null);
  const [msg, setMsg] = useState<{ tone: 'green' | 'red'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!api) return;
    try {
      const r = await api.companyDocs();
      setDocs(r.documents);
      setStarters(r.starters);
    } catch (e) {
      setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Could not load documents' });
      setDocs([]);
    }
  }, [session?.token]);
  useEffect(() => {
    if (!live) return;
    editorsApi(session!.token!).companyDocs()
      .then((r) => { setDocs(r.documents); setStarters(r.starters); })
      .catch((e) => { setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Could not load documents' }); setDocs([]); });
  }, [session?.token]);

  async function run(key: string, fn: () => Promise<unknown>, ok?: string) {
    setBusy(key);
    setMsg(null);
    try {
      await fn();
      if (ok) setMsg({ tone: 'green', text: ok });
    } catch (e) {
      setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Something went wrong' });
    } finally {
      setBusy(null);
    }
  }

  function openInEditor(d: CompanyDoc) {
    setEditor({
      app: d.format === 'pdf' ? 'pdf' : 'docs',
      title: d.name,
      name: d.fileName ?? `${d.name}.${d.format}`,
      load: () => api!.companyDocFile(d.id),
      onSave: async (m) => {
        // An export to another format (e.g. PDF from HaulBook Docs) is a copy: download it, the document stays as it is.
        if (isExportOf(m, d.format)) {
          download(m.bytes, m.name);
          return `Downloaded ${m.name} (a copy; "${d.name}" is unchanged)`;
        }
        const r = await api!.saveCompanyDoc(d.id, m.bytes);
        await reload();
        if (open === d.id) setDetail(r);
        return `Saved as version ${r.currentVersion}`;
      },
    });
  }

  async function showVersions(id: string) {
    if (open === id) return setOpen(null);
    setOpen(id);
    setDetail(null);
    try { setDetail(await api!.companyDoc(id)); } catch { setDetail(null); }
  }

  async function downloadDoc(d: CompanyDoc, version?: number) {
    await run(`dl-${d.id}`, async () => {
      const bytes = await api!.companyDocFile(d.id, version);
      const name = version ? (d.versions?.find((v) => v.version === version)?.fileName ?? d.fileName ?? d.name) : (d.fileName ?? d.name);
      if (!download(bytes, version ? name.replace(/(\.\w+)$/, ` (v${version})$1`) : name)) throw new Error('Downloads work in the web app on a computer.');
    });
  }

  async function upload() {
    const f = await pickFile('.docx,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    if (!f) return;
    await run('upload', async () => {
      const kind: Kind = filter === 'all' ? 'other' : filter;
      await api!.uploadCompanyDoc(f, f.name.replace(/\.(docx|pdf)$/i, ''), kind);
      await reload();
    }, `Uploaded ${f.name}`);
  }

  async function create(st: Starter) {
    await run(`new-${st.key}`, async () => {
      const d = await api!.newFromStarter(st.key, newName.trim() || undefined);
      setCreating(false);
      setNewName('');
      await reload();
      if (canEditHere(width)) openInEditor(d);
    }, `Created "${newName.trim() || st.name}"`);
  }

  const list = (docs ?? []).filter((d) => filter === 'all' || d.kind === filter);
  const actions = live ? (
    <>
      <Button small title="New document" icon="add" onPress={() => setCreating(!creating)} />
      {Platform.OS === 'web' ? <Button small variant="secondary" title="Upload .docx or .pdf" icon="cloud-upload-outline" loading={busy === 'upload'} onPress={upload} /> : null}
    </>
  ) : undefined;

  const body = (
    <View style={{ gap: 12 }}>
      {!wide ? <HStack style={{ flexWrap: 'wrap' }}>{actions}</HStack> : null}
      {!live ? <Banner tone="amber" title="Documents need the live server" body="Sign in to your company to keep letters, agreements and forms here." /> : null}
      {msg ? <Banner tone={msg.tone} icon={msg.tone === 'green' ? 'checkmark-circle' : 'alert-circle'} title={msg.text} /> : null}
      {Platform.OS !== 'web' || width < 700 ? <Muted>Editing opens on a computer (HaulBook Docs and HaulBook PDF are desktop apps). Here you can see, add and delete documents.</Muted> : null}

      {creating ? (
        <Card style={{ gap: 10 }}>
          <Body style={{ fontWeight: '700' }}>New document</Body>
          <Field label="Name (optional)" value={newName} onChangeText={setNewName} placeholder="e.g. Detention letter to Bluewater" />
          <View style={{ flexDirection: wide ? 'row' : 'column', gap: 10, flexWrap: 'wrap' }}>
            {starters.map((st) => (
              <Card key={st.key} style={{ gap: 6, flex: wide ? 1 : undefined, minWidth: wide ? 200 : undefined }} onPress={() => create(st)}>
                <Body style={{ fontWeight: '700' }}>{st.name}</Body>
                <Muted>{st.about}</Muted>
                {st.key === 'driver_agreement' ? <Pill label="Have a lawyer review" tone="amber" icon="alert-circle-outline" /> : null}
              </Card>
            ))}
          </View>
        </Card>
      ) : null}

      <Chips<Kind | 'all'> value={filter} onChange={setFilter} options={[{ value: 'all', label: 'All' }, ...KINDS.map((k) => ({ value: k, label: KIND_LABELS[k] }))]} />

      <SectionTitle title={`Company files${docs ? ` (${list.length})` : ''}`} />
      {docs === null && live ? <Card><Muted>Loading…</Muted></Card> : list.length ? (
        <Card style={{ paddingVertical: 0 }}>
          {list.map((d, i) => (
            <View key={d.id}>
              <Row
                icon={d.format === 'pdf' ? 'document-attach-outline' : 'document-text-outline'}
                label={d.name}
                sub={`${KIND_LABELS[d.kind] ?? d.kind} · ${d.format === 'pdf' ? 'PDF' : 'Word'} · v${d.currentVersion} · ${d.updatedByName ?? ''} ${fmtDayTime(d.updatedAt)}${d.size ? ` · ${size(d.size)}` : ''}`}
                last={i === list.length - 1 && open !== d.id}
                right={wide ? (
                  <HStack gap={6}>
                    <Button small variant="secondary" icon="create-outline" title={d.format === 'pdf' ? 'Open in HaulBook PDF' : 'Open in HaulBook Docs'} onPress={() => openInEditor(d)} />
                    <Button small variant="ghost" title={open === d.id ? 'Hide' : 'More'} onPress={() => showVersions(d.id)} />
                  </HStack>
                ) : <Button small variant="ghost" title={open === d.id ? 'Hide' : 'More'} onPress={() => showVersions(d.id)} />}
              />
              {open === d.id ? (
                <View style={{ paddingLeft: wide ? 28 : 0, paddingBottom: 12, gap: 8 }}>
                  <HStack style={{ flexWrap: 'wrap' }}>
                    {!wide ? <Button small variant="secondary" icon="create-outline" title="Open" onPress={() => openInEditor(d)} /> : null}
                    {Platform.OS === 'web' ? <Button small variant="ghost" icon="download-outline" title="Download" loading={busy === `dl-${d.id}`} onPress={() => downloadDoc(d)} /> : null}
                    <Button small variant="ghost" icon="pencil-outline" title="Rename" onPress={() => setRenaming({ id: d.id, name: d.name, kind: d.kind as Kind })} />
                    <Button small variant="ghost" icon="trash-outline" title="Delete" onPress={() => {
                      if (Platform.OS === 'web' && !window.confirm(`Delete "${d.name}"?`)) return;
                      run(`del-${d.id}`, async () => { await api!.deleteCompanyDoc(d.id); setOpen(null); await reload(); }, `Deleted "${d.name}"`);
                    }} />
                  </HStack>
                  {renaming?.id === d.id ? (
                    <View style={{ gap: 8 }}>
                      <Field label="Name" value={renaming.name} onChangeText={(v) => setRenaming({ ...renaming, name: v })} />
                      <Chips<Kind> value={renaming.kind} onChange={(k) => setRenaming({ ...renaming, kind: k })} options={KINDS.map((k) => ({ value: k, label: KIND_LABELS[k] }))} />
                      <HStack>
                        <Button small title="Save" onPress={() => run('rename', async () => { await api!.renameCompanyDoc(d.id, { name: renaming.name, kind: renaming.kind }); setRenaming(null); await reload(); })} />
                        <Button small variant="ghost" title="Cancel" onPress={() => setRenaming(null)} />
                      </HStack>
                    </View>
                  ) : null}
                  <Muted style={{ fontWeight: '700', color: colors.ink2 }}>Versions</Muted>
                  {!detail ? <Muted>Loading…</Muted> : (detail.versions ?? []).map((v) => (
                    <HStack key={v.id} style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                      <Muted style={{ flex: 1, minWidth: 180 }}>v{v.version}{v.version === detail.currentVersion ? ' (current)' : ''} · {v.createdByName} · {fmtDayTime(v.createdAt)}{v.note ? ` · ${v.note}` : ''} · {size(v.size)}</Muted>
                      {Platform.OS === 'web' ? <Button small variant="ghost" title="Download" onPress={() => downloadDoc(detail, v.version)} /> : null}
                    </HStack>
                  ))}
                </View>
              ) : null}
            </View>
          ))}
        </Card>
      ) : live ? (
        <Empty icon="folder-open-outline" title={filter === 'all' ? 'No company files yet' : `No ${KIND_LABELS[filter].toLowerCase()} files`} body="Start from a letter, an agreement outline or a carrier packet cover, or upload a Word or PDF file." />
      ) : null}

      <SectionTitle title="Your paperwork templates" />
      <Card style={{ paddingVertical: 0 }}>
        <Row label="Invoice, driver statement, packet cover" sub="Make HaulBook's own documents look like yours (Word templates)" icon="color-palette-outline" onPress={() => router.push('/templates')} last />
      </Card>
      <EditorModal visible={!!editor} {...(editor ?? { app: 'docs', title: '' })} onClose={() => setEditor(null)} />
    </View>
  );

  if (wide) return <AdminPage title="Documents" sub="Letters, agreements, carrier packet and forms. Opens in HaulBook Docs (Word files) or HaulBook PDF." actions={actions}>{body}</AdminPage>;
  return <Screen>{body}</Screen>;
}
