// PeriPrint relay client — talks to the Cloudflare relay (worker/index.js) so a
// remote phone (Android or iPhone Safari — no Web Bluetooth needed) can send a
// prediction to the phone that is paired with the printer.
//
// Pure ES module. Browser-only APIs (window/document/localStorage/location) are
// feature-detected so the module also imports in Node (tests inject a fake
// WebSocket and a memory store).
//
// Reliability model
//  - Sender: every job goes into a persisted OUTBOX first, and stays there until
//    the server says it is durably queued ('queued') or finished ('ack' final).
//    The outbox is re-sent after every (re)connect; the server is idempotent by
//    job id, so re-sends never print twice.
//  - Printer: the server re-delivers every unfinished job on each (re)connect.
//    The client remembers the last ~200 job ids and the last status it acked for
//    each; a duplicate delivery is NOT re-emitted, its last ack is re-sent instead
//    (this is also what heals acks lost on a dying socket).
//  - Links: auto-reconnect with jittered backoff; immediate reconnect on
//    'online'; on 'visibilitychange'→visible / 'pageshow' an open socket is probed
//    (ping, short timeout) and a closed one reconnects at once. A heartbeat ping
//    every 15 s; no traffic for 35 s => socket declared dead and replaced (mobile
//    networks kill sockets silently).

export const PING = '{"type":"ping"}';
const ROOM_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{8,128}$/;
const ROLES = ['printer', 'sender'];
const ACK_STATUSES = ['received', 'printing', 'printed', 'failed'];
const FINAL = new Set(['printed', 'failed']);
const KEY = 'periprint.relay.v1';

const CLOSE_BAD_SECRET = 4001;
const CLOSE_BAD_HELLO = 4002;

// ---------------------------------------------------------------------------
// Helpers: codes & pairing links
// ---------------------------------------------------------------------------

function randomString(len, alphabet) {
  const out = [];
  const max = 256 - (256 % alphabet.length); // rejection sampling => unbiased
  const buf = new Uint8Array(len * 2);
  while (out.length < len) {
    globalThis.crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < max) out.push(alphabet[b % alphabet.length]);
      if (out.length === len) break;
    }
  }
  return out.join('');
}

/** Room code: easy to read aloud / type (no 0/o/1/l/i). 10 chars ≈ 49 bits. */
export function makeRoomCode(len = 10) {
  return randomString(Math.max(8, len), 'abcdefghjkmnpqrstuvwxyz23456789');
}

/** Room secret: 20 chars of [A-Za-z0-9] ≈ 119 bits. Never contains '.'. */
export function makeSecret(len = 20) {
  return randomString(Math.max(8, len), 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789');
}

function defaultBase() {
  const loc = globalThis.location;
  if (!loc || !loc.origin || loc.origin === 'null') return '';
  return loc.origin + (loc.pathname || '/');
}

/**
 * Pairing link, e.g. https://periprint.example/#relay=k3m9x2p7qa.Zt8...&role=sender
 * `role` is the role the SCANNING phone should take (default: omitted => sender).
 */
export function makePairingLink({ room, secret, role, baseUrl } = {}) {
  if (!ROOM_RE.test(room || '')) throw new Error('bad room');
  if (!SECRET_RE.test(secret || '')) throw new Error('bad secret');
  const base = (baseUrl ?? defaultBase()).split('#')[0];
  let link = `${base}#relay=${room}.${secret}`;
  if (role) {
    if (!ROLES.includes(role)) throw new Error('bad role');
    link += `&role=${role}`;
  }
  return link;
}

/**
 * Parse a pairing link (full URL, a bare "#relay=..." hash, or "room.secret").
 * Returns { room, secret, role } (role defaults to 'sender') or null.
 */
export function parsePairingLink(input) {
  if (input == null) return null;
  let s = String(input).trim();
  const hashAt = s.indexOf('#');
  if (hashAt >= 0) s = s.slice(hashAt + 1);
  let value, role = null;
  if (/(^|&)relay=/.test(s)) {
    const p = new URLSearchParams(s);
    value = p.get('relay');
    role = p.get('role');
  } else if (!s.includes('/') && !s.includes('=')) {
    value = s;
  } else {
    return null;
  }
  if (!value) return null;
  const dot = value.indexOf('.');
  if (dot < 0) return null;
  const room = value.slice(0, dot);
  const secret = value.slice(dot + 1);
  if (!ROOM_RE.test(room) || !SECRET_RE.test(secret)) return null;
  return { room, secret, role: ROLES.includes(role) ? role : 'sender' };
}

/** ws(s)://host/relay/<room>?role=<role> from an http(s) or ws(s) base URL. */
export function relayWsUrl(baseUrl, room, role) {
  const base = baseUrl || globalThis.location?.origin;
  if (!base) throw new Error('baseUrl required outside a browser');
  const u = new URL(base);
  if (u.protocol === 'https:') u.protocol = 'wss:';
  else if (u.protocol === 'http:') u.protocol = 'ws:';
  u.pathname = `/relay/${encodeURIComponent(room)}`;
  u.search = `?role=${encodeURIComponent(role)}`;
  u.hash = '';
  return u.toString();
}

/** True if the relay endpoint answers at baseUrl (e.g. false on `npm run serve`). */
export async function relayAvailable(baseUrl, { timeoutMs = 4000 } = {}) {
  try {
    const base = baseUrl || globalThis.location?.origin;
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    const res = await fetch(new URL('/relay/ping', base), { cache: 'no-store', signal: ctl?.signal });
    if (t) clearTimeout(t);
    return res.ok && (await res.text()).trim() === 'ok';
  } catch {
    return false;
  }
}

function makeId() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID().replace(/-/g, '');
  return randomString(24, 'abcdefghijklmnopqrstuvwxyz0123456789');
}

