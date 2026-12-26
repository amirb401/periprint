# Task 6 report: Watch hub (pollers, delivery, grace, limits on time)

Commit: `bc418e2 feat(server): watch hub with shared pollers, held delivery and grace` (BASE fc25597). Files: `server/watches.js` (new, 276 lines), `tests/server-watches.test.mjs` (new, 711 lines). Nothing else changed. No network calls. The tests use a scripted fake `goo.fetchSource` and a manual fake clock, with no real timers driving hub behaviour.

## What I implemented
`createWatchHub({ goo, getSettings, logEvent, now, setTimer, clearTimer, newId })`. The last four default to Date.now, setTimeout, clearTimeout and crypto.randomUUID. It returns `arm, disarm, attach, detach, ack, pending, watches, count, peek, live, setKillSwitch, stopAll`, exactly as the brief and rulings specify:
- **Coercion:** an unknown source becomes 'last' and an invalid field becomes `defaultFieldFor`, in both arm and peek. The source check is `typeof s === 'string' && Object.hasOwn(GO_SOURCES, s)`, so prototype keys such as 'constructor' also become 'last'. GoWatcher's truthiness check would accept them, and fetchSource would then throw.
- **arm** runs in the ruling's order:
  1. Refuse on the kill flag or `getSettings().killSwitch`, with no fetch and no `arming` push.
  2. Push `arming` and take a fresh baseline: up to 3 fetches while the result is `net`.
  3. Supersession check, then kill re-check, then fatal, then net.
  4. Create the watch: max-time timer, join or create the poller, silently replace the same user's same-source watch, push `armed` with watchId, return `{ ok: true, watchId }`.
- **Supersession:** a map keyed `${userId}|${source}` holds `{ userId, gen }` for each arm whose baseline is in flight. Disarm-all, the kill switch and stopAll delete the entry, and a newer same-source arm overwrites it. A cancelled arm resolves `{ ok: false, error: 'Disarmed', fatal: false }` and pushes nothing more.
- **Pollers:** one per `${gooId}|${source}`. The next tick is scheduled only after the fetch completes, with `pollMs` read at scheduling time. The delay is `errors ? max(pollMs, min(8000, pollMs*2**min(3,errors))) : pollMs`. A poller stops (timer cleared, removed from the map) when its last subscriber leaves. An in-flight fetch on a stopped poller returns early: no fire, no reschedule. This holds even when a new poller with the same key exists.
- **Ordering guard:** `seq = ++p.seq` is taken when a poll starts. A watch records `joinSeq = p.seq` when it joins and skips any result with `seq <= joinSeq`.
- **Per-subscriber evaluation:** GoWatcher._tick rules (fresh = sig, sig ≠ baseline, value; not fresh clears settle; settle sources need the same `{sig, value}` twice). Each watch has its own baseline, field and settle state.
- **Errors:**
  - fatal: each eligible watch ends with `state error <readGo error>` plus watchId, and one goo_error per watch with `detail { error }`. No disarm event.
  - non-fatal: `errors++`, and every eligible watch gets `"<error>. Still watching…"` on every error tick. goo_error is logged per watch only when errors goes 0→1.
  - success after errors: errors = 0 and `"Waiting for a new one…"` is pushed.
- **Fire:**
  1. Remove the watch (timers cleared, poller left).
  2. Hold `{ id: newId(), value, source, field }` with a `firedHoldMinutes` expiry timer.
  3. `deliver({ type: 'fired', ... })`.
  4. `logEvent({ type: 'fire', userId, deviceId, source, field, value })`.
- **Pending values:** `ack` removes the value and its timer, and ignores unknown or foreign ids. `attach` never re-delivers.
- **attach / detach / grace:** attach replaces deliver and cancels grace. detach clears deliver and starts a `graceSeconds` timer (why `grace`) when the user has watches. Pending values survive.
- **disarm:** with a watchId, only that watch of that user. Without one (`undefined` or JSON `null`), all the user's watches, and in-flight arms are cancelled. Each removed watch gets a push (`idle` for 'user', otherwise the ruling's text, with watchId on both) and a `disarm` event with `detail { why }`. A user with no watches gets no push and no event.
- **setKillSwitch / peek / live / watches / count / stopAll:** as ruled. Peek uses the poller result when it completed less than 1000 ms ago, otherwise does one fetch, and never touches watches or the poller cache. stopAll clears every timer and all state silently.

## Tests (29) and results
- **Brief cases (exact names):**
  - two users share one fetch per tick
  - settle
  - fired while detached → pending … (Review Focus 2)
  - pending expiry
  - grace
  - max_time
  - setKillSwitch
  - poller stops
  - fatal
  - peek reuse
- **Ruling extras:**
  - ordering guard
  - disarm during an in-flight arm
  - replacement leaves exactly one
  - error streak (one goo_error, "Still watching…" ×3, then "Waiting…", and a new streak logs again)
  - backoff: fetch times 0, 1000, 3000, 7000, 15000, 23000 → gaps 1000, 2000, 4000, 8000, 8000, then back to pollMs
  - kill switch re-checked after the baseline: the settings flag gives the pause text, `setKillSwitch` gives 'Disarmed'
- **Additional:**
  - settle reset on a poll with nothing new
  - per-subscriber settle with different fields
  - a fetch in flight when its poller stops, including a new poller on the same key
  - a stale poll error reaches only watches that were already watching
  - a newer same-source arm supersedes an in-flight arm, while a different source does not
  - disarm by id leaves in-flight arms alone
  - disarm texts for every why
  - disarm by id or for another user's watch; no watches → nothing; `null` watchId → all
  - 3-try baseline (net retries, then `"Go connection unreachable. Not armed."`)
  - arming on an empty Goo fires on the first search
  - coercion
  - the backoff floor (pollMs 10000 → 10000, not 8000), with pollMs read at scheduling
  - an arm completed after detach is covered by grace
  - a rejected poll fetch counts as unreachable and the poller keeps going
  - stopAll
- **Timer hygiene:** many tests assert the fake clock's pending timer count, for example 0 after every removal path and exactly 1, the hold timer, after a fire while detached.

## TDD evidence
RED 1, module missing: `node --test tests/server-watches.test.mjs`
```
not ok 1 - tests\\server-watches.test.mjs
#   code: 'ERR_MODULE_NOT_FOUND',
#   url: 'file:///C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/server/watches.js'
# tests 1
# pass 0
# fail 1
```
RED 2: the same command against a temporary no-op stub (`createWatchHub` returning inert methods), to prove that no test passes vacuously:
```
not ok 1 - two users on the same gooId+source share one fetch per tick, each fires from its own baseline
... (all 28 listed) ...
not ok 28 - stopAll clears every timer and all state without pushing or logging
# tests 28
# pass 0
# fail 28
```
All 28 failures were `code: 'ERR_ASSERTION'`, not harness errors.

