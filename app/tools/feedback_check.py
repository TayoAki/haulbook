"""Browser check of in-app feedback in the web build (Playwright, Chromium): the Feedback button and form on Billing ›
Needs work (desktop 1440 and phone 390, with a captured screenshot), the driver's form in Spanish, the sign-in screen's
"Can't sign in?" form, Settings › Feedback you've sent after an admin marks it planned, and the offline demo.

Needs: the API (./dev.sh api, port 3230, PLATFORM_ADMIN_TOKEN=admin-test) and the web build:
    npx expo export -p web --output-dir /tmp/f30-web
    DIR=/tmp/f30-web API=http://127.0.0.1:3230 PORT=8130 bun /home/claude/sim/webserve.ts
Screenshots go to OUT (default /home/claude/out/feedback).

    python3 tools/feedback_check.py [web_url] [api_url]
"""
import json, os, random, string, sys, time
import requests
from playwright.sync_api import sync_playwright

WEB = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8130'
API = (sys.argv[2] if len(sys.argv) > 2 else 'http://127.0.0.1:3230') + '/v1'
OUT = os.environ.get('OUT', '/home/claude/out/feedback')
ADMIN = {'x-admin-token': os.environ.get('PLATFORM_ADMIN_TOKEN', 'admin-test')}
os.makedirs(OUT, exist_ok=True)
rnd = lambda: ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(6))
def log(*a): print(time.strftime('%H:%M:%S'), *a, flush=True)

def call(method, path, token=None, body=None, headers=None):
    h = {'authorization': f'Bearer {token}'} if token else {}
    r = requests.request(method, API + path, headers={**h, **(headers or {})}, json=body)
    if r.status_code >= 400: raise RuntimeError(f'{method} {path} {r.status_code} {r.text[:300]}')
    return r.json()

setup = call('POST', '/auth/setup', body={'setupKey': 'setup-local', 'companyName': f'Lone Star Haulers {rnd()} (safe to delete)', 'mcNumber': 'MC 556677', 'name': 'Dana Ruiz', 'email': f'fb-{rnd()}@example.com', 'password': 'password123', 'sampleData': True})
token = setup['token']
cid = json.loads(__import__('base64').urlsafe_b64decode(token.split('.')[1] + '==').decode())['cid']
d0 = setup['sample']['drivers'][0]
drv = call('POST', '/auth/driver/login', body={'phone': d0['phone'], 'pin': d0['pin']})

office_session = {'mode': 'live', 'token': token, 'role': 'office', 'name': 'Dana Ruiz', 'userId': setup['user']['id']}
driver_session = {'mode': 'live', 'token': drv['token'], 'role': 'driver', 'name': drv['user']['name'], 'driverId': drv['user']['id'], 'userId': drv['user']['id']}
problems = []

def page_for(b, w, h, session=None, lang=None):
    ctx = b.new_context(viewport={'width': w, 'height': h}, device_scale_factor=1 if w > 800 else 2)
    init = ''
    if session: init += f"localStorage.setItem('haulbook.session', {json.dumps(json.dumps(session))});"
    if lang: init += f"localStorage.setItem('haulbook.lang', '{lang}');"
    if init: ctx.add_init_script(init)
    p = ctx.new_page()
    p.on('pageerror', lambda e: problems.append(f'page error: {e}'))
    return p

def shot(p, name):
    p.wait_for_timeout(500)
    p.screenshot(path=f'{OUT}/{name}.png')
    log('saved', name)

