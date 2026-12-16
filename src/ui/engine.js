// Engine adapter — the ONLY UI file that imports engine modules.
//
// Every engine module is loaded with a dynamic import() so the app still boots
// (with a graceful fallback) if a module is missing or throws on import. When
// the real modules land / change, only this file should need touching.
//
// ─── Engine APIs as wired (verified against the landed modules) ──────────────
// transport/webBluetooth.js  BleTransport (MockTransport mirrors it):
//   requestDevice({acceptAll,namePrefixes,services}) [gesture], restore(),
//   connect() (rejects on first failure but STAYS ARMED and keeps retrying),
//   disconnect(), forgetDevice(), setTuning({chunkSize,withResponse,writeDelay}),
//   setKeepAlive({intervalMs, query}) -> 'keepalive' {reply} (battery = reply[1]),
//   ask(bytes,timeout), exclusive(fn(io)), setReadyHook(fn(io)).
//   Events: 'state' {state, attempt?} (connected|connecting|reconnecting|idle|
//   unsupported) — the ONLY source for the status display; 'connected' {name};
//   'disconnected' {reason} (reason 'user' = our own disconnect()).
// core/store.js       createStore({openTimeoutMs, onFallback}) (sync; store.kind
//   'indexeddb' | 'memory', store.fallbackReason). Also holds the handwriting set.
// core/printQueue.js  new PrintQueue({transport, store, recovery, stripeRows});
//   await init() BEFORE transport.restore()/connect() (init installs the ready
//   hook that finishes an interrupted stripe first). queue.recovery /
//   queue.stripeRows are plain settable properties. enqueue({label, raster,
//   rowBytes, height, type, concentration, feedDots, meta}); cancel; reprint;
//   clearDone; jobs[] {id,label,status,progress(0..1),createdAt,startedAt,
//   finishedAt,meta,error?}; events 'change' (throttled), 'job', 'recovery'.
//   retarget(fn(job)->patch|null) re-plans jobs not yet started (ackedRow 0);
//   fillSlackBytes option. job.meta.src holds the source content + a settings
//   snapshot so held jobs can be re-rendered for a newly detected model.
//   If the module is missing: FallbackQueue below (in-memory).
// core/keepAlive.js   startKeepAlive({onVisible}) -> stop; keepAliveStatus()
//   {wakeLock, webLock, audio}; requestPersistentStorage();
//   startSilentAudio({level,title}) [gesture] / stopSilentAudio().
//   If missing: Wake Lock + navigator.locks fallback below; src/ui/silentAudio.js.
// protocol.js         MODELS, PRINTER_TYPES[type].{label, models, modelLabels,
//   namePrefixes, services, concentration, queries, powerTimeout,
//   keepAliveQuery}, buildQuery, buildPowerTimeout, POWER_TIMEOUT_MAX,
//   MODELS[m].{width,rowBytes,dpm,rowScale}, parseFirmware, modelFor.
//   Transport also emits 'mtu' {maxChunk} (logged to Diagnostics).
// handwriting.js      emptyGlyphSet, normaliseSample, addSample, missingChars,
//   glyphSetBytes, renderHandwriting(text, W, set, opts) — via src/ui/handwriting.js.
// render.js / core/layout.js — used by src/ui/compose.js via engine.render /
//   engine.layout (renderText, centerInk, composeSlip, applyWeight/Jitter/Faint,
//   canvasToRaster, renderCalibration, renderTestPattern, computePageMargins,
//   maxContentLenPx, CALIBRATION, FONT_CATALOG/fontByKey, renderProportionTest,
//   canvasToRaster(c, rowBytes, 128, {yScale})). No renderSymbol: cards render as text.
// relay/client.js     RelayClient({baseUrl}), join({room,secret,role}),
//   send(content), ack(id,status,reason), leave(), reconnectNow(); events
//   'status' {state, peers:{printer,sender}, error?}, 'job' {id,content},
//   'ack' {id,status}; makeRoomCode, makeSecret, makePairingLink, parsePairingLink.
//   ?mock uses a BroadcastChannel MockRelay (same surface) so two tabs can demo
//   Remote -> Printer phone without the Worker.
// ─────────────────────────────────────────────────────────────────────────────
import { isBluefy } from './platform.js';

