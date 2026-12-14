// MockTransport — same interface as BleTransport (src/transport/webBluetooth.js)
// so the whole UI and the real PrintQueue can run without a printer.
//
//   ?mock        steady link, realistic timings
//   ?mock=flaky  ~45% of prints lose the link part-way, then auto-reconnect
//                after 1–4 s (exercises paused -> resumes -> done)
//
// Implements: state/connected/deviceName/busy, requestDevice, restore, connect,
// disconnect, forgetDevice, setTuning, setKeepAlive({intervalMs, probe, query})
// (+ 'keepalive' {reply} event), setReadyHook(fn(io)), write, ask,
// exclusive(fn(io)). Events: state, connected, disconnected, rx, keepalive.
//
// Dev hook: window.__periMock.drop() drops the link now (mid-print if one is
// running); window.__periMock.battery(n) sets the reported battery %.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (u) => Array.from(u).map((b) => b.toString(16).padStart(2, '0')).join('');
const PAIRED_KEY = 'periprint.mock.paired';

function coded(msg, code, sentBytes = 0) {
  const e = new Error(msg);
  e.code = code;
  e.sentBytes = sentBytes;
  return e;
}

export class MockTransport extends EventTarget {
  constructor({ flaky = false } = {}) {
    super();
    this.flaky = flaky;
    this._state = 'idle';
    this._name = null;
    this._battery = 82;
    this._tuning = { chunkSize: 20, withResponse: false, writeDelay: 5 };
    this._ka = { intervalMs: 0, probe: null };
    this._kaTimer = 0;
    this._armed = false;
    this._queue = Promise.resolve();
    this._pending = 0;
    this._readyHook = null;
    this._lastIo = 0;
    this.path = 'mock';
    const self = this;
    this._io = {
      write: (b, o) => self._writeRaw(b, o),
      ask: (b, t) => self._askRaw(b, t),
      get connected() { return self._state === 'connected' || self._state === 'handshake'; },
    };
    if (typeof window !== 'undefined') {
      window.__periMock = {
        drop: () => this._drop('forced drop (dev hook)'),
        battery: (n) => { this._battery = n; },
        transport: this,
      };
    }
  }

  get state() { return this._state === 'handshake' ? 'connecting' : this._state; }
  get connected() { return this._state === 'connected'; }
  get deviceName() { return this._name; }
  get busy() { return this._pending > 0; }
  get autoReconnect() { return this._armed; }

  async requestDevice(a = {}) {
    const acceptAll = typeof a === 'object' ? !!a?.acceptAll : !!a;
    await sleep(700); // the chooser
    this._name = acceptAll ? 'PeriPage+0204_BLE (scan all)' : 'PeriPage+0204_BLE';
    try { localStorage.setItem(PAIRED_KEY, this._name); } catch {}
    return { name: this._name };
  }

  async restore() {
    let n = null;
    try { n = localStorage.getItem(PAIRED_KEY); } catch {}
    if (!n) return false;
    this._name = n;
    return true;
  }
  tryReuseDevice() { return this.restore(); }

  async connect() {
    if (!this._name) throw coded('No device selected — call requestDevice() first.', 'NO_DEVICE');
    this._armed = true;
    if (this.connected) return 'mock';
    this._setState('connecting');
    await sleep(650 + Math.random() * 500);
    if (!this._armed) return 'mock';
    await this._up();
    return 'mock';
  }

  async disconnect() {
    this._armed = false;
    clearTimeout(this._reconnectTimer);
    clearInterval(this._kaTimer);
    const was = this._state === 'connected';
    this._setState('idle');
    if (was) this._emit('disconnected', { reason: 'user' });
  }

  async forgetDevice() {
    await this.disconnect();
    this._name = null;
    try { localStorage.removeItem(PAIRED_KEY); } catch {}
  }

  setTuning(t = {}) { Object.assign(this._tuning, t); }

  setKeepAlive({ intervalMs = 0, probe = null, query = null } = {}) {
    if (!probe && query) {
      probe = async (t) => {
        const reply = await t.ask(query);
        if (!reply.length) throw new Error('no keep-alive reply');
        t._emit('keepalive', { reply });
      };
    }
    this._ka = { intervalMs: Math.max(0, Number(intervalMs) || 0), probe };
    this._armKeepAlive();
  }

  setReadyHook(fn) { this._readyHook = fn || null; }

  write(bytes, opts = {}) {
    if (typeof opts === 'function') opts = { onProgress: opts };
    return this._lock(() => this._writeRaw(bytes, opts));
  }
  ask(bytes, timeoutMs = 1200) { return this._lock(() => this._askRaw(bytes, timeoutMs)); }
  exclusive(fn) { return this._lock(() => fn(this._io)); }

