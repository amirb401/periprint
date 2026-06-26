// App wiring: UI state, render previews, connect + send over BLE.
import { MODELS, PRINTER_TYPES, buildQuery, DOTS_PER_MM } from './protocol.js';
import { renderText, canvasToRaster, renderTestPattern, applyFaint, applyJitter, applyWeight, padToLength } from './render.js';
import { WebBluetoothTransport, isWebBluetoothSupported } from './transport/webBluetooth.js';

const $ = (id) => document.getElementById(id);
const printer = new WebBluetoothTransport();

const state = {
  printerType: PRINTER_TYPES[localStorage.getItem('printerType')] ? localStorage.getItem('printerType') : 'peripage',
  model: localStorage.getItem('model') || 'A6',
  mode: 'text', // 'text' | 'draw'
  orientation: localStorage.getItem('orient') || 'fill', // 'fill' (big, rotated) | 'upright'
  font: localStorage.getItem('font') || 'marker', // 'marker' | 'caveat' | 'clean'
  faint: (localStorage.getItem('faint') ?? '1') === '1', // faded-ink effect on/off
  faintPct: Number(localStorage.getItem('faintPct') ?? 5), // fade intensity 0..100
  jitter: (localStorage.getItem('jitter') ?? '1') === '1', // ink-bleed/wobble on/off
  jitterPct: Number(localStorage.getItem('jitterPct') ?? 25), // wobble intensity 0..100
  textWeight: Number(localStorage.getItem('textWeight') ?? 0), // text stroke thickness -10..+4
  pageMm: Number(localStorage.getItem('pageMm') ?? 5.8), // minimum printed strip length (mm), dynamic mode
  dynamicLength: (localStorage.getItem('dynamicLength') ?? '1') === '1', // on = fit strip to text; off = fixed cm page
  fixedCm: Number(localStorage.getItem('fixedCm') ?? 11), // fixed page length (cm) when dynamicLength is off
};

// One-time push of updated effect defaults to devices that saved older values.
// Bump the version when the baked-in defaults change; it overwrites those keys
// once, then leaves later manual tweaks alone.
const DEFAULTS_VERSION = '2026-06-24a';
if (localStorage.getItem('defaultsVersion') !== DEFAULTS_VERSION) {
  state.faintPct = 5;
  state.jitterPct = 25;
  localStorage.setItem('faintPct', String(state.faintPct));
  localStorage.setItem('jitterPct', String(state.jitterPct));
  localStorage.setItem('defaultsVersion', DEFAULTS_VERSION);
}

// Stable hash so the faint speckle pattern (and thus the preview) is identical
// to what actually prints for the same text + settings.
function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// Font choices. `stack` is what the canvas renders with; `load` (if set) is the
// face we must wait for before drawing, or the canvas falls back to Arial and
// also mis-measures the fit. Bundled locally so the offline PWA still works.
const FONTS = {
  marker: { stack: '"Permanent Marker", cursive', load: 'bold 64px "Permanent Marker"' },
  caveat: { stack: '"Caveat", cursive', load: 'bold 64px "Caveat"' },
  clean: { stack: 'Arial, Helvetica, sans-serif', load: null },
};
function fontReady(key) {
  const f = FONTS[key] || FONTS.clean;
  if (!f.load || !document.fonts?.load) return Promise.resolve();
  return document.fonts.load(f.load).catch(() => {});
}

// ---------- status helpers ----------
function setStatus(text, kind = 'off') {
  const pill = $('statusPill');
  pill.textContent = text;
  pill.className = `pill pill--${kind}`;
}
function setPrintStatus(text) { $('printStatus').textContent = text; }
function setProgress(frac) { $('progressBar').style.width = `${Math.round(frac * 100)}%`; }

// ---------- printer type / model / width ----------
const currentType = () => PRINTER_TYPES[state.printerType];
const width = () => MODELS[state.model].width;
const rowBytes = () => MODELS[state.model].rowBytes;

// Union of every configured printer's BLE filters, so the chooser surfaces ANY
// supported printer (not just the selected type) while still hiding unrelated
// Bluetooth devices. The connected device's name then picks the actual type.
function allPrinterFilters() {
  const namePrefixes = [];
  const services = [];
  for (const t of Object.values(PRINTER_TYPES)) {
    for (const p of t.namePrefixes) if (!namePrefixes.includes(p)) namePrefixes.push(p);
    for (const s of t.services) if (!services.includes(s)) services.push(s);
  }
  return { namePrefixes, services };
}

