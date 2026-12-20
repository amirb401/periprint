// Platform detection, mainly for iPhone. No iOS browser has Web Bluetooth
// except Bluefy (a WKWebView browser that injects navigator.bluetooth), so:
//   iOS + navigator.bluetooth  -> Bluefy (or a similar Web BLE browser)
//   iOS without it             -> Safari / Chrome / etc.: Remote only, or open in Bluefy
import { h, icon, toast, copyText } from './dom.js';

const nav = typeof navigator !== 'undefined' ? navigator : {};
const ua = String(nav.userAgent || '');

export const isIOS = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1);
export const hasBluetooth = !!nav.bluetooth;
// ?iphone forces the iPhone profile on any browser (testing only).
const forceIphone = typeof location !== 'undefined' && /[?&]iphone\b/.test(location.search || '');
export const isBluefy = (isIOS && hasBluetooth) || forceIphone;
// Keep in step with VERSION in sw.js; logged at startup so a stale page is obvious.
export const APP_VERSION = 'v29';
export const BLUEFY_APP_STORE = 'https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055';

export function platformSummary() {
  return {
    ios: isIOS,
    bluefy: isBluefy,
    bluetooth: hasBluetooth,
    getDevices: !!nav.bluetooth?.getDevices,
    wakeLock: !!nav.wakeLock?.request,
    webLocks: !!nav.locks?.request,
    serviceWorker: 'serviceWorker' in nav,
    vibrate: typeof nav.vibrate === 'function',
  };
}

export function platformLine() {
  const p = platformSummary();
  const name = p.bluefy ? 'iPhone (Bluefy)' : p.ios ? 'iPhone (no Bluetooth browser)' : /Android/i.test(ua) ? 'Android' : 'desktop';
  const flags = Object.entries(p).filter(([k]) => !['ios', 'bluefy'].includes(k)).map(([k, v]) => `${k} ${v ? 'yes' : 'no'}`).join(', ');
  return `${APP_VERSION} on ${name}: ${flags}`;
}

// The app's URL without the hash (so a pairing secret is never copied by accident).
const appUrl = () => location.origin + location.pathname;

// "Use this iPhone as the printer phone": install Bluefy, open PeriPrint in it.
export function bluefyHelp({ compact = false } = {}) {
  return h('div.bluefy',
    h('p.bluefy__lede', compact
      ? 'To connect the printer from an iPhone, open PeriPrint in the free Bluefy browser.'
      : 'iPhone browsers (Safari, Chrome) can’t use Bluetooth. To use this iPhone as the printer phone, open PeriPrint in the free Bluefy browser:'),
    h('ol.bluefy__steps',
      h('li', 'Install Bluefy from the App Store.'),
      h('li', 'Copy the PeriPrint link below.'),
      h('li', 'Open Bluefy, paste the link in its address bar, and tap Connect printer.')),
    h('div.btn-row',
      h('a.btn.btn--primary', { href: BLUEFY_APP_STORE, target: '_blank', rel: 'noopener' }, 'Get Bluefy'),
      h('button.btn', { type: 'button', on: { click: async () => toast((await copyText(appUrl())) ? 'Link copied. Paste it in Bluefy' : 'Couldn’t copy') } }, icon('copy'), h('span', 'Copy PeriPrint link'))),
    compact ? null : h('p.field__hint', 'Or keep using Safari and make this phone a Remote: it sends predictions to an Android printer phone.'));
}

// Tips shown inside Bluefy.
export const BLUEFY_TIPS = [
  'Keep Bluefy open and on screen during the show. iOS pauses web pages in the background, so prints wait until you come back.',
  'Set Auto-Lock to Never (Settings › Display & Brightness) for the show, in case Bluefy can’t keep the screen awake.',
  'After reopening Bluefy, tap Connect printer once: iOS doesn’t let web pages reconnect on their own after a restart.',
  'If a slip prints with gaps or garbled lines, set Setup › Advanced › Speed to Reliable.',
];
