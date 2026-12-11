// Templates for HaulBook's own documents (invoice page, driver pay statement, packet cover) as editable Word files,
// and the starter documents for the company Documents area. Pure: no database, no CLI.
import type { Line as InvoiceLine } from './billing';
import { DOC_LABELS } from './billing';
import type { Statement } from './settlements';
import { F, L, P, buildDocx, type Block } from './docx';

export type TemplateKind = 'invoice' | 'statement' | 'packet_cover';
export const TEMPLATE_KINDS: TemplateKind[] = ['invoice', 'statement', 'packet_cover'];
export const isTemplateKind = (k: unknown): k is TemplateKind => typeof k === 'string' && (TEMPLATE_KINDS as string[]).includes(k);

export interface FieldDoc { name: string; about: string }
export interface TemplateDef { kind: TemplateKind; label: string; about: string; fileName: string; fields: FieldDoc[]; notes: string[] }

const MAX_LINES = 10;
const numbered = (prefix: string, what: string): FieldDoc[] => [
  { name: `${prefix}1Description`, about: `${what} 1 description (up to ${MAX_LINES}: ${prefix}1… ${prefix}${MAX_LINES})` },
  { name: `${prefix}1Detail`, about: `${what} 1 detail, e.g. "3 h x $50.00"` },
  { name: `${prefix}1Amount`, about: `${what} 1 amount` },
];

export const TEMPLATES: Record<TemplateKind, TemplateDef> = {
  invoice: {
    kind: 'invoice',
    label: 'Invoice',
    about: 'The first page of every invoice packet.',
    fileName: 'invoice-template.docx',
    fields: [
      { name: 'InvoiceNumber', about: 'Invoice number, e.g. INV-1042' },
      { name: 'InvoiceDate', about: 'Invoice date (the day it is sent)' },
      { name: 'CompanyName', about: 'Your company name' },
      { name: 'CompanyMC', about: 'Your MC number' },
      { name: 'RemitTo', about: 'Who gets paid: your factor, or you when you bill brokers directly' },
      { name: 'BrokerName', about: 'Bill to: broker name' },
      { name: 'BrokerEmail', about: "Broker's billing email" },
      { name: 'BrokerMC', about: "Broker's MC number" },
      { name: 'LoadNumber', about: 'Load number' },
      { name: 'PickupNumber', about: 'Pickup number' },
      { name: 'PickupCity', about: 'Pickup city' },
      { name: 'DeliveryCity', about: 'Delivery city' },
      { name: 'Route', about: 'Pickup city -> delivery city' },
      { name: 'PickupDate', about: 'Pickup date' },
      { name: 'DeliveredDate', about: 'Delivery date' },
      { name: 'LineDescriptions', about: 'Every charge, one per line (line haul, detention, ...)' },
      { name: 'LineAmounts', about: 'The amounts of those charges, one per line' },
      ...numbered('Line', 'Charge'),
      { name: 'LineCount', about: 'How many charges' },
      { name: 'Total', about: 'Total due' },
      { name: 'Footer', about: 'The note under the total ("Remit to ... attached.")' },
    ],
    notes: ['Charges after the tenth are only in LineDescriptions and LineAmounts.'],
  },
  statement: {
    kind: 'statement',
    label: 'Driver pay statement',
    about: "The driver's weekly settlement statement (English copy).",
    fileName: 'driver-statement-template.docx',
    fields: [
      { name: 'CompanyName', about: 'Your company name' },
      { name: 'CompanyMC', about: 'Your MC number' },
      { name: 'StatementNumber', about: 'Statement number' },
      { name: 'DriverName', about: 'Driver name' },
      { name: 'PayType', about: 'employee, contractor or owner-operator' },
      { name: 'WeekStart', about: 'First day of the pay week' },
      { name: 'WeekEnd', about: 'Last day of the pay week' },
      { name: 'Status', about: 'Approved - not paid yet, or Paid (date, method)' },
      { name: 'PayLines', about: 'Loads and extras paid, one per line' },
      { name: 'PayAmounts', about: 'Their amounts, one per line' },
      { name: 'ReimbursementLines', about: 'Reimbursements (not pay), one per line' },
      { name: 'ReimbursementAmounts', about: 'Their amounts' },
      { name: 'DeductionLines', about: 'Deductions, one per line' },
      { name: 'DeductionAmounts', about: 'Their amounts' },
      { name: 'AdjustmentLines', about: 'Adjustments, one per line' },
      { name: 'AdjustmentAmounts', about: 'Their amounts' },
      { name: 'GrossPay', about: 'Gross pay' },
      { name: 'Reimbursements', about: 'Reimbursements total' },
      { name: 'Deductions', about: 'Deductions total (shown negative)' },
      { name: 'NetPay', about: 'Net pay' },
      { name: 'Footer', about: '"HaulBook calculates this statement. Your carrier pays it."' },
    ],
    notes: ['Spanish copies for drivers keep the built-in layout.', 'Office notes and held loads never appear on the statement.'],
  },
  packet_cover: {
    kind: 'packet_cover',
    label: 'Packet cover',
    about: 'An optional cover page in front of each invoice packet. Off until you customize it.',
    fileName: 'packet-cover-template.docx',
    fields: [
      { name: 'CompanyName', about: 'Your company name' },
      { name: 'CompanyMC', about: 'Your MC number' },
      { name: 'RemitTo', about: 'Who gets paid' },
      { name: 'InvoiceNumber', about: 'Invoice number' },
      { name: 'InvoiceDate', about: 'Invoice date' },
      { name: 'BrokerName', about: 'Broker name' },
      { name: 'BrokerMC', about: "Broker's MC number" },
      { name: 'LoadNumber', about: 'Load number' },
      { name: 'PickupNumber', about: 'Pickup number' },
      { name: 'Route', about: 'Pickup city -> delivery city' },
      { name: 'PickupDate', about: 'Pickup date' },
      { name: 'DeliveredDate', about: 'Delivery date' },
      { name: 'Total', about: 'Total due' },
      { name: 'Contents', about: "What's in the packet, one item per line" },
    ],
    notes: ['The built-in packet has no cover page; Reset to default removes it again.'],
  },
};