// Map an advertised device name back to a printer type, so the correct protocol
// is used even if the dropdown was left on the wrong one.
function detectTypeFromName(name) {
  if (!name) return null;
  for (const [key, t] of Object.entries(PRINTER_TYPES)) {
    if (t.namePrefixes.some((p) => name.startsWith(p))) return key;
  }
  return null;
}

// Rebuild the model dropdown for the active printer type, and make sure the
// selected model actually belongs to it.
function populateModels() {
  const t = currentType();
  if (!t.models.includes(state.model)) {
    state.model = t.models[0];
    localStorage.setItem('model', state.model);
  }
  const sel = $('modelSelect');
  sel.innerHTML = '';
  for (const key of t.models) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = t.modelLabels[key] || key;
    sel.appendChild(opt);
  }
  sel.value = state.model;
}

// ---------- drawing ----------
const draw = $('drawCanvas');
let drawing = false, lastPt = null;
function sizeDrawCanvas() {
  const w = width();
  draw.width = w;
  // Portrait surface for the big 'fill' orientation so drawings fill the paper length.
  draw.height = Math.round(w * (state.orientation === 'upright' ? 0.7 : 1.6));
  const ctx = draw.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, draw.width, draw.height);
}
function drawPoint(e) {
  const r = draw.getBoundingClientRect();
  return { x: (e.clientX - r.left) * (draw.width / r.width), y: (e.clientY - r.top) * (draw.height / r.height) };
}
function strokeTo(pt) {
  const ctx = draw.getContext('2d');
  ctx.strokeStyle = '#000';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Number($('brush').value) * (draw.width / 384);
  ctx.beginPath();
  ctx.moveTo(lastPt.x, lastPt.y);
  ctx.lineTo(pt.x, pt.y);
  ctx.stroke();
  lastPt = pt;
}
draw.addEventListener('pointerdown', (e) => { drawing = true; lastPt = drawPoint(e); draw.setPointerCapture(e.pointerId); strokeTo(lastPt); updatePreview(); });
draw.addEventListener('pointermove', (e) => { if (drawing) { strokeTo(drawPoint(e)); updatePreview(); } });
draw.addEventListener('pointerup', () => { drawing = false; });
draw.addEventListener('pointercancel', () => { drawing = false; });
$('clearDraw').addEventListener('click', () => { sizeDrawCanvas(); updatePreview(); });

// ---------- source + preview ----------
function currentSource() {
  // Fixed mode: the target page length in dots (cm -> mm -> dots). 0 = dynamic.
  const fixedDots = state.dynamicLength ? 0 : Math.round(state.fixedCm * 10 * DOTS_PER_MM);
  let src;
  if (state.mode === 'draw') {
    src = draw;
  } else {
    const text = $('textInput').value.trim();
    if (!text) return null;
    src = renderText(text, width(), {
      paddingPct: Number($('vpad').value) || 0,
      orientation: state.orientation,
      font: FONTS[state.font]?.stack,
      fitLengthPx: fixedDots, // fixed mode: grow text to fill this length
    });
    if (state.textWeight) src = applyWeight(src, state.textWeight); // thinner/thicker strokes
  }
  // Hand-done effects: wobble the strokes first, then age the ink. Both are
  // seeded from the content+settings so the preview matches the print exactly.
  const sig = `${state.mode}|${$('textInput').value}|${state.font}|${state.orientation}|${state.textWeight}`;
  if (state.jitter && state.jitterPct > 0) {
    src = applyJitter(src, state.jitterPct, hashStr(`${sig}|j${state.jitterPct}`));
  }
  if (state.faint && state.faintPct > 0) {
    src = applyFaint(src, state.faintPct, hashStr(`${sig}|f${state.faintPct}`));
  }
  // Length handling, applied last so effects can't erode the padding:
  // - Dynamic: pad up to a small minimum so very short strips aren't tiny.
  // - Fixed text: renderText already sized the canvas to the page (text grown
  //   to fill it), so nothing more to do.
  // - Fixed draw: can't refit a drawing's size, so pad/centre it to the page.
  if (state.dynamicLength) {
    src = padToLength(src, state.pageMm * DOTS_PER_MM);
  } else if (state.mode === 'draw') {
    src = padToLength(src, fixedDots);
  }
  return src;
}
function updatePreview() {
  const src = currentSource();
  const pv = $('preview');
  const ctx = pv.getContext('2d');
  if (!src) { pv.width = width(); pv.height = 1; ctx.clearRect(0, 0, pv.width, pv.height); return; }
  pv.width = src.width;
  pv.height = src.height;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, pv.width, pv.height);
  ctx.drawImage(src, 0, 0);
}
$('textInput').addEventListener('input', updatePreview);
$('vpad').addEventListener('input', updatePreview);
$('pageMm').addEventListener('input', (e) => {
  state.pageMm = Number(e.target.value);
  localStorage.setItem('pageMm', String(state.pageMm));
  $('pageMmVal').textContent = `${state.pageMm} mm`;
  updatePreview();
});
// Show the dynamic-minimum control only in dynamic mode, the fixed-length control
// only in fixed mode.
function applyLengthUI() {
  $('dynamicField').style.display = state.dynamicLength ? '' : 'none';
  $('fixedCmField').style.display = state.dynamicLength ? 'none' : '';
}
$('dynamicLength').addEventListener('change', (e) => {
  state.dynamicLength = e.target.checked;
  localStorage.setItem('dynamicLength', state.dynamicLength ? '1' : '0');
  applyLengthUI();
  updatePreview();
});
$('fixedCm').addEventListener('input', (e) => {
  state.fixedCm = Math.max(1, Number(e.target.value) || 11);
  localStorage.setItem('fixedCm', String(state.fixedCm));
  updatePreview();
});

