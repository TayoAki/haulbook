"""Browser check of HaulBook Docs / HaulBook PDF in the web build (Playwright, Chromium, software WebGL).

Needs: the API (./dev.sh api, port 3217), the web build in app/dist (EXPO_PUBLIC_API_URL=http://127.0.0.1:3217
npx expo export -p web) served with the editors: EDITORS_DIR=... PORT=8792 node web/server.mjs.
An office user opens a load's BOL in HaulBook PDF, the editor reports ready, Ctrl+S sends a save back and a
new version appears. Also a phone-width screenshot of Documents. Screenshots go to OUT (default /home/claude/out/editors).

    python3 tools/editors_check.py [web_url] [api_url]
"""
import json, os, sys, time, urllib.request, random, string
from playwright.sync_api import sync_playwright

WEB = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8792'
API = (sys.argv[2] if len(sys.argv) > 2 else 'http://127.0.0.1:3217') + '/v1'
OUT = os.environ.get('OUT', '/home/claude/out/editors')
os.makedirs(OUT, exist_ok=True)
rnd = lambda: ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(6))
def log(*a): print(time.strftime('%H:%M:%S'), *a, flush=True)

def call(method, path, token=None, body=None, raw=None, ctype=None):
    data, headers = None, {}
    if token: headers['authorization'] = f'Bearer {token}'
    if body is not None: data = json.dumps(body).encode(); headers['content-type'] = 'application/json'
    if raw is not None: data = raw; headers['content-type'] = ctype or 'application/octet-stream'
    req = urllib.request.Request(API + path, data=data, method=method, headers=headers)
    with urllib.request.urlopen(req) as r:
        b = r.read()
        return json.loads(b) if r.headers.get('content-type', '').startswith('application/json') else b

def multipart(fields, files):
    boundary = 'hb' + rnd()
    out = b''
    for k, v in fields.items(): out += f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
    for k, (name, data, ctype) in files.items(): out += f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"; filename="{name}"\r\nContent-Type: {ctype}\r\n\r\n'.encode() + data + b'\r\n'
    return out + f'--{boundary}--\r\n'.encode(), f'multipart/form-data; boundary={boundary}'

def tiny_pdf(text):
    # A one-page PDF with a line of text (hand-written, valid xref).
    content = f'BT /F1 24 Tf 72 700 Td ({text}) Tj ET'.encode()
    objs = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
            b'<< /Length %d >>\nstream\n' % len(content) + content + b'\nendstream', b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
    pdf, offs = b'%PDF-1.4\n', []
    for i, o in enumerate(objs, 1): offs.append(len(pdf)); pdf += b'%d 0 obj\n' % i + o + b'\nendobj\n'
    x = len(pdf)
    pdf += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objs) + 1) + b''.join(b'%010d 00000 n \n' % o for o in offs)
    return pdf + b'trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, x)

# ---- data: an office user, a delivered load with a BOL PDF, two company documents
setup = call('POST', '/auth/setup', body={'setupKey': 'setup-local', 'companyName': f'Bluebonnet Freight {rnd()} (safe to delete)', 'mcNumber': 'MC 778899', 'name': 'Dana Ruiz', 'email': f'ui-{rnd()}@example.com', 'password': 'password123'})
token, user = setup['token'], setup['user']
load = call('POST', '/loads', token, {'loadNumber': f'4821-{rnd()[:3]}', 'pickupNumber': 'PU 55377', 'pickupCity': 'Dallas, TX', 'deliveryCity': 'Atlanta, GA', 'pickupAt': '2026-12-09T15:00:00Z', 'deliveryAt': '2026-12-10T20:00:00Z', 'rate': 2450})
body, ct = multipart({'type': 'bol'}, {'files': ('bol.pdf', tiny_pdf('BILL OF LADING 4821 - pallet count 18'), 'application/pdf')})
bol = call('POST', f"/loads/{load['id']}/documents", token, raw=body, ctype=ct)
body, ct = multipart({'type': 'rate_con'}, {'files': ('rc.pdf', tiny_pdf('RATE CONFIRMATION 4821 - $2,450.00'), 'application/pdf')})
call('POST', f"/loads/{load['id']}/documents", token, raw=body, ctype=ct)
call('POST', '/company-documents', token, {'starter': 'broker_letter', 'name': 'Detention letter to Bluewater'})
call('POST', '/company-documents', token, {'starter': 'carrier_packet_cover', 'name': 'Carrier packet 2026'})
call('POST', '/company-documents', token, {'starter': 'driver_agreement', 'name': 'Owner-operator agreement (draft)'})
log('seeded load', load['loadNumber'], 'bol', bol['id'])