GREEN: the same command, run after the final edit.
```
1..29
# tests 29
# suites 0
# pass 29
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 556.5068
```
No warnings in the focused run: the file imports no SQLite, and the settings shape is inlined.

Some tests and assertions were added after the first GREEN, while running the mutation check: the rejected-fetch test, disarm by id leaving arms alone, no grace without watches, refusal without an `arming` push, and `null` watchId. Each one's RED is the matching mutation below failing exactly that test.

Mutation check: a throwaway script outside the repo applied 33 mutations to `server/watches.js` one at a time and restored the file (hash verified). The result was **33/33 killed**, including:
- ordering guard removed / off by one
- backoff floor removed / cap changed
- settle reset removed
- supersession check removed
- kill re-check removed
- replacement removed
- max timer not cleared
- early return / final schedule guard removed
- goo_error on every error
- no grace after an arm completes detached
- grace started without watches
- peek boundary `<=`
- peek feeding the poller cache
- naive coercion
- stopAll leaving pollers running
- stale fatal reaching new watches
- disarm by id cancelling arms
- arming pushed before the kill check
- null watchId treated as an id
- rejected fetch not caught
- baseline tries 2
- no recovery push
- fired id = watch id
- unit errors in the hold, grace and max timers
- kill switch keeping in-flight arms
- fatal not ending the watch
- user disarm pushing error

Full suite: `npm test`, run after the final edit and before committing.
```
1..273
# tests 273
# suites 0
# pass 273
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14487.2068
```
Warnings seen, all allowed:
```
# (node:17972) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time
# (node:19416) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:36652) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:49324) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```
Each is followed by "(Use `node --trace-warnings ...` …)", 4 in total. MockTimers comes from tests/relay.test.mjs, which predates this task. The SQLite warnings come from the other server test files.

## Self-review findings
- **Cleanup on every removal path:** removeWatch is the single path for fire, fatal, every disarm why, replacement and max time. It clears the max timer, leaves the poller (stopping it when it was the last subscriber) and clears a running grace timer when the user's last watch leaves. The hold timers are cleared on ack and on expiry. stopAll clears all timers, marks pollers stopped and drops all maps.
- **Late fetches:** a poll that completes after its poller stopped returns early. An arm whose baseline completes after supersession returns 'Disarmed' with no push and no watch.
- **Baseline vs tick ordering:** covered by joinSeq. A new poller's first tick is at pollMs after the join. A watch that replaces another joins before the old one is removed, so the shared poller is not stopped and restarted.
- **Line endings:** the committed blobs are LF, as `.gitattributes` requires (checked with `git ls-files --eol` and a byte count). `git diff --check` is clean.
- **No unbounded state:** every map entry is removed on its exit path.

## Concerns: decisions beyond the rulings, please confirm
1. **Grace when an arm completes after the phone detached.** If the socket drops while a baseline is in flight, detach sees no watches and starts no grace. The arm then creates a watch with no socket, which would poll until maxArmMinutes (30 min). I start the grace timer whenever a watch is created for a user with no deliver attached. Spec: "The armed watch survives a socket drop for graceSeconds". Side effect: arming a user who never called attach also starts grace. The session always attaches at auth, but a Task 7/9 test that arms through the hub without attach would see a grace disarm after graceSeconds.
2. **goo_error also on a failed arm.** When the baseline is fatal, or still net after 3 tries, one event is logged with `detail { error: <readGo text> }`. I read this from the brief's unqualified "on a fatal result"; the rulings only describe logging for poller ticks. The kill-switch refusal logs nothing.
3. **Scope of the ordering guard.** A stale poll (started before a watch joined) has no effect on that watch at all: no fire, no settle, no "Still watching…", no goo_error, no fatal end. This follows "A subscriber only evaluates results from fetches that started after it joined". The poller's error counter (backoff) and the peek cache still update. A test pins this: a stale fatal ends only the older watch, and the newer one ends on its first own poll.
4. A rejected `fetchSource` during a **poll** is treated as `{ error: 'go_unreachable' }`. This is defensive: the spec's anti-goal is "a poller that dies without telling the phone", and an unhandled rejection in a timer would crash Node. arm and peek do not catch: per R35, those are programming errors and propagate to the caller.
5. **Smaller choices:**
   - The kill-switch refusal returns `fatal: false`.
   - The `idle` disarm push also carries watchId.
   - stopAll also resets the internal kill flag; `getSettings().killSwitch` stays authoritative.
   - A fatal poll leaves `errors` unchanged.
   - `maxArmMinutes` is trusted from the caller (the session passes the capped effectiveLimits value).
6. **Note for Task 7:** `count()` counts watches only, not in-flight arms, so two concurrent arms on different sources can both pass a `maxWatches` 1 check in the session.

## Fix report (controller ruling R50)
Commit: `11653e5 fix(server): rejected Goo fetch is unreachable on every hub path; tests`. It touches only `server/watches.js` and `tests/server-watches.test.mjs`. The controller accepted concerns 1–4 and the smaller choices as rulings, with no change.

What changed:
- **New helper `fetchJson(source, gooId)`** in `server/watches.js`. It returns `await goo.fetchSource(...)`, or `{ error: 'go_unreachable' }` if the call rejects or throws.
- **Every hub fetch now goes through it:**
  - the poll tick, which replaces its inline try/catch with the same behaviour
  - each try of the arm baseline
  - peek's own fetch

  `goo.fetchSource` is now called only inside `fetchJson`.
- **arm() and peek() never reject because of a fetch.** A rejected try reads as readGo's `'Go connection unreachable'` (net), so it is retried like any network error.
- **The in-flight `arming` entry is always cleaned up.** The baseline loop can no longer throw. It ends either superseded, where the entry was already removed or taken over by the newer arm, or at `arming.delete(key)`.
- **Tests added (2):**
  - `an arm whose fetch rejects on every try resolves as unreachable and leaves no trace`:
    - resolves `{ ok: false, error: 'Go connection unreachable. Not armed.', fatal: false }` after 3 fetches
    - pushes `arming`, then `state error` with that text
    - logs one `goo_error { error: 'Go connection unreachable' }`
    - leaves no watch, poller or timer
    - the next arm on the same source pushes `arming`/`armed`, and fires normally on a new search
  - `a peek whose fetch rejects resolves as unreachable`: resolves `{ value: '', error: 'Go connection unreachable' }` after one fetch.
