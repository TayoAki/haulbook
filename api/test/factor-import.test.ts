// Factor statement import. Seam 1 (in process): reading CSV and Excel files, guessing columns, statuses, and the
// three matching tiers. Seam 2 (HTTP): a CSV funding notice and an Excel remittance report (fixtures in
// test/fixtures/factor) applied to exported / submitted invoices: funded, paid, short paid, chargeback and recourse,
// the same file twice, a retried apply, the saved column map, undo (with an invoice changed since), the audit trail
// and Today. Seam 3: a statement emailed from the factor's address waits as a pending import (fake Resend,
// FAKE_RESEND_PORT; skipped when the API has no inbound email set up).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHmac } from 'node:crypto';
import { day, findHeader, guessMapping, kindOf, matchRow, money, planRows, readRows, type Candidate, type StatementRow } from '../src/factor-import';
import { readXlsx } from '../src/xlsx';
import { zip } from '../src/zip';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const FIX = `${import.meta.dir}/fixtures/factor`;
const db = new SQL(Bun.env.DATABASE_URL ?? 'postgres://hb:hb@127.0.0.1:5432/haulbook_sim');
afterAll(() => db.close());

async function call(method: string, path: string, token = '', body?: unknown, headers: Record<string, string> = {}) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : isForm ? body : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
const rnd = () => Math.random().toString(36).slice(2, 8);
const b64 = async (path: string) => Buffer.from(await Bun.file(path).arrayBuffer()).toString('base64');

// ---------------------------------------------------------------- seam 1: reading and matching