// ---------------------------------------------------------------- formatting (same as the pdf-lib output)
export const money = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const day = (iso?: string, tz = 'America/Chicago') => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: tz }) : '-');
const dayOnly = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const plain = (s: string) => s.replace(/→/g, '->');
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

export interface InvoiceData {
  company: { name: string; mcNumber: string; factorName: string };
  broker?: { name?: string; email?: string; mc?: string };
  load: { loadNumber: string; pickupNumber?: string; pickupCity: string; deliveryCity: string; pickupAt?: string; deliveredAt?: string; deliveryAt?: string };
  invoice: { number: string; lines: InvoiceLine[]; total: number; date: string };
  docs?: { type: string; esign?: unknown }[];
}

/** Merge record for the invoice page: every value the built-in invoice page shows. */
export function invoiceRecord(p: InvoiceData): Record<string, string> {
  const r: Record<string, string> = {
    InvoiceNumber: p.invoice.number,
    InvoiceDate: day(p.invoice.date),
    CompanyName: p.company.name,
    CompanyMC: p.company.mcNumber ?? '',
    RemitTo: p.company.factorName || p.company.name,
    BrokerName: p.broker?.name ?? '',
    BrokerEmail: p.broker?.email ?? '',
    BrokerMC: p.broker?.mc ?? '',
    LoadNumber: p.load.loadNumber,
    PickupNumber: p.load.pickupNumber || '-',
    PickupCity: p.load.pickupCity,
    DeliveryCity: p.load.deliveryCity,
    Route: `${p.load.pickupCity} -> ${p.load.deliveryCity}`,
    PickupDate: day(p.load.pickupAt),
    DeliveredDate: day(p.load.deliveredAt ?? p.load.deliveryAt),
    LineDescriptions: p.invoice.lines.map((l) => plain(l.detail ? `${l.label} - ${l.detail}` : l.label)).join('\n'),
    LineAmounts: p.invoice.lines.map((l) => money(l.amount)).join('\n'),
    LineCount: String(p.invoice.lines.length),
    Total: money(p.invoice.total),
    Footer: `Remit to ${p.company.factorName || p.company.name}. Rate confirmation and signed proof of delivery are attached.`,
  };
  for (let i = 0; i < MAX_LINES; i++) {
    const l = p.invoice.lines[i];
    r[`Line${i + 1}Description`] = l ? plain(l.label) : '';
    r[`Line${i + 1}Detail`] = l?.detail ? plain(l.detail) : '';
    r[`Line${i + 1}Amount`] = l ? money(l.amount) : '';
  }
  return r;
}

