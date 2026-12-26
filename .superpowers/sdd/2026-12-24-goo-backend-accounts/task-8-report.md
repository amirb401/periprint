# Task 8 report: admin Google sign-in (replaces password, TOTP and CLI)

**Status:** DONE
**Commit:** `f6fffa4 feat(server): admin Google sign-in; remove password, TOTP and create-admin` (branch `amirb401/PeriPrint`, not pushed)

## What I implemented

`server/admin/google.js` (new, 120 lines, `node:crypto` only, no npm dependency):
- Exports `createGoogleAuth`, `GOOGLE_AUTH_URL`, `GOOGLE_TOKEN_URL` and `GOOGLE_ISSUERS`, with the exact values from the rulings. `GOOGLE_ISSUERS` is `Object.freeze`d: same value, but no other module can widen the allow-list.
- `createGoogleAuth({ clientId, clientSecret, redirectUri, adminEmail, fetchFn = fetch, now = Date.now, timeoutMs = 10_000 })` returns `{ configured, start, finish }`.
- `configured`: all four values are strings that are non-empty after trimming. When false, `start()` throws `Error('google sign-in is not configured')` and `finish()` resolves `{ ok: false, reason: 'not_configured' }`.
- `start()`:
  - Prunes expired entries. If 1,000 are still pending, it deletes the first in Map insertion order.
  - Stores `state → { verifier, expiresAt: now() + 600_000 }`. The state and the verifier are each 32 random bytes, base64url.
  - Builds the URL with `URLSearchParams`, with exactly the 7 parameters in the brief's order. No `login_hint`, `prompt` or `access_type`.
  - Returns only `{ state, url }`.
- `finish()` follows the rulings' order, with the whole body inside try/catch:
  1. `not_configured`.
  2. Consumes the state if it is pending.
  3. `bad_state` with no fetch when: an input is not a non-empty string, the code is over 2,048 characters, the state does not match the cookie, nothing was pending, or the entry expired (`expiresAt <= now()`).
  4. Calls `fetchFn` with exactly the init from the rulings (form body, `redirect: 'error'`, `AbortSignal.timeout(timeoutMs)`). A throw or rejection gives `google_unreachable`. `!res.ok` gives `google_refused`, without reading the body. A JSON failure, a non-object body or a bad `id_token` gives `google_bad_response`.
  5. Decodes the token: exactly 3 parts, base64url payload, a plain JSON object. Anything else gives `google_bad_response`.
  6. Checks the claims (`iss`, string `aud === clientId`, finite `exp` with 60 s leeway, `email_verified` `true`/`'true'`, non-empty `email`). A failure gives `bad_token`, without the email.
  7. Compares the trimmed, lowercased emails: `{ ok: true, email }` or `{ ok: false, reason: 'not_admin', email }`.
- A code comment says why the signature is not verified (OpenID Connect Core 3.1.3.7). The module has no `console` or `process` use at all.

Removal of the old design:
- Deleted `server/admin/password.js`, `server/admin/totp.js`, `server/cli.js` and `tests/server-admin-auth.test.mjs`.
- `server/db.js`: removed the `CREATE TABLE admin (...)` block from the initial schema in place. There is no new migration and no `user_version` change.
- `server/repo/admin.js`: removed `getAdmin` and `createAdmin` and rewrote the header comment. The session and audit functions are byte-for-byte unchanged.
- `tests/server-repo.test.mjs`:
  - Removed the `getAdmin`/`createAdmin` imports and assertions, and the `createAdmin: constraint errors…` test.
  - Renamed `admin: single admin, sessions, audit` to `admin: sessions, audit`. Every session and audit assertion is kept.
  - Added one test: the schema has no `admin` table, and `admin_sessions` and `audit` remain. This is the RED test for the schema edit; no existing test listed the tables.

## Tests

