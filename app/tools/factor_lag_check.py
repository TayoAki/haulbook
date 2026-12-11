"""Browser check of factor statement import and Billing speed in the web build (Playwright, Chromium).

Needs: the API (./dev.sh api, port 3226) and the web build served same-origin:
    npx expo export -p web --output-dir /tmp/f26-web
    DIR=/tmp/f26-web API=http://127.0.0.1:3226 PORT=8126 bun /home/claude/sim/webserve.ts
Makes a sample company with two months of delivered loads (scans, a rescan, extras, invoices exported and
submitted; times written straight to the database with psql so the report has a history), uploads a factor statement
CSV built from its invoices, and takes screenshots at 1440 (desktop) and 390 (phone) of the import preview, Billing
speed and Today into OUT.

    python3 tools/factor_lag_check.py [web_url] [api_url]
"""
import json, os, random, re, string, subprocess, sys, time
from datetime import datetime, timedelta, timezone
import requests
from playwright.sync_api import sync_playwright

WEB = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8126'
API = (sys.argv[2] if len(sys.argv) > 2 else 'http://127.0.0.1:3226') + '/v1'
DB = os.environ.get('DATABASE_URL', 'postgres://hb:hb@127.0.0.1:5432/haulbook_f26')
OUT = os.environ.get('OUT', '/home/claude/out/factor-lag')
os.makedirs(OUT, exist_ok=True)
rnd = lambda: ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(6))
def log(*a): print(time.strftime('%H:%M:%S'), *a, flush=True)

def call(method, path, token=None, body=None, files=None, data=None):
    h = {'authorization': f'Bearer {token}'} if token else {}
    r = requests.request(method, API + path, headers=h, json=body, files=files, data=data)
    if r.status_code >= 400: raise RuntimeError(f'{method} {path} {r.status_code} {r.text[:300]}')
    return r.json()

def psql(q):
    subprocess.run(['psql', DB, '-q', '-v', 'ON_ERROR_STOP=1', '-c', q], check=True, capture_output=True)

setup = call('POST', '/auth/setup', body={'setupKey': 'setup-local', 'companyName': f'Lone Star Haulers {rnd()} (safe to delete)', 'mcNumber': 'MC 556677', 'name': 'Dana Ruiz', 'email': f'flag-{rnd()}@example.com', 'password': 'password123', 'sampleData': True})
token = setup['token']
call('PATCH', '/settings', token, {'factorName': 'RTS Financial', 'factorMethod': 'export', 'billingMode': 'factor'})
snap = call('GET', '/snapshot', token)
brokers = [b['id'] for b in snap['brokers']] + [call('POST', '/brokers', token, {'name': 'Coyote Logistics', 'email': 'ap@coyote.example', 'mc': 'MC 561135'})['id']]
drivers = [d['id'] for d in snap['drivers']]
for name in ['Ana Ruiz', 'Marcus Lee']:
    drivers.append(call('POST', '/drivers', token, {'name': name, 'phone': f'6{random.randint(10**8, 10**9 - 1)}', 'pin': '4321', 'truck': str(random.randint(100, 199))})['id'])

now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
iso = lambda d: d.isoformat().replace('+00:00', 'Z')
cities = [('Dallas, TX', 'Memphis, TN'), ('Fort Worth, TX', 'Little Rock, AR'), ('Houston, TX', 'Atlanta, GA'), ('Austin, TX', 'Denver, CO'), ('El Paso, TX', 'Phoenix, AZ')]
# (days before now delivered, hours to POD, rescan note or None, extra wait hours or None, hours from paperwork to billed or None = not billed)
plan = [(34, 0.5, None, None, 3), (31, 2, None, None, 20), (29, 1, 'Signature is missing', None, 5), (27, 0.3, None, 26, 2),
        (24, 4, None, None, 1), (10, 0.5, None, None, 2), (9, 1, 'Part of the page is cut off', None, 4), (8, 0.2, None, None, 1.5),
        (7, 30, None, None, 3), (6, 0.5, None, 9, 2), (5, 0.4, None, None, 1), (3, 1, None, None, 2), (2, 6, None, None, None), (1, 0.5, None, 20, None)]