/** A small .xlsx the way Excel writes it: shared strings, a custom date format, cells out of order. */
function excelLike() {
  const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>
    <row r="2"><c r="A2" t="s"><v>4</v></c><c r="C2" s="1"><v>46357</v></c><c r="B2"><v>1250.5</v></c><c r="D2" t="str"><f>"Fun"&amp;"ded"</f><v>Funded</v></c></row>
  </sheetData></worksheet>`;
  const strings = ['Invoice #', 'Advance', 'Funded Date', 'Status', 'INV-7 &amp; co'];
  return zip([
    { name: '[Content_Types].xml', data: '<Types/>' },
    { name: 'xl/workbook.xml', data: '<workbook xmlns:r="r"><sheets><sheet name="Data" sheetId="1" r:id="rId9"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="rId9" Target="worksheets/data.xml"/></Relationships>' },
    { name: 'xl/worksheets/data.xml', data: sheet },
    { name: 'xl/sharedStrings.xml', data: `<sst>${strings.map((s, i) => (i === 3 ? `<si><r><t>Sta</t></r><r><t>tus</t></r></si>` : `<si><t>${s}</t></si>`)).join('')}</sst>` },
    { name: 'xl/styles.xml', data: '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="d-mmm-yy"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>' },
  ]);
}

const cand = (o: Partial<Candidate>): Candidate => ({
  id: `i_${rnd()}`, number: 'INV-1', qboDocNumber: null, loadNumber: 'L-1', pickupNumber: '', brokerName: 'Bluewater Logistics LLC', total: 1000,
  status: 'sent', sentAt: '2026-11-01T15:00:00.000Z', exportedAt: null, createdAt: '2026-11-01T15:00:00.000Z', fundedAt: null, paidAt: null, factorProblem: null, ...o,
});
const srow = (o: Partial<StatementRow>): StatementRow => ({
  line: 2, invoiceNumber: '', loadNumber: '', scheduleNumber: '', debtor: '', status: 'Purchased', invoiceAmount: null, advance: null, reserve: null, fees: null,
  paidAmount: null, fundedDate: null, paidDate: null, date: null, kind: 'funded', ...o,
});

describe('reading statements', () => {
  test('Excel: the first sheet through the workbook, shared strings (with rich text), dates by format, cached formula values', () => {
    const t = readXlsx(excelLike());
    expect(t).toEqual([['Invoice #', 'Advance', 'Funded Date', 'Status'], ['INV-7 & co', '1250.5', '2026-12-01', 'Funded']]);
  });

  test('Excel saved by another program (fixture): title rows above the header, a total row dropped', async () => {
    const t = readXlsx(new Uint8Array(await Bun.file(`${FIX}/remittance.xlsx`).arrayBuffer()));
    const h = findHeader(t);
    expect(h).toBe(3);
    const m = guessMapping(t[h]);
    expect(m).toEqual({ invoiceNumber: 'Invoice No', loadNumber: 'PO Number', debtor: 'Customer', invoiceAmount: 'Invoice Amt', paidAmount: 'Amount Paid', reserve: 'Reserve Released', paidDate: 'Payment Date', status: 'Transaction Type' });
    const rows = readRows(t, h, m);
    expect(rows.map((r) => [r.invoiceNumber, r.kind, r.paidAmount, r.paidDate])).toEqual([
      ['INV-1001', 'paid', 2500, '2026-12-08'], ['INV-1002', 'paid', 2900, '2026-12-08'], ['1004', 'chargeback', null, '2026-12-09'], ['INV-1005', 'chargeback', 2750, '2026-12-09'],
    ]);
  });

  test('column guessing for other factor layouts', () => {
    expect(guessMapping(['Sched No', 'Client Invoice #', 'Reference', 'Account Debtor', 'Face Amount', 'Net Funds', 'Discount Fee', 'Reserve Amount', 'Date Funded', 'Item Status']))
      .toEqual({ scheduleNumber: 'Sched No', invoiceNumber: 'Client Invoice #', loadNumber: 'Reference', debtor: 'Account Debtor', invoiceAmount: 'Face Amount', advance: 'Net Funds', fees: 'Discount Fee', reserve: 'Reserve Amount', fundedDate: 'Date Funded', status: 'Item Status' });
    expect(guessMapping(['Inv Amt', 'Collected', 'Closed Date', 'PO #'])).toEqual({ invoiceAmount: 'Inv Amt', paidAmount: 'Collected', paidDate: 'Closed Date', loadNumber: 'PO #' });
  });

  test('amounts, dates and statuses in the words factors use', () => {
    expect([money('$2,425.00'), money('(36.00)'), money('-19.98'), money(''), money('n/a')]).toEqual([2425, -36, -19.98, null, null]);
    expect([day('12/1/26'), day('2026-12-01'), day('46357'), day('Dec 3, 2026'), day('')]).toEqual(['2026-12-01', '2026-12-01', '2026-12-01', '2026-12-03', null]);
    const k = (s: string) => kindOf(s, { advance: null, paidAmount: null });
    expect(['Purchased', 'Funded', 'Advanced', 'Paid', 'Closed', 'Short Paid', 'Chargeback', 'Charge Back', 'Recourse', 'Unpaid', 'Open', 'Weird'].map(k))
      .toEqual(['funded', 'funded', 'funded', 'paid', 'paid', 'paid', 'chargeback', 'chargeback', 'chargeback', null, null, null]);
    expect(kindOf('', { advance: 900, paidAmount: null })).toBe('funded');
    expect(kindOf('', { advance: 900, paidAmount: 1000 })).toBe('paid');
  });
});

describe('matching tiers', () => {
  const a = cand({ number: 'INV-1042', loadNumber: 'BW-88907', pickupNumber: 'PU-55', total: 2500 });
  const b = cand({ number: 'INV-1043', loadNumber: 'SF-1201', total: 1800, brokerName: 'Summit Freight Inc' });
  const c = cand({ number: 'INV-1044', loadNumber: 'SF-1202', total: 1800, brokerName: 'Summit Freight Inc', sentAt: '2026-08-01T15:00:00.000Z', createdAt: '2026-08-01T15:00:00.000Z' });
  const list = [a, b, c];
  const tierOf = (r: StatementRow) => { const m = matchRow(r, list); return m && 'tier' in m ? [m.tier, m.invoice.number] : m; };

  test('1: invoice number, with or without the INV- prefix and punctuation', () => {
    expect(tierOf(srow({ invoiceNumber: 'inv 1042' }))).toEqual(['invoice', 'INV-1042']);
    expect(tierOf(srow({ invoiceNumber: '1042' }))).toEqual(['invoice', 'INV-1042']);
    expect(tierOf(srow({ invoiceNumber: '000001043' }))).toEqual(['invoice', 'INV-1043']);
  });
  test('2: load / PO number (or the pickup number) when the invoice number is missing or unknown', () => {
    expect(tierOf(srow({ invoiceNumber: 'X-77', loadNumber: 'bw88907' }))).toEqual(['load', 'INV-1042']);
    expect(tierOf(srow({ loadNumber: 'PU 55' }))).toEqual(['load', 'INV-1042']);
  });
  test('3: amount + broker + date window; two invoices fitting is "pick one", none is no match', () => {
    expect(tierOf(srow({ invoiceAmount: 2500, debtor: 'BLUEWATER LOGISTICS', fundedDate: '2026-11-03' }))).toEqual(['amount', 'INV-1042']);
    // 1800 to Summit: the November one only, by the date window (August's is too old).
    expect(tierOf(srow({ invoiceAmount: 1800, debtor: 'Summit Freight', fundedDate: '2026-11-04' }))).toEqual(['amount', 'INV-1043']);
    // Without a date both fit.
    const amb = matchRow(srow({ invoiceAmount: 1800, debtor: 'Summit Freight' }), list);
    expect(amb && 'ambiguous' in amb ? amb.ambiguous.map((x) => x.number).sort() : null).toEqual(['INV-1043', 'INV-1044']);
    // Wrong broker, or a date before the invoice went out: no match.
    expect(tierOf(srow({ invoiceAmount: 2500, debtor: 'Coyote', fundedDate: '2026-11-03' }))).toBeNull();
    expect(tierOf(srow({ invoiceAmount: 2500, debtor: 'Bluewater', fundedDate: '2026-10-01' }))).toBeNull();
    // Advance + fee + reserve add up to the invoice when there is no invoice amount column.
    expect(tierOf(srow({ advance: 2425, fees: 50, reserve: 25, debtor: 'Bluewater' }))).toEqual(['amount', 'INV-1042']);
  });
  test('plan: already funded / paid / imported rows do nothing; a picked invoice resolves "pick one"', () => {
    const funded = cand({ number: 'INV-2', loadNumber: 'L-2', fundedAt: '2026-11-02T12:00:00.000Z' });
    const paid = cand({ number: 'INV-3', loadNumber: 'L-3', status: 'paid' });
    const rows = [srow({ line: 2, invoiceNumber: 'INV-2' }), srow({ line: 3, invoiceNumber: 'INV-3', kind: 'paid', status: 'Paid' }), srow({ line: 4, invoiceAmount: 1800, debtor: 'Summit' }), srow({ line: 5, invoiceNumber: 'INV-1042', advance: 2400 }), srow({ line: 6, invoiceNumber: 'INV-1042', advance: 2400 })];
    const p = planRows('co', rows, [...list, funded, paid], new Set(), { 4: c.id });
    expect(p.map((r) => [r.action, r.note.split(', ')[0]])).toEqual([['none', 'Already funded'], ['none', 'Already paid'], ['fund', 'Funded $1,800.00'], ['fund', 'Funded $2,400.00'], ['none', 'Already imported']]);
    expect(p[2].match?.tier).toBe('picked');
    expect(planRows('co', [rows[3]], list, new Set([p[3].rowKey!]))[0].note).toBe('Already imported');
  });
});

// ---------------------------------------------------------------- seam 2: HTTP

let office = '';
const inv: Record<string, any> = {};
async function setupCompany() {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Factor Test ${rnd()}`, mcNumber: 'MC 1048837', name: 'Dana Biller', email: `factor-${rnd()}${rnd()}@fleet.example`, password: 'password123', factorName: 'Test Factoring' });
  expect(r.status).toBe(200);
  office = r.json.token;
  expect((await call('PATCH', '/settings', office, { billingMode: 'factor', factorMethod: 'export', factorName: 'RTS Financial', factorEmail: `funding@rts-${rnd()}.example` })).status).toBe(200);
  const bw = (await call('POST', '/brokers', office, { name: 'Bluewater Logistics LLC', email: 'ap@bluewater.example', mc: 'MC 712455' })).json.id;
  const sf = (await call('POST', '/brokers', office, { name: 'Summit Freight Inc', email: 'ap@summit.example', mc: 'MC 600100' })).json.id;
  const loads: [string, string, number][] = [['L-501', bw, 2500], ['L-502', sf, 3100], ['L-503', sf, 1800], ['L-504', bw, 2200], ['L-505', sf, 2750]];
  const ids: string[] = [];
  for (const [n, brokerId, rate] of loads) {
    const l = await call('POST', '/loads', office, { loadNumber: n, pickupNumber: `PU-${n}`, brokerId, pickupCity: 'Little Rock, AR', deliveryCity: 'Louisville, KY', pickupAt: '2026-11-20T14:00:00Z', deliveryAt: '2026-11-21T14:00:00Z', rate });
    expect(l.status).toBe(201);
    for (const type of ['rate_con', 'pod']) {
      const f = new FormData();
      f.set('type', type);
      f.append('samples', type === 'pod' ? 'pod' : 'ratecon');
      expect((await call('POST', `/loads/${l.json.id}/documents`, office, f)).status).toBe(201);
    }
    expect((await call('PATCH', `/loads/${l.json.id}`, office, { status: 'delivered', deliveredAt: '2026-11-21T16:00:00Z' })).status).toBe(200);
    ids.push(l.json.id);
  }
  const exp = await call('POST', '/packets/export', office, { loadIds: ids });
  expect(exp.status).toBe(201);
  for (const i of exp.json.invoices) inv[i.number] = i;
  expect(Object.keys(inv).sort()).toEqual(['INV-1001', 'INV-1002', 'INV-1003', 'INV-1004', 'INV-1005']);
  // Four uploaded to the factor's portal on Nov 28; INV-1003 never marked submitted.
  const sub = await call('POST', '/invoices/submitted', office, { invoiceIds: ['INV-1001', 'INV-1002', 'INV-1004', 'INV-1005'].map((n) => inv[n].id), reference: 'S-7781', submittedOn: '2026-11-28' });
  expect(sub.status).toBe(200);
}
const invoices = async () => Object.fromEntries(((await call('GET', '/snapshot', office)).json.invoices as any[]).map((i) => [i.number, i]));

