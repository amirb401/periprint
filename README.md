# PeriPrint

A stage-ready web app that prints a mentalist's **prediction** on a pocket
thermal printer (PeriPage A6 / A6+, Phomemo T02) over Bluetooth, so it looks
**hand-written with a Sharpie**, or in the performer's **own handwriting**.

No native app: it runs in Chrome/Edge on Android (or desktop) using Web
Bluetooth, installs as a PWA and works offline at the venue. An iPhone can be a
**Remote** that sends predictions over the internet to the phone in the
performer's pocket (Relay mode).

## What makes it stage-safe
- **Self-healing connection.** The transport reconnects forever after a drop
  (back-off, visibility and advertisement triggers), checks the link every
  second, and pings the printer when idle, so the status is never "connected"
  over a dead link. Printer auto-power-off is disabled on connect.
- **Jobs are never lost.** Every print goes into a persisted queue (IndexedDB).
  A link drop, page reload or killed tab resumes automatically.
  - *Link dropped, printer stayed on:* resume the interrupted band (zero-fill +
    slack, re-send from the first un-acked row). Verified seamless on hardware.
  - *Printer rebooted:* feed out the damaged slip and reprint the whole
    prediction (resuming after a power cycle overlaps ink, because the paper
    slides back).
- **Stays alive in the background** as far as the web allows: Screen Wake
  Lock, Web Locks (opts out of tab freezing), optional silent-audio keep-alive.
- **Truthful UI:** a paused job reads "Holding, resumes automatically", with a
  haptic pattern for sent / printed / link lost / link back.

## Looks hand-written
- **Sharpie style:** felt-tip stroke, natural per-glyph variation (tilt, size,
  baseline), repeated characters never identical, about 58% of the paper width.
  Fonts: Gloria Hallelujah (default), Kalam, Gochi Hand, Permanent Marker,
  Caveat, Block. Size and pen thickness sliders.
- **My handwriting:** record each character 3× with a finger in Setup; slips
  are composed from your own glyphs, picking a different sample each time.
  Export/import JSON to move between phones.
- **Exact centring** on the *torn* slip: true ink-box centring plus paper-path
  compensation for the head-to-tear-bar gap (calibration wizard).
- **True proportions per printer:** the model is auto-detected from firmware.
  The 304 dpi A6+ prints raster rows at double height, so rows are resampled
  (×0.5); a proportions calibration slip handles unknown units.

## Screens
Stage (status, Text / Number pad / Draw / Card, slip preview, queue, big Send),
pre-show **Check** list, and **Setup** (printer, paper & layout with tear-gap and
proportion calibration, look, my handwriting, relay pairing by QR/link,
reliability, advanced, diagnostics log). Screenshots are in `docs/screenshots/`.
`?mock` or `?mock=flaky` runs the whole UI against a simulated printer.

## Layout
| Path | Role |
|---|---|
| `src/transport/webBluetooth.js` | self-healing BLE transport (`mock.js` = simulator) |
| `src/core/printQueue.js` / `store.js` / `keepAlive.js` | persisted resumable queue, IndexedDB store, keep-alive |
| `src/protocol.js` | PeriPage / Phomemo encoders, model metadata, firmware parsing |
| `src/render.js`, `src/handwriting.js`, `src/core/layout.js` | Sharpie text, handwriting engine, centring, margins, calibration slips |
| `src/relay/client.js`, `worker/` | Relay client + Cloudflare Worker / Durable Object rooms |
| `src/ui/*`, `src/app.js`, `index.html`, `styles.css`, `sw.js` | app shell and screens |
| `tests/*.test.mjs` | Node tests (`node --test tests/*.test.mjs`) |
| `tests/render-harness.html` | browser centring/render harness |
| `tests/hw/` | native BLE rig (Python `bleak`) to print and fault-inject on real hardware |
| `docs/ARCHITECTURE.md` | module contract |

## Run
```sh
npm run serve          # http://localhost:8000 (localhost counts as secure)
npm run serve:https    # phone over Wi-Fi with the self-signed dev cert
npx wrangler dev --local   # site + relay on http://localhost:8787
```
Deploying, relay details and the dev environment are covered in [`DEPLOY.md`](./DEPLOY.md).

## Hardware notes (measured)
- BLE writes are capped at **20 bytes** even when the OS MTU is larger.
  Without-response writes at 8 ms pacing ≈ 1 KB/s and print cleanly.
- PeriPage A6+ (`V1.12_304dpi`): 576 dots, 12 dots/mm across, **raster rows
  1/6 mm**, ESC J feed units 1/12 mm. Replies to `10ff…` queries arrive on
  notify `0xff01`. Stray `0x00` bytes between blocks print nothing.
- Tear gap on the A6+ ≈ 8 mm.

## Fonts
Bundled in `fonts/`: Permanent Marker (Apache 2.0); Caveat, Kalam, Gloria
Hallelujah, Gochi Hand (SIL OFL 1.1, licence files alongside).

## Credits
Protocol bytes ported from [`bitrate16/peripage-python`](https://github.com/bitrate16/peripage-python) (GPLv3).