/** Merge record for the packet cover. */
export function coverRecord(p: InvoiceData): Record<string, string> {
  const inv = invoiceRecord(p);
  const contents = [`Invoice ${p.invoice.number}`, ...(p.docs ?? []).map((d) => `${DOC_LABELS[d.type] ?? d.type}${(d.type === 'pod' || d.type === 'bol') && d.esign ? ' (e-signed)' : ''}`)];
  const pick = ['CompanyName', 'CompanyMC', 'RemitTo', 'InvoiceNumber', 'InvoiceDate', 'BrokerName', 'BrokerMC', 'LoadNumber', 'PickupNumber', 'Route', 'PickupDate', 'DeliveredDate', 'Total'];
  return { ...Object.fromEntries(pick.map((k) => [k, inv[k]])), Contents: contents.join('\n') };
}

const PAY_TYPE: Record<string, string> = { employee: 'employee', contractor: 'contractor', owner_operator: 'owner-operator' };
const METHOD: Record<string, string> = { direct_deposit: 'direct deposit', check: 'check', payroll: 'payroll', other: 'other' };

/** Merge record for the driver statement (the driver-safe statement: no office notes or holds). */
export function statementRecord(c: { name: string; mcNumber: string }, s: Pick<Statement, 'number' | 'driverName' | 'payType' | 'periodStart' | 'periodEnd' | 'status' | 'paidAt' | 'paidMethod' | 'paidRef' | 'lines' | 'gross' | 'reimbursements' | 'deductions' | 'net'>): Record<string, string> {
  const of = (kinds: string[]) => s.lines.filter((l) => kinds.includes(l.kind));
  const desc = (l: Statement['lines'][number]) => plain(l.detail ? `${l.label} - ${l.detail}` : l.label);
  const status = s.status === 'paid'
    ? `Paid ${s.paidAt ? new Date(s.paidAt).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) : ''}${s.paidMethod ? `, ${METHOD[s.paidMethod] ?? s.paidMethod}` : ''}${s.paidRef ? ` (${s.paidRef})` : ''}`.trim()
    : s.status === 'approved' ? 'Approved - Not paid yet' : s.status === 'draft' ? 'Draft - not approved yet' : s.status;
  const pair = (name: string, kinds: string[]) => ({ [`${name}Lines`]: of(kinds).map(desc).join('\n'), [`${name}Amounts`]: of(kinds).map((l) => money(l.amount)).join('\n') });
  const pay = of(['load', 'extra']);
  return {
    CompanyName: c.name,
    CompanyMC: c.mcNumber ?? '',
    StatementNumber: s.number,
    DriverName: s.driverName,
    PayType: s.payType ? PAY_TYPE[s.payType] ?? s.payType : '',
    WeekStart: dayOnly(s.periodStart),
    WeekEnd: dayOnly(addDays(s.periodEnd, -1)),
    Status: status,
    PayLines: pay.map(desc).join('\n'),
    PayAmounts: pay.map((l) => money(l.amount)).join('\n'),
    ...pair('Reimbursement', ['reimbursement']),
    ...pair('Deduction', ['deduction']),
    ...pair('Adjustment', ['adjustment']),
    GrossPay: money(s.gross),
    Reimbursements: money(s.reimbursements),
    Deductions: money(-s.deductions),
    NetPay: money(s.net),
    Footer: 'HaulBook calculates this statement. Your carrier pays it.',
  };
}

