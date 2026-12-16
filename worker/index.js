// PeriPrint relay — Cloudflare Worker + Durable Object.
//
// Static site: every request that is NOT under /relay/* is served straight by
// the assets layer (wrangler.jsonc: assets.run_worker_first = ["/relay/*"]), so
// this script never runs for normal page loads. Only relay traffic reaches it.
//
//   GET /relay/ping            -> "ok" (health check; lets the UI detect the relay)
//   GET /relay/<room>?role=printer|sender   (WebSocket upgrade) -> RelayRoom DO
//
// One Durable Object per room. It uses the WebSocket Hibernation API (idle
// rooms are evicted from memory and cost nothing) and SQLite-backed storage
// (required on the Workers Free plan). Protocol is documented in DEPLOY.md
// ("Relay") and in src/relay/client.js.

import { DurableObject } from 'cloudflare:workers';

const ROOM_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ROLES = new Set(['printer', 'sender']);
const ACK_STATUSES = new Set(['received', 'printing', 'printed', 'failed']);
const FINAL = new Set(['printed', 'failed']);

const MAX_CONTENT = 256 * 1024;          // serialized job content (image data URL) cap
const MAX_FRAME = MAX_CONTENT + 4096;    // whole WebSocket frame cap
const MAX_PENDING = 30;                  // un-acked jobs per room
const JOB_TTL_MS = 30 * 60 * 1000;       // never-delivered job expires after 30 min
const HELD_TTL_MS = 2 * 60 * 60 * 1000;  // job the printer has 'received'/'printing' but never finished
const DONE_KEEP = 200;                   // remembered final statuses (idempotency for re-sends)
const DONE_TTL_MS = 24 * 60 * 60 * 1000;
const STALE_MS = 50 * 1000;              // no ping/message for this long => socket is dead
const AUTH_TIMEOUT_MS = 10 * 1000;       // must send a valid hello within this
const SWEEP_MS = 30 * 1000;              // alarm cadence while sockets are connected
const RATE_WINDOW_MS = 10 * 1000;
const RATE_MAX_JOBS = 20;                // jobs per client per window

// Exact strings: answered by the runtime itself without waking the object.
const PING = '{"type":"ping"}';
const PONG = '{"type":"pong"}';

// Close codes (4000-4999 are application-defined).
const CLOSE_BAD_SECRET = 4001;
const CLOSE_BAD_HELLO = 4002;
const CLOSE_REPLACED = 4003;
const CLOSE_STALE = 4004;

const json = (o) => JSON.stringify(o);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/relay' || url.pathname.startsWith('/relay/')) {
      return handleRelay(request, env, url);
    }
    if (url.pathname.startsWith('/go/')) return handleGo(request, url, env);
    // Safety net only — run_worker_first means non-relay paths never get here.
    return env.ASSETS.fetch(request);
  },
};

// ───────── Go (Goo, 11q.co) ─────────
// Go is a server-to-server API (no CORS), and 11q.co redirects every request
// that comes from a Cloudflare Worker, so this Worker never calls 11q.co itself.
// GET /go/<source>/<gooId> is forwarded to the Go gateway (gateway/, on Render),
// which makes the documented call and returns the JSON as-is. The app stays
// same-origin, and the gateway only answers requests carrying GO_GATEWAY_SECRET.
// Config (Worker secrets): GO_GATEWAY_URL, GO_GATEWAY_SECRET.
const GO_SOURCES = new Set(['last', 'last-deleted', 'autofill', 'last-bd', 'last-deleted-bd', 'live-text']);
const GO_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NO_STORE = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const goReply = (status, obj) => new Response(typeof obj === 'string' ? obj : json(obj), { status, headers: NO_STORE });

