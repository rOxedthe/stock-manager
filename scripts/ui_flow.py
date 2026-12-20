import subprocess, time, os, sys, tempfile, json, datetime
from playwright.sync_api import sync_playwright

"""End-to-end UI flow + accessibility audit.

Needs: python3 -m pip install playwright, a Chrome/Chromium (CHROME_PATH), and `npm install` (for axe-core).
Run:   python3 scripts/ui_flow.py     (writes reports/accessibility.md and reports/accessibility.json)
"""
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHROME = os.environ.get('CHROME_PATH', '/usr/bin/google-chrome')
PORT = '3124'; BASE = f'http://localhost:{PORT}'
data = tempfile.mkdtemp()
env = {**os.environ, 'PORT': PORT, 'DATA_DIR': data, 'PUBLIC_URL': BASE, 'ESEWA_ENV': 'test',
       'MANUAL_QR_IMAGE_URL': '/icon.svg', 'ADMIN_EMAIL': 'owner@test.local', 'ADMIN_PASSWORD': 'owner-pass-123',
       'SHIPPING_FEES': '{"NPR":150}'}
srv = subprocess.Popen(['node', '--disable-warning=ExperimentalWarning', 'server.js'], cwd=ROOT, env=env,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
time.sleep(2)
errors = []; a11y = {}
AXE = open(os.path.join(ROOT, 'node_modules/axe-core/axe.min.js')).read()

def audit(pg, name):
    pg.evaluate(AXE)
    res = pg.evaluate("axe.run(document, {runOnly:['wcag2a','wcag2aa','wcag21a','wcag21aa','best-practice']})")
    a11y[name] = [{'id': v['id'], 'impact': v['impact'], 'help': v['help'], 'n': len(v['nodes']),
                   'sample': v['nodes'][0]['html'][:140]} for v in res['violations']]

try:
  with sync_playwright() as p:
    b = p.chromium.launch(executable_path=CHROME, headless=True, args=['--no-sandbox'])
    ctx = b.new_context(**p.devices['Pixel 7'], bypass_csp=True)
    pg = ctx.new_page()
    pg.on('console', lambda m: errors.append(('console', m.text)) if m.type == 'error' and '40' not in m.text[:0] else None)
    pg.on('pageerror', lambda e: errors.append(('pageerror', str(e))))

    # 1. signed-out staff page redirects to login, then sign in
    pg.goto(BASE + '/'); pg.wait_for_url('**/login.html**')
    audit(pg, 'login')
    pg.fill('#email', 'owner@test.local'); pg.fill('#password', 'wrong-password'); pg.click('#go')
    pg.wait_for_selector('#error:not([hidden])')
    pg.fill('#password', 'owner-pass-123'); pg.click('#go'); pg.wait_for_url(BASE + '/')
    pg.wait_for_selector('#addBtn')

    # 2. add a priced item
    pg.click('#addBtn'); pg.wait_for_selector('#formSheet:not([hidden])')
    pg.fill('#name', 'Classic hoodie'); pg.fill('#category', 'Hoodie'); pg.fill('#size', 'M'); pg.fill('#color', 'Black')
    pg.fill('#quantity', '5'); pg.fill('#price_NPR', '1500')
    audit(pg, 'stock-form')
    pg.click('#saveBtn'); pg.wait_for_selector('#formSheet', state='hidden'); pg.wait_for_selector('.card')
    audit(pg, 'stock-list')

    # 3. shop: product shown with price, add to cart
    shop = ctx.new_page(); shop.on('pageerror', lambda e: errors.append(('pageerror', str(e))))
    shop.goto(BASE + '/shop/'); shop.wait_for_selector('.product')
    assert 'NPR 1,500.00' in shop.inner_text('.product'), shop.inner_text('.product')
    audit(shop, 'shop-home')
    shop.fill('input[type=number]', '2'); shop.click('text=Add to cart')
    shop.wait_for_function("document.querySelector('#cartLink').textContent.includes('(2)')")

    # 4. checkout with COD
    shop.goto(BASE + '/shop/checkout.html'); shop.wait_for_selector('#form')
    assert 'NPR 3,150.00' in shop.inner_text('#totals'), shop.inner_text('#totals')
    shop.click('#place'); shop.wait_for_selector('#error:not([hidden])')   # empty form is refused politely
    shop.fill('#name', 'Sita Rai'); shop.fill('#phone', '9800000000'); shop.fill('#address', 'Baneshwor'); shop.fill('#city', 'Kathmandu')
    audit(shop, 'checkout')
    shop.check('#m-cod'); shop.click('#place'); shop.wait_for_url('**/shop/order.html**')
    shop.wait_for_selector('#content:not([hidden])')
    assert 'ORD-000001' in shop.inner_text('#number'); assert 'cash' in shop.inner_text('#summary').lower()
    audit(shop, 'order-cod')
    cod_url = shop.url

    # 5. second order, eSewa: browser is sent to eSewa with a signed form
    shop.goto(BASE + '/shop/'); shop.wait_for_selector('.product'); shop.click('text=Add to cart')
    shop.goto(BASE + '/shop/checkout.html'); shop.wait_for_selector('#form')
    shop.fill('#name', 'Ram K'); shop.fill('#phone', '9811111111'); shop.fill('#address', 'Lazimpat'); shop.fill('#city', 'Kathmandu')
    posted = {}
    def esewa(route, request):
        posted['data'] = request.post_data
        route.fulfill(status=200, content_type='text/html', body='<h1>eSewa sandbox</h1>')
    shop.route('**/rc-epay.esewa.com.np/**', esewa)
    shop.check('#m-esewa'); shop.click('#place'); shop.wait_for_url('**rc-epay.esewa.com.np**')
    assert 'signature=' in posted['data'] and 'total_amount=1650.00' in posted['data'], posted
    assert 'transaction_uuid=ORD-000002-' in posted['data']

    # 6. third order, QR/bank: customer sees QR; staff confirm it
    shop.goto(BASE + '/shop/'); shop.wait_for_selector('.product'); shop.click('text=Add to cart')
    shop.goto(BASE + '/shop/checkout.html'); shop.wait_for_selector('#form')
    shop.fill('#name', 'Gita T'); shop.fill('#phone', '9822222222'); shop.fill('#address', 'Patan'); shop.fill('#city', 'Lalitpur')
    shop.check('#m-manual_qr'); shop.click('#place'); shop.wait_for_url('**/shop/order.html**'); shop.wait_for_selector('#qrBox:not([hidden])')
    assert shop.get_attribute('#qrBox img', 'alt')
    qr_url = shop.url

    # 7. staff orders page: confirm QR payment, ship the COD order, deliver it
    pg.goto(BASE + '/orders.html'); pg.wait_for_selector('.card')
    audit(pg, 'orders-list')
    pg.fill('#q', 'Gita'); pg.wait_for_function("document.querySelectorAll('#list .card').length===1")
    pg.click('#list .card'); pg.wait_for_selector('#detail:not([hidden])')
    audit(pg, 'order-detail')
    pg.click('text=Confirm payment received'); pg.wait_for_function("document.querySelector('#detailBody').innerText.includes('Paid')")
    pg.click('#closeDetail')
    shop.goto(qr_url); shop.wait_for_selector('#content:not([hidden])'); assert 'Payment received' in shop.inner_text('#summary')

    pg.fill('#q', 'Sita'); pg.wait_for_function("document.querySelectorAll('#list .card').length===1")
    pg.click('#list .card'); pg.wait_for_selector('#courier')
    pg.fill('#courier', 'Pathao'); pg.fill('#tracking', 'PTH-1'); pg.click('text=Hand to courier (cash on delivery)')
    pg.wait_for_selector('text=Courier collects')
    pg.select_option('.ship select', 'delivered'); pg.click('.ship >> text=Update')
    pg.wait_for_function("document.querySelector('#detailBody').innerText.includes('Delivered')")
    pg.wait_for_selector('text=Courier handed over the cash')
    shop.goto(cod_url); shop.wait_for_selector('#content:not([hidden])')
    assert 'Delivered' in shop.inner_text('#summary') and 'Pathao' in shop.inner_text('#delivery')

    # 8. reports + stock after three orders (2 + 1 + 1 sold of 5)
    pg.goto(BASE + '/reports.html'); pg.wait_for_selector('#sales table'); time.sleep(1)
    audit(pg, 'reports')
    assert 'Classic hoodie' in pg.inner_text('#sales')
    pg.goto(BASE + '/'); pg.wait_for_selector('.card'); assert pg.inner_text('.badge') == '1', pg.inner_text('.badge')

    # 9. problem report reaches the issue list
    shop.goto(BASE + '/shop/'); shop.click('#report'); shop.fill('#rp-text', 'The size menu is confusing'); shop.click('dialog >> text=Send')
    shop.wait_for_selector('text=we have your report')
    pg.goto(BASE + '/reports.html'); pg.wait_for_selector('text=The size menu is confusing')
    b.close()
  print('FLOW OK')
except Exception as e:
  print('FLOW FAILED:', repr(e)[:800]); errors.append(('fail', repr(e)[:200]))
finally:
  srv.terminate()
  err = srv.stderr.read().decode()[-600:]
  if err.strip(): print('SERVER STDERR:', err)

print('JS errors:', [e for e in errors if e[0] != 'fail'])
os.makedirs(os.path.join(ROOT, 'reports'), exist_ok=True)
json.dump(a11y, open(os.path.join(ROOT, 'reports/accessibility.json'), 'w'), indent=1)
total = sum(len(v) for v in a11y.values())
lines = ['# Accessibility report', '', f'Generated {datetime.date.today()} by `scripts/ui_flow.py` using axe-core (WCAG 2.0/2.1 A + AA and best practices),',
         'on a phone-sized viewport, while driving the real screens through a full order.', '',
         f'**{total} violation type(s) across {len(a11y)} screens.**', '', '| Screen | Violations |', '| --- | --- |']
for page, vs in a11y.items():
    lines.append(f"| {page} | {'none' if not vs else '; '.join(v['id'] + ' (' + str(v['impact']) + ' x' + str(v['n']) + ')' for v in vs)} |")
lines += ['', 'Automated checks catch roughly a third of accessibility problems. Still to verify by hand: screen reader',
          '(TalkBack/VoiceOver) walkthrough of checkout, focus order inside the slide-up panels, and zoom to 200%.']
open(os.path.join(ROOT, 'reports/accessibility.md'), 'w').write('\n'.join(lines) + '\n')
for page, vs in a11y.items():
  print(f'{page}: {len(vs)} violation type(s)')
  for v in vs: print(f"   [{v['impact']}] {v['id']} x{v['n']}: {v['help']}  e.g. {v['sample']}")
sys.exit(1 if any(e[0] == 'fail' for e in errors) else 0)