// ---------------------------------------------------------------------------
// Storage: anything with get(key)/set(key, value) (sync or async, JSON values).
// Default: localStorage, falling back to memory.
// ---------------------------------------------------------------------------

export function memoryStore() {
  const m = new Map();
  return {
    get: (k) => (m.has(k) ? JSON.parse(m.get(k)) : undefined),
    set: (k, v) => { m.set(k, JSON.stringify(v)); },
    _map: m,
  };
}

function localStore() {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return null;
    const t = `${KEY}.__probe`;
    ls.setItem(t, '1');
    ls.removeItem(t);
    return {
      get: (k) => { const v = ls.getItem(k); return v == null ? undefined : JSON.parse(v); },
      set: (k, v) => { ls.setItem(k, JSON.stringify(v)); },
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// RelayClient
// ---------------------------------------------------------------------------

export class RelayClient extends EventTarget {
  /**
   * @param {object} o
   * @param {string} [o.baseUrl]   site origin (http/https/ws/wss); default location.origin
   * @param {object} [o.store]     {get,set} persistence; default localStorage → memory
   * @param {Function} [o.WebSocket] WebSocket constructor; default globalThis.WebSocket
   * @param {EventTarget} [o.win]  receives 'online'/'pageshow'; default window
   * @param {EventTarget} [o.doc]  receives 'visibilitychange'; default document
   */
  constructor({
    baseUrl, store, WebSocket: WS, win, doc,
    heartbeatMs = 15000, heartbeatTimeoutMs = 35000, probeTimeoutMs = 4000,
    backoffMinMs = 500, backoffMaxMs = 5000, joinTimeoutMs = 8000,
    seenMax = 200, outboxMax = 30, autoReceived = true,
  } = {}) {
    super();
    this.baseUrl = baseUrl || globalThis.location?.origin || '';
    this._store = store || localStore() || memoryStore();
    this._WS = WS || globalThis.WebSocket;
    this._win = win !== undefined ? win : (typeof window !== 'undefined' ? window : null);
    this._doc = doc !== undefined ? doc : (typeof document !== 'undefined' ? document : null);
    Object.assign(this, { heartbeatMs, heartbeatTimeoutMs, probeTimeoutMs, backoffMinMs, backoffMaxMs, joinTimeoutMs, seenMax, outboxMax, autoReceived });

    this.clientId = makeId().slice(0, 24); // per instance: lets the server drop our own half-dead socket
    this._state = 'offline';
    this._peers = { printer: false, printers: 0, sender: 0 };
    this._ws = null;
    this._joined = false;
    this._attempt = 0;
    this._outbox = [];
    this._seen = new Map();      // printer: id -> last acked status (null = emitted, not acked yet)
    this._sessionIds = new Set(); // printer: ids emitted during this page session
    this._lastSeen = 0;          // sender: newest final-ack timestamp seen
    this._timers = {};
    this._onOnline = () => this.reconnectNow('online');
    this._onVisible = () => {
      if (this._doc && this._doc.visibilityState === 'hidden') return;
      this.checkNow('visible');
    };
  }

  get state() { return this._state; }
  get peers() { return { ...this._peers }; }
  get room() { return this._room; }
  get role() { return this._role; }
  get outbox() { return this._outbox.map((j) => ({ id: j.id, content: j.content, sentAt: j.sentAt })); }

  // ---- public API ----------------------------------------------------------

  /** Join a room. Resolves on first 'welcome', or after joinTimeoutMs with
   *  {online:false} (keeps retrying in the background). Rejects on bad secret. */
  async join({ room, secret, role }) {
    if (!ROOM_RE.test(room || '')) throw new Error('bad room');
    if (!SECRET_RE.test(secret || '')) throw new Error('bad secret');
    if (!ROLES.includes(role)) throw new Error('bad role');
    if (!this._WS) throw new Error('WebSocket unavailable');
    if (this._joined) this.leave();
    this._room = room; this._secret = secret; this._role = role;
    this._joined = true;
    this._fatal = null;
    this._attempt = 0;
    await this._load();
    if (!this._joined || this._room !== room) return { online: false };
    this._win?.addEventListener?.('online', this._onOnline);
    this._win?.addEventListener?.('pageshow', this._onVisible);
    this._doc?.addEventListener?.('visibilitychange', this._onVisible);

    const result = new Promise((resolve, reject) => {
      this._joinWaiter = { resolve, reject };
      this._timer('join', this.joinTimeoutMs, () => {
        const w = this._joinWaiter; this._joinWaiter = null;
        w?.resolve({ online: false, peers: this.peers });
      });
    });
    this._connect();
    return result;
  }

  /** Sender: queue content ({kind:'text',text} | {kind:'image',png:dataURL}). Returns job id. */
  async send(content) {
    if (!this._joined || this._role !== 'sender') throw new Error('join as sender first');
    if (!content || typeof content !== 'object' || typeof content.kind !== 'string') throw new Error('bad content');
    if (this._outbox.length >= this.outboxMax) throw new Error('outbox full');
    const job = { id: makeId(), content, sentAt: Date.now() };
    this._outbox.push(job);
    await this._saveOutbox();
    this._emitOutbox();
    this._emit('ack', { id: job.id, status: 'pending' });
    this._sendJob(job);
    return job.id;
  }

  /** Printer: report progress for a job. status: received|printing|printed|failed. */
  async ack(id, status, reason) {
    if (!this._joined || this._role !== 'printer') throw new Error('join as printer first');
    if (!ACK_STATUSES.includes(status)) throw new Error('bad status');
    this._remember(id, status, reason);
    await this._saveSeen();
    this._sendAck(id, status, reason);
  }

  /** Stop: close the socket and stop reconnecting. The outbox stays persisted. */
  leave() {
    this._joined = false;
    this._win?.removeEventListener?.('online', this._onOnline);
    this._win?.removeEventListener?.('pageshow', this._onVisible);
    this._doc?.removeEventListener?.('visibilitychange', this._onVisible);
    for (const k of Object.keys(this._timers)) this._clear(k);
    const ws = this._ws; this._ws = null;
    if (ws) { this._detach(ws); try { ws.close(1000, 'leave'); } catch {} }
    if (this._joinWaiter) { this._joinWaiter.resolve({ online: false, peers: this.peers }); this._joinWaiter = null; }
    this._setState('offline');
  }

  /** Drop all unsent jobs (sender). */
  async clearOutbox() {
    this._outbox = [];
    await this._saveOutbox();
    this._emitOutbox();
  }

  /** Force a fresh connection now (resets backoff). */
  reconnectNow(why = 'manual') {
    if (!this._joined || this._fatal) return;
    this._attempt = 0;
    this._drop(why);
    this._connect();
  }

  /** Verify the link: probe an open socket, reconnect a closed one at once. */
  checkNow(why = 'check') {
    if (!this._joined || this._fatal) return;
    const ws = this._ws;
    if (ws && ws.readyState === 1 && this._state === 'online') {
      this._rawSend(PING);
      this._timer('dead', this.probeTimeoutMs, () => this._dead(`probe:${why}`));
    } else if (!ws || ws.readyState > 1) {
      this.reconnectNow(why);
    }
  }

  // ---- connection ----------------------------------------------------------

  _connect() {
    if (!this._joined || this._fatal) return;
    this._clear('reconnect');
    if (this._ws) return;
    this._setState('connecting');
    let ws;
    try {
      ws = new this._WS(relayWsUrl(this.baseUrl, this._room, this._role));
    } catch (e) {
      this._scheduleReconnect();
      return;
    }
    this._ws = ws;
    // A socket that never opens (captive portal, dead radio) counts as dead too.
    this._timer('dead', this.heartbeatTimeoutMs, () => this._dead('connect-timeout'));
    ws.onopen = () => {
      if (ws !== this._ws) return;
      this._rawSend(JSON.stringify({
        type: 'hello', role: this._role, clientId: this.clientId, secret: this._secret,
        lastSeen: this._role === 'sender' ? this._lastSeen : undefined,
      }));
    };
    ws.onmessage = (ev) => {
      if (ws !== this._ws) return;
      this._timer('dead', this.heartbeatTimeoutMs, () => this._dead('heartbeat'));
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      this._handle(msg);
    };
    ws.onclose = (ev) => {
      if (ws !== this._ws) return;
      this._ws = null;
      this._stopBeat();
      const code = ev?.code;
      if (code === CLOSE_BAD_SECRET || code === CLOSE_BAD_HELLO) {
        this._fatal = code === CLOSE_BAD_SECRET ? 'bad_secret' : 'bad_hello';
        this._setState('offline', this._fatal);
        this._emit('error', { code: this._fatal, message: ev?.reason || this._fatal });
        if (this._joinWaiter) {
          const w = this._joinWaiter; this._joinWaiter = null;
          this._clear('join');
          w.reject(Object.assign(new Error(this._fatal), { code: this._fatal }));
        }
        return;
      }
      this._setState('offline');
      this._scheduleReconnect();
    };
    ws.onerror = () => { /* 'close' follows */ };
  }

  _detach(ws) {
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
  }

  /** Forget the current socket without waiting for a close event (it may never come). */
  _drop(why) {
    const ws = this._ws;
    if (!ws) return;
    this._ws = null;
    this._stopBeat();
    this._detach(ws);
    try { ws.close(4000, String(why).slice(0, 60)); } catch {}
  }

  _dead(why) {
    if (!this._ws) return;
    this._drop(why);
    this._setState('offline');
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (!this._joined || this._fatal) return;
    const base = Math.min(this.backoffMaxMs, this.backoffMinMs * 2 ** this._attempt);
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this._attempt = Math.min(this._attempt + 1, 16);
    this._timer('reconnect', delay, () => this._connect());
  }

  _startBeat() {
    this._clear('beat');
    this._timers.beat = { kind: 'interval', h: setInterval(() => this._rawSend(PING), this.heartbeatMs) };
  }
  _stopBeat() {
    this._clear('beat');
    this._clear('dead');
  }

  // ---- protocol ------------------------------------------------------------

  _handle(msg) {
    switch (msg.type) {
      case 'welcome': return this._onWelcome(msg);
      case 'presence':
        if (msg.peers) { this._peers = { ...this._peers, ...msg.peers }; this._setState(this._state, undefined, true); }
        return;
      case 'job': return this._onJob(msg);
      case 'queued': return this._onQueued(msg);
      case 'ack': return this._onAck(msg);
      case 'error':
        if (msg.code === 'rate_limited') {
          this._timer('retry', msg.retryMs || 5000, () => this._flushOutbox());
        }
        this._emit('error', { code: msg.code, id: msg.id, message: msg.code });
        return;
      default: return; // pong etc.
    }
  }

  _onWelcome(msg) {
    this._attempt = 0;
    if (msg.peers) this._peers = { ...this._peers, ...msg.peers };
    this._startBeat();
    this._setState('online');
    if (this._joinWaiter) {
      const w = this._joinWaiter; this._joinWaiter = null;
      this._clear('join');
      w.resolve({ online: true, peers: this.peers });
    }
    if (this._role === 'printer') {
      for (const j of msg.pending || []) this._onJob(j);
    } else {
      for (const p of msg.pending || []) this._onQueued(p);
      for (const d of (msg.done || []).slice().reverse()) this._onAck(d);
      this._flushOutbox();
    }
  }

  _onJob(j) {
    if (this._role !== 'printer' || !j || typeof j.id !== 'string') return;
    const id = j.id;
    if (this._seen.has(id)) {
      const last = this._seen.get(id);
      // Re-delivery after a reconnect: re-send our last ack so the server can
      // settle the job; don't print it again.
      if (last && (last.status === 'printing' || FINAL.has(last.status))) {
        this._sendAck(id, last.status, last.reason);
        return;
      }
      if (this._sessionIds.has(id)) {
        if (last?.status) this._sendAck(id, last.status, last.reason);
        return;
      }
      // Seen only in a previous page session and never started printing: the
      // app may have lost it in the reload, so hand it over again (flagged).
      this._sessionIds.add(id);
      if (last?.status) this._sendAck(id, last.status, last.reason);
      this._emit('job', { id, content: j.content, sentAt: j.sentAt, queuedAt: j.queuedAt, redelivered: true });
      return;
    }
    this._sessionIds.add(id);
    this._remember(id, this.autoReceived ? 'received' : null);
    this._saveSeen();
    if (this.autoReceived) this._sendAck(id, 'received');
    this._emit('job', { id, content: j.content, sentAt: j.sentAt, queuedAt: j.queuedAt });
  }

  _onQueued(m) {
    if (this._role !== 'sender' || !m?.id) return;
    this._removeFromOutbox(m.id);
    this._emit('ack', { id: m.id, status: m.status || 'queued' });
  }

  _onAck(m) {
    if (this._role !== 'sender' || !m?.id) return;
    this._removeFromOutbox(m.id);
    if (FINAL.has(m.status) && m.at && m.at > this._lastSeen) {
      this._lastSeen = m.at;
      this._put('lastSeen', this._lastSeen);
    }
    const ev = { id: m.id, status: m.status };
    if (m.reason) ev.reason = m.reason;
    this._emit('ack', ev);
  }

  _flushOutbox() {
    for (const job of this._outbox) this._sendJob(job);
  }

  _sendJob(job) {
    if (this._state !== 'online') return; // flushed on next welcome
    this._rawSend(JSON.stringify({ type: 'job', id: job.id, content: job.content, sentAt: job.sentAt }));
  }

  _sendAck(id, status, reason) {
    if (this._state !== 'online') return; // re-sent when the server re-delivers the job
    const m = { type: 'ack', id, status };
    if (reason) m.reason = String(reason).slice(0, 200);
    this._rawSend(JSON.stringify(m));
  }

  _rawSend(s) {
    const ws = this._ws;
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(s); return true; } catch { return false; }
  }

  _remember(id, status, reason) {
    this._seen.delete(id);
    this._seen.set(id, status ? (reason ? { status, reason } : { status }) : null);
    while (this._seen.size > this.seenMax) this._seen.delete(this._seen.keys().next().value);
  }

  _removeFromOutbox(id) {
    const n = this._outbox.length;
    this._outbox = this._outbox.filter((j) => j.id !== id);
    if (this._outbox.length !== n) { this._saveOutbox(); this._emitOutbox(); }
  }

  // ---- persistence ---------------------------------------------------------

  _k(name) { return `${KEY}.${this._room}.${this._role}.${name}`; }

  async _get(name, dflt) {
    try { const v = await this._store.get(this._k(name)); return v === undefined || v === null ? dflt : v; } catch { return dflt; }
  }
  async _put(name, v) {
    try { await this._store.set(this._k(name), v); } catch { /* quota etc. — keep in memory */ }
  }

  async _load() {
    if (this._role === 'sender') {
      const ob = await this._get('outbox', []);
      this._outbox = Array.isArray(ob) ? ob.filter((j) => j && typeof j.id === 'string' && j.content) : [];
      this._lastSeen = Number(await this._get('lastSeen', 0)) || 0;
      this._seen = new Map();
    } else {
      const seen = await this._get('seen', []);
      this._seen = new Map(Array.isArray(seen) ? seen.filter((e) => Array.isArray(e)) : []);
      this._sessionIds = new Set();
      this._outbox = [];
    }
  }
  _saveOutbox() { return this._put('outbox', this._outbox); }
  _saveSeen() { return this._put('seen', [...this._seen.entries()]); }

  // ---- misc ----------------------------------------------------------------

  _timer(name, ms, fn) {
    this._clear(name);
    this._timers[name] = { kind: 'timeout', h: setTimeout(() => { delete this._timers[name]; fn(); }, ms) };
  }
  _clear(name) {
    const t = this._timers[name];
    if (!t) return;
    if (t.kind === 'interval') clearInterval(t.h); else clearTimeout(t.h);
    delete this._timers[name];
  }

  _setState(state, error, force = false) {
    if (state === this._state && !force && !error) return;
    this._state = state;
    const detail = { state, peers: this.peers };
    if (error) detail.error = error;
    this._emit('status', detail);
  }

  _emitOutbox() { this._emit('outbox', { jobs: this.outbox }); }

  _emit(type, detail) {
    let ev;
    if (typeof CustomEvent === 'function') ev = new CustomEvent(type, { detail });
    else { ev = new Event(type); ev.detail = detail; }
    this.dispatchEvent(ev);
  }
}
