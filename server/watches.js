// Watch hub: one shared Goo poller per (gooId, source), each with its subscribers (watches).
// The hub pushes every watch state to the user's phone, holds fired values until the phone
// acks them, keeps watches through a short disconnect (grace) and ends them at their max armed
// time. Baseline, settle rules and texts are the PWA GoWatcher's.
// Pure module: the Goo fetcher, settings, event log, clock, timers and ids are injected.
import { randomUUID } from 'node:crypto';
import { sourceFor, sourceKey, fieldKey, readGo } from '../src/integrations/goSources.js';
import { DEFAULTS } from './settings.js';

const BASELINE_TRIES = 3; // baseline fetches while the answer is a non-fatal error
const MAX_BACKOFF_MS = 8000;
const PEEK_FRESH_MS = 1000; // a poller result younger than this answers a peek

const ARMING = 'Reading what’s there now…';
const WAITING = 'Waiting for a new one…';
const PAUSED = 'Goo is paused by PeriPrint right now';
const DISARM_TEXT = {
  grace: 'Not armed: the connection was lost. Arm again.',
  max_time: 'Not armed: the time limit was reached. Arm again.',
  admin: 'Not armed: PeriPrint support disarmed this.',
  kill_switch: PAUSED,
  suspended: 'Not armed: your PeriPrint account is paused.',
};

