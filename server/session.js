// One phone's WebSocket session: the challenge, activation or device auth, then the account
// and Goo messages; plus the registry of live sessions, one per user. Pure module: the DB,
// watch hub, limiter, event log, settings, clock, timers and the socket's send/close are
// injected. The caller owns the socket and the JSON framing.
import { sourceKey, fieldKey } from '../src/integrations/goSources.js';
import { newNonce, activate, authenticate } from './auth.js';
import { getUser, setGooId, findUserByGooId, touchUser } from './repo/users.js';
import { touchDevice } from './repo/devices.js';
import { effectiveLimits } from './settings.js';

const AUTH_TIMEOUT_MS = 10_000;
// Per-IP failed-auth guard (user decision 2026-12-24): 20 failed activate/auth attempts
// within 15 minutes block that IP for the rest of the window.
const AUTH_FAIL_MAX = 20;
const AUTH_FAIL_WINDOW_MS = 900_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
// Per-connection message cap (user decision R61): more than 60 frames within 60 s, pings and
// pre-auth frames included, closes the socket.
const MAX_MESSAGES = 60;
const MESSAGE_WINDOW_MS = 60_000;
// One limit_hit row per user and limit (per IP before auth) and one goo_id_taken row per
// user, per 15 minutes (R61): a client stuck in a loop can't flood the event log.
const LOG_THROTTLE_MS = 900_000;

// Close codes. 4401 always follows a `refused` message; 1011 follows `server_error` when a
// message that arrived before auth failed unexpectedly (an activate/auth may have spent the
// nonce, so the socket is useless); 1008 follows `rate_limited` (the message cap).
const CLOSE_RATE_LIMITED = 1008;
const CLOSE_SERVER_ERROR = 1011;
const CLOSE_AUTH_TIMEOUT = 4002;
const CLOSE_REPLACED = 4003;
const CLOSE_REFUSED = 4401;

const PING = '{"type":"ping"}';
const NO_GOO_ID = 'Set your Goo ID first';
const NOT_CONFIGURED = "Goo isn't configured on the server";
const PAUSED = 'Goo is paused by PeriPrint right now';

// A client message: a JSON object with a string type, or null.
function parse(text) {
  if (typeof text !== 'string') return null;
  let msg;
  try { msg = JSON.parse(text); } catch { return null; }
  const isObject = msg !== null && typeof msg === 'object' && !Array.isArray(msg);
  return isObject && typeof msg.type === 'string' ? msg : null;
}

const accountOf = (u) => ({
  name: u.name, email: u.email, status: u.status, gooId: u.goo_id, gooIdLocked: u.goo_id_locked_at != null,
});

export function createRegistry() {
  const live = new Map(); // userId -> { deviceId, session }
  return {
    // Stores the user's session; returns the different session it replaced, or null.
    claim(userId, deviceId, session) {
      const previous = live.get(userId)?.session ?? null;
      live.set(userId, { deviceId, session });
      return previous !== session ? previous : null;
    },
    get: (userId) => live.get(userId)?.session ?? null,
    // Removes the entry only while it still holds this session.
    release(userId, session) {
      const entry = live.get(userId);
      if (!entry || entry.session !== session) return false;
      live.delete(userId);
      return true;
    },
    all: () => [...live].map(([userId, { deviceId, session }]) => ({ userId, deviceId, session })),
  };
}

