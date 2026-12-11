// AI reading of tickets and receipts (lib/receiptCore.ts): the document inbox card, scale weights, and the
// "Read from receipt" line on an extra charge.
import { View } from 'react-native';
import { readAmountLine, readingRows, scaleSummary, sourceLabel, wasRead } from '../lib/receiptCore';
import { colors } from '../theme';
import type { Accessorial, LoadDocument, TicketReading } from '../types';
import { Banner, Body, Card, HStack, Icon, Label, Muted, Pill } from './ui';

/** Document inbox: what was read off a lumper receipt or scale ticket. Low-confidence fields are marked. */
export function TicketReadingCard({ reading }: { reading?: TicketReading }) {
  if (!reading) return null;
  if (reading.status === 'failed') return <Card><Muted>Could not read this ticket. Check the amounts by hand.</Muted></Card>;
  if (!wasRead(reading)) return null;
  const scale = scaleSummary(reading);
  const rows = readingRows(reading);
  return (
    <Card style={{ gap: 8 }}>
      <HStack style={{ justifyContent: 'space-between' }}>
        <Label>Read from the ticket</Label>
        <Pill label={sourceLabel(reading)} tone="blue" icon="sparkles" />
      </HStack>
      {scale?.overweight ? <Banner tone="red" icon="warning" title={scale.warning} /> : null}
      {rows.map((r) => (
        <HStack key={r.label} style={{ justifyContent: 'space-between', gap: 12 }}>
          <Muted>{r.label}</Muted>
          <HStack gap={6} style={{ flexShrink: 1 }}>
            {r.low ? <Pill label="Check" tone="amber" /> : null}
            <Body style={{ fontWeight: '600', flexShrink: 1, textAlign: 'right' }}>{r.value}</Body>
          </HStack>
        </HStack>
      ))}
    </Card>
  );
}

/** Scale ticket weights for the load page and the document page. Red when over 80,000 lb gross. */
export function ScaleWeight({ docs }: { docs: LoadDocument[] }) {
  const scales = docs.filter((d) => d.type === 'scale' && scaleSummary(d.reading));
  if (!scales.length) return null;
  return (
    <View style={{ gap: 8 }}>
      {scales.map((d) => {
        const s = scaleSummary(d.reading)!;
        return (
          <Card key={d.id} style={{ gap: 4, ...(s.overweight ? { borderColor: colors.red } : {}) }}>
            <HStack gap={8}>
              <Icon name={s.overweight ? 'warning' : 'scale-outline'} size={18} color={s.overweight ? colors.red : colors.ink2} />
              <Body style={{ fontWeight: '700', flex: 1 }}>Scale: {s.line}</Body>
            </HStack>
            {s.axles ? <Muted>{s.axles}</Muted> : null}
            {s.overweight ? <Body style={{ color: colors.red, fontWeight: '600' }}>{s.warning}</Body> : null}
          </Card>
        );
      })}
    </View>
  );
}

/** Office review of an extra: what the receipt says next to what the driver typed. */
export function ReadAmountNote({ a }: { a: Accessorial }) {
  const line = readAmountLine(a.reading, a.amountPaid);
  if (!line) return null;
  return (
    <Card style={{ gap: 4, backgroundColor: line.mismatch ? colors.amberSoft : colors.blueSoft, borderColor: line.mismatch ? colors.amber : colors.blueSoft }}>
      <HStack gap={8}>
        <Icon name={line.mismatch ? 'alert-circle' : 'sparkles'} size={16} color={line.mismatch ? colors.amber : colors.blue} />
        <Body style={{ flex: 1, fontWeight: '700', color: line.mismatch ? colors.amber : colors.blue }}>{line.text}</Body>
      </HStack>
      {line.mismatch ? <Muted>Doesn't match the driver's amount. Check the receipt before approving.</Muted> : null}
      {line.unsure ? <Muted>The reader wasn't sure about this amount.</Muted> : null}
    </Card>
  );
}
