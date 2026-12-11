"""Browser check of route optimization in the web build (Playwright, Chromium): the "Optimize stop order" preview on a
multi-stop load, the load's miles card (fuel and tolls), and the Routes screen (daily multi-drop) after Optimize.

Needs: the API (./dev.sh api, port 3228), the fake HERE (bun ../api/scripts/route-opt-fakes.ts, port 4628) and the web build:
    npx expo export -p web --output-dir /tmp/f28-web
    DIR=/tmp/f28-web API=http://127.0.0.1:3228 PORT=8128 bun /home/claude/sim/webserve.ts
Screenshots at 1440 (desktop) and 390 (phone) go to OUT (default /home/claude/out/route-opt).

    python3 tools/route_opt_check.py [web_url] [api_url]
"""
import json, os, random, string, subprocess, sys, time
from datetime import datetime, timedelta, timezone
import requests
from playwright.sync_api import sync_playwright

WEB = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8128'
API = (sys.argv[2] if len(sys.argv) > 2 else 'http://127.0.0.1:3228') + '/v1'
DB = os.environ.get('DATABASE_URL', 'postgres://hb:hb@127.0.0.1:5432/haulbook_f28')
OUT = os.environ.get('OUT', '/home/claude/out/route-opt')
os.makedirs(OUT, exist_ok=True)
rnd = lambda: ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(6))
def log(*a): print(time.strftime('%H:%M:%S'), *a, flush=True)

def call(method, path, token=None, body=None):
    r = requests.request(method, API + path, headers={'authorization': f'Bearer {token}'} if token else {}, json=body)
    if r.status_code >= 400: raise RuntimeError(f'{method} {path} {r.status_code} {r.text[:300]}')
    return r.json()

def psql(q):
    subprocess.run(['psql', DB, '-q', '-v', 'ON_ERROR_STOP=1', '-c', q], check=True, capture_output=True)

setup = call('POST', '/auth/setup', body={'setupKey': 'setup-local', 'companyName': f'Lone Star Haulers {rnd()} (safe to delete)', 'mcNumber': 'MC 556677', 'name': 'Dana Ruiz', 'email': f'ro-{rnd()}@example.com', 'password': 'password123', 'sampleData': True})
token = setup['token']
cid = json.loads(__import__('base64').urlsafe_b64decode(token.split('.')[1] + '==').decode())['cid']
call('PUT', '/routing/settings', token, {'yardAddress': '500 Yard Rd, Dallas, TX 75207', 'shiftStart': '07:00', 'shiftEnd': '18:00', 'serviceMin': 20, 'timeTolerancePct': 10})
for gal, ppg, ago in [(120, 3.94, 3), (95, 3.81, 9), (140, 3.88, 16)]:
    psql(f"insert into fuel_purchases (id, \"companyId\", \"purchasedAt\", gallons, \"pricePerGallon\", \"totalAmount\", \"fuelType\", source, status) values ('fp_{rnd()}', '{cid}', now() - interval '{ago} days', {gal}, {ppg}, {round(gal * ppg, 2)}, 'diesel', 'typed', 'confirmed')")

tz_off = '-06:00'
tomorrow = (datetime.now(timezone.utc) + timedelta(days=1)).strftime('%Y-%m-%d')
day3 = (datetime.now(timezone.utc) + timedelta(days=3)).strftime('%Y-%m-%d')
at = lambda d, hm: f'{d}T{hm}:00{tz_off}'

# Three route trucks with drivers, 12 pallets each.
drivers = []
for name, unit in [('Luis Ortega', '21'), ('Mae Johnson', '22'), ('Sam Patel', '23')]:
    d = call('POST', '/drivers', token, {'name': name, 'phone': f'6{random.randint(10**8, 10**9 - 1)}', 'pin': '4321', 'truck': f'Box {unit}'})
    drivers.append(d['id'])
trucks = call('GET', '/routing/trucks', token)['trucks']
for t in trucks:
    if t['unit'].startswith('Box'): call('PATCH', f"/routing/trucks/{t['id']}", token, {'capacityPallets': 12, 'mpg': 9.5})
# Sample drivers' trucks stay off the day's route: take their drivers off (they're on long-haul loads).
for t in trucks:
    if not t['unit'].startswith('Box'):
        psql(f"update truck_assignments set \"endsAt\" = now() where \"truckId\" = '{t['id']}' and \"endsAt\" is null")

# A multi-stop load in a poor order, with a Waco appointment.
ml = call('POST', '/loads', token, {'loadNumber': 'LS-4410', 'pickupNumber': 'PU 88123', 'rate': 3850, 'driverId': drivers[0], 'pickupCity': 'Dallas, TX', 'pickupAt': at(tomorrow, '06:00'),
                                   'deliveryCity': 'Austin, TX', 'deliveryAt': at(day3, '15:00'), 'commodity': 'Grocery', 'weightLbs': 38000,
                                   'stops': [{'city': 'Houston, TX', 'type': 'delivery'}, {'city': 'San Antonio, TX', 'type': 'delivery'}, {'city': 'Waco, TX', 'type': 'delivery', 'at': at(tomorrow, '09:30')}]})
