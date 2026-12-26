# Task 10 — controller rulings (binding where the brief is silent)

These are requirements decided by the controller. The brief is still the primary source; these settle what it leaves open. Rulings marked USER come from the user and are not negotiable.

## startServer
- Signature: `startServer({ port, dataDir, env = process.env, fetchFn = fetch, now = Date.now, timing = {} }) → Promise<{ url, close() }>`.
  - `timing` lets tests shrink the intervals. It is `{ silenceMs = 50_000, sweepMs = 10_000, flushMs = 60_000, purgeMs = 86_400_000 }`, and the defaults are the brief's values.
  - `url` is `http://127.0.0.1:<bound port>`.
- `dataDir` is created if it is missing, with `mkdirSync(..., { recursive: true })`. The DB is opened with `openDb(join(dataDir, 'periprint.db'))`.
- Self-start: when the module is run directly (`import.meta.url === pathToFileURL(process.argv[1]).href`):
  - It calls `startServer({ port: Number(process.env.PORT) || 10000, dataDir: process.env.DATA_DIR || './data' })`.
  - On SIGTERM or SIGINT it awaits `close()` and exits 0.
- `close()` is idempotent. It:
  - clears every interval;
  - calls `hub.stopAll()`;
  - flushes the Goo counters;
  - closes every WebSocket with 1001;
  - closes the HTTP server;
  - closes the DB.

## Wiring
- `getSettingsFn = () => getSettings(db)` is passed wherever a zero-arg `getSettings` is expected.
- Goo counters are an in-memory `{ calls, errors, challenges }`.
  - `onCall({ ok, challenge })` stays synchronous. It does `calls++`, then `challenge ? challenges++ : (!ok && errors++)`.
  - Every `flushMs`, and in `close()`, if any counter is non-zero, call `bumpGooCalls(db, now(), counters)` and reset the counters.
- `goo = createGooFetcher({ fetchFn, origin: env.GOO_ORIGIN || 'https://api.qoogle.co', userAgent: env.GOO_PARTNER_UA || '', onCall })`.
- Create `registry = createRegistry()`, `limiter = createLimiter(now)` (shared by sessions and the admin API) and `logEvent = createEventLog({ db, getSettings: getSettingsFn, now })`.
- Create the hub with `createWatchHub({ goo, getSettings: getSettingsFn, logEvent: hubLog, now, setTimer: setTimeout, clearTimer: clearTimeout, newId: randomUUID })`.
  - `hubLog = (ev) => logEvent({ ...ev, ip: ev.ip ?? registry.get(ev.userId)?.ip ?? null })`. The spec says every event records the IP, and the hub doesn't know it.
- At start, if `getSettingsFn().killSwitch` is on, call `hub.setKillSwitch(true)`.
- `gooConfigured = Boolean(env.GOO_PARTNER_UA)`. When it is false, run `console.warn('GOO_PARTNER_UA is not set: arm and peek are refused')`. Never print the UA itself.
- If `PUBLIC_ORIGIN` is missing, warn `PUBLIC_ORIGIN is not set: admin changes are refused`.
- `ALLOWED_ORIGINS` is split on commas, each entry trimmed, and empty entries dropped.
- `google = createGoogleAuth({ clientId: env.GOOGLE_CLIENT_ID || '', clientSecret: env.GOOGLE_CLIENT_SECRET || '', redirectUri: env.PUBLIC_ORIGIN ? env.PUBLIC_ORIGIN.replace(/\/+$/, '') + '/admin/api/oauth/callback' : '', adminEmail: env.ADMIN_EMAIL || '', fetchFn, now })` (Task 8; owner decision: the admin signs in with Google).
  - Task 8's module trims its four config values itself, so pass the Google env values as read.
  - Read `PUBLIC_ORIGIN` once, trimmed and with trailing slashes removed. Use that one value for the admin API's Origin check (`publicOrigin`) and for the redirect URI. Browsers send `Origin` without a trailing slash.
  - When `!google.configured`, warn `Google sign-in is not configured (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ADMIN_EMAIL, PUBLIC_ORIGIN): the admin console cannot sign in`. Never print any of their values.