describe('factor statement import (HTTP)', () => {
  let csvImport = '', xlsxImport = '';
  beforeAll(setupCompany);

  test('CSV funding notice: preview guesses the columns and matches by invoice #, load # and amount + broker', async () => {
    const r = await call('POST', '/factor/imports', office, { filename: 'rts-funding.csv', file: await b64(`${FIX}/rts-funding.csv`) });
    expect(r.status).toBe(201);
    csvImport = r.json.id;
    expect(r.json.factor).toBe('RTS Financial');
    expect(r.json.layout).toBe('guessed');
    expect(r.json.mapping.advance).toBe('Advance');
    expect(r.json.rows.map((x: any) => [x.line, x.match?.number ?? null, x.match?.tier ?? null, x.action])).toEqual([
      [2, 'INV-1001', 'invoice', 'fund'], [3, 'INV-1002', 'load', 'fund'], [4, 'INV-1003', 'amount', 'fund'], [5, null, null, 'none'],
    ]);
    expect(r.json.rows[2].note).toContain('also marks it submitted');
    expect(r.json.counts).toMatchObject({ rows: 4, fund: 3, unmatched: 1 });
    // Nothing changed yet.
    expect((await invoices())['INV-1001'].fundedAt).toBeUndefined();
  });

  test('apply: funded with advance, date, fee and reserve; the exported one is marked submitted with the schedule #', async () => {
    const r = await call('POST', `/factor/imports/${csvImport}/apply`, office, {});
    expect(r.status).toBe(200);
    expect(r.json.status).toBe('applied');
    expect(r.json.summary).toMatchObject({ funded: 3, paid: 0, chargebacks: 0, skipped: 1 });
    const i = await invoices();
    expect(i['INV-1001']).toMatchObject({ fundedAmount: 2425, fundedFee: 50, reserveAmount: 25, status: 'sent' });
    expect(i['INV-1001'].fundedAt.slice(0, 10)).toBe('2026-12-01');
    expect(i['INV-1003']).toMatchObject({ status: 'sent', submissionRef: 'S-7781', fundedAmount: 1746, billedTo: 'factor' });
    expect(i['INV-1003'].dueAt).toBeTruthy();
    // A retried tap returns the first result and applies nothing again.
    const again = await call('POST', `/factor/imports/${csvImport}/apply`, office, {});
    expect(again.json.summary).toMatchObject({ funded: 3 });
    expect((await db`select count(*)::int as n from factor_applied where "importId" = ${csvImport}`)[0].n).toBe(3);
  });

  test('the same file again: every row "Already imported", the saved column map is used, nothing double-applies', async () => {
    const r = await call('POST', '/factor/imports', office, { filename: 'rts-funding (1).csv', csv: await Bun.file(`${FIX}/rts-funding.csv`).text() });
    expect(r.json.layout).toBe('saved');
    expect(r.json.sameFileAppliedAt).toBeTruthy();
    expect(r.json.rows.slice(0, 3).map((x: any) => x.note)).toEqual(['Already imported', 'Already imported', 'Already imported']);
    const a = await call('POST', `/factor/imports/${r.json.id}/apply`, office, {});
    expect(a.json.summary).toMatchObject({ funded: 0, skipped: 4 });
    expect((await invoices())['INV-1001'].fundedAmount).toBe(2425);
  });

  test('Excel remittance: paid, short paid with reserve released, chargeback and recourse flagged on the invoice and Today', async () => {
    const r = await call('POST', '/factor/imports', office, { filename: 'remittance.xlsx', file: await b64(`${FIX}/remittance.xlsx`), factor: 'RTS Financial' });
    expect(r.status).toBe(201);
    xlsxImport = r.json.id;
    expect(r.json.rows.map((x: any) => [x.match?.number, x.action])).toEqual([['INV-1001', 'pay'], ['INV-1002', 'pay'], ['INV-1004', 'chargeback'], ['INV-1005', 'chargeback']]);
    expect(r.json.rows[1].note).toBe('Paid $2,900.00, short $200.00, reserve released $31.00');
    const a = await call('POST', `/factor/imports/${xlsxImport}/apply`, office, {});
    expect(a.json.summary).toMatchObject({ paid: 2, chargebacks: 2, skipped: 0 });
    const snap = (await call('GET', '/snapshot', office)).json;
    const i = Object.fromEntries(snap.invoices.map((x: any) => [x.number, x]));
    expect(i['INV-1001']).toMatchObject({ status: 'paid', amountPaid: 2500 });
    expect((await db`select "paymentNote" from invoices where id = ${i['INV-1001'].id}`)[0].paymentNote).toBe('RTS Financial statement remittance.xlsx, reserve released $25.00');
    expect(i['INV-1001'].paidAt.slice(0, 10)).toBe('2026-12-08');
    expect(i['INV-1002']).toMatchObject({ status: 'paid', amountPaid: 2900 });
    expect(snap.loads.find((l: any) => l.id === i['INV-1001'].loadId).status).toBe('paid');
    expect(i['INV-1004'].factorProblem).toBe('Chargeback from RTS Financial $2,200.00 on 2026-12-09');
    expect(i['INV-1005'].factorProblem).toBe('Recourse from RTS Financial $2,750.00 on 2026-12-09');
    // Short pay shows in collections like a short "Mark paid".
    const today = await call('GET', '/reports/billing-speed/today', office);
    expect(today.json.factorProblems.map((p: any) => p.number).sort()).toEqual(['INV-1004', 'INV-1005']);
  });

  test('audit: who uploaded and applied each import, when, and the file itself', async () => {
    const r = await call('GET', '/factor/imports', office);
    const x = r.json.imports.find((m: any) => m.id === xlsxImport);
    expect(x).toMatchObject({ filename: 'remittance.xlsx', source: 'upload', status: 'applied', createdBy: 'Dana Biller', appliedBy: 'Dana Biller' });
    expect(Date.parse(x.appliedAt)).toBeGreaterThan(Date.now() - 60_000);
    const file = new Uint8Array(await (await fetch(x.fileUrl)).arrayBuffer());
    expect(Buffer.from(file).equals(Buffer.from(await Bun.file(`${FIX}/remittance.xlsx`).arrayBuffer()))).toBe(true);
    expect(r.json.fields.length).toBe(13);
  });

  test('undo: invoices go back, except one changed since; undone rows can be imported again', async () => {
    // The office cleared INV-1005's recourse flag by hand after the import.
    expect((await call('POST', `/invoices/${inv['INV-1005'].id}/factor-problem/clear`, office)).status).toBe(200);
    const u = await call('POST', `/factor/imports/${xlsxImport}/undo`, office);
    expect(u.status).toBe(200);
    expect(u.json).toMatchObject({ undone: 3, keptAsIs: ['INV-1005'] });
    const i = await invoices();
    expect(i['INV-1001']).toMatchObject({ status: 'sent', fundedAmount: 2425 });
    expect(i['INV-1001'].paidAt).toBeUndefined();
    expect(i['INV-1001'].amountPaid).toBeUndefined();
    expect(i['INV-1004'].factorProblem).toBeUndefined();
    const snap = (await call('GET', '/snapshot', office)).json;
    expect(snap.loads.find((l: any) => l.id === i['INV-1001'].loadId).status).toBe('invoiced');
    const list = (await call('GET', '/factor/imports', office)).json.imports;
    expect(list.find((m: any) => m.id === xlsxImport)).toMatchObject({ status: 'undone', undoneBy: 'Dana Biller' });
    // Undo again: nothing more.
    expect((await call('POST', `/factor/imports/${xlsxImport}/undo`, office)).json.undone).toBe(0);
    // Import it again: the three undone rows apply; INV-1005's row was never undone, so it stays imported.
    const re = await call('POST', '/factor/imports', office, { filename: 'remittance.xlsx', file: await b64(`${FIX}/remittance.xlsx`) });
    expect(re.json.rows.map((x: any) => x.action)).toEqual(['pay', 'pay', 'chargeback', 'none']);
    expect(re.json.rows[3].note).toBe('Already imported');
    const a = await call('POST', `/factor/imports/${re.json.id}/apply`, office, { skip: [7] });
    expect(a.json.summary).toMatchObject({ paid: 2, chargebacks: 0 });
    expect((await invoices())['INV-1004'].factorProblem).toBeUndefined();
  });

  test('a wrong column map is fixed in the preview; unreadable files are refused with a plain reason', async () => {
    const csv = 'Ref,Amt,When,What\nL-503,1800,12/03/2026,Paid\n';
    const r = await call('POST', '/factor/imports', office, { filename: 'odd.csv', csv, factor: 'Other Factor' });
    expect(r.json.mapping).toEqual({ loadNumber: 'Ref' });
    expect(r.json.problems.length).toBeGreaterThan(0);
    const p = await call('POST', `/factor/imports/${r.json.id}/preview`, office, { mapping: { loadNumber: 'Ref', paidAmount: 'Amt', paidDate: 'When', status: 'What' } });
    expect(p.json.problems).toEqual([]);
    expect(p.json.rows[0]).toMatchObject({ action: 'pay', paidDate: '2026-12-03' });
    expect(p.json.rows[0].match.number).toBe('INV-1003');
    // Discard the preview.
    expect((await call('POST', `/factor/imports/${r.json.id}/undo`, office)).json.status).toBe('deleted');
    expect((await call('POST', '/factor/imports', office, { filename: 'x.pdf', file: Buffer.from('%PDF-1.4 hello').toString('base64') })).json.error).toContain('PDF');
    expect((await call('POST', '/factor/imports', office, { filename: 'x.xlsx', file: Buffer.from('PK\x03\x04junkjunkjunk').toString('base64') })).status).toBe(422);
    expect((await call('POST', '/factor/imports', office, {})).status).toBe(422);
  });
});

