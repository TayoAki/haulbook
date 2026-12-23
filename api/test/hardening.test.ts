// Hardening batch (audit S7 to S11, S15, S16): files are typed by their bytes and served so nothing in them can run;
// CSV cells cannot become formulas; the request log leaves tokens out; every answer carries the safe headers;
// the factor FTP host must be public and its password is sealed; the Gmail confirm link must be Google's.
// The HTTP tests need the API started by scripts/test-env.sh api.
import { describe, expect, test } from 'bun:test';
import { plainCell, toCsv } from '../src/csv';
import { fileHeaders, sniffType } from '../src/filetype';
import { gmailVerifyLink } from '../src/intake';
import { ftpHostProblem, privateAddress } from '../src/outbound';
import { loggedPath } from '../src/requestLog';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3290') + '/v1';
const SETUP_KEY = Bun.env.SETUP_KEY ?? 'setup-local';
const rnd = () => Math.random().toString(36).slice(2, 8);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(300).fill(1), 0xff, 0xd9]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(40).fill(0)]);
const PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(document.domain)"><script>alert(1)</script></svg>');
const HTML = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');

async function call(method: string, path: string, token = '', body?: unknown) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body) });
  return { status: res.status, headers: res.headers, json: (await res.json().catch(() => null)) as any };
}
async function company() {
  const r = await call('POST', '/auth/setup', '', { setupKey: SETUP_KEY, companyName: `Hardening ${rnd()} (safe to delete)`, name: 'Owner', email: `hard-${rnd()}${rnd()}@example.com`, password: 'password123' });
  expect(r.status).toBe(200);
  return r.json.token as string;
}
async function load(office: string) {
  const broker = await call('POST', '/brokers', office, { name: `Broker ${rnd()}`, email: 'ap@broker.example' });
  const r = await call('POST', '/loads', office, { loadNumber: `H${rnd()}`, brokerId: broker.json.id, pickupCity: 'Bozeman, MT', pickupAt: new Date().toISOString(), deliveryCity: 'Billings, MT', deliveryAt: new Date(Date.now() + 864e5).toISOString(), rate: 1000 });
  expect(r.status).toBe(201);
  return r.json.id as string;
}
const upload = (office: string, loadId: string, bytes: Uint8Array, name: string, type: string) => {
  const fd = new FormData();
  fd.set('type', 'rate_con');
  fd.append('files', new File([bytes], name, { type }));
  return call('POST', `/loads/${loadId}/documents`, office, fd);
};

describe('file types come from the bytes', () => {
  test('sniffType knows the four kinds of paperwork and nothing else', () => {
    expect(sniffType(JPEG)).toBe('image/jpeg');
    expect(sniffType(PNG)).toBe('image/png');
    expect(sniffType(PDF)).toBe('application/pdf');
    expect(sniffType(new Uint8Array([...new TextEncoder().encode('RIFF'), 0, 0, 0, 0, ...new TextEncoder().encode('WEBPVP8 ')]))).toBe('image/webp');
    for (const b of [SVG, HTML, new TextEncoder().encode('GIF89a..........'), new Uint8Array(4), new TextEncoder().encode('PK\u0003\u0004 a zip or office file')]) expect(sniffType(b)).toBeNull();
  });

  test('an upload that is not a photo or PDF is refused, whatever it is labelled', async () => {
    const office = await company();
    const id = await load(office);
    for (const [bytes, name, type] of [[SVG, 'x.jpg', 'image/jpeg'], [SVG, 'x.svg', 'image/svg+xml'], [HTML, 'x.pdf', 'application/pdf'], [HTML, 'x.html', 'text/html']] as const) {
      const r = await upload(office, id, bytes, name, type);
      expect(r.status).toBe(422);
      expect(r.json.error).toContain('Only photos');
    }
  });

  test('a real photo with the wrong label is stored and served as what it is', async () => {
    const office = await company();
    const id = await load(office);
    const r = await upload(office, id, JPEG, 'page.svg', 'image/svg+xml');
    expect(r.status).toBe(201);
    const file = await fetch(r.json.pages[0].uri);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('image/jpeg');
    expect(file.headers.get('x-content-type-options')).toBe('nosniff');
    const pdf = await upload(office, id, PDF, 'scan.jpg', 'image/jpeg');
    expect(pdf.status).toBe(201);
    expect((await fetch(pdf.json.pages[0].uri)).headers.get('content-type')).toBe('application/pdf');
  });

  test('a stored file that is not a photo or PDF is a download and cannot run anything', () => {
    const svg = fileHeaders('co_1/ratecons/email/f_1.jpg', 'image/svg+xml', SVG);
    expect(svg['content-type']).toBe('application/octet-stream');
    expect(svg['content-disposition']).toBe('attachment; filename="f_1.jpg"');
    expect(svg['content-security-policy']).toContain('sandbox');
    expect(svg['x-content-type-options']).toBe('nosniff');
    // Labelled as a photo, but the bytes are a page: still a download.
    expect(fileHeaders('co_1/x.jpg', 'image/jpeg', HTML)['content-type']).toBe('application/octet-stream');
    // The printable route list the server makes itself opens, boxed in.
    const page = fileHeaders('co_1/routes/p_1.html', 'text/html; charset=utf-8', HTML);
    expect(page['content-type']).toBe('text/html; charset=utf-8');
    expect(page['content-security-policy']).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
    expect(page['content-disposition']).toBeUndefined();
    const csv = fileHeaders('co_1/exports/a b".csv', 'text/csv', new TextEncoder().encode('a,b\n1,2\n'));
    expect(csv['content-type']).toBe('text/csv');
    expect(csv['content-disposition']).toBe('attachment; filename="a_b_.csv"');
    // Photos and PDFs open in the browser.
    expect(fileHeaders('co_1/x.bin', 'application/octet-stream', PDF)).toMatchObject({ 'content-type': 'application/pdf', 'x-content-type-options': 'nosniff' });
    expect(fileHeaders('co_1/x.bin', 'application/octet-stream', PDF)['content-disposition']).toBeUndefined();
  });
});

