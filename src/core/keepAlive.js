// Keep the page (and therefore the BLE link) alive as far as the web platform
// allows. Honest summary of what each piece buys on Android Chrome:
//
//  * Screen Wake Lock — keeps the screen on while the page is visible. Released
//    by the browser whenever the page is hidden; we re-acquire on visible.
//    Biggest win: if the screen never turns off, nothing gets backgrounded.
//  * Web Lock ('periprint-active') — Chrome does not *freeze* a background tab
//    that holds a Web Lock (it's one of the documented freezing opt-outs, along
//    with an active Web Bluetooth connection / IndexedDB transaction). It does
//    NOT stop timer throttling, and does not stop Android from killing the
//    renderer under memory pressure.
//  * startSilentAudio() — optional. A looping <audio> element playing a
//    generated WAV raises the tab's priority while backgrounded (media playback
//    is treated like a foreground service on Android). Caveats: needs a user
//    gesture to start; Android shows a media notification (title configurable);
//    Chrome's "audible" heuristic ignores pure digital silence for some
//    purposes, so `level` lets you use a tiny non-zero amplitude instead
//    (inaudible in practice at 1e-4); it may still be paused by the OS on
//    phone calls / other media. Unverified on the show phone — test it.
//
// Nothing here can keep a page alive after the user swipes the browser away.

const state = {
  sentinel: null,
  webLock: false,
  releaseWebLock: null,
  audio: null,
  stopFns: [],
};

async function acquireWakeLock() {
  const nav = globalThis.navigator;
  const doc = globalThis.document;
  if (!nav?.wakeLock?.request) return false;
  if (doc && doc.visibilityState !== 'visible') return false;
  if (state.sentinel && !state.sentinel.released) return true;
  try {
    const s = await nav.wakeLock.request('screen');
    state.sentinel = s;
    s.addEventListener?.('release', () => { if (state.sentinel === s) state.sentinel = null; });
    return true;
  } catch { return false; }
}

// Each acquisition gets a token so a late .finally() from a released lock
// can't clobber the state of a newer one (stop() → start() back-to-back).
let lockSeq = 0;
function acquireWebLock(name) {
  const locks = globalThis.navigator?.locks;
  if (!locks?.request || state.webLock) return;
  const token = ++lockSeq;
  state.webLock = true; // claimed now; cleared synchronously by stopKeepAlive()
  state.lockToken = token;
  locks.request(name, () => new Promise((resolve) => {
    if (state.lockToken !== token) { resolve(); return; } // stopped before granted
    state.releaseWebLock = resolve;
  })).catch(() => {}).finally(() => {
    if (state.lockToken === token) { state.webLock = false; state.releaseWebLock = null; state.lockToken = 0; }
  });
}

// Start keep-alive. Returns stop(). Calling it again replaces the previous one.
//   onVisible() — called when the page becomes visible again (or resumes from
//                 freeze); good place to kick a reconnect / refresh status.
//   onHidden()  — called when the page goes to the background.
export function startKeepAlive({ onVisible, onHidden, wakeLock = true, webLock = true, lockName = 'periprint-active' } = {}) {
  stopKeepAlive();
  const doc = globalThis.document;
  const win = globalThis.window;
  if (wakeLock) acquireWakeLock();
  if (webLock) acquireWebLock(lockName);

  const onVis = () => {
    if (doc?.visibilityState === 'visible') {
      if (wakeLock) acquireWakeLock();
      try { onVisible?.(); } catch (e) { console.warn(e); }
    } else {
      try { onHidden?.(); } catch (e) { console.warn(e); }
    }
  };
  const onResume = () => { // Page Lifecycle: back from frozen / bfcache
    if (wakeLock) acquireWakeLock();
    try { onVisible?.(); } catch (e) { console.warn(e); }
  };
  doc?.addEventListener?.('visibilitychange', onVis);
  doc?.addEventListener?.('resume', onResume);
  win?.addEventListener?.('pageshow', onResume);
  state.stopFns.push(() => {
    doc?.removeEventListener?.('visibilitychange', onVis);
    doc?.removeEventListener?.('resume', onResume);
    win?.removeEventListener?.('pageshow', onResume);
  });
  return stopKeepAlive;
}

export function stopKeepAlive() {
  for (const f of state.stopFns.splice(0)) { try { f(); } catch { /* ignore */ } }
  try { state.sentinel?.release?.(); } catch { /* ignore */ }
  state.sentinel = null;
  const release = state.releaseWebLock;
  // Clear at release time (not in the async .finally) so an immediate
  // startKeepAlive() re-acquires instead of seeing a stale "held" flag.
  state.webLock = false;
  state.releaseWebLock = null;
  state.lockToken = 0;
  release?.();
}

export function keepAliveStatus() {
  return {
    wakeLock: !!(state.sentinel && !state.sentinel.released),
    webLock: !!(state.webLock && state.releaseWebLock), // granted, not just requested
    audio: !!(state.audio && !state.audio.paused),
  };
}

// Ask the browser not to evict our IndexedDB (queued jobs) under storage
// pressure. Resolves true if granted. Harmless to call repeatedly.
export async function requestPersistentStorage() {
  try { return !!(await globalThis.navigator?.storage?.persist?.()); } catch { return false; }
}

// Build a mono 16-bit PCM WAV of `seconds` length. level 0 = digital silence;
// otherwise a 20 Hz sine at that amplitude (0..1) — inaudible on phone speakers.
export function makeSilentWav({ seconds = 1, sampleRate = 8000, level = 0 } = {}) {
  const n = Math.max(1, Math.round(seconds * sampleRate));
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  if (level > 0) {
    const amp = Math.min(1, level) * 32767;
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(amp * Math.sin(2 * Math.PI * 20 * i / sampleRate)), true);
  }
  return new Uint8Array(buf);
}

// MUST be called from a user gesture (click/tap handler), or play() rejects.
// Resolves to stop(). Throws if playback is refused.
export async function startSilentAudio({ level = 0, title = 'Audio' } = {}) {
  if (state.audio) return stopSilentAudio;
  if (typeof Audio === 'undefined' || typeof Blob === 'undefined') throw new Error('Audio not available');
  const url = URL.createObjectURL(new Blob([makeSilentWav({ level })], { type: 'audio/wav' }));
  const a = new Audio(url);
  a.loop = true;
  a.preload = 'auto';
  a.setAttribute?.('playsinline', '');
  try {
    await a.play();
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
  a._url = url;
  state.audio = a;
  try {
    const ms = globalThis.navigator?.mediaSession;
    if (ms && typeof MediaMetadata !== 'undefined') ms.metadata = new MediaMetadata({ title });
  } catch { /* ignore */ }
  return stopSilentAudio;
}

export function stopSilentAudio() {
  const a = state.audio;
  if (!a) return;
  state.audio = null;
  try { a.pause(); } catch { /* ignore */ }
  try { URL.revokeObjectURL(a._url); } catch { /* ignore */ }
}
