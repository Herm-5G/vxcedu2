/* ============================================================================
   sw.js — Mofie Study AI Service Worker
   Cache-first for app shell + CDN deps · network-first for API · push hook.
   ============================================================================ */

const CACHE = 'mofie-v1';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './fam.js',
  './me.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(SHELL).catch(() => Promise.resolve()))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Skip Google auth / reCAPTCHA
  if (url.hostname.includes('google') || url.hostname.includes('gstatic')) return;

  // Worker API — network only
  if (url.hostname.includes('workers.dev')) return;

  // Wikipedia — network first, no cache
  if (url.hostname.includes('wikipedia')) return;

  // CDN libraries — cache first
  if (/cdn\.jsdelivr|cdnjs\.cloudflare|fonts\.googleapis|fonts\.gstatic/.test(url.hostname)) {
    e.respondWith(
      caches.match(req).then(cached => cached || fetch(req).then(res => {
        if (res.ok) caches.open(CACHE).then(c => c.put(req, res.clone()));
        return res;
      }))
    );
    return;
  }

  // QuickChart — network first with cache fallback
  if (url.hostname.includes('quickchart') || url.hostname.includes('mermaid.ink')) {
    e.respondWith(
      fetch(req).then(res => {
        if (res.ok) caches.open(CACHE).then(c => c.put(req, res.clone()));
        return res;
      }).catch(() => caches.match(req))
    );
    return;
  }

  // App shell (same-origin) — cache first with network fallback
  e.respondWith(
    caches.match(req).then(cached => cached || fetch(req).then(res => {
      if (res.ok && url.origin === location.origin) {
        caches.open(CACHE).then(c => c.put(req, res.clone()));
      }
      return res;
    }).catch(() => caches.match('./index.html')))
  );
});

/* ── Push notifications ── */
self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data?.json() || {}; } catch {}
  const title = data.title || 'Mofie Study AI';
  const body = data.body || 'Time for a quick review!';
  e.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: './icon-192.png',
      badge: './icon-192.png',
      data: { url: data.url || './' },
      tag: data.tag || 'mofie',
    })
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = e.notification.data?.url || './';
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) {
        if (c.url.includes(location.origin)) return c.focus();
      }
      return clients.openWindow(url);
    })
  );
});
