# Task 3 report

Implemented server/settings.js (DEFAULTS, USER_OVERRIDABLE, getSettings, updateSettings all-or-nothing with key-naming errors, effectiveLimits) and server/limits.js (createLimiter sliding window, prunes expired hits, deletes empty keys, refused hits not recorded). Tests: tests/server-settings.test.mjs (4 tests).

TDD: RED `node --test tests/server-settings.test.mjs` -> 1 fail (modules missing, expected). GREEN same command -> 4 pass, 0 fail.
Full suite `npm test`: tests 194, pass 194, fail 0.

Self-review: no extra scope; Node built-ins only. No concerns.

## Fix report (review cycle 1)
Changed: limiter refused-hit test; removed dead branch in limits.js, added 60 s sweep + size(), sweep test; timer caps (MAX_TIMER_MS, per-key caps) in updateSettings and effectiveLimits with tests; deepEqual->equal.

Command: node --test tests/server-settings.test.mjs
```
  ...
1..7
# tests 7
# suites 0
# pass 7
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 465.0322
```
Command: npm test (warnings: ExperimentalWarning for SQLite and MockTimers, allowed)
```
  ...
1..197
# tests 197
# suites 0
# pass 197
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14029.6307
```

## Fix report (review cycle 2)
Changed: limiter stores an entry only when a hit is recorded; validValue helper shared by updateSettings/getSettings (stored unknown/invalid rows ignored); Number.isSafeInteger everywhere; tests for sweep-survival, non-object patches, at-cap persistence, 2**60, stored bad rows.
Command: node --test tests/server-settings.test.mjs
```
  ...
1..10
# tests 10
# suites 0
# pass 10
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 502.3276
```
Command: npm test (SQLite/MockTimers ExperimentalWarnings allowed)
```
  ...
1..200
# tests 200
# suites 0
# pass 200
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14569.0871
```
