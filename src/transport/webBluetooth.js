// Self-healing Web Bluetooth transport for PeriPage / Phomemo BLE printers.
//
// Discovered GATT layout (PERIPAGE_235C_BLE):
//   Path 1 (primary)  Transparent UART  service 49535343-fe7d-...
//                       write  49535343-8841-43f4-a8d4-ecbe34729bb3
//                       notify 49535343-1e4d-4bd9-ba61-23c647249616
//   Path 2 (fallback) Native            service 0xff00
//                       write  0xff02, notify 0xff01
//
// Web Bluetooth is BLE-only, requires HTTPS (or localhost) and a user gesture
// to open the chooser (requestDevice). Everything else — connect, reconnect,
// restore — works without a gesture on an already-permitted device.
//
// State machine ('state' event on every change):
//
//   unsupported            (no navigator.bluetooth; terminal)
//   idle ──connect()──▶ connecting ──ok──▶ connected
//     ▲                     │fail             │ unexpected drop / stale probe /
//     │                     ▼                 ▼ write timeout
//     └──disconnect()── reconnecting ◀────────┘   (retries forever: backoff
//                          │  ▲                     250 ms → 3 s + jitter;
//                          └──┘                     immediate on visible/advert)
//
// "connected" is only reported after GATT connect + settle delay + discovery +
// the optional ready hook (queue recovery) all succeeded, and is withdrawn the
// moment any of: gattserverdisconnected, a write timeout, a GATT op failing
// with the server gone, or N failed keep-alive probes. So status is truthful.
//
// I/O is single-flight: write(), ask() and exclusive() share one mutex, so a
// keep-alive / battery query can never interleave with raster bytes.

const UART = {
  service: '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  write:   '49535343-8841-43f4-a8d4-ecbe34729bb3',
  notify:  '49535343-1e4d-4bd9-ba61-23c647249616',
};
const NATIVE = { service: 0xff00, write: 0xff02, notify: 0xff01 };

const NAME_PREFIXES = ['PeriPage', 'PERIPAGE', 'Peripage', 'PeriPager'];
// Used by restore() to pick among several permitted devices when the
// remembered id is unknown. Superset across supported printer types.
const KNOWN_PREFIXES = [...NAME_PREFIXES, 'T02', 'Phomemo', 'PHOMEMO'];
export const LAST_DEVICE_KEY = 'periprint.lastDeviceId';
// Set when the user disconnects or forgets: restore() then stays quiet until
// the next requestDevice() (browsers with getDevices(), e.g. Bluefy, would
// otherwise find the permitted printer again on every launch).
export const NO_AUTO_KEY = 'periprint.noAutoConnect';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Readable text for any thrown value: Error, DOMException, string, or an
// object without .message (some WebView Bluetooth bridges reject with those).
export function describeError(e) {
  if (e == null) return 'unknown error';
  if (typeof e === 'string') return e;
  const parts = [e.name, e.message].filter((x) => x && x !== 'Error');
  if (parts.length) return parts.join(': ');
  try { const j = JSON.stringify(e); if (j && j !== '{}') return j; } catch { /* ignore */ }
  return String(e);
}

// Some WebView bridges (Bluefy) return characteristics without .properties.
// Fall back to what we know about the PeriPage's characteristics.
function propsOf(ch) {
  if (ch?.properties) return ch.properties;
  const u = canon(ch?.uuid);
  if (u === canon(UART.write) || u === canon(NATIVE.write)) return { write: true, writeWithoutResponse: true, inferred: true };
  if (u === canon(UART.notify) || u === canon(NATIVE.notify)) return { notify: true, inferred: true };
  return { inferred: true, unknown: true };
}

// Normalise a 16-bit number or a string UUID to the canonical 128-bit form.
// Bluefy reports 16-bit UUIDs in short form ("ff02" / "FF02"), so short hex
// strings are expanded too, or "ff02" never matches 0xff02.
const BASE_UUID_TAIL = '-0000-1000-8000-00805f9b34fb';
const canon = (u) => {
  if (typeof u === 'number') return `${u.toString(16).padStart(8, '0')}${BASE_UUID_TAIL}`;
  const s = String(u ?? '').trim().toLowerCase().replace(/^0x/, '');
  if (/^[0-9a-f]{4}$/.test(s)) return `0000${s}${BASE_UUID_TAIL}`;
  if (/^[0-9a-f]{8}$/.test(s)) return `${s}${BASE_UUID_TAIL}`;
  return s;
};

function codedError(message, code, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}
const disconnectedError = (sentBytes, reason) =>
  codedError(`Printer disconnected (${reason})`, 'DISCONNECTED', { sentBytes, reason });
function abortError(sentBytes) {
  const e = codedError('Write aborted', 'ABORTED', { sentBytes });
  e.name = 'AbortError';
  return e;
}

function withTimeout(promise, ms, what) {
  if (!ms) return promise;
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(codedError(`${what} timed out after ${ms} ms`, 'TIMEOUT')), ms); }),
  ]).finally(() => clearTimeout(t));
}

function safeLocalStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

