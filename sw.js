const CACHE_NAME = 'mofie-v4';
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.json'
];

self.addEventListener('install', (e) => {
  self.skipWaiting();                        // activate immediately, don't wait for tabs to close
  e.waitUntil(caches.open(CACHE_NAME).then(c => c.addAll(ASSETS)));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))  // nuke every old cache
      ))
      .then(() => self.clients.claim())      // take control of open pages right now
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;

  // Never intercept the service worker file itself
  const url = new URL(e.request.url);
  if (url.pathname.endsWith('/sw.js')) return;

  e.respondWith(
    // 1) Always hit the network first, bypassing even the browser's HTTP cache
    fetch(e.request, { cache: 'no-store' })
      .then((res) => {
        // 2) Only cache successful same-origin responses
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(e.request, copy));
        }
        return res;
      })
      // 3) Offline fallback
      .catch(() => caches.match(e.request))
  );
});

// Allow the page to tell the SW to activate instantly
self.addEventListener('message', (e) => {
  if (e.data?.type === 'SKIP_WAITING') self.skipWaiting();
});
