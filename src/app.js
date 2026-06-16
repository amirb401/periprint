// App wiring: UI state, render previews, connect + send over BLE.
import { MODELS, buildPrintJob, buildQuery, DOTS_PER_MM } from './protocol.js';
import { renderText, canvasToRaster, renderTestPattern } from './render.js';
import { WebBluetoothTransport, isWebBluetoothSupported } from './transport/webBluetooth.js';

const $ = (id) => document.getElementById(id);
const printer = new WebBluetoothTransport();

const state = {
  model: localStorage.getItem('model') || 'A6',
  mode: 'text', // 'text' | 'draw'
  orientation: localStorage.getItem('orientation') || 'vertical', // 'vertical' | 'horizontal'
};

// ---------- status helpers ----------
function setStatus(text, kind = 'off') {
  const pill = $('statusPill');
  pill.textContent = text;
  pill.className = `pill pill--${kind}`;
}
function setPrintStatus(text) { $('printStatus').textContent = text; }
function setProgress(frac) { $('progressBar').style.width = `${Math.round(frac * 100)}%`; }

// ---------- model / width ----------
const width = () => MODELS[state.model].width;
const rowBytes = () => MODELS[state.model].rowBytes;

// ---------- drawing ----------
const draw = $('drawCanvas');
let drawing = false, lastPt = null;
function sizeDrawCanvas() {
  const w = width();
  draw.width = w;
  // Portrait surface for vertical orientation so drawings fill the paper length.
  draw.height = Math.round(w * (state.orientation === 'vertical' ? 1.6 : 0.7));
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
  if (state.mode === 'draw') return draw;
  const text = $('textInput').value.trim();
  if (!text) return null;
  return renderText(text, width(), { paddingPct: Number($('vpad').value) || 0, orientation: state.orientation });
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
function onConnected() {
  applyTransportSettings();
  setStatus(`Connected (${printer.path})`, 'ok');
  setPrintStatus(`Connected via ${printer.path} channel · ${printer.notifyChars.length} notify channel(s).`);
  $('sendBtn').disabled = false;
  $('detectBtn').disabled = false;
  $('testBtn').disabled = false;
  $('connectBtn').textContent = 'Reconnect';
}
printer.addEventListener('connected', onConnected);
printer.addEventListener('disconnected', () => {
  setStatus('Disconnected', 'off');
  $('sendBtn').disabled = true;
  $('detectBtn').disabled = true;
  $('testBtn').disabled = true;
});

async function connect(acceptAll = false) {
  if (!isWebBluetoothSupported()) {
    setStatus('No Web Bluetooth', 'err');
    setPrintStatus('This browser has no Web Bluetooth. Use Chrome/Edge on Android or desktop.');
    return;
  }
  try {
    setStatus('Connecting…', 'busy');
    // Reuse an already-permitted device (skips the chooser); re-prompt only on
    // first use or an explicit full scan.
    if (acceptAll || !printer.device) await printer.requestDevice(acceptAll);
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
['writeMode', 'chunkSize', 'writeDelay'].forEach((id) => $(id).addEventListener('change', applyTransportSettings));

// ---------- printing ----------
async function printCanvas(src, label = 'Printing') {
  if (!printer.connected) { setPrintStatus('Connect to a printer first.'); return; }
  if (!src) { setPrintStatus('Nothing to print.'); return; }
  applyTransportSettings();
  const { raster, height } = canvasToRaster(src, rowBytes());
  const job = buildPrintJob(raster, rowBytes(), height, {
    concentration: Number($('concentration').value),
    feed: Math.round(Number($('feed').value) * DOTS_PER_MM),
  });
  try {
    $('sendBtn').disabled = true;
    setStatus('Sending…', 'busy');
    setProgress(0);
    await printer.write(job, (sent, total) => {
      const f = sent / total;
      setProgress(f);
      setStatus(`Sending… ${Math.round(f * 100)}%`, 'busy');
    });
    setStatus('Sent ✓', 'ok');
    setPrintStatus(`${label} sent to printer (${job.length} bytes).`);
    setTimeout(() => setProgress(0), 1200);
  } catch (e) {
    setStatus('Error', 'err');
    setPrintStatus(`Print failed: ${e.message}`);
  } finally {
    $('sendBtn').disabled = false;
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

// ---------- model select ----------
$('modelSelect').addEventListener('change', (e) => {
  state.model = e.target.value;
  localStorage.setItem('model', state.model);
  sizeDrawCanvas();
  updatePreview();
});
$('orientation').addEventListener('change', (e) => {
  state.orientation = e.target.value;
  localStorage.setItem('orientation', state.orientation);
  sizeDrawCanvas();
  updatePreview();
});

// ---------- init ----------
$('modelSelect').value = state.model;
$('orientation').value = state.orientation;
sizeDrawCanvas();
updatePreview();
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