- The existing poll test (`a poll whose fetch rejects counts as unreachable and the poller keeps going`) is unchanged and now covers the helper on the poll path.

TDD evidence:
- **RED:** `node --test tests/server-watches.test.mjs`, before the helper existed.
  ```
  not ok 15 - an arm whose fetch rejects on every try resolves as unreachable and leaves no trace
  not ok 16 - a peek whose fetch rejects resolves as unreachable
  # tests 31
  # pass 29
  # fail 2
  ```
  Both failures were `error: 'boom'`: the rejection escaped from `arm()` and `peek()`.
- **GREEN:** the same command, on the final content.
  ```
  1..31
  # tests 31
  # suites 0
  # pass 31
  # fail 0
  # cancelled 0
  # skipped 0
  # todo 0
  # duration_ms 581.8051
  ```
  There were no warnings in the focused run.
- **Mutation check:** making `fetchJson` rethrow instead of mapping to unreachable fails exactly the three rejection tests (15 arm, 16 peek, 27 poll), with `# fail 3`. The file was restored and its hash verified.

Full suite: `npm test`, on the final content.
```
1..275
# tests 275
# suites 0
# pass 275
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14459.1185
```
Warnings seen, all allowed:
```
# (node:12940) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time
# (node:44596) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:41348) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:33344) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```
Each is followed by a "(Use `node --trace-warnings ...` …)" line, 4 in total. MockTimers comes from tests/relay.test.mjs, which predates this task. The SQLite warnings come from the other server test files.

One extra step: after the first full run (275/275), I moved `fetchJson` below the one-line helpers for readability. No logic changed. I then re-ran both the focused tests and `npm test`; the output above is from those re-runs.

Concerns: none new.

## Fix report (review cycle 1, fix round 1)
Commit: `25df313 fix(server): best-effort hub callbacks, settings fallback, cancelled-arm pushes; tests`. It touches only `server/watches.js` (now 312 lines) and `tests/server-watches.test.mjs` (now 918 lines): 274 insertions, 64 deletions.

Baseline error handling is unchanged, as instructed. The finding about an unrecognised Goo error at arm time is still waiting on the user's decision.

What changed in `server/watches.js`:
1. **Best-effort callbacks (item 1).**
   - `push` and `log` wrap `deliver` and `logEvent` in try/catch, following the goo.js onCall pattern. A throw loses only that one push or event.
   - The arm-failure `goo_error` now goes through `log`; before, it called `logEvent` directly.
   - **New `settings()` helper.** It calls `getSettings()` and keeps the result as the last good one. When the call throws, it returns that last good result instead. It starts from `DEFAULTS`, imported from `./settings.js`. Every settings read goes through it: `pollMs` (schedule), `killSwitch` (the pause check), `firedHoldMinutes` and `graceSeconds`.
   - **`tick` is wrapped in try/catch/finally.** An unexpected throw skips the rest of that poll, and the timer's promise never rejects. `schedule(p)` runs in `finally` unless the poller has stopped.
   - **`join` reorder (defensive, untested).** `join` now adds the watch to the poller before it schedules a new poller's first tick. `schedule` can no longer throw unless `setTimer` itself throws, so this has no dedicated test.
   - **What can still throw.** `arm()` and the grace, max-time and hold-expiry timers now call only the guarded helpers. The injected `now`, `setTimer`, `clearTimer` and `newId` stay unguarded on purpose: they are environment primitives (Date.now, setTimeout, clearTimeout, randomUUID).
2. **R51: a cancelled in-flight arm is told why (item 2).**
   - **New `cancelArms(why, userId?)`.** Both `disarm(userId, why)` without a watchId and `setKillSwitch(true)` use it. Each cancelled arm's user gets one push:
     - why 'user': `{ type: 'state', state: 'idle', detail: '' }`;
     - any other why: `{ type: 'state', state: 'error', detail: <why text> }`.

     The push has no watchId, and no disarm event is logged.
   - **The cancelled `arm()`** still resolves `{ ok: false, error: 'Disarmed', fatal: false }` and pushes nothing more.
   - **Supersession and stopAll.** A newer same-source arm takes over the entry, so the superseded arm pushes nothing extra. `stopAll` still clears in-flight arms silently.
   - **No-op rule.** `disarm` now does nothing only when the user has no watches and no in-flight arms.
   - **Shape choice:** the idle push includes `detail: ''`. This matches the idle push for a watch and the wire message `state { state, detail }`. The ruling shows `{ type: 'state', state: 'idle' }`, so say if `detail` should be dropped.

What changed in `tests/server-watches.test.mjs`:
- **Harness (item 3).**
  - `advance()` runs each due timer through `run(fn)`. `run` records sync throws and async rejections in `g.errors`, including late rejections that land after `settle()` has won the race.
  - A top-level `afterEach` asserts that every harness's `errors` list is empty.
  - I ran a throwaway check, then restored both files (hash verified). With `tick`'s catch removed, the new harness fails. The old `Promise.race([next.fn(), settle()])` harness passes, because it swallowed exactly the late rejection the reviewer described.
- **New fault hooks:**
  - `failLog(pred)`: logEvent records the event, then throws.
  - `failSettings(on)`: getSettings throws 'database is locked'.
  - `failClock(on)`: now() throws.
- **New tests (7), 38 in all:**
  - **21 `a stale poll’s non-fatal error reaches only the subscribers already watching when it started` (item 4a).**
    - B gets no "Still watching…" and no goo_error.
    - A still gets "Go is busy. Still watching…" and its one goo_error.
  - **24 `a cancelled in-flight arm is told why, with no watchId and no disarm event`.** A table of four cases:
    - disarm user → idle;
    - disarm admin → the support text;
    - disarm suspended → the paused-account text;
    - `setKillSwitch(true)` → the Goo-paused text.

    Each case resolves 'Disarmed', pushes nothing more after the baseline lands, logs no events and leaves no poller.
  - **34 `a disarm while a poll is in flight: only the remaining subscriber fires, then the poller stops` (item 4b).**
    - Setup: two subscribers; A is disarmed by watchId while the poll is held.
    - Only B fires. A gets no fired push and no pending value.
    - The poller stops: only B's hold timer is left, and no further fetches happen.
  - **35 `a throwing logEvent neither rejects arm() nor stops the poller nor breaks a later arm`.**
    - The goo_error logs throw, on a failed arm and on a poll error, and the fire log throws.
    - arm() resolves normally and polling continues after the backoff.
    - Every log is still attempted: goo_error, goo_error, fire.
    - A later arm on the same key fires again (rome, then oslo).
  - **36 `getSettings starts throwing mid-watch: polling goes on at the last good pollMs`.**
    - Fetches happen at 0, 2000, 4000, 6000 and 8000, ignoring the unreadable pollMs 5000.
    - The pending value expires after the last good firedHoldMinutes, 10 minutes.
    - A hub whose settings never load arms and polls at the DEFAULTS pollMs: 0, 1000, 2000.
  - **37 `a throw inside a poll is contained: the timer never rejects and the next poll still runs`** (uses failClock).
  - **38 `a throwing deliver loses only that push: the value is held and polling goes on`.**