export function createWatchHub({
  goo, getSettings, logEvent,
  now = Date.now,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (t) => clearTimeout(t),
  newId = randomUUID,
}) {
  const pollers = new Map(); // `${gooId}|${source}` -> poller
  const watchById = new Map(); // watchId -> watch
  const delivers = new Map(); // userId -> deliver(msg), while the phone is connected
  const graceTimers = new Map(); // userId -> timer, while watches wait for the phone to come back
  const held = new Map(); // userId -> Map(firedId -> { item, timer }), until ack or expiry
  const arming = new Map(); // `${userId}|${source}` -> { userId, source, gen } of the arm whose baseline is in flight
  let armGen = 0;
  let killed = false;
  let lastSettings = DEFAULTS;

  // Callbacks are best-effort (logEvent and getSettings read SQLite): a throw never breaks
  // a poll, a timer or an arm. A failed push or log is lost; settings fall back to the last good read.
  const push = (userId, msg) => { try { delivers.get(userId)?.(msg); } catch { /* lost */ } };
  const log = (w, type, extra) => {
    try { logEvent({ type, userId: w.userId, deviceId: w.deviceId, source: w.source, field: w.field, ...extra }); } catch { /* lost */ }
  };
  const settings = () => {
    try { lastSettings = getSettings(); } catch { /* keep the last good settings */ }
    return lastSettings;
  };
  const paused = () => killed || settings().killSwitch;
  const userWatches = (userId) => [...watchById.values()].filter((w) => w.userId === userId);

  // fetchSource shouldn't reject; if it ever does, that's an unreachable Goo, so no poller
  // dies silently and arm()/peek() never reject because of a fetch.
  async function fetchJson(source, gooId) {
    try {
      return await goo.fetchSource(source, gooId);
    } catch {
      return { error: 'go_unreachable' };
    }
  }

  // --- pollers ---

  // The next poll starts after the current one finished. On errors it backs off like
  // GoWatcher, but never polls faster than pollMs (read now, so a settings change applies).
  function schedule(p) {
    const { pollMs } = settings();
    const delay = p.errors ? Math.max(pollMs, Math.min(MAX_BACKOFF_MS, pollMs * 2 ** Math.min(3, p.errors))) : pollMs;
    p.timer = setTimer(() => tick(p), delay);
  }

  // Runs from a timer: its promise must never reject, and the poller must keep going.
  async function tick(p) {
    p.timer = null;
    try {
      const seq = ++p.seq;
      const json = await fetchJson(p.source, p.gooId);
      if (p.stopped) return; // its last subscriber left while the fetch was in flight
      p.last = { json, at: now() };
      const head = readGo(p.source, json); // error and fatal don't depend on the field
      if (head.error && !head.fatal) p.errors++;
      const recovered = !head.error && p.errors > 0;
      if (recovered) p.errors = 0;
      for (const w of [...p.subs]) {
        // A callback earlier in this loop (deliver or logEvent calling disarm or stopAll)
        // may have removed this watch: it gets nothing more.
        if (!p.subs.has(w)) continue;
        // Ordering guard: a poll that started before this watch joined may hold older Goo
        // data than its baseline, so the watch only reads polls started after it joined.
        if (seq <= w.joinSeq) continue;
        if (head.fatal) {
          removeWatch(w);
          push(w.userId, { type: 'state', state: 'error', detail: head.error, watchId: w.watchId });
          log(w, 'goo_error', { detail: { error: head.error } });
        } else if (head.error) {
          if (p.errors === 1) log(w, 'goo_error', { detail: { error: head.error } }); // first of a streak
          push(w.userId, { type: 'state', state: 'armed', detail: `${head.error}. Still watching…`, watchId: w.watchId });
        } else {
          if (recovered) push(w.userId, { type: 'state', state: 'armed', detail: WAITING, watchId: w.watchId });
          evaluate(w, json);
        }
      }
    } catch (e) {
      // Unexpected: skip the rest of this poll; the next one still runs. Metadata only.
      console.error('watch hub: poll failed', e?.name, e?.message);
    } finally {
      if (!p.stopped) schedule(p);
    }
  }

  // Same rules as GoWatcher._tick: new = a sig other than the baseline, with a value.
  // Settle sources also need the same { sig, value } on two polls in a row.
  function evaluate(w, json) {
    const r = readGo(w.source, json, w.field);
    if (!(r.sig && r.sig !== w.baseline && r.value)) { w.settle = null; return; }
    if (sourceFor(w.source).settle && !(w.settle && w.settle.sig === r.sig && w.settle.value === r.value)) {
      w.settle = { sig: r.sig, value: r.value };
      return;
    }
    fire(w, r.value);
  }

  function join(w) {
    const key = `${w.gooId}|${w.source}`;
    let p = pollers.get(key);
    const created = !p;
    if (created) {
      p = { key, gooId: w.gooId, source: w.source, subs: new Set(), timer: null, seq: 0, errors: 0, last: null, stopped: false };
      pollers.set(key, p);
    }
    w.poller = p; // linked before the first poll is scheduled
    w.joinSeq = p.seq;
    p.subs.add(w);
    if (created) schedule(p);
  }

  function stopPoller(p) {
    p.stopped = true;
    if (p.timer) clearTimer(p.timer);
    p.timer = null;
    if (pollers.get(p.key) === p) pollers.delete(p.key);
  }

  // --- watches ---

  function removeWatch(w) {
    watchById.delete(w.watchId);
    clearTimer(w.maxTimer);
    w.poller.subs.delete(w);
    if (!w.poller.subs.size) stopPoller(w.poller);
    if (!userWatches(w.userId).length) clearGrace(w.userId);
  }

  function fire(w, value) {
    removeWatch(w);
    const item = { id: newId(), value, source: w.source, field: w.field };
    if (!held.has(w.userId)) held.set(w.userId, new Map());
    const timer = setTimer(() => ack(w.userId, item.id), settings().firedHoldMinutes * 60_000);
    held.get(w.userId).set(item.id, { item, timer });
    push(w.userId, { type: 'fired', ...item });
    log(w, 'fire', { value });
  }

  function ack(userId, firedId) {
    const mine = held.get(userId);
    const entry = mine?.get(firedId);
    if (!entry) return;
    clearTimer(entry.timer);
    mine.delete(firedId);
    if (!mine.size) held.delete(userId);
  }

  // Watches survive graceSeconds without a phone connected.
  function startGrace(userId) {
    if (delivers.has(userId) || graceTimers.has(userId) || !userWatches(userId).length) return;
    graceTimers.set(userId, setTimer(() => {
      graceTimers.delete(userId);
      disarm(userId, 'grace');
    }, settings().graceSeconds * 1000));
  }

  function clearGrace(userId) {
    if (!graceTimers.has(userId)) return;
    clearTimer(graceTimers.get(userId));
    graceTimers.delete(userId);
  }

  // What a disarm pushes: idle for the user's own, else the reason. An arm has no watchId yet.
  function disarmState(why, watchId) {
    const msg = why === 'user'
      ? { type: 'state', state: 'idle', detail: '' }
      : { type: 'state', state: 'error', detail: DISARM_TEXT[why] };
    return watchId === undefined ? msg : { ...msg, watchId };
  }

  // Ends the user's watches (only the one with watchId, when given), each with a push and a
  // disarm event. Without a watchId it also cancels the user's in-flight arms: each arm()
  // resolves 'Disarmed' with no disarm event (no watch existed), and the phone gets a single
  // push for them, only when no watch push has told it already.
  function disarm(userId, why, watchId) {
    // The whys come only from code (the session, admin and the hub's own timers).
    if (why !== 'user' && !Object.hasOwn(DISARM_TEXT, why)) throw new TypeError('unknown disarm reason');
    let cancelled = false;
    if (watchId == null) {
      for (const [key, a] of arming) {
        if (a.userId !== userId) continue;
        arming.delete(key);
        cancelled = true;
      }
    }
    const ended = userWatches(userId).filter((w) => watchId == null || w.watchId === watchId);
    for (const w of ended) {
      removeWatch(w);
      push(userId, disarmState(why, w.watchId));
      log(w, 'disarm', { detail: { why } });
    }
    if (cancelled && !ended.length) push(userId, disarmState(why));
  }

  function refuse(userId, error, fatal) {
    push(userId, { type: 'state', state: 'error', detail: error });
    return { ok: false, error, fatal };
  }

  async function arm({ userId, deviceId, gooId, source, field, maxArmMinutes }) {
    const src = sourceKey(source);
    const fld = fieldKey(src, field);
    if (paused()) return refuse(userId, PAUSED, false);
    // A re-arm replaces the user's watch on this source now, silently (no push, no disarm
    // event), like GoWatcher.arm: the old watch can't fire during the new baseline, and a
    // re-arm that fails or is cancelled leaves no watch on this source.
    const old = userWatches(userId).find((w) => w.source === src);
    if (old) removeWatch(old);
    push(userId, { type: 'state', state: 'arming', detail: ARMING });

    // A disarm of all the user's watches, a newer arm on this source or the kill switch
    // removes or replaces this entry, which cancels the arm. While it's here, arming() lists it.
    const key = `${userId}|${src}`;
    const gen = ++armGen;
    arming.set(key, { userId, source: src, gen });
    const current = () => arming.get(key)?.gen === gen;

    try {
      // Baseline from a fresh fetch, retried on any non-fatal error (a network one, or one
      // readGo doesn't recognise) so a flaky moment doesn't turn an old search into a "new"
      // one. "No last …" is not an error: it arms on an empty baseline.
      let base;
      for (let i = 0; i < BASELINE_TRIES && current(); i++) {
        base = readGo(src, await fetchJson(src, gooId), fld);
        if (!base.error || base.fatal) break;
      }
      if (!current()) return { ok: false, error: 'Disarmed', fatal: false }; // superseded: say nothing more
      arming.delete(key);
      if (paused()) return refuse(userId, PAUSED, false); // switched on while the baseline was in flight
      if (base.error) {
        log({ userId, deviceId, source: src, field: fld }, 'goo_error', { detail: { error: base.error } });
        return base.fatal ? refuse(userId, base.error, true) : refuse(userId, `${base.error}. Not armed.`, false);
      }

      const w = { watchId: newId(), userId, deviceId, gooId, source: src, field: fld, armedAt: now(), baseline: base.sig, settle: null };
      w.maxTimer = setTimer(() => disarm(userId, 'max_time', w.watchId), maxArmMinutes * 60_000);
      watchById.set(w.watchId, w);
      join(w);
      push(userId, { type: 'state', state: 'armed', detail: WAITING, watchId: w.watchId });
      startGrace(userId); // the phone may have dropped while the baseline was in flight
      return { ok: true, watchId: w.watchId };
    } finally {
      // An unexpected throw mid-baseline still ends this arm's entry, unless a newer arm owns it.
      if (current()) arming.delete(key);
    }
  }

  async function peek({ gooId, source, field }) {
    const src = sourceKey(source);
    const p = pollers.get(`${gooId}|${src}`);
    const json = p?.last && now() - p.last.at < PEEK_FRESH_MS ? p.last.json : await fetchJson(src, gooId);
    const { value, error } = readGo(src, json, fieldKey(src, field));
    return { value, error };
  }

  function setKillSwitch(on) {
    killed = Boolean(on);
    if (!killed) return;
    // Everyone with a watch or an arm in flight, each phone told once (see disarm).
    const users = new Set([...watchById.values(), ...arming.values()].map((x) => x.userId));
    for (const userId of users) disarm(userId, 'kill_switch');
  }

  // Shutdown (and tests): every timer cleared and all state dropped, silently.
  function stopAll() {
    for (const p of pollers.values()) {
      p.stopped = true;
      p.subs.clear(); // a poll mid-loop skips the rest (see tick)
      if (p.timer) clearTimer(p.timer);
    }
    for (const w of watchById.values()) clearTimer(w.maxTimer);
    for (const t of graceTimers.values()) clearTimer(t);
    for (const mine of held.values()) for (const { timer } of mine.values()) clearTimer(timer);
    for (const m of [pollers, watchById, delivers, graceTimers, held, arming]) m.clear();
    killed = false;
  }

  return {
    arm,
    disarm,
    attach(userId, deliver) {
      delivers.set(userId, deliver);
      clearGrace(userId);
    },
    detach(userId) {
      delivers.delete(userId);
      startGrace(userId);
    },
    ack,
    pending: (userId) => [...(held.get(userId)?.values() ?? [])].map(({ item }) => ({ ...item })),
    watches: (userId) => userWatches(userId).map(({ watchId, source, field, armedAt }) => ({ watchId, source, field, armedAt })),
    // The sources of the user's arms still reading their baseline (one entry per source).
    arming: (userId) => [...arming.values()].filter((a) => a.userId === userId).map((a) => a.source),
    count: (userId) => userWatches(userId).length,
    peek,
    live: () => [...watchById.values()].map((w) => ({
      userId: w.userId, gooId: w.gooId, source: w.source, field: w.field, armedAt: w.armedAt, subscribers: w.poller.subs.size,
    })),
    setKillSwitch,
    stopAll,
  };
}