// ---------- mode + tab switching ----------
document.querySelectorAll('.seg__btn').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.seg__btn').forEach((x) => x.classList.remove('seg__btn--active'));
  b.classList.add('seg__btn--active');
  state.mode = b.dataset.mode;
  $('mode-text').classList.toggle('mode--active', state.mode === 'text');
  $('mode-draw').classList.toggle('mode--active', state.mode === 'draw');
  updatePreview();
}));
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.remove('tab--active'));
  t.classList.add('tab--active');
  $('tab-print').classList.toggle('panel--active', t.dataset.tab === 'print');
  $('tab-setup').classList.toggle('panel--active', t.dataset.tab === 'setup');
}));

// ---------- connection ----------
let printing = false;          // true while a job is on the wire (pauses battery polls)
let battery = null;            // last known battery %, shown on the battery badge
let batteryTimer = null;       // periodic battery refresh while connected
let batteryBusy = false;       // guards against overlapping battery queries
let reconnectAttempt = 0;      // backoff counter for the auto-reconnect loop
let reconnectTimer = null;

function showConnected() {
  setStatus('Connected', 'ok');
  updateBattery();
}

// Paint the battery badge next to the connection pill. Hidden until we have a
// reading (and on printers like the T02 that don't support the battery query).
function updateBattery() {
  const badge = $('batteryBadge');
  if (battery == null) { badge.hidden = true; return; }
  const pct = Math.max(0, Math.min(100, battery));
  badge.hidden = false;
  badge.className = 'batt' + (pct <= 15 ? ' batt--low' : pct <= 35 ? ' batt--mid' : '');
  $('batteryFill').style.width = `${pct}%`;
  $('batteryText').textContent = `${pct}%`;
}

// Read the battery level and refresh the badge. Skipped during a print so the
// query can't interleave with raster bytes, and serialised so overlapping polls
// can't clobber each other's notify replies.
async function refreshBattery() {
  if (!printer.connected || printing || batteryBusy || !currentType().queries) return;
  batteryBusy = true;
  try {
    const bat = await printer.ask(buildQuery('battery'));
    if (bat.length >= 2) { battery = bat[1]; updateBattery(); }
  } catch { /* transient — try again on the next tick */ }
  finally { batteryBusy = false; }
}

