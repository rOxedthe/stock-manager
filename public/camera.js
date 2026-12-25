// Live camera in a window: take a photo, or scan a barcode. Works on PCs (webcam) and phones.
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'code_93', 'itf', 'qr_code', 'codabar'];
let detector;
async function getDetector() {
  if (detector !== undefined) return detector;
  detector = null;
  if ('BarcodeDetector' in window) {
    try {
      const ok = await BarcodeDetector.getSupportedFormats();
      const f = FORMATS.filter((x) => ok.includes(x));
      if (f.length) detector = new BarcodeDetector({ formats: f });
    } catch { /* use ZXing */ }
  }
  return detector;
}
function loadZXing() {
  if (window.ZXing) return Promise.resolve();
  return new Promise((res) => {
    const s = document.createElement('script');
    s.src = '/vendor/zxing/index.min.js'; s.onload = res; s.onerror = res;
    document.head.append(s);
  });
}

/** Phones: the built-in camera app is better. PCs: open our live camera window. */
export const useLiveCamera = () => !!navigator.mediaDevices?.getUserMedia && !matchMedia('(pointer: coarse)').matches;

function sheet(title, extra) {
  const s = document.createElement('section');
  s.className = 'sheet dark cam-sheet';
  s.setAttribute('role', 'dialog'); s.setAttribute('aria-modal', 'true'); s.setAttribute('aria-label', title);
  s.innerHTML = `<div class="sheet-body">
    <div class="sheet-head"><button type="button" class="btn ghost" data-close>Close</button><h2></h2><span></span></div>
    <div class="video-wrap cam-wrap"><video playsinline muted></video></div>
    <p class="muted center cam-status">Starting camera...</p>${extra}</div>`;
  s.querySelector('h2').textContent = title;
  document.body.append(s);
  document.body.style.overflow = 'hidden';
  return s;
}

async function open(title, extra) {
  const s = sheet(title, extra);
  const video = s.querySelector('video'), status = s.querySelector('.cam-status');
  let stream = null;
  const close = () => { stream?.getTracks().forEach((t) => t.stop()); s.remove(); document.body.style.overflow = ''; };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } }, audio: false });
    video.srcObject = stream; await video.play().catch(() => {});
    status.textContent = '';
  } catch (e) {
    status.textContent = e.name === 'NotAllowedError'
      ? 'Camera blocked. Click the camera icon in the address bar and allow it, then try again.'
      : 'No camera found on this computer.';
  }
  return { s, video, status, close, ok: () => !!stream };
}

/** Opens the camera; resolves with a JPEG Blob, or null if closed. */
export async function takePhoto() {
  const c = await open('Take photo', `<div class="row"><button type="button" class="btn primary grow big" data-shot>Take photo</button></div>
    <div class="cam-review row" hidden><button type="button" class="btn grow" data-retake>Retake</button><button type="button" class="btn primary grow" data-use>Use photo</button></div>`);
  return new Promise((resolve) => {
    let blob = null;
    const shot = c.s.querySelector('[data-shot]'), review = c.s.querySelector('.cam-review');
    shot.disabled = !c.ok();
    c.s.querySelector('[data-close]').onclick = () => { c.close(); resolve(null); };
    shot.onclick = () => {
      const cv = document.createElement('canvas');
      cv.width = c.video.videoWidth; cv.height = c.video.videoHeight;
      cv.getContext('2d').drawImage(c.video, 0, 0);
      cv.toBlob((b) => { blob = b; c.video.pause(); shot.parentElement.hidden = true; review.hidden = false; }, 'image/jpeg', 0.9);
    };
    c.s.querySelector('[data-retake]').onclick = () => { blob = null; c.video.play(); shot.parentElement.hidden = false; review.hidden = true; };
    c.s.querySelector('[data-use]').onclick = () => { c.close(); resolve(blob); };
  });
}

/** Opens the camera and resolves with the first barcode seen (or typed), or null if closed. */
export async function scanCode() {
  const c = await open('Scan barcode', `<div class="row"><input data-manual inputmode="numeric" placeholder="...or type the barcode" autocomplete="off"><button type="button" class="btn" data-go>Use</button></div>`);
  if (c.ok()) c.status.textContent = 'Hold the barcode in front of the camera';
  const native = await getDetector();
  if (!native) await loadZXing();
  const reader = !native && window.ZXing ? new ZXing.BrowserMultiFormatReader() : null;
  const cv = document.createElement('canvas'), ctx = cv.getContext('2d', { willReadFrequently: true });
  return new Promise((resolve) => {
    let timer;
    const done = (code) => { clearInterval(timer); c.close(); if (code) navigator.vibrate?.(60); resolve(code ? String(code).trim() : null); };
    c.s.querySelector('[data-close]').onclick = () => done(null);
    const manual = c.s.querySelector('[data-manual]');
    c.s.querySelector('[data-go]').onclick = () => manual.value.trim() && done(manual.value);
    manual.onkeydown = (e) => { if (e.key === 'Enter' && manual.value.trim()) done(manual.value); };
    if (!c.ok()) return;
    timer = setInterval(async () => {
      if (c.video.readyState < 2) return;
      try {
        let text = null;
        if (native) text = (await native.detect(c.video))[0]?.rawValue ?? null;
        else if (reader) {
          cv.width = c.video.videoWidth; cv.height = c.video.videoHeight; ctx.drawImage(c.video, 0, 0);
          text = reader.decodeBitmap(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(cv)))).getText();
        }
        if (text) done(text);
      } catch { /* nothing in this frame */ }
    }, 250);
  });
}