// ---------------------------------------------------------------- sample data for "Preview with a sample load"
export const SAMPLE_INVOICE = (company: { name: string; mcNumber: string; factorName: string }): InvoiceData => ({
  company,
  broker: { name: 'Sample Logistics LLC', email: 'ap@sample-logistics.example', mc: 'MC-000000' },
  load: { loadNumber: 'SAMPLE-1001', pickupNumber: 'PU 55377', pickupCity: 'Dallas, TX', deliveryCity: 'Atlanta, GA', pickupAt: '2026-12-14T14:00:00Z', deliveredAt: '2026-12-15T21:30:00Z' },
  invoice: {
    number: 'INV-SAMPLE',
    date: new Date().toISOString(),
    lines: [
      { kind: 'linehaul', label: 'Line haul', detail: 'Dallas → Atlanta', amount: 2450 },
      { kind: 'accessorial', label: 'Detention', detail: '3 h x $50.00', amount: 150 },
      { kind: 'accessorial', label: 'Lumper', detail: 'Receipt attached', amount: 85 },
    ],
    total: 2685,
  },
  docs: [{ type: 'rate_con' }, { type: 'pod', esign: {} }, { type: 'bol' }],
});

export const SAMPLE_STATEMENT: Parameters<typeof statementRecord>[1] = {
  number: 'S-SAMPLE', driverName: 'Sample Driver', payType: 'contractor', periodStart: '2026-12-07', periodEnd: '2026-12-14', status: 'approved',
  lines: [
    { key: 'a', kind: 'load', label: 'Load #SAMPLE-1001', detail: 'Dallas, TX -> Atlanta, GA', amount: 900 },
    { key: 'b', kind: 'extra', label: 'Detention', detail: 'Load #SAMPLE-1001', amount: 75 },
    { key: 'c', kind: 'reimbursement', label: 'Fuel paid by driver', amount: 212.4 },
    { key: 'd', kind: 'deduction', label: 'Advance', amount: -100 },
  ],
  gross: 975, reimbursements: 212.4, deductions: 100, net: 1087.4,
};

// ---------------------------------------------------------------- default .docx templates (same content as the pdf-lib pages)
const GREY = '8A8F99';
const cell = (...parts: Parameters<typeof L>) => [L(...parts)];

