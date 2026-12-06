// Offline app shell. Only same-origin static files are cached; GitHub API calls are never intercepted.
const VERSION = 'hub-mobile-v5';
const SHELL = ['./', './index.html', './styles.css', './app.mjs', './music.mjs', './jsqr.js', './crypto.mjs', './sync.mjs', './manifest.webmanifest', './icon.svg', './apple-touch-icon.png', './icon-192.png', './icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(VERSION).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('hub-mobile-') && k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Stale-while-revalidate: instant open when offline, fresh code on the next launch.
  event.respondWith(caches.open(VERSION).then(async cache => {
    const cached = await cache.match(request, { ignoreSearch: true });
    const network = fetch(request).then(response => { if (response.ok) cache.put(request, response.clone()); return response; }).catch(() => null);
    return cached || (await network) || (request.mode === 'navigate' ? cache.match('./index.html') : Response.error());
  }));
});
