# Task 4 report

Implemented server/auth.js (AUTH_PREFIX, newNonce, verifySignature, activate, authenticate) per brief and controller rulings. Repo modules live in server/repo/ (imports adjusted accordingly).
Tests: tests/server-auth.test.mjs, 13 tests (all brief cases plus RSA/Ed25519/P-384 refusal, non-integer deviceId, code_reuse persistence, revoked-user no-write, race rollback via trigger, platform truncation).

TDD: RED `node --test tests/server-auth.test.mjs` failed (module server/auth.js missing; 1 fail). GREEN: 13 pass, 0 fail.
Full suite `npm test`: tests 213, pass 213, fail 0.

Notes: first run had two test-side mistakes (channel 'partner' is not a valid channel; device_id count for safe-integer bad ids), fixed in tests only.
Self-review: blank name/email for an existing user are treated as "not given"; nullish name/email allowed only when the code has a user.

## Fix report (review cycle 1)
Changed server/auth.js: (1) name/email type checks moved after the code checks; (2) authenticate guards a missing user row (unknown_device, auth_fail logged); (3) activate reads code/user and runs all refusals inside tx() (refusals return normally, so only code_reuse commits on code_used; failures after writes throw). Signature check stays before the tx.
Tests added (5): non-string publicKey/sig; non-string nonce in authenticate; suspended user can activate; lowercase spaced code; non-string name with revoked/unknown/used code.
Command: `node --test tests/server-auth.test.mjs` -> tests 18, pass 18, fail 0.
Full: `npm test` -> tests 218, pass 218, fail 0, duration_ms 14156.

## Fix report (review cycle 2)
Changes: secp256k1 curve test + corrected comment; canonical base64url required for key and signature; signature checked before device_revoked (order unknown_device, bad_signature, device_revoked, suspended/revoked); stronger rollback/revoked-user/event assertions; tests for missing user row, non-string platform (stored null), junk-prefixed key, revoked device with junk vs valid signature.
```
$ node --test tests/server-auth.test.mjs (tail)
  duration_ms: 23.6645
  type: 'test'
  ...
1..22
# tests 22
# suites 0
# pass 22
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1255.8501
$ npm test (tail)
  duration_ms: 1.6466
  type: 'test'
  ...
1..222
# tests 222
# suites 0
# pass 222
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 15288.8918
```
Warnings seen in npm test: see commit run (node:sqlite ExperimentalWarning, MockTimers) - only allowed ones.

## Fix report (review cycle 2, round 2)
Key-side canonical tests now use '!' + publicKey (and publicKey + '!'). Verified they fail (2 fails) with the key canonical check disabled, pass with it restored.
```
1..22
# tests 22
# suites 0
# pass 22
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1931.5285
```