# Two local loads tomorrow (picked up in town, delivered by 4 pm).
for num, a, b in [('LS-4501', 'Dallas, TX', 'Fort Worth, TX'), ('LS-4502', 'Fort Worth, TX', 'Dallas, TX')]:
    call('POST', '/loads', token, {'loadNumber': num, 'rate': 650, 'pickupCity': a, 'pickupAt': at(tomorrow, '08:00'), 'deliveryCity': b, 'deliveryAt': at(tomorrow, '16:00')})

CSV = '\n'.join([
    'name,address,from,to,pallets',
    'Elm Deli,"100 Elm St, Dallas, TX 75201",08:00,10:30,2',
    'Ross Market,"2200 Ross Ave, Dallas, TX 75201",,,3',
    'Akard Cafe,"300 N Akard St, Dallas, TX 75201",13:00,15:00,1',
    'Addison Foods,"4000 Belt Line Rd, Addison, TX 75001",,,4',
    'Marilla Bistro,"1500 Marilla St, Dallas, TX 75201",09:30,12:00,2',
    'Pearl Grocer,"700 N Pearl St, Dallas, TX 75201",,,2',
    'Arlington Mart,"2000 E Lamar Blvd, Arlington, TX 76006",10:00,16:00,3',
    'Legacy Kitchen,"6000 Legacy Dr, Plano, TX 75024",,,2',
    'Northside Supply,"3000 N Main St, Fort Worth, TX 76164",,,1',
    'Forest Lane Deli,"8000 Forest Ln, Dallas, TX 75243",11:00,14:00,2',
    'Stemmons Depot,"2500 N Stemmons Fwy, Dallas, TX 75207",,,3',
    'Cockrell Hill Foods,"1200 S Cockrell Hill Rd, Dallas, TX 75211",,,2',
    'Central Market,"9000 N Central Expy, Dallas, TX 75231",07:30,09:30,2',
    'Big Order Co,"1000 W Airport Fwy, Irving, TX 75062",,,30',
    'Nowhere Inc,"1 Nowhere Rd, Atlantis, ZZ 00000",,,1',
])

session = json.dumps({'mode': 'live', 'token': token, 'role': 'office', 'name': 'Dana Ruiz'})
with sync_playwright() as p:
    b = p.chromium.launch()
    for label, vp in [('desktop', {'width': 1440, 'height': 1000}), ('phone', {'width': 390, 'height': 844})]:
        ctx = b.new_context(viewport=vp, device_scale_factor=2 if label == 'phone' else 1, timezone_id='America/Chicago')
        ctx.add_init_script(f"localStorage.setItem('haulbook.session', {json.dumps(session)})")
        pg = ctx.new_page()
        errors = []
        pg.on('pageerror', lambda e: errors.append(str(e)))
        # Load page: Optimize button and the miles card with fuel and tolls
        pg.goto(f"{WEB}/load/{ml['id']}"); pg.wait_for_selector('text=Optimize stop order', timeout=30000)
        pg.wait_for_selector('text=Route cost', timeout=20000)
        pg.get_by_text('Route cost', exact=False).first.scroll_into_view_if_needed(); pg.mouse.wheel(0, 250); pg.wait_for_timeout(500)
        pg.screenshot(path=f'{OUT}/load-miles-card-{label}.png')
        pg.mouse.wheel(0, -20000); pg.wait_for_timeout(300)
        # Optimize preview
        pg.get_by_text('Optimize stop order').first.click()
        pg.wait_for_selector('text=Optimized', timeout=30000); pg.wait_for_timeout(500)
        if label == 'desktop': pg.set_viewport_size({'width': 1440, 'height': 1000})
        pg.screenshot(path=f'{OUT}/optimize-preview-{label}.png', full_page=True)
        # Routes
        pg.goto(f'{WEB}/routes'); pg.wait_for_selector('text=Add addresses (CSV)', timeout=30000)
        box = pg.get_by_label('Or paste the CSV') if pg.get_by_label('Or paste the CSV').count() else pg.locator('textarea').first
        box.fill(CSV); box.blur(); pg.wait_for_selector('text=addresses ready', timeout=15000)
        pg.screenshot(path=f'{OUT}/routes-setup-{label}.png', full_page=True)
        pg.get_by_text('Optimize', exact=True).last.click()
        pg.wait_for_selector("text=didn't fit", timeout=30000); pg.wait_for_timeout(1500)
        if label == 'desktop':
            pg.set_viewport_size({'width': 1440, 'height': 2300}); pg.wait_for_timeout(800)
            pg.screenshot(path=f'{OUT}/routes-plan-{label}.png')
        else:
            pg.get_by_text(' stops', exact=False).filter(has_text='routes').first.scroll_into_view_if_needed(); pg.wait_for_timeout(500)
            pg.screenshot(path=f'{OUT}/routes-plan-{label}.png')
            pg.get_by_text('Start: Yard').first.scroll_into_view_if_needed(); pg.mouse.wheel(0, 200); pg.wait_for_timeout(500)
            pg.screenshot(path=f'{OUT}/routes-plan-route-{label}.png')
        log(label, 'errors:', errors[:3])
        ctx.close()
    b.close()

# Create loads through the API for the last plan (the screenshot step above stops before booking).
log('done', OUT)