async function handleGo(request, url, env) {
  if (request.method !== 'GET') return goReply(405, { error: 'GET only' });
  const [, , source, id, extra] = url.pathname.split('/');
  if (!GO_SOURCES.has(source) || !GO_ID.test(id || '') || extra !== undefined) return goReply(404, { error: 'bad go path' });
  const base = String(env.GO_GATEWAY_URL || '').replace(/\/+$/, '');
  if (!base || !env.GO_GATEWAY_SECRET) return goReply(503, { error: 'go_gateway_missing' });
  try {
    const res = await fetch(`${base}/go/${source}/${id}`, {
      headers: { accept: 'application/json', 'x-gateway-secret': env.GO_GATEWAY_SECRET },
      cf: { cacheTtl: 0, cacheEverything: false },
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    // Gateway problems (not Go's answers) get their own codes so the app can say which hop failed.
    if (res.status === 401 || (res.status === 503 && /gateway_/.test(await res.clone().text()))) {
      return goReply(502, { error: 'go_gateway_refused', status: res.status });
    }
    return goReply(res.status, await res.text());
  } catch {
    return goReply(502, { error: 'go_gateway_unreachable' });
  }
}

async function handleRelay(request, env, url) {
  const name = url.pathname.slice('/relay/'.length).replace(/\/$/, '');
  if (name === 'ping') {
    return new Response('ok', { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
  }
  if (!ROOM_RE.test(name)) return new Response('bad room', { status: 404 });
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return new Response('expected websocket', { status: 426, headers: { Upgrade: 'websocket' } });
  }
  const role = url.searchParams.get('role');
  if (!ROLES.has(role)) return new Response('bad role', { status: 400 });

  const stub = env.RELAY_ROOM.get(env.RELAY_ROOM.idFromName(name));
  const headers = new Headers(request.headers);
  headers.set('X-Relay-Room', name);
  headers.set('X-Relay-Role', role);
  return stub.fetch(new Request(request.url, { headers, method: 'GET' }));
}

async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export class RelayRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      content TEXT NOT NULL,
      sent_at INTEGER,
      queued_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued'
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS done (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL
    )`);
    // Heartbeats are answered by the runtime: they neither wake a hibernated
    // room nor count as billable requests.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    this.rates = new Map(); // clientId -> [timestamps]; in-memory only, reset on hibernation is fine
  }

  // ---- storage helpers -----------------------------------------------------
  meta(k) {
    const r = this.sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray();
    return r.length ? r[0].v : null;
  }
  setMeta(k, v) {
    this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, v);
  }
  pendingJobs() {
    return this.sql.exec(`SELECT id, content, sent_at, queued_at, status FROM jobs ORDER BY seq`).toArray();
  }
  getJob(id) {
    const r = this.sql.exec(`SELECT id, status FROM jobs WHERE id = ?`, id).toArray();
    return r[0] || null;
  }
  getDone(id) {
    const r = this.sql.exec(`SELECT id, status, reason, at FROM done WHERE id = ?`, id).toArray();
    return r[0] || null;
  }
  finish(id, status, reason, at) {
    this.sql.exec(`DELETE FROM jobs WHERE id = ?`, id);
    this.sql.exec(
      `INSERT INTO done (id, status, reason, at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, reason = excluded.reason, at = excluded.at`,
      id, status, reason ?? null, at,
    );
  }
  trimDone(now) {
    this.sql.exec(`DELETE FROM done WHERE at < ?`, now - DONE_TTL_MS);
    this.sql.exec(`DELETE FROM done WHERE id NOT IN (SELECT id FROM done ORDER BY at DESC LIMIT ?)`, DONE_KEEP);
  }

  // ---- socket helpers ------------------------------------------------------
  att(ws) {
    try { return ws.deserializeAttachment() || {}; } catch { return {}; }
  }
  sockets({ role, exclude } = {}) {
    return this.ctx.getWebSockets(role).filter((ws) => {
      if (ws === exclude) return false;
      if (ws.readyState !== undefined && ws.readyState !== 1) return false;
      return this.att(ws).authed === true;
    });
  }
  send(ws, msg) {
    try { ws.send(typeof msg === 'string' ? msg : json(msg)); } catch { /* socket gone */ }
  }
  broadcast(msg, opts) {
    const s = json(msg);
    for (const ws of this.sockets(opts)) this.send(ws, s);
  }
  peers(exclude) {
    const printers = this.sockets({ role: 'printer', exclude }).length;
    const senders = this.sockets({ role: 'sender', exclude }).length;
    return { printer: printers > 0, printers, sender: senders };
  }
  // gone: a socket that is closing (not counted, not told).
  // skip: a socket that is counted but doesn't need the update (it got 'welcome').
  presence({ gone, skip } = {}) {
    const peers = this.peers(gone);
    for (const ws of this.sockets({ exclude: gone })) if (ws !== skip) this.send(ws, { type: 'presence', peers });
  }
  lastActivity(ws, att) {
    let t = att.lastAt || att.connectedAt || 0;
    try {
      const auto = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      if (auto) t = Math.max(t, auto.getTime());
    } catch { /* older runtime */ }
    return t;
  }
  error(ws, code, extra = {}) {
    this.send(ws, { type: 'error', code, ...extra });
  }

  async scheduleAlarm() {
    const now = Date.now();
    let next = Infinity;
    const oldest = this.sql.exec(
      `SELECT MIN(CASE WHEN status = 'queued' THEN queued_at + ? ELSE queued_at + ? END) AS t FROM jobs`,
      JOB_TTL_MS, HELD_TTL_MS,
    ).toArray()[0];
    if (oldest && oldest.t != null) next = Math.min(next, oldest.t);
    if (this.ctx.getWebSockets().length) next = Math.min(next, now + SWEEP_MS);
    if (next === Infinity) return;
    const cur = await this.ctx.storage.getAlarm();
    if (cur == null || cur > next || cur < now) await this.ctx.storage.setAlarm(Math.max(next, now + 1000));
  }

  // ---- entry points --------------------------------------------------------
  async fetch(request) {
    const room = request.headers.get('X-Relay-Room');
    const role = request.headers.get('X-Relay-Role');
    if (!room || !ROLES.has(role)) return new Response('bad request', { status: 400 });
    if (!this.meta('room')) this.setMeta('room', room);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [role]);
    const now = Date.now();
    server.serializeAttachment({ role, authed: false, clientId: null, connectedAt: now, lastAt: now });
    await this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string') return this.error(ws, 'binary_unsupported');
    const att = this.att(ws);
    const now = Date.now();
    if (now - (att.lastAt || 0) > 5000) { att.lastAt = now; ws.serializeAttachment(att); }

    if (raw.length > MAX_FRAME) {
      // Try to tell the sender which job was rejected so its outbox can drop it.
      const m = /"id"\s*:\s*"([A-Za-z0-9_-]{1,64})"/.exec(raw.slice(0, 200));
      if (m && att.authed) this.send(ws, { type: 'ack', id: m[1], status: 'failed', reason: 'too_large', at: now });
      return this.error(ws, 'too_large', { id: m?.[1], max: MAX_CONTENT });
    }
    let msg;
    try { msg = JSON.parse(raw); } catch { return this.error(ws, 'bad_json'); }
    if (!msg || typeof msg !== 'object') return this.error(ws, 'bad_json');

    if (msg.type === 'ping') return this.send(ws, PONG); // non-exact ping variants
    if (msg.type === 'pong') return;
    if (msg.type === 'hello') return this.onHello(ws, att, msg);
    if (!att.authed) {
      this.error(ws, 'hello_required');
      try { ws.close(CLOSE_BAD_HELLO, 'hello required'); } catch {}
      return;
    }
    switch (msg.type) {
      case 'job': return this.onJob(ws, att, msg);
      case 'ack': return this.onAck(ws, att, msg);
      case 'presence': return this.send(ws, { type: 'presence', peers: this.peers() });
      default: return this.error(ws, 'unknown_type', { got: String(msg.type).slice(0, 32) });
    }
  }

  async onHello(ws, att, msg) {
    const secret = typeof msg.secret === 'string' ? msg.secret : '';
    const clientId = typeof msg.clientId === 'string' && ID_RE.test(msg.clientId) ? msg.clientId : null;
    if (msg.role && msg.role !== att.role) {
      this.error(ws, 'role_mismatch');
      try { ws.close(CLOSE_BAD_HELLO, 'role mismatch'); } catch {}
      return;
    }
    if (secret.length < 8 || secret.length > 128 || !clientId) {
      this.error(ws, 'bad_hello');
      try { ws.close(CLOSE_BAD_HELLO, 'bad hello'); } catch {}
      return;
    }
    const room = this.meta('room') || '';
    const hash = await sha256hex(`periprint-relay:${room}:${secret}`);
    // Check-and-claim is synchronous (no await between read and write), so two
    // racing first joins can't both claim the room.
    const stored = this.meta('secret_hash');
    if (!stored) {
      this.setMeta('secret_hash', hash);
      this.setMeta('claimed_by', att.role);
      this.setMeta('claimed_at', String(Date.now()));
    } else if (!safeEqual(stored, hash)) {
      this.error(ws, 'bad_secret');
      try { ws.close(CLOSE_BAD_SECRET, 'bad secret'); } catch {}
      return;
    }

    // A reconnecting client replaces its own half-dead socket (mobile networks
    // often leave the old one "open" for a while).
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      if (this.att(other).clientId === clientId) {
        try { other.close(CLOSE_REPLACED, 'replaced'); } catch {}
      }
    }

    const now = Date.now();
    att.authed = true;
    att.clientId = clientId;
    att.lastAt = now;
    ws.serializeAttachment(att);

    const jobs = this.pendingJobs();
    const welcome = {
      type: 'welcome',
      role: att.role,
      peers: this.peers(),
      now,
      limits: { maxContentBytes: MAX_CONTENT, maxPending: MAX_PENDING, ttlMs: JOB_TTL_MS },
    };
    if (att.role === 'printer') {
      welcome.pending = jobs.map((j) => ({
        id: j.id, content: JSON.parse(j.content), sentAt: j.sent_at, queuedAt: j.queued_at, status: j.status,
      }));
    } else {
      welcome.pending = jobs.map((j) => ({ id: j.id, status: j.status, sentAt: j.sent_at, queuedAt: j.queued_at }));
      const since = Number(msg.lastSeen) || 0;
      welcome.done = this.sql.exec(
        `SELECT id, status, reason, at FROM done WHERE at > ? ORDER BY at DESC LIMIT 50`, since,
      ).toArray();
    }
    this.send(ws, welcome);
    this.presence({ skip: ws });
    await this.scheduleAlarm();
  }

  rateLimited(clientId, now) {
    const arr = (this.rates.get(clientId) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (arr.length >= RATE_MAX_JOBS) { this.rates.set(clientId, arr); return true; }
    arr.push(now);
    this.rates.set(clientId, arr);
    return false;
  }

  async onJob(ws, att, msg) {
    const now = Date.now();
    if (att.role !== 'sender') return this.error(ws, 'not_sender');
    const id = msg.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) return this.error(ws, 'bad_id');

    // Idempotency first: a re-sent job must never be queued twice.
    const done = this.getDone(id);
    if (done) return this.send(ws, { type: 'ack', id, status: done.status, reason: done.reason ?? undefined, at: done.at });
    const existing = this.getJob(id);
    if (existing) return this.send(ws, { type: 'queued', id, status: existing.status });

    const c = msg.content;
    if (!c || typeof c !== 'object' || typeof c.kind !== 'string') {
      return this.send(ws, { type: 'ack', id, status: 'failed', reason: 'bad_content', at: now });
    }
    const content = json(c);
    if (content.length > MAX_CONTENT) {
      return this.send(ws, { type: 'ack', id, status: 'failed', reason: 'too_large', at: now });
    }
    if (this.rateLimited(att.clientId, now)) {
      return this.error(ws, 'rate_limited', { id, retryMs: RATE_WINDOW_MS });
    }
    const count = this.sql.exec(`SELECT COUNT(*) AS n FROM jobs`).toArray()[0].n;
    if (count >= MAX_PENDING) {
      return this.send(ws, { type: 'ack', id, status: 'failed', reason: 'queue_full', at: now });
    }

    const sentAt = Number.isFinite(msg.sentAt) ? msg.sentAt : null;
    this.sql.exec(
      `INSERT INTO jobs (id, content, sent_at, queued_at, status) VALUES (?, ?, ?, ?, 'queued')`,
      id, content, sentAt, now,
    );
    // Durably stored -> tell senders; then deliver to any connected printer.
    this.broadcast({ type: 'queued', id, status: 'queued', queuedAt: now }, { role: 'sender' });
    this.broadcast({ type: 'job', id, content: c, sentAt, queuedAt: now }, { role: 'printer' });
    await this.scheduleAlarm();
  }

  onAck(ws, att, msg) {
    if (att.role !== 'printer') return this.error(ws, 'not_printer');
    const { id, status } = msg;
    if (typeof id !== 'string' || !ID_RE.test(id) || !ACK_STATUSES.has(status)) return this.error(ws, 'bad_ack');
    const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 200) : undefined;
    const now = Date.now();
    const job = this.getJob(id);
    if (job) {
      if (FINAL.has(status)) {
        this.finish(id, status, reason, now);
        this.trimDone(now);
      } else {
        this.sql.exec(`UPDATE jobs SET status = ? WHERE id = ?`, status, id);
      }
    } else {
      const done = this.getDone(id);
      if (!done) return; // unknown id (long expired) — nothing to tell anyone
      if (!FINAL.has(status) || done.status === status) return;
      this.finish(id, status, reason, now); // e.g. expired job that printed after all
    }
    this.broadcast({ type: 'ack', id, status, reason, at: now }, { role: 'sender' });
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(1000, 'bye'); } catch { /* already closed */ }
    this.presence({ gone: ws });
  }

  async webSocketError(ws) {
    try { ws.close(1011, 'error'); } catch {}
    this.presence({ gone: ws });
  }

  async alarm() {
    const now = Date.now();
    // 1) Expire jobs that will never print, and tell senders.
    const expired = this.sql.exec(
      `SELECT id FROM jobs WHERE (status = 'queued' AND queued_at < ?) OR queued_at < ?`,
      now - JOB_TTL_MS, now - HELD_TTL_MS,
    ).toArray();
    for (const { id } of expired) {
      this.finish(id, 'failed', 'expired', now);
      this.broadcast({ type: 'ack', id, status: 'failed', reason: 'expired', at: now }, { role: 'sender' });
    }
    this.trimDone(now);

    // 2) Sweep dead / never-authenticated sockets so presence stays truthful.
    let changed = false;
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.att(ws);
      if (!a.authed) {
        if (now - (a.connectedAt || 0) > AUTH_TIMEOUT_MS) { try { ws.close(CLOSE_BAD_HELLO, 'no hello'); } catch {} }
        continue;
      }
      if (now - this.lastActivity(ws, a) > STALE_MS) {
        try { ws.close(CLOSE_STALE, 'stale'); } catch {}
        changed = true;
      }
    }
    if (changed) this.presence();
    await this.scheduleAlarm();
  }
}