describe('CSV cells cannot become formulas', () => {
  test('a cell that starts like a formula gets an apostrophe; numbers and text are untouched', () => {
    for (const s of ['=HYPERLINK("http://x","y")', '+1+1', '-1+cmd|x', '@SUM(A1)', '\tx', '\rx']) expect(plainCell(s)).toBe(`'${s}`);
    for (const s of ['Acme Freight', '1250.00', '-45.10', '+3', '', 'a=b', '2026-12-22']) expect(plainCell(s)).toBe(s);
    expect(plainCell(null)).toBe('');
    expect(plainCell(-12.5)).toBe('-12.5');
  });
  test('toCsv applies it to every cell and still quotes commas and quotes', () => {
    expect(toCsv([['Name', 'Note'], ['=cmd', 'a, "b"'], [5, -2]])).toBe(`Name,Note\n'=cmd,"a, ""b"""\n5,-2\n`);
  });
});

describe('request log', () => {
  test('query strings, tracking paths and device tokens are left out', () => {
    expect(loggedPath('http://x/v1/files/co_1%2Fpods%2Ff_1.jpg?exp=1&sig=SECRET')).toBe('/v1/files/co_1%2Fpods%2Ff_1.jpg');
    expect(loggedPath('http://x/v1/auth/password/reset?token=SECRET')).toBe('/v1/auth/password/reset');
    expect(loggedPath('http://x/v1/eld/callback?code=SECRET&state=abc')).toBe('/v1/eld/callback');
    expect(loggedPath('http://x/t/SECRETTOKEN')).toBeNull();
    expect(loggedPath('http://x/tt/SECRETTOKEN/map.png')).toBeNull();
    expect(loggedPath('http://x/v1/me/push-devices/ExponentPushToken[abc]')).toBe('/v1/me/push-devices/(token)');
    expect(loggedPath('http://x/v1/loads/l_1')).toBe('/v1/loads/l_1');
  });
});

describe('safe headers', () => {
  test('every answer says: do not guess types, do not pass this address on, stay on https', async () => {
    const r = await call('GET', '/health');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r.headers.get('strict-transport-security')).toContain('max-age=');
  });
  test("the server's own pages cannot be shown in a frame", async () => {
    const page = await fetch(`${API}/auth/password/reset?token=x`);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect((await call('GET', '/health')).headers.get('x-frame-options')).toBeNull();
  });
});

