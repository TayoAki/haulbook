import { Redirect, Stack, router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Platform, View } from 'react-native';
import { EditorFrame } from '../../components/EditorFrame';
import { Body, Button, Muted } from '../../components/ui';
import { EDITOR_NAME, pickFile, type EditorApp } from '../../lib/editors';
import { useStore } from '../../store/AppStore';
import { colors } from '../../theme';

/** Office menu: HaulBook Docs or HaulBook PDF on their own. Open a file from this computer; Save downloads it. */
export default function StandaloneEditor() {
  const { app: raw } = useLocalSearchParams<{ app: string }>();
  const { ready, session } = useStore();
  const app: EditorApp = raw === 'docs' ? 'docs' : 'pdf';
  const [file, setFile] = useState<File | null>(null);
  const [started, setStarted] = useState(false);
  if (!ready) return null;
  if (session?.role !== 'office') return <Redirect href="/" />;
  const close = () => (router.canGoBack() ? router.back() : router.replace('/home'));

  if (!started) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, justifyContent: 'center', padding: 24 }}>
        <Stack.Screen options={{ title: EDITOR_NAME[app] }} />
        <View style={{ alignSelf: 'center', maxWidth: 460, gap: 12, alignItems: 'center' }}>
          <Body style={{ fontWeight: '800', fontSize: 18 }}>{EDITOR_NAME[app]}</Body>
          <Muted style={{ textAlign: 'center' }}>
            {app === 'docs' ? 'Word processor for letters and forms (.docx).' : 'Fix, sign, split and combine PDFs.'} Open a file from this computer or start empty. Save downloads the file; to keep it in HaulBook, use Documents.
          </Muted>
          {Platform.OS === 'web' ? (
            <>
              <Button title={app === 'docs' ? 'Open a Word file…' : 'Open a PDF…'} icon="folder-open-outline" onPress={async () => { const f = await pickFile(app === 'docs' ? '.docx,.doc,.odt,.rtf,.txt,.md' : '.pdf,application/pdf'); if (f) { setFile(f); setStarted(true); } }} />
              <Button title={app === 'docs' ? 'New blank document' : 'Start without a file'} variant="secondary" onPress={() => setStarted(true)} />
            </>
          ) : null}
          <Button title="Back" variant="ghost" onPress={close} />
        </View>
      </View>
    );
  }
  return (
    <View style={{ flex: 1 }}>
      <Stack.Screen options={{ headerShown: false }} />
      <EditorFrame app={app} title={file?.name ?? (app === 'docs' ? 'New document' : 'No file')} name={file?.name} load={file ? () => file.arrayBuffer() : undefined} onClose={close} />
    </View>
  );
}
