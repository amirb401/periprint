# Handoff Document

**Session Date:** 2026-06-17
**Project:** PeriPrint — `C:\Users\amir.blizovsky\Documents\Mine\Home\Shows\PeriPage`

## Overview
A from-scratch web app that prints **text and drawings to a PeriPage thermal
printer over Bluetooth, straight from the browser** — built to replace the
clunky official PeriPage Android app for a **mentalist "prediction" routine**
(audience picks a number, assistant types it, the printer secretly outputs it).
It is now **working end-to-end on Android**: connect, type/draw, print large
centered output. This session went from "is this even possible?" through full
implementation and a long hardware-protocol debugging journey.

## User Goals
- A dead-simple page: free-text input + draw panel + one Send button.
- Auto-scale the prediction to **fill the page** (the official app doesn't).
- Connect to the PeriPage over Bluetooth **without a native app** if possible.
- Target device for the show: **Android (Chrome)**. iOS deferred.
- Output **vertically oriented** (rotated) so a number fills the paper length.
- Status indication (received/printing) and a **Setup/Test tab** so colleagues
  can check their own printer.

## Tasks Completed ✓
- **Feasibility settled:** browser → printer works via **Web Bluetooth (BLE)**;
  no native app needed. Verified the printer exposes BLE (not just Classic).
- **Full app built** (vanilla ES modules, no build step, installable PWA):
  - `src/protocol.js` — PeriPage encoder, verified byte-for-byte vs reference.
  - `src/render.js` — text auto-fit + 90° vertical rotation, draw→1-bit raster,
    test pattern.
  - `src/transport/webBluetooth.js` — BLE connect, multi-notify subscribe,
    chunked paced writes with retry, info queries.
  - `index.html` / `styles.css` / `src/app.js` — UI (Print + Setup/Test tabs),
    live preview, status pill, progress bar.
  - `manifest.webmanifest` / `sw.js` / `icon.svg` — installable, offline PWA.
- **Working print on Android** confirmed by the user ("Looks much much better").
- **Features added on request:** status indication, Setup/Test tab (detect
  info, test page, troubleshooting tunables), paper-feed in mm, vertical-padding
  gauge (default 10%), vertical orientation toggle.

## Tasks In Progress 🔄
- Final on-device polish. App works; remaining items are tuning/optional (below).

## Tasks Pending ⏳ / Next Steps
1. **Deploy to a real HTTPS host** for the show (GitHub Pages / Netlify), then
   install as a PWA on the show phone. (Local dev currently uses a self-signed
   HTTPS server — fine for testing, not ideal for the venue.)
2. **Speed tuning:** the reliable write path is paced (~chunk 20 / 10 ms delay).
   Once stable, try lowering the delay toward 0 to speed up prints; back off if
   it disconnects.
3. **Open design question (asked, not yet answered):** should big vertical text
   optionally have a **max-size / max-length cap** so a single digit doesn't get
   enormous, or is "fill the strip" always desired? Also offered to **reduce the
   side margins** so glyphs fill more of the width.
4. **Later:** iOS support (no browser Web Bluetooth → would need a Capacitor
   wrapper; transport is already isolated to make this swap clean).

## Key Decisions & Context

### Web Bluetooth (BLE), pure webpage — not a native app
- **Decision:** browser + Web Bluetooth API.
- **Rationale:** works in Chrome/Edge on **Android & desktop**; the printer
  exposes BLE. Requires **HTTPS (or localhost)** and a **user gesture** to open
  the device chooser.
- **Constraint:** Web Bluetooth is **BLE/GATT only — no Bluetooth Classic
  (SPP/RFCOMM)**, and **no iOS browser support**.

### The printer (confirmed via the app's own Detect feature)
- Advertised BLE name: **`PeriPage_235C_BLE`** (Android chooser may show a
  truncated/Classic "Peri…" name — still the right device).
- **Model A6**, firmware **`V1.11_203dpi`**, serial `A6250221100064`.
- **203 dpi = 8 dots/mm. Print width = 384 px = 48 bytes/row.**

### GATT layout (discovered with nRF Connect, then used in code)
- **Transparent UART service (PRIMARY, what we use):**
  - service `49535343-fe7d-4ae5-8fa9-9fafd205e455`
  - write `49535343-8841-43f4-a8d4-ecbe34729bb3` (WRITE / WRITE NO RESPONSE)
  - notify `49535343-1e4d-4bd9-ba61-23c647249616`
- **Native FF00 service (fallback):** write `0xff02`, notify `0xff01`/`0xff03`.
- Code subscribes to **all** notify characteristics (replies can come on a
  different channel than commands go out).

### Protocol (ported from `bitrate16/peripage-python`, GPLv3)
- The transparent-UART characteristic is a **raw serial passthrough**, so the
  library's Bluetooth-Classic command bytes work **1:1 over BLE**.
- **Reset (required after connect & before each raster chunk):**
  `10 ff fe 01` + twelve `00`.
- **Raster (ESC/POS `GS v 0`):** per ≤255-row chunk → reset, then
  `1d 76 30 00` + rowBytes + `00` + chunkHeight + `00`, then the row bytes.
- **Concentration/density:** `10 ff 10 00` + `00|01|02`. **Feed:** `1b 4a`+size.
- **Info queries** (reply on notify): name `10ff3011`, firmware `10ff20f1`,
  serial `10ff20f2`, battery `10ff50f1`. (Avoid `10ff70f100` "full" — it
  corrupts the next image print.)
- **Bit polarity:** **dark pixel → bit 1 = burn a black dot** (MSB = leftmost).
  Confirmed correct; not the cause of any blank prints.

### ⭐ The hard-won BLE write reliability lesson (MOST IMPORTANT)
Three independent failure modes had to be solved **together**; the final
defaults live in `src/transport/webBluetooth.js` constructor and the Setup tab:

| Symptom | Cause | Fix |
|--------|-------|-----|
| `GATT Error: invalid attribute length` | chunk > MTU. Default **ATT MTU = 23 → max 20-byte payload** | **chunk ≤ 20 bytes** |
| Prints **blank / half** (data sent but nothing/partly on paper) | `writeWithoutResponse` **silently drops packets** under load | **write WITH response** (acknowledged) |
| **Auto-disconnects** mid-print | sending faster than the printer's serial buffer drains → firmware **resets the BLE link** | **pace it**: ~one row per 10 ms (≈ chunk 20 + 10 ms delay) |

**Winning combo (current defaults): write-with-response, chunk 20, delay 10 ms.**
There is also per-chunk **retry with backoff** for transient errors while the
link is still up. NOTE: chunk 48 (the library's row size) fails over BLE because
of the 20-byte MTU limit — that limit does not exist over Classic.

### Platform note
- **Windows desktop Chrome BLE is very flaky** ("GATT operation failed for
  unknown reason"); it never printed cleanly there. **Android works.** Don't let
  Windows behavior set expectations — the show device is Android.

### Vertical orientation
- Text is **rotated 90°** (`renderText` vertical branch) so a number runs down
  the strip and prints huge; glyph height fills the 384 px width, length runs
  along the paper. Draw canvas is **portrait** (1.6× width) so sketches fill the
  length too. Toggle in Setup (Vertical default / Horizontal).

### Dev/test harness
- **Service worker is auto-disabled on `localhost`** (always-fresh code in dev);
  enabled on real hosts for offline use. To clear a stale SW: DevTools →
  Application → Service workers → Unregister, or Ctrl+Shift+R.
- **Phone testing:** self-signed HTTPS dev server (`serve-https.mjs`) using
  `.devcert/` (cert covers IP `10.100.102.9`). Web Bluetooth needs a secure
  context; accept the cert warning on the phone and it works. The HTTPS server
  sends `Cache-Control: no-store`, so phone reloads are always fresh.

## Files Modified/Created
- `index.html`, `styles.css` — UI shell, Print + Setup/Test tabs, status pill.
- `src/app.js` — wiring, state (model/orientation), preview, progress, transport
  tunables, detect.
- `src/render.js` — text auto-fit + vertical rotation, 1-bit raster packing,
  test pattern.
- `src/protocol.js` — PeriPage command/raster encoder, model specs, `DOTS_PER_MM`.
- `src/transport/webBluetooth.js` — BLE transport (discover/connect/write/ask).
- `manifest.webmanifest`, `sw.js`, `icon.svg` — PWA.
- `README.md` — usage / hosting / show workflow.
- `serve-https.mjs`, `.devcert/` — local HTTPS test server + self-signed cert.
- Plan file: `C:\Users\amir.blizovsky\.claude\plans\let-s-brainstorm-something-i-have-declarative-scroll.md`
- `docs/gatt/Service1.jpg`, `docs/gatt/Service2.jpg` — nRF Connect screenshots of the GATT layout.

## Blockers & Issues
- Windows desktop Chrome BLE unreliable (see Platform note). Use Android.
- "Sent ✓" confirms byte delivery only — the PeriPage has **no command to report
  physical print completion**, so true print-finished cannot be detected.
- Self-signed cert triggers a one-time browser warning on the phone (expected).

## Open Questions
- Cap maximum vertical text size, or always fill the strip? (offered to also
  shrink side margins so glyphs fill more width).
- Preferred production host (GitHub Pages vs Netlify) for the show?

## How to Resume
1. **Start the test servers** (from the project dir):
   - Phone over Wi-Fi (HTTPS): `node serve-https.mjs` → `https://10.100.102.9:8443`
     (the LAN IP may change; it's the Wi-Fi adapter IPv4 — recompute if needed,
     and the cert in `.devcert/` is bound to that IP).
   - Desktop quick check: `python -m http.server 8000` → `http://localhost:8000`.
2. On the **Android phone** (Chrome, same Wi-Fi): open the HTTPS URL, accept the
   cert warning, **Connect**, pick the PeriPage.
3. **Verify quickly:** Setup → Detect printer info (should show
   `V1.11_203dpi`, battery, etc.); then type `777` and Send — expect a large,
   centered, vertically-oriented number.
4. If prints fail again, re-check the **write reliability table** above before
   changing anything else — the defaults (with-response / chunk 20 / 10 ms)
   are the known-good combo. Tunables are in Setup → Troubleshooting.
5. JS files have no DOM-free unit tests except `protocol.js`; syntax-check with
   `node --check <file>`. `protocol.js` can be unit-tested in Node (no DOM deps).

## Additional Notes
- No framework, no dependencies, no build step — just static files served over
  HTTPS. Deploy = copy the folder to any static HTTPS host.
- Reference (protocol bytes): https://github.com/bitrate16/peripage-python (GPLv3).
- Transport is deliberately isolated behind `connect()`/`write()` so an iOS
  Capacitor (Bluetooth Classic) path could be added later without touching
  render/protocol code.