// ---------------------------------------------------------------- seam 3: by email

const RESEND_PORT = Number(Bun.env.FAKE_RESEND_PORT ?? 4526);
const SECRET = Bun.env.RESEND_WEBHOOK_SECRET ?? 'whsec_aGF1bGJvb2stZjAxLXRlc3Qtd2ViaG9vay1zZWNyZXQ=';
describe('statement by email', () => {
  const inbox = new Map<string, { from: string; atts: { id: string; filename: string; content_type: string; bytes: Uint8Array }[] }>();
  let fake: ReturnType<typeof Bun.serve> | null = null;
  let inbound = false;
  beforeAll(async () => {
    inbound = !!(await call('GET', '/health')).json.inboundEmail;
    if (!inbound) return;
    fake = Bun.serve({
      port: RESEND_PORT,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.startsWith('/dl/')) {
          const [, , e, a] = u.pathname.split('/');
          const x = inbox.get(e)?.atts.find((y) => y.id === a);
          return x ? new Response(x.bytes) : new Response('gone', { status: 404 });
        }
        const m = u.pathname.match(/^\/emails\/receiving\/([^/]+)(\/attachments)?$/);
        const e = m ? inbox.get(m[1]) : undefined;
        if (!m || !e) return new Response('not found', { status: 404 });
        if (!m[2]) return Response.json({ object: 'email', id: m[1], from: e.from, to: [], subject: 'Remittance', text: '', html: '' });
        return Response.json({ object: 'list', has_more: false, data: e.atts.map((a) => ({ id: a.id, filename: a.filename, content_type: a.content_type, size: a.bytes.length, content_disposition: 'attachment', download_url: `http://127.0.0.1:${RESEND_PORT}/dl/${m[1]}/${a.id}` })) });
      },
    });
  });
  afterAll(() => fake?.stop());

  test("a CSV from the factor's domain waits as a pending import; nothing is applied and no rate con draft is made", async () => {
    if (!inbound) return;
    const s = (await call('GET', '/snapshot', office)).json.settings;
    const to = s.inboundEmail.address;
    const domain = s.factorEmail.split('@')[1];
    const emailId = `rcv_${rnd()}${rnd()}`;
    inbox.set(emailId, { from: `Reports <reports@${domain}>`, atts: [{ id: 'att_1', filename: 'Purchases 12-01.csv', content_type: 'text/csv', bytes: new Uint8Array(await Bun.file(`${FIX}/rts-funding.csv`).arrayBuffer()) }] });
    const body = JSON.stringify({ type: 'email.received', created_at: new Date().toISOString(), data: { email_id: emailId, from: `reports@${domain}`, to: [to], subject: 'Remittance', attachments: [{ id: 'att_1', filename: 'Purchases 12-01.csv', content_type: 'text/csv' }] } });
    const id = `msg_${rnd()}${rnd()}`, ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', Buffer.from(SECRET.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
    expect((await call('POST', '/integrations/resend/webhook', '', body, { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}`, 'content-type': 'application/json' })).status).toBe(200);
    let pending: any;
    for (let i = 0; i < 80 && !pending; i++) {
      await Bun.sleep(100);
      pending = (await call('GET', '/factor/imports', office)).json.imports.find((m: any) => m.source === 'email');
    }
    expect(pending).toMatchObject({ status: 'preview', filename: 'Purchases 12-01.csv', fromAddr: `reports@${domain}` });
    expect(pending.createdBy).toBe(`Email from reports@${domain}`);
    expect((await call('GET', '/reports/billing-speed/today', office)).json.pendingStatements).toBe(1);
    const p = await call('GET', `/factor/imports/${pending.id}`, office);
    expect(p.json.layout).toBe('saved');
    expect(p.json.rows[0].note).toBe('Already imported');
    expect((await call('GET', '/snapshot', office)).json.rateConDrafts ?? []).toHaveLength(0);
  }, 15_000);
});
