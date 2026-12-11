// HaulBook Docs / HaulBook PDF in an iframe on the web (postMessage bridge, same origin), or a
// "use a computer" note on phones: the editors are desktop-class apps of about 70 MB each and are never loaded there.
import { createElement, useEffect, useRef, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { EDITOR_NAME, canEditHere, download, editorUrl, extOf, type EditorApp } from '../lib/editors';
import { useStore } from '../store/AppStore';
import { colors, radius } from '../theme';
import { Body, Button, Icon, Muted } from './ui';

export interface SaveMessage { name: string; bytes: ArrayBuffer; saveAs: boolean }
export interface EditorFrameProps {
  app: EditorApp;
  /** Window title, e.g. "Rate confirmation - Load #4821". */
  title: string;
  /** File name sent with the document (the editor uses it for Save). */
  name?: string;
  /** Fetch the document to open; omit for a blank stand-alone editor. */
  load?: () => Promise<ArrayBuffer>;
  /** Store a save. Return a short status line ("Saved as version 3"). Omit = the save is downloaded. */
  onSave?: (m: SaveMessage) => Promise<string | void>;
  onClose: () => void;
}

type Status = { tone: 'busy' | 'ok' | 'err' | 'idle'; text: string };

/** Full-screen editor. On a phone (or any native app) it explains that editing needs a computer. */
export function EditorModal(props: EditorFrameProps & { visible: boolean }) {
  return (
    <Modal visible={props.visible} animationType="none" onRequestClose={props.onClose} transparent={false}>
      {props.visible ? <EditorFrame {...props} /> : null}
    </Modal>
  );
}

export function EditorFrame({ app, title, name, load, onSave, onClose }: EditorFrameProps) {
  const { width } = useWindowDimensions();
  if (!canEditHere(width)) return <UseAComputer app={app} title={title} onClose={onClose} />;
  return <WebEditor app={app} title={title} name={name} load={load} onSave={onSave} onClose={onClose} />;
}

function UseAComputer({ app, title, onClose }: { app: EditorApp; title: string; onClose: () => void }) {
  return (
    <View style={[st.wrap, { padding: 24, justifyContent: 'center' }]}>
      <View style={st.note}>
        <Icon name="desktop-outline" size={28} color={colors.ink2} />
        <Body style={{ fontWeight: '700', fontSize: 17, textAlign: 'center' }}>Open on a computer to edit</Body>
        <Muted style={{ textAlign: 'center' }}>
          {EDITOR_NAME[app]} is a desktop app (about 70 MB) and doesn't run on phones. Sign in to HaulBook in a browser on your computer to edit {title.toLowerCase().startsWith('new') ? 'documents' : `"${title}"`}.
        </Muted>
        <Button title="Close" variant="secondary" onPress={onClose} />
      </View>
    </View>
  );
}

function WebEditor({ app, title, name, load, onSave, onClose }: EditorFrameProps) {
  const { session } = useStore();
  const prefix = `haulbook-${app}`;
  const [frameEl, setFrameEl] = useState<HTMLIFrameElement | null>(null);
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [ready, setReady] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<Status>({ tone: 'busy', text: `Starting ${EDITOR_NAME[app]}…` });
  const dirtyRef = useRef(false);
  const handlers = useRef({ load, onSave, name });
  useEffect(() => { handlers.current = { load, onSave, name }; });
  const src = editorUrl(app, session?.name);

  // Is the editor installed on this web server? (Without it the server answers 404.)
  useEffect(() => {
    let off = false;
    fetch(`/editors/${app}/index.html`, { method: 'HEAD', cache: 'no-store' })
      .then((r) => !off && setInstalled(r.ok))
      .catch(() => !off && setInstalled(false));
    return () => { off = true; };
  }, [app]);

  useEffect(() => {
    if (!installed || !frameEl) return;
    const readyRef = { current: false };
    const started = setTimeout(() => {
      setStatus((s) => (s.tone === 'busy' && !readyRef.current ? { tone: 'err', text: `${EDITOR_NAME[app]} didn't start. It needs a desktop browser with WebGL2 (Chrome, Edge, Firefox or Safari).` } : s));
    }, 90_000);
    async function onMessage(ev: MessageEvent) {
      const win = frameEl?.contentWindow;
      if (!win || ev.source !== win || ev.origin !== window.location.origin) return;
      const m = ev.data ?? {};
      if (typeof m.type !== 'string' || !m.type.startsWith(`${prefix}:`)) return;
      const kind = m.type.slice(prefix.length + 1);
      if (kind === 'ready') {
        readyRef.current = true;
        setReady(true);
        const h = handlers.current;
        if (!h.load) return setStatus({ tone: 'idle', text: 'Ready' });
        setStatus({ tone: 'busy', text: 'Opening the document…' });
        try {
          const buf = await h.load();
          win.postMessage({ type: `${prefix}:open`, name: h.name, bytes: buf }, window.location.origin, [buf]);
          setStatus({ tone: 'idle', text: 'Ready' });
        } catch (e) {
          setStatus({ tone: 'err', text: `Couldn't open the document: ${e instanceof Error ? e.message : 'unknown error'}` });
        }
      } else if (kind === 'dirty') {
        dirtyRef.current = !!m.dirty;
        setDirty(!!m.dirty);
      } else if (kind === 'failed') {
        setStatus({ tone: 'err', text: `${EDITOR_NAME[app]} could not start: ${String(m.error ?? '').slice(0, 300)}` });
      } else if (kind === 'save' && m.bytes) {
        const msg: SaveMessage = { name: String(m.name ?? handlers.current.name ?? 'document'), bytes: m.bytes as ArrayBuffer, saveAs: !!m.saveAs };
        const save = handlers.current.onSave;
        if (!save) {
          download(msg.bytes, msg.name);
          setStatus({ tone: 'ok', text: `Downloaded ${msg.name}` });
          return;
        }
        setStatus({ tone: 'busy', text: 'Saving…' });
        try {
          const text = await save(msg);
          setStatus({ tone: 'ok', text: text || 'Saved' });
        } catch (e) {
          // Keep the guard on: the work is not stored.
          dirtyRef.current = true;
          setDirty(true);
          setStatus({ tone: 'err', text: `Not saved: ${e instanceof Error ? e.message : 'unknown error'}` });
        }
      }
    }
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('message', onMessage);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      clearTimeout(started);
      window.removeEventListener('message', onMessage);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [installed, frameEl, app, prefix]);

  function close() {
    if (dirtyRef.current && !window.confirm(`You have unsaved changes in ${EDITOR_NAME[app]}. Close without saving?`)) return;
    onClose();
  }

  return (
    <View style={st.wrap}>
      <View style={st.bar}>
        <Icon name={app === 'pdf' ? 'document-attach-outline' : 'document-text-outline'} size={18} color="#fff" />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={st.title} numberOfLines={1}>{EDITOR_NAME[app]} · {title}</Text>
          <Text style={[st.status, status.tone === 'err' && { color: '#FFB4A9' }]} numberOfLines={2} testID="editor-status">
            {status.text}{dirty ? ' · Unsaved changes (Ctrl+S saves to HaulBook)' : ''}
          </Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={`Close ${EDITOR_NAME[app]}`} onPress={close} style={({ pressed }) => [st.close, pressed && { opacity: 0.7 }]}>
          <Icon name="close" size={18} color="#fff" />
          <Text style={st.closeText}>Close</Text>
        </Pressable>
      </View>
      {installed === false ? (
        <View style={[st.wrap, { padding: 24, justifyContent: 'center' }]}>
          <View style={st.note}>
            <Icon name="construct-outline" size={28} color={colors.ink2} />
            <Body style={{ fontWeight: '700', textAlign: 'center' }}>{EDITOR_NAME[app]} is not installed on this server</Body>
            <Muted style={{ textAlign: 'center' }}>Ask whoever runs your HaulBook server to install the editors (scripts/fetch-editors.sh). Everything else keeps working.</Muted>
            <Button title="Close" variant="secondary" onPress={onClose} />
          </View>
        </View>
      ) : installed ? (
        createElement('iframe', {
          ref: setFrameEl,
          src,
          title: EDITOR_NAME[app],
          'data-ready': ready ? '1' : '0',
          allow: 'fullscreen; clipboard-read; clipboard-write',
          style: { flex: 1, width: '100%', height: '100%', border: 0, display: 'block', background: '#fff' },
        })
      ) : null}
    </View>
  );
}

const st = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: colors.bg },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 8, backgroundColor: colors.navy },
  title: { color: '#fff', fontWeight: '700', fontSize: 14 },
  status: { color: 'rgba(255,255,255,0.75)', fontSize: 12, marginTop: 1 },
  close: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, height: 32, borderRadius: radius.sm, backgroundColor: 'rgba(255,255,255,0.12)' },
  closeText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  note: { alignSelf: 'center', maxWidth: 440, gap: 12, alignItems: 'center', backgroundColor: colors.surface, borderRadius: radius.lg, padding: 24, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
});

/** What to do with a save whose format isn't the document's (e.g. a PDF export from HaulBook Docs): download it. */
export function isExportOf(m: SaveMessage, ext: string) {
  return extOf(m.name) !== ext;
}
