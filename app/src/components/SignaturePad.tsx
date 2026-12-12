// Our own signature pad (plan 06): touch events draw SVG paths and record every point with its time offset,
// normalised to 0..1 inside the pad, so the API can redraw the signature as vector paths on the POD.
import { useState } from 'react';
import { PanResponder, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { colors, radius } from '../theme';
import type { StrokePoint } from '../lib/esignCore';

type Done = (strokes: StrokePoint[][], aspect: number) => void;

/** The touch recorder lives outside React's render: it keeps the strokes and hands copies to the screen. */
function recorder(show: (s: StrokePoint[][]) => void, done: Done) {
  let size = { w: 1, h: 1 };
  let start: number | null = null;
  let strokes: StrokePoint[][] = [];
  const point = (x: number, y: number): StrokePoint => {
    const now = Date.now();
    if (start === null) start = now;
    return { x: Math.min(1, Math.max(0, x / size.w)), y: Math.min(1, Math.max(0, y / size.h)), t: now - start };
  };
  const set = (next: StrokePoint[][]) => {
    strokes = next;
    show(next);
  };
  return {
    setSize: (w: number, h: number) => { size = { w: Math.max(1, w), h: Math.max(1, h) }; },
    clear: () => {
      start = null;
      set([]);
      done([], size.w / size.h);
    },
    pan: PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      // Keep the gesture: the screen must not scroll while the receiver signs.
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => set([...strokes, [point(e.nativeEvent.locationX, e.nativeEvent.locationY)]]),
      onPanResponderMove: (e) => {
        if (!strokes.length) return;
        const all = strokes.slice();
        all[all.length - 1] = [...all[all.length - 1], point(e.nativeEvent.locationX, e.nativeEvent.locationY)];
        set(all);
      },
      onPanResponderRelease: () => done(strokes, size.w / size.h),
    }),
  };
}

/** onChange is taken once, when the pad mounts (pass a stable setter). */
export function SignaturePad({ height = 200, hint, clearLabel, onChange }: { height?: number; hint: string; clearLabel: string; onChange: Done }) {
  const [strokes, setStrokes] = useState<StrokePoint[][]>([]);
  const [size, setSize] = useState({ w: 1, h: 1 });
  const [rec] = useState(() => recorder(setStrokes, onChange));

  const onLayout = (e: LayoutChangeEvent) => {
    const { width, height: h } = e.nativeEvent.layout;
    rec.setSize(width, h);
    setSize({ w: Math.max(1, width), h: Math.max(1, h) });
  };
  const d = (s: StrokePoint[]) => s.map((p, i) => `${i ? 'L' : 'M'}${(p.x * size.w).toFixed(1)} ${(p.y * size.h).toFixed(1)}`).join(' ') + (s.length === 1 ? ' l0.5 0.5' : '');

  return (
    <View>
      <View style={[st.pad, { height }]} onLayout={onLayout} {...rec.pan.panHandlers}>
        <Svg width="100%" height="100%" pointerEvents="none">
          {strokes.map((s, i) => (
            <Path key={i} d={d(s)} stroke={colors.ink} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" fill="none" />
          ))}
        </Svg>
        {!strokes.length ? <Text style={st.hint} pointerEvents="none">{hint}</Text> : null}
        <View style={st.line} pointerEvents="none" />
      </View>
      {strokes.length ? (
        <Text accessibilityRole="button" onPress={rec.clear} style={st.clear}>
          {clearLabel}
        </Text>
      ) : null}
    </View>
  );
}

const st = StyleSheet.create({
  pad: { backgroundColor: '#fff', borderRadius: radius.md, borderWidth: 2, borderColor: colors.line, overflow: 'hidden' },
  hint: { position: 'absolute', left: 0, right: 0, top: '40%', textAlign: 'center', color: colors.ink3, fontSize: 18 },
  line: { position: 'absolute', left: 24, right: 24, bottom: 40, height: 1, backgroundColor: colors.ink3 },
  clear: { alignSelf: 'flex-end', fontSize: 16, fontWeight: '700', color: colors.accentInk, padding: 8 },
});
