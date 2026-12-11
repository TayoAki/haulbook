"""Screenshots of per-broker detention terms and a load whose POD is missing page 2 (Playwright, Chromium).

Needs: the API (./dev.sh api, port 3225) and the web build served same-origin:
    npx expo export -p web --output-dir /tmp/f25-web
    DIR=/tmp/f25-web API=http://127.0.0.1:3225 PORT=8125 bun /home/claude/sim/webserve.ts
    python3 tools/detention_check.py [web_url] [api_url]
Desktop (1440) and phone (390) screenshots go to OUT.
"""
import json, os, sys, time, urllib.request, random, string, uuid
from datetime import datetime, timedelta, timezone
from playwright.sync_api import sync_playwright

WEB = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8125'
API = (sys.argv[2] if len(sys.argv) > 2 else 'http://127.0.0.1:3225') + '/v1'
OUT = os.environ.get('OUT', '/home/claude/out/detention-pages')
os.makedirs(OUT, exist_ok=True)
rnd = lambda: ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(6))

def call(method, path, token=None, body=None, form=None):
    data, headers = None, {}
    if token: headers['authorization'] = f'Bearer {token}'
    if form is not None:
        b = uuid.uuid4().hex
        parts = ''.join(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n' for k, v in form)
        data = (parts + f'--{b}--\r\n').encode(); headers['content-type'] = f'multipart/form-data; boundary={b}'
    elif body is not None: data = json.dumps(body).encode(); headers['content-type'] = 'application/json'
    req = urllib.request.Request(API + path, data=data, method=method, headers=headers)
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())

setup = call('POST', '/auth/setup', body={'setupKey': 'setup-local', 'companyName': f'Lone Star Haulers {rnd()} (safe to delete)', 'mcNumber': 'MC 556677', 'name': 'Dana Ruiz', 'email': f'det-{rnd()}@example.com', 'password': 'password123', 'sampleData': True})
token = setup['token']
snap = call('GET', '/snapshot', token)
broker = snap['brokers'][0]
driver = snap['drivers'][0]
call('PUT', f"/brokers/{broker['id']}/detention-terms", token, {'podAllPages': True, 'terms': {'freeHours': 2, 'rate': 75, 'incrementMinutes': 30, 'maxAmount': 300, 'noticeMinutes': 30, 'noticeFrom': 'free_end', 'noticeEmail': 'tracking@broker.example', 'noticeTo': 'Track and trace', 'docs': ['in_out_times', 'signed_in_out'], 'note': ''}})
now = datetime.now(timezone.utc)
num = f'DT-{rnd()[:4].upper()}'
load = call('POST', '/loads', token, {'loadNumber': num, 'pickupNumber': 'PU 88', 'brokerId': broker['id'], 'driverId': driver['id'], 'pickupCity': 'Fort Worth, TX', 'deliveryCity': 'Little Rock, AR',
    'pickupAt': (now - timedelta(hours=20)).isoformat(), 'deliveryAt': (now - timedelta(hours=6)).isoformat(), 'rate': 1850, 'miles': 320, 'deliveryAddress': '4400 Frazier Pike, Little Rock, AR 72206', 'deliveryFacilityName': 'Riverside Cold Storage'})
call('PATCH', f"/loads/{load['id']}", token, {'status': 'in_transit'})
call('PATCH', f"/loads/{load['id']}", token, {'status': 'delivered'})
call('POST', f"/loads/{load['id']}/documents", token, form=[('type', 'rate_con'), ('samples', 'ratecon')])
call('POST', f"/loads/{load['id']}/documents", token, form=[('type', 'pod'), ('samples', 'pod'), ('ocrText', 'DELIVERY RECEIPT\nConsignee signature: see page 2\nPage 1 of 2')])
call('POST', f"/loads/{load['id']}/accessorials", token, form=[('data', json.dumps({'type': 'detention', 'arrivedAt': (now - timedelta(hours=7)).isoformat(), 'departedAt': (now - timedelta(hours=3, minutes=10)).isoformat()}))])
print('load', num, 'broker', broker['name'])

session = {'mode': 'live', 'token': token, 'role': 'office', 'name': 'Dana Ruiz'}
init = f"localStorage.setItem('haulbook.session', {json.dumps(json.dumps(session))})"
with sync_playwright() as p:
    br = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    errors = []
    for w, h, tag in [(1440, 1000, 'desktop'), (390, 844, 'phone-390')]:
        ctx = br.new_context(viewport={'width': w, 'height': h})
        ctx.add_init_script(init)
        pg = ctx.new_page()
        pg.on('pageerror', lambda e: errors.append(str(e)))
        pg.goto(f"{WEB}/broker/{broker['id']}")
        pg.get_by_text('Detention terms', exact=True).first.wait_for(timeout=30000)
        pg.get_by_text('Save detention terms').first.scroll_into_view_if_needed()
        time.sleep(1)
        pg.screenshot(path=f'{OUT}/brokers-detention-terms-{tag}.png', full_page=True)
        pg.goto(f"{WEB}/load/{load['id']}")
        pg.get_by_text('POD page 2 of 2 is missing', exact=False).first.wait_for(timeout=30000)
        pg.get_by_text('Notify broker').first.wait_for(timeout=15000)
        time.sleep(1)
        pg.screenshot(path=f'{OUT}/load-page-2-of-2-missing-{tag}.png', full_page=True)
        pg.get_by_text('Notify broker').first.click()
        pg.get_by_text('Send to broker').first.wait_for(timeout=10000)
        time.sleep(0.5)
        pg.screenshot(path=f'{OUT}/load-notify-broker-{tag}.png', full_page=True)
        pg.goto(f"{WEB}/request/{load['id']}")
        pg.get_by_text('Page missing').first.wait_for(timeout=15000)
        pg.screenshot(path=f'{OUT}/ask-driver-prefill-{tag}.png', full_page=True)
        ctx.close()
    br.close()
    print('page errors:', errors[:3])