loads = []
for i, (ago, pod_h, rescan, extra_h, bill_h) in enumerate(plan):
    pu, de = cities[i % len(cities)]
    delivered = now - timedelta(days=ago) + timedelta(hours=(i * 5) % 9 - 4)
    num = f'FL-{2101 + i}'
    l = call('POST', '/loads', token, {'loadNumber': num, 'pickupNumber': f'PU {i}', 'brokerId': brokers[i % len(brokers)], 'driverId': drivers[i % len(drivers)], 'pickupCity': pu, 'deliveryCity': de,
                                       'pickupAt': iso(delivered - timedelta(days=1)), 'deliveryAt': iso(delivered), 'rate': 1400 + 175 * i, 'miles': 400 + 30 * i})
    for t, s in [('rate_con', 'ratecon'), ('pod', 'pod')]:
        call('POST', f"/loads/{l['id']}/documents", token, files={'samples': (None, s)}, data={'type': t})
    call('PATCH', f"/loads/{l['id']}", token, {'status': 'delivered', 'deliveredAt': iso(delivered)})
    loads.append((l['id'], num, delivered, pod_h, rescan, extra_h, bill_h))

billed = [x for x in loads if x[6] is not None]
exp = call('POST', '/packets/export', token, {'loadIds': [x[0] for x in billed]})
inv_by_load = {i['loadId']: i for i in exp['invoices']}
co = subprocess.run(['psql', DB, '-At', '-c', f"select \"companyId\" from loads where id = '{loads[0][0]}'"], capture_output=True, text=True).stdout.strip()

for lid, num, delivered, pod_h, rescan, extra_h, bill_h in loads:
    t = lambda h: iso(delivered + timedelta(hours=h))
    psql(f"update loads set \"createdAt\" = '{iso(delivered - timedelta(days=3))}' where id = '{lid}'")
    psql(f"delete from doc_events where \"loadId\" = '{lid}'")
    ev = [('rate_con', 'uploaded', None, iso(delivered - timedelta(days=3))), ('pod', 'uploaded', None, t(pod_h))]
    done = pod_h
    if rescan:
        ev += [('pod', 'rescan', rescan, t(pod_h + 1)), ('pod', 'uploaded', None, t(pod_h + 15))]
        done = pod_h + 15
    if extra_h:
        psql(f"insert into accessorials (id, \"companyId\", \"loadId\", type, \"reportedAt\", status, unit, quantity, \"customerRate\", \"driverRate\", \"billCustomer\", \"payDriver\", \"decidedAt\") values ('a_{rnd()}{rnd()}', '{co}', '{lid}', 'detention', '{t(0.2)}', 'approved', 'hour', 3, 50, 25, true, true, '{t(0.2 + extra_h)}')")
        done = max(done, 0.2 + extra_h)
    for d, k, n, at in ev:
        psql(f"insert into doc_events (\"companyId\", \"loadId\", \"docType\", kind, note, at) values ('{co}', '{lid}', '{d}', '{k}', {('$$' + n + '$$') if n else 'null'}, '{at}')")
    if bill_h is not None and lid in inv_by_load:
        at = t(done + bill_h)
        psql(f"update invoices set \"exportedAt\" = '{at}', \"createdAt\" = '{at}' where id = '{inv_by_load[lid]['id']}'")

# Older loads were submitted to the factor (the newest two stay exported, waiting for the upload to be recorded).
sub = [x for x in billed[:-2]]
for lid, num, delivered, *_ in sub:
    inv = inv_by_load[lid]
    at = subprocess.run(['psql', DB, '-At', '-c', f"select to_char(\"exportedAt\" at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from invoices where id = '{inv['id']}'"], capture_output=True, text=True).stdout.strip()
    call('POST', '/invoices/submitted', token, {'invoiceIds': [inv['id']], 'reference': 'S-4471', 'submittedOn': at})
log('company ready:', len(loads), 'loads,', len(exp['invoices']), 'invoices')

