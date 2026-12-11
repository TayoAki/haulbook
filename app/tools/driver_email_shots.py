"""Screenshots of Settings > Driver paperwork by email and the Drivers email field (desktop 1440 + phone 390).
Needs ./dev.sh api (port 3224) and the web export served same-origin:
    npx expo export -p web --output-dir /tmp/f24-web
    DIR=/tmp/f24-web API=http://127.0.0.1:3224 PORT=8124 bun /home/claude/sim/webserve.ts
"""
import json, os, random, string, urllib.request, time
from playwright.sync_api import sync_playwright
WEB='http://127.0.0.1:8124'; API='http://127.0.0.1:3224/v1'; OUT='/home/claude/out/driver-email'
os.makedirs(OUT, exist_ok=True)
rnd=lambda: ''.join(random.choice(string.ascii_lowercase+string.digits) for _ in range(5))
def call(m,p,t=None,b=None):
    h={}; d=None
    if t: h['authorization']=f'Bearer {t}'
    if b is not None: d=json.dumps(b).encode(); h['content-type']='application/json'
    with urllib.request.urlopen(urllib.request.Request(API+p,data=d,method=m,headers=h)) as r: return json.loads(r.read())
s=call('POST','/auth/setup',b={'setupKey':'setup-local','companyName':f'Lone Star Haulers {rnd()} (safe to delete)','mcNumber':'MC 556677','name':'Dana Ruiz','email':f'de-{rnd()}@example.com','password':'password123','sampleData':True})
tok=s['token']
snap=call('GET','/snapshot',tok)
ds=snap['drivers']
call('PATCH',f"/drivers/{ds[0]['id']}",tok,{'emails':[f"{ds[0]['name'].split()[0].lower()}.{rnd()}@gmail.com"]})
if len(ds)>1: call('PATCH',f"/drivers/{ds[1]['id']}",tok,{'emails':[f"{ds[1]['name'].split()[0].lower()}.{rnd()}@yahoo.com"],'emailLang':'es'})
sess={'mode':'live','token':tok,'role':'office','name':'Dana Ruiz'}
init=f"localStorage.setItem('haulbook.session', {json.dumps(json.dumps(sess))})"
with sync_playwright() as p:
    br=p.chromium.launch(executable_path='/usr/bin/google-chrome',args=['--no-sandbox'])
    for w,h,tag in [(1440,960,'desktop'),(390,844,'phone-390')]:
        ctx=br.new_context(viewport={'width':w,'height':h}, device_scale_factor=2 if w<500 else 1)
        ctx.add_init_script(init); pg=ctx.new_page(); errs=[]
        pg.on('pageerror',lambda e: errs.append(str(e)))
        pg.goto(WEB+'/settings'); 
        t=pg.get_by_text('Driver paperwork by email').first; t.wait_for(timeout=30000)
        t.scroll_into_view_if_needed(); time.sleep(0.8)
        card=pg.get_by_text('Also email requests to drivers').first
        card.scroll_into_view_if_needed(); time.sleep(0.5)
        pg.screenshot(path=f'{OUT}/settings-card-{tag}.png')
        pg.goto(WEB+'/drivers'); pg.get_by_text(ds[0]['name']).first.wait_for(timeout=30000); time.sleep(1)
        pg.screenshot(path=f'{OUT}/drivers-{tag}.png', full_page=(w>500))
        # open the email form for the second driver
        if w>500:
            pg.get_by_text('@yahoo.com').first.click(force=True)
        else:
            pg.get_by_text(ds[1]['name']).first.click(force=True); time.sleep(0.5); pg.get_by_text('Email', exact=True).first.click(force=True)
        pg.get_by_text('Email addresses').first.wait_for(timeout=10000); time.sleep(0.6)
        pg.screenshot(path=f'{OUT}/drivers-email-field-{tag}.png')
        # add-driver form with email
        print(tag,'errors',errs)
        ctx.close()
    br.close()