export function defaultTemplate(kind: TemplateKind): Uint8Array {
  const b: Block[] = [];
  if (kind === 'invoice') {
    b.push({ table: { widths: [5040, 5040], borders: false, rows: [{ cells: [[P('INVOICE', { bold: true, size: 26, spaceAfter: 0 })], [{ parts: [F('InvoiceNumber')], bold: true, size: 14, align: 'right', spaceAfter: 2 }, { parts: ['Date ', F('InvoiceDate')], align: 'right' }]] }] } });
    b.push({ table: { widths: [3360, 3360, 3360], borders: false, rows: [
      { cells: [[P('FROM', { bold: true, size: 8, color: GREY, spaceAfter: 2 })], [P('BILL TO', { bold: true, size: 8, color: GREY, spaceAfter: 2 })], [P('LOAD', { bold: true, size: 8, color: GREY, spaceAfter: 2 })]] },
      { cells: [
        [{ parts: [F('CompanyName')], bold: true, spaceAfter: 0 }, { parts: [F('CompanyMC')], spaceAfter: 0 }],
        [{ parts: [F('BrokerName')], bold: true, spaceAfter: 0 }, { parts: [F('BrokerEmail')], spaceAfter: 0 }, { parts: [F('BrokerMC')], spaceAfter: 0 }],
        [{ parts: ['#', F('LoadNumber')], bold: true, spaceAfter: 0 }, { parts: ['Pickup ', F('PickupNumber')], spaceAfter: 0 }, { parts: ['Delivered ', F('DeliveredDate')], spaceAfter: 0 }],
      ] },
    ] } });
    b.push({ parts: [F('Route')], bold: true, size: 11, spaceAfter: 10 });
    b.push({ table: { widths: [7280, 2800], rows: [
      { header: true, cells: [[P('DESCRIPTION', { bold: true, size: 8, color: GREY, spaceAfter: 0 })], [{ parts: ['AMOUNT'], bold: true, size: 8, align: 'right', spaceAfter: 0 }]] },
      { cells: [[{ parts: [F('LineDescriptions')], spaceAfter: 0 }], [{ parts: [F('LineAmounts')], align: 'right', spaceAfter: 0 }]] },
      { cells: [[P('Total due', { bold: true, size: 14, spaceAfter: 0 })], [{ parts: [F('Total')], bold: true, size: 16, align: 'right', spaceAfter: 0 }]] },
    ] } });
    b.push({ parts: [F('Footer')], size: 9, color: GREY });
  } else if (kind === 'statement') {
    b.push({ table: { widths: [6080, 4000], borders: false, rows: [{ cells: [[{ parts: [F('CompanyName')], bold: true, size: 16, spaceAfter: 0 }, { parts: [F('CompanyMC')], size: 9, color: GREY }], [{ parts: ['Statement #', F('StatementNumber')], bold: true, size: 12, align: 'right' }]] }] } });
    b.push(P('Driver pay statement', { bold: true, size: 13, spaceAfter: 4 }));
    b.push(L('Driver: ', F('DriverName'), ' (', F('PayType'), ')'));
    b.push(L('Pay week: ', F('WeekStart'), ' - ', F('WeekEnd')));
    b.push({ parts: [F('Status')], bold: true, spaceAfter: 12 });
    for (const [title, name] of [['Pay', 'Pay'], ['Reimbursements (not pay)', 'Reimbursement'], ['Deductions', 'Deduction'], ['Adjustments', 'Adjustment']] as const) {
      b.push({ table: { widths: [7280, 2800], rows: [
        { header: true, cells: [[P(title, { bold: true, size: 11, spaceAfter: 0 })], [P('', { spaceAfter: 0 })]] },
        { cells: [[{ parts: [F(`${name}Lines`)], spaceAfter: 0 }], [{ parts: [F(`${name}Amounts`)], align: 'right', spaceAfter: 0 }]] },
      ] } });
    }
    b.push({ table: { widths: [7280, 2800], borders: false, rows: [
      { cells: cellPair('Gross pay', 'GrossPay') },
      { cells: cellPair('Reimbursements (not pay)', 'Reimbursements') },
      { cells: cellPair('Deductions', 'Deductions') },
      { cells: [[P('Net pay', { bold: true, size: 12, spaceAfter: 0 })], [{ parts: [F('NetPay')], bold: true, size: 12, align: 'right', spaceAfter: 0 }]] },
    ] } });
    b.push({ parts: [F('Footer')], size: 8, color: GREY });
  } else {
    b.push(P('INVOICE PACKET', { bold: true, size: 26, spaceAfter: 2 }));
    b.push({ parts: [F('CompanyName'), '  ·  ', F('CompanyMC')], size: 12, color: GREY, spaceAfter: 24 });
    b.push({ table: { widths: [3000, 7080], borders: false, rows: [
      ['Invoice', 'InvoiceNumber'], ['Date', 'InvoiceDate'], ['Bill to', 'BrokerName'], ['Broker MC', 'BrokerMC'], ['Load', 'LoadNumber'], ['Pickup number', 'PickupNumber'],
      ['Route', 'Route'], ['Picked up', 'PickupDate'], ['Delivered', 'DeliveredDate'], ['Total due', 'Total'], ['Remit to', 'RemitTo'],
    ].map(([k, f]) => ({ cells: [[P(k, { color: GREY, spaceAfter: 0 })], [{ parts: [F(f)], bold: true, spaceAfter: 0 }]] })) } });
    b.push(P('In this packet', { bold: true, size: 11, spaceBefore: 12, spaceAfter: 4 }));
    b.push(L(F('Contents')));
  }
  return buildDocx(b, { title: TEMPLATES[kind].label });
  function cellPair(label: string, field: string) {
    return [cell(label), [{ parts: [F(field)], align: 'right' as const, spaceAfter: 0 }]];
  }
}

// ---------------------------------------------------------------- starter documents for the Documents area
export const DOC_KINDS = ['letter', 'agreement', 'carrier_packet', 'form', 'other'] as const;
export type DocKind = (typeof DOC_KINDS)[number];

