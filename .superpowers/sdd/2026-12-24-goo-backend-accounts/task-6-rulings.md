# Task 6 — controller rulings (binding where the brief is silent)

These are requirements decided by the controller. The brief is still the primary source; these settle what it leaves open.

## Inputs the hub receives
- `goo.fetchSource(source, gooId) → Promise<object>`: Go's parsed JSON or a synthetic `{ error: 'go_redirected'|'go_challenged'|'go_unreachable'|'go_bad_json', status? }` (Task 5). Never rejects for valid input.
- `readGo(source, json, field) → { sig, value, error, fatal, net? }` from src/integrations/goSources.js. `sig` and `error`/`fatal`/`net` do not depend on `field`; `value` does.
- `getSettings()` is a ZERO-ARG function returning `{ pollMs, killSwitch, firedHoldMinutes, graceSeconds, ... }` (Task 3 shape). Read it when you need a value (pollMs on each tick).
- `logEvent(ev)` takes `{ type, userId, deviceId, source, field, value?, detail? }` (ts/ip are added by the caller's logger). The hub always passes the value; the logger drops it when storeValues is off.
- `newId()` returns a unique string (watch ids and fired ids).
- `setTimer(fn, ms) → handle`, `clearTimer(handle)`, `now() → ms`.

## Source / field coercion (same as GoWatcher.arm)
- An unknown `source` becomes `'last'`; a field not valid for the source becomes `defaultFieldFor(source)`. Applies to `arm` and `peek`.

## Who pushes what
- The hub owns every watch-state push, through the user's `deliver` (if attached; a `false`/missing deliver just means the push is lost — pending values are the only thing kept):
  - arm start: `{ type: 'state', state: 'arming', detail: 'Reading what’s there now…' }`
  - arm success: `{ type: 'state', state: 'armed', detail: 'Waiting for a new one…', watchId }`
  - arm failure: `{ type: 'state', state: 'error', detail }` with GoWatcher's texts: fatal → the readGo error; net → `${error}. Not armed.`; kill switch → `Goo is paused by PeriPrint right now`. arm() also returns `{ ok: false, error, fatal }`.
  - error tick: `{ type: 'state', state: 'armed', detail: `${error}. Still watching…`, watchId }` (every error tick, as GoWatcher); recovery: `state armed 'Waiting for a new one…'`.
  - fatal result: `{ type: 'state', state: 'error', detail: <readGo error>, watchId }` and the watch ends.
  - fire: ONLY `{ type: 'fired', id, value, source, field }` (no separate `state fired` push; the client derives it).
  - disarm: `state idle` (why 'user') or `state error` with these texts (include watchId):
    - grace: `Not armed: the connection was lost. Arm again.`
    - max_time: `Not armed: the time limit was reached. Arm again.`
    - admin: `Not armed: PeriPrint support disarmed this.`
    - kill_switch: `Goo is paused by PeriPrint right now`
    - suspended: `Not armed: your PeriPrint account is paused.`
- The session (Task 7) never pushes watch state itself except its own refusals before calling the hub.

## arm
- Order: refuse if the kill flag or `getSettings().killSwitch` is on (no fetch). Otherwise push `arming`, take the baseline with a FRESH `fetchSource` (up to 3 tries while the result is `net`), then: fatal → error; still net → `${error}. Not armed.`; otherwise create the watch with `baseline = sig`, push `armed` with watchId, start its max-time timer (`maxArmMinutes`), join (or create) the poller `${gooId}|${source}`, return `{ ok: true, watchId }`.
- Replacement: when the new watch is created, any existing watch of the same user on the same source is removed silently (its timers cleared, no push, no disarm event).
- Supersession: a `disarm` for that user (all watches, i.e. no watchId), a newer `arm` for the same user+source, or the kill switch turning on while an arm's baseline is in flight cancels that arm: it resolves `{ ok: false, error: 'Disarmed', fatal: false }`, creates no watch and pushes nothing more. (Use a per-user+source generation counter.)
- Re-check the kill switch after the baseline returns (it may have turned on meanwhile).

## Poller ticks
- One poller per `${gooId}|${source}`, created on first join, stopped (timer cleared, no more fetches) when its last subscriber leaves for any reason. A fetch in flight when the poller stops must not schedule another tick or fire anyone.
- Schedule the next tick after the current fetch completes (no overlapping fetches): delay = `errors ? Math.max(pollMs, Math.min(8000, pollMs * 2 ** Math.min(3, errors))) : pollMs` with `pollMs = getSettings().pollMs` read at scheduling time. (Identical to today's formula for pollMs ≤ 8000; never polls faster than pollMs.)
- Error handling is per poller: fatal → every subscriber ends with `state error <msg>`, one `goo_error` event per subscriber (detail `{ error }`), no `disarm` event; non-fatal error → errors++, push `${error}. Still watching…` to every subscriber, log `goo_error` per subscriber only on the first error of a streak (errors 0→1); success after errors → errors = 0 and push `Waiting for a new one…`.
- Ordering guard: each fetch carries a sequence number taken when it STARTS. A subscriber only evaluates results from fetches that started after it joined (its baseline fetch completed first). A tick that started before a subscriber joined must never fire for that subscriber (it would compare older Goo data against a newer baseline).
- Per subscriber (same rules as GoWatcher._tick): `r = readGo(source, json, sub.field)`; `fresh = r.sig && r.sig !== sub.baseline && r.value`; not fresh → clear its settle state; settle sources need the same `{ sig, value }` on two consecutive evaluated polls before firing.

## Fire
- Remove the watch (clear its max-time timer), leave the poller if last; create `{ id: newId(), value, source, field }` in the user's pending list with an expiry timer of `firedHoldMinutes`; `deliver({ type: 'fired', id, value, source, field })`; `logEvent({ type: 'fire', userId, deviceId, source, field, value })`.
- `ack(userId, id)` removes it (and its timer). Unknown ids are ignored. `attach` never re-delivers pending values (the session puts `pending(userId)` into `welcome`).

## attach / detach / grace
- `attach(userId, deliver)` sets the user's deliver (replacing any previous) and cancels a running grace timer. `detach(userId)` clears deliver and, if the user has at least one watch, starts a `graceSeconds` timer that disarms all the user's watches with why `grace`. Pending values survive detach.

## disarm(userId, why, watchId?)
- With watchId: only that watch; without: all the user's watches (and cancel in-flight arms). For each removed watch: clear timers, leave the poller, push per the texts above, log `{ type: 'disarm', userId, deviceId, source, field, detail: { why } }`. No watches → no-op (no push, no event).

## Kill switch
- `setKillSwitch(on)`: store the flag; when on, disarm every user's watches with why `kill_switch` and cancel in-flight arms. `arm()` refuses while the flag OR `getSettings().killSwitch` is true.

## peek({ gooId, source, field })
- Coerce source/field. If a poller for `${gooId}|${source}` has a result that completed less than 1000 ms ago (by `now()`), return `readGo(source, thatJson, field)` as `{ value, error }` without fetching; otherwise one `fetchSource` → `{ value, error }`. Peek does not touch any watch or the poller's state.

## live / watches / count / stopAll
- `watches(userId) → [{ watchId, source, field, armedAt }]`; `count(userId)`; `live() → [{ userId, gooId, source, field, armedAt, subscribers }]` one row per watch, `subscribers` = that watch's poller subscriber count.
- `stopAll()` clears every timer (polls, grace, max-time, pending expiry) and all state silently (no pushes, no events) — used on shutdown and in tests.

## Tests
- Use a manual fake clock: `setTimer` stores `{ due: now + ms, fn }`; an `advance(ms)` helper runs due timers in due order, awaiting each callback (and microtasks) before the next. Script `goo.fetchSource` per call (and let a test hold a fetch open with a deferred promise to exercise the ordering guard and supersession).
- Cover every brief test case, plus: the ordering guard (a tick started before a subscriber joined does not fire it); disarm during an in-flight arm cancels it; replacement of a same-source watch leaves exactly one watch; error streak logs goo_error once and pushes "Still watching…" then "Waiting for a new one…" on recovery; backoff delays (1000, 2000, 4000, 8000, 8000 with pollMs 1000); kill switch re-checked after the baseline.

## Rulings added after the first implementation (equally binding)
- R47: When a watch is created while the user has no deliver attached (the phone dropped while the baseline was in flight), the grace timer starts, unless it is already running. Otherwise a disconnected user's watch would poll until max time.
- R48: A failed arm on Goo logs ONE `goo_error` with detail `{ error }`. That means a fatal answer, or a net error still present after 3 tries. It is one event per failed arm, not one per try.
- R49: A poll that started before a watch joined has no effect on that watch at all. It cannot fire it, push an error or "Still watching…" to it, or end it on a fatal result. A fatal result that persists ends the watch on the next tick.
- R50: A rejected `goo.fetchSource` is treated as `{ error: 'go_unreachable' }` on every hub path: the poll, each arm baseline try, and peek. `arm()` and `peek()` therefore never reject because of a fetch, and the in-flight arm entry is always cleaned up.
- Accepted as built:
  - The kill-switch refusal returns `fatal: false`.
  - `stopAll()` also resets the internal kill flag. `getSettings().killSwitch` still refuses arms.
- R51 (amends "Supersession" above):
  - When `disarm(userId, why)` without a watchId, or `setKillSwitch(true)`, cancels an in-flight arm, the hub pushes that why's state for it: `user` → `state idle`; other whys → `state error` with that why's text.
  - That push carries no watchId, and no disarm event is logged.
  - The cancelled `arm()` still resolves `{ ok: false, error: 'Disarmed', fatal: false }`. A newer arm superseding an older one pushes nothing extra.
  - Within one `disarm`/`setKillSwitch` call, each user is told once. A user with watches gets only the per-watch pushes (with watchId). A user with only in-flight arms gets a single push.
  - `disarm` is a no-op only when the user has no watches AND no in-flight arms.
- USER DECISION (2026-12-25), which supersedes "baseline … up to 3 tries while the result is `net`":
  - Any non-fatal error at the arm baseline is retried, up to 3 tries in total. This covers both `net` errors and errors readGo doesn't recognise, such as unknown Go error JSON or a non-object body.
  - If the last result is fatal, the arm is refused with that error and `fatal: true`.
  - If the last result is a non-fatal error, the arm is refused with `${error}. Not armed.` and `fatal: false`, and one goo_error is logged.
  - "No last query" (`error: ''`) arms immediately with `baseline: ''`.
  - This deliberately differs from GoWatcher, which has a stale-fire gap and is deleted in Task 13.
- R52 amends "Replacement" above.
  - The user's existing watch on the same source is removed silently at ARM START: right after the pause check passes, before the 'arming' push. There is no push and no disarm event. This matches `GoWatcher.arm`, which calls `disarm(true)` first.
  - A failed, cancelled or superseded re-arm therefore leaves no watch on that source. Watches on other sources are untouched.
- Hardening rulings from review cycle 2:
  - The tick's catch-all reports `console.error('watch hub: poll failed', e?.name, e?.message)`, metadata only.
  - The subscriber loop re-checks `p.subs.has(w)` before evaluating each watch.
  - `disarm` throws `TypeError('unknown disarm reason')` for a `why` outside the six, before changing anything.
  - The test harness's fake `setTimer` rejects non-finite or negative delays.