  // ---- internals -----------------------------------------------------------
  _lock(fn) {
    this._pending++;
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => {});
    return run.finally(() => { this._pending--; this._lastIo = Date.now(); });
  }

  async _writeRaw(bytes, { onProgress, signal } = {}) {
    if (!this._io.connected) throw coded('Printer disconnected', 'DISCONNECTED');
    const total = bytes.length;
    // Demo-friendly pacing: a typical prediction takes ~4–6 s overall.
    const perTick = Math.max(this._tuning.chunkSize || 20, Math.ceil(Math.max(total, 4000) / 40));
    const dropAt = this.flaky && total > 600 && Math.random() < 0.06
      ? Math.floor(total * (0.2 + Math.random() * 0.6)) : -1;
    let sent = 0;
    while (sent < total) {
      if (signal?.aborted) throw coded('aborted', 'ABORTED', sent);
      if (!this._io.connected) throw coded('Printer disconnected', 'DISCONNECTED', sent);
      if (dropAt >= 0 && sent >= dropAt) {
        this._drop('link lost mid-print (simulated)');
        throw coded('Printer disconnected', 'DISCONNECTED', sent);
      }
      await sleep(18);
      sent = Math.min(total, sent + perTick);
      onProgress?.(sent, total);
    }
    return total;
  }

  async _askRaw(bytes, timeoutMs = 1200) {
    if (!this._io.connected) throw coded('Printer disconnected', 'DISCONNECTED');
    await sleep(60 + Math.random() * 100);
    const q = hex(bytes);
    const enc = (s) => new TextEncoder().encode(s);
    let reply;
    if (q.startsWith('10ff50f1')) reply = Uint8Array.of(0, Math.max(0, Math.round(this._battery)));
    else if (q.startsWith('10ff3011')) reply = enc('PeriPage+0204');
    // Real unit: "V1.12_304dpi" (A6+). ?mock&dpi=203 simulates an A6.
    else if (q.startsWith('10ff20f1')) reply = enc(/[?&]dpi=203\b/.test(globalThis.location?.search || '') ? 'V1.11_203dpi' : 'V1.12_304dpi');
    else if (q.startsWith('10ff20f2')) reply = enc('A6250221100064');
    else if (q.startsWith('10ff3010')) reply = enc('MOCK-HW');
    else if (q.startsWith('10ff12')) reply = enc('OK');
    else reply = new Uint8Array(0);
    if (timeoutMs < 50) return new Uint8Array(0);
    this._emit('rx', { bytes: reply });
    return reply;
  }

  async _up() {
    this._state = 'handshake';
    if (this._readyHook) {
      try { await this._lock(() => this._readyHook(this._io)); } catch (e) {
        if (e?.code === 'DISCONNECTED') { this._scheduleReconnect(); return; }
      }
    }
    if (!this._armed) return;
    this._setState('connected');
    this._attempt = 0;
    this._emit('connected', { name: this._name, path: 'mock' });
    this._armKeepAlive();
  }

  _drop(reason) {
    if (this._state !== 'connected') return; // handshake drops are handled by _up()
    this._battery = Math.max(3, this._battery - 1);
    clearInterval(this._kaTimer);
    this._state = 'reconnecting';
    this._emit('disconnected', { reason });
    this._attempt = 0;
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (!this._armed) return;
    this._attempt = (this._attempt || 0) + 1;
    this._setState('reconnecting', { attempt: this._attempt });
    this._reconnectTimer = setTimeout(() => {
      if (!this._armed) return;
      if (this._attempt < 2 && Math.random() < 0.5) { this._scheduleReconnect(); return; } // a retry sometimes fails
      this._up();
    }, 1000 + Math.random() * 900);
  }

  _armKeepAlive() {
    clearInterval(this._kaTimer);
    const ka = this._ka;
    if (!ka.intervalMs || !ka.probe || this._state !== 'connected') return;
    this._kaTimer = setInterval(async () => {
      if (this._state !== 'connected' || this.busy || Date.now() - this._lastIo < ka.intervalMs / 2) return;
      try { await ka.probe(this); } catch (e) { if (e?.code !== 'DISCONNECTED') this._drop('keep-alive probe failed'); }
    }, Math.max(2000, ka.intervalMs));
  }

  _setState(state, extra = {}) {
    this._state = state;
    this._emit('state', { state: this.state, name: this._name, ...extra });
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}
