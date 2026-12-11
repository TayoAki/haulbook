"""Browser check of truck match on the dispatch board (Playwright, Chromium): the "Best truck" line on unassigned
cards, the Suggestions panel for a selected load (one-click assign with undo), the Suggest assignments preview and
Apply, at 1440 (desktop) and 390 (phone).

Needs the API (./dev.sh api, port 3229) and the web build served same-origin:
    npx expo export -p web --output-dir /tmp/f29-web
    DIR=/tmp/f29-web API=http://127.0.0.1:3229 PORT=8129 bun /home/claude/sim/webserve.ts
Runs its own fake HERE on 4629 (straight line x 1.15) so the miles are routed, not estimates.

    python3 tools/truck_match_check.py [web_url] [api_url]
"""
import json, math, os, re, random, string, sys, threading, time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse
import requests
from playwright.sync_api import sync_playwright

WEB = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8129'
API = (sys.argv[2] if len(sys.argv) > 2 else 'http://127.0.0.1:3229') + '/v1'
OUT = os.environ.get('OUT', '/home/claude/out/truck-match')
os.makedirs(OUT, exist_ok=True)
rnd = lambda: ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(6))
def log(*a): print(time.strftime('%H:%M:%S'), *a, flush=True)

CITIES = {'Dallas, TX': (32.7767, -96.797), 'Memphis, TN': (35.1495, -90.049), 'Houston, TX': (29.7604, -95.3698), 'Fort Worth, TX': (32.7555, -97.3308),
          'Oklahoma City, OK': (35.4676, -97.5164), 'Little Rock, AR': (34.7465, -92.2896), 'Atlanta, GA': (33.749, -84.388), 'Nashville, TN': (36.1627, -86.7816),
          'San Antonio, TX': (29.4241, -98.4936), 'Shreveport, LA': (32.5252, -93.7502), 'Tulsa, OK': (36.154, -95.9928), 'Austin, TX': (30.2672, -97.7431)}
def hav(a, b):
    r = math.pi / 180
    h = math.sin((b[0] - a[0]) * r / 2) ** 2 + math.cos(a[0] * r) * math.cos(b[0] * r) * math.sin((b[1] - a[1]) * r / 2) ** 2
    return 2 * 3958.8 * math.asin(math.sqrt(h))

