# Task 2 report

Implemented server/package.json (+lockfile, ws), server/db.js (openDb with WAL for files, foreign_keys, user_version migrations; plus exported `tx` helper), and server/repo/{users,codes,devices,events,settings,admin}.js per the brief and controller rulings (INTEGER ids, code PK normalised 12 chars, goo_calls.minute epoch ms, findUserByGooId, `now` params on setGooId/adminSetGooId, useCode fills user_id from device, id-cursor `before`, createAdmin returns boolean). .gitignore: server/node_modules, server/data.

## TDD
RED: `node --test tests/server-repo.test.mjs` -> ERR_MODULE_NOT_FOUND server/db.js (expected, nothing implemented).
GREEN: same command -> tests 12, pass 12, fail 0. Full `npm test`: tests 175, pass 175, fail 0.

## Tests
12 tests: brief's 5 (3 stubs made real), plus goo id lock/clear/refusals, users CRUD/search, codes use/revoke/list, events filters/cursor, settings, admin/session/audit.

## Self-review
- Admin table constrained to id=1 (single row). audit before/after stored as JSON text.
- createCodes/addDevice run in BEGIN IMMEDIATE transactions; writeSettings also transactional.
- Concern: none significant. users.js/codes.js use LIKE with escaped wildcards for q.

## Fix report (review cycle 1)
Changed: useCode now `WHERE ... AND used_at IS NULL AND revoked_at IS NULL`, returns boolean; bumpGooCalls floors minute; settings.js writeSettings and purgeEvents use `tx()`; activation_codes.channel CHECK added in migration 1; empty-patch updateUser already no-op (tested).
New tests: useCode single-use/revoked, useCode keeps pre-set user_id, partial unique index on devices, updateUser empty patch, bumpGooCalls floors mixed-ms inputs.
Commands: `node --test tests/server-repo.test.mjs` -> tests 16, pass 16, fail 0. `npm test` -> tests 179, pass 179, fail 0.

## Fix report (round 2)
Changed: `tx()` in server/db.js is re-entrant: if `db.isTransaction` it just returns `fn()` (outer owns COMMIT/ROLLBACK); otherwise BEGIN IMMEDIATE/COMMIT/ROLLBACK as before. Migrations use their own BEGIN, unchanged.
Tests added: nested addDevice+addEvent commit with outer tx; throw after nested writes rolls back everything; fresh tx() works after rollback (isTransaction false).
Commands: `node --test tests/server-repo.test.mjs` -> tests 18, pass 18, fail 0. `npm test` -> tests 181, pass 181, fail 0.

## Fix report (round 3)
Changed: createAdmin uses ON CONFLICT DO NOTHING (errors surface); engines ^22.16.0 || >=24; tx() uses SAVEPOINT when nested, ROLLBACK guarded by isTransaction (also in migrations); revokeCode guarded (unused, not revoked) and returns boolean; listCodes uses Object.hasOwn (unknown state = no filter); setGooId/adminSetGooId throw 'unknown user'; addDevice calls revokeDevices; .assetsignore gets server/.
Tests added: createAdmin errors, nested savepoint, revokeCode guards + state counts, unknown state, unknown user, file DB WAL/reopen, LIKE escaping, locked refusal.
Command: `node --test tests/server-repo.test.mjs`, raw output (warning lines + tail):
```
# (node:12432) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
1..26
# tests 26
# suites 0
# pass 26
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 608.6399
```
Command: `npm test` tail:
```
# tests 189 / # suites 0 / # pass 189 / # fail 0 / # cancelled 0 / # skipped 0 / # todo 0
```

## Fix report (round 4: lowercase Goo IDs)
Changed: users.js gets normGooId (trim+lowercase); setGooId, adminSetGooId (non-null) and findUserByGooId use it before validating/taken-check/store. New test 'Goo IDs are stored and matched lowercase'.
`node --test tests/server-repo.test.mjs` tail:
```
# (node:15832) ExperimentalWarning: SQLite is an experimental feature and might change at any time
1..27
# tests 27
# suites 0
# pass 27
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 867.9569
```
`npm test` tail: tests 190, pass 190, fail 0, cancelled 0, skipped 0, todo 0.