`tests/server-admin-google.test.mjs` has 25 tests. The fake fetch records `(url, init)` and returns `{ ok, status, json }` or throws. The clock is fake, and ID tokens are built as `b64u(header).b64u(payload).sig`. No test contacts Google.

Coverage of the brief's Step 1 and the rulings:
- **`start()`:** the URL has exactly the 7 parameters in order, with their values. The state and the challenge are 43-character base64url strings, fresh on each call. The URL contains neither the admin's address nor the secret. The exported constants have the ruled values.
- **PKCE link:** `sha256(code_verifier).base64url === code_challenge`. A second test runs two sign-ins in flight and shows that each state keeps its own verifier.
- **Token request:** the URL, the exact init keys, POST, the headers, `redirect: 'error'`, an `AbortSignal`, and a form body whose keys are in order and carry the code, the client ID, the secret, the redirect URI, the grant type and the verifier.
- **`bad_state`, with no fetch, in each case:**
  - A mismatched cookie. It still consumes the URL's state; the cookie's own state stays pending.
  - An unknown state.
  - An expired state: 599,999 ms works, 600,000 ms is refused.
  - Reuse after a success (the required single-use test).
  - Malformed inputs (each one consumes the state), plus `finish()` / `finish(null)` / shapeless inputs.
  - A code of 2,049 characters is refused; one of exactly 2,048 is accepted.
- **Google failures:**
  - A network error gives `google_unreachable`, and the state stays consumed.
  - An AbortError rejection gives `google_unreachable` (the required test).
  - A real `AbortSignal.timeout` with `timeoutMs: 20` gives `google_unreachable`. This shows `timeoutMs` reaches the signal.
  - 400/401/403/500/503 give `google_refused`, and `json()` is never called.
  - Non-JSON, a non-object body, or a missing/empty/non-string `id_token` gives `google_bad_response`.
  - Malformed JWTs give `google_bad_response`: 1, 2 or 4 parts, an empty or non-JSON payload, a JSON non-object, and junk characters that Node's decoder would silently skip.
- **`bad_token`:** a wrong or missing or array `iss`; a wrong, differently-cased, array or missing `aud`; `exp` at exactly the leeway edge, past, a string, missing or `1e400` (which parses to Infinity); `email_verified` false/`'false'`/`'TRUE'`/1/missing; `email` empty/non-string/missing. Every result is exactly `{ ok: false, reason: 'bad_token' }`, with no email.
- **Accepted:** both issuers, `email_verified: 'true'`, and `exp` 59 s in the past (inside the leeway).
- **Email matching:** another verified email gives `not_admin` with that email. A different case or surrounding spaces still give `ok` (on the token side and on the `ADMIN_EMAIL` side).
- **Pending cap:** after 1,001 starts, the first state gives `bad_state`, while the second and the newest still work. A separate test steps the clock back to show that expired entries are pruned before the cap drops a live one.
- **`configured`:** for each of the four keys, missing (`undefined`/`null`), blank (`''`, whitespace) or a number gives `configured` false. In each case `start()` throws the exact error, `finish()` gives `not_configured` and nothing is fetched.
- **Never throws:** a `fetchFn` that resolves to `null` and a clock that throws after `start()` both give `server_error` (see Concerns 1).
- **No leaks:** over results covering ok, not_admin, bad_token, google_refused (Google's error body echoes the secret and the code), google_bad_response and google_unreachable (the thrown error's message holds the secret and the code), plus a bad_state, `JSON.stringify(result)` never contains the secret, the code, the verifier, the access token or the id_token. The `start()` result contains neither the secret nor the verifier.

**Mutation check.** This is my own throwaway script, run outside the repo, and the file was restored byte-identical. I applied 20 plausible bugs to `google.js` one at a time, and the Google tests caught all 20:
- no pruning, no cap, an expiry off by one, the state not consumed, the cookie not compared, the code cap off by one;
- no base64url check, no exp leeway, an Infinity `exp` accepted, an array `aud` accepted, a truthy `email_verified`, a case-sensitive email, `not_admin` without the email;
- the error body read, the wrong verifier sent, redirects followed, blank values counted as configured, a `login_hint` leak, the secret echoed, the timeout ignored.