- **Changed tests:**
  - 10 (kill switch re-checked after the baseline): the setKillSwitch case now expects `arming`, then `state error` with the paused text, and no events.
  - 23 (disarm during an in-flight arm): now expects `arming`, then the idle push, then nothing more and no events.
  - 25 (supersession): asserts the exact pushes `arming ×3, armed (other source), armed (second)`, with nothing extra for the superseded arm.
  - 33 (stopAll): a user whose arm was in flight gets only `arming`.
  - Renamed:
    - 22: `a stale poll’s fatal error ends only the subscribers already watching when it started`;
    - 28: `… with no watches or arms it does nothing`.
  - The inline copy of `DEFAULTS` is gone; the tests import it from `server/settings.js`.

TDD evidence:
- **RED:** `node --test tests/server-watches.test.mjs`, with the new tests and before the hub changes.
  ```
  not ok 10 - the kill switch is re-checked after the baseline
  not ok 23 - disarm during an in-flight arm cancels it
  not ok 24 - a cancelled in-flight arm is told why, with no watchId and no disarm event
  not ok 35 - a throwing logEvent neither rejects arm() nor stops the poller nor breaks a later arm
  not ok 36 - getSettings starts throwing mid-watch: polling goes on at the last good pollMs
  not ok 37 - a throwing deliver loses only that push: the value is held and polling goes on
  1..37
  # tests 37
  # suites 0
  # pass 31
  # fail 6
  # cancelled 0
  ```
  Causes:
  - 10, 23 and 24: the R51 push was missing, so the pushes ended at `arming`.
  - 35: arm() rejected with `'database is locked'`.
  - 36: polling stopped after 0, 2000, 4000.
  - 37 (now 38): arm() rejected with `'socket gone'`.

  Tests 21 (4a) and 34 (4b) passed at RED, because the hub already behaved that way; mutations N11 and N12 below show that they bite. The contained-throw test (now 37) was added after GREEN, and mutations N5 and N6 are its RED.
- **GREEN:** the same command, on the committed content.
  ```
  1..38
  # tests 38
  # suites 0
  # pass 38
  # fail 0
  # cancelled 0
  # skipped 0
  # todo 0
  # duration_ms 608.3708
  ```
  One allowed warning:
  ```
  # (node:25008) ExperimentalWarning: SQLite is an experimental feature and might change at any time
  # (Use `node --trace-warnings ...` to show where the warning was created)
  ```
  This warning is new to the focused run. The hub and the test now import `DEFAULTS` from `server/settings.js`, whose imports load `node:sqlite`. `server/db.js` only defines `openDb` and `tx`, so no database is opened on import.
- **Mutation check:** a throwaway script outside the repo applied 13 mutations to `server/watches.js` one at a time and restored the file (hash verified). Result: `survived: 0/13`. The numbering skips N13; these 13 are the whole set.
  ```
  KILLED   N1 push unguarded (fail 1): a throwing deliver loses only that push: the value is held and polling goes on
  KILLED   N2 log unguarded (fail 1): a throwing logEvent neither rejects arm() nor stops the poller nor breaks a later arm
  KILLED   N3 settings unguarded (fail 1): getSettings starts throwing mid-watch: polling goes on at the last good pollMs
  KILLED   N4 settings fall back to DEFAULTS, not the last good (fail 1): getSettings starts throwing mid-watch: polling goes on at the last good pollMs
  KILLED   N5 tick without catch (fail 1): a throw inside a poll is contained: the timer never rejects and the next poll still runs
  KILLED   N6 tick without finally (fail 1): a throw inside a poll is contained: the timer never rejects and the next poll still runs
  KILLED   N7 arm-failure goo_error not through log (fail 1): a throwing logEvent neither rejects arm() nor stops the poller nor breaks a later arm
  KILLED   N8 cancelled arm not told (fail 3): the kill switch is re-checked after the baseline | disarm during an in-flight arm cancels it | a cancelled in-flight arm is told why, with no watchId and no disarm event
  KILLED   N9 kill switch clears arms silently (fail 2): the kill switch is re-checked after the baseline | a cancelled in-flight arm is told why, with no watchId and no disarm event
  KILLED   N10 stopAll tells cancelled arms (fail 1): stopAll clears every timer and all state without pushing or logging
  KILLED   N11 stale errors reach new subscribers (fail 2): a stale poll’s non-fatal error reaches only the subscribers already watching when it started | a stale poll’s fatal error ends only the subscribers already watching when it started
  KILLED   N12 subscribers snapshotted before the fetch (fail 1): a disarm while a poll is in flight: only the remaining subscriber fires, then the poller stops
  KILLED   N14 arm cancel push carries watchId: undefined (fail 3): the kill switch is re-checked after the baseline | disarm during an in-flight arm cancels it | a cancelled in-flight arm is told why, with no watchId and no disarm event
  ```

Full suite: `npm test`, run once on the committed content.
```
1..282
# tests 282
# suites 0
# pass 282
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14680.5171
```
Warnings seen, all allowed:
```
# (node:44896) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time
# (node:6672) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:39164) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:14140) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:46124) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```
Each is followed by a "(Use `node --trace-warnings ...` …)" line, 5 in total.
- MockTimers comes before the relay tests (tests/relay.test.mjs, which predates this task).
- The first three SQLite warnings come before the auth, db and settings server tests.
- The fourth SQLite warning is new. It comes right before the first watch-hub test (ok 224), so it is from tests/server-watches.test.mjs.