- `adminApi = createAdminApi({ db, hub, registry, publicOrigin: env.PUBLIC_ORIGIN || '', now, limiter, google, gooPartnerUa: env.GOO_PARTNER_UA || '' })`.
- Purge: call `purgeEvents(db, { now: now(), eventDays: s.eventRetentionDays, valueDays: s.valueRetentionDays })` with the current settings, once at start and then every `purgeMs`.
- A failure inside any interval callback is caught and reported with `console.error(<label>, err.message)`. Intervals never crash the process.

## Client IP — R57 (USER-informed, 2026-12-25)
- Export `clientIp(req, env)`.
  - When `env.TRUST_PROXY === '1'`, return the first header value that, after trimming, is a valid IP (`net.isIP(v) !== 0`). Check `cf-connecting-ip` first, then `true-client-ip`.
  - Otherwise, or when neither header is valid, return `req.socket.remoteAddress`, with a leading `::ffff:` stripped from IPv4-mapped addresses.
  - NEVER use `X-Forwarded-For`.
- Why: Render puts Cloudflare in front of its load balancer, so the socket address belongs to a proxy. Cloudflare always overwrites `CF-Connecting-IP` at its edge, while `True-Client-IP` is only set when the zone enables it.
- Use it for the session's `ip`, the admin API's `ip`, and everywhere else an IP is recorded.
- `render.yaml` sets `TRUST_PROXY=1`. Local runs and tests leave it unset.

## HTTP routes
- `GET /healthz` returns 200 `{"ok":true}` with `content-type: application/json`.
- `GET /admin` and `GET /admin/` serve `server/admin/public/index.html`.
  - Task 11 builds the real console. Task 10 creates a minimal placeholder `server/admin/public/index.html`, a valid HTML page titled "PeriPrint admin", so the brief's `/admin/` test can pass. Task 11 replaces it.
- `GET /admin/<name>` serves static files from `server/admin/public/`.
  - Only names matching `/^[A-Za-z0-9_-]+\.(js|css)$/` are served: no subpaths, no traversal. Anything else under `/admin/`, other than `api/`, is 404.
  - Content types are `text/javascript; charset=utf-8` and `text/css; charset=utf-8`.
  - Every static and HTML response sends `cache-control: no-store`.
- Security headers on every `/admin` response (HTML, static and API): `x-content-type-options: nosniff`, `referrer-policy: no-referrer` and `x-frame-options: DENY`.
  - The HTML response also sends `content-security-policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`.
  - Carry to Task 11: no inline scripts, styles or event-handler attributes.
- `/admin/api/*`:
  - Read the body as UTF-8, up to 65,536 bytes. Over the limit, respond 413 `{"error":"too_large"}` with `connection: close` and stop reading.
  - Then call `adminApi.handle({ method, path: req.url, headers: req.headers, body, ip })` and write its `status`, `headers` and `body` with `res.writeHead(status, headers)`. A `set-cookie` value may be an array: the oauth callback sets two cookies. Redirects have an empty body.
- Any other path returns 404 `{"error":"not_found"}`.
- Write one stdout line per admin request, status and timing only: `admin <METHOD> <status> <ms>ms`. No path, IP, body or cookie.

## WebSocket
- `new WebSocketServer({ noServer: true, maxPayload: 16384 })`, attached to the HTTP server's `'upgrade'` event.
  - If the path is not `/ws`, write `HTTP/1.1 404 Not Found\r\n\r\n` and destroy the socket.
  - If an `Origin` header is present and not in `ALLOWED_ORIGINS`, write `HTTP/1.1 403 Forbidden\r\n\r\n` and destroy the socket. An absent Origin is allowed.
