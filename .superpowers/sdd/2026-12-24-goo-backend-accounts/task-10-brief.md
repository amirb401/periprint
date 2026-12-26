### Task 10: Server entry point, deployment config, gateway removal

**Files:**
- Create: `server/index.js`
- Modify: `render.yaml`, `.assetsignore`, `.gitignore`, `DEPLOY.md` (replace the "Go gateway (Render)" section)
- Delete: `gateway/`, `tests/gateway.test.mjs`
- Test: `tests/server-index.test.mjs`

**Interfaces:**
- Consumes: everything above.
- Produces: `startServer({ port, dataDir, env, fetchFn = fetch, now = Date.now }) → Promise<{ url, close() }>` (exported for tests; the module also self-starts when run directly).
  - Env: `PORT`, `DATA_DIR` (default `./data`; DB at `<DATA_DIR>/periprint.db`), `GOO_PARTNER_UA` (required: warn and refuse every `arm`/`peek` with "Goo isn't configured on the server" when missing), `GOO_ORIGIN`, `ALLOWED_ORIGINS` (comma list), `PUBLIC_ORIGIN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ADMIN_EMAIL` (warn when any is missing: the console can't sign in). The Google redirect URI is `<PUBLIC_ORIGIN>/admin/api/oauth/callback`.
  - Routes:
    - `GET /healthz` → `{ ok: true }`
    - `/admin` and `/admin/` → `server/admin/public/index.html`; `/admin/*.js|css` → static, `cache-control: no-store`
    - `/admin/api/*` → the admin API (body limit 64 KB)
    - WebSocket upgrade on `/ws` (`ws` `noServer`, `maxPayload: 16384`, Origin check). Server-side, a socket silent for 50 s is terminated.
  - Timers: flush the Goo call counters to `bumpGooCalls` every 60 s, and run `purgeEvents` at start and every 24 h.
  - stdout logs one line per WebSocket connect/close and per admin request: status and timing only.

- [ ] **Step 1: Write failing tests** (start on port 0 with a temp `dataDir` and a fake `fetchFn` that returns `/api/last` JSON):
  - `/healthz` → 200
  - `/admin/` → 200 HTML
  - end to end over a real `ws` client with WebCrypto keys: the admin creates a code via `repo` → the client activates → `setGooId 99999` → `arm last/query` → the fake Go changes `query` → the client receives `fired` with the new query
  - a WebSocket with `Origin: https://evil.test` → rejected
- [ ] **Step 2: Run** `node --test tests/server-index.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement `server/index.js`.**
- [ ] **Step 4: Update the config:**
  - `render.yaml`: a new service `periprint-backend`, `rootDir` unset (repo root), `buildCommand: cd server && npm ci`, `startCommand: node server/index.js`, `healthCheckPath: /healthz`, a disk `{ name: data, mountPath: /var/data, sizeGB: 1 }`, env `NODE_VERSION=24`, `DATA_DIR=/var/data`, and `GOO_PARTNER_UA`, `ALLOWED_ORIGINS`, `PUBLIC_ORIGIN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ADMIN_EMAIL` as `sync: false`. `buildFilter` paths: `server/**`, `src/integrations/goSources.js`. Leave the region unset with a comment: "choose at creation".
  - `.assetsignore`: replace `gateway/` with `server/`.
  - `DEPLOY.md`: the new "Backend (Render)" section, covering setup, Google sign-in setup (OAuth client, redirect URI, env vars), env vars, "deploy only when Live shows no watches", and the later dev split.
- [ ] **Step 5: Delete** `gateway/` and `tests/gateway.test.mjs`.
- [ ] **Step 6: Run** `npm test`. Expected: all PASS.
- [ ] **Step 7: Commit** `git commit -m "feat(server): HTTP/WebSocket entry, Render blueprint; remove old gateway"`

---

