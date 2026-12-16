# Deploying PeriPrint

This is a **static site** (no build step). Hosting is set up so that your
ongoing workflow is simply:

```sh
# edit files locally...
git add -A && git commit -m "..." && git push
# ~20s later the live page is updated. Reload it on the phone.
```

The service worker is **network-first** and `_headers` forces revalidation, so
a reload always pulls the fresh deploy — no version bumping, no unregistering.

---

## One-time setup: connect the repo to Cloudflare Pages (recommended)

Free, unlimited bandwidth, works with a **private** repo, auto-deploys on push.

1. Go to <https://dash.cloudflare.com> → **Workers & Pages** → **Create** →
   **Pages** tab → **Connect to Git**.
2. Click **Connect GitHub**, authorize Cloudflare, and grant access to the
   **`amirb401/periprint`** repo (you can limit it to just this repo).
3. Select **`periprint`**, then **Begin setup**. Set:
   - **Project name:** `periprint`  → live URL becomes `https://periprint.pages.dev`
   - **Production branch:** `main`
   - **Framework preset:** `None`
   - **Build command:** *(leave empty)*
   - **Build output directory:** `/`  (the repo root — files are served as-is)
4. **Save and Deploy.** First deploy takes ~30s. Done.

From now on every `git push` to `main` redeploys automatically. You can watch
deploys in the Cloudflare dashboard under the project's **Deployments** tab.

### Custom domain (optional)
Project → **Custom domains** → add a domain you own (Cloudflare provisions the
HTTPS cert automatically).

---

## Alternative: Netlify (equivalent)

1. <https://app.netlify.com> → **Add new site** → **Import an existing project**
   → **GitHub** → authorize → pick **`periprint`**.
2. **Build command:** *(empty)*, **Publish directory:** `.` → **Deploy**.
3. Live at `https://<name>.netlify.app` (rename under Site settings → Domain).

Both honor the repo's `_headers` file, so caching behaves the same either way.

---

## How the Cloudflare deploy is wired

This repo deploys as a Cloudflare **Workers static-assets** site (the dashboard's
"Workers & Pages" import created it that way; its deploy command is
`npx wrangler deploy`). Two repo files keep that deterministic and clean:

- **`wrangler.jsonc`** — declares an assets-only site (`assets.directory: "."`),
  so wrangler doesn't re-run interactive setup every build.
- **`.assetsignore`** — excludes `node_modules` (wrangler installs a ~119 MiB
  `workerd` binary there at build time, which exceeds the 25 MiB asset limit and
  fails the deploy), plus repo internals and `HANDOFF.md`, from the public site.

## Alternative: manual CLI deploy (no git connection needed)

If you ever want to push straight from your machine instead of via git:

```sh
npx wrangler login            # one-time browser login to Cloudflare
npm run deploy                # wrangler deploy
```

---

## Local development

```sh
npm run serve         # http://localhost:8000  (localhost counts as secure → Web Bluetooth works)
npm run serve:https   # https://<LAN-IP>:8443  (for testing on the phone over Wi-Fi)
```

`serve-https.mjs` uses the self-signed cert in `.devcert/` (kept out of git).
The cert is bound to a specific LAN IP — if your Wi-Fi IP changes, regenerate it.

---

## Relay (remote phone → printing phone)

Relay lets a remote phone (Android **or iPhone Safari**, which has no Web
Bluetooth) send a prediction over the internet to the phone that is paired
with the printer. It is served by the **same Cloudflare Worker** as the site.

### How it's wired
- `wrangler.jsonc` sets `main: "worker/index.js"` and
  `assets.run_worker_first: ["/relay/*"]`. Only `/relay/*` requests run the
  script. Every other request (the whole static site) is still served directly
  by the assets layer, exactly as before: same speed, and it doesn't count
  toward Worker requests.
- `GET /relay/ping` → `ok` (health check). `GET /relay/<room>?role=printer|sender`
  (WebSocket upgrade) → Durable Object **`RelayRoom`**, one per room.
- The DO uses the **WebSocket Hibernation API** (idle rooms are evicted from
  memory and cost nothing; heartbeat pings are answered by the runtime via
  `setWebSocketAutoResponse` without waking it) and **SQLite-backed storage**
  (migration `new_sqlite_classes`). That is the DO type available on the
  **Workers Free plan**, so nothing needs to be enabled or paid for.
- `.assetsignore` excludes `worker/`, `tests/`, `docs/`, `casing/` so the Worker
  source isn't also published as a public file.

### Deploying
Nothing changes in the workflow: `git push` → Cloudflare runs `npx wrangler deploy`,
which now uploads the script, the assets and the DO migration together. The first
deploy after this change creates the `RelayRoom` Durable Object class
automatically. No dashboard steps are needed: no KV, no secrets, no plan upgrade.
Manual equivalents:

```sh
npx wrangler deploy             # prod  (periprint)
npx wrangler deploy --env dev   # test  (periprint-dev, its own rooms/URL)
```

