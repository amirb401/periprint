# Task 5 report: Goo fetcher

Implemented server/goo.js (createGooFetcher), readGo go_bad_json mapping in src/integrations/goSources.js, tests in tests/server-goo.test.mjs (13) and tests/goSources.test.mjs (+1).

TDD: RED `node --test tests/server-goo.test.mjs tests/goSources.test.mjs` -> 2 fail (6 pass): server-goo import of missing server/goo.js, and go_bad_json mapping (expected, nothing implemented). GREEN same command -> 20 pass, 0 fail.
Full: `npm test` -> tests 236, pass 236, fail 0.

Self-review: onCall exactly once per attempt (redirect, thrown fetch/timeout/body read error, challenge, bad json, parsed). No cache/in-flight cap. UA never logged or put in errors. Throws TypeError for unknown source (Object.hasOwn) or bad id. gateway/ untouched.
Note: a JSON body parsing to a non-object (e.g. null) is returned as-is; readGo handles it as "Bad response from Go".

## Fix report (review cycle 1)
Changed: drain 3xx body inside try; non-object JSON (null/array/number/string/bool) -> go_bad_json with onCall ok:false; added tests 3a-3e (500 onCall, non-object JSON, redirect drain, TimeoutError, challenge+throw, challenge+302, UA never in results).
Command: node --test tests/server-goo.test.mjs tests/goSources.test.mjs
1..26
# tests 26
# suites 0
# pass 26
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 736.4894
Command: npm test
1..242
# tests 242
# suites 0
# pass 242
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 15834.9953

## Fix report (review cycle 2, round 1)
Changed: onCall wrapped once (report, best-effort, try/catch) and used on every path; fetchSource never rejects for valid input and onCall count unaffected by throws. Tests: throwing onCall across 7 paths (result equals non-throwing result, call count 1 or 2); real AbortSignal.timeout (timeoutMs 20, fake fetch rejects with signal.reason); challenge+302 asserts onCall sequence. Note: first run showed 5 cancelled tests because AbortSignal.timeout timer is unref and the loop emptied; fixed with a ref keep-alive timer in the test.
Finding 2 (userAgent validation): no code change, per controller ruling (Task 10 refuses arm/peek when GOO_PARTNER_UA is missing, so fetchSource is never reached without a UA; a constructor guard would break that startup path).
Command: node --test tests/server-goo.test.mjs
1..21
# tests 21
# suites 0
# pass 21
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 440.8665
Command: npm test
1..244
# tests 244
# suites 0
# pass 244
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14706.966
Warnings seen (allowed): node:sqlite ExperimentalWarning, MockTimers ExperimentalWarning (relay.test.mjs).
