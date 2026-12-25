# PeriPrint backend: accounts, server-side Goo polling, admin console

Status: draft for approval · 2026-12-24 (owner's answers to the review folded in)

## Why

Every Goo request should go through PeriPrint's own server so that:

1. **Goo isn't overloaded.** Goo (Rotem's service, `api.qoogle.co` / `11q.co`) gets one poll per armed
   Goo ID from our server, not one poll per phone per second.
2. **Abuse can be stopped.** Every user has an account locked to one phone and one Goo ID, with
   per-user limits. The owner can suspend or revoke anyone instantly.
3. **The owner sees usage.** Per-user logs show who armed what, what fired, from which device and
   IP, and which limits were hit.
4. **One web console manages it all**, today with the PWA and later with the Flutter iOS/Android app.

Today there are no accounts. The PWA is a static site. The Worker route `/go/<source>/<gooId>` is
open to anyone and forwards to a Render gateway that holds a shared secret only.

## Facts that constrain the design

- Goo answers ordinary IPs (verified 2026-12-24 with the partner User-Agent
  `GooPartner-AmirBlizovski/1.0 (<key>)` from a residential PC: 200 JSON). It sends **every
  Cloudflare Worker request to a 302 rickroll**, even with the partner UA. It sends **no CORS**
  headers, and the CORS preflight gets a 403. So the Goo call must leave from Render, never from a
  Worker or a browser.
- Cloudflare in front of Goo sometimes answers the first request on a new connection with a 403 HTML
  challenge. Retry once (existing logic in `gateway/gateway.js`).
