// Offline app shell. Only same-origin static files are cached; GitHub API calls are never intercepted.
const VERSION = 'hub-mobile-v21';
const SHELL = ['./receipt-camera.mjs','./ticket.mjs','./receipt-parse.mjs','./ocr/worker.min.js','./ocr/tesseract.min.js','./ocr/tesseract-core-lstm.wasm.js','./ocr/eng.traineddata.gz','./', './index.html', './styles.css', './app.mjs', './music.mjs', './jsqr.js', './crypto.mjs', './biometric.mjs', './sync.mjs', './location.mjs', './manifest.webmanifest', './icon.svg', './apple-touch-icon.png', './icon-192.png', './icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(VERSION).then(cache => cache.addAll(SHELL.map(url => new Request(url, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('hub-mobile-') && k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.endsWith('/version.json')) return;
  // Network first so updates arrive on the next launch; the cached copy is used offline or on a very slow network.
  event.respondWith(caches.open(VERSION).then(async cache => {
    const cached = await cache.match(request, { ignoreSearch: true });
    if(cached && new URL(request.url).pathname.includes('/ocr/'))return cached;
    const network = fetch(request.url, { cache: 'no-cache' }).then(response => { if (response.ok) cache.put(request, response.clone()); return response; }).catch(() => null);
    const first = cached ? await Promise.race([network, new Promise(resolve => setTimeout(resolve, 3500, null))]) : await network;
    return (first?.ok ? first : null) || cached || (await network) || (request.mode === 'navigate' ? cache.match('./index.html') : Response.error());
  }));
});