- On connection:
  - `connId` is an incrementing integer, and `ip = clientIp(req, env)`.
  - Create the session with `createSession({ db, hub, registry, limiter, logEvent, getSettings: getSettingsFn, now, ip, connId, gooConfigured, send, close })`.
    - `send: (msg) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); }`
    - `close: (code) => ws.close(code)`
  - Then call `session.open()`.
- `ws.on('message', (data, isBinary) => …)`:
  - Record the time the message arrived.
  - Text frames go to `session.onMessage(data.toString('utf8'))`.
  - Binary frames go to `session.onMessage(null)`, which the session answers with `bad_message`.
- `ws.on('close', (code) => session.onClose())`.
- Silence:
  - Every `sweepMs`, terminate (`ws.terminate()`) any socket that has received no message for `silenceMs`. The client pings every 25 s.
  - Also handle the ws `'error'` event so it never throws.
- Write one stdout line per WebSocket connect and close, status and timing only: `ws open` and `ws close <code> <ms>ms`. No IP, user or payload.

## Config files
- Replace the old gateway service in `render.yaml` with `periprint-backend`, exactly as the brief says, plus these choices:
  - Keep `plan: starter`. The disk needs a paid instance, and free instances sleep.
  - Leave the region unset with the comment `# region: choose at creation`.
  - Set `autoDeploy: false`. The spec says to deploy only when Live shows no watches, and a restart drops in-memory watches and held values. So deploys are manual, from the Render dashboard.
  - envVars:
    - `NODE_VERSION="24"`
    - `DATA_DIR=/var/data`
    - `TRUST_PROXY="1"`
    - `GOO_PARTNER_UA`, `ALLOWED_ORIGINS`, `PUBLIC_ORIGIN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ADMIN_EMAIL` as `sync: false`
    - an optional commented `GOO_ORIGIN`
  - Rewrite the header comment for the new backend.
- `.assetsignore`: remove the `gateway/` line. `server/` is already listed.
- `.gitignore`: add `/data/`, the default `DATA_DIR` when the server runs from the repo root. Remove any gateway-only entries if present.
- `DEPLOY.md`: replace the whole "Go gateway (Render)" section and its subsections with "Backend (Render)". It covers:
  - Setup from the Blueprint: a paid instance, a region chosen at creation, and a 1 GB disk.
  - Env vars, including what `TRUST_PROXY=1` does and the optional `GOO_ORIGIN`.
  - Google sign-in setup (it replaces create-admin):
    - In Google Cloud Console, create a project.
    - Set up the OAuth consent screen: External, scopes `openid` and `email`, and add the owner's Gmail as a test user (or publish the app; these scopes need no verification).
    - Create an OAuth client (Web application) with the authorized redirect URI `<PUBLIC_ORIGIN>/admin/api/oauth/callback`. It must match exactly.
    - In Render, set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ADMIN_EMAIL` (exactly the address Google shows for the account).
    - Note that the console lets in only that address, and that changing the Render URL means updating the redirect URI.
  - "Deploy only when Live shows no watches", which is why autoDeploy is off.
  - The later dev split.
  - Deleting the old `smartprint-gointegration` Render service by hand after cutover (ruling R13).
  - Local testing: `PUBLIC_ORIGIN=http://localhost:10000 GOO_PARTNER_UA=x node server/index.js`. Signing in to the console locally also needs `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ADMIN_EMAIL`, with `http://localhost:10000/admin/api/oauth/callback` registered as a redirect URI.
  - A **"Verify the client IP" post-deploy step (USER request)**. Test from several different real IPs, for example a phone on cellular, home Wi-Fi and a VPN, and send one spoofed request:

    ```
    curl 'https://<backend>/admin/api/oauth/callback?error=ip_check' -H 'CF-Connecting-IP: 1.2.3.4' -H 'True-Client-IP: 1.2.3.4' -H 'X-Forwarded-For: 1.2.3.4'
    ```

    Each such request writes an audit `login_fail` (reason `cancelled`) with the IP it saw. From each real network, opening `https://<backend>/admin/api/oauth/callback?error=ip_check` in a browser does the same. Check that each row's IP in the console's audit view, and the phone's activation/auth events, match the real IP and never show `1.2.3.4`. This confirms the server reads `CF-Connecting-IP`.
