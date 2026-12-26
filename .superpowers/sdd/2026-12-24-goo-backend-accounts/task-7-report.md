# Task 7 report: WebSocket session protocol and registry

**Status:** DONE_WITH_CONCERNS (all requirements met; the concerns are small and listed below for the controller to decide)

**Commit:** `8b18fae feat(server): WebSocket session protocol and registry` (BASE d76fbb5), on `amirb401/PeriPrint`, not pushed. No network calls anywhere. The tests drive a real hub through a scripted fake `goo.fetchSource` on a manual fake clock.

## What I implemented

### `server/session.js` (322 lines): `createRegistry()` and `createSession(...)`

**Registry**
- `claim(userId, deviceId, session)` returns the previously stored session when it is a different object, otherwise null.
- `get(userId)` returns the session or null.
- `release(userId, session)` deletes the entry only if it holds that same session, and returns a boolean.
- `all()` returns `[{ userId, deviceId, session }]`.

**Factory**
- Exactly the ruling's inputs: `{ db, hub, registry, limiter, logEvent, getSettings, now, ip, send, close, connId, setTimer = setTimeout, clearTimer = clearTimeout, gooConfigured = true }`.
- It returns `{ open, onMessage, onClose, pushAccount, kick, replaced }`, plus read-only getters `ip`, `userId` and `deviceId`. `userId` and `deviceId` are null until auth.

**Sending and closing**
- Everything goes through `out()` or `deliver()`. Both check `closed`, so nothing is sent after the session calls `close()` or after `onClose()`.
- `shut(code)` marks the session closed, clears the auth timer, then calls `close(code)`.

**`open()`**
- Sets `nonce = newNonce()` and sends `challenge`.
- Starts the 10,000 ms auth timer. When it fires, it closes with 4002, but only if the session is still unauthenticated and open.

**`onMessage`**
- Follows the ruling's exact order:
  1. Closed: ignore.
  2. The exact ping string, or a parsed `type: 'ping'`: send `pong`, before or after auth.
  3. Not a string, bad JSON, not a plain object, or no string `type`: `bad_message`.
  4. Before auth: only `activate` and `auth` are handled. Anything else gets `not_authenticated`, and the socket stays open.
  5. After auth: `setGooId`, `peek`, `arm`, `disarm` and `ack` are handled. Everything else, including `activate` and `auth`, gets `bad_message`.
- Dispatch uses `Object.hasOwn` on handler tables, so `toString` and `__proto__` are rejected.
- `onMessage` is async, and its whole body sits inside try/catch:
  - An unexpected error sends `server_error` (only while open), writes `console.error('session error:', <handler type>, err.message)` and keeps the socket open.
  - It never throws and never rejects.
- Field typing follows the ruling:
  - A non-string source or field for arm/peek is treated as absent, using the hub's coercion copied verbatim.
  - A present but non-string `watchId` on disarm gets `bad_message` (JSON `null` counts as present).
  - A non-string `id` on ack gets `bad_message`.
  - A non-string `gooId` on setGooId gets `gooIdResult invalid`.

**activate / auth**
1. The nonce is consumed first (`takeNonce()` sets it to null). It is never taken from the client.
2. The per-IP guard runs.
3. Then `activate()` or `authenticate()` runs.
- A refusal records one IP failure (`limiter.hit(authfail:<ip>, 20, 900000)`), then sends `refused { reason, detail ?? '' }` and closes with 4401.
- Auth success logs `auth_ok` with `connId`. Activation logs no `auth_ok`, because Task 4 already logs `activated`.

**Authenticated state**
- Entered in one synchronous block, in the ruling's order:
  1. Clear the timer.
  2. `touchDevice` and `touchUser`.
  3. `registry.claim`, then `previous.replaced()`.
  4. `welcome` (account, `effectiveLimits(settings, user.limits)`, `killSwitch`, `hub.watches`, `hub.pending`).
  5. `hub.attach(userId, deliver)`.

**Per-IP guard (USER DECISION)**
- If `limiter.count('authfail:'+(ip ?? 'unknown'), 900000) >= 20`, the attempt is refused with `too_many_attempts` and closed with 4401.
- In that case `activate()` / `authenticate()` are NOT called, so no `auth_fail` or `code_reuse` rows are written.
- Exactly one `limit_hit { which: 'authFailures' }` is written per window, gated by `limiter.hit('authfail-logged:'+…, 1, W)`.

**setGooId**
- `ok`:
  - Logs `goo_id_set` with the stored ID, re-read from the DB.
  - Sends `gooIdResult {ok:true, reason:null}`.
  - Then calls `pushAccount()`.
- `taken`:
  - Logs `goo_id_taken { gooId: trimmed+lowercased, otherUserId: findUserByGooId(...)?.id ?? null }`.
  - Sends `gooIdResult taken`.
- `invalid` or `locked`: sends `gooIdResult` with that reason.

**arm** (ruling steps 1–6, in order)
1. Re-read the user. With no Goo ID, send `state error 'Set your Goo ID first'`.
2. If `!gooConfigured`, send `state error "Goo isn't configured on the server"`.
3. Coerce source and field, and take the effective limits.
4. maxWatches: distinct sources among `hub.watches` and the in-flight arms, excluding the requested source.
5. armsPerHour: `limiter.hit('arm:'+userId, …, 3_600_000)`.
6. `await hub.arm(...)` inside try/finally. If `res.ok`, log `arm { watchId }`.
- Each limit refusal sends `limit { which }` and logs `limit_hit` with source, field and `detail { which }`.

