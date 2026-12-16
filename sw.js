// Hummingbird service worker: makes the app installable and lets it open without a connection.
// Network first, so a new version shows up right away; the cached copy is the fallback.
const CACHE = 'hummingbird-v1';
const SHELL = ['./', 'index.html', 'app.js?v=4', 'analysis.js?v=1', 'worker.js?v=1', 'style.css?v=5', 'favicon.svg', 'manifest.webmanifest', 'icon-192.png', 'apple-touch-icon.png', 'sample.mp3'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // clips and sync go straight to the Music Hub
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: false }).then((hit) => hit || caches.match('index.html'))),
  );
});