// One "link" per successful-or-attempted GATT connection. Killing it rejects
// every operation racing against it — this is how an in-flight write learns
// about a drop even if the browser never settles the GATT promise.
function makeLink() {
  const link = {
    dead: false,
    reason: null,
    waiters: new Set(),
    kill(reason) {
      if (link.dead) return;
      link.dead = true;
      link.reason = reason;
      for (const w of [...link.waiters]) w(reason);
      link.waiters.clear();
    },
  };
  return link;
}

export class BleTransport extends EventTarget {
  // opts (all optional; injectable for tests):
  //   bluetooth — navigator.bluetooth replacement
  //   storage   — localStorage replacement (remembers the last device id)
  //   document  — for visibilitychange (null disables)
  //   namePrefixes — restore() tie-breaker
  constructor(opts = {}) {
    super();
    this.bluetooth = 'bluetooth' in opts ? opts.bluetooth : (globalThis.navigator?.bluetooth ?? null);
    this.storage = 'storage' in opts ? opts.storage : safeLocalStorage();
    this.doc = 'document' in opts ? opts.document : (globalThis.document ?? null);
    this.namePrefixes = opts.namePrefixes || KNOWN_PREFIXES;

    this.device = null;
    this.server = null;
    this.writeChar = null;
    this.notifyChars = [];
    this.path = null;

    // ---- tunables (setTuning) ----
    // Reliable defaults (see HANDOFF.md reliability table): 20-byte chunks fit
    // ATT MTU 23; acknowledged writes never drop; 10 ms pacing keeps the
    // printer's serial buffer from overflowing (which makes it reset BLE).
    this.chunkSize = 20;
    this.withResponse = true;
    this.writeDelay = 10;
    this.connectTimeoutMs = 10000; // Android's gatt.connect() can hang forever
    this.discoverTimeoutMs = 10000;
    this.settleMs = 400;           // printer often not ready right after connect
    this.chunkTimeoutMs = 5000;    // a single chunk this slow = link is dead
    this.backoffBaseMs = 250;
    this.backoffCapMs = 3000;
    this.connectAttempts = 2;      // explicit connect(): tries before rejecting
    // Learned max payload. Some stacks report a big MTU (136 on a real A6+)
    // yet reject >20-byte writes with "Invalid Attribute Value Length", for
    // with- AND without-response writes. Once seen, chunks are capped for this
    // device (sticky, so a preset re-applying chunkSize 180 can't re-trigger).
    this.maxChunk = Infinity;

    // ---- keep-alive (setKeepAlive) ----
    this.keepAliveIntervalMs = 0;
    this.keepAliveProbe = null;
    this.probeTimeoutMs = 4000;
    this.probeRetryMs = 1500;      // after a failure, re-probe sooner
    this.maxProbeFailures = 3;

    this._state = this.bluetooth ? 'idle' : 'unsupported';
    this._armed = false;           // auto-reconnect enabled
    this._attempt = 0;
    this._reconnectTimer = null;
    this._connecting = null;       // shared in-flight connect promise
    this._link = null;
    this._adsCtl = null;
    this._readyHook = null;
    this._lostAt = null;           // when the current outage began (link loss detected)
    // Info about the most recent (re)connection, readable from the ready hook
    // and 'connected': { unreachableMs, at }. unreachableMs = time from link
    // loss to the start of the connect attempt that succeeded (null if there
    // was no loss in this page's lifetime, e.g. first connect / after reload).
    // A long value means the printer was off or out of range — the print
    // queue uses it to tell a printer reboot from a plain link drop.
    this.lastReconnect = null;

    this._ioTail = Promise.resolve();
    this._ioPending = 0;
    this._lastIoAt = 0;
    this._rx = [];
    this._rxWaiters = new Set();

    this._kaTimer = null;
    this._probing = false;
    this._probeFails = 0;
    this._lastProbeAt = 0;

    this._onGattDisconnected = this._onGattDisconnected.bind(this);
    this._onAdvert = this._onAdvert.bind(this);
    this._onNotify = this._onNotify.bind(this);
    this._onVisibility = this._onVisibility.bind(this);
    if (this.doc?.addEventListener) this.doc.addEventListener('visibilitychange', this._onVisibility);

    // Raw I/O for use *inside* exclusive() / the ready hook (lock already held).
    const self = this;
    this._io = {
      write: (bytes, o) => self._writeRaw(bytes, o),
      ask: (bytes, t = 1200) => self._askRaw(bytes, t),
      get connected() { return !!(self._link && !self._link.dead && self.writeChar); },
    };
  }

  // ------------------------------------------------------------------ getters
  get state() { return this._state; }
  get connected() { return this._state === 'connected' && this._gattConnected(); }
  get deviceName() { return this.device?.name || null; }
  get busy() { return this._ioPending > 0; }
  get autoReconnect() { return this._armed; }

  // ------------------------------------------------------------------ config
  setTuning(t = {}) {
    for (const k of ['chunkSize', 'writeDelay', 'connectTimeoutMs', 'discoverTimeoutMs', 'settleMs',
      'chunkTimeoutMs', 'backoffBaseMs', 'backoffCapMs', 'connectAttempts']) {
      if (t[k] != null && Number.isFinite(Number(t[k]))) this[k] = Math.max(0, Number(t[k]));
    }
    if (t.chunkSize != null) this.chunkSize = Math.max(1, this.chunkSize | 0);
    if (t.withResponse != null) this.withResponse = !!t.withResponse;
    if (t.writePath != null) this.writePath = ['uart', 'native'].includes(t.writePath) ? t.writePath : 'auto';
  }