function onConnected() {
  // The chooser shows any supported printer, so trust the connected device's
  // name over the dropdown and switch type/protocol to match what's attached.
  const detected = detectTypeFromName(printer.device?.name);
  if (detected && detected !== state.printerType) setPrinterType(detected);
  applyTransportSettings();
  reconnectAttempt = 0;
  clearTimeout(reconnectTimer);
  showConnected();
  setPrintStatus(`Connected via ${printer.path} channel · ${printer.notifyChars.length} notify channel(s).`);
  $('sendBtn').disabled = false;
  $('detectBtn').disabled = !currentType().queries; // info queries are PeriPage-only
  $('testBtn').disabled = false;
  $('connectBtn').textContent = 'Reconnect';
  clearInterval(batteryTimer);
  batteryTimer = setInterval(refreshBattery, 60000); // poll once a minute
  // The printer often isn't ready to answer the instant it connects, so nudge it
  // a few times until we get a first reading rather than waiting out the minute.
  [200, 1500, 4000].forEach((d) => setTimeout(refreshBattery, d));
}
printer.addEventListener('connected', onConnected);
printer.addEventListener('disconnected', () => {
  clearInterval(batteryTimer);
  battery = null;
  updateBattery();
  $('sendBtn').disabled = true;
  $('detectBtn').disabled = true;
  $('testBtn').disabled = true;
  // The OS often drops BLE when the page is backgrounded (e.g. the browser is
  // minimised). The device is still permitted, so silently reconnect — no
  // chooser, no user gesture needed — instead of forcing a manual reconnect.
  scheduleReconnect();
});

// Re-establish the GATT link with exponential-ish backoff. gatt.connect() on an
// already-known device needs no user gesture, so this works from the background
// disconnect handler and when the tab is brought back to the foreground.
function scheduleReconnect() {
  if (printer.connected || !printer.device) { setStatus('Disconnected', 'off'); return; }
  reconnectAttempt++;
  if (reconnectAttempt > 30) { // give up after a few minutes of trying
    setStatus('Disconnected', 'off');
    setPrintStatus('Lost connection to the printer. Tap Reconnect.');
    return;
  }
  setStatus('Reconnecting…', 'busy');
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(async () => {
    if (printer.connected || !printer.device) return;
    try { await printer.connect(); } // success fires 'connected' → onConnected
    catch { scheduleReconnect(); }
  }, Math.min(5000, 500 * reconnectAttempt));
}

// Coming back to the foreground: kick a reconnect immediately rather than
// waiting out the current backoff delay.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !printer.connected && printer.device) {
    reconnectAttempt = 0;
    scheduleReconnect();
  }
});

async function connect(acceptAll = false) {
  if (!isWebBluetoothSupported()) {
    setStatus('No Web Bluetooth', 'err');
    setPrintStatus('This browser has no Web Bluetooth. Use Chrome/Edge on Android or desktop.');
    return;
  }
  clearTimeout(reconnectTimer);
  reconnectAttempt = 0;
  try {
    setStatus('Connecting…', 'busy');
    // Reuse an already-permitted device (skips the chooser); re-prompt only on
    // first use or an explicit full scan. The chooser filter follows the chosen
    // printer type so e.g. a Phomemo "T02" shows up too.
    if (acceptAll || !printer.device) {
      await printer.requestDevice(acceptAll, allPrinterFilters());
    }
    await printer.connect();
  } catch (e) {
    setStatus('Disconnected', 'off');
    setPrintStatus(e.name === 'NotFoundError' ? 'No printer selected.' : `Connect failed: ${e.message}`);
  }
}
$('connectBtn').addEventListener('click', () => connect(false));
$('scanAllBtn').addEventListener('click', () => connect(true));

// ---------- transport tuning ----------
function applyTransportSettings() {
  printer.withResponse = $('writeMode').value === '1';
  printer.chunkSize = Math.max(1, Number($('chunkSize').value) || 20);
  printer.writeDelay = Math.max(0, Number($('writeDelay').value) || 0);
}
// Speed presets drive the low-level write knobs. "Balanced"/"Fast" use no-response
// writes (Chrome still awaits each, giving OS backpressure) which are far faster
// than acknowledged writes; the small delay keeps the printer's buffer from
// overflowing. "Fast" also tries larger chunks — the transport auto-drops to 20
// bytes if the ATT MTU is too small, so it can't hard-fail.
const SPEED_PRESETS = {
  reliable: { writeMode: '1', chunkSize: 20, writeDelay: 10 },
  balanced: { writeMode: '0', chunkSize: 20, writeDelay: 5 },
  fast: { writeMode: '0', chunkSize: 180, writeDelay: 3 },
};
function applyPreset(name) {
  const p = SPEED_PRESETS[name];
  if (p) { // programmatic .value set does NOT fire 'change', so no custom-flip loop
    $('writeMode').value = p.writeMode;
    $('chunkSize').value = p.chunkSize;
    $('writeDelay').value = p.writeDelay;
  }
  applyTransportSettings();
}
$('speedPreset').addEventListener('change', (e) => {
  localStorage.setItem('speedPreset', e.target.value);
  applyPreset(e.target.value);
});
// Manually touching a low-level knob flips the preset to "Custom".
['writeMode', 'chunkSize', 'writeDelay'].forEach((id) => $(id).addEventListener('change', () => {
  $('speedPreset').value = 'custom';
  localStorage.setItem('speedPreset', 'custom');
  applyTransportSettings();
}));

