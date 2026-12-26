# Binding constraints for every task (copied verbatim from the plan; spec = docs/superpowers/specs/2026-12-24-goo-backend-accounts-design.md)

## Global Constraints (plan, verbatim)

- Vanilla ES modules, no build step. Tests: `node --test tests/*.test.mjs` (`npm test`). Local Node may be 22 (`node:sqlite` prints an ExperimentalWarning; that's fine). Render runs `NODE_VERSION=24`.
- The server's only npm dependency is `ws`. Everything else comes from Node built-ins.
- **Never call `POST /api/thump/<id>`.** Manual Goo checks use `GET https://api.qoogle.co/api/last/99999` only.
- The partner UA (`GOO_PARTNER_UA` env) exists only on the server and is never sent to a client or shown unmasked.
- Admin sign-in is Google OpenID Connect (authorization code + PKCE), limited to `ADMIN_EMAIL` (owner decision, 2026-12-25). `GOOGLE_CLIENT_SECRET` exists only on the server and is never sent to a client, logged, or shown. Tests never contact Google (fake `fetch`).
- Goo origin from `GOO_ORIGIN` env, default `https://api.qoogle.co`, paths = today's `GO_PATHS`.
- Poll interval floor is **1000 ms**.
- Defaults (`server/settings.js` `DEFAULTS`): `maxWatches: 1, maxArmMinutes: 30, armsPerHour: 30, peeksPerMinute: 6, pollMs: 1000, killSwitch: false, storeValues: true, eventRetentionDays: 90, valueRetentionDays: 30, firedHoldMinutes: 10, graceSeconds: 60`. Per-user overridable: `maxWatches, maxArmMinutes, armsPerHour, peeksPerMinute`.
- Goo ID: `/^[A-Za-z0-9_-]{1,64}$/`, set once by the user, **unique across users**. Only the admin changes it.
- Activation codes: single use, 12 chars from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, shown as `XXXX-XXXX-XXXX`. Input is normalised (uppercase, spaces/dashes stripped).
- Device auth: ECDSA P-256 / SHA-256 over the UTF-8 string `periprint-auth:<nonce>`, signature IEEE-P1363 (64 bytes) base64url, public key SPKI base64url.
- Logs store the fired/peeked value only while `storeValues` is on. stdout logs are metadata-only (no Goo IDs, no values).
- The server sends no CORS headers. The WebSocket checks `Origin` against `ALLOWED_ORIGINS` when present, and allows it when absent.
- Every PWA release bumps `sw.js` `VERSION` and `src/ui/platform.js` `APP_VERSION` together and adds a `## vNN` CHANGELOG section (`npm run version:check`). This work ships as **v32**.
- `.assetsignore` must exclude `server/` (secrets/server code never served by the Worker).
- The relay is untouched.

## Review Focus (plan, verbatim)

1. **IndexedDB unavailable** (private mode, the store fell back to memory): activation must refuse ("This browser can't keep your activation. Open PeriPrint from the Home Screen app, not a private tab"), never activate a key that vanishes on reload. Pinned in Task 12.
2. **The value fires while the phone is reconnecting**: it is delivered once in the next `welcome.pending`, and not again after `ack`. Pinned in Task 6.
3. **Same device opens a second socket** (second tab, or a reconnect before the old socket is noticed dead): the newer socket wins, the older is closed with 4003, and pushes go to the newer. Pinned in Task 7.
4. **Messy Goo ID input** (spaces around it, invalid characters, already set, someone else's): trimmed, `invalid` / `locked` / `taken` replies, nothing written on refusal. Pinned in Task 2 (repo) and Task 7 (session).
5. **The server restarted while armed** (deploy): watches are in memory and gone. A client that believed it was armed gets `welcome.watches: []` and shows "Not armed: the connection was reset. Arm again." instead of a stuck "Armed". Pinned in Task 12.

## Controller rulings that bind specific tasks
(Each task's dispatch names the rulings that apply to it; they are requirements, decided by the controller where the plan was silent or self-contradictory.)
