# Task 7 — controller rulings (binding where the brief is silent)

These rulings are requirements decided by the controller, and they settle what the brief leaves open. The brief is still the primary source. Where a ruling names a user decision, it is not negotiable.

## Factory inputs
- `createSession({ db, hub, registry, limiter, logEvent, getSettings, now, ip, send, close, connId, setTimer = setTimeout, clearTimer = clearTimeout, gooConfigured = true })`
  - `send(msg)` takes a plain object. The caller (Task 10) does the JSON serialisation and checks the socket state. The session never sends after it has called `close()`, or after `onClose()` has run.
  - `close(code)` closes the socket with that code.
  - `ip` is a string or null. `connId` is unique per connection.
  - `getSettings` is a zero-arg function returning the Task 3 shape.
  - `hub` is the Task 6 watch hub. The hub owns every watch-state push: `state` arming/armed/error/idle and `fired`. The session never pushes watch state, apart from its own refusals before it calls the hub.
  - `gooConfigured = false` means the server has no `GOO_PARTNER_UA`. Task 10 passes it. In that case `arm` is refused with `state error "Goo isn't configured on the server"` and `peek` with `peekResult { value: null, error: "Goo isn't configured on the server" }`. Both are refused before any limit or hub call.
- `createEventLog({ db, getSettings, now }) → logEvent(ev)`
  - `ev` is `{ type, userId?, deviceId?, ip?, source?, field?, value?, detail?, connId? }`.
  - It writes `addEvent(db, { ts: now(), type, userId, deviceId, ip, source, field, value, detail })`. `value` is the given value only while `getSettings().storeValues` is on, else null.
  - `auth_ok` is logged at most once per `connId`. Remember connIds in an insertion-ordered Set capped at 10,000 entries, evicting the oldest. An `auth_ok` without a connId is always logged.
  - It never throws. A failed write is caught and reported with `console.error('event log failed:', ev.type, err.message)`, metadata only: no value, no detail.
- `createRegistry()`:
  - `claim(userId, deviceId, session)` stores the session and returns the previously stored session if it is a different object. Otherwise it returns null.
  - `get(userId)` returns the session or null.
  - `release(userId, session)` deletes the entry only if it holds that same session, and returns a boolean.
  - `all()` returns `[{ userId, deviceId, session }]`.

## The session object
- `createSession` returns one object: `{ open(), onMessage(text), onClose(), pushAccount(), kick(reason, detail), replaced(), ip, deviceId, userId }`. `deviceId` and `userId` are null until authenticated. Make them read-only getters or plain fields kept up to date.
  - `replaced()` marks the session closed and calls its own `close(4003)`. It touches neither the hub nor the registry.
  - `kick(reason, detail)` is a no-op once closed. Otherwise it sends `{ type: 'refused', reason, detail: detail ?? '' }`, calls `close(4401)` and marks the session closed.
  - `pushAccount()` is a no-op unless authenticated and open. It re-reads the user and sends `{ type: 'account', account }`.
- `account` is `{ name, email, status, gooId: user.goo_id, gooIdLocked: user.goo_id_locked_at != null }`.

## Connection lifecycle
- `open()`:
  - Sets `nonce = newNonce()` from server/auth.js and sends `{ type: 'challenge', nonce }`.
  - Starts the auth timer: after 10,000 ms, if the session is still unauthenticated and open, it marks the session closed and calls `close(4002)`.
- The nonce is used at most once and never taken from the client. The first `activate`/`auth` consumes it by setting it to null before verifying.
- `onMessage(text)`, in this order:
  1. Ignore the message if the session is closed.
  2. If `text === '{"type":"ping"}'`, or the parsed message has `type: 'ping'`, send `{ type: 'pong' }`. This works before or after auth.
  3. If the text is not a string, fails `JSON.parse`, is not a plain object, or has no string `type`, send `{ type: 'error', reason: 'bad_message' }`.
  4. Not authenticated: `activate`/`auth` are handled. Any other type gets `{ type: 'error', reason: 'not_authenticated' }`, and the socket stays open until the auth timeout. Don't close on this: a client race must not look like an account refusal.
  5. Authenticated: `setGooId`, `peek`, `arm`, `disarm` and `ack` are handled. `activate`, `auth` and unknown types get `error { reason: 'bad_message' }`.
