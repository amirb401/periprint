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