describe('factor FTP host', () => {
  test('private and local addresses are private', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.4', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd12:3456::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::1', 'not-an-ip']) expect(privateAddress(ip)).toBe(true);
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.63.0.1', '192.169.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) expect(privateAddress(ip)).toBe(false);
    // The same addresses written the long way, with leading zeros, in capitals or with a zone are still not public.
    for (const ip of ['0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0001', '0::1', '0:0:0:0:0:0:0:0', '0:0:0:0:0:ffff:7f00:1', '0:0:0:0:0:FFFF:10.0.0.1', '0064:ff9b::7f00:1', 'fec0::1', 'FE80::1', 'fe80::1%eth0', 'FD12:3456::1', '2001:db8::1', '2001:0:53aa:64c::1', '1::1', '4000::1'])
      expect(privateAddress(ip)).toBe(true);
    for (const ip of ['2606:4700:0:0:0:0:0:1111', '2A00:1450:4001:81B::200E', '0:0:0:0:0:ffff:8.8.8.8', '0:0:0:0:0:ffff:808:808']) expect(privateAddress(ip)).toBe(false);
    expect(ftpHostProblem('[0:0:0:0:0:0:0:1]:21')).toContain('public server');
    expect(ftpHostProblem('[0:0:0:0:0:ffff:7f00:1]')).toContain('public server');
    // Addresses in disguise are not server names.
    for (const h of ['127.1', '0177.0.0.1', '0x7f.0.0.1', '2130706433', '127.000.000.001', 'ftp.example.123']) expect(ftpHostProblem(h)).toContain('server name');
  });
  test('only public hosts are allowed, by name or by address', () => {
    for (const h of ['localhost', 'LOCALHOST:21', '10.0.0.5', 'ftp://192.168.1.4:2121', '169.254.169.254', '[::1]:21', '[fd12::5]', 'db.railway.internal', 'printer.local', 'nas.lan', 'intranet', 'ftp host', 'ftp.example.com:99999']) expect(ftpHostProblem(h)).not.toBeNull();
    for (const h of ['ftp.example.com', 'ftp.example.com:2121', 'ftps://files.factor.example/inbox', '8.8.8.8', '[2606:4700::1111]:21']) expect(ftpHostProblem(h)).toBeNull();
  });
  test('Settings refuses a private host and says why', async () => {
    const office = await company();
    for (const host of ['localhost', '10.0.0.5', '169.254.169.254', 'db.railway.internal', '[::1]']) {
      const r = await call('PUT', '/settings/factor-ftp', office, { host, user: 'rts', password: 'secret' });
      expect(r.status).toBe(422);
      expect(r.json.error).toContain('public server');
    }
    expect((await call('PUT', '/settings/factor-ftp', office, { host: 'ftp.example.com', user: 'rts', password: 'secret' })).status).toBe(200);
  });
});

describe('Gmail confirm link', () => {
  test("only Google's own https links count", () => {
    const real = 'https://mail-settings.google.com/mail/vf-%5BANGjdJ-abc%5D-xyz';
    expect(gmailVerifyLink(`Confirm: ${real} thanks`)).toBe(real);
    expect(gmailVerifyLink(`<a href="https://mail.google.com/mail/vf-abc?x=1&amp;y=2">Confirm</a>`)).toBe('https://mail.google.com/mail/vf-abc?x=1&y=2');
    // A Google link elsewhere on the page is used when there is no /mail/ link.
    expect(gmailVerifyLink('see https://support.google.com/mail/answer/10957 for help')).toBe('https://support.google.com/mail/answer/10957');
    for (const bad of ['https://evil.example/google.com/mail/', 'https://google.com.evil.example/mail/vf', 'https://mail.google.com.evil.example/mail/vf', 'https://notgoogle.com/mail/vf', 'http://mail.google.com/mail/vf', 'https://user@mail.google.com/mail/vf', 'https://mail.google.com:8443/mail/vf', 'no link here'])
      expect(gmailVerifyLink(`Click ${bad} now`)).toBeNull();
    // The real one wins over a planted one that comes first.
    expect(gmailVerifyLink(`https://google.com.evil.example/mail/x ${real}`)).toBe(real);
  });
});

describe('connections through a partner sign-in page', () => {
  // QuickBooks, Samsara and Motive are not yet tied to the person signed in to HaulBook (audit S14), so their keys
  // alone do not switch them on.
  test('stay off without OAUTH_CONNECTIONS=on, whatever keys are set; Geotab is not affected', async () => {
    const { env, has } = await import('../src/env');
    const saved = { oauthConnections: env.oauthConnections, publicUrl: env.publicUrl, integrationsKey: env.integrationsKey, qbo: env.qbo, telematics: env.telematics };
    try {
      Object.assign(env, {
        publicUrl: 'https://api.example.test', integrationsKey: 'k'.repeat(32),
        qbo: { ...env.qbo, clientId: 'id', clientSecret: 'made-up', tokenKey: 'k'.repeat(32) },
        telematics: { ...env.telematics, providers: ['samsara', 'motive', 'geotab'], samsara: { ...env.telematics.samsara, clientId: 'id', clientSecret: 'made-up' }, motive: { ...env.telematics.motive, clientId: 'id', clientSecret: 'made-up' } },
      });
      env.oauthConnections = false;
      expect([has.qbo(), has.telematics('samsara'), has.telematics('motive'), has.telematics('geotab')]).toEqual([false, false, false, true]);
      env.oauthConnections = true;
      expect([has.qbo(), has.telematics('samsara'), has.telematics('motive'), has.telematics('geotab')]).toEqual([true, true, true, true]);
    } finally {
      Object.assign(env, saved);
    }
  });
});