- Field typing:
  - For `arm`/`peek`, a non-string `source`/`field` is treated as absent.
  - For `disarm`, a present but non-string `watchId` gets `error bad_message`.
  - For `ack`, a non-string `id` gets `error bad_message`.
  - For `setGooId`, a non-string `gooId` gets `gooIdResult { ok: false, reason: 'invalid' }`.
- `onClose()` is idempotent:
  - It clears the auth timer and marks the session closed.
  - If the session is authenticated and `registry.get(userId) === this session`, it calls `registry.release(userId, session)` and `hub.detach(userId)`. Otherwise it does nothing more.
  - This cleanup runs even if `kick`/`replaced` already marked the session closed.

## activate / auth
- The per-IP guard (below) runs first.
- `activate`: call `activate(db, { code, publicKey, name, email, platform, nonce, sig, ip, now: now() })`. On `{ ok: true, userId, deviceId }`, enter the authenticated state. Log no `auth_ok`, because Task 4 already logs `activated`.
- `auth`: call `authenticate(db, { deviceId, nonce, sig, now: now(), ip })`. On `{ ok: true, user, device }`, log `{ type: 'auth_ok', userId, deviceId, ip, connId }`, then enter the authenticated state.
- On any refusal `{ ok: false, reason, detail }`:
  - Record one failure for the IP.
  - Send `{ type: 'refused', reason, detail: detail ?? '' }`.
  - Call `close(4401)` and mark the session closed.
- Entering the authenticated state happens in one synchronous block, in this order:
  1. Clear the auth timer.
  2. Call `touchDevice(db, deviceId, { now: now(), ip })` and `touchUser(db, userId, now())`.
  3. Call `previous = registry.claim(userId, deviceId, session)`. If there is a previous session, call `previous.replaced()`.
  4. Send `welcome`: `{ type: 'welcome', deviceId, account, limits: effectiveLimits(getSettings(), user.limits), killSwitch: getSettings().killSwitch, watches: hub.watches(userId), pending: hub.pending(userId) }`. `getUser` already parses `limits`.
  5. Call `hub.attach(userId, deliver)`, where `deliver(msg)` returns false when closed and otherwise calls `send(msg)` and returns true.

## Per-IP failed-auth guard (USER DECISION 2026-12-24)
- After 20 failed `activate`/`auth` attempts from one IP within 15 minutes, refuse every further attempt from that IP for the rest of the window. Write ONE `limit_hit` event per window, not a row per attempt.
- Key: `authfail:${ip ?? 'unknown'}`. Window W is 900,000 ms. Max is 20.
- Before calling `activate`/`authenticate`, check `limiter.count(key, W) >= 20`. If the IP is over the limit:
  - Log once per window: `if (limiter.hit('authfail-logged:' + (ip ?? 'unknown'), 1, W)) logEvent({ type: 'limit_hit', ip, connId, detail: { which: 'authFailures' } })`.
  - Send `{ type: 'refused', reason: 'too_many_attempts', detail: '' }` and call `close(4401)`.
  - The nonce is consumed. `activate`/`authenticate` are NOT called, so no auth_fail or code_reuse rows are written.
- After an `activate`/`authenticate` refusal, call `limiter.hit(key, 20, W)` to record the failure. Successes neither count nor reset the count.
- Add `count(key, windowMs) → number` to `createLimiter` in server/limits.js:
  - It returns the key's hits within the window and records nothing.
  - It prunes that key's expired hits and deletes the key when it is empty, consistent with the existing sweep.
  - Test it in tests/server-settings.test.mjs, where the limiter tests live.

## setGooId
- `setGooId(db, userId, gooId, now())` returns `'ok'|'invalid'|'locked'|'taken'`. The repo trims and lowercases the ID.
- `'ok'`:
  - Log `{ type: 'goo_id_set', userId, deviceId, ip, detail: { gooId: <stored id> } }`.
  - Send `{ type: 'gooIdResult', ok: true, reason: null }`.
  - Then `pushAccount()`, so the client sees the stored lowercase ID and the lock.
- `'taken'`:
  - Set `other = findUserByGooId(db, gooId)`.
  - Log `{ type: 'goo_id_taken', userId, deviceId, ip, detail: { gooId: <trimmed lowercased id>, otherUserId: other?.id ?? null } }`.
  - Send `{ type: 'gooIdResult', ok: false, reason: 'taken' }`.