**peek** (ruling steps 1–5)
1. No Goo ID: `peekResult { value: null, error: 'Set your Goo ID first' }`.
2. Not configured: the not-configured text.
3. Kill switch on (`getSettings().killSwitch`): the pause text. This is checked before the limiter, so it costs no budget.
4. `peeksPerMinute`: `limit` and `limit_hit` when over.
5. `await hub.peek`:
   - `peekResult { value: r.value ?? null, error: r.error ?? null }` is sent only while the session is open.
   - `peek` is always logged, with the value and `detail { error }` or null.

**disarm / ack**
- `hub.disarm(userId, 'user', watchId)` and `hub.ack(userId, id)`.

**onClose / kick / replaced / pushAccount**
- `onClose` is idempotent:
  - It clears the timer and marks the session closed.
  - It releases the slot and calls `hub.detach` only when `registry.get(userId) === session`.
  - It runs even after `kick` or `replaced`.
- `kick(reason, detail)`: a no-op once closed. Otherwise it sends `refused` and closes with 4401.
- `replaced()`: closes with 4003 and leaves the hub and registry alone.
- `pushAccount()`: a no-op unless authenticated and open. It re-reads the user and sends `account`.

### `server/events.js` (32 lines): `createEventLog({ db, getSettings, now }) → logEvent(ev)`
- Writes `addEvent(db, { ts: now(), type, userId, deviceId, ip, source, field, value, detail })`.
- `value` is kept only while `getSettings().storeValues` is on, else null. Settings are read only when there is a value to decide on.
- `auth_ok` is written at most once per `connId`:
  - The connIds live in an insertion-ordered Set capped at 10,000, and the oldest is evicted first.
  - An `auth_ok` without a connId is always logged.
- It never throws. A failure writes `console.error('event log failed:', ev?.type, err?.message)`, metadata only.

### `server/limits.js`: `count(key, windowMs)`
- Returns the key's hits within the window and records nothing.
- Prunes that key's expired hits, and deletes the key when it is empty, as the sweep does.

## Tests and results

### `tests/server-session.test.mjs`: 32 tests
**Setup**
- An in-memory DB with real settings, event log, limiter, registry and `createWatchHub`.
- One manual fake clock drives both the hub and the session auth timers.
- A scripted `goo.fetchSource`, which supports held answers.
- Real P-256 keys (`generateKeyPairSync`, SPKI DER base64url, `sign(..., { dsaEncoding: 'ieee-p1363' })` base64url). The nonce is read from the captured `challenge`.
- The `afterEach` hook asserts that no timer callback threw.

**Brief cases** (exact names):
- `activate → welcome with deviceId, account.gooId null`
- `messages before auth are refused`
- `auth timeout closes 4002`
- `setGooId: ok, then locked; '  12 ' trimmed; another user's id → taken + goo_id_taken event` (Review Focus 4)
- `arm without gooId → state error`
- `arm over armsPerHour → limit`
- `second session for the same user: first closed 4003, fired goes to the second` (Review Focus 3)
- `suspended user → refused suspended with reason, close 4401`
- `storeValues off → fire event has value null`
- `ping → pong without auth`

**Ruling cases**
- Per-IP guard:
  - After 20 failures the 21st attempt gets `too_many_attempts` with no new `auth_fail` rows, even with a valid signature. Activation is also blocked: there is no `code_reuse` row and no code is spent. A null IP counts under `unknown`.
  - Two blocked attempts write exactly one `limit_hit`. Another IP is unaffected. Attempts are checked again after the window. A success neither counts nor resets the count (10 failures, a success, then 10 more failures are all checked). A new window writes one more `limit_hit`.
- Welcome contents: limits with a per-user override plus a global setting, `killSwitch`, `watches` and `pending`.
- maxWatches 1: a same-source re-arm replaces, and a different source gets `limit maxWatches`, with a `limit_hit` row and `arm` rows. The test also covers coercion and confirms that an arm the hub refuses writes no `arm` event.
- `peeksPerMinute`, and a kill-switch peek gets the text and uses no budget. Also covers peek events, source and field coercion, the window sliding, and Goo's error appearing in the result and in the event detail.
- `gooConfigured: false` refuses arm and peek before any limiter or hub call. A missing Goo ID is reported first.
- Bad JSON, non-objects and binary frames get `bad_message`. An authenticated-only message before auth gets `not_authenticated` and the socket stays open. A second `auth` after success gets `bad_message`, as do `activate`, unknown types and badly typed fields.
- `onClose` of a replaced session does not detach the hub (no grace disarm after 61 s). The owner's close does detach (grace disarm).
- `kick` sends `refused` and closes 4401. `pushAccount` sends updated fields. Also checked: nothing is sent after a kick, including the hub's push (`deliver` returns false), and the value stays pending.
- Event log:
  - The auth_ok throttle: the same connId twice gives one row, and auth_ok without a connId is always logged.
  - The 10,000-connection cap evicts the oldest.
  - `storeValues` and the row shape.
  - A failing write (closed DB) does not throw, and stdout gets metadata only. `console.error` is stubbed.

**Extra tests from the review list**
- Registry semantics.
- Welcome and attach in one synchronous block: a hub push right after an un-awaited `auth` reaches the new socket.
- disarm and ack reach the hub. After an ack, the next welcome has no pending value.
- The nonce is used at most once and never comes from the client: a client-chosen nonce is refused, and a nonce consumed by an attempt that failed unexpectedly cannot be reused.
- `server_error` keeps the socket open and `onMessage` never rejects.
- A hub.arm that throws still releases its in-flight source (the `finally`).
- A superseded same-source arm keeps its source counted while the newer arm is in flight.
- A peek still in flight when the socket closes sends nothing and is still logged.

