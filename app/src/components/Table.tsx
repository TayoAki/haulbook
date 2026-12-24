import { useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { colors, radius } from '../theme';

export interface Column<T> {
  key: string;
  title: string;
  width?: number; // fixed px; otherwise flex
  flex?: number;
  align?: 'left' | 'right';
  render: (row: T) => ReactNode;
}

/**
 * Simple admin table: header row, hover/press rows, horizontal scroll when the window is narrow.
 * `fit` keeps the table to the width of its box, so long text in a cell is cut with "…" instead of widening the
 * table past the screen; it still scrolls sideways when the box is narrower than the columns need.
 */
export function Table<T>({ columns, rows, keyOf, onPress, empty, fit }: { columns: Column<T>[]; rows: T[]; keyOf: (r: T) => string; onPress?: (r: T) => void; empty?: ReactNode; fit?: boolean }) {
  const [boxW, setBoxW] = useState(0);
  const minWidth = columns.reduce((s, c) => s + (c.width ?? 140 * (c.flex ?? 1)), 0);
  const cell = (c: Column<T>) => [st.cell, c.width ? { width: c.width } : { flex: c.flex ?? 1 }, c.align === 'right' && { alignItems: 'flex-end' as const }];
  return (
    <View style={st.wrap} onLayout={fit ? (e) => setBoxW(Math.floor(e.nativeEvent.layout.width)) : undefined}>
      <ScrollView horizontal contentContainerStyle={{ flexGrow: 1 }}>
        <View style={fit && boxW ? { width: Math.max(minWidth, boxW - 2) } : { flex: 1, minWidth }}>
          <View style={[st.row, st.head]}>
            {columns.map((c) => (
              <View key={c.key} style={cell(c)}>
                <Text style={st.headText}>{c.title}</Text>
              </View>
            ))}
          </View>
          {rows.length
            ? rows.map((r, i) => {
                const cells = columns.map((c) => (
                  <View key={c.key} style={cell(c)}>
                    {(() => {
                      const v = c.render(r);
                      return typeof v === 'string' || typeof v === 'number' ? <Text style={[st.text, c.align === 'right' && { textAlign: 'right' }]} numberOfLines={1}>{v}</Text> : v;
                    })()}
                  </View>
                ));
                // No row action: a plain row, so buttons and links inside the cells get their own presses on web.
                if (!onPress) return <View key={keyOf(r)} style={[st.row, i < rows.length - 1 && st.line]}>{cells}</View>;
                return (
                  <Pressable accessibilityRole="button"
                    key={keyOf(r)}
                    onPress={() => onPress(r)}
                    style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [st.row, i < rows.length - 1 && st.line, (hovered || pressed) && { backgroundColor: '#FAF8F4' }]}
                  >
                    {cells}
                  </Pressable>
                );
              })
            : empty}
        </View>
      </ScrollView>
    </View>
  );
}

const st = StyleSheet.create({
  wrap: { backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 52, paddingHorizontal: 8 },
  head: { minHeight: 40, backgroundColor: colors.surfaceAlt },
  line: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  cell: { paddingHorizontal: 8, paddingVertical: 8, justifyContent: 'center' },
  headText: { fontSize: 12, fontWeight: '700', color: colors.ink3 },
  text: { fontSize: 14, color: colors.ink, fontVariant: ['tabular-nums'] },
});