// ---------- printing ----------
async function printCanvas(src, label = 'Printing') {
  if (!printer.connected) { setPrintStatus('Connect to a printer first.'); return; }
  if (!src) { setPrintStatus('Nothing to print.'); return; }
  applyTransportSettings();
  const { raster, height } = canvasToRaster(src, rowBytes());
  const job = currentType().buildJob(raster, rowBytes(), height, {
    concentration: Number($('concentration').value), // ignored by printers that don't support it
    feed: Math.round(Number($('feed').value) * DOTS_PER_MM),
  });
  const kb = (b) => (b / 1024).toFixed(1);
  try {
    printing = true;
    $('sendBtn').disabled = true;
    setStatus('Sending…', 'busy');
    setProgress(0);
    const t0 = performance.now();
    await printer.write(job, (sent, total) => {
      const f = sent / total;
      setProgress(f);
      setStatus(`Sending… ${Math.round(f * 100)}%`, 'busy');
      const el = (performance.now() - t0) / 1000;
      const rate = el > 0 ? sent / el : 0;            // bytes/sec so far
      const eta = rate > 0 ? (total - sent) / rate : 0;
      setPrintStatus(`${kb(sent)} / ${kb(total)} KB · ${rate ? kb(rate) : '–'} KB/s · ETA ${eta.toFixed(0)}s`);
    });
    const secs = (performance.now() - t0) / 1000;
    setStatus('Sent ✓', 'ok');
    setPrintStatus(`${label}: ${kb(job.length)} KB in ${secs.toFixed(1)}s · ${kb(job.length / secs)} KB/s`);
    setTimeout(() => setProgress(0), 1200);
  } catch (e) {
    setStatus('Error', 'err');
    setPrintStatus(`Print failed: ${e.message}`);
  } finally {
    printing = false;
    $('sendBtn').disabled = false;
    // Restore the "Connected · 76%" pill after the transient Sent/Error state.
    setTimeout(() => { if (printer.connected && !printing) showConnected(); }, 1500);
  }
}
$('sendBtn').addEventListener('click', () => printCanvas(currentSource(), 'Print'));
$('testBtn').addEventListener('click', () => printCanvas(renderTestPattern(width()), 'Test page'));

// ---------- detect info ----------
const dec = new TextDecoder('ascii', { fatal: false });
$('detectBtn').addEventListener('click', async () => {
  const info = $('deviceInfo');
  info.textContent = 'Querying…';
  const out = {};
  out.advertisedName = printer.device?.name || '(unknown)';
  out.path = printer.path;
  const hex = (u) => Array.from(u).map((b) => b.toString(16).padStart(2, '0')).join(' ');
  try {
    for (const key of ['name', 'firmware', 'serial']) {
      const r = await printer.ask(buildQuery(key));
      out[key] = r.length ? `${dec.decode(r).replace(/[^\x20-\x7e]/g, '').trim()}  [${hex(r)}]` : '(no reply)';
    }
    const bat = await printer.ask(buildQuery('battery'));
    out.battery = bat.length >= 2 ? `${bat[1]}%  [${hex(bat)}]` : (bat.length ? `[${hex(bat)}]` : '(no reply)');
  } catch (e) {
    out.error = e.message;
  }
  info.textContent = Object.entries(out).map(([k, v]) => `${k.padEnd(15)}: ${v}`).join('\n');
});

