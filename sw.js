// Minimal offline cache so the app works at a venue with no internet
// (Bluetooth still works offline).
//
// Strategy: NETWORK-FIRST. When online we always fetch the latest file and
// refresh the cache, so a fresh deploy shows up on the next reload with no
// version bumping or manual unregister. The cache is only a fallback for when
// there's no connectivity (e.g. at the venue). Bumping CACHE is optional now.
const CACHE = 'periprint-v2';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './icon.svg',
  './src/app.js',
  './src/render.js',
  './src/protocol.js',
  './src/transport/webBluetooth.js',
  './fonts/PermanentMarker.ttf',
  './fonts/Caveat.ttf',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    fetch(e.request).then((res) => {
      // Got it from the network: refresh the cache and serve the fresh copy.
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
      return res;
    }).catch(() => caches.match(e.request)) // Offline: fall back to last cached copy.
  );
});