- Delete `gateway/` and `tests/gateway.test.mjs`. Run a grep afterwards so that nothing else references the gateway: `package.json` scripts, `scripts/`, `.githooks`, and other tests. If something does, report it instead of guessing.

## Tests (tests/server-index.test.mjs)
- Start on port 0 with a fresh `mkdtemp` dataDir.
  - Use env `{ GOO_PARTNER_UA: 'test-ua', PUBLIC_ORIGIN: 'http://localhost', ALLOWED_ORIGINS: 'http://localhost' }`.
  - Use a fake `fetchFn` that serves `/api/last` JSON with a mutable `query`. Assert that it was called with `https://api.qoogle.co/api/last/99999` and `user-agent: test-ua`.
  - Make NO real network calls.
  - Remove the temp dir and `close()` the server after each test.
- Load the `ws` client with `createRequire(new URL('../server/package.json', import.meta.url))('ws')`.
- The brief's cases:
  - `/healthz` returns 200.
  - `/admin/` returns 200 HTML.
  - End to end with WebCrypto P-256 keys: open the same DB file from the test (WAL) to create a code with `createCodes`, then activate, get welcome, `setGooId 99999`, arm last/query, and change the fake `query`. The client receives `fired` with the new query and acks it.
  - `Origin: https://evil.test` is rejected.
- Also test:
  - `clientIp`: TRUST_PROXY off ignores the headers; on, `cf-connecting-ip` wins over `true-client-ip`; an invalid header value falls back; `::ffff:` is stripped; X-Forwarded-For is never used.
  - A body over 64 KB returns 413.
  - Static safety: `/admin/x.txt`, `/admin/../package.json` and `/admin/sub/a.js` all return 404.
  - An unknown path returns 404.
  - Without `GOO_PARTNER_UA`, arm is refused with "Goo isn't configured on the server".
  - Silence termination with `timing.silenceMs` around 200 ms.
  - `close()` is idempotent and flushes counters: a `goo_calls` row exists after a fetch.
- Keep the output pristine: stub the expected `console.warn`/`console.log`/`console.error` lines, or route them through a logger you can silence in tests. Allowed warnings: the node:sqlite and MockTimers ExperimentalWarnings.

## Added after Task 7
- The per-connection message cap (60 messages per 60 s, then close 1008) lives in the Task 7 session (ruling R61). Do NOT add a second cap in index.js.
- In the connection handler, create the session, register the `message`/`close`/`error` handlers, and call `session.open()` synchronously in the same tick.
- The session's `close` callback must never throw. The auth timer calls it from a timer. Use `close: (code) => { try { ws.close(code); } catch {} }`.
- Text frames must reach `onMessage` as strings. A Buffer gets `bad_message`.

## Google sign-in (owner decision, 2026-12-25)
- There is no `server/cli.js` and no create-admin step anymore. Remove every mention from DEPLOY.md and the scripts.
- Tests:
  - With `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ADMIN_EMAIL` and `PUBLIC_ORIGIN` in the test env, `GET /admin/api/oauth/start` returns 302 to `https://accounts.google.com/o/oauth2/v2/auth?...` with a `pp_oauth` cookie, and `redirect_uri` is `<PUBLIC_ORIGIN>/admin/api/oauth/callback`.
  - Without them, it redirects to `/admin/?login=not_configured`, and the warning is stubbed or silenced in tests.
  - Never let a test reach Google: the fake `fetchFn` must refuse any URL it doesn't expect.