- **Never call `POST /api/thump/<id>` to test.** It pushes a real search to that ID's phone.
  Test with `GET /api/last/99999` (99999 is the owner's demo ID).
- A Render web service's own disk is wiped on deploy, so state lives on an attached **Render
  persistent disk**. A service with a disk can't do zero-downtime deploys: expect a few seconds to
  a minute of downtime per deploy.
- Project style: vanilla ES modules, no build step, plain Node, tests with `node --test`.
  Every PWA deploy bumps `sw.js` VERSION + `src/ui/platform.js` APP_VERSION and adds a
  `CHANGELOG.md` entry (enforced by `scripts/version-check.mjs`).
- Product goal #1 from `docs/ARCHITECTURE.md` still rules: never leave the performer on stage with
  nothing. A fired Goo value must not be lost to a brief disconnect.

## Goals

- **Accounts.** Magicians buy from the owner directly (now) or from the App Store / Play Store
  (later, Flutter). Either way, they end up with the same PeriPrint account.
- **Activation.** A single-use activation code, generated in the console, binds the account to one
  phone with a device key that can't be exported.
- **Goo ID.** The user sets it once, without verification (trusted, per Rotem). It is then locked.
  Only the admin can change it.
- **Server-side Goo polling.** One poller per (Goo ID, source) while anyone is armed. The first new
  value is pushed to the phone, which prints it and disarms. Same one-shot behaviour as today.
- **Limits.** Global defaults with per-user overrides, a global Goo kill switch, and an adjustable
  poll interval.
- **Logs.** Events per user and device, **including the printed text for now**, behind a console
  switch with its own retention.
- **Web admin console** for the single admin (the owner): users, codes, live view, logs, settings,
  usable from a phone.
- The PWA's Goo routine uses the new backend. The Worker `/go/*` route and the old gateway are
  removed.

## Non-goals (for this project)

- App Store / Play Store purchase validation. It comes with Flutter. The data model leaves room for
  it (`users.channel`, `activation_codes.channel`).
- Verifying Goo ID ownership with Rotem. Room left for it: `users.goo_id_verified`, always 0 for now.
- The Flutter app itself, and the future server-based "helper" mode that replaces the relay.
- Changing the relay. It stays as it is.
- Self-service device moves or password resets. Device changes always go through the admin.
- Multiple admins, roles, sending email, payments, horizontal scaling.

## Anti-goals (would be a failure even if it "works")

- Anything that can drop a show silently: a lost fired value, a poller that dies without telling
  the phone, a suspended state the user can't see the reason for.
- The partner key ending up in any client (PWA or Flutter).
- The admin being unable to fix a locked-out magician quickly from their phone (the console must
  work on a phone).
- Polling Goo when nobody is armed.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **Grow the Render gateway into one Node backend** (accounts, phone connections, pollers, logs, console) with **SQLite on a Render disk** | One place for all logic and state. Goo works from Render. Matches the plain-Node style. Flutter later uses the same API. Single instance, short downtime on deploy. |
| B | Cloudflare (Workers + D1 + Durable Objects) for accounts/console/sockets, Render only fetches from Goo | Poller state split across two platforms, an extra hop per poll, limits and logs to keep in step. Render is needed anyway. |
| C | Supabase/Firebase for auth + DB, plus a Render poller | The login model (activation code + device key) is custom anyway, their data screen isn't a console, and it adds a third vendor. |

Database options weighed for A: SQLite on a Render disk (chosen: about $0.25/month, built into
Node, daily Render snapshots), Render Postgres (about $6/month, managed, no deploy downtime), Neon
free tier (cold starts, another vendor), AWS free tier (credits only, then paid, and another account
to manage). All database access sits behind one small storage module, so moving to Postgres later is
contained.

## Decided

- **Approach A + SQLite on a Render disk.** The owner will pay for a non-sleeping Render plan.
- **A new Render service**, region chosen at creation (where most magicians are; latency difference
  is about 70 ms on the push leg only, negligible next to the ~1 s poll and print time).
- One Goo ID per user, set once by the user, then locked. Only the admin changes it.
- **A Goo ID belongs to one account only.** No sharing between accounts. An assistant later reaches a
  user's Goo through the helper/remote mode, not a second account.
- No user password: one-time activation + name and email for identifying buyers.
- Hard cutover: the owner is the only Goo user today.
- One backend for now. A separate dev backend is set up before release roll-out.
- Goo poll interval floor: 1 s (owner-confirmed).
- One device per account. A new phone means the admin issues a new activation code (which unbinds
  the old device) or asks for a new purchase, decided per user.
- A device key, not a shared HMAC secret, binds the phone.
- Logs store the printed text for now. A console switch turns that off later.
- The relay is out of scope.

## Design

### Components

```
PWA / later Flutter ──WebSocket (device-key auth)──► Render backend ──partner UA──► api.qoogle.co
                                                       │  SQLite on /var/data
Admin (browser) ──HTTPS /admin (Google sign-in)──────►─┘
Cloudflare Worker: static site + relay only (/go/* removed)
```

The backend replaces `gateway/` in this repo (suggested folder `server/`; `render.yaml` updated).
Node 24 LTS, `node:sqlite`, `node:crypto`. One dependency is allowed: `ws` for the WebSocket
server (Node has no built-in WebSocket server, and WebSocket over SSE because the later helper mode
needs two-way messages).

### Data model (SQLite)

- `users`: id, name, email, status (`active` | `suspended` | `revoked`), status_reason, channel
  (`direct` | `appstore` | `playstore`), goo_id (null until set, **UNIQUE** across users), goo_id_locked_at, goo_id_verified
  (0), limit overrides (JSON, nullable), notes, created_at, last_seen_at.
- `devices`: id, user_id, public_key (P-256, SPKI or JWK), platform/user agent, created_at,
  revoked_at, last_seen_at, last_ip. At most one non-revoked device per user.
- `activation_codes`: code (random, human-typable, e.g. `XXXX-XXXX-XXXX`, no ambiguous characters),
  user_id (nullable: a code can be pre-made for an unknown buyer), channel, note (e.g. "sold at
  convention"), created_at, used_at, used_by_device_id, revoked_at. Single use.
- `events`: id, ts, user_id, device_id, type, source, field, value (nullable), detail (JSON), ip.
- `goo_calls`: per-minute counters (minute, calls, errors, challenges), for the console chart.
- `settings`: key/value (limits, kill switch, poll interval, store-values switch, retentions).
- `admin_sessions`, `audit`: admin sign-ins and every admin action (who/what/when/before/after).
  There is no admin table: the admin is whoever signs in with Google as `ADMIN_EMAIL` (see Admin console).

### Activation and device key

1. The admin creates a code in the console (optionally for an existing user, with a channel and note).
2. The phone creates an **ECDSA P-256 key pair** that can't be exported: WebCrypto with
   `extractable: false`, the `CryptoKey` stored in IndexedDB in the PWA; Secure Enclave / Android
   Keystore in Flutter later. Only the public key leaves the phone.
3. The phone sends `activate { code, publicKey, name, email, platform }`. The server checks the code
   is unused and not revoked. It then creates the user (or uses the code's user), revokes any earlier
   device of that user, stores the new device, marks the code used, and logs `activated`.
**iOS storage split (designer's call).** On iOS, Safari and the home-screen app keep separate
storage, so a key created in Safari is missing in the installed app. On iOS the activation screen
therefore only accepts a code **inside the installed home-screen app** (`display-mode: standalone`).
In a Safari tab it shows "Add PeriPrint to your Home Screen, then activate there" instead. Losing the
key any other way (cleared data, reinstall) is an admin reissue, as decided.

4. Re-using a spent code is refused and logged as `code_reuse` on the code's user, flagged in the
   console (a hint that a code was shared).

**Users have no password** (owner-confirmed). The device key is the credential and the activation
code is the one-time enrolment. Name and email are collected at activation so the admin can identify
buyers.

### Phone ↔ server protocol (one WebSocket per phone)

All user traffic runs over one WebSocket at `wss://<backend>/ws`. Activation also runs over this
socket, so the backend needs no CORS. The server checks `Origin` against an allow-list when present
(PWA prod, dev, localhost). Absent Origin (native app) is allowed, because the device key is the
real check.

- On connect, the server sends `challenge { nonce }`. The client answers
  `auth { deviceId, signature(nonce) }`, or `activate {...}` if it isn't activated yet. The server
  verifies against the stored public key and the user's status, then replies with `welcome`:
  account (name, status, gooId, locked), the effective limits, whether the kill switch is on,
  and any **undelivered fired value** (below). Failures carry a reason the UI can show: `unknown_device`,
  `device_revoked`, `suspended` (+ reason), `revoked`.
- `setGooId { gooId }`: allowed only while the user's goo_id is null. It is then locked. If another
  account already holds that ID, it is refused ("This Goo ID is already in use. Contact support."),
  logged as `goo_id_taken` and flagged on both users in the console. The admin resolves it manually.
- `peek { source, field }`: replaces the "Test connection" button. It is rate-limited and served
  from the poller's latest result if it's fresh (< 1 s).
- `arm { source, field }` → `state armed|error`. `disarm`.
- Server → client: `state { state, detail }` mirroring today's GoWatcher states (`arming`,
  `armed`, `fired`, `error`, `idle`), `fired { id, value, source, field }`, `limit { which }`,
  `account` (pushed when the admin changes something, e.g. suspends or unlocks the Goo ID).
- `ack { id }`: the phone confirms it received a fired value.
- The existing ping/pong keep-alive pattern from the relay is reused.

**Delivery guarantee.** A fired value is kept server-side until the phone acks it, for up to
`firedHoldMinutes` (default 10). If the phone is disconnected when the value fires, it gets it in
`welcome` on reconnect. The armed watch survives a socket drop for `graceSeconds` (default 60)
so venue Wi-Fi blips don't disarm the performer.

### Poller

- **Host and paths (designer's call).** Use `GOO_ORIGIN` (env, default `https://api.qoogle.co`)
  with the same paths as `GO_PATHS` in `gateway/gateway.js`. Verified 2026-12-24:
  `GET https://api.qoogle.co/api/last/99999` with the partner UA returns the same JSON shape as
  `11q.co`. The `/pro-api/...` paths and error strings are unverified on the new host: check them
  read-only during the build, with the owner's PRO ID. If they differ, set `GOO_ORIGIN` to
  `https://11q.co`. The poll interval can't be set below 1000 ms in the console (owner-confirmed as
  fine for Goo).
- One poller per (gooId, source), created when the first subscriber arms and stopped when the last
  one leaves (fired, disarmed, grace expired, max armed time reached, suspended, kill switch).
- Polls at `pollMs` (default 1000) with the partner UA, `redirect: manual`, the challenge
  retry-once, a timeout, and backoff on errors (today's GoWatcher backoff logic, moved server-side).
  Error states are pushed to the subscribers (`Go is busy. Still watching…`) exactly like today.
- Each subscriber keeps its own baseline (the `sig` at arm time) and field. The source definitions,
  `readGo` and the "settle" rule (wait for one identical poll on sources the server enriches) move from
  `src/integrations/go.js` into a module shared by server and tests. The PWA keeps the labels it
  needs for its menus.
- A fatal Goo answer (not PRO, invalid ID, redirected) ends the watch with that message.
- Every Goo call increments the per-minute counters.

### Limits (global defaults, per-user overrides)

| Limit | Default |
|---|---|
| Concurrent watches per user | 1 |
| Max armed time | 30 min |
| Arms per hour | 30 |
| Peeks per minute | 6 |
| Poll interval (global only) | 1000 ms |
| Goo kill switch (global only) | off |

Hitting a limit is refused with a clear message and logged as `limit_hit`.

### Logging

Events: `activated`, `code_reuse`, `auth_ok` (throttled: one per connection), `auth_fail`, `goo_id_set`,
`peek`, `arm`, `fire`, `disarm` (with why: user, grace, max time, admin, kill switch), `goo_error`, `goo_id_taken`,
`limit_hit`, `account_changed`. Each event records user, device, IP and the source/field.
`fire` and `peek` store the value **only while `storeValues` is on** (default on). Retention: events
`eventRetentionDays` (default 90), values nulled after `valueRetentionDays` (default 30). A daily job
enforces both. The server's stdout logs stay metadata-only (Render keeps them outside our control).

### Admin console (`/admin`, served by the backend)

Vanilla HTML/JS, no build, works on a phone. Sign-in: Google (OpenID Connect, authorization code flow
with PKCE and a state cookie), allowed only for the owner's Google address (`ADMIN_EMAIL`). Google's
account security (including its 2-step verification) protects the console; there is no admin
password, TOTP or create-admin command. (Owner decision, 2026-12-25: this replaces the original
password + TOTP design.) Session cookie `HttpOnly; Secure; SameSite=Strict`, plus an Origin check on
every state-changing request. No sign-up page.

- **Users:** searchable list with status, Goo ID, device, last seen, and flags (code reuse,
  auth failures, limit hits). User page: details, notes, recent activity, suspend / reactivate /
  revoke (with reason), set or unlock Goo ID, **issue a new activation code** (revokes the current
  device on use), per-user limit overrides, force-disarm.
- **Codes:** generate one or a batch (channel, note, optional user), list unused / used (by whom,
  which device, when) / revoked, revoke unused.
- **Live:** current watches (user, Goo ID, source, armed for), active connections, Goo calls/min
  chart (last hours).
- **Logs:** filter by user, event type and date range, including the stored values.
- **Settings:** limits, kill switch, poll interval, store-values switch, retentions. The Goo partner
  UA/key is an environment variable, shown masked, never editable from the browser.
- **Audit:** every admin action.

Admin changes apply live. Suspending a user ends their watches and pushes `account` to their
socket at once.

### PWA changes

- **Activation screen**, shown when Goo is opened on a phone that isn't activated: code, name, email.
  After activation, an "Account" line in Setup shows name, status and Goo ID.
- **Goo settings:** the Goo ID field becomes a one-time "Set my Goo ID" with a confirmation ("This
  can't be changed later without contacting support"), then read-only with a lock.
- `GoWatcher` is replaced by a WebSocket client with the **same `onState` / `onFire` / `arm` /
  `disarm` surface**, so `src/ui/integrations.js` (settings block, Solo quick button) changes little.
  "Test connection" uses `peek`.
- A setting for the backend URL (prod default, dev override), like `relayUrl` today.
- Clear messages for each refusal (suspended, device not recognised, limit reached, Goo paused by
  admin).
- Only the Goo routine requires activation. Printing, Notes, Pocket Writing and relay work as now:
  locking a static PWA would only be cosmetic, and Goo is the part the server can actually enforce.
  The Flutter app can gate everything later.
- The usual version bump + CHANGELOG entry.

### Hosting and operations

- A new Render web service on a non-sleeping plan with a 1 GB persistent disk at `/var/data`, DB
  file `/var/data/periprint.db` (WAL mode). Health check `/healthz`.
- Env vars: `GOO_PARTNER_UA` (the full UA string with the key), `ALLOWED_ORIGINS`,
  `COOKIE_SECRET` (if signed cookies are used), `DATA_DIR`, `PUBLIC_ORIGIN` (the backend's own origin),
  and for the admin's Google sign-in `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (server-only, never sent
  to a client, logged or shown) and `ADMIN_EMAIL`. The Google redirect URI is
  `<PUBLIC_ORIGIN>/admin/api/oauth/callback`.
- Backups: Render's daily disk snapshots. The builder may add a nightly SQLite `.backup` copy on the
  same disk.
- **One backend for now**, used by both the dev and prod PWA (`ALLOWED_ORIGINS` lists both). Before
  release roll-out, the owner sets up a second, dev-only Render service with its own disk and data.
  Keep everything environment-driven (env vars, no hard-coded host) so that split is configuration only.
- Deploy only when the console's Live view shows no watches (deploys cause a short outage). The PWA
  reconnects automatically, and the grace period covers short outages.
- DEPLOY.md gets a section replacing "Go gateway (Render)".

### Cutover

Hard cutover: the owner is the only Goo user today, so no migration or parallel old route is needed.

1. Deploy the backend, set up Google sign-in (OAuth client and env vars), sign in to the console, and
   generate the owner's own code.
2. Deploy the PWA version that uses the backend to **dev** and test end to end with Goo ID 99999.
3. Deploy to prod. Remove the Worker `/go/*` route (and its `run_worker_first` entry, and the
   `GO_GATEWAY_*` secrets) in the same release.
4. Delete the old Render gateway service after a few days.

### Testing

- Server modules are pure with injected `fetch`, clock and timers, and SQLite `:memory:` in tests,
  following `tests/gateway.test.mjs`.
- Must-cover: code single-use and reuse flagging; Goo ID uniqueness (`goo_id_taken`); signature verification and revoked/unknown
  devices; Goo ID set-once and admin unlock; poller sharing (two subscribers, one Goo call per tick,
  each with its own baseline/field); the settle rule; fire delivered after a reconnect; grace and
  max-time disarm; every limit; kill switch; suspend mid-watch; retention job; admin auth (Google
  sign-in: bad state, a non-admin account, Google errors; session expiry; Origin check).
- Port the relevant cases from `tests/go.test.mjs` and `tests/gateway.test.mjs` to the new modules.
- Manual end-to-end on a real iPhone and Android: activate, set ID, arm, search on Goo, print;
  Wi-Fi drop while armed; suspend from the console mid-arm.

## Left to the builder

File layout inside `server/`, exact message field names, code format details, console visual design
(follow the PWA's calm style), chart implementation, whether `peek` reuses a running poller or makes
its own call, and the nightly backup copy.
