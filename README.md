# PeriPrint

A dead-simple web app to print **text** and **drawings** to a PeriPage thermal
printer over Bluetooth — built for a mentalist "prediction" routine where the
assistant types a number and the printer outputs it instantly.

No native app. It runs in **Chrome/Edge on Android** (or desktop) using the
**Web Bluetooth API**, connecting directly to the printer over BLE. Installable
as a PWA and works **offline** at a venue.

## How it works

- **Text** is auto-scaled to fill the page width, or **Draw** with a finger.
- The rendered image is converted to a 1-bit raster and sent as ESC/POS
  `GS v 0` raster data — protocol bytes ported from
  [`bitrate16/peripage-python`](https://github.com/bitrate16/peripage-python).
- Talks to the printer's BLE "Transparent UART" characteristic
  (`49535343-8841-…`), with the native `FF00/FF02` service as a fallback.

## Files

| File | Role |
|------|------|
| `index.html` / `styles.css` | UI (Print + Setup/Test tabs, status pill) |
| `src/render.js` | text auto-fit, draw → 1-bit raster packing, test pattern |
| `src/protocol.js` | PeriPage command/raster encoder + model specs |
| `src/transport/webBluetooth.js` | BLE connect, chunked writes, notify, queries |
| `src/app.js` | wiring, state, preview, progress |
| `manifest.webmanifest` / `sw.js` / `icon.svg` | PWA install + offline |

## Run it

Web Bluetooth requires a **secure context** (HTTPS, or `localhost`).

**Desktop Chrome (quick check):**
```sh
npm run serve        # http://localhost:8000  (localhost counts as secure)
```

**On the Android phone (the real target):** it must be served over **HTTPS** —
either the deployed site, or the local Wi-Fi HTTPS server:
```sh
npm run serve:https  # https://<LAN-IP>:8443  (accept the self-signed cert once)
```

**Production hosting & the push-to-deploy workflow** are documented in
[`DEPLOY.md`](./DEPLOY.md). In short: the repo is connected to a static host
(Cloudflare Pages / Netlify), so `git push` auto-deploys; reload the phone to
get the update. Open the HTTPS URL in **Chrome on Android** and tap **Add to
Home screen** to install it as an app.

> Alternatively, for local testing: connect the phone via USB, enable Chrome
> `chrome://inspect` port-forwarding to `localhost:8000` — forwarded localhost
> counts as secure, so Web Bluetooth works without deploying.

## Using it in the show

1. **Setup tab** (once): pick your printer **model** (sets print width),
   darkness, and paper feed.
2. **Connect** — tap once; pick `PERIPAGE_…` in the chooser. Status pill turns
   green. (Later prints reconnect without re-choosing.)
3. **Print tab** — type the prediction (or draw), check the live preview, hit
   **Send to printer**. The pill shows `Sending… %` → `Sent ✓`.

### Sharing with colleagues / checking their printer
The **Setup & Test** tab has **Detect printer info** (name, firmware, serial,
battery) and **Print test page** so a colleague can confirm their printer is
compatible and on the right width before a show. If their printer doesn't show
up by name, **Troubleshooting → Scan all Bluetooth devices** lets them pick it
manually.

## Fonts

Bundled in `fonts/` so the app prints handwritten text offline:
- **Permanent Marker** (Apache License 2.0) — bold marker style, prints best.
- **Caveat** (SIL Open Font License 1.1) — casual script.

The **Faded ink** option (Setup tab) fakes aged/written-earlier ink by randomly
dropping a fraction of the 1-bit dots and eroding stroke edges — the effect is
deterministic, so the on-screen preview matches the print exactly.

## Notes / limits
- Web Bluetooth is **not** available in any iOS browser yet (Android/desktop
  only). The transport is isolated in `src/transport/` so an iOS path (e.g. a
  Capacitor wrapper) could be added later without touching render/protocol.
- The "Sent ✓" status confirms all bytes were delivered to the printer; the
  device has no command to report physical print completion.
