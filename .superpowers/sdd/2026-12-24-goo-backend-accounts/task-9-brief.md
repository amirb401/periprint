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

