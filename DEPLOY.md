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

## Alternative: manual CLI deploy (no git connection needed)

If you ever want to push a build straight from your machine instead of via git:

```sh
npx wrangler login            # one-time browser login to Cloudflare
npm run deploy                # wrangler pages deploy . --project-name=periprint
```

---

## Local development

```sh
npm run serve         # http://localhost:8000  (localhost counts as secure → Web Bluetooth works)
npm run serve:https   # https://<LAN-IP>:8443  (for testing on the phone over Wi-Fi)
```

`serve-https.mjs` uses the self-signed cert in `.devcert/` (kept out of git).
The cert is bound to a specific LAN IP — if your Wi-Fi IP changes, regenerate it.
