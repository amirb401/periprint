// Settings: one JSON blob in localStorage under `periprint.settings.v2`, with a
// one-time migration from the v1 individual keys. Tiny pub/sub so screens can
// react to changes without knowing about each other.

import { applyDevSeed } from '../core/devSeed.js';

const KEY = 'periprint.settings.v2';

export const DEFAULTS = Object.freeze({
  // Who is this phone?
  role: null,               // null (not chosen yet) | 'printer' | 'remote'
  // Printer
  printerType: 'peripage',
  model: 'A6',
  modelAuto: true,          // follow the model detected from the printer's firmware
  detectedModel: '',        // last firmware-detected model key
  firmware: '',             // last firmware string, e.g. V1.12_304dpi
  concentration: 1,         // 0 light .. 2 dark (PeriPage only)
  speedPreset: 'balanced',  // reliable | balanced | fast | custom
  withResponse: false,      // custom write mode
  chunkSize: 20,
  writeDelay: 8,
  powerOffMinutes: 65520,   // POWER_TIMEOUT_MAX: effectively never; 0 = leave the printer's own setting
  // Paper & layout
  orientation: 'fill',      // fill (big, sideways) | upright
  dynamicLength: true,
  pageMm: 5.8,              // dynamic: minimum slip length
  fixedCm: 11,              // fixed: slip length
  padPct: 10,               // fixed-length slips: margin as % of the page
  marginMm: 5,              // fit-the-text slips: blank margin per end (never less than the tear gap)
  tiltDeg: 3,               // whole-line angle of the writing (degrees, varies a little per slip)
  feedMm: 0,                // extra minimum feed (layout.js computes the real feed)
  tearGapMm: 10,            // head -> tear bar distance (calibration wizard)
  tearGapCalibrated: false,
  rowScale: null,           // raster rows per square px; null = the model's default (A6+ 0.5)
  // Look
  style: 'sharpie',         // sharpie (hand-written felt tip) | print (clean type)
  sizePct: 30,              // ink extent across the paper, % of width (20–92)
  font: 'gloria',           // render FONT_CATALOG key (Gloria Hallelujah won the real-print test)
  scatter: 25,              // alignment scatter 0–100 (letters sit slightly off-line)
  strokePct: null,          // pen thickness, 50–140 (100 = natural); null = the font's defaultStrokePct
  textWeight: 0,            // legacy (pre-strokePct) thickness steps; no longer applied
  faint: false,
  faintPct: 5,
  jitter: false,
  jitterPct: 25,
  handwriting: 'font',      // font | mine (use the recorded glyph set when it exists)
  hwCharset: 'digits',      // digits | caps | both | custom
  hwCustom: '',
  brush: 6,
  // Relay
  relayUrl: '',             // '' = this site's origin
  // Integrations: Go (Goo, 11q.co)
  goId: '',                 // the performer's Goo ID
  goSource: 'last',         // last | last-deleted | last-bd | last-deleted-bd | autofill
  goField: 'query',         // which field of that source gets printed (raw value)
  // Integrations: Notes (solo routine: type words in a fake notes app, "." prints the last one)
  notesTheme: 'auto',       // auto (follow the phone) | dark | light
  notesDemo: 'Shopping: Milk, eggs, bread, tomatoes\nTo do: Call the garage\nBirthday ideas: Book, scarf, concert tickets',
  mainMenu: 'helper',       // helper (Stage: type/draw and send) | solo (quick buttons into the routines)
  // Pocket Writing (solo routine: write blind on a black screen, one swipe per letter)
  pocketDir: 'ltr',         // ltr | rtl (Hebrew): which side the first letter goes
  pocketSize: 'even',       // even (every letter the same height) | written (keep relative sizes)
  // iPhone (Bluefy) only. Android never reads these: it keeps the proven
  // speedPreset path below. See iphoneTuning().
  iosWithResponse: false,   // unacknowledged writes (acked ones made the printer drop the iPhone link ~3 s in)
  iosChunkSize: 20,         // this printer rejects ATT writes > 20 B (HANDOFF-v1); unacked big writes vanish silently
  iosWriteDelay: 10,        // ms per chunk
  iosPacing: 'deadline',    // deadline (chunk n at t0 + n x delay) | gap (fixed sleep after each write)
  iosChannel: 'native',     // native (ff02, what the official iOS app uses) | uart (49535343…8841)
  iosFormat: 'classic',     // classic (works on this printer from Android) | app (official-app framing)
  relayRoom: '',
  relaySecret: '',
  // Reliability
  recovery: 'restartStripe', // fill | restartStripe | restartJob
  stripeRows: 48,
  onReboot: 'reprint',      // printer restarted mid-print: reprint whole slip | resume (may overlap)
  rebootAfterMs: 4000,      // unreachable this long = treat as a printer restart
  fillSlackBytes: 480,      // queue: zero bytes after a block-closing write
  keepAwake: true,
  silentAudio: false,
  // Stage
  haptics: true,
  dim: false,
  clearAfterSend: true,
  inputMode: 'text',        // text | number | draw | card
  batteryMin: 30,
});