### `tests/server-settings.test.mjs`: 2 new limiter tests
- `limiter count: the hits within the window, recording nothing`
- `limiter count: prunes only that key, and deletes it once empty`

### Mutation check (self-review)
I broke one guarantee at a time and confirmed that a test fails, then restored the file. All of these are caught:
- In-flight tracked as a Set instead of a count.
- No `finally`.
- A reusable nonce.
- Detach without the ownership check.
- Attach after an await.
- Sending after close.
- `deliver` ignoring close.
- No guard.
- `limit_hit` written every time.
- Successes counting.
- The kill-switch check placed after the limiter.
- `not_authenticated` closing the socket.
- `replaced` not closing.
- No auth timer.
- The same source counted for maxWatches.
- No in-flight count.
- `onMessage` rethrowing.
- Event log: values always kept, no throttle, throttling without a connId, no cap, throwing on failure.
- `limiter.count`: recording a hit, keeping an empty key, ignoring the window.

One gap turned up: "sending after close" was not caught at first. I added the in-flight-peek test, and now it is.

## TDD evidence

**RED:** `node --test tests/server-session.test.mjs tests/server-settings.test.mjs`
```
# Error [ERR_MODULE_NOT_FOUND]: Cannot find module '...\server\events.js' imported from ...\tests\server-session.test.mjs
not ok 1 - tests\\server-session.test.mjs
not ok 10 - limiter count: the hits within the window, recording nothing
  error: 'l.count is not a function'
not ok 11 - limiter count: prunes only that key, and deletes it once empty
  error: 'l.count is not a function'
# tests 13
# pass 10
# fail 3
```

**GREEN:** the same command, after implementing: `# tests 43 / # pass 43 / # fail 0`. After the in-flight-peek test was added, on the committed tree:
```
# tests 44
# suites 0
# pass 44
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1025.3609
```

**`npm test`** on the committed tree:
```
# tests 327
# suites 0
# pass 327
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14655.8243
```

**Warnings seen:** only the allowed ones.
- `ExperimentalWarning: SQLite is an experimental feature…`: once per SQLite test file (5 in `npm test`, 2 in the focused run).
- `ExperimentalWarning: The MockTimers API…`: once, from `tests/relay.test.mjs`.

No `session error`, `event log failed`, `watch hub` or unhandled-rejection output appears: every error path is stubbed. The session test file runs in about 0.85–1.0 s.

## Files changed
- `server/session.js` (new)
- `server/events.js` (new)
- `tests/server-session.test.mjs` (new)
- `server/limits.js` (+ `count`)
- `tests/server-settings.test.mjs` (+ 2 tests)

Nothing else changed. The Edit tool had rewritten the two edited files with CRLF. I converted them back to LF before committing, and the index is LF anyway (`* text=auto eol=lf`).

## Self-review findings
- All brief bullets and rulings are checked one by one, including the six focus points:
  - The nonce is used at most once.
  - Nothing is processed after close.
  - Only the slot owner detaches on `onClose`.
  - Welcome and attach run in one synchronous block.
  - The in-flight `finally`.
  - No rejections can escape `onMessage`.
- Each focus point has a test that fails if the guarantee breaks.
- Dispatch is prototype-safe (`Object.hasOwn`).
- The texts are verbatim from the rulings. `"Goo isn't configured on the server"` uses a straight apostrophe, as the ruling's bytes do.
- stdout logs are metadata only. The `session error` line logs only a known handler name, never the client's arbitrary `type`, values or Goo IDs.

## Concerns (for the controller to decide)
1. **The in-flight tracker is a per-source count (`Map`), not a plain `Set`.**
   - With a Set, a superseded same-source arm resolving first would delete the source from the Set while the newer same-source arm is still in flight. That reopens the maxWatches race (A on last, B on last supersedes A, A resolves, C on autofill would pass).
   - The keys with a count above 0 are exactly "the sources it has an arm in flight for". A test pins this.
2. **`replaced()` is a no-op once the session is closed.** The ruling states this for `kick` only. It avoids a second `close()` on a socket that is already closing, for example a session kicked but whose `onClose` hasn't arrived. Either way it touches neither the hub nor the registry.
3. **An arm during the kill switch uses one `armsPerHour` hit.**
   - The arm ruling has no kill-switch check in the session: the limiter runs, then the hub refuses with the pause text.
   - Peek explicitly avoids this. If the asymmetry is unwanted, a one-line check before the limiter in `onArm` would fix it.
4. **DB-failure edge cases, as ruled.**
   - An unexpected exception inside the authenticated-state block (for example a SQLite failure in `touchDevice` after `authenticate` succeeded) leaves the socket open with the auth timer already cleared. The ruling says to clear the timer first and keep the socket open on unexpected errors. Task 10's 50 s silence timeout covers a silent socket.
   - An unexpected exception during `activate`/`auth` consumes the nonce, so a retry on the same socket is refused with `bad_signature` and counts against the IP.
   - **Carry to Task 12:** after a `server_error` during auth, reconnect for a fresh challenge instead of retrying on the same socket.
