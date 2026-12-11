import { Stack } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Linking, Platform, View } from 'react-native';
import { EditorModal, isExportOf, type EditorFrameProps } from '../components/EditorFrame';
import { Banner, Body, Button, Card, HStack, Muted, Pill, Screen, SectionTitle, useWide } from '../components/ui';
import { download, editorsApi, type TemplateInfo } from '../lib/editors';
import { fmtDayTime } from '../lib/format';
import { useStore } from '../store/AppStore';
import { colors } from '../theme';

/** Settings > Templates: HaulBook's own invoice page, driver statement and packet cover as Word templates. */
export default function Templates() {
  const { session } = useStore();
  const wide = useWide();
  const live = session?.mode === 'live' && !!session.token && session.role === 'office';
  const api = live ? editorsApi(session!.token!) : null;
  const [list, setList] = useState<TemplateInfo[] | null>(null);
  const [docsCli, setDocsCli] = useState(true);
  const [fieldsOpen, setFieldsOpen] = useState<string | null>(null);
  const [editor, setEditor] = useState<Omit<EditorFrameProps, 'onClose'> | null>(null);
  const [msg, setMsg] = useState<{ tone: 'green' | 'red' | 'amber'; text: string; body?: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!api) return;
    try {
      const r = await api.templates();
      setList(r.templates);
      setDocsCli(r.docsCli);
    } catch (e) {
      setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Could not load templates' });
    }
  }, [session?.token]);
  useEffect(() => {
    if (!live) return;
    editorsApi(session!.token!).templates()
      .then((r) => { setList(r.templates); setDocsCli(r.docsCli); })
      .catch((e) => setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Could not load templates' }));
  }, [session?.token]);

  async function run(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setMsg(null);
    try { await fn(); } catch (e) { setMsg({ tone: 'red', text: e instanceof Error ? e.message : 'Something went wrong' }); } finally { setBusy(null); }
  }

  function customize(t: TemplateInfo) {
    setEditor({
      app: 'docs', title: `${t.label} template`, name: t.fileName,
      load: () => api!.templateFile(t.kind),
      onSave: async (m) => {
        if (isExportOf(m, 'docx')) {
          download(m.bytes, m.name);
          return `Downloaded ${m.name}. Save as .docx (Ctrl+S) to store the template.`;
        }
        const r = await api!.saveTemplate(t.kind, m.bytes);
        await reload();
        return `Saved as version ${r.currentVersion}. New ${t.label.toLowerCase()}s use it from now on.`;
      },
    });
  }

  const body = (
    <View style={{ gap: 12 }}>
      <Muted>Edit these in HaulBook Docs like any Word file. Gray «Fields» are filled in with each load, invoice or statement. Paperwork already sent never changes.</Muted>
      {!live ? <Banner tone="amber" title="Templates need the live server" /> : null}
      {live && !docsCli ? <Banner tone="amber" title="Templates are saved but not used yet" body="The server's HaulBook Docs tool (DOCS_CLI_PATH) is not set up, so HaulBook keeps making the built-in pages. Your templates are kept and start working once it is." /> : null}
      {msg ? <Banner tone={msg.tone} title={msg.text} body={msg.body} /> : null}
      {(list ?? []).map((t) => (
        <Card key={t.kind} style={{ gap: 10 }}>
          <HStack style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <View style={{ flex: 1, minWidth: 220, gap: 2 }}>
              <Body style={{ fontWeight: '800' }}>{t.label}</Body>
              <Muted>{t.about}</Muted>
            </View>
            {t.custom ? <Pill tone={t.renderer === 'template' ? 'green' : 'amber'} label={`Your template v${t.currentVersion}${t.renderer === 'template' ? '' : ' (not in use)'}`} icon="color-palette-outline" /> : <Pill label="Built-in" />}
          </HStack>
          <HStack style={{ flexWrap: 'wrap' }}>
            <Button small title={t.custom ? 'Edit in HaulBook Docs' : 'Customize'} icon="create-outline" onPress={() => customize(t)} disabled={!live} />
            <Button small variant="secondary" title="Preview with a sample load" icon="eye-outline" loading={busy === `pv-${t.kind}`} disabled={!live}
              onPress={() => run(`pv-${t.kind}`, async () => {
                const r = await api!.previewTemplate(t.kind);
                if (r.note) setMsg({ tone: 'amber', text: r.note });
                await Linking.openURL(r.url);
              })} />
            {Platform.OS === 'web' ? <Button small variant="ghost" title="Download .docx" icon="download-outline" disabled={!live} onPress={() => run(`dl-${t.kind}`, async () => { download(await api!.templateFile(t.kind), t.fileName); })} /> : null}
            {t.custom ? <Button small variant="ghost" title="Reset to default" icon="refresh-outline" loading={busy === `rs-${t.kind}`}
              onPress={() => {
                if (Platform.OS === 'web' && !window.confirm(`Go back to the built-in ${t.label.toLowerCase()}? Your versions are kept.`)) return;
                run(`rs-${t.kind}`, async () => { await api!.resetTemplate(t.kind); await reload(); setMsg({ tone: 'green', text: `${t.label}: back to the built-in page.` }); });
              }} /> : null}
            <Button small variant="ghost" title={fieldsOpen === t.kind ? 'Hide fields' : `Fields (${t.fields.length})`} onPress={() => setFieldsOpen(fieldsOpen === t.kind ? null : t.kind)} />
          </HStack>
          {fieldsOpen === t.kind ? (
            <View style={{ gap: 4, backgroundColor: colors.surfaceAlt, borderRadius: 10, padding: 12 }}>
              <Muted>Insert a field in HaulBook Docs with Mailings › Insert Merge Field, or copy one of the «…» fields already in the template.</Muted>
              {t.fields.map((f) => (
                <View key={f.name} style={{ flexDirection: wide ? 'row' : 'column', gap: wide ? 12 : 0 }}>
                  <Body style={{ fontFamily: Platform.OS === 'web' ? 'monospace' : undefined, minWidth: 200, fontSize: 13 }}>«{f.name}»</Body>
                  <Muted style={{ flex: 1 }}>{f.about}</Muted>
                </View>
              ))}
              {t.notes.map((n) => <Muted key={n} style={{ marginTop: 4 }}>{n}</Muted>)}
            </View>
          ) : null}
          {t.versions.length ? (
            <Muted>Versions: {t.versions.slice(0, 3).map((v) => `v${v.version} by ${v.createdByName}, ${fmtDayTime(v.createdAt)}`).join(' · ')}{t.versions.length > 3 ? ` · and ${t.versions.length - 3} more` : ''}</Muted>
          ) : null}
        </Card>
      ))}
      <SectionTitle title="How it works" />
      <Card style={{ gap: 6 }}>
        <Muted>Customize starts from a Word copy of today's page with every field on it. Save (Ctrl+S) stores a new version; it is used from then on.</Muted>
        <Muted>Invoices and statements keep the template they were sent or approved with. Reset to default goes back to the built-in page and keeps your versions.</Muted>
        <Muted>If a template can't be filled in, HaulBook uses the built-in page so nothing is held up. Templates can't link to outside files or pictures.</Muted>
      </Card>
      <EditorModal visible={!!editor} {...(editor ?? { app: 'docs', title: '' })} onClose={() => setEditor(null)} />
    </View>
  );
  return (
    <Screen>
      <Stack.Screen options={{ title: 'Templates' }} />
      <View style={{ maxWidth: 980, width: '100%', alignSelf: 'center' }}>{body}</View>
    </Screen>
  );
}