Self-review:
- **Scope:** only the two files changed. `git diff --check` is clean, and the committed blobs are LF (`git ls-files --eol` shows `i/lf w/lf`).
- **Hard rules:** no network calls, no subagents, nothing calls thump, no pushes, no git stash.
- **Logging:** the hub writes nothing to stdout.

Concerns:
1. The idle push for a cancelled arm includes `detail: ''`; see the shape choice above.
2. The `join` reorder is defensive and has no dedicated test.
3. The focused run now shows the allowed SQLite warning, because the hub imports `DEFAULTS` from `./settings.js` as instructed. No database is opened on import.
4. Still open and not touched: the unrecognised-Goo-error-at-arm finding.

## Fix report (review cycle 1, fix round 1, part 2: baseline errors)
Commit: `906ba2a fix(server): retry and refuse any non-fatal Goo error at the baseline; tests`. It touches only `server/watches.js` (now 313 lines) and `tests/server-watches.test.mjs` (now 957 lines): 47 insertions, 7 deletions. The coordinator accepted the four concerns above as built.

**The finding.** `readGo` returns a non-fatal error without `net` in two cases:
- a Go error JSON it doesn't recognise: `{ error: msg, fatal: false }`;
- a non-object body: `'Bad response from Go'`.

The baseline loop stopped after one try because of `!base.net`, and the refusal covered only `fatal || net`. So the watch armed with `baseline: ''`, and the first good poll fired the search that was already on the page.

**What changed in `server/watches.js`.** The user decided that any non-fatal error at the baseline is treated like a network error.
- **Retry:** the baseline loop retries while `base.error && !base.fatal`, up to 3 tries in all as before. The break is now `if (!base.error || base.fatal) break;`.
- **Refusal:** the check is now `if (base.error)`. Every fatal `readGo` result carries error text, so:
  - fatal: refused with `base.error` and `fatal: true` (unchanged);
  - any non-fatal error after the last try, network or unrecognised: refused with `${base.error}. Not armed.` and `fatal: false`;
  - either way, one goo_error with `detail { error }` is logged (R48, unchanged).
- **"No last …"** is not an error. readGo returns `error: ''` and `sig: ''`, so the loop stops at once and the watch arms on an empty baseline, as before.
- **Polling is unchanged.** The poll path already treated every non-fatal error the same way.
- **Comments:** `BASELINE_TRIES` and the loop comment now say "non-fatal error". `watches.js` no longer reads `net`.

**What changed in `tests/server-watches.test.mjs`.** 40 tests now. The new ones are appended at the end, so earlier test numbers don't change.
- **39 `a non-fatal Go error readGo doesn’t recognise is retried at the baseline like a network error, then refused`** (items 1 and 3). Two cases, each against a Goo that gives the same answer on every fetch:
  - unknown error `{ error: 'Something new' }` → `{ ok: false, error: 'Something new. Not armed.', fatal: false }`;
  - non-object body `'Service Unavailable'` → `{ ok: false, error: 'Bad response from Go. Not armed.', fatal: false }`.

  In each case: exactly 3 fetches; the pushes `arming`, then `state error` with that text; one goo_error; and no watch, poller or timer left.
- **40 `a baseline that recovers from an unrecognised error arms on the old search, which never fires; a new one does`** (item 2).
  - The first try gets `{ error: 'Something new' }` and the second reads the old search. The arm succeeds after 2 fetches and logs nothing.
  - The next poll returns the same old search and doesn't fire. A new search ('rome') does fire.
- **17, tightened and renamed** to `arming on an empty Goo ("No last query") arms without a retry and fires on the first search` (item 4). It now also asserts:
  - the result `{ ok: true, watchId: 'id1' }`;
  - exactly 1 fetch;
  - the pushes `arming`, then `armed`;
  - no events.

**TDD evidence.**
- **RED:** `node --test tests/server-watches.test.mjs`, with the new tests and before the hub change.
  ```
  not ok 39 - a non-fatal Go error readGo doesn’t recognise is retried at the baseline like a network error, then refused
  not ok 40 - a baseline that recovers from an unrecognised error arms on the old search, which never fires; a new one does
  1..40
  # tests 40
  # suites 0
  # pass 38
  # fail 2
  # cancelled 0
  # skipped 0
  # todo 0
  ```
  - 39 failed on its first case: the unknown error armed. The diff was `+ ok: true, + watchId: 'id1'` against `- error: 'Something new. Not armed.', - fatal: false, - ok: false`.
  - 40 failed with `1 !== 2`: one fetch, so no retry.
  - Test 39 stops at its first failing case. So a throwaway script outside the repo armed the unchanged hub against a non-object body. Its output: `non-object body on the current hub: {"ok":true,"watchId":"…"} fetches=1`.
  - The tightened test 17 passed at RED, as a pin on existing behaviour should. Mutation B4 below is its RED.
- **GREEN:** the same command, on the committed content.
  ```
  1..40
  # tests 40
  # suites 0
  # pass 40
  # fail 0
  # cancelled 0
  # skipped 0
  # todo 0
  # duration_ms 547.5044
  ```
  One allowed warning:
  ```
  # (node:31396) ExperimentalWarning: SQLite is an experimental feature and might change at any time
  # (Use `node --trace-warnings ...` to show where the warning was created)
  ```
- **Mutation check:** a throwaway script outside the repo applied 8 mutations to `server/watches.js`, one at a time, then restored the file (hash verified). Result: `survived: 0/8`.
  ```
  KILLED   B1 old loop: retry only on net (fail 2): a non-fatal Go error readGo doesn’t recognise is retried at the baseline like a network error, then refused | a baseline that recovers from an unrecognised error arms on the old search, which never fires; a new one does
  KILLED   B2 old refusal: only fatal or net (fail 1): a non-fatal Go error readGo doesn’t recognise is retried at the baseline like a network error, then refused
  KILLED   B3 retry on fatal too (fail 1): fatal Go error ends the watch with the readGo message
  KILLED   B4 retry on "No last" too (fail 1): arming on an empty Goo ("No last query") arms without a retry and fires on the first search
  KILLED   B5 four baseline tries (fail 4): arm retries the baseline up to 3 times on net errors, then refuses | an arm whose fetch rejects on every try resolves as unreachable and leaves no trace | a throwing logEvent neither rejects arm() nor stops the poller nor breaks a later arm | a non-fatal Go error readGo doesn’t recognise is retried at the baseline like a network error, then refused
  KILLED   B6 two baseline tries (fail 3): arm retries the baseline up to 3 times on net errors, then refuses | an arm whose fetch rejects on every try resolves as unreachable and leaves no trace | a non-fatal Go error readGo doesn’t recognise is retried at the baseline like a network error, then refused
  KILLED   B7 unrecognised error refused as fatal (fail 1): a non-fatal Go error readGo doesn’t recognise is retried at the baseline like a network error, then refused
  KILLED   B8 no goo_error for an unrecognised error (fail 1): a non-fatal Go error readGo doesn’t recognise is retried at the baseline like a network error, then refused
  ```
  The mutation script restored `watches.js` before the final runs, and both runs came after the restore.

