"""Browser check of the Dispatch board in the web build (Playwright, Chromium).

Needs: the API (./dev.sh api, port 3222) and the web build served same-origin:
    npx expo export -p web --output-dir /tmp/f22-web
    DIR=/tmp/f22-web API=http://127.0.0.1:3222 PORT=8122 bun /home/claude/sim/webserve.ts
An office user (sample company) drags a load card from one driver's row to another's; the server must show the new
driver. Then Undo puts it back. Screenshots at 1440 (desktop) and 390 (phone) go to OUT.

    python3 tools/dispatch_check.py [web_url] [api_url]
"""
import json, os, sys, time, urllib.request, random, string
from datetime import datetime, timedelta, timezone
from playwright.sync_api import sync_playwright

WEB = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8122'
API = (sys.argv[2] if len(sys.argv) > 2 else 'http://127.0.0.1:3222') + '/v1'
OUT = os.environ.get('OUT', '/home/claude/out/dispatch-board')
os.makedirs(OUT, exist_ok=True)
rnd = lambda: ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(6))
def log(*a): print(time.strftime('%H:%M:%S'), *a, flush=True)

def call(method, path, token=None, body=None):
    data, headers = None, {}
    if token: headers['authorization'] = f'Bearer {token}'
    if body is not None: data = json.dumps(body).encode(); headers['content-type'] = 'application/json'
    req = urllib.request.Request(API + path, data=data, method=method, headers=headers)
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())

setup = call('POST', '/auth/setup', body={'setupKey': 'setup-local', 'companyName': f'Lone Star Haulers {rnd()} (safe to delete)', 'mcNumber': 'MC 556677', 'name': 'Dana Ruiz', 'email': f'disp-{rnd()}@example.com', 'password': 'password123', 'sampleData': True})
token = setup['token']
board = call('GET', '/dispatch/board', token)
drivers = [d for d in board['drivers'] if d['active']]
assert len(drivers) >= 2, 'sample company needs two drivers'
a, b = drivers[0], drivers[1]
# A load of our own on driver A, later today into tomorrow (stays inside this week's board).
now = datetime.now(timezone.utc)
pu, de = now + timedelta(hours=2), now + timedelta(hours=20)
num = f'DSP-{rnd()[:4].upper()}'
load = call('POST', '/loads', token, {'loadNumber': num, 'pickupNumber': 'PU 1', 'pickupCity': 'Fort Worth, TX', 'deliveryCity': 'Little Rock, AR', 'pickupAt': pu.isoformat(), 'deliveryAt': de.isoformat(), 'rate': 1850, 'miles': 320, 'driverId': a['id']})
log('load', num, 'on', a['name'], '-> drag to', b['name'], '| board has', len(board['loads']), 'loads,', len(board['drivers']), 'drivers')

session = {'mode': 'live', 'token': token, 'role': 'office', 'name': 'Dana Ruiz'}
init = f"localStorage.setItem('haulbook.session', {json.dumps(json.dumps(session))})"
with sync_playwright() as p:
    br = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = br.new_context(viewport={'width': 1440, 'height': 960})
    ctx.add_init_script(init)
    pg = ctx.new_page()
    errors = []
    pg.on('pageerror', lambda e: errors.append(str(e)))
    pg.goto(WEB + '/dispatch')
    card = pg.locator(f'[data-testid="dispatch-card-{num}"]')
    card.wait_for(timeout=30000)
    row_a = pg.locator(f'[data-testid="dispatch-row-{a["id"]}"]')
    row_b = pg.locator(f'[data-testid="dispatch-row-{b["id"]}"]')
    assert row_a.locator(f'[data-testid="dispatch-card-{num}"]').count() == 1, 'card starts on driver A'
    pg.screenshot(path=f'{OUT}/desktop-1440-before.png', full_page=True)

    card.drag_to(row_b, target_position={'x': 60, 'y': 20})
    # Overlap (sample loads) or low hours ask first: confirm.
    anyway = pg.get_by_text('Assign anyway')
    try:
        anyway.wait_for(timeout=1500)
        log('confirm dialog:', pg.get_by_role('alert').first.inner_text()[:160].replace('\n', ' | '))
        anyway.click()
    except Exception:
        pass
    pg.get_by_text(f'#{num} assigned to {b["name"]}.').wait_for(timeout=10000)
    for _ in range(50):
        srv = call('GET', '/dispatch/board', token)
        moved = next(l for l in srv['loads'] if l['id'] == load['id'])
        if moved['driverId'] == b['id']: break
        time.sleep(0.2)
    assert moved['driverId'] == b['id'], f'server still has {moved["driverId"]}'
    log('server: driver changed to', b['name'], '| truck', moved['truckUnit'], '| pay', moved['driverPay'])
    row_b.locator(f'[data-testid="dispatch-card-{num}"]').wait_for(timeout=10000)
    pg.screenshot(path=f'{OUT}/desktop-1440-after-drag.png', full_page=True)

    # Undo from the toast puts it back on A.
    pg.get_by_role('button', name='Undo').click()
    for _ in range(50):
        back = next(l for l in call('GET', '/dispatch/board', token)['loads'] if l['id'] == load['id'])
        if back['driverId'] == a['id']: break
        time.sleep(0.2)
    assert back['driverId'] == a['id'], 'undo did not put the load back'
    log('undo: back on', a['name'])

    # Keyboard / menu path: select the card, Move to… -> Unassigned.
    pg.locator(f'[data-testid="dispatch-card-{num}"] [role="button"]').first.click()
    pg.get_by_role('button', name='Move to…').click()
    pg.get_by_text('Unassigned (no driver)').click()
    pg.get_by_text(f'#{num} unassigned.').wait_for(timeout=10000)
    un = next(l for l in call('GET', '/dispatch/board', token)['loads'] if l['id'] == load['id'])
    assert un['driverId'] is None, 'Move to Unassigned did not clear the driver'
    log('menu: unassigned')
    pg.get_by_role('button', name='Change dates').wait_for(timeout=5000)  # still selected after the move
    pg.screenshot(path=f'{OUT}/desktop-1440-selected.png', full_page=True)

    # Truck view.
    pg.get_by_text('Trucks', exact=True).click()
    pg.wait_for_timeout(800)
    pg.screenshot(path=f'{OUT}/desktop-1440-trucks.png', full_page=True)

    # Phone: list fallback, no drag.
    ph = br.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    ph.add_init_script(init)
    pp = ph.new_page()
    pp.on('pageerror', lambda e: errors.append(str(e)))
    pp.goto(WEB + '/schedule')
    pp.get_by_text('Dispatch board').first.click()
    pp.get_by_text('Unassigned ·').first.wait_for(timeout=30000)
    pp.wait_for_timeout(600)
    pp.screenshot(path=f'{OUT}/phone-390.png', full_page=False)
    pp.screenshot(path=f'{OUT}/phone-390-full.png', full_page=True)
    br.close()
    assert not errors, errors
log('ok, screenshots in', OUT)
