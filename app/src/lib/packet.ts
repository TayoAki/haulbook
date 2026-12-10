import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';
import type { Snapshot } from '../api';
import { DOC_LABELS } from './billing';
import { fmtDay, formatMoney } from './format';
import type { Invoice, Load } from '../types';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/**
 * One HTML document = invoice page + rate con pages + POD pages.
 * Printing it to PDF gives the factoring packet. The backend should own the final PDF;
 * this lets the office preview or share a packet before that exists.
 */
export function packetHtml(load: Load, invoice: Pick<Invoice, 'number' | 'lines' | 'total'>, data: Snapshot) {
  const broker = data.brokers.find((b) => b.id === load.brokerId);
  const s = data.settings;
  const docs = data.documents.filter((d) => d.loadId === load.id && (d.type === 'rate_con' || d.type === 'pod'));
  const pageImgs = docs
    .flatMap((d) => d.pages.map((p) => ({ label: DOC_LABELS[d.type], uri: p.uri })))
    .map(({ label, uri }) =>
      uri.startsWith('sample:')
        ? `<section class="page"><h2>${label}</h2><div class="ph">Scanned page (${esc(uri.slice(7))})</div></section>`
        : `<section class="page"><h2>${label}</h2><img src="${esc(uri)}"/></section>`,
    )
    .join('');
  const rows = invoice.lines
    .map((l) => `<tr><td><b>${esc(l.label)}</b>${l.detail ? `<br/><span>${esc(l.detail)}</span>` : ''}</td><td class="r">${formatMoney(l.amount)}</td></tr>`)
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"/><style>
  body{font-family:-apple-system,Helvetica,Arial,sans-serif;color:#16181D;margin:0}
  .page{padding:40px;page-break-after:always}
  h1{font-size:28px;margin:0}h2{font-size:16px;margin:0 0 12px}
  .meta{display:flex;justify-content:space-between;margin:24px 0;font-size:13px;line-height:1.5}
  table{width:100%;border-collapse:collapse;font-size:14px}td{padding:10px 0;border-bottom:1px solid #E2DED6}
  td span{color:#8A8F98;font-size:12px}.r{text-align:right}.tot td{font-size:18px;font-weight:800;border:0}
  img{width:100%;max-height:900px;object-fit:contain}.ph{height:700px;border:1px dashed #ccc;display:flex;align-items:center;justify-content:center;color:#999}
  </style></head><body>
  <section class="page">
    <h1>Invoice ${esc(invoice.number)}</h1>
    <div class="meta">
      <div><b>${esc(s.companyName)}</b><br/>${esc(s.mcNumber)}</div>
      <div><b>Bill to</b><br/>${esc(broker?.name ?? '')}<br/>${esc(broker?.email ?? '')}</div>
      <div><b>Load</b> #${esc(load.loadNumber)}<br/><b>Pickup</b> ${esc(load.pickupNumber || '—')}<br/><b>Delivered</b> ${load.deliveredAt ? fmtDay(load.deliveredAt) : '—'}</div>
    </div>
    <table>${rows}<tr class="tot"><td>Total</td><td class="r">${formatMoney(invoice.total)}</td></tr></table>
    <p style="font-size:12px;color:#8A8F98;margin-top:24px">Remit to ${esc(s.factorName)}. Packet includes rate confirmation and signed proof of delivery.</p>
  </section>${pageImgs}</body></html>`;
}

export async function previewPacket(html: string) {
  if (Platform.OS === 'web') {
    await Print.printAsync({ html });
    return;
  }
  const { uri } = await Print.printToFileAsync({ html });
  if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(uri, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf' });
}