The "timeout ignored" mutant shows up as a cancelled test ("Promise resolution is still pending…"), not a failed one.

## TDD evidence

### RED
Command: `node --test tests/server-admin-google.test.mjs tests/server-repo.test.mjs` (run with the new test file and the repo-test edits in place, before any implementation)

```
# Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'C:\\Users\\amir.blizovsky\\orca\\workspaces\\periprint\\PeriPrint\\server\\admin\\google.js' imported from C:\\Users\\amir.blizovsky\\orca\\workspaces\\periprint\\PeriPrint\\tests\\server-admin-google.test.mjs
not ok 1 - tests\\server-admin-google.test.mjs
# (node:45616) ExperimentalWarning: SQLite is an experimental feature and might change at any time
not ok 17 - schema has no admin table (the admin signs in with Google); admin_sessions and audit stay
    The expression evaluated to a falsy value:
      assert.ok(!tables.includes('admin'))
# tests 28
# suites 0
# pass 26
# fail 2
# cancelled 0
# skipped 0
# todo 0
```
Why these failures were expected:
- `server/admin/google.js` did not exist yet, so the whole Google test file failed to load.
- The `admin` table was still in the initial schema.
- The other 26 repo tests passed because they don't depend on the removed functions; their imports had already been trimmed.

### GREEN
Focused, final tree. Command: `node --test tests/server-admin-google.test.mjs tests/server-repo.test.mjs`
```
# (node:50568) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# tests 52
# pass 52
# fail 0
# cancelled 0
```
Full suite, final committed tree. Command: `npm test` (= `node --test tests/*.test.mjs`)
```
# tests 369
# suites 0
# pass 369
# fail 0
# cancelled 0
# skipped 0
# todo 0
```
Every warning line in the full run (each is followed by Node's standard `# (Use \`node --trace-warnings ...\` to show where the warning was created)` hint line):
```
# (node:46064) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time
# (node:9296) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:27692) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:36816) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:38188) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:11560) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```
These are only the two allowed kinds (MockTimers from `relay.test.mjs`, and SQLite once per `node:sqlite` test subprocess). Apart from the `> periprint@1.0.0 test` / `> node --test tests/*.test.mjs` npm header, there are no lines outside TAP.

### Removal grep
- The rulings' literal pattern, `grep -rn "createAdmin\|getAdmin\|totp\|cli.js\|hashPassword\|verifyPassword" server tests`, matches only `createAdminSession` / `getAdminSession` in `server/repo/admin.js` and `tests/server-repo.test.mjs`. That is a substring match on functions the rulings keep.
- A word-bounded check (`grep -rnw "createAdmin\|getAdmin\|totp\|hashPassword\|verifyPassword\|verifyTotp\|newTotpSecret\|otpauthUri" server tests`) finds nothing.
- `git grep -i -E "cli\.js|create-admin|ADMIN_PASSWORD|totp|password_hash|admin/password|FROM admin\b|INTO admin\b" -- . ':!docs'` finds nothing.

## Files changed
- Added `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/server/admin/google.js`
- Added `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/tests/server-admin-google.test.mjs`
- Modified `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/server/db.js`
- Modified `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/server/repo/admin.js`
- Modified `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/tests/server-repo.test.mjs`
- Deleted `server/admin/password.js`, `server/admin/totp.js`, `server/cli.js`, `tests/server-admin-auth.test.mjs`

## Self-review findings
- I re-read the final module against every ruling line: the check order, the exact fetch init, the reason names, the result shapes and the comment. No gaps.
- I fixed one item: a needless spread in the constants test (`[...GOOGLE_ISSUERS]`), since a frozen array `deepEqual`s a plain one.
- I made no network calls. Every `createGoogleAuth` in the tests gets a fake `fetchFn`.

## Concerns and judgment calls (the rulings were silent on these)
1. **`server_error` as the catch-all reason.** The rulings require `finish()` to never throw but don't name the reason for an unexpected error. I reused `server_error`, the catch-all reason `server/session.js` already uses. It is reachable only through a broken injected `fetchFn` (one that resolves to a non-response) or a throwing clock. Task 9 would map it to `?login=failed` like the other non-special reasons. Rename it if you prefer another word.
2. **The base64url alphabet check on the ID-token payload** (`/^[A-Za-z0-9_-]+$/`). Node's `Buffer.from(s, 'base64url')` silently skips junk characters (I verified this with a space, `*` and `=`). Without the check, a payload that is not base64url would still decode, which contradicts the ruling's "anything else returns `google_bad_response`". As a side effect, a padded payload is refused. JWS (RFC 7515 §2) forbids padding and Google never pads.
3. **Values are used as given, not trimmed.** Per the rulings, trimming applies only to the `configured` check and to the email comparison. An env var with stray spaces around the client ID would therefore count as configured but fail at sign-in (`bad_token` from the `aud` mismatch, or Google refusing). Task 9, which reads the env, may want to trim.
4. **A timeout during the response-body read gives `google_bad_response`.** A timeout that fires after the headers arrive (while `res.json()` is reading) falls in the rulings' "JSON parse failure" bucket, not `google_unreachable`. This is a rare edge case and it affects only the audit reason.
5. **Extra tests beyond the required list:** two sign-ins in flight, the 2,048-character boundary, the real `AbortSignal.timeout`, pruning before the cap with a stepped-back clock (the only way to observe pruning), never-throws/`server_error`, and the new schema test in `server-repo.test.mjs`.

---

# Fix round 1 (cycle 1 review: three Minor findings)

**Status:** DONE
**Commit:** `e41aae6 fix(server): Google sign-in trims its config, body-read failures are unreachable, error bodies cancelled; tests` (on `amirb401/PeriPrint`, not pushed)

## What I changed (`server/admin/google.js`)
1. **Config trimmed once, at construction.**
   - The destructuring renames the options to `rawClientId`, `rawClientSecret`, `rawRedirectUri` and `rawAdminEmail`. The public option names are unchanged.
   - The trimmed copies take the original names (`clientId`, …). So the auth URL, the token request body, the `aud` check and the email comparison all use the trimmed values with no other edits. The `raw*` names appear only on the four trimming lines (checked by grep).
   - `configured` becomes "all four trimmed values are non-empty". A non-string trims to `''`, so the semantics are unchanged.
   - The `filled` helper is replaced by `trimmed`. The email comparison is now `email.trim().toLowerCase() !== adminEmail.toLowerCase()`, since `adminEmail` is already trimmed.
2. **Body-read failures give `google_unreachable`.**
   - The `!res.ok` check and `text = await res.text()` now sit inside the network `try`, as the review suggested and as `server/goo.js` does. A reset, timeout or abort while the body is read gives `google_unreachable`.
   - `JSON.parse(text)` runs in its own `try`, so only malformed JSON gives `google_bad_response`.
   - Side effect, now tested: a `fetchFn` that resolves to a non-response such as `null` gives `google_unreachable` instead of `server_error`, because `res.ok` is evaluated inside the network `try`. `server_error` is now reachable only through a throwing clock.
3. **Error bodies are cancelled, never read.**
   - On `!res.ok` the code runs `try { Promise.resolve(res.body?.cancel()).catch(() => {}); } catch { /* ignore */ }`, then returns `google_refused`.
   - A synchronous throw is caught. `Promise.resolve` wraps any return value (a promise, a thenable or `undefined`), so a rejection is always handled.
   - The cancel is never awaited, and a missing body (`null`) is a no-op. The body is never read.

This also resolves Concerns 3 (raw config values) and 4 (a timeout during the body read gave `google_bad_response`) from the first report.

## Test changes (`tests/server-admin-google.test.mjs`, 25 → 28 tests)
- **The fake response now matches a real `Response` more closely.**
  - `text()` serves `body` as JSON text, or `raw` as-is.
  - `json()` is `JSON.parse(text())`.
  - `readError` makes both reads reject; it models a failure after the headers.
  - `body` is a stub whose `cancel()` is counted, or `stream` (any value, including `null`).
  - `text`, `json` and `cancel` calls are all counted.
- **Finding 1, new test `config values are trimmed once, and only the trimmed values are used`.** It builds the auth with `' cid \n'`, `' secret '`, `' https://x.test/admin/api/oauth/callback '` and `' Admin@Example.com '`, then checks:
  - `configured` is true;
  - the start URL has `client_id=cid` and the trimmed `redirect_uri`;
  - a token with `aud: 'cid'` and email `admin@example.com` gives `{ ok: true, email: 'admin@example.com' }`;
  - the token body has the trimmed `client_id`, `client_secret` and `redirect_uri`.
- **Finding 2, new test `a failure while reading the body is google_unreachable; malformed JSON is google_bad_response`.**
  - A 200 whose body read rejects with `TypeError('terminated')`, or with an AbortError `DOMException`, gives `google_unreachable`.
  - The texts `'{"id_token":'`, `'<html>oops</html>'` and `''` give `google_bad_response`.
- **Finding 3.**
  - The non-2xx test (400/401/403/500/503) now asserts `reads` deep-equals `{ text: 0, json: 0, cancel: 1 }`.
  - New test `a body cancel that throws or rejects, or no body at all, still gives google_refused`: a cancel that throws synchronously, a cancel that rejects, and `body: null` each give `google_refused`, with no `text()`/`json()` calls.
- **No-leak test extended.** Three new scenarios:
  - A 400 whose `cancel` rejects with an error carrying the secret and the code (`google_refused`).
  - Non-JSON text that echoes the secret and the code (`google_bad_response`).
  - A body read that rejects with a `TypeError` carrying the secret and the code (`google_unreachable`).

  `JSON.stringify(result)` still never contains the secret, the code, the verifier, the access token or the id_token.
- **The never-throws test was updated for the side effect above.** A fetch that resolves to `null` gives `google_unreachable`, and a clock that fails after `start()` gives `server_error`.

**Mutation check.** This is my own throwaway script, run outside the repo; the file was restored byte-identical. All 12 targeted mutants of the new code were caught:
- **The cancel guards:**
  - Dropping the `.catch` crashes the test file with an unhandled rejection, which proves the guard matters.
  - An unguarded cancel, and an awaited unguarded cancel, each turn into `google_unreachable` and fail the cancel-safety test.
  - Removing the cancel fails the `cancel: 1` assertion.
- **The old body-read classification:** moving the read back out of the network `try` fails the body-read test.
- **Every raw-value use site fails the trim test:** `client_id` and `redirect_uri` in the start URL; `client_id`, `client_secret` and `redirect_uri` in the token body; the `aud` check; the admin email.

## Test evidence

### RED: the new and updated tests against the unfixed module (`server/` identical to `f6fffa4`)
Command: `node --test tests/server-admin-google.test.mjs`
```
not ok 14 - a non-2xx answer gives google_refused; Google’s error body is cancelled, never read
    +   cancel: 0,
    -   cancel: 1,
not ok 16 - a failure while reading the body is google_unreachable; malformed JSON is google_bad_response
    +   reason: 'google_bad_response'
    -   reason: 'google_unreachable'
not ok 26 - config values are trimmed once, and only the trimmed values are used
    ' cid \n' !== 'cid'
not ok 27 - finish() never throws: a fetch that resolves to nothing is google_unreachable, a failing clock server_error
    +   reason: 'server_error'
    -   reason: 'google_unreachable'
# tests 28
# suites 0
# pass 24
# fail 4
# cancelled 0
# skipped 0
# todo 0
```
Warning lines in this run: none, because this file doesn't load `node:sqlite`.

Why each failure was expected:
- **#14:** the old code never cancelled the body.
- **#16:** the old code read with `res.json()` outside the network `try`, so a mid-body failure was classed as `google_bad_response`.
- **#26:** the old code used the raw config values.
- **#27:** the old code checked `res.ok` outside the network `try`, so a null response fell to `server_error`.

The cancel-safety test and the no-leak extension already pass on the old code, because it never calls `cancel` and never echoes anything. They are guards for the new code: the mutation check shows they fail if the cancel is unguarded.

### GREEN: covering tests
Command: `node --test tests/server-admin-google.test.mjs`
```
# tests 28
# suites 0
# pass 28
# fail 0
# cancelled 0
# skipped 0
# todo 0
```
Warning lines in this run: none.

### Full suite, final committed tree
Command: `npm test`
```
# tests 372
# suites 0
# pass 372
# fail 0
# cancelled 0
# skipped 0
# todo 0
```
Every warning line (each followed by Node's standard `--trace-warnings` hint line):
```
# (node:44224) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time
# (node:42912) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:43804) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:6672) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:51016) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:21824) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```
These are only the allowed kinds. Apart from the npm script header, there are no lines outside TAP. The total is 372 = 369 + the 3 new tests.

## Files changed in this round
- `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/server/admin/google.js`
- `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/tests/server-admin-google.test.mjs`

## Remaining notes
- `server_error` is still the catch-all reason (Concern 1 from the first report). It is now reachable only through a throwing clock.
- The cancel is deliberately not awaited, as the review specified. `AbortSignal.timeout` still bounds the request as before.

---

# Fix round 2 (cycle 2 review: two Minor findings; rulings amended with R67 and the `timeoutMs` bullet)

**Status:** DONE (one concern about the amended ruling, below)
**Commit:** `662aad0 fix(server): Google sign-in compares the admin email with ASCII-only case folding, validates timeoutMs; tests` (on `amirb401/PeriPrint`, not pushed)

## What I changed (`server/admin/google.js`)
1. **R67, the email check.**
   - New helper: `const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());`. This is the ruling's expression verbatim, with a comment explaining the U+212A KELVIN SIGN fold that rules out `toLowerCase()`.
   - The comparison is now `asciiLower(email) !== asciiLower(adminEmail)`. `email` is the token's value exactly as received, with no trimming. `adminEmail` is the copy trimmed at construction.
   - Results are unchanged: `{ ok: true, email }` or `{ ok: false, reason: 'not_admin', email }`, with the token's raw `email`.
   - The only `toLowerCase` left in the module is the prescribed per-character call inside `asciiLower`, which only ever sees `A`–`Z` (checked by grep). No string-wide `toLowerCase`/`toUpperCase` touches either address, and `.trim()` is now applied only to config values.
2. **`timeoutMs` validated at construction.** The first statement of `createGoogleAuth` is `if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be a positive safe integer');`. It has a one-line comment on why: inside `finish()`, an `AbortSignal.timeout` throw would pass for `google_unreachable`. The default (10,000) is unchanged.

## Test changes (`tests/server-admin-google.test.mjs`, 28 → 30 tests)
- **Updated (formerly near line 340), now `the admin’s email matches in any ASCII case; padding is trimmed from the config, not the token`:**
  - `'oWNER@example.COM'` gives `ok`.
  - A padded token email `' owner@example.com '` now gives `{ ok: false, reason: 'not_admin', email: ' owner@example.com ' }`.
  - A padded `adminEmail` (`'  owner@EXAMPLE.com\t'`) is still trimmed and still matches.
- **New test, `the email check folds ASCII case only, so Unicode lookalikes are not the admin`:**
  - It first asserts the premise: `'\u212Aate@example.com'.toLowerCase() === 'kate@example.com'`.
  - Each of these gives `not_admin` with the token's raw email:
    - `adminEmail` `kate@example.com` against a Kelvin-sign token email;
    - the reverse, a Kelvin sign in `adminEmail` against a plain `kate@` token. This case catches Unicode folding applied to the config side only;
    - `admin@example.com` against `\u0430dmin@example.com` (U+0430 CYRILLIC SMALL LETTER A).
  - `'ADMIN@EXAMPLE.COM'` against `adminEmail` `admin@example.com` gives `{ ok: true, email: 'ADMIN@EXAMPLE.COM' }`.
- **New test, `timeoutMs must be a positive safe integer, or the constructor throws a TypeError`:**
  - `'10000'`, `1.5`, `-1`, `0`, `NaN`, `Infinity` and `null` each throw a TypeError.
  - The default and an explicit `20` each complete a sign-in with `ok`.
  - The real-timeout test (`timeoutMs: 20`) still passes.

**Mutation check.** This is my own throwaway script, run outside the repo; the file was restored byte-identical. All 11 targeted mutants were caught:
- **The email check:**
  - Unicode `toLowerCase()` on both sides, on the token side only, or on the config side only;
  - trimming the token email;
  - no case folding;
  - folding every character (`/./g`) instead of `[A-Z]`.
- **The `timeoutMs` check:**
  - no check at all;
  - `0` accepted;
  - `isFinite` instead of `isSafeInteger`;
  - a type-only check;
  - a plain `Error` instead of a `TypeError`.

## Test evidence

### RED: the new and updated tests against the unfixed module (`server/` identical to `e41aae6`)
Command: `node --test tests/server-admin-google.test.mjs`
```
not ok 22 - the admin’s email matches in any ASCII case; padding is trimmed from the config, not the token
    + actual - expected
      {
        email: ' owner@example.com ',
    +   ok: true
    -   ok: false,
not ok 23 - the email check folds ASCII case only, so Unicode lookalikes are not the admin
    kate@example.com vs Kate@example.com        <- the second "K" is U+212A KELVIN SIGN
    +   ok: true
    -   ok: false,
not ok 27 - timeoutMs must be a positive safe integer, or the constructor throws a TypeError
  error: 'Missing expected exception (TypeError): 10000'
# tests 30
# suites 0
# pass 27
# fail 3
# cancelled 0
# skipped 0
# todo 0
```
Warning lines in this run: none, because this file doesn't load `node:sqlite`.

Why each failure was expected:
- **#22:** the old code trimmed the token email.
- **#23:** the old code used Unicode `toLowerCase()`, so the Kelvin-sign address matched. This is the vulnerability.
- **#27:** the old code did not validate `timeoutMs`.

The Cyrillic and the uppercase-ASCII assertions pass on the old code too. `toLowerCase()` doesn't map U+0430 to Latin `a`, and the old code already folded ASCII case. They are guards that pin the new behaviour.

### GREEN: covering tests
Command: `node --test tests/server-admin-google.test.mjs`
```
# tests 30
# suites 0
# pass 30
# fail 0
# cancelled 0
# skipped 0
# todo 0
```
Warning lines in this run: none.

### Full suite, final committed tree
Command: `npm test`
```
# tests 374
# suites 0
# pass 374
# fail 0
# cancelled 0
# skipped 0
# todo 0
```
Every warning line (each followed by Node's standard `--trace-warnings` hint line):
```
# (node:42220) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time
# (node:16320) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:38572) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:24784) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:18804) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:49936) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```
These are only the allowed kinds. Apart from the npm script header, there are no lines outside TAP. The total is 374 = 372 + the 2 new tests.

## Files changed in this round
- `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/server/admin/google.js`
- `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/tests/server-admin-google.test.mjs`

## Concern: "positive safe integer" does not fully close the masquerade (left as ruled; needs a controller decision)
I checked Node 22.22.0 directly (`AbortSignal.timeout(v)` with a `warning` listener):
- **`0` up to `2^31 − 1`:** fine. `0` is accepted by Node; the constructor refuses it, as ruled.
- **`2^31` up to `2^32 − 1` (24.8 to 49.7 days):** the call succeeds, but Node prints `TimeoutOverflowWarning: … does not fit into a 32-bit signed integer. Timeout duration was set to 1.` That value would pass the constructor, and every token request would then abort after 1 ms (`google_unreachable`) and write a warning to stderr.
- **`2^32` up to `2^53 − 1`:** pass the constructor, then `AbortSignal.timeout` throws `RangeError ERR_OUT_OF_RANGE` inside `finish()`. That is exactly the `google_unreachable` masquerade the amended ruling means to prevent.

I implemented the check exactly as ruled (`Number.isSafeInteger(timeoutMs) && timeoutMs > 0`) and did not invent a bound. The fix, if wanted, is one comparison, `|| timeoutMs > 2 ** 31 - 1` (the `setTimeout` maximum), plus one test value. In practice nothing configures timeouts measured in weeks (Task 9 will use the default), so this is low risk.

---

# Fix round 2, follow-up: the `timeoutMs` ceiling (the ruling now says an integer from 1 to `2 ** 31 - 1`)

**Status:** DONE. This resolves the round-2 concern above.
**Commit:** `1a9be1f fix(server): Google sign-in caps timeoutMs at the timer ceiling; tests` (on `amirb401/PeriPrint`, not pushed)

**Change (`server/admin/google.js`):**
- A new module constant, `MAX_TIMER_MS = 2 ** 31 - 1`, has the same name and value as the private constant in `server/settings.js`.
- The constructor check is now `if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) throw new TypeError(`timeoutMs must be an integer from 1 to ${MAX_TIMER_MS}`)`. This mirrors the shape of the `settings.js` check. The comment now also says Node caps a timer above the ceiling at 1 ms.

**Test (`tests/server-admin-google.test.mjs`, still 30 tests):**
- The `timeoutMs` test is renamed to the new rule.
- `[2 ** 31, 2 ** 32]` are mapped to their constructor error names and must both be `'TypeError'`. A mapping is used so RED shows both values; a loop would stop at the first.
- `2 ** 31 - 1` must construct (`doesNotThrow`). Only the constructor runs, so no timer starts.
- The earlier bad values, the default, and `timeoutMs: 20` (including the real-timeout test) are unchanged.

**Mutation check.** The throwaway script was run outside the repo, and the file was restored byte-identical. All 3 mutants were caught: no upper bound; `>=` (refuses the ceiling itself); a ceiling of `2 ** 32 - 1`.

**RED:** against the module at `662aad0` (`server/` unchanged). Command: `node --test tests/server-admin-google.test.mjs`
```
not ok 27 - timeoutMs must be an integer from 1 to 2 ** 31 - 1, or the constructor throws a TypeError
    + actual - expected
      [
    +   'none',
    +   'none'
    -   'TypeError',
    -   'TypeError'
      ]
# tests 30
# suites 0
# pass 29
# fail 1
# cancelled 0
# skipped 0
# todo 0
```
Warning lines in this run: none. Both `2 ** 31` and `2 ** 32` constructed without an error before the fix.

**GREEN:** Command: `node --test tests/server-admin-google.test.mjs`
```
# tests 30
# suites 0
# pass 30
# fail 0
# cancelled 0
# skipped 0
# todo 0
```
Warning lines in this run: none.

**Full suite, final committed tree.** Command: `npm test`
```
# tests 374
# suites 0
# pass 374
# fail 0
# cancelled 0
# skipped 0
# todo 0
```
Every warning line (each followed by Node's standard `--trace-warnings` hint line):
```
# (node:38524) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time
# (node:49108) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:43552) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:20576) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:41480) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (node:46212) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```
These are only the allowed kinds, and there is no output outside TAP apart from the npm script header.

**Files changed:**
- `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/server/admin/google.js`
- `C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/tests/server-admin-google.test.mjs`