def fill_form(p, message, trying=None, type_label='Change request', impact='Slows me down'):
    p.get_by_role('radio', name=type_label).first.click()
    p.get_by_label('What would you like to see or change?').fill(message)
    if trying: p.get_by_label('What were you trying to do? (optional)').fill(trying)
    if impact: p.get_by_role('radio', name=impact).click()

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])

    # ---- desktop: Billing › Needs work, sidebar Feedback, captured screenshot
    p = page_for(b, 1440, 900, office_session)
    p.goto(f'{WEB}/billing')
    p.get_by_text('Needs work').first.click()
    p.wait_for_timeout(1200)
    shot(p, '01-billing-desktop-button')
    p.get_by_role('button', name='Send feedback').first.click()
    p.get_by_text("We'll include").wait_for()
    fill_form(p, 'Let me filter Needs work by driver, so I can call one driver about all of his missing PODs.', 'Find every load Marcus still owes a POD on')
    p.get_by_role('button', name='Capture this screen').click()
    p.get_by_role('button', name='Remove').wait_for(timeout=20000)
    shot(p, '02-form-desktop')
    p.get_by_role('button', name='Send').last.click()
    p.get_by_text('Thanks! We got it.').wait_for()
    shot(p, '03-sent-desktop')
    items = call('GET', f'/admin/feedback?company={cid}', headers=ADMIN)['items']
    f = items[0]
    log('stored:', f['type'], f['screen'], f['impact'], 'screenshot' if f.get('screenshotUrl') else 'no screenshot', 'crumbs', len(f['context']['breadcrumb']), f['context']['platform'], f['context']['screenSize'])
    if f['screen'] != 'Billing › Needs work' or not f.get('screenshotUrl'): problems.append(f'stored item wrong: {f["screen"]} {f.get("screenshotUrl")}')
    p.context.close()

    # ---- phone 390: header Feedback button on Billing, form as a bottom sheet; a load page header too
    p = page_for(b, 390, 844, office_session)
    p.goto(f'{WEB}/billing')
    p.get_by_text('Needs work').first.click()
    p.wait_for_timeout(1200)
    shot(p, '04-billing-phone-button')
    p.get_by_role('button', name='Send feedback').first.click()
    p.get_by_text("We'll include").wait_for()
    fill_form(p, 'The Needs work list is long on my phone. Group it by driver?', type_label='Idea', impact='Nice to have')
    shot(p, '05-form-phone')
    p.get_by_role('button', name='Send').last.click()
    p.get_by_text('Thanks! We got it.').wait_for()
    p.get_by_role('button', name='Close').last.click()
    loads = call('GET', '/loads', token)
    lid = (loads if isinstance(loads, list) else loads.get('loads', []))[0]['id']
    p.goto(f'{WEB}/load/{lid}')
    p.wait_for_timeout(1500)
    p.get_by_role('button', name='Send feedback').first.click()
    p.get_by_text("We'll include").wait_for()
    shot(p, '06-load-page-form-phone')
    p.context.close()

    # ---- driver (Spanish): My loads, header Feedback, form
    p = page_for(b, 390, 844, driver_session, lang='es')
    p.goto(f'{WEB}/trips')
    p.wait_for_timeout(1500)
    shot(p, '07-driver-button')
    p.get_by_role('button', name='Enviar comentarios').first.click()
    p.get_by_text('Incluiremos').wait_for()
    p.get_by_role('radio', name='Error').click()
    p.get_by_label('¿Qué le gustaría ver o cambiar?').fill('Quiero ver la dirección de entrega en la lista de cargas.')
    p.get_by_role('radio', name='Me hace ir más lento').click()
    shot(p, '08-driver-form-es')
    p.get_by_role('button', name='Enviar').last.click()
    p.get_by_text('¡Gracias! Lo recibimos.').wait_for()
    shot(p, '09-driver-sent-es')
    p.context.close()

    # ---- sign-in screen: "Can't sign in? Tell us" (no account, email required)
    p = page_for(b, 390, 844)
    p.goto(f'{WEB}/')
    p.get_by_role('button', name="Can't sign in? Tell us").wait_for()
    shot(p, '10-signin-link')
    p.get_by_role('button', name="Can't sign in? Tell us").click()
    p.get_by_label('What would you like to see or change?').fill('I reset my password but the link says it expired.')
    p.get_by_label('Your email').fill(f'locked-{rnd()}@example.com')
    shot(p, '11-signin-form')
    p.get_by_role('button', name='Send').last.click()
    p.get_by_text('Thanks! We got it.').wait_for()
    p.context.close()

    # ---- admin marks the desktop item planned; the owner sees it in Settings › Feedback you've sent
    call('PATCH', f"/admin/feedback/{f['id']}", body={'status': 'planned', 'reply': 'Planned for January: a driver filter on Billing.', 'notes': 'internal only'}, headers=ADMIN)
    p = page_for(b, 1440, 900, office_session)
    p.goto(f'{WEB}/settings')
    p.get_by_text("Feedback you've sent").first.click()
    p.get_by_text('Planned for January').wait_for()
    if p.get_by_text('internal only').count(): problems.append('internal notes shown to the customer')
    shot(p, '12-feedback-sent-list')
    p.context.close()

    # ---- offline demo: kept in the browser, "Sent (demo)"
    p = page_for(b, 1440, 900, {'mode': 'offline', 'role': 'office', 'demo': True, 'name': 'Demo office'})
    p.goto(f'{WEB}/home')
    p.wait_for_timeout(1200)
    p.get_by_role('button', name='Send feedback').first.click()
    fill_form(p, 'Demo: show the trailer number on the load card.', type_label='Idea', impact=None)
    p.get_by_role('button', name='Send').last.click()
    p.get_by_text('Sent (demo)').wait_for()
    shot(p, '13-offline-demo-sent')
    p.context.close()
    b.close()

log('problems:', problems or 'none')
sys.exit(1 if problems else 0)