If the git build ever fails on the migration, check the Worker's
**Settings → Build** in the dashboard: the deploy command must stay
`npx wrangler deploy` (not `wrangler versions upload`; a gradual/versioned
upload can't apply DO migrations).

Never edit or delete the existing `v1` migration. If the DO class changes,
append a new tag.

Free-plan budget: ~100k Worker requests/day, plus the Free Durable Object
allowance. Each WebSocket connect is 1 request, incoming WS messages count toward
DO requests at 20:1, and heartbeat pings answered by auto-response don't wake the
DO at all. A show uses a tiny fraction of this.

### Local testing
```sh
npx wrangler dev --local        # http://localhost:8787 — site + relay
node --test tests/              # client unit tests (fake WebSocket)
```
`wrangler dev` watches the whole repo (assets dir is `.`), so **any file save
reloads it and drops every relay socket** (clients see close 1006 and reconnect).
That's expected in dev. When testing long-lived connections, don't edit files
while it runs, or run it from a copy of `worker/ wrangler.jsonc .assetsignore index.html`.
`npm run serve` / `serve:https` have **no relay**. Point the client's `baseUrl` at
a `wrangler dev` or deployed origin when testing relay from those.

### Protocol summary (JSON text frames)
| Direction | Message |
|---|---|
| client → | `{"type":"hello","role","clientId","secret","lastSeen"?}`: must be first. The first hello ever **claims the room** (stores a SHA-256 of room+secret); later hellos must match or are closed with **4001**. |
| → client | `{"type":"welcome","role","peers","pending":[…],"done"?:[…],"now","limits"}`. Printer: `pending` = every unfinished job **with content**, in order. Sender: `pending` = `[{id,status,…}]`, `done` = recent final statuses newer than `lastSeen`. |
| sender → | `{"type":"job","id","content":{kind:'text',text}|{kind:'image',png},"sentAt"}` |
| → senders | `{"type":"queued","id","status"}`: job stored durably. A re-sent known id gets `queued` again, or its final `ack` if finished. Nothing is queued twice. |
| → printers | `{"type":"job","id","content","sentAt","queuedAt"}` |
| printer → | `{"type":"ack","id","status":"received"|"printing"|"printed"|"failed","reason"?}` |
| → senders | `{"type":"ack","id","status","reason"?,"at"}`. The server itself emits `failed` with reason `expired` (never received after 30 min, or received but unfinished after 2 h), `too_large` (> 256 KB), `queue_full` (> 30 pending), `bad_content`. |
| → all | `{"type":"presence","peers":{"printer":bool,"printers":n,"sender":n}}` whenever peers change |
| both | `{"type":"ping"}` → `{"type":"pong"}` (exact strings, runtime auto-response) |
| → client | `{"type":"error","code",…}`: `rate_limited` (> 20 jobs / 10 s, with `retryMs`), `hello_required`, `not_sender`, … |

Close codes: 4001 bad secret (don't retry), 4002 bad/missing hello, 4003 replaced
by the same client's newer socket, 4004 stale (no ping/message for 50 s).
Pairing link: `https://<host>/#relay=<room>.<secret>[&role=sender]`
(see `makePairingLink` / `parsePairingLink` in `src/relay/client.js`).

---

## Go gateway (Render)

Go (Goo, 11q.co) is a **server-to-server** API: no CORS, so the browser can't
call it, and 11q.co redirects every request that comes from a Cloudflare Worker
(tested: any User-Agent or headers gets a 302 to YouTube). So the call to Go
runs on a small Node service on Render (`gateway/`), and the Worker forwards to it:

```
phone ─► Worker /go/<source>/<gooId> ─(x-gateway-secret)─► Render gateway ─► https://11q.co/...
```

- The gateway is stateless and multi-user: each request carries its own Goo ID,
  nothing is stored, and nothing but status and timing is logged (no IDs or bodies).
- Identical requests for the **same** ID within 300 ms share one call to Go.
  IDs never share. At most 100 calls to Go run at once.
- The gateway refuses everything without the shared secret, and with no secret
  configured it refuses everything (fails closed). `/healthz` is public.

### One-time setup
1. Generate a secret (32+ random chars), e.g. `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.
2. Render → **New → Blueprint** → pick this repo/branch. It reads `render.yaml`
   (Oregon, Starter plan, root `gateway/`). The live service is
   `https://smartprint-gointegration.onrender.com`, deployed from `main`.
   Render can't change a service's region after creation.
   When asked, set **GATEWAY_SECRET** to the secret.
   Free instances sleep after 15 idle min and take ~1 min to wake, so avoid them for shows.
3. Check it: `curl -H "x-gateway-secret: <secret>" https://<service>.onrender.com/go/last/99999` → JSON.
4. Give the Worker the URL and secret:
   `npx wrangler secret put GO_GATEWAY_URL` (`https://<service>.onrender.com`) and
   `npx wrangler secret put GO_GATEWAY_SECRET` (add `--env dev` for the dev worker).
5. Optionally, send Rotem the service's (Oregon) outbound IP ranges (Render dashboard →
   service → **Connect → Outbound**) so he knows the traffic is PeriPrint's.

### Local testing
`cd gateway && GATEWAY_SECRET=<16+ chars> PORT=10077 node server.js`, then
`npx wrangler dev --var GO_GATEWAY_URL:http://127.0.0.1:10077 --var GO_GATEWAY_SECRET:<same>`.
Tests: `node --test tests/*.test.mjs`.
