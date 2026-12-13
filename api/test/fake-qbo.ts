// A fake Intuit for the tests: the OAuth token and revoke endpoints plus the bits of the QuickBooks Online
// Accounting API HaulBook uses. One server per test process (port FAKE_QBO_PORT, default 4103), shared by every
// test file; each test uses its own realm (QuickBooks company).
// The API must run with QBO_API_BASE (and QBO_OAUTH_BASE, or it falls back to QBO_API_BASE) pointing here.

export interface Realm {
  id: string;
  companyName: string;
  invoices: Map<string, any>;
  customers: Map<string, any>;
  items: Map<string, any>;
  accounts: { Id: string; Name: string }[];
  creates: number;
  updates: number;
  attachments: number;
  reads: number;
  writes: number;
  reconciles: number;
  failNextAttach: boolean;
  /** The next call that matches gets this Intuit fault. */
  faultNext: null | { match: RegExp; status: number; code: string; message: string; detail?: string; tid: string };
  revoked: boolean;
  /** Books cutover: the trial balance (cents, + debit) and bills still open. */
  tb: { Id: string; Name: string; AccountType: string; cents: number }[];
  bills: any[];
}

const now = () => Date.now();
let seq = 100;
let books = 0;
const realms = new Map<string, Realm>();
const access = new Map<string, { realm: string; exp: number }>();
const refresh = new Map<string, { realm: string; used: boolean }>();

export const fake = {
  /** Calls to the token endpoint, by grant type. */
  tokenCalls: { authorization_code: 0, refresh_token: 0 },
  revokes: 0,
  /** expires_in handed out on the next token responses (seconds). */
  accessTtl: 3600,
  refreshTtl: 8_726_400,
  realm(id: string): Realm {
    let r = realms.get(id);
    if (!r) {
      r = {
        id, companyName: `Trucking Books ${++books}`, invoices: new Map(), customers: new Map(),
        items: new Map([['1', { Id: '1', Name: 'Freight', Type: 'Service' }], ['2', { Id: '2', Name: 'Linehaul', Type: 'Service' }]]),
        accounts: [{ Id: '9', Name: 'Freight Income' }, { Id: '10', Name: 'Other Income' }],
        creates: 0, updates: 0, attachments: 0, reads: 0, writes: 0, reconciles: 0, failNextAttach: false, faultNext: null, revoked: false, tb: [], bills: [],
      };
      realms.set(id, r);
    }
    return r;
  },
  /** Someone disconnected HaulBook in QuickBooks: tokens stop working. */
  revoke(realmId: string) {
    fake.realm(realmId).revoked = true;
    for (const [k, v] of access) if (v.realm === realmId) access.delete(k);
    for (const v of refresh.values()) if (v.realm === realmId) v.used = true;
  },
  /** Tokens the fake has handed out (to check none are stored readable). */
  issued: () => [...access.keys(), ...refresh.keys()],
};

function issue(realm: string) {
  const a = `at-${crypto.randomUUID()}`, r = `rt-${crypto.randomUUID()}`;
  access.set(a, { realm, exp: now() + fake.accessTtl * 1000 });
  refresh.set(r, { realm, used: false });
  return Response.json({ access_token: a, refresh_token: r, expires_in: fake.accessTtl, x_refresh_token_expires_in: fake.refreshTtl, token_type: 'bearer' });
}

const ok = (j: unknown) => Response.json(j);
const fault = (status: number, code: string, message: string, detail = '', tid = `tid-${crypto.randomUUID().slice(0, 8)}`) =>
  Response.json({ Fault: { Error: [{ Message: message, Detail: detail, code }], type: 'ValidationFault' } }, { status, headers: { intuit_tid: tid } });

async function oauth(req: Request, path: string) {
  if (!req.headers.get('authorization')?.startsWith('Basic ')) return Response.json({ error: 'invalid_client' }, { status: 401 });
  if (path.endsWith('/tokens/revoke')) {
    fake.revokes++;
    const b: any = await req.json();
    const t = refresh.get(b.token);
    if (t) fake.revoke(t.realm);
    return new Response(null, { status: 200 });
  }
  const f = new URLSearchParams(await req.text());
  if (f.get('grant_type') === 'authorization_code') {
    fake.tokenCalls.authorization_code++;
    const realm = (f.get('code') ?? '').replace(/^code:/, '');
    if (!realm) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    fake.realm(realm).revoked = false;
    return issue(realm);
  }
  fake.tokenCalls.refresh_token++;
  await Bun.sleep(60); // a slow token endpoint makes refresh races visible
  const t = refresh.get(f.get('refresh_token') ?? '');
  if (!t || t.used || fake.realm(t.realm).revoked) return Response.json({ error: 'invalid_grant' }, { status: 400 });
  t.used = true; // refresh tokens rotate: the old one is spent
  return issue(t.realm);
}

