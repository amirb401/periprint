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

