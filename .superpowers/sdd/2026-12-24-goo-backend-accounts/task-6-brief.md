### Task 6: Watch hub (pollers, delivery, grace, limits on time)

**Files:**
- Create: `server/watches.js`
- Test: `tests/server-watches.test.mjs`

**Interfaces:**
- Consumes: `fetchSource` (Task 5), `readGo`, `sourceFor`, `validField`, `defaultFieldFor` (Task 1), `getSettings` shape (Task 3).
- Produces: `createWatchHub({ goo, getSettings, logEvent, now, setTimer, clearTimer, newId })` →
  - `arm({ userId, deviceId, gooId, source, field, maxArmMinutes }) → Promise<{ ok: true, watchId } | { ok: false, error, fatal }>`. It takes a baseline with up to 3 tries on `net` errors (as `GoWatcher.arm`), refuses when `killSwitch` is on (`error: 'Goo is paused by PeriPrint right now'`), and replaces the same user's existing watch on the same source.
  - `disarm(userId, why, watchId?)`: `why ∈ 'user'|'grace'|'max_time'|'admin'|'kill_switch'|'suspended'`. Pushes `state idle` (or `error` with a reason text for non-user whys) and logs `disarm` with `detail.why`.
  - `attach(userId, deliver)` / `detach(userId)`. `deliver(msg) → boolean` (false = no socket). `detach` starts the `graceSeconds` timer, and `attach` cancels it.
  - `ack(userId, firedId)`, `pending(userId) → [{ id, value, source, field }]`, `watches(userId) → [{ watchId, source, field, armedAt }]`, `count(userId) → number`.
  - `peek({ gooId, source, field }) → Promise<{ value, error }>` (served from a running poller's result if under 1000 ms old, else one fetch).
  - `live() → [{ userId, gooId, source, field, armedAt, subscribers }]`, `setKillSwitch(on)`, `stopAll()`.
- Behaviour:
  - Pollers are keyed `${gooId}|${source}`, with one timer per poller at `getSettings().pollMs` (read on each tick). On errors they back off with today's formula: `min(8000, pollMs * 2 ** min(3, errors))`.
  - Each subscriber has its own baseline, field and settle state, using the same rules as `GoWatcher._tick`.
  - A fatal result ends that poller's watches with `state error`.
  - On fire, the watch is removed, the value is put in the user's pending list (dropped after `firedHoldMinutes`), `deliver({ type: 'fired', id, value, source, field })` is called, and `logEvent({ type: 'fire', value, … })` is logged.
  - The max-time timer is `maxArmMinutes`.
  - Pushes are `deliver({ type: 'state', state, detail })` with today's detail texts ("Waiting for a new one…", "`<error>`. Still watching…").
  - Logs `goo_error` (with the readGo error text) on a fatal result and on the first error of each error streak (not on every retry).

- [ ] **Step 1: Write failing tests** with a manual clock/timer harness (as in `tests/go.test.mjs`) and a scripted `goo.fetchSource`:
  - `two users on the same gooId+source share one fetch per tick, each fires from its own baseline`
  - `settle sources fire only after two identical polls`
  - `fired while detached → pending, delivered value kept until ack, gone after ack` (Review Focus 2)
  - `pending expires after firedHoldMinutes`
  - `detach then no attach within graceSeconds → disarm why=grace; attach within → still armed`
  - `maxArmMinutes reached → disarm why=max_time`
  - `setKillSwitch(true) disarms all with why=kill_switch and arm() is refused`
  - `poller stops (no more fetches) when the last subscriber leaves`
  - `fatal Go error ends the watch with the readGo message`
  - `peek reuses a fresh poller result (no extra fetch)`
- [ ] **Step 2: Run** `node --test tests/server-watches.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(server): watch hub with shared pollers, held delivery and grace"`

---