export const STARTERS: { key: string; name: string; kind: DocKind; about: string }[] = [
  { key: 'blank', name: 'Blank document', kind: 'other', about: 'An empty page.' },
  { key: 'broker_letter', name: 'Letter to a broker', kind: 'letter', about: 'Company letterhead and a short letter to fill in.' },
  { key: 'driver_agreement', name: 'Driver agreement (outline)', kind: 'agreement', about: 'Headings to fill in. Have a lawyer review it before anyone signs.' },
  { key: 'carrier_packet_cover', name: 'Carrier packet cover', kind: 'carrier_packet', about: 'Cover sheet for the setup packet you send new brokers.' },
];

export function starterDocx(key: string, co: { name: string; mcNumber: string; email?: string }): Uint8Array | null {
  const head: Block[] = [P(co.name || 'Your company', { bold: true, size: 16, spaceAfter: 0 }), P([co.mcNumber, co.email].filter(Boolean).join('  ·  ') || 'MC number  ·  phone  ·  email', { color: GREY, size: 9, spaceAfter: 18 })];
  const today = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  let b: Block[];
  switch (key) {
    case 'blank':
      b = [P('')];
      break;
    case 'broker_letter':
      b = [...head, P(today), P('[Broker name]', { spaceAfter: 0 }), P('[Attn: name]', { spaceAfter: 0 }), P('[Address]', { spaceAfter: 14 }), P('Re: [Load number / subject]', { bold: true }), P('Dear [name],'),
        P('[Write your letter here.]'), P('Thank you,', { spaceBefore: 12 }), P('[Your name]', { spaceAfter: 0 }), P(co.name || '[Company]')];
      break;
    case 'driver_agreement':
      b = [P('DRAFT OUTLINE - HAVE A LAWYER REVIEW THIS BEFORE USE', { bold: true, color: 'B3261E', spaceAfter: 4 }),
        P('This is a list of headings, not legal advice and not a finished contract. Laws differ by state and by how the driver is paid (employee, contractor, owner-operator lease). A lawyer should write or review the final text.', { italic: true, size: 9, color: GREY, spaceAfter: 14 }),
        ...head, P('Driver agreement', { bold: true, size: 14 }),
        ...[
          ['Parties', 'Company name and MC/USDOT number; driver name, address and CDL number.'],
          ['Start date and term', 'When it starts; how either side can end it and with how much notice.'],
          ['How the driver is paid', 'Per mile, percentage of the load, or hourly; when statements and pay go out; what counts as a loaded mile.'],
          ['Extras', 'Detention, layover, extra stops, TONU: what the driver gets for each.'],
          ['Deductions and advances', 'What can be deducted (advances, escrow, fuel, chargebacks), how much at most, and how the driver is told.'],
          ['Escrow', 'Amount, how it builds up, when it is paid back.'],
          ['Equipment', 'Whose truck and trailer; who pays for fuel, tolls, repairs and insurance.'],
          ['Paperwork', 'Rate confirmations, bills of lading, signed PODs and receipts: how and how fast they are sent.'],
          ['Safety and compliance', 'Hours of service, drug and alcohol testing, inspections, accidents and tickets.'],
          ['Ending the agreement', 'Final settlement, return of equipment and cards.'],
          ['Signatures', 'Company and driver, with dates.'],
        ].flatMap(([h, t]): Block[] => [P(h, { bold: true, spaceBefore: 8, spaceAfter: 2 }), P(`[${t}]`)])];
      break;
    case 'carrier_packet_cover':
      b = [P('CARRIER PACKET', { bold: true, size: 26, spaceAfter: 2 }), P(co.name || '[Company]', { bold: true, size: 14, spaceAfter: 0 }), P(co.mcNumber || '[MC number]  ·  [USDOT number]', { color: GREY, spaceAfter: 18 }),
        P('Contact', { bold: true, spaceAfter: 2 }), P('[Dispatch name, phone, email]'), P('[Billing / factoring company and remit-to address]'),
        P('In this packet', { bold: true, spaceBefore: 12, spaceAfter: 2 }),
        ...['Operating authority (MC certificate)', 'Certificate of insurance (auto liability and cargo)', 'W-9', 'Notice of assignment (factoring), if you use a factor', 'Signed broker-carrier agreement'].map((t) => P(`[ ] ${t}`, { spaceAfter: 2 }))];
      break;
    default:
      return null;
  }
  return buildDocx(b, { title: STARTERS.find((s) => s.key === key)?.name ?? 'Document' });
}