export function createSession({
  db, hub, registry, limiter, logEvent, getSettings, now, ip, send, close, connId,
  setTimer = setTimeout, clearTimer = clearTimeout, gooConfigured = true,
}) {
  let closed = false;
  let nonce = null;
  let authTimer = null;
  let userId = null; // null until authenticated
  let deviceId = null;
  const arrivals = []; // this connection's frame times within the message window, oldest first
  const failKey = `authfail:${ip ?? 'unknown'}`;

  // Nothing is sent once the session has closed the socket or the socket has closed.
  const out = (msg) => { if (!closed) send(msg); };
  const sendError = (reason) => out({ type: 'error', reason });
  const deliver = (msg) => {
    if (closed) return false;
    send(msg);
    return true;
  };

  function stopAuthTimer() {
    if (authTimer !== null) clearTimer(authTimer);
    authTimer = null;
  }

  function shut(code) {
    closed = true;
    stopAuthTimer();
    close(code);
  }

  function refuse(reason, detail) {
    out({ type: 'refused', reason, detail: detail ?? '' });
    shut(CLOSE_REFUSED);
  }

  // Counts this frame; past the cap, replies rate_limited and closes. One limit_hit per user
  // (per IP before auth) per LOG_THROTTLE_MS.
  function flooded() {
    const t = now();
    while (arrivals.length && arrivals[0] <= t - MESSAGE_WINDOW_MS) arrivals.shift();
    arrivals.push(t);
    if (arrivals.length <= MAX_MESSAGES) return false;
    sendError('rate_limited');
    shut(CLOSE_RATE_LIMITED);
    const who = userId === null ? `ip:${ip ?? 'unknown'}` : userId;
    if (limiter.hit(`limit-logged:${who}:messages`, 1, LOG_THROTTLE_MS)) {
      logEvent({ type: 'limit_hit', userId, deviceId, ip, detail: { which: 'messages' } });
    }
    return true;
  }

  function open() {
    nonce = newNonce();
    out({ type: 'challenge', nonce });
    authTimer = setTimer(() => {
      authTimer = null;
      if (!closed && userId === null) shut(CLOSE_AUTH_TIMEOUT);
    }, AUTH_TIMEOUT_MS);
  }

  // --- activate / auth ---

  // The nonce signs at most one attempt: the first activate/auth uses it up, whatever follows.
  function takeNonce() {
    const n = nonce;
    nonce = null;
    return n;
  }

  // true while this IP is over its failures, logging one limit_hit per window.
  function blocked() {
    if (limiter.count(failKey, AUTH_FAIL_WINDOW_MS) < AUTH_FAIL_MAX) return false;
    if (limiter.hit(`authfail-logged:${ip ?? 'unknown'}`, 1, AUTH_FAIL_WINDOW_MS)) {
      logEvent({ type: 'limit_hit', ip, connId, detail: { which: 'authFailures' } });
    }
    return true;
  }

  // A refused attempt counts against the IP (successes neither count nor reset).
  function failed({ reason, detail }) {
    limiter.hit(failKey, AUTH_FAIL_MAX, AUTH_FAIL_WINDOW_MS);
    refuse(reason, detail);
  }

  function onActivate(m) {
    const n = takeNonce();
    if (blocked()) return refuse('too_many_attempts', '');
    const r = activate(db, {
      code: m.code, publicKey: m.publicKey, name: m.name, email: m.email, platform: m.platform,
      nonce: n, sig: m.sig, ip, now: now(),
    });
    if (!r.ok) return failed(r);
    // activate() refuses only a revoked user: a suspended one gets the device and spends the
    // code, but is refused here like at auth (the device signs in once the user is active).
    const user = getUser(db, r.userId);
    if (user.status !== 'active') return failed({ reason: user.status, detail: user.status_reason });
    enter(r.userId, r.deviceId); // activate() logged `activated`: no auth_ok
  }

  function onAuth(m) {
    const n = takeNonce();
    if (blocked()) return refuse('too_many_attempts', '');
    const r = authenticate(db, { deviceId: m.deviceId, nonce: n, sig: m.sig, now: now(), ip });
    if (!r.ok) return failed(r);
    logEvent({ type: 'auth_ok', userId: r.user.id, deviceId: r.device.id, ip, connId });
    enter(r.user.id, r.device.id);
  }

  // Becomes the user's session in one synchronous block, so no hub push can fall between
  // the welcome and attach.
  function enter(uid, did) {
    stopAuthTimer();
    const t = now();
    touchDevice(db, did, { now: t, ip });
    touchUser(db, uid, t);
    userId = uid;
    deviceId = did;
    const previous = registry.claim(uid, did, session);
    if (previous) previous.replaced(); // the newer socket wins
    const user = getUser(db, uid);
    const settings = getSettings();
    out({
      type: 'welcome',
      deviceId: did,
      account: accountOf(user),
      limits: effectiveLimits(settings, user.limits),
      killSwitch: settings.killSwitch,
      watches: hub.watches(uid),
      pending: hub.pending(uid),
    });
    hub.attach(uid, deliver);
  }

  // --- account ---

  function onSetGooId(m) {
    if (typeof m.gooId !== 'string') return out({ type: 'gooIdResult', ok: false, reason: 'invalid' });
    const result = setGooId(db, userId, m.gooId, now()); // trims and lowercases
    if (result === 'ok') {
      logEvent({ type: 'goo_id_set', userId, deviceId, ip, detail: { gooId: getUser(db, userId).goo_id } });
      out({ type: 'gooIdResult', ok: true, reason: null });
      pushAccount(); // the stored ID and the lock
      return;
    }
    if (result === 'taken' && limiter.hit(`taken-logged:${userId}`, 1, LOG_THROTTLE_MS)) {
      const other = findUserByGooId(db, m.gooId);
      logEvent({
        type: 'goo_id_taken', userId, deviceId, ip,
        detail: { gooId: m.gooId.trim().toLowerCase(), otherUserId: other?.id ?? null },
      });
    }
    out({ type: 'gooIdResult', ok: false, reason: result });
  }

  // --- Goo ---

  // Every refusal gets its limit message; the log gets one row per user and limit per LOG_THROTTLE_MS.
  function refuseLimit(which, source, field) {
    out({ type: 'limit', which });
    if (limiter.hit(`limit-logged:${userId}:${which}`, 1, LOG_THROTTLE_MS)) {
      logEvent({ type: 'limit_hit', userId, deviceId, ip, source, field, detail: { which } });
    }
  }

  async function onArm(m) {
    const user = getUser(db, userId); // the admin may have changed the Goo ID or the limits
    if (!user.goo_id) return out({ type: 'state', state: 'error', detail: NO_GOO_ID });
    if (!gooConfigured) return out({ type: 'state', state: 'error', detail: NOT_CONFIGURED });
    const settings = getSettings();
    // As for a peek, a pause refuses before the limits, so it costs no budget.
    if (settings.killSwitch) return out({ type: 'state', state: 'error', detail: PAUSED });
    const source = sourceKey(m.source);
    const field = fieldKey(source, m.field);
    const lim = effectiveLimits(settings, user.limits);
    // The user's watches and arms in flight, from the hub (so an arm a replaced session
    // started counts too). A same-source re-arm replaces that one, so it doesn't count.
    const others = new Set([...hub.watches(userId).map((w) => w.source), ...hub.arming(userId)]);
    others.delete(source);
    if (others.size >= lim.maxWatches) return refuseLimit('maxWatches', source, field);
    if (!limiter.hit(`arm:${userId}`, lim.armsPerHour, HOUR_MS)) return refuseLimit('armsPerHour', source, field);
    // The hub pushes every state, and refuses if the kill switch goes on meanwhile.
    const res = await hub.arm({ userId, deviceId, gooId: user.goo_id, source, field, maxArmMinutes: lim.maxArmMinutes });
    if (res.ok) logEvent({ type: 'arm', userId, deviceId, ip, source, field, detail: { watchId: res.watchId } });
  }

  async function onPeek(m) {
    const user = getUser(db, userId);
    if (!user.goo_id) return out({ type: 'peekResult', value: null, error: NO_GOO_ID });
    if (!gooConfigured) return out({ type: 'peekResult', value: null, error: NOT_CONFIGURED });
    const settings = getSettings();
    // A peek is Goo traffic: a pause refuses it before the limiter, so it costs no budget.
    if (settings.killSwitch) return out({ type: 'peekResult', value: null, error: PAUSED });
    const source = sourceKey(m.source);
    const field = fieldKey(source, m.field);
    const lim = effectiveLimits(settings, user.limits);
    if (!limiter.hit(`peek:${userId}`, lim.peeksPerMinute, MINUTE_MS)) return refuseLimit('peeksPerMinute', source, field);
    const r = await hub.peek({ gooId: user.goo_id, source, field });
    out({ type: 'peekResult', value: r.value ?? null, error: r.error || null });
    logEvent({
      type: 'peek', userId, deviceId, ip, source, field,
      value: r.value ?? null, detail: r.error ? { error: r.error } : null,
    });
  }

  function onDisarm(m) {
    if (m.watchId != null && typeof m.watchId !== 'string') return sendError('bad_message');
    hub.disarm(userId, 'user', m.watchId ?? undefined); // absent or null: all the user's watches
  }

  function onAck(m) {
    if (typeof m.id !== 'string') return sendError('bad_message');
    hub.ack(userId, m.id);
  }

  const beforeAuth = { activate: onActivate, auth: onAuth };
  const afterAuth = { setGooId: onSetGooId, peek: onPeek, arm: onArm, disarm: onDisarm, ack: onAck };

  // Never throws or rejects: the socket's handler doesn't await it.
  async function onMessage(text) {
    if (closed) return;
    // Whether this message arrived before auth (activate/auth run synchronously, so a later
    // message sees their result). An activate/auth that fails after claiming the slot still counts.
    const beforeAuthMsg = userId === null;
    let handled = null; // the handler's message type, for the error report
    try {
      if (flooded()) return; // every frame counts, before anything is handled
      if (text === PING) return out({ type: 'pong' });
      const msg = parse(text);
      if (!msg) return sendError('bad_message');
      if (msg.type === 'ping') return out({ type: 'pong' });
      const handlers = userId === null ? beforeAuth : afterAuth;
      // Before auth, the socket stays open until the auth timeout: a client race isn't a refusal.
      if (!Object.hasOwn(handlers, msg.type)) return sendError(userId === null ? 'not_authenticated' : 'bad_message');
      handled = msg.type;
      await handlers[handled](msg);
    } catch (err) {
      try { sendError('server_error'); } catch { /* the socket is gone */ }
      console.error('session error:', handled, err?.message); // metadata only (handled is null outside a handler)
      // R55, generalised: any unexpected error on a message that arrived before auth closes
      // 1011, whatever the message (the client reconnects). After auth the socket stays open.
      // A failure after registry.claim is cleaned up by onClose, which checks the slot's owner.
      if (beforeAuthMsg && !closed) {
        try { shut(CLOSE_SERVER_ERROR); } catch { /* the socket is gone */ }
      }
    }
  }

  // The socket closed (idempotent). Only the session still owning the user's slot detaches.
  function onClose() {
    stopAuthTimer();
    closed = true;
    if (userId !== null && registry.get(userId) === session) {
      registry.release(userId, session);
      hub.detach(userId);
    }
  }

  // The admin changed the account: send it again.
  function pushAccount() {
    if (closed || userId === null) return;
    out({ type: 'account', account: accountOf(getUser(db, userId)) });
  }

  // The admin suspended or revoked the user.
  function kick(reason, detail) {
    if (!closed) refuse(reason, detail);
  }

  // A newer session of the same user took the slot: close, leaving the hub and registry alone.
  function replaced() {
    if (!closed) shut(CLOSE_REPLACED);
  }

  const session = {
    open, onMessage, onClose, pushAccount, kick, replaced,
    get ip() { return ip; },
    get userId() { return userId; },
    get deviceId() { return deviceId; },
  };
  return session;
}