**Full suite:** `npm test`, run once on the committed content.
```
1..284
# tests 284
# suites 0
# pass 284
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14180.7826
```
Warnings seen, all allowed:
```
# (node:19848) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time
# (node:34500) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:45504) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:23096) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:26180) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```
Each is followed by a "(Use `node --trace-warnings ...` …)" line, 5 in total. They come from the same places as in the previous section:
- MockTimers comes right before the relay tests.
- The SQLite warnings come right before the auth, db and settings server tests and the watch-hub tests.

**Self-review.**
- Only the two files changed. `git diff --check` is clean, and the committed blobs are LF (`i/lf w/lf`).
- No network calls, no subagents, nothing calls thump, no pushes, no git stash.

**Concerns:** none new.

## Fix report (review cycle 1, fix round 2: one push per disarm)
Commit: `b37edbf fix(server): a disarm or the kill switch tells each phone once; tests`. It touches only `server/watches.js` (now 316 lines) and `tests/server-watches.test.mjs` (now 1014 lines): 75 insertions, 15 deletions.

**The finding.** `disarm(userId, why)` without a watchId, and `setKillSwitch(true)`, could push twice to the same user. Take a user with an arm in flight on one source and a live watch on another. That user got one push from `cancelArms` (no watchId) and a second from the per-watch loop (with watchId).

The same happened, as two identical pushes, when a user had two arms in flight on different sources, because `cancelArms` pushed once per arm.

**What changed in `server/watches.js`.**
- **`cancelArms` is gone; `disarm` now does both jobs in one call:**
  1. Without a watchId, it first cancels the user's in-flight arms and notes whether it cancelled any. Each cancelled arm() still resolves `{ ok: false, error: 'Disarmed', fatal: false }`, and no disarm event is logged.
  2. It then ends the matching watches. Each still gets its own push (with watchId) and disarm event.
  3. Last, it pushes the cancelled-arm state, without a watchId, once, and only if no watch push has told the phone in this call.
- **Result:** a user with only arms in flight gets exactly one push however many arms there are (R51), and a user with watches gets only the per-watch pushes.
- **`setKillSwitch(true)`** now calls `disarm(userId, 'kill_switch')` once for each user with a watch or an arm in flight. Users with watches come first, in the same order as before, so the order of disarm events is unchanged.
- **Unchanged:**
  - disarm by watchId never cancels arms;
  - `stopAll` is silent;
  - the push texts and shapes.

**What changed in `tests/server-watches.test.mjs`.** There are 43 tests now. The new ones are appended at the end, so earlier test numbers don't change.

A shared table, `DISARM_ALL`, holds the two ways of disarming everything: `disarm('u', 'user')` and `setKillSwitch(true)`. Each entry has its why and the push it gives.
- **41 `a disarm or the kill switch with a watch and an arm in flight pushes only the watch’s state`** (the mixed case you asked for). For each way, a watch on `last` and an arm in flight on `last-deleted`:
  - the cancelled arm resolves `Disarmed`;
  - after its second `arming`, the phone gets exactly one push, the watch's, with watchId: `idle` for the user disarm, the paused text for the kill switch;
  - the only event is the watch's disarm event, with that why.
- **42 `a disarm or the kill switch with two arms in flight and no watch pushes once`.** For each way, two arms in flight on different sources and no watch:
  - both arms resolve `Disarmed`;
  - the phone gets one push, without a watchId;
  - no events are logged.
- **43 `disarming one user leaves another user’s arm in flight alone`.** u's disarm cancels only u's arm. w's arm, in flight at the same time, still arms, and w is told nothing.
  - This pins the per-user filter in the loop this round rewrote. Mutation D8 below survived until this test was added.
  - The gap predates this round: the old `cancelArms` had the same filter and no test for it.
- The R51 table (test 24) and the other disarm tests are unchanged and pass.

**TDD evidence.**
- **RED:** `node --test tests/server-watches.test.mjs`, with tests 41 and 42 added and before the hub change.
  ```
  not ok 41 - a disarm or the kill switch with a watch and an arm in flight pushes only the watch’s state
  not ok 42 - a disarm or the kill switch with two arms in flight and no watch pushes once
  1..42
  # tests 42
  # suites 0
  # pass 40
  # fail 2
  # cancelled 0
  # skipped 0
  # todo 0
  ```
  - 41 failed on its user case. The phone got `idle` without a watchId and then `idle` with watchId `id1`: 5 pushes instead of 4.
  - 42 failed on its user case: `idle` twice.
  - Each table stops at its first failing case. So a throwaway script outside the repo ran the kill-switch cases against the unchanged hub:
    ```
    kill switch, watch + arm in flight: {"ok":false,"error":"Disarmed","fatal":false} error(Goo is paused by PeriPrint right now) | error(Goo is paused by PeriPrint right now)+watchId
    kill switch, two arms in flight: [{"ok":false,"error":"Disarmed","fatal":false},{"ok":false,"error":"Disarmed","fatal":false}] error(Goo is paused by PeriPrint right now) | error(Goo is paused by PeriPrint right now)
    ```
    After the fix, the same script printed one push in each case: `error(Goo is paused by PeriPrint right now)+watchId` and `error(Goo is paused by PeriPrint right now)`.
  - Test 43 pins existing behaviour, so it passed straight away. Mutation D8 is its RED.
- **GREEN:** the same command, on the committed content.
  ```
  1..43
  # tests 43
  # suites 0
  # pass 43
  # fail 0
  # cancelled 0
  # skipped 0
  # todo 0
  # duration_ms 466.8083
  ```
  One allowed warning:
  ```
  # (node:42116) ExperimentalWarning: SQLite is an experimental feature and might change at any time
  # (Use `node --trace-warnings ...` to show where the warning was created)
  ```