import { log } from './diagnostics.js';

const params = new URLSearchParams(location.search);
export const MOCK = params.has('mock') ? (params.get('mock') || 'steady') : null;

async function tryImport(path) {
  try { return await import(path); } catch (e) {
    log('app', `module ${path.replace('../', 'src/')} unavailable (${e.message.split('\n')[0]})`, 'warn');
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────────── Fallback queue ────────────────────────────────
const STALE_MS = 30 * 60 * 1000;
class FallbackQueue extends EventTarget {
  constructor({ transport, getPlanFor }) {
    super();
    this.transport = transport;
    this.getPlanFor = getPlanFor;
    this._jobs = [];
    this._data = new Map(); // id -> { raster, rowBytes, height, type, concentration, feedDots, row }
    this._running = false;
    this._abort = null;
    transport.addEventListener('connected', () => this._kick());
  }
  async init() {}
  get jobs() { return this._jobs.map((j) => ({ ...j })); }
  async enqueue({ label, raster, rowBytes, height, type, concentration, feedDots, meta = {} }) {
    const id = `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const job = { id, label, status: 'queued', progress: 0, createdAt: Date.now(), meta };
    this._jobs.push(job);
    this._data.set(id, { raster, rowBytes, height, type, concentration, feedDots, row: 0, started: false });
    this._changed(job);
    this._kick();
    return { ...job };
  }
  async cancel(id) {
    const j = this._jobs.find((x) => x.id === id);
    if (!j || ['done', 'failed', 'cancelled'].includes(j.status)) return;
    if (j.status === 'sending') this._abort?.abort();
    j.status = 'cancelled';
    this._changed(j);
  }
  async reprint(id) {
    const j = this._jobs.find((x) => x.id === id);
    const d = this._data.get(id);
    if (!j || !d) return null;
    return this.enqueue({ ...d, label: j.label, meta: { ...j.meta, reprintOf: id } });
  }
  async clearDone() {
    this._jobs = this._jobs.filter((j) => !['done', 'failed', 'cancelled'].includes(j.status));
    this._changed();
  }
  _changed(job) {
    if (job) this.dispatchEvent(new CustomEvent('job', { detail: { job: { ...job } } }));
    this.dispatchEvent(new CustomEvent('change', { detail: { jobs: this.jobs } }));
  }
  async _kick() {
    if (this._running) return;
    this._running = true;
    try {
      while (this.transport.connected) {
        const now = Date.now();
        for (const j of this._jobs) {
          if (j.status === 'queued' && !this._data.get(j.id)?.started && now - j.createdAt > STALE_MS) {
            j.status = 'failed'; j.error = 'stale — not printed after 30 min'; this._changed(j);
          }
        }
        const job = this._jobs.find((j) => j.status === 'queued' || j.status === 'paused');
        if (!job) break;
        await this._run(job);
      }
    } finally { this._running = false; }
  }
  async _run(job) {
    const d = this._data.get(job.id);
    const plan = this.getPlanFor({ ...job, ...d });
    job.status = 'sending';
    d.started = true;
    this._changed(job);
    const ac = new AbortController();
    this._abort = ac;
    const total = d.height || 1;
    try {
      await this.transport.write(plan.preamble, { signal: ac.signal });
      const stripes = plan.stripes ? plan.stripes() : [];
      for (const s of stripes) {
        if (s.fromRow + s.rowCount <= d.row) continue;
        const bytes = plan.encodeStripe(s.fromRow, s.rowCount);
        await this.transport.write(bytes, {
          signal: ac.signal,
          onProgress: (sent, tot) => {
            job.progress = Math.min(0.999, (s.fromRow + (s.rowCount * sent) / tot) / total);
            this._changed(job);
          },
        });
        d.row = s.fromRow + s.rowCount;
      }
      if (plan.postamble?.length) await this.transport.write(plan.postamble, { signal: ac.signal });
      job.status = 'done'; job.progress = 1;
      this._changed(job);
    } catch (e) {
      if (job.status === 'cancelled') return;
      if (e.code === 'DISCONNECTED' || !this.transport.connected) {
        job.status = 'paused';
        job.progress = d.row / total;
      } else {
        job.status = 'failed'; job.error = e.message;
      }
      this._changed(job);
    } finally { this._abort = null; }
  }
}

// ───────────────────────────── Keep-alive fallback ───────────────────────────
function fallbackKeepAlive() {
  let wake = null, locked = false, stopped = false, release = null;
  const acquire = async () => {
    if (stopped || document.visibilityState !== 'visible' || !navigator.wakeLock) return;
    try {
      wake = await navigator.wakeLock.request('screen');
      wake.addEventListener('release', () => { wake = null; });
    } catch { wake = null; }
  };
  const onVis = () => { if (document.visibilityState === 'visible') acquire(); };
  return {
    start() {
      stopped = false;
      acquire();
      document.addEventListener('visibilitychange', onVis);
      if (navigator.locks && !locked) {
        navigator.locks.request('periprint-keepalive', () => new Promise((r) => { release = r; locked = true; })).catch(() => {});
      }
      return () => {
        stopped = true;
        document.removeEventListener('visibilitychange', onVis);
        wake?.release?.().catch?.(() => {});
        wake = null;
        release?.(); locked = false;
      };
    },
    status: () => ({ wakeLock: !!wake, webLock: locked }),
  };
}

// ───────────────────────────── Mock relay ────────────────────────────────────
class MockRelay extends EventTarget {
  constructor() {
    super();
    this.state = 'offline';
    this.peers = { printer: false, sender: 0 };
    this._seen = new Set();
    this._outbox = [];
    this._lastPrinter = 0;
  }
  async join({ room, role }) {
    this.room = room; this.role = role;
    this.ch = new BroadcastChannel(`periprint-mock-relay-${room}`);
    this.ch.onmessage = (ev) => this._on(ev.data);
    this._set('connecting');
    await sleep(400);
    this._set('online');
    this._post({ t: 'hello', role });
    this._beat = setInterval(() => {
      this._post({ t: 'hello', role, quiet: true });
      const p = Date.now() - this._lastPrinter < 7000;
      if (p !== this.peers.printer) { this.peers = { ...this.peers, printer: p }; this._set(this.state, true); }
    }, 2500);
    return { online: true, peers: this.peers };
  }
  async send(content) {
    const id = `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    this._outbox.push({ id, content });
    this._emit('ack', { id, status: 'pending' });
    this._post({ t: 'job', id, content });
    return id;
  }
  async ack(id, status) { this._post({ t: 'ack', id, status }); }
  leave() { clearInterval(this._beat); this.ch?.close(); this._set('offline'); }
  reconnectNow() {}
  _on(m) {
    if (m.t === 'hello') {
      if (m.role === 'printer') {
        const was = this.peers.printer;
        this._lastPrinter = Date.now();
        if (!was) { this.peers = { ...this.peers, printer: true }; this._set(this.state, true); }
        if (this.role === 'sender') for (const j of this._outbox) this._post({ t: 'job', id: j.id, content: j.content });
      }
      if (!m.quiet) this._post({ t: 'hello', role: this.role, quiet: true });
    } else if (m.t === 'job' && this.role === 'printer') {
      if (this._seen.has(m.id)) return;
      this._seen.add(m.id);
      this._post({ t: 'queued', id: m.id });
      this.ack(m.id, 'received');
      this._emit('job', { id: m.id, content: m.content });
    } else if ((m.t === 'queued' || m.t === 'ack') && this.role === 'sender') {
      this._outbox = this._outbox.filter((j) => j.id !== m.id);
      this._emit('ack', { id: m.id, status: m.t === 'queued' ? 'queued' : m.status });
    }
  }
  _post(m) { try { this.ch?.postMessage(m); } catch { /* closed */ } }
  _set(state, force) { if (state === this.state && !force) return; this.state = state; this._emit('status', { state, peers: this.peers }); }
  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}

// ───────────────────────────── createEngine ──────────────────────────────────
export async function createEngine({ settings }) {
  const [protocol, render, layout, storeMod, queueMod, kaMod, relayMod, bleMod, mockMod, hwMod] = await Promise.all([
    tryImport('../protocol.js'),
    tryImport('../render.js'),
    tryImport('../core/layout.js'),
    tryImport('../core/store.js'),
    tryImport('../core/printQueue.js'),
    tryImport('../core/keepAlive.js'),
    tryImport('../relay/client.js'),
    MOCK ? null : tryImport('../transport/webBluetooth.js'),
    MOCK ? tryImport('../transport/mock.js') : null,
    tryImport('../handwriting.js'),
  ]);
  if (!protocol || !render) throw new Error('Core modules (protocol.js / render.js) failed to load.');

  const caps = {
    transport: 'none', queue: 'fallback', store: 'memory', keepAlive: 'fallback', relay: 'none',
    centerInk: !!render.centerInk, composeSlip: !!render.composeSlip,
    renderSymbol: !!render.renderSymbol, renderCalibration: !!render.renderCalibration,
    layout: !!layout?.computePageMargins,
    handwriting: !!hwMod?.renderHandwriting,
  };

  // Transport
  const bluetoothSupported = typeof navigator !== 'undefined' && !!navigator.bluetooth;
  let transport;
  if (MOCK && mockMod?.MockTransport) {
    transport = new mockMod.MockTransport({ flaky: MOCK === 'flaky' });
    caps.transport = `mock${MOCK === 'flaky' ? ' (flaky)' : ''}`;
  } else if (bleMod?.BleTransport) {
    transport = new bleMod.BleTransport();
    caps.transport = 'BleTransport';
  } else {
    transport = new (class extends EventTarget {
      get state() { return 'unsupported'; } get connected() { return false; } get deviceName() { return null; }
      async requestDevice() { throw new Error('Bluetooth transport unavailable'); }
      async restore() { return false; } async connect() { throw new Error('Bluetooth transport unavailable'); }
      async disconnect() {} setTuning() {} setKeepAlive() {} async write() { const e = new Error('No transport'); e.code = 'DISCONNECTED'; e.sentBytes = 0; throw e; }
      async ask() { return new Uint8Array(0); }
    })();
  }

  // Store
  let store = null;
  try {
    if (storeMod?.createStore) store = storeMod.createStore({ openTimeoutMs: 3000, onFallback: (reason) => log('app', `storage fell back to memory: ${reason}`, 'warn') });
    else if (storeMod?.openStore) store = await storeMod.openStore();
    else if (storeMod?.MemoryStore) store = new storeMod.MemoryStore();
    caps.store = store?.kind || (store ? 'store' : 'memory');
  } catch (e) { log('app', `store failed: ${e.message}`, 'warn'); }

  // Plans
  const getPlanFor = (job) => {
    const t = protocol.PRINTER_TYPES[job.type] || protocol.PRINTER_TYPES.peripage;
    // Android always uses the proven classic framing; only iPhone can switch.
    const framing = isBluefy && settings.get('iosFormat') === 'app' ? 'app' : 'classic';
    const opts = { concentration: job.concentration ?? 1, feedDots: job.feedDots ?? 80, stripeRows: job.stripeRows ?? settings.get('stripeRows'), framing };
    if (t.buildPlan) {
      const plan = t.buildPlan(job.raster, job.rowBytes, job.height, opts);
      if (isBluefy && job.type !== 'phomemoT02') log('job', `format ${plan.framing || 'classic'}: ${job.height} rows, ${plan.stripes().length} block(s), feed ${opts.feedDots} dots`);
      return plan;
    }
    if (protocol.buildJobPlan) return protocol.buildJobPlan(job.type, job.raster, job.rowBytes, job.height, opts);
    const bytes = t.buildJob(job.raster, job.rowBytes, job.height, { concentration: opts.concentration, feed: opts.feedDots });
    return { preamble: bytes, postamble: new Uint8Array(0), stripes: () => [], encodeStripe: () => new Uint8Array(0) };
  };

  // Queue
  let queue;
  const qOpts = { recovery: queueMod?.RECOVERY_STRATEGIES?.includes?.(settings.get('recovery')) === false ? 'restartStripe' : settings.get('recovery'), stripeRows: settings.get('stripeRows'), fillSlackBytes: settings.get('fillSlackBytes'), onReboot: settings.get('onReboot'), rebootAfterMs: settings.get('rebootAfterMs') };
  if (queueMod?.PrintQueue) {
    try {
      queue = new queueMod.PrintQueue({ transport, store: store || new storeMod.MemoryStore(), getPlanFor, ...qOpts });
      await queue.init();
      caps.queue = 'PrintQueue';
    } catch (e) {
      log('app', `PrintQueue failed (${e.message}); using fallback queue`, 'error');
      queue = null;
    }
  }
  if (!queue) { queue = new FallbackQueue({ transport, getPlanFor }); await queue.init(); }
  if (store?.ready) { try { await store.ready; } catch { /* memory fallback */ } }
  caps.store = store?.kind || 'memory';
  if (caps.store === 'memory') caps.storeReason = store?.fallbackReason || store?.reason || (typeof indexedDB === 'undefined' ? 'no IndexedDB in this browser' : '');
  settings.on(['recovery', 'stripeRows', 'fillSlackBytes', 'onReboot', 'rebootAfterMs'], () => {
    try {
      queue.recovery = settings.get('recovery');
      queue.stripeRows = settings.get('stripeRows');
      if ('fillSlackBytes' in queue) queue.fillSlackBytes = Number(settings.get('fillSlackBytes')) || 0;
      if ('onReboot' in queue) queue.onReboot = settings.get('onReboot');
      if ('rebootAfterMs' in queue) queue.rebootAfterMs = Number(settings.get('rebootAfterMs')) || 4000;
    } catch (e) { log('app', `queue option rejected: ${e.message}`, 'warn'); }
  });

  // Keep-alive
  const ka = kaMod?.startKeepAlive
    ? {
      start: (o) => kaMod.startKeepAlive(o),
      status: () => kaMod.keepAliveStatus?.() || {},
      persist: () => kaMod.requestPersistentStorage?.() ?? Promise.resolve(false),
      startAudio: kaMod.startSilentAudio ? () => kaMod.startSilentAudio({ level: 1e-4, title: 'PeriPrint' }) : null,
      stopAudio: kaMod.stopSilentAudio || null,
    }
    : { ...fallbackKeepAlive(), persist: async () => { try { return !!(await navigator.storage?.persist?.()); } catch { return false; } } };
  if (kaMod?.startKeepAlive) caps.keepAlive = 'keepAlive.js';

  // Relay
  let relay = null;
  if (MOCK) {
    relay = {
      create: () => new MockRelay(),
      makeRoomCode: relayMod?.makeRoomCode || (() => Math.random().toString(36).slice(2, 12).padEnd(10, 'x')),
      makeSecret: relayMod?.makeSecret || (() => Array.from(crypto.getRandomValues(new Uint8Array(15)), (b) => b.toString(36)).join('').slice(0, 20).padEnd(20, 'z')),
      makePairingLink: relayMod?.makePairingLink || (({ room, secret }) => `${location.origin}${location.pathname}${location.search}#relay=${room}.${secret}`),
      parsePairingLink: relayMod?.parsePairingLink || ((s) => { const m = /relay=([\w-]+)\.([\w-]+)/.exec(s || ''); return m ? { room: m[1], secret: m[2], role: 'sender' } : null; }),
    };
    caps.relay = 'mock (BroadcastChannel)';
  } else if (relayMod?.RelayClient) {
    relay = {
      create: (baseUrl) => new relayMod.RelayClient({ baseUrl: baseUrl || undefined }),
      makeRoomCode: relayMod.makeRoomCode,
      makeSecret: relayMod.makeSecret,
      makePairingLink: relayMod.makePairingLink,
      parsePairingLink: relayMod.parsePairingLink,
      available: relayMod.relayAvailable,
    };
    caps.relay = 'RelayClient';
  }
  // In mock mode keep ?mock in pairing links so the remote tab also runs mock.
  if (relay && MOCK) {
    const inner = relay.makePairingLink;
    relay.makePairingLink = (o) => {
      const l = inner({ ...o, baseUrl: `${location.origin}${location.pathname}?mock=${MOCK}` });
      return l;
    };
  }

  log('app', `engine: transport=${caps.transport}, queue=${caps.queue}, store=${caps.store}, keepAlive=${caps.keepAlive}, relay=${caps.relay}`);

  return {
    mock: MOCK,
    caps,
    bluetoothSupported: MOCK ? true : bluetoothSupported,
    protocol,
    render,
    layout,
    transport,
    queue,
    keepAlive: ka,
    relay,
    getPlanFor,
    store,
    handwriting: hwMod,
  };
}