5. **Wire details Task 12 should know** (literal per the rulings):
   - A successful `peekResult` carries `error: ''` (readGo's empty error), not null. "No last query" comes back as `{ value: '', error: '' }`.
   - `disarm { watchId: null }` gets `bad_message`; omit `watchId` to disarm all.

---

# Fix report: controller rulings R54–R56

**Commit:** `464fb61 fix(server): arm refuses during a pause, auth errors close 1011, peek/disarm wire (R54-R56); tests` (on top of `8b18fae`), on `amirb401/PeriPrint`, not pushed. No network calls. Files: `server/session.js` and `tests/server-session.test.mjs` only.

Accepted as built (no change): (1) arms in flight are counted per source; (2) `replaced()` is a no-op once the session is closed.

## Changes
- **R54: arm checks the kill switch in the session.**
  - The check runs after the "no Goo ID" and `gooConfigured` checks and before maxWatches/armsPerHour.
  - If `getSettings().killSwitch` is on, the session sends `{ type: 'state', state: 'error', detail: 'Goo is paused by PeriPrint right now' }` and stops: no limiter hit, no hub call.
  - The settings are read once and reused for `effectiveLimits`. The hub still refuses if the switch goes on while an arm's baseline is in flight.
- **R55: an unexpected exception while handling `activate`/`auth` closes the socket.**
  - `onMessage` records whether the dispatched handler came from the before-auth table.
  - On an exception it sends `server_error` (only while open) and writes `console.error('session error:', type, message)`, metadata only.
  - Then, for an activate/auth attempt that hasn't already closed, it calls `shut(1011)`: marks the session closed, clears the auth timer and calls `close(1011)`. This call is guarded so it can't reject.
  - Handlers that run after auth keep the socket open, as before.
  - The onClose cleanup is unchanged: it releases the slot and detaches the hub only while `registry.get(userId) === session`. That also covers a failure after `registry.claim`.
- **R56: two wire fixes.**
  - `peekResult.error` is `r.error || null`, so Goo's empty error becomes null. `value` is still `r.value ?? null`, and the peek event's detail is unchanged.
  - `disarm { watchId: null }` is treated as absent: the session calls `hub.disarm(userId, 'user', undefined)`, which disarms all. Any other non-string `watchId` still gets `bad_message`.

## Tests (tests/server-session.test.mjs: 35 tests, was 32)
- **New (R54):** `arm during the kill switch gets the pause text and uses no armsPerHour budget`.
  - Setup: armsPerHour 1 and the kill switch on.
  - With no Goo ID, the Goo ID error still comes first.
  - Two arms get the pause text, with no fetch, no limiter key and no `limit_hit`.
  - With the switch off, the next arm goes ahead (`arming`, then `armed`), and only the one after gets `limit armsPerHour`.
- **New (R55):** `an unexpected error while handling activate/auth replies server_error and closes 1011`.
  - A real SQLite write failure in `touchDevice`: a trigger `BEFORE UPDATE OF last_seen_at ON devices … RAISE(ABORT, 'disk I/O error')`. It fails before the slot is claimed:
    - The new connection gets `[server_error]` and closes 1011.
    - The open session keeps its slot and is not closed.
    - A later ping is ignored.
    - After `onClose`, the registry still holds only the original session.
  - The same applies to `activate`.
  - A failure before the check (the session's clock) also closes 1011.
  - `console.error` is stubbed, and the test asserts its metadata-only arguments.
- **New (R55):** `an auth failing after it claimed the slot closes 1011; its onClose releases the slot only while it owns it`.
  - The phone is armed. Connection d claims the slot (the phone is closed 4003), then fails while reading the settings for its welcome: `server_error` and 1011.
  - A newer session e takes over before d's close arrives:
    - d gets no 4003 (it is already closed).
    - d's `onClose` leaves e's slot alone.
    - After 61 s the hub is still attached to e (no grace disarm).
  - Connection f fails the same way and still owns the slot when its close arrives:
    - Its `onClose` releases the slot (the registry is empty).
    - It detaches the hub: the grace disarm follows after 60 s.
  - `console.error` is stubbed.
- **Updated (R56):**
  - Successful peeks expect `error: null`.
  - The peek test also checks that "No last query" gives `{ value: '', error: null }` with a null event detail.
  - The disarm/ack test covers `disarm {}`, `disarm { watchId: null }` (both disarm all) and `disarm { watchId: 4 }` (`bad_message`, and the watch survives).
  - The bad-message test now uses `watchId: false` instead of null.
- **Updated (R54 order):** the `gooConfigured: false` test turns the kill switch on and checks that not-configured is still reported first for arm and peek.
- **Reworked:** the nonce test.
  - Its old step (the nonce consumed by an unexpected failure, then retried on the same socket) can no longer happen, because R55 closes that socket.
  - It now covers a client-chosen nonce (`bad_signature`), a signature over another connection's nonce (`bad_signature`, no replay), and the connection's own nonce working once (a second auth gets `bad_message`).

## TDD evidence
**RED:** the tests were updated first, then run against the unchanged `server/session.js` with `node --test tests/server-session.test.mjs`:
```
not ok 9 - storeValues off → fire event has value null                 (+ error: ''  - error: null)
not ok 17 - peek: peeksPerMinute, and a peek during the kill switch gets the text and consumes no budget   (error '' vs null)
not ok 18 - arm during the kill switch gets the pause text and uses no armsPerHour budget   (+ limit armsPerHour  - state error paused)
not ok 30 - disarm and ack go to the hub                               (+ bad_message  - state idle id3)
not ok 32 - an unexpected error while handling activate/auth replies server_error and closes 1011   (+ []  - [1011])
not ok 33 - an auth failing after it claimed the slot closes 1011; its onClose releases the slot only while it owns it   (+ []  - [1011])
# tests 35
# pass 29
# fail 6
```
**GREEN:** the same command, after the fix. These are the raw lines from the covering run:
```
# (node:N) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# tests 35
# suites 0
# pass 35
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1791.3576
```
**`npm test`** (run once):
```
# tests 330
# suites 0
# pass 330
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 15242.3348
```
**Warnings:** only the allowed ones.
- `ExperimentalWarning: SQLite is an experimental feature…`: 5 in `npm test`, 1 in the session run.
- `ExperimentalWarning: The MockTimers API…`: once, from `tests/relay.test.mjs`.

No `session error`, `event log failed`, `watch hub` or unhandled-rejection output leaked (0 lines).

## Mutation check
- **New behaviour:** every one of these mutants makes a test fail:
  - no arm kill-switch check
  - the kill-switch check moved after the limiter
  - the kill-switch check placed before `gooConfigured`
  - no 1011 close
  - 1011 for every handler
  - the wrong close code
  - detach without the ownership check
  - `r.error ?? null`
  - null `watchId` refused
  - any `watchId` accepted
- **Regression:** all of the earlier session mutants are still caught.
- **One equivalent mutant:** removing the `nonce = null` line can no longer be observed through the API. Under R55 every activate/auth attempt either authenticates or closes the socket, so no session reaches `takeNonce` twice. The nulling stays, because the ruling requires it.

## Residual notes (no change made)
- If entering the authenticated state fails after `activate()` has committed (for example `touchDevice` fails, as in the new test), the code is spent and the device exists. The phone, however, never receives its `deviceId`, which only arrives in `welcome`. It can't `auth` with that key, so recovery needs a new code from the admin. This needs a DB write failure right after a successful transaction. It's worth a line in Task 12's or the admin's notes.
- An arm during a pause now stops in the session, so the phone gets only the error state, with no `arming` push. The hub's own pause refusal also pushes no `arming`, so the visible behaviour is unchanged.

# Fix report: review cycle 1, fix round 1 (R59, R60, coercion, guard gaps) and R61

**Commit:** `3da2acd fix(server): hub counts arms in flight, suspended activation refused, throttled logs and a message cap (R59-R61); tests` (on top of `464fb61`), on `amirb401/PeriPrint`, not pushed. No network calls, no subagents.
Files: `server/session.js`, `server/watches.js`, `src/integrations/goSources.js`, `tests/server-session.test.mjs`, `tests/server-watches.test.mjs`, `tests/goSources.test.mjs`.

## Changes
- **R59: maxWatches counts the hub's arms in flight.**
  - `server/watches.js`: each arming entry now stores its `source`. A new `arming(userId) → [source, …]` reads the arming map (at most one entry per user and source, so the list is distinct).
  - The body of `arm()` after the entry is registered sits in `try { … } finally { if (current()) arming.delete(key); }`. The explicit delete right after the baseline's `current()` check stays, so the Task 6 behaviour is unchanged. The finally only matters when something throws mid-baseline, and it never removes a newer arm's entry.
  - `server/session.js`: maxWatches counts the distinct sources among `hub.watches(userId)` and `hub.arming(userId)`, minus the requested source. `armsInFlight` and the try/finally in `onArm` are gone.
  - Effects: an arm started by a replaced session still counts, and a `disarm {}` or the kill switch frees a cancelled arm's source at once (the hub deletes the entry synchronously).
- **R60: a suspended user's activation is refused.**
  - After `activate()` returns ok, `onActivate` re-reads the user. If the status isn't `active`, it calls `failed({ reason: status, detail: status_reason })`: `refused { reason, detail ?? '' }`, close 4401, and one hit against the per-IP guard. It never enters the authenticated state, so there's no registry claim, no `hub.attach` and no welcome.
  - `activate()` itself still adds the device and spends the code (only `revoked` is refused there), so the device row stays for after reactivation.
- **One coercion rule (minor 3).** `src/integrations/goSources.js` exports `sourceKey(key)` (an own key of GO_SOURCES, else `'last'`) and `fieldKey(source, field)` (`validField`, else the source's default). The semantics are the same as the old private helpers. Both the hub (arm, peek) and the session (arm, peek) use them, and the private copies and the now-unused imports are removed. The PWA's behaviour is unchanged (its GoWatcher keeps its own calls).
- **R61: throttled logging and a per-connection message cap.**
  - `refuseLimit` (maxWatches, armsPerHour, peeksPerMinute) still sends `limit` every time, but logs `limit_hit` only when `limiter.hit('limit-logged:<userId>:<which>', 1, 900000)` passes.
  - `goo_id_taken` is logged only when `limiter.hit('taken-logged:<userId>', 1, 900000)` passes. The `gooIdResult taken` reply is always sent.
  - Message cap: `flooded()` is the first thing in `onMessage`'s try, after the closed check, so it runs before the ping fast path, parsing and any handler.
    - It keeps a per-session array of frame times within 60 s (pruned with `<= t - 60000`, so at most 61 entries).
    - On the 61st frame it sends `{ type: 'error', reason: 'rate_limited' }`, then `shut(1008)`, which marks the session closed, stops the auth timer and calls `close(1008)`. Nothing after that is handled.
    - It logs `limit_hit { which: 'messages' }` (with userId, deviceId, ip, and no source or field) when `limiter.hit('limit-logged:<userId>:messages', 1, 900000)` passes, or before auth when `limiter.hit('limit-logged:ip:<ip|unknown>:messages', 1, 900000)` passes.
  - The auth-failure `limit_hit` is unchanged.
  - The close-codes comment now lists 1008.

## Tests (focused set: 115 tests in 4 files)
- **`tests/server-watches.test.mjs` (50, was 49):** new test `arming() lists a user's arms in flight: only during the baseline, gone at once when cancelled`.
  - Success: the entry is listed while the baseline is held, `[]` for another user, and gone after `armed`.
  - Fatal failure: gone after.
  - Supersede: when the older arm finishes, the newer arm's entry stays; when the newer one finishes, it's gone.
  - `disarm(u,'user')` and `setKillSwitch(true)` each remove the entry at once while the fetch is still pending.
  - A baseline answer whose `error` getter throws makes `arm()` reject, and the entry is still released (the finally).
- **`tests/goSources.test.mjs` (8, was 7):** new test for `sourceKey`/`fieldKey`. Hostile inputs (`'constructor'`, `'__proto__'`, non-strings, an array) give `'last'`, and a field the source lacks gives its default.
- **`tests/server-session.test.mjs` (45, was 35):**
  - R59 (a): `maxWatches counts the hub's arms in flight, even one a replaced session started`. S1's arm on `last` is held, S2 replaces S1 (4003), and S2's arm on `autofill` gets `limit maxWatches`. Once the baseline resolves, the watch is `last`/`query` and S2 receives `armed('id1')`.
  - R59 (b): `a disarm of all frees a cancelled arm's source at once…`. `disarm {}` cancels a held arm (`idle`, no watchId). An `autofill` arm right after is allowed (`arming`, then `armed('id1')`, no `limit_hit`). Then the held baseline resolves and only `autofill` is left.
  - R60: `activating with a code for a suspended user…`. The code is bound to a user suspended with `'Unpaid'`.
    - The reply is `refused('suspended','Unpaid')` with close 4401. userId and deviceId stay null, there's no registry entry, `hub.attach` is never called (spied with `t.mock.method`), and `authfail:5.5.5.5` has 1 hit. A later ping is ignored.
    - The code is spent and the device row exists. After reactivation, `auth` with that device gets a welcome and attach is called once.
  - Guard (a): `per-IP guard: 20 failed activations, then too_many_attempts…`. There are 20 activations with `0000-0000-0000` (0 isn't in the code alphabet), each giving `bad_code` and 4401. Then a fresh code gets `too_many_attempts` and stays unspent, and another IP activates with it.
  - Guard (b): added to the 20-failures test. A blocked auth with an unknown device, and one with a bad signature, both get `too_many_attempts` with 4401, and the `auth_fail` count stays 20.
  - Guard (c): added to the auth-timeout test. A connection gets `not_authenticated` for an `arm`, and `advance(10_000)` still closes it 4002. The authenticated session stays open.
  - R61 limits: `limit_hit: one row per user and limit per 15 minutes…`. With armsPerHour 1:
    - A maxWatches refusal (logged under its own key), then 3 armsPerHour refusals: 3 `limit` messages, and the rows are `['maxWatches','armsPerHour']`.
    - At +15 min − 1 ms a refusal adds no row; at +15 min two refusals add exactly one.
    - Another user gets their own row.
  - R61 peeks: `peeksPerMinute: every refusal gets its limit message, one limit_hit per 15 minutes`. One ok and 3 refused give 1 row. At +1 min one ok and one refused still give 1 row. At +15 min one ok and one refused give 2 rows.
  - R61 taken: `goo_id_taken: one row per user per 15 minutes…`. Three taken attempts give 3 replies and 1 row. At +15 min − 1 ms there's still 1 row; at +15 min there are 2, with detail `{ gooId:'12', otherUserId }`. Another user gets their own row.
  - R61 cap: `message cap: the 61st message within 60 s…`.
    - The activate plus 59 pings are all fine. At +59.999 s the 61st frame gets `rate_limited` and close 1008. A later ping and `setGooId` are ignored (nothing sent, nothing written).
    - There's one `limit_hit messages` row with the user, device and ip.
    - A reflood by the same user from another IP within 15 min closes 1008 with no new row. 15 min after the first row, a flood logs again.
  - R61 spread: `message cap: a sliding window…`. 60 frames at t0, then `advance(60_000)`, then 60 more are all fine, and the next one is capped. A second connection pinging once a second for 120 s is never capped.
  - R61 pre-auth: `message cap before auth…`.
    - 61 junk frames from `6.6.6.6` give 60 `bad_message`, then `rate_limited` and 1008. A later auth is ignored.
    - A second flood from the same IP writes no new row. An ip-null flood gets its own row (`limit-logged:ip:unknown:messages` count 1).
    - The cap doesn't count as a failed auth (no `authfail` hit, no `auth_fail` row).
    - A valid auth sent as the 61st frame is never checked: `rate_limited`, no welcome, no `auth_ok`.
    - After `advance(10_000)`, the closes stay `[1008]`.
  - Reworked R55 case 3: the cap now reads the session clock first, so a throwing `now` would fail outside the auth handler. The "failure before the check" case now injects a limiter whose `count` throws inside `onAuth` (`server_error`, 1011; expected console arg `'limiter broke'`).
  - Renamed: `an arm whose hub call throws leaves nothing in flight: the next arm on another source goes ahead`.

## TDD evidence
**RED:** the tests were written first and run against the unchanged implementation with `node --test tests/server-session.test.mjs tests/server-watches.test.mjs tests/goSources.test.mjs tests/server-settings.test.mjs`:
```
# SyntaxError: The requested module '../src/integrations/goSources.js' does not provide an export named 'fieldKey'
not ok 1 - tests\\goSources.test.mjs
not ok 15 - activating with a code for a suspended user: refused with the reason, close 4401; the device stays for later
not ok 20 - maxWatches counts the hub’s arms in flight, even one a replaced session started
not ok 21 - a disarm of all frees a cancelled arm’s source at once: an arm on another source goes ahead
not ok 29 - limit_hit: one row per user and limit per 15 minutes; every refusal still gets its limit message
not ok 30 - peeksPerMinute: every refusal gets its limit message, one limit_hit per 15 minutes
not ok 31 - goo_id_taken: one row per user per 15 minutes; every attempt gets its reply
not ok 32 - message cap: the 61st message within 60 s gets rate_limited and close 1008, and nothing after is handled
not ok 33 - message cap: a sliding window; messages spread over more than 60 s are never capped
not ok 34 - message cap before auth: every frame counts, before any handler; one limit_hit per IP per 15 minutes
not ok 84 - arming() lists a user’s arms in flight: only during the baseline, gone at once when cancelled
  error: 'g.hub.arming is not a function'
# tests 108
# pass 97
# fail 11
```
Each failure was for the intended reason: a welcome instead of `refused`; S2's arm went ahead; the cancelled source was still counted; 3 rows instead of 1; pong instead of `rate_limited`. The guard-gap additions (a, b, c) and the reworked R55 case passed before the change, since they cover existing behaviour.

**GREEN:** the same focused command after the change. These are the raw lines; the only other output is the allowed warning:
```
# (node:N) ExperimentalWarning: SQLite is an experimental feature and might change at any time   (x3)
# tests 115
# suites 0
# pass 115
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 2384.5214
```
**`npm test`** (run once, exit 0):
```
# tests 342
# suites 0
# pass 342
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14557.9814
```
**Warnings:** only the allowed ones. `ExperimentalWarning: SQLite…` appears 5 times and `ExperimentalWarning: The MockTimers API…` once (from `tests/relay.test.mjs`). No other lines leaked: no `session error`, `event log failed` or unhandled rejection.

`git diff --cached --check` was clean. All six files are `i/lf w/lf`.

## Mutation check
Each mutant was applied temporarily and the focused set run, then the file was restored. All of these were caught:
- the hub's finally removed
- the finally made unconditional (it drops the newer arm's entry)
- `arming()` returning `[]`
- the session ignoring `hub.arming`
- the cap after the ping fast path
- the cap only after auth
- the window boundary `<=` changed to `<`
- the cap off by one
- the cap log always keyed by IP
- the cap not closing (calling `close` without `shut`)
- the cap log unthrottled
- the limit log key without `which`
- R60 refusing without counting against the IP
- R60 refusing without the detail
- `sourceKey` using `in` (inherited keys)

`taken-logged` keyed globally first survived. I extended the goo_id_taken test with a second user, and it is now caught.

## Notes
- **R60, for Task 12 / admin notes:** the `refused suspended` reply after activation carries no `deviceId`, which only arrives in `welcome`. After reactivation the phone therefore can't `auth` with that device, even though the device row exists. In practice it needs a new code, or the admin revokes the orphan device. The test looks the device up in the DB to prove the row is usable.
- **R60:** no `auth_fail` row is written for this refusal. `activate()` already logged `activated`, and the ruling asks only for the refusal and the per-IP hit.
- **R61:** a throwing session clock now fails in `flooded()`, before dispatch, so it replies `server_error` and keeps the socket open. Production uses `Date.now`.
- **goSources.js** gains two exports, with no PWA behaviour change. Because the file is shared with the PWA, the next PWA release still needs the usual version bump and CHANGELOG entry; that is a later task.

# Fix report: review cycle 1, fix round 2 (R55 generalised)

**Commit:** `ee2d887 fix(server): any unexpected error before auth closes 1011, whatever the message (R55 generalised); tests` (on top of `3da2acd`), on `amirb401/PeriPrint`, not pushed. No network calls, no subagents. Files: `server/session.js`, `tests/server-session.test.mjs`. R60 is unchanged; nothing was done for the Task 9 code-revocation decision.

## Change
- `onMessage` now records `beforeAuthMsg = userId === null` when the message arrives, before its try block. This replaces the handler-based `authAttempt` flag.
- On any unexpected exception, the catch does the following:
  - sends `server_error` (only while open);
  - writes `console.error('session error:', handled, message)`, metadata only, where `handled` is null outside a handler;
  - then, if `beforeAuthMsg` and the session is still open, calls `shut(1011)`: marks it closed, stops the auth timer and calls `close(1011)`.
- This covers every pre-auth path, including a failure in `flooded()` (the session clock) before any handler.
- After auth, the socket stays open as before.
- The flag is taken at arrival, not at catch time, so an activate/auth that fails after `enter()` set userId and claimed the slot still closes 1011. activate/auth run synchronously, so a later message sees their result.
- The close-codes comment was updated to match.

## Tests (tests/server-session.test.mjs: 45 tests)
- `an unexpected error on a message before auth replies server_error and closes 1011, whatever the message` (renamed from `…while handling activate/auth…`).
  - The touchDevice trigger cases (auth, activate) and the injected-throwing-limiter case are kept.
  - Restored: a session whose clock throws, for a valid-signature `auth` and for a `ping`. Each gets `[server_error]`, close 1011 and userId null; a later ping is ignored, and the registry still holds only the original session.
  - `console.error` is stubbed. The expected arguments add `['session error:', null, 'clock broke']` twice.
- `an unexpected error after auth replies server_error and keeps the socket open; onMessage never rejects` (renamed from `an unexpected error replies…`). It adds a switchable clock: after auth, a throwing clock on a ping gives `server_error` with no close, and the next ping gets `pong`. The expected console arguments add `['session error:', null, 'clock broke']`.

## TDD evidence
**RED:** the tests were updated first and run against the unchanged session with `node --test tests/server-session.test.mjs`:
```
not ok 42 - an unexpected error on a message before auth replies server_error and closes 1011, whatever the message
    + actual - expected
    + []
    - [
    -   1011
    - ]
# tests 45
# pass 44
# fail 1
```
(The after-auth additions passed, since they pin existing behaviour.)

**GREEN:** the same command after the change, exit 0. These are the raw lines:
```
# (node:N) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# tests 45
# suites 0
# pass 45
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 5975.3508
```
**`npm test`** (run once, exit 0):
```
# tests 342
# suites 0
# pass 342
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 16667.0109
```
**Warnings:** only the allowed ones. `ExperimentalWarning: SQLite…` appears 5 times and `ExperimentalWarning: The MockTimers API…` once (from `tests/relay.test.mjs`). No other lines leaked.

`git diff --cached --check` was clean, and both files are `i/lf w/lf`.

## Mutation check
All four mutants were caught (each applied temporarily, then restored):
- **Close only when a handler ran (the old R55):** the new before-auth test fails.
- **Auth state read at catch time:** `an auth failing after it claimed the slot closes 1011…` fails.
- **Close after auth too:** the after-auth test fails, and so does the arm-hub-throws test.
- **Never close:** two tests fail.

# Fix report: independent review cycle 2, fix round 1 (limiter count window)

**Commit:** `5edb8b8 fix(server): limiter count prunes with the key's own window, like the sweep; tests` (on top of `ee2d887`), on `amirb401/PeriPrint`, not pushed. No network calls, no subagents. Files: `server/limits.js`, `tests/server-settings.test.mjs`.

## Change
`count(key, windowMs)` in `server/limits.js` now works like this:
- It prunes the key's stored hits with the key's own window (`e.windowMs`, set by its last `hit()`), the same as the sweep at line 12, never with the caller's window.
- It deletes the key, and returns 0, only when nothing is left within that stored window.
- Otherwise it returns `e.hits.filter(h => h > t - windowMs).length`, which answers with the caller's window over what is left.
- It still records nothing.

Effects:
- A shorter `windowMs` can't delete hits that `hit()` still counts.
- A longer one sees only the hits a sweep would leave, so the answer no longer depends on whether a sweep ran. Pruning first is what makes that deterministic.
- The only caller (the per-IP guard) passes the same 900,000 ms to `count` and `hit`, so its behaviour is unchanged. All session tests pass unchanged.

## Tests (tests/server-settings.test.mjs: 14 tests, was 12)
- **Flipped:** `limiter count: prunes only that key, with the key's own window, and deletes it once empty`. At t=1000, `count('b', 2000)` is now 0, because b's hit at 0 is outside b's own 1 s window, as a sweep would leave it, and the key is deleted (size 0). Before, it asserted 1, which locked in the cross-window read.
- **New:** `limiter count: a shorter window drops no hit that hit() still counts, and keeps the key`.
  - Window 10 s, a hit at 0. At t=5000, `count('k', 1000)` is 0 but the key stays (size 1).
  - After a second hit, `count('k', 1000)` is 1 and `count('k', 10000)` is 2.
  - `hit('k', 2, 10000)` is refused, so the limit holds. At t=10000 it's allowed again.
- **New:** `limiter count: a longer window gives the same answer whether or not a sweep ran`.
  - Two limiters get the same hits at 0 and 50,000 with a 90 s window. At t=100,000, only one of them sweeps (via a hit on another key).
  - `count('k', 200000)` is 1 in both. The old code gave 2 in the unswept one.

## TDD evidence
**RED:** the tests were updated first and run against the old `count` with `node --test tests/server-settings.test.mjs`:
```
not ok 10 - limiter count: prunes only that key, with the key’s own window, and deletes it once empty
  expected: 0
  actual: 1
not ok 11 - limiter count: a shorter window drops no hit that hit() still counts, and keeps the key
  expected: 1
  actual: 0
not ok 12 - limiter count: a longer window gives the same answer whether or not a sweep ran
  expected: 1
  actual: 2
# tests 14
# pass 11
# fail 3
```
**GREEN:** `node --test tests/server-settings.test.mjs tests/server-session.test.mjs`, exit 0. These are the raw lines:
```
# (node:N) ExperimentalWarning: SQLite is an experimental feature and might change at any time   (x2)
# tests 59
# suites 0
# pass 59
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 2161.0611
```
**`npm test`** (run once, exit 0):
```
# tests 344
# suites 0
# pass 344
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 13862.5408
```
**Warnings:** only the allowed ones. `ExperimentalWarning: SQLite…` appears 5 times and `ExperimentalWarning: The MockTimers API…` once (from `tests/relay.test.mjs`). No other lines leaked.

`git diff --cached --check` was clean, and both files are `i/lf w/lf`.

## Mutation check
All five mutants were caught (each applied temporarily, then restored):
- **Prune with the caller's window (the old code):** 3 tests fail.
- **Answer with the stored window:** the shorter-window test fails.
- **Answer before pruning:** the flipped test and the sweep test fail.
- **Never delete the key:** the flipped test fails.
- **`count` records a hit:** the "recording nothing" test and the three per-IP guard session tests fail.