- **Mutation check:** a throwaway script outside the repo applied 8 mutations to `server/watches.js`, one at a time, then restored the file (hash verified).
  - The first run, before test 43, gave `survived: 1/8` (D8, `SURVIVED D8 disarm cancels other users' arms (fail 0)`).
  - The run after adding test 43 gave `survived: 0/8`:
  ```
  KILLED   D1 cancelled arms pushed even after watch pushes (fail 1): a disarm or the kill switch with a watch and an arm in flight pushes only the watch’s state
  KILLED   D2 cancelled arms never pushed (fail 5): the kill switch is re-checked after the baseline | disarm during an in-flight arm cancels it | a cancelled in-flight arm is told why, with no watchId and no disarm event | a disarm or the kill switch with two arms in flight and no watch pushes once | disarming one user leaves another user’s arm in flight alone
  KILLED   D3 one push per cancelled arm (fail 1): a disarm or the kill switch with two arms in flight and no watch pushes once
  KILLED   D4 kill switch skips arm-only users (fail 3): the kill switch is re-checked after the baseline | a cancelled in-flight arm is told why, with no watchId and no disarm event | a disarm or the kill switch with two arms in flight and no watch pushes once
  KILLED   D5 kill switch skips watch-only users (fail 1): setKillSwitch(true) disarms all with why=kill_switch and arm() is refused
  KILLED   D6 disarm by watchId cancels arms too (fail 1): disarm during an in-flight arm cancels it
  KILLED   D7 cancelled-arm push carries watchId: undefined (fail 5): the kill switch is re-checked after the baseline | disarm during an in-flight arm cancels it | a cancelled in-flight arm is told why, with no watchId and no disarm event | a disarm or the kill switch with two arms in flight and no watch pushes once | disarming one user leaves another user’s arm in flight alone
  KILLED   D8 disarm cancels other users' arms (fail 1): disarming one user leaves another user’s arm in flight alone
  ```
  The final focused and full runs came after the script's restore.

**Full suite:** `npm test`, run once on the committed content.
```
1..287
# tests 287
# suites 0
# pass 287
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14615.0891
```
Warnings seen, all allowed:
```
# (node:47428) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time
# (node:39140) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:39980) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:26732) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:30708) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```
Each is followed by a "(Use `node --trace-warnings ...` …)" line, 5 in total. They come from the same places as before:
- MockTimers comes right before the relay tests.
- The SQLite warnings come right before the auth, db and settings server tests and the watch-hub tests.

**Self-review.**
- Only the two files changed. `git diff --check` is clean, and the committed blobs are LF (`i/lf w/lf`).
- No network calls, no subagents, nothing calls thump, no pushes, no git stash.

**Concerns:** none new. Two things go a little beyond the finding's wording, and both have tests:
- the once-per-call rule also covers two arms in flight with no watch (test 42);
- test 43 closes an existing coverage gap.

## Fix report (independent review cycle 2, fix round 1)
Commit: `d76fbb5 fix(server): replace the old watch at re-arm start (R52); hub hardening; tests`. It touches only `server/watches.js` (now 326 lines) and `tests/server-watches.test.mjs` (now 1159 lines): 161 insertions, 6 deletions.

**What changed in `server/watches.js`.**
1. **R52: replacement at re-arm start (item 1, IMPORTANT).**
   - `arm()` now removes the user's watch on the same source as soon as the pause check passes, before the `arming` push. The removal is silent: no push and no disarm event. This matches GoWatcher.arm.
   - The old removal, at the point where the new watch was created, is gone.
   - **Results:**
     - a re-arm that fails, is cancelled or is superseded leaves no watch on that source;
     - the old watch can't fire during the new baseline;
     - watches on other sources are untouched;
     - a refusal at the start (kill switch) changes nothing, because the check comes first.
   - **Poller:** if the old watch was its poller's only subscriber, the poller stops at once. The new watch starts a new poller when it is created.
2. **Poll failures are reported (item 2).** `tick`'s catch-all now calls `console.error('watch hub: poll failed', e?.name, e?.message)`: the error's name and message, nothing else.
3. **Re-entrancy guard (item 3).**
   - The subscriber loop re-checks `p.subs.has(w)` before each watch. A watch removed earlier in the same loop by a callback (deliver or logEvent calling disarm or stopAll) gets no fire, push, log or hold timer.
   - `stopAll` now also empties each poller's subscriber set. Without that, a `stopAll` from inside the loop would leave the set unchanged, and the check would not catch it.
4. **Unknown disarm reason (item 4).** `disarm` throws `TypeError('unknown disarm reason')` as its first step, before cancelling any arm or ending any watch.
   - It accepts only 'user' or an own key of `DISARM_TEXT`.
   - So prototype keys such as 'constructor' are rejected too.

**What changed in `tests/server-watches.test.mjs`.** There are 49 tests now. New tests are appended at the end, so earlier test numbers don't change.
- **Harness (item 5).** The fake `setTimer` records an error in the harness's `errors` list unless `Number.isFinite(ms) && ms >= 0`, so `afterEach` fails the test.
- **37, renamed** to `a throw inside a poll is contained and reported: …` (item 2).
  - It stubs `console.error` with `t.mock.method`, which is restored after the test.
  - It asserts exactly one call, `['watch hub: poll failed', 'Error', 'clock broke']`, and no call for the next, good poll.
  - No other test reaches the catch path: the focused output has no "poll failed" line.
- **44 `a re-arm replaces the old watch as it starts, so a re-arm that fails leaves no watch on that source`** (R52 test 1). Four cases:
  - a fatal baseline;
  - a non-fatal error on all 3 tries;
  - the stored kill switch, switched on during the baseline;
  - a user disarm during the baseline.

  In each case:
  - the error text is pushed (`idle` for the cancelled case), and nothing for the replaced watch;
  - `live()` is empty;
  - there is no disarm event;
  - a later new search doesn't fire;
  - no timers are left.
- **45 `a search that lands during a re-arm’s baseline is printed once, by the new watch`** (R52 test 2, the double-print trace).
  1. W1 is armed with baseline 'old'.
  2. The re-arm starts and W1 goes; `live()` is empty during the baseline.
  3. Goo shows 'paris' while the baseline is held.
  4. The baseline resolves 'old' and W2 is created.
  5. W2's first poll fires 'paris' once, and nothing fires after that. There are 3 fetches in all.
- **Success path (R52 test 3).** Test 26 (`arming again on the same source replaces the watch silently, leaving exactly one`) is unchanged and passes.
- **46 `a re-arm on another gooId stops the old poller and starts one for the new gooId`** (item 6).
  - After the re-arm on 'b', there are no more fetches for 'a'.
  - 'b' is polled at 2000, 3000 and 4000.
  - A new search on 'b' fires.
