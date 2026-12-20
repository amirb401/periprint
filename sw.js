// Offline cache so the app works at a venue with no (or a dead) network.
//
// Strategy: CACHE-FIRST from one version-matched set of files.
//  - Every same-origin app asset is served from the "current" cache, so boot
//    never waits on the network and modules can't mix versions.
//  - After launch the page asks us to refresh: we download the WHOLE asset set
//    into a new cache in the background (each fetch has a timeout). If anything
//    changed and every required file arrived, that set is "staged" and the page
//    shows "Update ready". It becomes current on the next launch (or when the
//    user taps the banner). We never reload a page ourselves.
//  - A new sw.js version precaches its own set and waits; the page offers the
//    same banner, and it takes over on next launch.
//  - /relay* (WebSocket + ping) and cross-origin requests: network only.
const VERSION = 'v31';
const PREFIX = 'periprint-';
const META = `${PREFIX}meta`;
const REQUIRED = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './icon.svg',
  './src/app.js',
  './src/protocol.js',
  './src/render.js',
  './src/bidi.js',
  './src/handwriting.js',
  './src/core/layout.js',
  './src/core/store.js',
  './src/core/printQueue.js',
  './src/core/keepAlive.js',
  './src/core/devSeed.js',
  './src/relay/client.js',
  './src/integrations/go.js',
  './src/integrations/notes.js',
  './src/ui/notes.js',
  './src/integrations/pocket.js',
  './src/ui/pocket.js',
  './src/ui/integrations.js',
  './src/ui/platform.js',
  './src/transport/webBluetooth.js',
  './src/transport/mock.js',
  './src/ui/calibration.js',
  './src/ui/checklist.js',
  './src/ui/compose.js',
  './src/ui/controller.js',
  './src/ui/diagnostics.js',
  './src/ui/dom.js',
  './src/ui/engine.js',
  './src/ui/fields.js',
  './src/ui/fonts.js',
  './src/ui/handwriting.js',
  './src/ui/haptics.js',
  './src/ui/hwRecorder.js',
  './src/ui/inputs.js',
  './src/ui/onboarding.js',
  './src/ui/preview.js',
  './src/ui/qr.js',
  './src/ui/queueView.js',
  './src/ui/settings.js',
  './src/ui/setup.js',
  './src/ui/sheet.js',
  './src/ui/silentAudio.js',
  './src/ui/stage.js',
  './src/ui/update.js',
  './src/ui/viewport.js',
];
// Nice to have offline; a missing one doesn't block an install/update.
// (Fonts from render's FONT_CATALOG are also cached on first use.)
const OPTIONAL = [
  './fonts/PermanentMarker.ttf',
  './fonts/Caveat.ttf',
  './fonts/Kalam-Bold.ttf',
  './fonts/GochiHand-Regular.ttf',
  './fonts/GloriaHallelujah.ttf',
  './fonts/GveretLevin-Regular.ttf',
  './fonts/AmaticSC-Bold.ttf',
];
const FETCH_TIMEOUT_MS = 10000;

const metaGet = async (k) => { const r = await (await caches.open(META)).match(`/__${k}`); return r ? r.text() : null; };
const metaSet = async (k, v) => (await caches.open(META)).put(`/__${k}`, new Response(String(v)));
const metaDel = async (k) => (await caches.open(META)).delete(`/__${k}`);

function fetchFresh(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  return fetch(new Request(url, { cache: 'no-cache' }), { signal: ctl.signal }).finally(() => clearTimeout(t));
}

// Download the whole set into `name`. Rejects (and deletes the cache) unless
// every required file arrived.
async function fillCache(name) {
  const c = await caches.open(name);
  try {
    await Promise.all(REQUIRED.map(async (a) => {
      const res = await fetchFresh(a);
      if (!res.ok) throw new Error(`${a}: HTTP ${res.status}`);
      await c.put(a, res);
    }));
    await Promise.allSettled(OPTIONAL.map(async (a) => { const res = await fetchFresh(a); if (res.ok) await c.put(a, res); }));
  } catch (e) {
    await caches.delete(name);
    throw e;
  }
  return c;
}