// v1 keys -> v2 fields (with their old serialisation).
const V1 = {
  printerType: ['printerType', String],
  model: ['model', String],
  orient: ['orientation', String],
  font: ['font', String],
  faint: ['faint', (v) => v === '1'],
  faintPct: ['faintPct', Number],
  jitter: ['jitter', (v) => v === '1'],
  jitterPct: ['jitterPct', Number],
  textWeight: ['textWeight', Number],
  pageMm: ['pageMm', Number],
  dynamicLength: ['dynamicLength', (v) => v === '1'],
  fixedCm: ['fixedCm', Number],
  speedPreset: ['speedPreset', String],
};

function safeLS() {
  try { const ls = globalThis.localStorage; ls.getItem('x'); return ls; } catch { return null; }
}

function load() {
  const ls = safeLS();
  let data = {};
  if (ls) {
    try { data = JSON.parse(ls.getItem(KEY) || 'null') || null; } catch { data = null; }
    if (!data) {
      // First run of v2: lift the old individual keys once, then remove them.
      data = {};
      let migrated = false;
      for (const [oldKey, [field, parse]] of Object.entries(V1)) {
        const v = ls.getItem(oldKey);
        if (v == null) continue;
        const parsed = parse(v);
        if (typeof parsed === 'number' && !Number.isFinite(parsed)) continue;
        data[field] = parsed;
        migrated = true;
      }
      if (migrated) {
        data.role = 'printer'; // v1 was always used as the printer phone
        data._migratedFromV1 = true;
      }
      try {
        ls.setItem(KEY, JSON.stringify(data));
        for (const k of [...Object.keys(V1), 'defaultsVersion']) ls.removeItem(k);
      } catch { /* quota / private mode */ }
    }
  }
  // One-time Look migration (v2.1): Sharpie style, effects off by default.
  // v3: Gloria replaces the old Marker default (only if it was still the default).
  const v = data._lookV || 0;
  if (v < 4) {
    if (v < 2) data = { ...data, style: 'sharpie', faint: false, jitter: false };
    if (v < 3 && (!data.font || data.font === 'marker')) data = { ...data, font: 'gloria', strokePct: null };
    // v4: half-size default writing (real-print feedback: too big, too slow).
    if (data.sizePct == null || Number(data.sizePct) >= 50) data = { ...data, sizePct: 30 };
    data._lookV = 4;
    if (ls) try { ls.setItem(KEY, JSON.stringify({ ...DEFAULTS, ...data })); } catch { /* ignore */ }
  }
  const seeded = applyDevSeed(data);
  if (seeded !== data) {
    data = seeded;
    if (ls) try { ls.setItem(KEY, JSON.stringify({ ...DEFAULTS, ...data })); } catch { /* ignore */ }
  }
  return { ...DEFAULTS, ...data };
}

const state = load();
const listeners = new Set();
let saveTimer = 0;

function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const ls = safeLS();
    if (!ls) return;
    try { ls.setItem(KEY, JSON.stringify(state)); } catch { /* ignore */ }
  }, 120);
}

export const settings = {
  get(key) { return state[key]; },
  all() { return { ...state }; },
  set(key, value) {
    if (state[key] === value) return;
    state[key] = value;
    persist();
    for (const fn of listeners) fn(key, value);
  },
  patch(obj) {
    const changed = [];
    for (const [k, v] of Object.entries(obj)) if (state[k] !== v) { state[k] = v; changed.push(k); }
    if (!changed.length) return;
    persist();
    for (const k of changed) for (const fn of listeners) fn(k, state[k]);
  },
  // fn(key, value). Returns an unsubscribe function.
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  // Subscribe to a set of keys only.
  on(keys, fn) {
    const set = new Set(Array.isArray(keys) ? keys : [keys]);
    return settings.subscribe((k, v) => { if (set.has(k)) fn(k, v); });
  },
  flush() { clearTimeout(saveTimer); const ls = safeLS(); if (ls) try { ls.setItem(KEY, JSON.stringify(state)); } catch {} },
};

export const SPEED_PRESETS = {
  reliable: { withResponse: true, chunkSize: 20, writeDelay: 10 },
  balanced: { withResponse: false, chunkSize: 20, writeDelay: 8 }, // 8 ms printed cleanly on a real A6+
  fast: { withResponse: false, chunkSize: 180, writeDelay: 3 },
};

// Effective transport tuning for the current preset (or custom values).
// Android / desktop: unchanged since it was proven on hardware.
export function tuning() {
  const p = SPEED_PRESETS[state.speedPreset];
  return p ? { ...p } : { withResponse: state.withResponse, chunkSize: state.chunkSize, writeDelay: state.writeDelay };
}

// iPhone (Bluefy) only: its own settings, so iPhone experiments can never
// change what Android does.
export const IOS_KEYS = ['iosWithResponse', 'iosChunkSize', 'iosWriteDelay', 'iosPacing', 'iosChannel'];
export function iphoneTuning() {
  return {
    withResponse: !!state.iosWithResponse,
    chunkSize: Math.max(1, Math.min(512, Number(state.iosChunkSize) || 20)),
    writeDelay: Math.max(0, Math.min(200, Number(state.iosWriteDelay) || 0)),
    pacing: state.iosPacing === 'gap' ? 'gap' : 'deadline',
    writePath: state.iosChannel === 'uart' ? 'uart' : 'native',
  };
}

window.addEventListener?.('pagehide', () => settings.flush());