session = {'mode': 'live', 'token': token, 'role': 'office', 'userId': user['id'], 'name': 'Dana Ruiz'}
result = {'load': load['id'], 'bol': bol['id']}
with sync_playwright() as p:
    b = p.chromium.launch(args=['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'])
    ctx = b.new_context(viewport={'width': 1440, 'height': 900})
    ctx.add_init_script(f"localStorage.setItem('haulbook.session', {json.dumps(json.dumps(session))})")
    pg = ctx.new_page()
    cons = []
    pg.on('console', lambda m: cons.append(f'{m.type}: {m.text}'[:300]))
    pg.on('pageerror', lambda e: cons.append(f'pageerror: {e}'[:300]))
    # Watch the bridge from the host page: every message the editor posts.
    pg.add_init_script("window.__bridge=[];addEventListener('message',e=>{const d=e.data||{};if(typeof d.type==='string'&&d.type.startsWith('haulbook-'))window.__bridge.push({type:d.type,name:d.name,saveAs:d.saveAs,dirty:d.dirty,bytes:d.bytes?d.bytes.byteLength:undefined})})")
    pg.goto(f"{WEB}/load/{load['id']}")
    pg.get_by_text('Fix and combine PDFs').wait_for(timeout=60000)
    pg.get_by_text('Edit in HaulBook PDF').first.scroll_into_view_if_needed()
    pg.screenshot(path=f'{OUT}/load-documents.png', full_page=False)
    # The BOL row is the first document row (uploaded first).
    pg.get_by_text('Edit in HaulBook PDF', exact=True).first.click()
    t0 = time.time()
    while time.time() - t0 < 240:
        types = [m['type'] for m in pg.evaluate('window.__bridge')]
        if 'haulbook-pdf:ready' in types or 'haulbook-pdf:failed' in types: break
        time.sleep(1)
    log('bridge after', round(time.time() - t0, 1), 's:', pg.evaluate('window.__bridge'))
    result['ready'] = 'haulbook-pdf:ready' in [m['type'] for m in pg.evaluate('window.__bridge')]
    time.sleep(10)
    pg.screenshot(path=f'{OUT}/pdf-editor-open.png')
    frame = pg.frame_locator('iframe[title="HaulBook PDF"]')
    box = frame.locator('canvas').first.bounding_box()
    pg.mouse.click(box['x'] + box['width'] * 0.5, box['y'] + box['height'] * 0.55)
    time.sleep(1)
    pg.keyboard.press('Escape'); time.sleep(0.5)
    pg.mouse.click(box['x'] + box['width'] * 0.5, box['y'] + box['height'] * 0.6)
    time.sleep(1)
    pg.keyboard.press('Control+s')
    t1 = time.time()
    while time.time() - t1 < 40 and 'Saved as version' not in (pg.get_by_test_id('editor-status').text_content() or ''): time.sleep(0.5)
    status = pg.get_by_test_id('editor-status').text_content()
    log('status:', status)
    result['status'] = status
    result['saves'] = [m for m in pg.evaluate('window.__bridge') if m['type'] == 'haulbook-pdf:save']
    pg.screenshot(path=f'{OUT}/pdf-editor-saved.png')
    v = call('GET', f"/documents/{bol['id']}/versions", token)
    result['versions'] = [(x['version'], x['source'], x['createdByName']) for x in v['versions']]
    log('versions:', result['versions'])
    # Close the editor, open Versions in the list.
    pg.get_by_text('Close', exact=True).click()
    time.sleep(1)
    pg.get_by_text('Versions', exact=True).first.click()
    pg.get_by_text('Edited by Dana Ruiz').first.wait_for(timeout=20000)
    pg.get_by_text('Fix and combine PDFs').scroll_into_view_if_needed()
    pg.screenshot(path=f'{OUT}/load-documents-versions.png')

    # Documents and Templates, desktop.
    pg.goto(f'{WEB}/documents')
    pg.get_by_text('Detention letter to Bluewater').wait_for(timeout=30000)
    pg.screenshot(path=f'{OUT}/documents-desktop.png')
    pg.goto(f'{WEB}/templates')
    pg.get_by_text('Driver pay statement').wait_for(timeout=30000)
    pg.get_by_text('Fields (').first.click()
    time.sleep(0.5)
    pg.screenshot(path=f'{OUT}/templates-desktop.png', full_page=True)
    ctx.close()

    # Phone width: Documents (no editor is loaded on phones).
    ph = b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    ph.add_init_script(f"localStorage.setItem('haulbook.session', {json.dumps(json.dumps(session))})")
    pp = ph.new_page()
    # Phones reach Documents from Settings (it isn't a bottom tab).
    pp.goto(f'{WEB}/settings')
    pp.get_by_text('Company documents', exact=True).click()
    try:
        pp.get_by_text('Detention letter to Bluewater').wait_for(timeout=30000)
    except Exception:
        pp.screenshot(path=f'{OUT}/documents-phone-debug.png'); raise
    time.sleep(1)
    pp.screenshot(path=f'{OUT}/documents-phone.png')
    pp.get_by_text('Open in HaulBook Docs', exact=True).first.click()
    pp.get_by_text('Open on a computer to edit').wait_for(timeout=10000)
    result['phoneEditorLoaded'] = pp.evaluate("!!document.querySelector('iframe')")
    pp.screenshot(path=f'{OUT}/documents-phone-open.png')
    b.close()
json.dump({**result, 'console': cons[-40:]}, open(f'{OUT}/editors-check.json', 'w'), indent=1)
ok = result['ready'] and result['saves'] and result['versions'][0][1] == 'edit' and not result['phoneEditorLoaded']
log('RESULT', 'PASS' if ok else 'FAIL', json.dumps(result)[:800])
sys.exit(0 if ok else 1)