async function sameSet(aName, bName) {
  const [a, b] = await Promise.all([caches.open(aName), caches.open(bName)]);
  for (const k of REQUIRED) {
    const [x, y] = await Promise.all([a.match(k), b.match(k)]);
    if (!x || !y) return false;
    if ((await x.text()) !== (await y.text())) return false;
  }
  return true;
}

async function currentName() { return (await metaGet('current')) || null; }

async function promote(name) {
  const old = await currentName();
  await metaSet('current', name);
  await metaDel('staged');
  const keep = new Set([META, name]);
  const keys = await caches.keys();
  await Promise.all(keys.filter((k) => k.startsWith(PREFIX) && !keep.has(k) && k !== old).map((k) => caches.delete(k)));
  if (old && old !== name) await caches.delete(old);
}

let refreshing = null;
async function refresh() {
  const cur = await currentName();
  if (!cur || (await metaGet('staged'))) return false;
  const name = `${PREFIX}${VERSION}-${Date.now()}`;
  await fillCache(name);
  if (await sameSet(cur, name)) { await caches.delete(name); return false; }
  await metaSet('staged', name);
  return true;
}

async function broadcast(msg) {
  for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) c.postMessage(msg);
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const name = `${PREFIX}${VERSION}-${Date.now()}`;
    await fillCache(name); // a failed download fails the install; the old version keeps running
    await metaSet('installed', name);
    if (!self.registration.active) await self.skipWaiting(); // first install: nothing to mix with
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const name = await metaGet('installed');
    if (name) { await promote(name); await metaDel('installed'); }
  })());
});

self.addEventListener('message', (e) => {
  const type = e.data?.type;
  if (type === 'skip-waiting') self.skipWaiting();
  else if (type === 'refresh') {
    refreshing ||= refresh()
      .then((ready) => { if (ready) broadcast({ type: 'update-ready' }); })
      .catch(() => { /* offline or a file missing: try again next launch */ })
      .finally(() => { refreshing = null; });
    e.waitUntil?.(refreshing);
  } else if (type === 'status') {
    e.waitUntil?.(metaGet('staged').then((s) => { if (s) e.source?.postMessage({ type: 'update-ready' }); }));
  } else if (type === 'apply') {
    e.waitUntil?.((async () => {
      const s = await metaGet('staged');
      if (s) await promote(s);
      e.source?.postMessage({ type: 'applied' });
    })());
  }
});

async function fromCache(req, { navigate = false } = {}) {
  const cur = await currentName();
  if (cur) {
    const c = await caches.open(cur);
    const hit = navigate
      ? (await c.match(req, { ignoreSearch: true })) || (await c.match('./index.html'))
      : await c.match(req);
    if (hit) return hit;
  }
  return null;
}

async function onNavigate(req) {
  // A launch: if a complete newer set is staged and no other window is using
  // the old one, switch now.
  const staged = await metaGet('staged');
  if (staged) {
    const wins = await self.clients.matchAll({ type: 'window' });
    if (wins.length <= 1) await promote(staged);
  }
  const hit = await fromCache(req, { navigate: true });
  if (hit) return hit;
  return fetch(req);
}

async function onAsset(req) {
  const hit = await fromCache(req);
  if (hit) return hit;
  const res = await fetch(req);
  // Not in the set (e.g. a catalog font): keep a copy for offline use.
  if (res.ok && res.type === 'basic') {
    const cur = await currentName();
    if (cur) { const copy = res.clone(); caches.open(cur).then((c) => c.put(req, copy)).catch(() => {}); }
  }
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const rel = url.pathname.slice(new URL(self.registration.scope).pathname.length);
  if (rel === 'relay' || rel.startsWith('relay/') || rel.startsWith('relay?')) return; // network only, never cached
  if (rel.startsWith('go/')) return; // Go proxy: live data, network only, never cached
  if (req.headers.get('upgrade') === 'websocket') return;
  e.respondWith(req.mode === 'navigate' ? onNavigate(req) : onAsset(req));
});
