### Task 7: WebSocket session protocol and registry

**Files:**
- Create: `server/session.js`, `server/events.js`
- Test: `tests/server-session.test.mjs`

**Interfaces:**
- Consumes: Tasks 2–6.
- Produces:
  - `createEventLog({ db, getSettings, now }) → logEvent(ev)`. It drops `value` unless `storeValues`, and throttles `auth_ok` to one per connection (the caller passes `connId`).
  - `createRegistry() → { claim(userId, deviceId, session) → previous|null, get(userId), release(userId, session), all() }`. One session per user. `claim` returns the session it replaced so the caller can close it with 4003 (Review Focus 3).
  - `createSession({ db, hub, registry, limiter, logEvent, getSettings, now, ip, send, close, connId }) → { open(), onMessage(text), onClose() }`.
  - Wire protocol (JSON, `type` field). Client → server: `activate {code, publicKey, name, email, platform, sig}`, `auth {deviceId, sig}`, `setGooId {gooId}`, `peek {source, field}`, `arm {source, field}`, `disarm {watchId?}`, `ack {id}`, and the raw string `{"type":"ping"}` (answered with `{"type":"pong"}`). Server → client: `challenge {nonce}`, `welcome {deviceId, account, limits, killSwitch, watches, pending}` where `account = { name, email, status, gooId, gooIdLocked }`, `refused {reason, detail}` followed by `close(4401)`, `state {state, detail, watchId?}`, `fired {id, value, source, field}`, `peekResult {value, error}`, `gooIdResult {ok, reason}`, `account {account}`, `limit {which}`, `error {reason}` (bad message).
  - Rules:
    - Nothing but `activate`/`auth`/ping is accepted before auth. There's a 10 s auth timeout (`close(4002)`).
    - `arm` refusals: no Goo ID → `state error 'Set your Goo ID first'`. `count >= maxWatches` → `limit {which:'maxWatches'}`. Over `armsPerHour` → `limit {which:'armsPerHour'}`.
    - Over `peeksPerMinute` → `limit {which:'peeksPerMinute'}`.
    - `setGooId` maps the repo result to `gooIdResult`. On `taken` it logs `goo_id_taken` with `detail.otherUserId`.
    - Logged events: `arm`, `peek` (with value), `limit_hit`.
    - On auth success it calls `touchDevice`/`touchUser` and `hub.attach`. `onClose` calls `hub.detach` only if this session still owns the registry slot.
  - Session also exposes `pushAccount()` (re-reads the user, sends `account`) and `kick(reason, detail)` (sends `refused`, closes 4401). The admin API (Task 9) uses them through `registry.get(userId)`.

- [ ] **Step 1: Write failing tests** with a fake `send`/`close` capturing messages and real Tasks 2–6 modules (fake goo):
  - `activate → welcome with deviceId, account.gooId null`
  - `messages before auth are refused`; `auth timeout closes 4002`
  - `setGooId: ok, then locked; '  12 ' trimmed; another user's id → taken + goo_id_taken event` (Review Focus 4)
  - `arm without gooId → state error`; `arm over armsPerHour → limit`
  - `second session for the same user: first closed 4003, fired goes to the second` (Review Focus 3)
  - `suspended user → refused suspended with reason, close 4401`
  - `storeValues off → fire event has value null`
  - `ping → pong without auth`
- [ ] **Step 2: Run** `node --test tests/server-session.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(server): WebSocket session protocol and registry"`

---

