import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { Card, Field, Row } from './ui';
import { formatMoney } from '../lib/format';
import type { BooksAccount, BooksAccountType } from '../types';

/** Shared by the Books screen and its Expenses and Bank tabs (plan 17). */
export const money = (cents: number) => formatMoney(cents / 100 + 0); // + 0: never show -$0.00
export const TYPE_LABELS: Record<BooksAccountType, string> = { asset: 'Assets', liability: 'Liabilities', equity: 'Equity', income: 'Income', expense: 'Expenses' };
export const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
/** Dollars typed by a person ("1,250.00", "$40") -> cents; NaN when it isn't a number. */
export const typedCents = (s: string) => (s.trim() ? Math.round(Number(s.replace(/[$,\s]/g, '')) * 100) : 0);

/** Pick an account by typing part of its code or name. */
export function AccountPick({ label, accounts, value, onChange, allowAll, excludeControl }: { label: string; accounts: BooksAccount[]; value: string | null; onChange: (id: string | null) => void; allowAll?: boolean; excludeControl?: boolean }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const chosen = accounts.find((a) => a.id === value);
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return accounts.filter((a) => a.active && !(excludeControl && a.control) && (!needle || `${a.code} ${a.name}`.toLowerCase().includes(needle))).slice(0, 8);
  }, [accounts, q, excludeControl]);
  return (
    <View style={{ gap: 6 }}>
      <Card style={{ paddingVertical: 0 }}>
        <Row label={chosen ? `${chosen.code} · ${chosen.name}` : allowAll ? 'All accounts' : 'Pick an account'} sub={label} icon="list-outline" onPress={() => setOpen(!open)} last />
      </Card>
      {open ? (
        <Card style={{ gap: 6 }}>
          <Field label="Search" value={q} onChangeText={setQ} placeholder="Code or name, e.g. 5400 or repairs" autoFocus />
          {allowAll ? <Row label="All accounts" onPress={() => { onChange(null); setOpen(false); }} /> : null}
          {list.map((a, i) => <Row key={a.id} label={`${a.code} · ${a.name}`} sub={TYPE_LABELS[a.type]} onPress={() => { onChange(a.id); setOpen(false); setQ(''); }} last={i === list.length - 1} />)}
        </Card>
      ) : null}
    </View>
  );
}

