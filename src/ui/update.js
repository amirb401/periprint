// Service-worker registration + the "Update ready" banner.
// The new version only takes over on the next launch or when the user taps
// the banner; we never reload mid-show on our own.
import { h } from './dom.js';
import { log } from './diagnostics.js';

let banner = null;

function showBanner(apply) {
  if (banner) return;
  banner = h('button.update-pill', { type: 'button', on: { click: apply } }, 'Update ready. Tap to reload');
  document.body.append(banner);
  log('app', 'an update is downloaded; it applies on next launch');
}

export function initServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const isLocalDev = ['localhost', '127.0.0.1'].includes(location.hostname) && !/[?&]sw\b/.test(location.search);
  if (isLocalDev) {
    navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister())).catch(() => {});
    return;
  }
  let reloading = false;
  const reload = () => { if (!reloading) { reloading = true; location.reload(); } };

  navigator.serviceWorker.register('sw.js').then((reg) => {
    const applyWaiting = () => {
      navigator.serviceWorker.addEventListener('controllerchange', reload, { once: true });
      reg.waiting?.postMessage({ type: 'skip-waiting' });
      setTimeout(reload, 4000); // controllerchange can be missed on some browsers
    };
    const applyStaged = () => {
      const ctl = navigator.serviceWorker.controller;
      if (!ctl) return reload();
      navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'applied') reload(); });
      ctl.postMessage({ type: 'apply' });
      setTimeout(reload, 4000);
    };
    const offerWaiting = () => { if (reg.waiting && navigator.serviceWorker.controller) showBanner(applyWaiting); };
    offerWaiting();
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => { if (w.state === 'installed') offerWaiting(); });
    });
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'update-ready' && !reg.waiting) showBanner(applyStaged);
    });
    // Background refresh of the whole file set, once the show is up and idle.
    const ctl = navigator.serviceWorker.controller;
    if (ctl) {
      ctl.postMessage({ type: 'status' });
      setTimeout(() => { if (navigator.onLine !== false) { ctl.postMessage({ type: 'refresh' }); reg.update().catch(() => {}); } }, 8000);
    }
  }).catch((e) => log('app', `offline cache unavailable: ${e.message}`, 'warn'));
}