- `'invalid'` or `'locked'`: send `{ type: 'gooIdResult', ok: false, reason }`.

## arm
1. Re-read the user with `getUser`, because the admin may have changed the Goo ID or limits. With no `goo_id`, send `{ type: 'state', state: 'error', detail: 'Set your Goo ID first' }` and stop.
2. If `!gooConfigured`, send `state error "Goo isn't configured on the server"` and stop.
3. Coerce `source`/`field` with the hub's rule: an unknown source becomes `'last'`, and an invalid field becomes `defaultFieldFor(source)`. Use the coerced values from here on. Set `lim = effectiveLimits(getSettings(), user.limits)`.
4. maxWatches (ruling R6):
   - The session keeps a Set of the sources it has an arm in flight for. Add the source before `await hub.arm`, and delete it in a `finally`.
   - Let `others` be the distinct sources among `hub.watches(userId)` and the in-flight set, excluding the requested source. If `others.size >= lim.maxWatches`, send `{ type: 'limit', which: 'maxWatches' }`, log `{ type: 'limit_hit', userId, deviceId, ip, source, field, detail: { which: 'maxWatches' } }` and stop.
   - Counting in-flight arms closes the race where two concurrent arms on different sources both pass a `maxWatches: 1` check, because `hub.count` counts only finished watches.
   - A same-source re-arm is not refused, because the hub replaces it (or supersedes the in-flight one).
5. armsPerHour: if `!limiter.hit('arm:' + userId, lim.armsPerHour, 3_600_000)`, send `limit { which: 'armsPerHour' }`, log `limit_hit` the same way and stop.
6. Call `res = await hub.arm({ userId, deviceId, gooId: user.goo_id, source, field, maxArmMinutes: lim.maxArmMinutes })`. The hub pushes the states and refuses on the kill switch itself. If `res.ok`, log `{ type: 'arm', userId, deviceId, ip, source, field, detail: { watchId: res.watchId } }`.

## peek
1. Re-read the user. With no `goo_id`, send `{ type: 'peekResult', value: null, error: 'Set your Goo ID first' }` and stop.
2. If `!gooConfigured`, send `peekResult { value: null, error: "Goo isn't configured on the server" }` and stop.
3. If the kill switch is on (`getSettings().killSwitch`), send `peekResult { value: null, error: 'Goo is paused by PeriPrint right now' }` and stop. A peek is Goo traffic, and this check comes before the limiter so a pause consumes no budget.
4. Coerce `source`/`field` as for arm. If `!limiter.hit('peek:' + userId, lim.peeksPerMinute, 60_000)`, send `limit { which: 'peeksPerMinute' }`, log `limit_hit` and stop.
5. Call `r = await hub.peek({ gooId: user.goo_id, source, field })`. If the session is still open, send `{ type: 'peekResult', value: r.value ?? null, error: r.error ?? null }`. Always log `{ type: 'peek', userId, deviceId, ip, source, field, value: r.value ?? null, detail: r.error ? { error: r.error } : null }`.

## Unexpected errors
- `onMessage` must never return a rejected promise or throw. Wrap each handler. On an unexpected exception:
  - Send `{ type: 'error', reason: 'server_error' }` if the session is still open.
  - Write `console.error('session error:', <message type>, err.message)`, metadata only.
  - Keep the socket open.
- The hub's `arm`/`peek` never reject because of a fetch (Task 6 maps a rejected fetch to `go_unreachable`). This guard is for anything else, so that Task 10's ws handler can never see an unhandled rejection.

## disarm / ack
- `disarm`: call `hub.disarm(userId, 'user', watchId)`. With `watchId` undefined, the hub disarms all the user's watches. The hub pushes and logs.
- `ack`: call `hub.ack(userId, id)`.

## Close codes
- 4002: auth timeout.
- 4003: replaced by a newer session of the same user.
- 4401: refused or kicked. It is always preceded by `refused { reason, detail }`.

## Tests (use real Tasks 2–6 modules)
- Setup:
  - An in-memory `openDb()`.
  - Real `createWatchHub` with a scripted fake `goo.fetchSource`.
  - A manual fake clock for both hub and session timers.
  - Real P-256 keys via `node:crypto`: `generateKeyPairSync('ec', { namedCurve: 'P-256' })`, the SPKI DER as base64url, and `sign('sha256', Buffer.from('periprint-auth:' + nonce), { key, dsaEncoding: 'ieee-p1363' })` as base64url.
  - Read the nonce from the captured `challenge`.
