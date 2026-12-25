# PeriPrint Backend (accounts, server-side Goo polling, admin console) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the open `/go/*` proxy and the Render gateway with one Node backend on Render. It holds accounts (activation code + device key), the locked Goo IDs, the server-side Goo pollers pushed to phones over WebSocket, limits, logs and an admin console. The PWA's Goo routine moves onto it.

**Architecture:** `server/` is a plain Node 24 service (`node:http`, `node:sqlite`, `node:crypto`, plus `ws`). Pure modules with injected clock/fetch/timers are wired together in `server/index.js`. One WebSocket per phone carries activation, auth, arm/disarm/peek and pushes. The admin console is static vanilla HTML/JS under `/admin`, backed by a JSON API with cookie sessions (Google sign-in, limited to `ADMIN_EMAIL`). The Goo source definitions move to `src/integrations/goSources.js`, which both the PWA and the server import (Render's root is the repo root for this reason).

**Tech Stack:** Node 24 (`node:sqlite` DatabaseSync, WAL), `ws@8`, WebCrypto ECDSA P-256, vanilla ES modules (PWA, no build), `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-24-goo-backend-accounts-design.md` (read it first; this plan argues from it).

## Global Constraints

- Vanilla ES modules, no build step. Tests: `node --test tests/*.test.mjs` (`npm test`). Local Node may be 22 (`node:sqlite` prints an ExperimentalWarning; that's fine). Render runs `NODE_VERSION=24`.
- The server's only npm dependency is `ws`. Everything else comes from Node built-ins.
- **Never call `POST /api/thump/<id>`.** Manual Goo checks use `GET https://api.qoogle.co/api/last/99999` only.
- The partner UA (`GOO_PARTNER_UA` env) exists only on the server and is never sent to a client or shown unmasked.
- Admin sign-in is Google OpenID Connect (authorization code + PKCE), limited to `ADMIN_EMAIL` (owner decision, 2026-12-25). `GOOGLE_CLIENT_SECRET` exists only on the server and is never sent to a client, logged, or shown. Tests never contact Google (fake `fetch`).
- Goo origin from `GOO_ORIGIN` env, default `https://api.qoogle.co`, paths = today's `GO_PATHS`.
- Poll interval floor is **1000 ms**.
- Defaults (`server/settings.js` `DEFAULTS`): `maxWatches: 1, maxArmMinutes: 30, armsPerHour: 30, peeksPerMinute: 6, pollMs: 1000, killSwitch: false, storeValues: true, eventRetentionDays: 90, valueRetentionDays: 30, firedHoldMinutes: 10, graceSeconds: 60`. Per-user overridable: `maxWatches, maxArmMinutes, armsPerHour, peeksPerMinute`.
- Goo ID: `/^[A-Za-z0-9_-]{1,64}$/`, set once by the user, **unique across users**. Only the admin changes it.
- Activation codes: single use, 12 chars from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, shown as `XXXX-XXXX-XXXX`. Input is normalised (uppercase, spaces/dashes stripped).
- Device auth: ECDSA P-256 / SHA-256 over the UTF-8 string `periprint-auth:<nonce>`, signature IEEE-P1363 (64 bytes) base64url, public key SPKI base64url.
- Logs store the fired/peeked value only while `storeValues` is on. stdout logs are metadata-only (no Goo IDs, no values).
- The server sends no CORS headers. The WebSocket checks `Origin` against `ALLOWED_ORIGINS` when present, and allows it when absent.
- Every PWA release bumps `sw.js` `VERSION` and `src/ui/platform.js` `APP_VERSION` together and adds a `## vNN` CHANGELOG section (`npm run version:check`). This work ships as **v32**.
- `.assetsignore` must exclude `server/` (secrets/server code never served by the Worker).
- The relay is untouched.

## Review Focus

1. **IndexedDB unavailable** (private mode, the store fell back to memory): activation must refuse ("This browser can't keep your activation. Open PeriPrint from the Home Screen app, not a private tab"), never activate a key that vanishes on reload. Pinned in Task 12.
2. **The value fires while the phone is reconnecting**: it is delivered once in the next `welcome.pending`, and not again after `ack`. Pinned in Task 6.
3. **Same device opens a second socket** (second tab, or a reconnect before the old socket is noticed dead): the newer socket wins, the older is closed with 4003, and pushes go to the newer. Pinned in Task 7.
4. **Messy Goo ID input** (spaces around it, invalid characters, already set, someone else's): trimmed, `invalid` / `locked` / `taken` replies, nothing written on refusal. Pinned in Task 2 (repo) and Task 7 (session).
5. **The server restarted while armed** (deploy): watches are in memory and gone. A client that believed it was armed gets `welcome.watches: []` and shows "Not armed: the connection was reset. Arm again." instead of a stuck "Armed". Pinned in Task 12.

---

## File map

| Path | Responsibility |
|---|---|
| `src/integrations/goSources.js` | **shared** Goo source table, paths, `readGo`, field helpers (PWA + server) |
| `server/package.json` | `ws` dependency, `"type": "module"` |
| `server/db.js` | open SQLite, pragmas, schema migrations |
| `server/repo/users.js`, `codes.js`, `devices.js`, `events.js`, `settings.js`, `admin.js` | all SQL, one area per file |
| `server/settings.js` | `DEFAULTS`, validation, effective per-user limits |
| `server/limits.js` | in-memory sliding-window limiter |
| `server/auth.js` | activation and device signature checks |
| `server/goo.js` | the Goo HTTP fetcher (UA, challenge retry, counters) |
| `server/watches.js` | poller hub: one poller per (gooId, source), subscribers, hold/ack, grace, max time, peek |
| `server/session.js` | per-socket protocol handler + registry of live sessions |
| `server/admin/google.js`, `api.js` | admin Google sign-in and JSON API |
| `server/admin/public/index.html`, `admin.js`, `admin.css` | console UI |
| `server/index.js` | HTTP + WebSocket wiring, timers, env |
| `src/core/deviceKey.js` | PWA device key create/load/sign |
| `src/integrations/gooClient.js` | PWA WebSocket client (replaces `GoWatcher`) |
| `src/ui/account.js` | activation screen + account line |
| removed | `gateway/`, `src/integrations/go.js`, Worker `/go/*`, `tests/gateway.test.mjs` |

---

### Task 1: Shared Goo source module

**Files:**
- Create: `src/integrations/goSources.js`
- Modify: `src/integrations/go.js` (re-export from goSources; removed in Task 13)
- Test: `tests/goSources.test.mjs`

**Interfaces:**
- Produces: `GO_ID_RE`, `GO_SOURCES` (unchanged shape), `GO_PATHS` (key → `(id) => path`, moved from `gateway/gateway.js`), `sourceFor(key)`, `fieldsFor(key)`, `defaultFieldFor(key)`, `validField(source, field)`, `readGo(source, json, field) → { sig, value, error, fatal, net? }` (moved verbatim from `go.js`, including its error-string mapping).

- [ ] **Step 1: Write the failing test** `tests/goSources.test.mjs`. Move the `readGo` / `fieldsFor` / `defaultFieldFor` cases from `tests/go.test.mjs` here (import from `goSources.js`) and add:

```js
test('GO_PATHS matches the documented Go endpoints', () => {
  assert.equal(GO_PATHS.last('12'), '/api/last/12');
  assert.equal(GO_PATHS['last-deleted']('12'), '/pro-api/12/last-deleted');
  assert.equal(GO_PATHS.autofill('12'), '/pro-api/12/autofill');
  assert.equal(GO_PATHS['last-bd']('12'), '/pro-api/12/last-bd');
  assert.equal(GO_PATHS['last-deleted-bd']('12'), '/pro-api/12/last-deleted-bd');
});
test('every GO_SOURCES key has a path', () => {
  for (const k of Object.keys(GO_SOURCES)) assert.equal(typeof GO_PATHS[k], 'function', k);
});
```

- [ ] **Step 2: Run** `node --test tests/goSources.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3: Create `goSources.js`** by moving the definitions. `go.js` imports them and re-exports `GO_ID_RE, GO_SOURCES, sourceFor, fieldsFor, defaultFieldFor, validField, readGo` so nothing else changes yet. `GO_PATHS` omits `live-text` (no UI uses it).
- [ ] **Step 4: Run** `npm test`. Expected: all PASS (including the old `go.test.mjs`).
- [ ] **Step 5: Commit** `git commit -m "refactor: move Goo source table to shared goSources module"`

---

### Task 2: Server scaffold, SQLite schema and repositories

**Files:**
- Create: `server/package.json`, `server/db.js`, `server/repo/{users,codes,devices,events,settings,admin}.js`
- Test: `tests/server-repo.test.mjs`

**Interfaces:**
- Produces:
  - `openDb(file = ':memory:') → DatabaseSync`: `journal_mode=WAL` (file only), `foreign_keys=ON`, migrations tracked in `PRAGMA user_version`.
  - Schema exactly as the spec's data model. `users.goo_id` has `UNIQUE`, `devices` has a partial unique index `ON devices(user_id) WHERE revoked_at IS NULL`, `events` has indexes on `(ts)`, `(user_id, ts)`, `(type, ts)`. Timestamps are ms integers. `users.limits` and `events.detail` are JSON text.
  - users: `createUser(db, { name, email, channel = 'direct' }) → id`, `getUser(db, id) → row|null` (limits parsed), `listUsers(db, { q, status, limit = 50, offset = 0 }) → { rows, total }` (q matches name/email/goo_id), `updateUser(db, id, patch)` (patch keys: `name, email, status, statusReason, notes, limits`), `setGooId(db, id, gooId) → 'ok'|'invalid'|'locked'|'taken'` (trims, validates `GO_ID_RE`, refuses if already set), `adminSetGooId(db, id, gooId|null) → 'ok'|'invalid'|'taken'` (null unlocks), `touchUser(db, id, now)`.
  - codes: `createCodes(db, { count = 1, channel = 'direct', note = '', userId = null, now }) → string[]` (formatted), `normalizeCode(s) → string`, `getCode(db, code)`, `useCode(db, code, deviceId, now)`, `revokeCode(db, code, now)`, `listCodes(db, { state: 'unused'|'used'|'revoked'|undefined, limit, offset }) → { rows, total }`.
  - devices: `addDevice(db, { userId, publicKey, platform, now }) → id` (revokes the user's other live devices in the same transaction), `getDevice(db, id)`, `revokeDevices(db, userId, now)`, `touchDevice(db, id, { now, ip })`.
  - events: `addEvent(db, { ts, userId, deviceId, type, source, field, value, detail, ip })`, `queryEvents(db, { userId, type, from, to, limit = 200, before }) → rows` (newest first), `purgeEvents(db, { now, eventDays, valueDays }) → { deleted, cleared }`, `bumpGooCalls(db, minute, { calls, errors, challenges })` (upsert-add), `gooCallsSince(db, minute) → rows`.
  - settings: `readSettings(db) → object` (raw stored keys), `writeSettings(db, patch)`.
  - admin: `getAdmin(db)`, `createAdmin(db, { username, passwordHash, totpSecret, now })` (refuses if one exists; both, and the `admin` table, are removed again in Task 8 when sign-in moves to Google), `createAdminSession(db, { tokenHash, expiresAt, ip, now })`, `getAdminSession(db, tokenHash)`, `deleteAdminSession(db, tokenHash)`, `addAudit(db, { ts, action, target, before, after, ip })`, `listAudit(db, { limit, before })`.

- [ ] **Step 1: Write `server/package.json`**: `{ "name": "periprint-server", "private": true, "type": "module", "engines": { "node": ">=22.5" }, "dependencies": { "ws": "^8.18.0" } }`. Run `cd server && npm install`. Commit the lockfile. Add `server/node_modules` and `server/data` to `.gitignore`.
- [ ] **Step 2: Write the failing tests** in `tests/server-repo.test.mjs` (fresh `openDb()` per test):

```js
test('setGooId: trims, sets once, refuses taken/invalid/locked', () => {
  const db = openDb(); const a = createUser(db, { name: 'A', email: 'a@x' }); const b = createUser(db, { name: 'B', email: 'b@x' });
  assert.equal(setGooId(db, a, '  99999 '), 'ok');
  assert.equal(getUser(db, a).goo_id, '99999');
  assert.equal(setGooId(db, a, '12'), 'locked');
  assert.equal(setGooId(db, b, '99999'), 'taken');
  assert.equal(setGooId(db, b, 'bad id!'), 'invalid');
  assert.equal(getUser(db, b).goo_id, null);
  assert.equal(adminSetGooId(db, a, null), 'ok');
  assert.equal(setGooId(db, b, '99999'), 'ok');
});
test('codes are 14 chars formatted, single-use, normalised on lookup', () => {
  const db = openDb(); const [c] = createCodes(db, { now: 1 });
  assert.match(c, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
  assert.ok(getCode(db, c.toLowerCase().replace(/-/g, ' ')));
});
test('addDevice revokes the user’s previous device', () => { /* add two, first has revoked_at set */ });
test('purgeEvents deletes old events and clears old values only', () => {
  // ts: now-91d (deleted), now-31d with value (kept, value null), now-1d with value (kept, value kept)
});
test('bumpGooCalls adds within the same minute', () => { /* two bumps → calls summed */ });
```

- [ ] **Step 3: Run** `node --test tests/server-repo.test.mjs`. Expected: FAIL.
- [ ] **Step 4: Implement** `db.js` and the repo files with prepared statements. `createCodes` uses `crypto.randomInt` over the alphabet and retries on the (unlikely) primary-key clash.
- [ ] **Step 5: Run** the test. Expected: PASS.
- [ ] **Step 6: Commit** `git commit -m "feat(server): SQLite schema and repositories"`

---

### Task 3: Settings, effective limits, rate limiter

**Files:**
- Create: `server/settings.js`, `server/limits.js`
- Test: `tests/server-settings.test.mjs`

**Interfaces:**
- Consumes: `readSettings`, `writeSettings` (Task 2).
- Produces:
  - `DEFAULTS` (Global Constraints), `USER_OVERRIDABLE = ['maxWatches','maxArmMinutes','armsPerHour','peeksPerMinute']`.
  - `getSettings(db) → { ...DEFAULTS, ...stored }`.
  - `updateSettings(db, patch) → { ok: true, settings } | { ok: false, error }`: rejects unknown keys and wrong types, `pollMs < 1000`, any count/minutes/days `< 1` (except `killSwitch`/`storeValues` booleans).
  - `effectiveLimits(settings, userLimits) → { maxWatches, maxArmMinutes, armsPerHour, peeksPerMinute }` (only `USER_OVERRIDABLE` keys from userLimits apply).
  - `createLimiter(now = Date.now) → { hit(key, max, windowMs) → boolean }`: true = allowed and recorded, false = over the limit (not recorded).

- [ ] **Step 1: Write failing tests**: `updateSettings(db, { pollMs: 999 })` → `ok:false`; `{ pollMs: 1500 }` → persisted; `{ foo: 1 }` → `ok:false`; `effectiveLimits(DEFAULTS, { armsPerHour: 5, pollMs: 10 })` → `armsPerHour 5`, no `pollMs` key; the limiter allows 3 of `hit('k',3,1000)`, refuses the 4th, and allows again after the clock moves 1000 ms.
- [ ] **Step 2: Run** `node --test tests/server-settings.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(server): settings defaults, limits and rate limiter"`

---

### Task 4: Activation and device-signature auth

**Files:**
- Create: `server/auth.js`
- Test: `tests/server-auth.test.mjs`

**Interfaces:**
- Consumes: repo users/codes/devices/events (Task 2).
- Produces:
  - `AUTH_PREFIX = 'periprint-auth:'`, `newNonce() → string` (32 random bytes, base64url).
  - `verifySignature(publicKeySpkiB64u, nonce, sigB64u) → boolean` (`crypto.verify('sha256', …, { key, format: 'der', type: 'spki', dsaEncoding: 'ieee-p1363' }, …)`; false on any parse error).
  - `activate(db, { code, publicKey, name, email, platform, nonce, sig, ip, now }) → { ok: true, userId, deviceId } | { ok: false, reason: 'bad_code'|'code_used'|'code_revoked'|'bad_signature'|'bad_input'|'goo_user_revoked' }`. It checks the signature first (proves the phone holds the key), then the code. On `code_used` it logs `code_reuse` on the code's user. On success it creates the user if the code has none (name/email required, trimmed, ≤ 100/200 chars), otherwise updates the name/email if given. It refuses if that user is `revoked`, then `addDevice`, `useCode` and logs `activated`. Everything runs in one transaction.
  - `authenticate(db, { deviceId, nonce, sig, now, ip }) → { ok: true, user, device } | { ok: false, reason: 'unknown_device'|'device_revoked'|'bad_signature'|'suspended'|'revoked', detail? }` (`detail` = `status_reason` for suspended/revoked). Logs `auth_fail` with the reason on failure.

- [ ] **Step 1: Write failing tests** using real keys from `globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign','verify'])`. Export the public key as `spki`, sign `AUTH_PREFIX + nonce`, base64url both. Cases: activate ok → user + device exist, code used; same code again with a new key → `code_used` and a `code_reuse` event on that user; signature over a different nonce → `bad_signature`; authenticate ok; after a second activation for the same user (a new code with `userId`), the first device → `device_revoked`; suspended user → `suspended` with detail; random deviceId → `unknown_device`.
- [ ] **Step 2: Run** `node --test tests/server-auth.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(server): activation codes and device-key auth"`

---

### Task 5: Goo fetcher

**Files:**
- Create: `server/goo.js`
- Test: `tests/server-goo.test.mjs` (port the relevant cases from `tests/gateway.test.mjs`)

**Interfaces:**
- Consumes: `GO_PATHS` (Task 1).
- Produces: `createGooFetcher({ fetchFn, origin, userAgent, timeoutMs = 8000, onCall }) → { fetchSource(source, gooId) → Promise<object> }`. The result is Go's parsed JSON, or a synthetic `{ error: 'go_redirected', status } | { error: 'go_challenged', status } | { error: 'go_unreachable' } | { error: 'go_bad_json', status }`. `readGo` already maps the first three; add `go_bad_json` → "Bad response from Go", non-fatal, `net: true`, in `goSources.js`. `onCall({ ok, challenge })` is called once per HTTP attempt (feeds `bumpGooCalls`).

- [ ] **Step 1: Write failing tests** (fake `fetchFn` as in `gateway.test.mjs`): sends `user-agent: <userAgent>`, `accept: application/json`, `redirect: 'manual'` to `origin + GO_PATHS[source](id)`; a 302 → `go_redirected`; 403 text/html then 200 → JSON returned, 2 calls, `onCall` saw `challenge: true` once; two challenges → `go_challenged`; a throw → `go_unreachable`; a Go error JSON (`{ error: 'Invalid goo_id' }`, status 404) is returned as-is.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** (the challenge detection is the same as `gateway.js` `isChallenge`).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(server): Goo fetcher with partner UA and challenge retry"`

---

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

### Task 8: Admin Google sign-in (replaces password, TOTP and CLI)

> Owner decision (2026-12-25): the admin signs in with Google, limited to `ADMIN_EMAIL`. This replaces the password/TOTP/`create-admin` design first built in this task. Those commits stay in history; this task deletes their files.

**Files:**
- Create: `server/admin/google.js`
- Delete: `server/admin/password.js`, `server/admin/totp.js`, `server/cli.js`, `tests/server-admin-auth.test.mjs`
- Modify: `server/db.js` (drop the `admin` table: edit the initial schema in place, since nothing is deployed yet, with no new migration), `server/repo/admin.js` (remove `getAdmin` and `createAdmin`), and the tests that used them
- Test: `tests/server-admin-google.test.mjs`

**Interfaces:**
- Produces: `createGoogleAuth({ clientId, clientSecret, redirectUri, adminEmail, fetchFn = fetch, now = Date.now, timeoutMs = 10_000 }) → { configured, start(), finish({ code, state, cookieState }) }`
  - `configured` is true only when all four strings are non-empty.
  - `start() → { state, url }`:
    - It creates a random `state` (32 bytes, base64url) and a PKCE verifier (32 bytes, base64url).
    - It keeps them in memory for 10 minutes, at most 1,000 pending (the oldest is dropped).
    - `url` is `https://accounts.google.com/o/oauth2/v2/auth` with `client_id`, `redirect_uri`, `response_type=code`, `scope=openid email`, `state`, `code_challenge` (the S256 of the verifier) and `code_challenge_method=S256`.
  - `finish({ code, state, cookieState }) → Promise<{ ok: true, email } | { ok: false, reason, email? }>`, which never throws:
    - `state` must equal `cookieState` and be pending and unexpired. It is consumed either way. Otherwise the reason is `bad_state`, and Google is not called.
    - It POSTs to `https://oauth2.googleapis.com/token`, form-encoded: `code`, `client_id`, `client_secret`, `redirect_uri`, `grant_type=authorization_code`, `code_verifier`. The request has a timeout. A network error or timeout gives `google_unreachable`, a non-2xx gives `google_refused`, and no usable `id_token` gives `google_bad_response`.
    - The ID token comes straight from Google's token endpoint over TLS, so its claims are checked without verifying the signature (OpenID Connect Core 3.1.3.7). `iss` must be `https://accounts.google.com` or `accounts.google.com`, `aud` must equal `clientId`, `exp` must be in the future (60 s leeway), and `email_verified` must be true. Otherwise the reason is `bad_token`.
    - The token's `email` is compared case-insensitively with `adminEmail`. A match gives `{ ok: true, email }`; anything else gives `{ ok: false, reason: 'not_admin', email }`.
    - It never logs or returns the code, the tokens or the client secret.

- [ ] **Step 1: Write failing tests** with a fake `fetch` and clock:
  - the `start()` URL parameters and the S256 challenge;
  - a state that is mismatched, unknown, expired or reused gives `bad_state` with no fetch;
  - a Google network error, a 400, non-JSON and a missing `id_token` give the matching reasons;
  - a wrong `iss`, a wrong `aud`, an expired token and an unverified email give `bad_token`;
  - another verified email gives `not_admin` with that email;
  - the admin's email in a different case gives `ok`;
  - the token request body carries the verifier, the redirect URI and the secret;
  - pending states are capped.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, delete the old files, and drop the `admin` table and its repo functions.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(server): admin Google sign-in; remove password, TOTP and create-admin"`

---

### Task 9: Admin JSON API

**Files:**
- Create: `server/admin/api.js`
- Test: `tests/server-admin-api.test.mjs`

**Interfaces:**
- Consumes: Tasks 2–8 (`createGoogleAuth` from Task 8). `registry.get(userId)?.pushAccount()` / `.kick()`, `hub.disarm`, `hub.live`, `hub.setKillSwitch`.
- Produces: `createAdminApi({ db, hub, registry, publicOrigin, now, limiter, google }) → { handle({ method, path, headers, body, ip }) → Promise<{ status, headers, body }> }` for `path` under `/admin/api/`. JSON in and out.
  - Session (Google sign-in, Task 8): `GET oauth/start` redirects (302) to Google and sets `pp_oauth=<state>; HttpOnly; Secure; SameSite=Lax; Path=/admin/api/oauth; Max-Age=600`. `GET oauth/callback?code&state` clears `pp_oauth` and calls `google.finish`. On success it sets the cookie `pp_admin=<32-byte b64u token>; HttpOnly; Secure; SameSite=Strict; Path=/admin; Max-Age=43200` and redirects to `/admin/`. On failure it redirects to `/admin/?login=<reason>`. The DB stores a sha256 of the token. `oauth/start` and `oauth/callback` share a limit of 10 per 15 min per IP. Sign-ins are logged in audit as `login` / `login_fail` with the Google email. `POST logout`.
  - Every other route needs a valid session (401 otherwise). Every non-GET needs `Origin === publicOrigin` (403 otherwise).
  - Routes:
    - `GET users?q&status&offset`, `GET users/:id` (user + devices + last 100 events + unused codes for that user)
    - `PATCH users/:id {name,email,notes,status,statusReason,limits}`: suspending or revoking disarms with why `suspended` and kicks the session. Any change pushes `account`.
    - `PUT users/:id/goo-id {gooId|null}`, `POST users/:id/codes {note}` (issue a code for that user), `POST users/:id/disarm`
    - `GET codes?state&offset`, `POST codes {count (1–100), channel, note}`, `POST codes/:code/revoke`
    - `GET live` → `{ watches: hub.live(), connections: registry.all().length, gooCalls: gooCallsSince(last 6 h) }`
    - `GET events?userId&type&from&to&before`
    - `GET settings` → settings + `gooPartnerUa` masked to the first 12 chars + `…`. `PATCH settings` goes through `updateSettings`, and a `killSwitch` change calls `hub.setKillSwitch`.
    - `GET audit?before`
  - Every mutating route writes `addAudit` with before/after. Changes to a user also log the event `account_changed` on that user (the spec's event list).

- [ ] **Step 1: Write failing tests**: a callback whose state doesn't match → redirect to `/admin/?login=failed` with no Google call; a non-admin Google account → `/admin/?login=not_admin` and an audit `login_fail`; the admin's account → the session cookie, a redirect to `/admin/` and an audit `login`; the 11th oauth request in 15 min → `/admin/?login=too_many_attempts`; a request without the cookie → 401; a POST with a wrong `Origin` → 403; suspend → the fake session got `kick('suspended', reason)` and the hub disarm was called with `suspended`; `PATCH settings {pollMs: 500}` → 400; `GET settings` never contains the full UA; `POST codes {count: 3}` → 3 codes plus an audit row.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with a small route table (method + regex). No framework.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(server): admin JSON API"`

---

### Task 10: Server entry point, deployment config, gateway removal

**Files:**
- Create: `server/index.js`
- Modify: `render.yaml`, `.assetsignore`, `.gitignore`, `DEPLOY.md` (replace the "Go gateway (Render)" section)
- Delete: `gateway/`, `tests/gateway.test.mjs`
- Test: `tests/server-index.test.mjs`

**Interfaces:**
- Consumes: everything above.
- Produces: `startServer({ port, dataDir, env, fetchFn = fetch, now = Date.now }) → Promise<{ url, close() }>` (exported for tests; the module also self-starts when run directly).
  - Env: `PORT`, `DATA_DIR` (default `./data`; DB at `<DATA_DIR>/periprint.db`), `GOO_PARTNER_UA` (required: warn and refuse every `arm`/`peek` with "Goo isn't configured on the server" when missing), `GOO_ORIGIN`, `ALLOWED_ORIGINS` (comma list), `PUBLIC_ORIGIN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ADMIN_EMAIL` (warn when any is missing: the console can't sign in). The Google redirect URI is `<PUBLIC_ORIGIN>/admin/api/oauth/callback`.
  - Routes:
    - `GET /healthz` → `{ ok: true }`
    - `/admin` and `/admin/` → `server/admin/public/index.html`; `/admin/*.js|css` → static, `cache-control: no-store`
    - `/admin/api/*` → the admin API (body limit 64 KB)
    - WebSocket upgrade on `/ws` (`ws` `noServer`, `maxPayload: 16384`, Origin check). Server-side, a socket silent for 50 s is terminated.
  - Timers: flush the Goo call counters to `bumpGooCalls` every 60 s, and run `purgeEvents` at start and every 24 h.
  - stdout logs one line per WebSocket connect/close and per admin request: status and timing only.

- [ ] **Step 1: Write failing tests** (start on port 0 with a temp `dataDir` and a fake `fetchFn` that returns `/api/last` JSON):
  - `/healthz` → 200
  - `/admin/` → 200 HTML
  - end to end over a real `ws` client with WebCrypto keys: the admin creates a code via `repo` → the client activates → `setGooId 99999` → `arm last/query` → the fake Go changes `query` → the client receives `fired` with the new query
  - a WebSocket with `Origin: https://evil.test` → rejected
- [ ] **Step 2: Run** `node --test tests/server-index.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement `server/index.js`.**
- [ ] **Step 4: Update the config:**
  - `render.yaml`: a new service `periprint-backend`, `rootDir` unset (repo root), `buildCommand: cd server && npm ci`, `startCommand: node server/index.js`, `healthCheckPath: /healthz`, a disk `{ name: data, mountPath: /var/data, sizeGB: 1 }`, env `NODE_VERSION=24`, `DATA_DIR=/var/data`, and `GOO_PARTNER_UA`, `ALLOWED_ORIGINS`, `PUBLIC_ORIGIN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ADMIN_EMAIL` as `sync: false`. `buildFilter` paths: `server/**`, `src/integrations/goSources.js`. Leave the region unset with a comment: "choose at creation".
  - `.assetsignore`: replace `gateway/` with `server/`.
  - `DEPLOY.md`: the new "Backend (Render)" section, covering setup, Google sign-in setup (OAuth client, redirect URI, env vars), env vars, "deploy only when Live shows no watches", and the later dev split.
- [ ] **Step 5: Delete** `gateway/` and `tests/gateway.test.mjs`.
- [ ] **Step 6: Run** `npm test`. Expected: all PASS.
- [ ] **Step 7: Commit** `git commit -m "feat(server): HTTP/WebSocket entry, Render blueprint; remove old gateway"`

---

### Task 11: Admin console UI

**Files:**
- Create: `server/admin/public/index.html`, `admin.js`, `admin.css`
- Test: manual (below). The API behind it is covered by Task 9.

**Interfaces:**
- Consumes: the Task 9 routes only.
- Produces:
  - Pages (hash routes): `#login`, `#users`, `#user/<id>`, `#codes`, `#live`, `#logs`, `#settings`, `#audit`. Spec "Admin console" lists each page's contents.
  - `#login` shows a "Sign in with Google" link to `/admin/api/oauth/start`. When the page was opened with `?login=<reason>` (`not_admin`, `failed`, `cancelled`, `too_many_attempts`, `not_configured`), it also shows a message for that reason.
  - Layout:
    - Mobile-first, works at 360 px width. Nav collapses to a top bar.
    - Calm style matching the PWA (system font, the same dark palette as `styles.css`).
    - Flags shown on users: `code_reuse`, `goo_id_taken`, `auth_fail` count, `limit_hit` count, all from the last 7 days.
  - Behaviour:
    - Live refreshes every 5 s and shows a Goo calls/min sparkline (inline SVG) for the last 6 h.
    - Newly generated codes appear in a copyable list.
    - Destructive actions (suspend, revoke, unlock Goo ID, new code for a user, kill switch) ask for confirmation.
    - Any 401 sends you to `#login`.

- [ ] **Step 1: Build the three files.**
- [ ] **Step 2: Manual check.** This needs a Google OAuth client; if none exists yet, do it with the owner at Task 14. Register `http://localhost:10000/admin/api/oauth/callback` as a redirect URI, then run `PUBLIC_ORIGIN=http://localhost:10000 GOO_PARTNER_UA=x GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… ADMIN_EMAIL=… node server/index.js`. Expected:
  - Sign in with Google works, and another Google account is refused.
  - You can generate 3 codes, suspend and reactivate a user created with one of them, change `pollMs` to 1500, and see 500 refused.
  - Audit shows each action.
  - Chrome DevTools at 375 px has no horizontal scroll.
- [ ] **Step 3: Commit** `git commit -m "feat(server): admin console UI"`

---

### Task 12: PWA device key and Goo client

**Files:**
- Create: `src/core/deviceKey.js`, `src/integrations/gooClient.js`
- Test: `tests/deviceKey.test.mjs`, `tests/gooClient.test.mjs`

**Interfaces:**
- Consumes: `createStore`/`MemoryStore` API (`get/set/delete`), the Task 7 wire protocol, `GO_SOURCES` helpers.
- Produces:
  - `deviceKey.js`:
    - `loadDevice(store) → Promise<{ deviceId, publicKey, sign(text) → Promise<b64u> } | null>`
    - `createDeviceKeys() → Promise<{ keyPair, publicKey }>` (non-extractable private key; `publicKey` = SPKI b64u)
    - `saveDevice(store, { deviceId, keyPair, publicKey })`, `clearDevice(store)`
    - KV key `'device'`. The `CryptoKey` is stored directly (structured clone).
    - `canPersistKeys(store) → boolean`: false when the store is the memory fallback.
  - `gooClient.js`: `class GooClient` with `constructor({ url, store, WebSocketImpl = globalThis.WebSocket, now, setTimer, clearTimer, heartbeatMs = 25000 })`.
    - Same consumer surface as `GoWatcher`: `state`, `detail`, `armed`, `onState`, `onFire(value, { source, field })`, `arm({ source, field }) → Promise<boolean>`, `disarm()`.
    - `peek(source, field) → Promise<{ value, error }>`.
    - Account: `account` (null until welcome), `onAccount(account)`, `activated` (bool), `activate({ code, name, email }) → Promise<{ ok, reason }>`, `setGooId(id) → Promise<{ ok, reason }>`, `connect()`, `close()`.
    - `onFire` is awaited, then `ack {id}` is sent. Pending values in `welcome` are fired the same way.
    - Reconnects with backoff 1 s → 2 s → 4 s, max 8 s.
    - On `refused` it stops reconnecting for `device_revoked|unknown_device|revoked` (state `error` with the human text) and retries `suspended` only on `connect()`.
  - Human texts for refusals:
    - `suspended` → "Your PeriPrint account is paused: <detail>. Contact support."
    - `device_revoked` → "This phone is no longer activated. Contact support for a new code."
    - `unknown_device` → same as `device_revoked`
    - `limit maxWatches|armsPerHour|peeksPerMinute` → "You've reached the limit for <arming / tests> for now. Try again in a while."

- [ ] **Step 1: Write failing tests:**
  - deviceKey: create → save → load → `sign` verifies with `crypto.subtle.verify` against the saved public key; `canPersistKeys(new MemoryStore())` → false (Review Focus 1 core check)
  - gooClient with a fake WebSocket class driving server messages:
    - `activate sends signed activate after challenge and saves deviceId`
    - `auth on reconnect signs the new nonce`
    - `arm → state armed; fired → onFire awaited then ack sent`
    - `welcome.pending fires once and acks`
    - `client believed armed, welcome.watches empty → state error 'Not armed: the connection was reset. Arm again.'` (Review Focus 5)
    - `refused device_revoked → no further reconnects, human text`
    - `limit armsPerHour → state error with limit text`
- [ ] **Step 2: Run** `node --test tests/deviceKey.test.mjs tests/gooClient.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: PWA device key and WebSocket Goo client"`

---

### Task 13: PWA UI, Worker cleanup, release v32

**Files:**
- Create: `src/ui/account.js`
- Modify:
  - `src/ui/integrations.js`: swap `GoWatcher` for `GooClient`; the Goo ID becomes set-once
  - `src/ui/settings.js`: add `backendUrl: ''`; `goId` becomes display-only, read from the account
  - `src/ui/setup.js` (account line)
  - `worker/index.js`: remove `handleGo` and `GO_*`
  - `wrangler.jsonc`: drop `"/go/*"` from both `run_worker_first`
  - `sw.js`: precache list `go.js` → `goSources.js`, `gooClient.js`, `deviceKey.js`, `account.js`; remove the `go/` network-only rule
  - `src/ui/platform.js`, `CHANGELOG.md`
- Delete: `src/integrations/go.js`, `tests/go.test.mjs` (cases already ported in Tasks 1/12)
- Test: `npm test` + `npm run version:check` + the manual check below

**Interfaces:**
- Consumes: `GooClient`, `deviceKey` (Task 12).
- Produces:
  - `src/ui/account.js` `createAccount(client, { store }) → { el, open() }`.
  - Activation sheet:
    - Fields: code, name, email.
    - On iOS outside standalone (`/iPad|iPhone|iPod/.test(navigator.userAgent) && !matchMedia('(display-mode: standalone)').matches && !navigator.standalone`), it shows "Add PeriPrint to your Home Screen, then activate there" instead of the form.
    - When `!canPersistKeys(store)` it shows the Review Focus 1 text instead of the form.
  - Account line in Setup: "Account: <name> · <status> · Goo ID <id> 🔒", or "Not activated" with an Activate button.
  - Goo block:
    - With no account, the arm button opens activation.
    - With no Goo ID, a "Set my Goo ID" field + confirm ("This can't be changed later without contacting support.") calls `client.setGooId`. `taken` shows "This Goo ID is already in use. Contact support."
    - When locked, it shows the ID read-only.
    - "Test connection" calls `client.peek`.
  - `backendUrl` setting under Troubleshooting (empty = `DEFAULT_BACKEND_URL` exported from `gooClient.js`; set to the real Render URL in Task 14).

- [ ] **Step 1: Implement the UI changes** above, keeping the Solo quick button and the arm card behaviour (`paint`, `onArmedChange`) unchanged in shape.
- [ ] **Step 2: Remove the Worker Goo route and old files.** Run `grep -rn "integrations/go.js\|/go/\|GoWatcher\|GO_GATEWAY" src worker sw.js wrangler.jsonc`. Expected: no hits.
- [ ] **Step 3: Bump to v32** in `sw.js` and `platform.js`, and add the CHANGELOG `## v32` entry:
  - Goo now runs through PeriPrint's own server and needs a one-time activation code.
  - The Goo ID is set once and locked.
  - Test connection now asks the server.
- [ ] **Step 4: Run** `npm test && npm run version:check`. Expected: all PASS, "version v32 OK".
- [ ] **Step 5: Manual check** with `npm run serve:https` and a local server (`ALLOWED_ORIGINS=https://localhost:8443 …`), on desktop Chrome with the mock transport:
  - Activate with a console-made code.
  - Set Goo ID `99999`.
  - Arm "Last search".
  - On another device, search on the owner's Goo page. Expected: printed in the queue preview.
  - Reload the page. Expected: still activated.
  - Suspend from the console. Expected: the Goo block shows the paused text.
- [ ] **Step 6: Commit** `git commit -m "feat: Goo through PeriPrint backend with activation (v32)"`

---

### Task 14: Deploy and cutover (owner + engineer together)

**Files:**
- Modify: `src/integrations/gooClient.js` (`DEFAULT_BACKEND_URL` = the real service URL), `DEPLOY.md` (fill in the URL)

- [ ] **Step 1:** In Render, create the Blueprint service from `render.yaml` (paid instance, the region the owner picks, 1 GB disk). Set `GOO_PARTNER_UA`, `ALLOWED_ORIGINS=https://periprint.blizovsky37.workers.dev,https://periprint-dev.blizovsky37.workers.dev`, `PUBLIC_ORIGIN=https://<service>.onrender.com`, plus the Google sign-in env from Step 2. Expected: `/healthz` → `{"ok":true}`.
- [ ] **Step 2:** Google sign-in. In Google Cloud Console, create a project, the OAuth consent screen (External; scopes `openid` and `email`; add the owner's Gmail as a test user or publish the app), and an OAuth client (Web application) with the redirect URI `https://<service>.onrender.com/admin/api/oauth/callback`. In Render, set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ADMIN_EMAIL`. Expected: `/admin` → Sign in with Google → the console, and another Google account is refused.
- [ ] **Step 3:** Read-only check of the PRO paths on `api.qoogle.co`: from the Render shell run `curl -A "$GOO_PARTNER_UA" https://api.qoogle.co/pro-api/<owner PRO id>/last-deleted` from the Render shell. Expected: JSON (if the error strings or shape differ from `11q.co`, set `GOO_ORIGIN=https://11q.co`).
- [ ] **Step 4:** Set `DEFAULT_BACKEND_URL`, commit, and run `npm run deploy:dev`. On the owner's real iPhone (installed home-screen app) and Android:
  - activate, set ID, arm, search on Goo, print
  - toggle airplane mode for 20 s while armed, then search. Expected: the value prints after reconnect.
  - suspend mid-arm from the console.
- [ ] **Step 5:** `npm run deploy` (prod). Delete the Worker secrets: `npx wrangler secret delete GO_GATEWAY_URL` / `GO_GATEWAY_SECRET` (and `--env dev`).
- [ ] **Step 6:** After a few days of normal use, delete the old Render service `smartprint-gointegration`.
- [ ] **Step 7: Commit** `git commit -m "chore: point PWA at the production backend"`