export const server = Bun.serve({
  port: Number(Bun.env.FAKE_QBO_PORT ?? 4103),
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname.startsWith('/oauth2/') || u.pathname.startsWith('/v2/oauth2/')) return oauth(req, u.pathname);
    const m = u.pathname.match(/^\/v3\/company\/([^/]+)\/(.*)$/);
    if (!m) return new Response('?', { status: 404 });
    const realm = fake.realm(m[1]);
    const path = m[2];
    const tok = access.get((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
    if (!tok || tok.realm !== realm.id || tok.exp < now()) return new Response('{"fault":{"error":[{"message":"AuthenticationFailed","code":"3200"}]}}', { status: 401 });
    if (req.method === 'GET') realm.reads++;
    else realm.writes++;
    const q = u.searchParams.get('query') ?? '';
    const f = realm.faultNext;
    if (f && f.match.test(`${req.method} ${path} ${q}`)) {
      realm.faultNext = null;
      return fault(f.status, f.code, f.message, f.detail, f.tid);
    }
    if (path.startsWith('companyinfo/')) return ok({ CompanyInfo: { CompanyName: realm.companyName } });
    if (path === 'reports/TrialBalance') {
      const money = (c: number) => (c ? (Math.abs(c) / 100).toFixed(2) : '');
      const rows = realm.tb.map((a) => ({ ColData: [{ value: a.Name, id: a.Id }, { value: a.cents > 0 ? money(a.cents) : '' }, { value: a.cents < 0 ? money(a.cents) : '' }] }));
      return ok({ Header: { ReportName: 'TrialBalance', StartPeriod: u.searchParams.get('start_date'), EndPeriod: u.searchParams.get('end_date') },
        Rows: { Row: [{ type: 'Section', Rows: { Row: rows } }, { type: 'Section', group: 'GrandTotal', Summary: { ColData: [{ value: 'TOTAL' }, { value: '' }, { value: '' }] } }] } });
    }
    if (path === 'query') {
      if (/from Customer/i.test(q)) {
        const name = q.match(/DisplayName = '((?:[^'\\]|\\.)*)'/)?.[1]?.replace(/\\'/g, "'");
        return ok({ QueryResponse: { Customer: [...realm.customers.values()].filter((c) => c.DisplayName === name) } });
      }
      if (/from Item/i.test(q)) {
        const name = q.match(/Name = '([^']+)'/)?.[1];
        return ok({ QueryResponse: { Item: [...realm.items.values()].filter((i) => (name ? i.Name === name : true)) } });
      }
      if (/from Account/i.test(q)) return ok({ QueryResponse: { Account: [...realm.accounts, ...realm.tb.map((a) => ({ Id: a.Id, Name: a.Name, AccountType: a.AccountType }))] } });
      if (/from Bill/i.test(q)) return ok({ QueryResponse: { Bill: realm.bills } });
      const doc = q.match(/DocNumber = '([^']+)'/)?.[1];
      if (doc) return ok({ QueryResponse: { Invoice: [...realm.invoices.values()].filter((i) => i.DocNumber === doc) } });
      realm.reconciles++;
      const ids = [...q.matchAll(/'([^']+)'/g)].map((x) => x[1]);
      return ok({ QueryResponse: { Invoice: ids.map((i) => realm.invoices.get(i)).filter(Boolean) } });
    }
    if (path === 'customer') {
      const b: any = await req.json();
      if ([...realm.customers.values()].some((c) => c.DisplayName === b.DisplayName)) return fault(400, '6240', 'Duplicate Name Exists Error', 'The name supplied already exists.');
      const c = { Id: String(seq++), DisplayName: b.DisplayName };
      realm.customers.set(c.Id, c);
      return ok({ Customer: c });
    }
    if (path === 'item') {
      const b: any = await req.json();
      const it = { Id: String(seq++), Name: b.Name, Type: b.Type, IncomeAccountRef: b.IncomeAccountRef };
      realm.items.set(it.Id, it);
      return ok({ Item: it });
    }
    if (path.startsWith('invoice/') && req.method === 'GET') {
      const inv = realm.invoices.get(path.split('/')[1]);
      return inv ? ok({ Invoice: inv }) : fault(400, '610', 'Object Not Found', 'Something you are trying to use has been made inactive or is not found.');
    }
    if (path === 'invoice') {
      const b: any = await req.json();
      const total = b.Line.reduce((t: number, l: any) => t + l.Amount, 0);
      if (b.Id) {
        realm.updates++;
        const cur = realm.invoices.get(b.Id);
        Object.assign(cur, { DocNumber: b.DocNumber, Line: b.Line, TotalAmt: total, Balance: total - (cur.TotalAmt - cur.Balance), SyncToken: String(Number(cur.SyncToken) + 1) });
        return ok({ Invoice: cur });
      }
      realm.creates++;
      const inv = { Id: String(seq++), SyncToken: '0', DocNumber: b.DocNumber, PrivateNote: b.PrivateNote, Line: b.Line, TotalAmt: total, Balance: total };
      realm.invoices.set(inv.Id, inv);
      return ok({ Invoice: inv });
    }
    if (path === 'upload') {
      if (realm.failNextAttach) { realm.failNextAttach = false; return new Response('busy', { status: 503, headers: { intuit_tid: 'tid-busy' } }); }
      const f = await req.formData();
      const meta = f.get('file_metadata_01');
      if (!(meta instanceof Blob) || !(await meta.text()).includes('"Invoice"')) return fault(400, '2020', 'Required param missing');
      realm.attachments++;
      return ok({ AttachableResponse: [{ Attachable: { Id: `a${realm.attachments}` } }] });
    }
    return new Response('?', { status: 404 });
  },
});
server.unref();

/** Connect a HaulBook company to a realm the way an office does: Connect → Intuit → callback. */
export async function connectQuickBooks(api: string, token: string, realmId: string, opts: { startFresh?: boolean } = {}) {
  const r = await fetch(`${api}/integrations/quickbooks/connect${opts.startFresh ? '?startFresh=1' : ''}`, { headers: { authorization: `Bearer ${token}` } });
  const j: any = await r.json();
  if (r.status !== 200) return { status: r.status, html: String(j.error ?? ''), state: '' };
  const state = new URL(j.url).searchParams.get('state') ?? '';
  const cb = await fetch(`${api}/integrations/quickbooks/callback?${new URLSearchParams({ state, code: `code:${realmId}`, realmId })}`);
  return { status: cb.status, html: await cb.text(), state };
}
