# Task 8 (revised: admin Google sign-in) — controller rulings (binding where the brief is silent)

The brief is the primary source. These rulings settle the points it leaves open. The earlier password/TOTP/CLI design is superseded by the owner's decision of 2026-12-25; do not keep or adapt any of it.

## server/admin/google.js
- Exports `createGoogleAuth` and the constants `GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'`, `GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'` and `GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com']`. It uses Node built-ins only (`node:crypto`) and adds no npm dependency.
- `configured`: `clientId`, `clientSecret`, `redirectUri` and `adminEmail` are all non-empty strings after trimming.
- `timeoutMs` must be an integer from 1 to `2 ** 31 - 1` (the timer ceiling `server/settings.js` also uses). Otherwise the constructor throws a TypeError. `AbortSignal.timeout` throws on bad values, and inside `finish` that would masquerade as `google_unreachable`. When it is false:
  - `start()` throws `Error('google sign-in is not configured')`, because the caller checks `configured` first.
  - `finish()` resolves `{ ok: false, reason: 'not_configured' }`.
- `start()`:
  - Prunes expired pending entries. If 1,000 are still pending, it deletes the oldest (first in Map insertion order) before inserting.
  - Stores `state → { verifier, expiresAt: now() + 600_000 }`.
  - The URL query is built with `URLSearchParams`, with the parameters exactly as the brief lists them and nothing else: no `login_hint`, because `start` is unauthenticated and must not reveal the admin's address; no `prompt`; no `access_type`.
  - Returns `{ state, url }` and nothing else. The verifier never leaves the module except in the token request.
- `finish({ code, state, cookieState })`, in this order, never throwing (wrap the whole body):
  1. If not `configured`, return `not_configured`.
  2. If `state` is a string with a pending entry, delete that entry now, so it is consumed whatever happens next.
  3. Return `bad_state` with no fetch when any of these hold:
     - `code`, `state` or `cookieState` is not a non-empty string;
     - `code` is longer than 2,048 characters;
     - `state !== cookieState`;
     - no entry was pending;
     - the entry had expired (`expiresAt <= now()`).
  4. `fetchFn(GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: <URLSearchParams with code, client_id, client_secret, redirect_uri, grant_type=authorization_code, code_verifier>.toString(), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })`.
     - A thrown or rejected fetch (network, timeout, redirect) returns `google_unreachable`.
     - `!res.ok` returns `google_refused`. Do not read or echo Google's error body.
     - A JSON parse failure, a non-object body, or an `id_token` that is not a non-empty string returns `google_bad_response`.
  5. Decode the ID token:
     - It must have exactly 3 dot-separated parts.
     - The middle part is base64url JSON and must parse to a plain object.
     - Anything else returns `google_bad_response`.
  6. Check the claims:
     - `iss` is in `GOOGLE_ISSUERS`.
     - `aud` is a string equal to `clientId`. Arrays are refused.
     - `exp` is a finite number with `exp * 1000 + 60_000 > now()`.
     - `email_verified` is `true` or the string `'true'`.
     - `email` is a non-empty string.
     - Anything else returns `bad_token`, without the email.
  7. (Ruling R67, amended after the cycle 2 review.) Compare the token's `email` exactly as received, with no trimming, against the trimmed `adminEmail`, case-insensitively for ASCII letters only (`s.replace(/[A-Z]/g, (c) => c.toLowerCase())` on both sides). Never use `toLowerCase()`/`toUpperCase()`: Unicode case mapping folds characters like U+212A KELVIN SIGN into ASCII `k`, and that would let a lookalike address pass the console's only authorization check. On a match, return `{ ok: true, email }`. Otherwise return `{ ok: false, reason: 'not_admin', email }`.
  - Results carry only `ok`, `reason` and `email`. Never return or log the code, the verifier, either token or the client secret. The module writes nothing to stdout or stderr.
- Signature verification is deliberately skipped, as allowed for a token received directly from the token endpoint over TLS (OpenID Connect Core 3.1.3.7). Say so in a short code comment.

## Removing the old design
- Delete `server/admin/password.js`, `server/admin/totp.js`, `server/cli.js` and `tests/server-admin-auth.test.mjs`.
- `server/db.js`: remove the `CREATE TABLE admin (...)` block from the initial schema in place, with no new migration and no `user_version` change. Nothing is deployed yet.
- `server/repo/admin.js`: remove `getAdmin` and `createAdmin`. Fix the file's header comment, which describes the single admin account. Keep the session and audit functions unchanged.
- `tests/server-repo.test.mjs`: remove the `getAdmin`/`createAdmin` assertions and the `createAdmin: constraint errors…` test. Keep and pass every session and audit assertion. If a test lists the schema's tables, update it.
- `grep -rn "createAdmin\|getAdmin\|totp\|cli.js\|hashPassword\|verifyPassword" server tests` must find nothing afterwards, apart from the Google module's own words.

## Tests (tests/server-admin-google.test.mjs)
- Cover every case in the brief's Step 1.
- Fake fetch: a function that records `(url, init)` and returns `{ ok, status, json: async () => body }` or throws. Build ID tokens in the test as `base64url(header).base64url(payload).sig`.
- Prove the PKCE link: the `code_verifier` sent to the fake token endpoint satisfies `sha256(code_verifier).base64url === code_challenge` from the `start()` URL.
- Assert that no result ever contains the client secret, the code, the verifier or the tokens (check `JSON.stringify(result)`).
- Add:
  - a test that `configured` is false when any one of the four values is missing or blank, with `start` throwing and `finish` returning `not_configured`;
  - a test that a state is single-use: after a successful finish, the same state again gives `bad_state`;
  - a test that a timeout reaches `google_unreachable`, using a fake fetch that rejects with an AbortError.
- Pending cap: start 1,001 times. The first state is then gone (`bad_state`) and the newest still works.
- The full suite stays pristine: only the allowed ExperimentalWarnings (SQLite, MockTimers).