# A factor purchase / remittance report built from those invoices.
invs = [inv_by_load[x[0]] for x in billed]
num_of = {x[0]: x[1] for x in loads}
bname = {b['id']: b['name'] for b in call('GET', '/snapshot', token)['brokers']}
def debtor(inv):
    return bname.get(next(l['brokerId'] for l in call('GET', '/snapshot', token)['loads'] if l['id'] == inv['loadId']), '')
day = lambda d: d.strftime('%m/%d/%Y')
rows = ['Schedule #,Invoice #,Load #,Debtor,Invoice Amount,Advance,Fee,Reserve,Date,Status']
for k, inv in enumerate(invs[:9]):
    tot = inv['total']; fee = round(tot * 0.02, 2); res = round(tot * 0.01, 2)
    status = ['Purchased', 'Purchased', 'Paid', 'Purchased', 'Chargeback', 'Purchased', 'Funded', 'Paid', 'Purchased'][k]
    ref_inv, ref_load = inv['number'], num_of[inv['loadId']]
    if k == 3: ref_inv = ''            # matched by load #
    if k == 6: ref_inv, ref_load = '', ''  # matched by amount + broker
    rows.append(f'S-4471,{ref_inv},{ref_load},"{debtor(inv)}",{tot:.2f},{tot - fee - res:.2f},{fee:.2f},{res:.2f},{day(now - timedelta(days=2))},{status}')
rows.append(f'S-4471,INV-88812,ZX-1,"Echo Global",1999.00,1939.03,39.98,20.00,{day(now - timedelta(days=2))},Purchased')
csv_path = f'/tmp/f26-rts-purchases-{rnd()}.csv'
open(csv_path, 'w').write('\n'.join(rows) + '\n')

session = {'mode': 'live', 'token': token, 'role': 'office', 'name': 'Dana Ruiz'}
init = f"localStorage.setItem('haulbook.session', {json.dumps(json.dumps(session))})"
errors = []
with sync_playwright() as p:
    br = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    for label, vp in [('phone-390', {'width': 390, 'height': 844}), ('desktop-1440', {'width': 1440, 'height': 960})]:
        ctx = br.new_context(viewport=vp, device_scale_factor=2 if vp['width'] < 500 else 1)
        ctx.add_init_script(init)
        pg = ctx.new_page()
        pg.on('pageerror', lambda e: errors.append(str(e)))
        pg.goto(WEB + '/factor-import')
        with pg.expect_file_chooser() as fc:
            pg.get_by_text('Choose CSV or Excel file').click()
        fc.value.set_files(csv_path)
        pg.get_by_text('Preview', exact=True).click()
        pg.get_by_text('What happens' if label.startswith('desktop') else 'Mark funded').first.wait_for(timeout=30000)
        pg.wait_for_timeout(500)
        pg.screenshot(path=f'{OUT}/{label}-import-preview.png', full_page=True)
        log(label, 'import preview')
        if label.startswith('desktop'):
            pg.get_by_text(re.compile(r'^Apply \d+ row')).first.click()
            pg.get_by_text('Applied:', exact=False).first.wait_for(timeout=30000)
            pg.wait_for_timeout(300)
            pg.screenshot(path=f'{OUT}/{label}-import-applied.png', full_page=True)
            log(label, 'applied')
        else:
            pg.get_by_text('Discard', exact=True).click()
            pg.wait_for_timeout(500)
        pg.goto(WEB + '/billing?tab=speed')
        pg.get_by_text('Top blockers by hours').wait_for(timeout=30000)
        pg.wait_for_timeout(800)
        pg.screenshot(path=f'{OUT}/{label}-billing-speed.png', full_page=True)
        log(label, 'billing speed')
        pg.goto(WEB + '/home')
        pg.get_by_text('Billed same day:', exact=False).first.wait_for(timeout=30000)
        pg.wait_for_timeout(500)
        pg.screenshot(path=f'{OUT}/{label}-today.png', full_page=True)
        log(label, 'today')
        ctx.close()
    br.close()
if errors: print('page errors:', errors); sys.exit(1)
print('ok, screenshots in', OUT)