  // probe: async (transport) => void — throw (or time out) = failure.
  // query: Uint8Array — shorthand: probe = ask(query), empty reply = failure;
  //        the reply is emitted as a 'keepalive' {reply} event (e.g. battery).
  // After maxFailures consecutive failures the link is treated as stale:
  // forced gatt.disconnect() → auto-reconnect. Probes only run while
  // connected and idle (no I/O for intervalMs), never during a print.
  setKeepAlive({ intervalMs = 0, probe = null, query = null, timeoutMs, maxFailures } = {}) {
    this.keepAliveIntervalMs = Math.max(0, Number(intervalMs) || 0);
    if (!probe && query) {
      probe = async (t) => {
        const reply = await t.ask(query);
        if (!reply.length) throw new Error('no keep-alive reply');
        t._emit('keepalive', { reply });
      };
    }
    this.keepAliveProbe = probe || null;
    if (timeoutMs != null) this.probeTimeoutMs = timeoutMs;
    if (maxFailures != null) this.maxProbeFailures = Math.max(1, maxFailures | 0);
    this._probeFails = 0;
    if (this._state === 'connected') this._startKeepAlive();
  }

  // Runs on every (re)connect after discovery and BEFORE 'connected' is
  // announced, holding the I/O lock: fn(io) where io = { write, ask }. The
  // print queue uses this to close/finish an interrupted raster block before
  // anything else (a battery poll, say) can reach the printer. If it throws a
  // DISCONNECTED error the connection attempt fails and is retried.
  setReadyHook(fn) { this._readyHook = fn || null; }