- Cover every brief case, plus:
  - Per-IP guard:
    - 20 failures and then the 21st attempt is refused with `too_many_attempts`, with no new auth_fail rows.
    - Two blocked attempts produce exactly one `limit_hit`.
    - Attempts are processed again after the window.
    - Another IP is unaffected.
  - `limiter.count` unit tests.
  - Welcome contents: limits including a per-user override, killSwitch, watches and pending.
  - maxWatches 1: a same-source re-arm replaces rather than refuses, and a different source gets `limit maxWatches`.
  - `peeksPerMinute`. A peek during the kill switch gets the text and consumes no budget.
  - `gooConfigured: false` refuses both arm and peek.
  - bad JSON gets `bad_message`. An authenticated-only message before auth gets `not_authenticated` and the socket stays open. A second `auth` after success gets `bad_message`.
  - `onClose` of a replaced session does not detach the hub.
  - `kick` sends `refused` and closes 4401. `pushAccount` sends updated fields.
  - `auth_ok` once per connection: the throttle test logs twice with the same connId and gets one row.
  - A failing `createEventLog` write does not throw. Use a closed DB and stub `console.error` so the output stays clean.

## Rulings added after the first implementation (equally binding)
- R53: Arms in flight are tracked as a count per source, not a plain Set. This way a superseded same-source arm that finishes first does not drop the source while the newer arm is still in flight. The maxWatches check counts sources with a count above 0.
- `replaced()` is a no-op once the session is closed, the same as `kick`.
- R54: `arm` also checks the kill switch in the session.
  - The check runs after the no-Goo-ID and `gooConfigured` checks, and BEFORE maxWatches/armsPerHour.
  - If `getSettings().killSwitch` is on, the session sends `{ type: 'state', state: 'error', detail: 'Goo is paused by PeriPrint right now' }` and stops. It neither hits the limiter nor calls the hub.
- R55 amends "Unexpected errors" for the auth phase. On an unexpected exception while handling `activate`/`auth`, the session:
  - sends `{ type: 'error', reason: 'server_error' }` if it is still open;
  - reports via `console.error`, metadata only;
  - calls `close(1011)` and marks itself closed.

  Handlers that run after auth keep the socket open. `onClose` releases the registry slot only if this session owns it.
- R56:
  - `peekResult.error` is `r.error || null`, so an empty string becomes null.
  - `disarm { watchId: null }` is treated as absent, meaning disarm all. Any other non-string `watchId` gets `bad_message`.
- R59 (amends R6/R53): maxWatches counts in-flight arms from the hub, not per session.
  - It counts distinct sources among `hub.watches(userId)` and the hub's in-flight arms, excluding the requested source.
  - The in-flight arms come from the new `hub.arming(userId) → [source, …]`. That reads the hub's arming map, which is updated synchronously on supersede, disarm and kill switch. The hub releases its entry in a `finally`, but only while the entry is still that arm's generation.
  - The session's own in-flight tracking is removed.
- R60: after a successful `activate`, the session re-reads the user.
  - If the status is not `active`, it sends `refused { reason: status, detail: status_reason ?? '' }` and calls `close(4401)`. It does not enter the authenticated state.
  - This refusal counts as a failure for the per-IP guard.
- One coercion rule: `sourceKey`/`fieldKey`, or equivalently named helpers exported from src/integrations/goSources.js, are used by both the hub and the session.
- R61 (USER DECISION 2026-12-25): refusals are still sent every time, but logging is throttled and the message rate is capped.
  - `limit_hit` for maxWatches, armsPerHour and peeksPerMinute is logged only when `limiter.hit('limit-logged:' + userId + ':' + which, 1, 900000)` passes.
  - `goo_id_taken` is logged only when `limiter.hit('taken-logged:' + userId, 1, 900000)` passes.
  - Message cap: the session counts every frame, including pings and pre-auth messages, in a sliding window of 60 s.
    - On the 61st message, it sends `{ type: 'error', reason: 'rate_limited' }`, calls `close(1008)` and marks itself closed.
    - It logs one `limit_hit { which: 'messages' }` per user per 15 minutes. Before auth, the key is the IP: `limit-logged:ip:<ip|unknown>:messages`.