// ---------- printer type / model select ----------
// Show only the controls the active printer supports.
function applyTypeUI() {
  $('concentrationField').style.display = currentType().concentration ? '' : 'none';
}
// Apply a printer type (protocol, models, UI) WITHOUT touching the connection —
// used both by the dropdown and by auto-detect on connect.
function setPrinterType(type) {
  state.printerType = type;
  localStorage.setItem('printerType', type);
  $('printerType').value = type;
  populateModels();
  applyTypeUI();
  sizeDrawCanvas();
  updatePreview();
}
$('printerType').addEventListener('change', (e) => {
  // Manual switch implies a different device, so drop the current pairing and
  // force a fresh Connect.
  if (printer.connected) printer.disconnect();
  printer.device = null;
  $('connectBtn').textContent = 'Connect';
  setStatus('Disconnected', 'off');
  setPrinterType(e.target.value);
});
$('modelSelect').addEventListener('change', (e) => {
  state.model = e.target.value;
  localStorage.setItem('model', state.model);
  sizeDrawCanvas();
  updatePreview();
});
$('orientation').addEventListener('change', (e) => {
  state.orientation = e.target.value;
  localStorage.setItem('orient', state.orientation);
  sizeDrawCanvas();
  updatePreview();
});
$('fontSelect').addEventListener('change', async (e) => {
  state.font = e.target.value;
  localStorage.setItem('font', state.font);
  await fontReady(state.font); // load before rendering or canvas falls back to Arial
  updatePreview();
});
function syncEffectUI() {
  $('faintPct').disabled = !state.faint;
  $('faintPctVal').textContent = `${state.faintPct}%`;
  $('jitterPct').disabled = !state.jitter;
  $('jitterPctVal').textContent = `${state.jitterPct}%`;
}
$('faintOn').addEventListener('change', (e) => {
  state.faint = e.target.checked;
  localStorage.setItem('faint', state.faint ? '1' : '0');
  syncEffectUI();
  updatePreview();
});
$('faintPct').addEventListener('input', (e) => {
  state.faintPct = Number(e.target.value);
  localStorage.setItem('faintPct', String(state.faintPct));
  syncEffectUI();
  updatePreview();
});
$('jitterOn').addEventListener('change', (e) => {
  state.jitter = e.target.checked;
  localStorage.setItem('jitter', state.jitter ? '1' : '0');
  syncEffectUI();
  updatePreview();
});
$('jitterPct').addEventListener('input', (e) => {
  state.jitterPct = Number(e.target.value);
  localStorage.setItem('jitterPct', String(state.jitterPct));
  syncEffectUI();
  updatePreview();
});
function weightLabel(v) { return v === 0 ? 'Normal' : v < 0 ? `Thinner ${v}` : `Thicker +${v}`; }
$('textWeight').addEventListener('input', (e) => {
  state.textWeight = Number(e.target.value);
  localStorage.setItem('textWeight', String(state.textWeight));
  $('textWeightVal').textContent = weightLabel(state.textWeight);
  updatePreview();
});

// ---------- init ----------
$('printerType').value = state.printerType;
populateModels();
applyTypeUI();
$('orientation').value = state.orientation;
$('fontSelect').value = state.font;
$('faintOn').checked = state.faint;
$('faintPct').value = state.faintPct;
$('jitterOn').checked = state.jitter;
$('jitterPct').value = state.jitterPct;
$('textWeight').value = state.textWeight;
$('textWeightVal').textContent = weightLabel(state.textWeight);
$('pageMm').value = state.pageMm;
$('pageMmVal').textContent = `${state.pageMm} mm`;
$('dynamicLength').checked = state.dynamicLength;
$('fixedCm').value = state.fixedCm;
applyLengthUI();
syncEffectUI();
const savedPreset = localStorage.getItem('speedPreset') || 'balanced';
$('speedPreset').value = savedPreset;
applyPreset(savedPreset); // pushes write-mode/chunk/delay into the transport
sizeDrawCanvas();
updatePreview();
// Load the chosen font, then re-render so the preview uses it (not the fallback).
fontReady(state.font).then(updatePreview);
if (document.fonts?.ready) document.fonts.ready.then(updatePreview);
if (!isWebBluetoothSupported()) {
  setStatus('Unsupported', 'err');
  setPrintStatus('Web Bluetooth not available. Open in Chrome/Edge on Android or desktop, over HTTPS.');
}
// Offer silent reconnect to a previously-paired printer.
printer.tryReuseDevice().then((ok) => { if (ok) $('connectBtn').textContent = 'Reconnect'; });

// Service worker: enable offline caching on real hosts, but stay out of the way
// during local development (so reloads always pick up fresh code).
const isLocalDev = ['localhost', '127.0.0.1'].includes(location.hostname);
if ('serviceWorker' in navigator) {
  if (isLocalDev) {
    navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister()));
  } else {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