  // ------------------------------------------------------------------ devices
  // requestDevice({ acceptAll, namePrefixes, services }) — needs a user gesture.
  // Legacy form requestDevice(acceptAll, { namePrefixes, services }) still works.
  async requestDevice(a = {}, legacyFilter = {}) {
    const o = (a && typeof a === 'object') ? a : { acceptAll: !!a, ...(legacyFilter || {}) };
    if (!this.bluetooth) throw codedError('Web Bluetooth not supported', 'UNSUPPORTED');
    // Full 128-bit lowercase UUID strings everywhere: Chrome also takes 16-bit
    // numbers, but stricter implementations (Bluefy on iOS) may not.
    // 0x180a Device Information: the PeriPage exposes it, and Bluefy rejects
    // getPrimaryServices() outright if any service on the device is undeclared.
    const optionalServices = [canon(UART.service), canon(NATIVE.service), canon(0x180a)];
    // o.byService: match only on advertised service UUIDs (no name filters).
    const namePrefixes = o.byService ? [] : o.namePrefixes?.length ? o.namePrefixes : NAME_PREFIXES;
    const services = (o.byService ? [NATIVE.service, UART.service] : o.services || []).map(canon);
    const filters = [
      ...namePrefixes.map((namePrefix) => ({ namePrefix })),
      ...services.map((s) => ({ services: [s] })),
    ];
    const options = o.acceptAll
      ? { acceptAllDevices: true, optionalServices }
      : { filters, optionalServices };
    let dev;
    try {
      dev = await this.bluetooth.requestDevice(options);
    } catch (e) {
      // NotFound / Security = the user closed the chooser or no gesture: real answers.
      // Anything else (TypeError on the filter shape, odd errors from WebView
      // implementations) -> retry once with the simplest form every implementation takes.
      const name = e?.name || '';
      if (o.acceptAll || name === 'NotFoundError' || name === 'SecurityError' || name === 'NotAllowedError') throw e;
      console.warn(`requestDevice with filters failed (${describeError(e)}); retrying with all devices`);
      dev = await this.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices });
    }
    if (this.device && this.device !== dev) await this._dropDevice();
    this._attachDevice(dev);
    this._rememberDevice(dev);
    try { this.storage?.removeItem(NO_AUTO_KEY); } catch { /* ignore */ }
    return dev;
  }

  // Re-attach to a previously permitted device without the chooser. Prefers
  // the device id remembered from the last successful connection; otherwise
  // a unique name match; otherwise the only permitted device. Does NOT connect
  // — call connect() next (no gesture needed). Returns true if a device is set.
  async restore({ namePrefixes } = {}) {
    if (!this.bluetooth?.getDevices) return false;
    try { if (this.storage?.getItem(NO_AUTO_KEY) === '1') return false; } catch { /* ignore */ }
    let known = [];
    try { known = await this.bluetooth.getDevices(); } catch { return false; }
    if (!known.length) return false;
    let id = null;
    try { id = this.storage?.getItem(LAST_DEVICE_KEY) ?? null; } catch { /* ignore */ }
    let dev = id ? known.find((d) => d.id === id) : null;
    if (!dev) {
      const prefixes = namePrefixes || this.namePrefixes;
      const matches = known.filter((d) => d.name && prefixes.some((p) => d.name.startsWith(p)));
      dev = matches.length === 1 ? matches[0] : known.length === 1 ? known[0] : matches[0] || null;
    }
    if (!dev) return false;
    if (this.device === dev) return true;
    if (this.device) await this._dropDevice();
    this._attachDevice(dev);
    return true;
  }
  tryReuseDevice() { return this.restore(); } // legacy name

  // Forget the selected device entirely (e.g. user switched printer type).
  async forgetDevice() {
    const dev = this.device;
    await this.disconnect();
    try { await dev?.forget?.(); } catch { /* not supported everywhere */ }
    await this._dropDevice();
    try { this.storage?.removeItem(LAST_DEVICE_KEY); this.storage?.setItem(NO_AUTO_KEY, '1'); } catch { /* ignore */ }
  }

  // ------------------------------------------------------------------ connect
  // Connect to the selected device and arm auto-reconnect. Rejects if the
  // first attempts fail, but STAYS ARMED: it keeps retrying in the background
  // ('reconnecting') until it succeeds or disconnect() is called — so a
  // printer switched on late is picked up without another tap.
  async connect() {
    if (!this.device) throw codedError('No device selected — call requestDevice() or restore() first.', 'NO_DEVICE');
    try { this.storage?.removeItem(NO_AUTO_KEY); } catch { /* ignore */ }
    this._armed = true;
    if (this.connected) return this.path;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    let lastErr;
    for (let i = 0; i < Math.max(1, this.connectAttempts); i++) {
      try {
        await this._connectShared(i === 0 && this._state !== 'reconnecting' ? 'connecting' : 'reconnecting');
        return this.path;
      } catch (e) {
        lastErr = e;
        if (!this._armed) break;
      }
    }
    if (this._armed && !this.connected) this._scheduleReconnect();
    throw lastErr;
  }

  // User-initiated: disarms auto-reconnect until connect() is called again.
  // { stayOff: true } also keeps it off across app launches.
  async disconnect({ stayOff = false } = {}) {
    if (stayOff) { try { this.storage?.setItem(NO_AUTO_KEY, '1'); } catch { /* ignore */ } }
    this._armed = false;
    this._attempt = 0;
    this._lostAt = null; // a user disconnect isn't an outage we can measure
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this._stopAds();
    const was = this._state === 'connected';
    this._link?.kill('user');
    this._teardownGatt();
    this._stopKeepAlive();
    try { if (this.device?.gatt?.connected) this.device.gatt.disconnect(); } catch { /* ignore */ }
    this._setState(this.bluetooth ? 'idle' : 'unsupported');
    if (was) this._emit('disconnected', { reason: 'user' });
  }

  // Tear everything down (tests / page teardown).
  dispose() {
    this.disconnect();
    this._detachDevice(this.device);
    if (this.doc?.removeEventListener) this.doc.removeEventListener('visibilitychange', this._onVisibility);
  }

  // ------------------------------------------------------------------ I/O
  // Send raw bytes, chunked/paced for BLE. Resolves after every chunk was
  // acknowledged (with-response) or its promise resolved (without-response).
  // Rejects with err.code='DISCONNECTED' on a drop, err.code='ABORTED' on
  // signal abort; err.sentBytes = bytes confirmed delivered before that.
  // opts: { onProgress(sent, total), signal }. Legacy: write(bytes, onProgress).
  write(bytes, opts = {}) {
    if (typeof opts === 'function') opts = { onProgress: opts };
    return this._lock(() => this._writeRaw(bytes, opts));
  }

  // Send a query and collect the notify reply (first packet + 120 ms quiet,
  // or timeoutMs). Returns Uint8Array (empty if no reply). Serialised with
  // write(). Rejects with DISCONNECTED if the link drops meanwhile.
  ask(bytes, timeoutMs = 1200) {
    return this._lock(() => this._askRaw(bytes, timeoutMs));
  }

  // Hold the I/O lock for a whole sequence: fn({ write, ask }). Nothing else
  // (keep-alive, battery polls) can touch the printer until fn settles. The
  // print queue runs each job inside one exclusive().
  exclusive(fn) { return this._lock(() => fn(this._io)); }

  clearRx() { this._rx = []; }

  // ================================================================ internals
  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  _setState(state, extra = {}) {
    const changed = state !== this._state;
    this._state = state;
    if (changed || extra.attempt != null) {
      this._emit('state', { state, name: this.deviceName, ...extra });
    }
  }

  _gattConnected() { return !!this.device?.gatt?.connected; }

  _lock(fn) {
    this._ioPending++;
    const run = this._ioTail.then(async () => {
      try { return await fn(); } finally {
        this._ioPending--;
        this._lastIoAt = Date.now();
      }
    });
    this._ioTail = run.catch(() => {});
    return run;
  }

  _attachDevice(dev) {
    if (this.device && this.device !== dev) this._detachDevice(this.device);
    if (this.device !== dev) this.maxChunk = Infinity;
    this.device = dev;
    // remove-then-add: never stack duplicate listeners across restores
    dev.removeEventListener('gattserverdisconnected', this._onGattDisconnected);
    dev.addEventListener('gattserverdisconnected', this._onGattDisconnected);
    dev.removeEventListener('advertisementreceived', this._onAdvert);
    dev.addEventListener('advertisementreceived', this._onAdvert);
  }

  _detachDevice(dev) {
    if (!dev) return;
    dev.removeEventListener('gattserverdisconnected', this._onGattDisconnected);
    dev.removeEventListener('advertisementreceived', this._onAdvert);
  }

  async _dropDevice() {
    if (!this.device) return;
    await this.disconnect();
    this._detachDevice(this.device);
    this.device = null;
  }

  _rememberDevice(dev) {
    try { if (dev?.id) this.storage?.setItem(LAST_DEVICE_KEY, dev.id); } catch { /* ignore */ }
  }

  _connectShared(kind) {
    if (!this._connecting) {
      this._connecting = this._connectOnce(kind).finally(() => { this._connecting = null; });
    }
    return this._connecting;
  }

  // Race a promise against link death and an optional timeout.
  _raceLink(link, p, timeoutMs, what = 'operation') {
    return new Promise((resolve, reject) => {
      let done = false;
      let t = null;
      const finish = (fn, v) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        link.waiters.delete(onLost);
        fn(v);
      };
      const onLost = (reason) => finish(reject, codedError('link lost', 'LINK_LOST', { reason }));
      if (link.dead) { onLost(link.reason); return; }
      link.waiters.add(onLost);
      if (timeoutMs) t = setTimeout(() => finish(reject, codedError(`${what} timed out`, 'TIMEOUT')), timeoutMs);
      Promise.resolve(p).then((v) => finish(resolve, v), (e) => finish(reject, e));
    });
  }

  async _connectOnce(kind = 'connecting') {
    const dev = this.device;
    if (!dev) throw codedError('No device selected', 'NO_DEVICE');
    this._link?.kill('reconnect');
    this._teardownGatt();
    const link = this._link = makeLink();
    const attemptStart = Date.now();
    if (this._state !== 'connected') this._setState(kind, kind === 'reconnecting' ? { attempt: this._attempt } : {});
    try {
      let server;
      const step = (name, extra = '') => this._emit('connectstep', { step: name, ms: Date.now() - attemptStart, extra });
      this._step = step;
      step('gatt.connect');
      try {
        server = await this._raceLink(link, dev.gatt.connect(), this.connectTimeoutMs, 'gatt.connect()');
        step('gatt.connect ok');
      } catch (e) {
        step('gatt.connect FAILED', describeError(e));
        // Android sometimes never settles connect(): drop the half-open
        // attempt so the next try starts clean.
        try { dev.gatt.disconnect(); } catch { /* ignore */ }
        throw e;
      }
      if (!this._armed) throw codedError('connect cancelled', 'CANCELLED');
      this.lastReconnect = {
        unreachableMs: this._lostAt != null ? Math.max(0, attemptStart - this._lostAt) : null,
        at: Date.now(),
      };
      if (this.settleMs) await sleep(this.settleMs);
      if (link.dead || !dev.gatt.connected) throw disconnectedError(0, link.reason || 'dropped during settle');
      this.server = server;
      // Fresh discovery every time: handles from a previous connection are invalid.
      try {
        await this._raceLink(link, this._discover(server), this.discoverTimeoutMs, 'GATT discovery');
      } catch (e) { step('discovery FAILED', describeError(e)); throw e; }
      this._rxLogBudget = 40;
      step('discovery ok', `write ${this.path}, ${this.notifyChars.length} notify; tuning: path pref ${this.writePath || 'auto'}, chunk ${Math.min(this.chunkSize, this.maxChunk)}, delay ${this.writeDelay} ms, ${this.withResponse ? 'with' : 'without'} response`);
      if (link.dead) throw disconnectedError(0, link.reason);
      if (this._readyHook) {
        try {
          const hex = (b) => [...(b || [])].slice(0, 6).map((x) => x.toString(16).padStart(2, '0')).join('');
          const io = {
            write: async (bytes, o) => { step('hook write', `${bytes?.length}B ${hex(bytes)}`); return this._io.write(bytes, o); },
            ask: async (bytes, t) => {
              step('hook ask', hex(bytes));
              const r = await this._io.ask(bytes, t);
              step('hook reply', r ? `${r.length}B ${hex(r)}` : 'none');
              return r;
            },
            get connected() { return this._parent.connected; },
            _parent: this._io,
          };
          await this._lock(() => this._readyHook(io));
          step('ready hook ok');
        } catch (e) {
          step('ready hook FAILED', describeError(e));
          if (e?.code === 'DISCONNECTED' || link.dead) throw e;
          console.warn('[ble] ready hook failed', e);
        }
      }
      if (link.dead || !dev.gatt.connected) throw disconnectedError(0, link.reason || 'dropped');
      if (!this._armed) throw codedError('connect cancelled', 'CANCELLED');
    } catch (e) {
      if (this._link === link) {
        link.kill('connect-failed');
        this._teardownGatt();
        try { if (dev.gatt.connected) dev.gatt.disconnect(); } catch { /* ignore */ }
      }
      throw e;
    }
    this._attempt = 0;
    this._lostAt = null;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this._stopAds();
    this._rememberDevice(dev);
    const unreachableMs = this.lastReconnect?.unreachableMs ?? null;
    this._setState('connected', { name: dev.name, path: this.path });
    this._emit('connected', { name: dev.name, path: this.path, notify: this.notifyChars.length, unreachableMs });
    this._startKeepAlive();
    return this.path;
  }

  async _discover(server) {
    const step = this._step || (() => {});
    let services = [];
    try { services = await server.getPrimaryServices(); } catch (e) { step('getPrimaryServices() failed', describeError(e)); }
    if (!services.length) {
      for (const uuid of [UART.service, NATIVE.service]) {
        try { services.push(await server.getPrimaryService(canon(uuid))); } catch (e) { step(`getPrimaryService ${canon(uuid).slice(4, 8)} failed`, describeError(e)); }
      }
    }
    step('services', services.map((s) => canon(s.uuid).slice(0, 8)).join(' '));
    const writers = [];
    const notifiers = [];
    for (const svc of services) {
      let chars = [];
      try { chars = await svc.getCharacteristics(); } catch (e) { step(`chars of ${canon(svc.uuid).slice(0, 8)} failed`, describeError(e)); continue; }
      step(`chars ${canon(svc.uuid).slice(0, 8)}`, chars.map((c) => {
        const q = propsOf(c);
        const f = ['read', 'write', 'writeWithoutResponse', 'notify', 'indicate', 'authenticatedSignedWrites']
          .filter((k) => q[k]).map((k) => ({ read: 'R', write: 'W', writeWithoutResponse: 'w', notify: 'N', indicate: 'I', authenticatedSignedWrites: 'S' })[k]).join('');
        const u = canon(c.uuid);
        const short = u.endsWith('-0000-1000-8000-00805f9b34fb') ? u.slice(4, 8) : `${u.slice(0, 8)}:${u.slice(9, 13)}`;
        return `${short}[${f}${q.inferred ? '?' : ''}]`;
      }).join(' '));
      for (const ch of chars) {
        const p = propsOf(ch);
        if (p.write || p.writeWithoutResponse) writers.push(ch);
        if (p.notify || p.indicate) {
          try {
            ch.removeEventListener('characteristicvaluechanged', this._onNotify);
            await ch.startNotifications();
            ch.addEventListener('characteristicvaluechanged', this._onNotify);
            notifiers.push(ch);
          } catch (e) { step(`notify ${canon(ch.uuid).slice(0, 8)} failed`, describeError(e)); }
        }
      }
    }
    const byUuid = (u) => writers.find((c) => canon(c.uuid) === canon(u));
    const w = (this.writePath === 'native' ? byUuid(NATIVE.write) || byUuid(UART.write)
      : byUuid(UART.write) || byUuid(NATIVE.write)) || writers[0] || null;
    if (!w) {
      for (const ch of notifiers) ch.removeEventListener('characteristicvaluechanged', this._onNotify);
      throw codedError('Connected, but no writable characteristic was found.', 'NO_WRITE_CHAR');
    }
    this.writeChar = w;
    this.notifyChars = notifiers;
    this.path = canon(w.uuid) === canon(UART.write) ? 'uart'
      : canon(w.uuid) === canon(NATIVE.write) ? 'native' : 'other';
  }

  _teardownGatt() {
    for (const ch of this.notifyChars) {
      try { ch.removeEventListener('characteristicvaluechanged', this._onNotify); } catch { /* ignore */ }
    }
    this.notifyChars = [];
    this.writeChar = null;
    this.server = null;
  }

  _onGattDisconnected() {
    // The event is async: one caused by our own gatt.disconnect() (stale link,
    // failed attempt) can arrive after a NEW connection is already up. A real
    // drop always has gatt.connected === false, so ignore it otherwise. Also
    // ignore it while a fresh gatt.connect() is still pending (that promise
    // settles on its own).
    if (this._gattConnected()) return;
    if (this._connecting && !this.server) return;
    const link = this._link;
    const wasConnected = this._state === 'connected';
    if (link && !link.dead) link.kill('gattserverdisconnected');
    if (wasConnected) this._afterLinkLoss('gattserverdisconnected');
  }

  // The link is unusable (probe failures, write timeout, GATT gone) but the
  // browser may not have noticed: force it down, then reconnect.
  _markStale(reason) {
    const wasConnected = this._state === 'connected';
    this._link?.kill(reason);
    if (wasConnected) this._afterLinkLoss(reason); // sets state first...
    try { if (this.device?.gatt?.connected) this.device.gatt.disconnect(); } catch { /* ignore */ }
  }

  _afterLinkLoss(reason) {
    if (this._lostAt == null) this._lostAt = Date.now();
    this._teardownGatt();
    this._stopKeepAlive();
    if (this._armed && this.device) {
      this._attempt = 0;
      this._scheduleReconnect();
    } else {
      this._setState(this.bluetooth ? 'idle' : 'unsupported');
    }
    this._emit('disconnected', { reason });
  }

  _scheduleReconnect(delayOverride) {
    if (!this._armed || !this.device) { this._setState(this.bluetooth ? 'idle' : 'unsupported'); return; }
    if (this._reconnectTimer || this._connecting) return;
    this._attempt++;
    const base = Math.min(this.backoffCapMs, this.backoffBaseMs * 2 ** Math.min(this._attempt - 1, 16));
    const delay = delayOverride ?? Math.round(base * (0.7 + Math.random() * 0.6));
    this._setState('reconnecting', { attempt: this._attempt });
    this._watchAds();
    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      if (!this._armed || this.connected) return;
      try {
        await this._connectShared('reconnecting');
      } catch (error) {
        this._emit('connectfailed', { error, attempt: this._attempt });
        if (this._armed && !this.connected) this._scheduleReconnect();
      }
    }, delay);
  }

  // Retry right now (tab became visible / printer advertised).
  _kickReconnect() {
    if (!this._armed || !this.device || this.connected || this._connecting) return;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this._attempt = 0;
    this._scheduleReconnect(0);
  }

  _watchAds() {
    const d = this.device;
    if (!d?.watchAdvertisements || this._adsCtl) return;
    const ctl = this._adsCtl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    try {
      Promise.resolve(d.watchAdvertisements(ctl ? { signal: ctl.signal } : undefined))
        .catch(() => { if (this._adsCtl === ctl) this._adsCtl = null; });
    } catch { this._adsCtl = null; }
  }

  _stopAds() {
    try { this._adsCtl?.abort(); } catch { /* ignore */ }
    try { if (this.device?.watchingAdvertisements && this.device.unwatchAdvertisements) this.device.unwatchAdvertisements(); } catch { /* ignore */ }
    this._adsCtl = null;
  }

  _onAdvert() { this._kickReconnect(); }

  _onVisibility() {
    if (this.doc?.visibilityState !== 'visible') return;
    if (this._state === 'connected') {
      // Coming back from the background is when links are most often silently
      // dead: verify now instead of waiting for the next keep-alive tick.
      if (!this._gattConnected()) this._markStale('gatt-check');
      else this._probeNow();
    } else {
      this._kickReconnect();
    }
  }

  _onNotify(e) {
    const v = e.target.value;
    const bytes = new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
    this._rx.push(bytes);
    if ((this._rxLogBudget ?? 40) > 0) {
      this._rxLogBudget = (this._rxLogBudget ?? 40) - 1;
      const id = canon(e.target.uuid).slice(4, 8);
      const hx = Array.from(bytes.subarray(0, 16), (x) => x.toString(16).padStart(2, '0')).join('');
      this._emit('iolog', { msg: `rx ${id} ${bytes.length} B: ${hx}${bytes.length > 16 ? '…' : ''}` });
    }
    for (const w of [...this._rxWaiters]) w();
    this._emit('rx', { bytes });
  }

  _writeChunk(ch, chunk, forceResponse) {
    const p = propsOf(ch);
    const useResponse = forceResponse ?? (this.withResponse || !p.writeWithoutResponse);
    if (useResponse && ch.writeValueWithResponse) { this._lastWriteMethod = 'withResponse'; return ch.writeValueWithResponse(chunk); }
    if (!useResponse && ch.writeValueWithoutResponse) { this._lastWriteMethod = 'withoutResponse'; return ch.writeValueWithoutResponse(chunk); }
    if (ch.writeValueWithResponse && p.write) { this._lastWriteMethod = 'withResponse(fallback)'; return ch.writeValueWithResponse(chunk); }
    this._lastWriteMethod = 'writeValue(legacy)';
    return ch.writeValue(chunk);
  }

  // opts.withResponse (optional) overrides the tuning for this write only —
  // e.g. the queue forces acknowledged writes while recovering a stripe.
  async _writeRaw(bytes, { onProgress, signal, withResponse } = {}) {
    const link = this._link;
    const ch = this.writeChar;
    if (!link || link.dead || !ch) throw disconnectedError(0, 'not connected');
    const total = bytes.length;
    const t0 = Date.now();
    let chunks = 0;
    let off = 0;
    while (off < total) {
      if (signal?.aborted) throw abortError(off);
      if (link.dead) throw disconnectedError(off, link.reason);
      const size = Math.max(1, Math.min(this.chunkSize | 0, this.maxChunk));
      const chunk = bytes.subarray(off, Math.min(off + size, total));
      let sent = false;
      for (let attempt = 1; ; attempt++) {
        try {
          await this._raceLink(link, this._writeChunk(ch, chunk, withResponse), this.chunkTimeoutMs, 'BLE write');
          sent = true;
          break;
        } catch (e) {
          if (e.code === 'LINK_LOST') throw disconnectedError(off, e.reason);
          if (e.code === 'TIMEOUT') {
            this._markStale('write-timeout');
            throw disconnectedError(off, 'write-timeout');
          }
          // Chunk too long for the link ("Invalid Attribute Value Length",
          // thrown by with- and without-response writes alike): cap at the
          // MTU-safe 20 bytes for this device and re-slice from here. Can fire
          // at most once per device (afterwards size <= 20 and this branch is
          // skipped; a repeat error goes through the bounded retry below).
          if (/length|attribute/i.test(e.message || '') && size > 20) {
            this.maxChunk = 20;
            this.chunkSize = Math.min(this.chunkSize, 20);
            this._emit('mtu', { maxChunk: 20 });
            break;
          }
          if (link.dead || !this._gattConnected()) {
            this._markStale('gatt-gone');
            throw disconnectedError(off, 'gatt-gone');
          }
          if (attempt >= 5) {
            // Bluefy can reject with a bare number; properties can't be set on it.
            const err = e !== null && typeof e === 'object' ? e : codedError(`write failed: ${describeError(e)}`, 'WRITE_FAILED');
            try { err.sentBytes = off; } catch { /* frozen */ }
            throw err;
          }
          await sleep(50 * attempt); // transient GATT error: let the OS queue drain
        }
      }
      if (!sent) continue; // re-slice the same offset with the reduced chunk size
      off += chunk.length;
      this._lastIoAt = Date.now();
      if (onProgress) { try { onProgress(off, total); } catch (e) { console.warn('[ble] onProgress threw', e); } }
      chunks++;
      if (this.writeDelay) {
        // Unacknowledged writes: deadline pacing (chunk n no earlier than
        // t0 + n x delay) like the official PeriPage iOS app, so time spent in
        // the write call doesn't slow the stream below the firmware's rate.
        // Acknowledged writes keep the proven fixed gap (Android default).
        const unacked = this._lastWriteMethod === 'withoutResponse';
        const wait = unacked ? t0 + chunks * this.writeDelay - Date.now() : this.writeDelay;
        if (wait > 0) await sleep(wait);
      }
    }
    if (total >= 200) {
      const ms = Date.now() - t0;
      const id = canon(ch.uuid).slice(4, 8);
      const head = Array.from(bytes.subarray(0, 12), (x) => x.toString(16).padStart(2, '0')).join('');
      this._emit('iolog', { msg: `wrote ${total} B to ${id} in ${chunks} chunks, ${ms} ms (${ms ? Math.round(total / ms) : '∞'} KB/s) via ${this._lastWriteMethod}, starts ${head}` });
    }
    return total;
  }

  async _askRaw(bytes, timeoutMs = 1200) {
    this._rx = [];
    await this._writeRaw(bytes);
    const link = this._link;
    await new Promise((resolve, reject) => {
      let quiet = null;
      const cleanup = () => {
        clearTimeout(overall);
        clearTimeout(quiet);
        this._rxWaiters.delete(onRx);
        link.waiters.delete(onLost);
      };
      const finish = () => { cleanup(); resolve(); };
      const onRx = () => { clearTimeout(quiet); quiet = setTimeout(finish, 120); }; // trailing packets
      const onLost = (reason) => { cleanup(); reject(disconnectedError(bytes.length, reason)); };
      const overall = setTimeout(finish, timeoutMs);
      if (link.dead) { onLost(link.reason); return; }
      link.waiters.add(onLost);
      this._rxWaiters.add(onRx);
      if (this._rx.length) onRx();
    });
    const total = this._rx.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of this._rx) { out.set(c, o); o += c.length; }
    this._rx = [];
    return out;
  }

  // ---------------------------------------------------------------- keep-alive
  _startKeepAlive() {
    this._stopKeepAlive();
    this._probeFails = 0;
    this._lastProbeAt = Date.now();
    this._kaTimer = setInterval(() => this._keepAliveTick(), 1000);
    this._kaTimer?.unref?.(); // Node: don't keep the process alive
  }

  _stopKeepAlive() {
    clearInterval(this._kaTimer);
    this._kaTimer = null;
  }

  _keepAliveTick() {
    if (this._state !== 'connected') return;
    // Cheap truthfulness check that works for every printer type.
    if (!this._gattConnected()) { this._markStale('gatt-check'); return; }
    if (!this.keepAliveProbe || !this.keepAliveIntervalMs) return;
    if (this._ioPending > 0 || this._probing) return;
    const due = this._probeFails ? this.probeRetryMs : this.keepAliveIntervalMs;
    if (Date.now() - Math.max(this._lastIoAt, this._lastProbeAt) < due) return;
    this._probeNow();
  }

  async _probeNow() {
    if (!this.keepAliveProbe || this._probing || this._state !== 'connected' || this._ioPending > 0) return;
    this._probing = true;
    this._lastProbeAt = Date.now();
    const link = this._link;
    try {
      await withTimeout(Promise.resolve().then(() => this.keepAliveProbe(this)), this.probeTimeoutMs, 'keep-alive probe');
      this._probeFails = 0;
    } catch (e) {
      if (this._state !== 'connected' || this._link !== link) return; // already handled
      this._probeFails++;
      if (this._probeFails >= this.maxProbeFailures) {
        this._probeFails = 0;
        this._markStale('keepalive');
      }
    } finally {
      this._probing = false;
      this._lastProbeAt = Date.now();
    }
  }
}

// Backward-compatible name used by the v1 app.
export { BleTransport as WebBluetoothTransport };

export const isWebBluetoothSupported = () =>
  typeof navigator !== 'undefined' && !!navigator.bluetooth;
