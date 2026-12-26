# Task 11 — controller rulings (binding where the brief is silent)

These are requirements decided by the controller. The brief is still the primary source; these settle what it leaves open. The admin signs in with Google (owner decision, 2026-12-25). There is no password form.

## Security: CSP and untrusted data
- Task 10 serves `index.html` with `content-security-policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`.
  - That rules out inline `<script>` or `<style>` blocks, `style="…"` attributes, inline event handlers (`onclick=…`), `javascript:` URLs, and `eval` or `new Function`.
  - `admin.js` and `admin.css` are external, same-origin files.
  - Dynamic styling uses classes. The sparkline uses SVG presentation attributes (`stroke`, `fill`, `points`), not `style`.
- Everything from the API is untrusted: names, emails, notes, Goo IDs, audit targets (including Google emails), event details and settings values.
  - Render it only with `textContent`, `createElement`, `createElementNS`, and `setAttribute` for non-URL attributes.
  - Never pass data to `innerHTML`, `outerHTML`, `insertAdjacentHTML` or `document.write`.
- No third-party resources: no fonts, CDNs or analytics.
- The page never sees a secret. `GET settings` returns only the masked partner UA, and nothing about Google's client secret.

## API use
- Every call uses `fetch('/admin/api/…', { method, credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(…) })`.
  - Browsers send `Origin` on same-origin POST, PATCH and PUT, which the API requires.
- Error handling:
  - 401 sets `location.hash = '#login'`.
  - 403 `bad_origin` shows "This page's address doesn't match PUBLIC_ORIGIN on the server."
  - 429 shows "Too many requests. Wait a moment."
  - 400 shows the returned `error` text next to the form.
  - 409 shows a specific message:
    - `taken`: "That Goo ID belongs to user #<otherUserId>", with a link to that user.
    - `not_revocable`: "Only unused codes can be revoked."
    - `user_not_active`: "Reactivate the user before issuing a code."
- On start, call `GET /admin/api/live`. A 401 goes to `#login`; otherwise route by the hash, defaulting to `#users`.

## #login
- A plain link `<a href="/admin/api/oauth/start">Sign in with Google</a>`. It must be a top-level navigation, not fetch: the OAuth redirects happen in the window.
- On load, read `?login=<reason>` from `location.search` and show its message. Then drop the query with `history.replaceState(null, '', '/admin/' + location.hash)`, so a reload doesn't show it again.
  - `not_admin`: "That Google account isn't allowed to open this console."
  - `failed`: "Sign-in didn't work. Please try again."
  - `cancelled`: "Sign-in was cancelled."
  - `too_many_attempts`: "Too many sign-in attempts from this network. Try again in a few minutes."
  - `not_configured`: "Google sign-in isn't set up on the server yet. See DEPLOY.md."
  - Any other value: no message.
- When signed in, the top bar has "Sign out". It sends `POST /admin/api/logout`, then goes to `#login`.

## Pages (the spec's "Admin console" section lists the contents; the routes are Task 9's)
- `#users`: `GET users?q&status&offset`.
  - A search box, a status filter, and offset pagination (50 per page, showing the total when present).
  - Each row shows name, email, status, Goo ID, the device (platform, last seen) and the flags.
  - Flags (ruling R68: 7-day counts): "code reuse" and "Goo ID taken" appear when their count is above 0. Auth failures and limit hits show as numbers.
- `#user/<id>`: `GET users/:id`.
  - Details, with name, email and notes editable (PATCH).
  - Status with a reason: suspend, reactivate, revoke, each confirmed. The confirm text notes that suspending or revoking also voids the user's unused codes (owner decision), and that reactivating does not restore them.
  - Set or unlock the Goo ID (`PUT goo-id`, where unlock is `null`), confirmed.
  - Issue a new code (`POST users/:id/codes`), confirmed. Hide or disable it, with a note, while the user isn't active.
  - Per-user limits for `maxWatches`, `maxArmMinutes`, `armsPerHour` and `peeksPerMinute`. An empty field means the default; sending `limits: null` clears them all.
  - Force-disarm (`POST users/:id/disarm`), confirmed.
  - The devices list, recent events (100) and unused codes.
- `#codes`: `GET codes?state&offset`.
  - A filter: unused, used or revoked.
  - A create form: count 1–100, channel (direct, appstore or playstore) and a note. New codes appear in a copyable list. "Copy all" uses `navigator.clipboard.writeText`, falling back to selecting the text.
  - Revoke on each unused code, confirmed.
- `#live`: `GET live` every 5 s, only while `#live` is showing and `document.hidden` is false. Stop the timer otherwise.
  - The watches table: user (linked), Goo ID, source, field, armed at and subscribers.
  - The connection count.
  - A Goo calls/min sparkline for the last 6 h from `gooCalls` (minute buckets, missing minutes = 0), with the error and challenge totals.
- `#logs`: `GET events?userId&type&from&to&before`.
  - Filters, plus "Older" pagination with `before` = the last row's id.
  - Show `value` only when present.
- `#settings`: `GET settings` and `PATCH settings`.
  - The global settings form. The server's validation errors are shown as returned; for example, `pollMs` 500 shows the 400 error.
  - The kill-switch toggle, confirmed.
  - The masked partner UA, read-only, with the note "Set in Render".
- `#audit`: `GET audit?before`. Newest first, with "Older" pagination.
- Times show in the browser's local time.

## Layout and style
- Mobile-first and usable at 360 px. At 375 px the page has no horizontal scroll: wide tables scroll inside their own container.
- Use the PWA's look. Copy the colors and font stack from the repo's `styles.css` into `admin.css`. Don't link `styles.css`, because the backend doesn't serve it.
- One `admin.js` (an ES module), organised by page. No framework, no build step.
- Replace Task 10's placeholder `index.html`. Keep the title "PeriPrint admin".

## Manual check
Google sign-in needs the owner's OAuth client, so that one check happens at Task 14. To check the console now without Google:
1. Start the server locally with a temp DATA_DIR: `PUBLIC_ORIGIN=http://localhost:10000 GOO_PARTNER_UA=x DATA_DIR=<tmp> node server/index.js`.
2. Seed a session with a small Node script: `openDb(<tmp>/periprint.db)` + `createAdminSession(db, { tokenHash: sha256hex(TOKEN), expiresAt: Date.now() + 3_600_000, ip: null, now: Date.now() })`. Seed a user and codes through the repo functions too.
3. Open `http://localhost:10000/admin/` in Chrome (the chrome-devtools MCP if it's available to you). Run `document.cookie = 'pp_admin=TOKEN; path=/admin'`, then reload. The server only reads the cookie's value; HttpOnly and Secure matter only when the server sets the cookie.
4. Walk the brief's checks, except the Google sign-in itself. Also confirm that each `?login=<reason>` message shows and the query is removed, and that 375 px has no horizontal scroll. Take screenshots.
- Never contact Google or Goo. Delete the temp DATA_DIR afterwards.