- **47 `a deliver that disarms the next subscriber or stops the hub mid-poll: no fire, push or hold timer for a removed watch`** (item 3). Two subscribers; when a's deliver gets the fired push, it calls `disarm('b', 'user')` or `stopAll()`.
  - b gets no fired push and no pending value. After the disarm, its only new push is its idle.
  - No hold timer is created for b, and none exists at all after stopAll.
  - The events are `disarm b, fire a` and `fire a` respectively.
  - The poller stops.
- **48 `disarm with an unknown reason throws before changing anything`** (item 4).
  - 'bogus', 'constructor' and `undefined`, with and without a watchId, all throw the TypeError.
  - The watch stays, the arm in flight still arms, and nothing is pushed or logged.
- **49 `a re-arm refused by the kill switch as it starts changes nothing: the old watch stays`.** This pins R52's position after the pause check. Mutation E3 below survived until this test was added.

**TDD evidence.**
- **RED:** `node --test tests/server-watches.test.mjs`, with tests 37 and 44–48 in place and before the hub changes.
  ```
  not ok 37 - a throw inside a poll is contained and reported: the timer never rejects and the next poll still runs
  not ok 44 - a re-arm replaces the old watch as it starts, so a re-arm that fails leaves no watch on that source
  not ok 45 - a search that lands during a re-arm’s baseline is printed once, by the new watch
  not ok 47 - a deliver that disarms the next subscriber or stops the hub mid-poll: no fire, push or hold timer for a removed watch
  not ok 48 - disarm with an unknown reason throws before changing anything
  1..48
  # tests 48
  # suites 0
  # pass 43
  # fail 5
  # cancelled 0
  # skipped 0
  # todo 0
  ```
  - 37: no `console.error` call (`+ []`).
  - 44, fatal case: `live()` still held W1 after the failed re-arm.
  - 45: `['paris', 'paris']`. W1 fired during the re-arm's baseline, then W2 fired the same search again.
  - 47, disarm case: b got a `fired` push (`id4`, 'rome') after its idle push.
  - 48: `Missing expected exception (TypeError).`
  - 46 passed at RED, since it pins existing behaviour. Mutations E2 and E13 are its RED.
  - 49 was added after GREEN. Mutation E3 is its RED.
  - Table tests stop at their first failing case. So a throwaway script outside the repo ran 47's stopAll case against the unchanged hub:
    ```
    stopAll inside a deliver: timers left 1 [600000] events [["fire","a"],["fire","b"]]
    ```
    That is a 10-minute hold timer for b, and a fire logged for b after stopAll. After the fix, the same script printed `stopAll inside a deliver: timers left 0 [] events [["fire","a"]]`.
- **GREEN:** the same command, on the committed content.
  ```
  1..49
  # tests 49
  # suites 0
  # pass 49
  # fail 0
  # cancelled 0
  # skipped 0
  # todo 0
  # duration_ms 685.1418
  ```
  One allowed warning:
  ```
  # (node:33548) ExperimentalWarning: SQLite is an experimental feature and might change at any time
  # (Use `node --trace-warnings ...` to show where the warning was created)
  ```
- **Mutation check:** a throwaway script outside the repo applied 13 mutations to `server/watches.js`, one at a time, then restored the file (hash verified).
  - The first run gave `survived: 1/13`: `SURVIVED E3 old watch removed before the pause check (fail 0)`.
  - After adding test 49, it gave `survived: 0/13`:
  ```
  KILLED   E1 R52 undone: old watch removed only when the new one is created (fail 2): tests 44, 45
  KILLED   E2 no replacement at all (fail 4): tests 26, 44, 45, 46
  KILLED   E3 old watch removed before the pause check (fail 1): tests 49
  KILLED   E4 re-arm removes every watch of the user (fail 4): tests 18, 28, 41, 48
  KILLED   E5 poll failure not reported (fail 1): tests 37
  KILLED   E6 poll failure reports the whole error (fail 1): tests 37
  KILLED   E7 no subscriber re-check in the loop (fail 1): tests 47
  KILLED   E8 stopAll keeps the subscriber sets (fail 1): tests 47
  KILLED   E9 unknown why accepted (fail 1): tests 48
  KILLED   E10 why checked after the arms are cancelled (fail 1): tests 48
  KILLED   E11 why checked with in (prototype keys pass) (fail 1): tests 48
  KILLED   E12 NaN hold delay (fail 19): tests 1, 2, 3, 4, 5, 15, 17, 20, 29, 33, 34, 35, 36, 37, 38, 40, 45, 46, 47 [harness: setTimer got a bad delay]
  KILLED   E13 replacement keyed on gooId and source (fail 1): tests 46
  ```
- **What the harness check adds:** a throwaway temp copy of the tests (outside the repo, with absolute imports) put back the old `setTimer` fake.
  - With the real hub it passes: `old harness, real hub: fail 0`.
  - E12 then fails only the two tests that wait for the hold to expire: `old harness, E12 NaN hold delay: fail 2: tests 5, 36`.
  - With the new fake, E12 fails 19 tests.
- The final focused and full runs came after the scripts restored the file.

**Full suite:** `npm test`, run once on the committed content.
```
1..293
# tests 293
# suites 0
# pass 293
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14415.1656
```
Warnings seen, all allowed:
```
# (node:40304) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time
# (node:20704) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:14792) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:51168) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:44156) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```
Each is followed by a "(Use `node --trace-warnings ...` …)" line, 5 in total. They come from the same places as before:
- MockTimers comes right before the relay tests.
- The SQLite warnings come right before the auth, db and settings server tests and the watch-hub tests.

Neither run printed "poll failed" or "setTimer got a bad delay".

**Self-review.**
- Only the two files changed. `git diff --check` is clean, and the committed blobs are LF (`i/lf w/lf`).
- No network calls, no subagents, nothing calls thump, no pushes, no git stash.
- The new `console.error` writes to stderr, with only the error's name and message, as specified.

**Concerns:** none new. Two things follow directly from R52, and both are covered by tests:
- **A disarm during a re-arm's baseline** now finds no watch, because the old one went silently when the re-arm started. It cancels the arm with a single `idle` push, without a watchId, and logs no disarm event (test 44, cancelled case).
- **Poller restart:** when the replaced watch was its poller's only subscriber, that poller stops when the re-arm starts. The new watch starts a fresh poller, whose first poll comes pollMs after the watch is created. Before, the shared poller kept running. Test 26 still sees exactly one watch and one poll timer.
