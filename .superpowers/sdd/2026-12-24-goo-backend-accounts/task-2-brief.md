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
  - admin: `getAdmin(db)`, `createAdmin(db, { username, passwordHash, totpSecret, now })` (refuses if one exists), `createAdminSession(db, { tokenHash, expiresAt, ip, now })`, `getAdminSession(db, tokenHash)`, `deleteAdminSession(db, tokenHash)`, `addAudit(db, { ts, action, target, before, after, ip })`, `listAudit(db, { limit, before })`.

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

