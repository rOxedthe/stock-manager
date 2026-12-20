// "Install app" button + service worker, on every page. No app store needed.
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

const box = document.getElementById('installBox');
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
const ua = navigator.userAgent;
const ios = /iPhone|iPad|iPod/.test(ua);
const inApp = /WhatsApp|FBAN|FBAV|Instagram|Line\//i.test(ua);

function show(html) { if (box) { box.innerHTML = html; box.hidden = false; } }

if (box && !standalone) {
  if (inApp) {
    show('<strong>To install the app:</strong> tap ⋮ or the share icon and choose <b>Open in Chrome</b> (Android) or <b>Open in Safari</b> (iPhone), then come back to this page.');
  } else if (ios) {
    show('<strong>Install on iPhone:</strong> tap the <b>Share</b> button (square with arrow) at the bottom, then <b>Add to Home Screen</b>.');
  } else {
    show('<strong>Install the app:</strong> tap ⋮ (top right in Chrome) and choose <b>Install app</b> or <b>Add to Home screen</b>.');
  }
  let deferred = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    box.hidden = false;
    box.innerHTML = '';
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn primary block'; b.textContent = '⬇ Install Ronin Stock app';
    b.addEventListener('click', async () => { deferred.prompt(); await deferred.userChoice; deferred = null; box.hidden = true; });
    const p = document.createElement('p'); p.className = 'muted center'; p.textContent = 'Free, no Play Store. Updates itself.';
    box.append(b, p);
  });
  window.addEventListener('appinstalled', () => { box.hidden = true; });
}