class FakeHere(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        u = urlparse(self.path); q = parse_qs(u.query)
        if u.path == '/geocode':
            name = q.get('q', [''])[0].lower()
            hit = next(((k, v) for k, v in CITIES.items() if k.lower() == name), None)
            body = {'items': [{'title': hit[0], 'position': {'lat': hit[1][0], 'lng': hit[1][1]}, 'address': {'label': hit[0]}}] if hit else []}
        elif u.path == '/routes':
            o = tuple(map(float, q['origin'][0].split(','))); d = tuple(map(float, q['destination'][0].split(',')))
            body = {'routes': [{'id': 'r1', 'sections': [{'id': 's1', 'summary': {'length': round(hav(o, d) * 1.15 * 1609.344)}}]}]}
        else:
            self.send_response(404); self.end_headers(); return
        data = json.dumps(body).encode()
        self.send_response(200); self.send_header('content-type', 'application/json'); self.send_header('content-length', str(len(data))); self.end_headers(); self.wfile.write(data)
srv = ThreadingHTTPServer(('127.0.0.1', 4629), FakeHere)
threading.Thread(target=srv.serve_forever, daemon=True).start()

def call(method, path, token=None, body=None):
    r = requests.request(method, API + path, headers={'authorization': f'Bearer {token}'} if token else {}, json=body)
    if r.status_code >= 400: raise RuntimeError(f'{method} {path} {r.status_code} {r.text[:300]}')
    return r.json()

setup = call('POST', '/auth/setup', body={'setupKey': 'setup-local', 'companyName': f'Lone Star Haulers {rnd()} (safe to delete)', 'mcNumber': 'MC 556677', 'name': 'Dana Ruiz', 'email': f'match-{rnd()}@example.com', 'password': 'password123', 'sampleData': True})
token = setup['token']
now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
iso = lambda d: d.isoformat().replace('+00:00', 'Z')
# A small fleet: each driver delivered yesterday somewhere different (that's where they are empty now).
fleet = [('Ana Ruiz', 'Truck 7', 'Dallas, TX'), ('Marcus Lee', 'Truck 12', 'Houston, TX'), ('Priya Shah', 'Truck 3', 'Memphis, TN'), ('Joe Kim', 'Truck 21', 'Oklahoma City, OK')]
ids = {}
for i, (name, unit, at) in enumerate(fleet):
    d = call('POST', '/drivers', token, {'name': name, 'phone': f'6{random.randint(10**8, 10**9 - 1)}', 'pin': '4321', 'truck': unit, 'confirmExtraSeat': True})
    ids[name] = d['id']
    frm = [c for c in CITIES if c != at][i]
    l = call('POST', '/loads', token, {'loadNumber': f'HX-{100 + i}', 'pickupNumber': 'PU', 'pickupCity': frm, 'deliveryCity': at, 'pickupAt': iso(now - timedelta(hours=40)), 'deliveryAt': iso(now - timedelta(hours=20)), 'rate': 1500, 'miles': 400, 'driverId': d['id']})
    call('PATCH', f"/loads/{l['id']}", token, {'status': 'delivered', 'deliveredAt': iso(now - timedelta(hours=20))})
# Unassigned loads this week (pickups from tomorrow so they stay inside the board).
open_loads = [('TM-401', 'Fort Worth, TX', 'Atlanta, GA', 18, 48, 3100, None), ('TM-402', 'Dallas, TX', 'Nashville, TN', 20, 48, 2650, None),
              ('TM-403', 'Houston, TX', 'San Antonio, TX', 22, 28, 900, None), ('TM-404', 'Memphis, TN', 'Little Rock, AR', 26, 32, 780, None),
              ('TM-405', 'Tulsa, OK', 'Dallas, TX', 30, 38, 1250, None)]
for num, pu, de, h1, h2, rate, miles in open_loads:
    call('POST', '/loads', token, {'loadNumber': num, 'pickupNumber': 'PU', 'pickupCity': pu, 'deliveryCity': de, 'pickupAt': iso(now + timedelta(hours=h1)), 'deliveryAt': iso(now + timedelta(hours=h2)), 'rate': rate})
board = call('GET', '/dispatch/board?days=7&from=' + datetime.now().strftime('%Y-%m-%d'), token)
log('board', len(board['loads']), 'loads,', len(board['drivers']), 'drivers')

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
    pg.get_by_role('button', name='1 day').click()
    pg.get_by_role('button', name='3 days').click()  # today + 2: the open loads sit in this range
    card = pg.locator('[data-testid="dispatch-card-TM-402"]')
    card.wait_for(timeout=30000)
    pg.get_by_text('Best truck:').first.wait_for(timeout=30000)
    pg.screenshot(path=f'{OUT}/desktop-1440-board-hints.png', full_page=True)

    card.locator('[role="button"]').first.click()
    pg.locator('[data-testid="truck-suggestions"]').get_by_text('empty mi').first.wait_for(timeout=30000)
    pg.screenshot(path=f'{OUT}/desktop-1440-suggestions.png', full_page=True)
    # Show who can't take it too.
    can_t = pg.get_by_text("Can't take it")
    if can_t.count(): can_t.first.click()
    pg.screenshot(path=f'{OUT}/desktop-1440-suggestions-open.png', full_page=True)

    # One click assigns (the board's move), with Undo in the toast.
    pg.locator('[data-testid="truck-candidate-1"]').get_by_role('button', name='Assign').click()
    pg.get_by_text('assigned to').first.wait_for(timeout=15000)
    pg.screenshot(path=f'{OUT}/desktop-1440-assigned-undo.png', full_page=True)
    pg.get_by_role('button', name='Undo').click()
    pg.get_by_text('is back').first.wait_for(timeout=15000)
    pg.wait_for_timeout(800)

    pg.get_by_role('button', name='Suggest assignments').click()
    pg.locator('[data-testid^="suggest-row-"]').first.wait_for(timeout=30000)
    pg.screenshot(path=f'{OUT}/desktop-1440-suggest-preview.png')
    pg.get_by_role('button', name=re.compile(r'Apply \d+')).click()
    pg.get_by_text('Assigned ').first.wait_for(timeout=30000)
    pg.wait_for_timeout(1500)
    pg.screenshot(path=f'{OUT}/desktop-1440-applied.png', full_page=True)
    pg.get_by_role('button', name='Undo').click()
    pg.get_by_text('back.').first.wait_for(timeout=30000)
    pg.wait_for_timeout(1500)

    # Phone
    ph = br.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    ph.add_init_script(init)
    pp = ph.new_page()
    pp.on('pageerror', lambda e: errors.append(str(e)))
    pp.goto(WEB + '/dispatch')
    pp.get_by_text('Best truck:').first.wait_for(timeout=30000)
    pp.screenshot(path=f'{OUT}/phone-390-board.png', full_page=False)
    pp.screenshot(path=f'{OUT}/phone-390-board-full.png', full_page=True)
    pp.get_by_role('button', name='Suggestions').first.click()
    pp.locator('[data-testid="truck-suggestions"]').get_by_text('empty mi').first.wait_for(timeout=30000)
    pp.screenshot(path=f'{OUT}/phone-390-suggestions.png', full_page=False)
    pp.get_by_role('button', name='Close').last.click()
    pp.get_by_role('button', name='Suggest assignments').click()
    pp.locator('[data-testid^="suggest-row-"]').first.wait_for(timeout=30000)
    pp.screenshot(path=f'{OUT}/phone-390-suggest-preview.png', full_page=False)
    br.close()

assert not errors, errors
log('ok, screenshots in', OUT)
