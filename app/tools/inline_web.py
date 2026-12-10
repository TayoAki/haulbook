# Turn an Expo web export (single bundle) into one self-contained HTML file for hosting as an artifact.
import base64, glob, os, re, sys
src, out = sys.argv[1], sys.argv[2]
js_path = glob.glob(os.path.join(src, '_expo/static/js/web/*.js'))[0]
js = open(js_path, encoding='utf-8').read()
mime = {'.png': 'image/png', '.ttf': 'font/ttf', '.jpg': 'image/jpeg'}
def data_uri(m):
    rel = m.group(1)
    p = os.path.join(src, rel.lstrip('/'))
    if not os.path.exists(p): return m.group(0)
    b = base64.b64encode(open(p, 'rb').read()).decode()
    return '"data:%s;base64,%s"' % (mime.get(os.path.splitext(p)[1], 'application/octet-stream'), b)
js = re.sub(r'"(/assets/[^"]+)"', data_uri, js)
js = js.replace('</script', '<\\/script')
html = open(os.path.join(src, 'index.html'), encoding='utf-8').read()
html = re.sub(r'<link rel="icon"[^>]*/>', '', html)
html = html.replace('<title>HaulBook</title>', '<title>HaulBook demo</title>\n    <meta name="claude:search" content="HaulBook, a trucking back-office app demo. Sign in as the office or a driver to try booking loads, scanning paperwork, reviewing scans in a document inbox, and sending invoice packets. Runs offline with sample data. Also called a TMS, dispatch and billing app." />')
# Expo Router reads the path: start every visit at the app root.
pre = "<script>try{if(location.pathname!=='/'){history.replaceState(null,'','/'+location.search)}}catch(e){}</script>"
html = re.sub(r'<script src="[^"]+" defer></script>', lambda m: pre + '\n<script>' + js + '</script>', html)
open(out, 'w', encoding='utf-8').write(html)
print(out, round(os.path.getsize(out) / 1e6, 2), 'MB')
