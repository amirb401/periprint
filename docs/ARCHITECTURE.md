# PeriPrint v2 — architecture contract

This is the shared contract between the parallel workstreams. If you need to
change an interface here, keep it backward compatible and note it in your final
report — other agents are coding against it right now.

Constraints that still hold: vanilla ES modules, **no build step**, static files
served over HTTPS, works offline as a PWA. Read `HANDOFF.md` first — especially
the **BLE write reliability table** (chunk ≤ 20 B at MTU 23, write-with-response
is the reliable path, pace ~10 ms/chunk or the printer resets the BLE link).

## Product goals (priority order)
1. **Never leave the performer on stage with nothing.** Connection drops are
   expected; the system must self-heal and *finish the print* once the link is
   back, with zero taps. A job is never silently lost — it survives a link drop,
   a page reload, and the app being backgrounded.
2. **Stay connected while minimised / screen off** as far as the web platform
   allows (Wake Lock, Web Locks to opt out of tab freezing, keep-alive pings,
   printer auto-power-off disabled).
3. **Perfectly centred output** (true ink-box centring, plus paper-path
   compensation for the head→tear-bar gap).
4. **Both topologies:** direct BLE (phone near printer) and **Relay** (a remote
   phone — Android *or iPhone* — sends to the phone in the performer's pocket,
   which prints over BLE).
5. Drastically better, calm, stage-ready UI.

## Module map & ownership
| Path | Owner | Purpose |
|---|---|---|
| `src/protocol.js` | conn | encoders; adds segmented (resumable) job builder + power-timeout cmd |
| `src/transport/webBluetooth.js` | conn | self-healing BLE transport |
| `src/transport/mock.js` | ui | fake transport for UI dev/demo (same interface) |
| `src/core/store.js` | conn | tiny IndexedDB KV/queue store w/ in-memory fallback |
| `src/core/printQueue.js` | conn | persisted job queue, resume-on-reconnect |
| `src/core/keepAlive.js` | conn | wake lock, web lock, visibility handling |
| `src/render.js` | render | text/draw → canvas, ink-box centring, effects, calibration pattern |
| `src/core/layout.js` | render | page layout math incl. paper-path compensation (pure, Node-testable) |
| `src/relay/client.js` | relay | WebSocket relay client w/ persisted outbox + acks |
| `worker/` + `wrangler.jsonc` | relay | Cloudflare Worker + Durable Object relay rooms |
| `index.html`, `styles.css`, `src/app.js`, `src/ui/*`, `sw.js`, `manifest.webmanifest` | ui | app shell, all UI |
| `tests/` | each owner adds `tests/<area>.test.mjs` (run with `node --test tests/`) |

Nobody edits a file they don't own. If you need something from another area,
code against the interface below and mention it in your report.

## Interfaces

### Transport (`src/transport/webBluetooth.js`, mirrored by `mock.js`)
```js
export class BleTransport extends EventTarget {
  // state: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'unsupported'
  get state(); get connected(); get deviceName();
  async requestDevice({ acceptAll = false, namePrefixes = [], services = [] } = {}) // needs user gesture
  async restore()            // re-attach to a previously permitted device w/o chooser; returns bool
  async connect()            // connect to the selected device
  async disconnect()         // user-initiated; disables auto-reconnect until connect() again
  setTuning({ chunkSize, withResponse, writeDelay })
  setKeepAlive({ intervalMs, probe })  // probe: async () => void, e.g. battery query; failure => link considered stale => reconnect
  async write(bytes, { onProgress, signal } = {})  // resolves when all bytes acked; rejects on disconnect (err.code = 'DISCONNECTED') with err.sentBytes = bytes confirmed delivered
  async ask(bytes, timeoutMs = 1200)               // send query, collect notify reply (serialised internally; never interleaves with a write)
}
// events: 'state' {state, attempt?, name?}, 'connected' {name, path}, 'disconnected' {reason}, 'rx' {bytes}
```
Auto-reconnect is the transport's job: after an unexpected drop it retries
forever (backoff capped ~3 s; immediate retry on `visibilitychange`→visible and
on `advertisementreceived` if `watchAdvertisements` exists) until the user calls
`disconnect()`.

### Protocol additions (`src/protocol.js`)
```js
// A resumable job: preamble (sent at start AND after every reconnect), raster
// rows, and postamble. The queue slices rows into stripes itself.
export function buildJobPlan(type, raster, rowBytes, height, { concentration, feedDots, stripeRows }) 
  // -> { preamble: Uint8Array, rowBytes, height, raster, stripeRows, postamble: Uint8Array,
  //      encodeStripe(fromRow, rowCount) -> Uint8Array }  (stripe = its own reset + GS v 0 header + rows)
export function buildPowerTimeout(minutes)   // PeriPage auto power-off (verify bytes vs peripage-python)
// PRINTER_TYPES entries gain: buildPlan, keepAliveQuery (bytes or null)
```
Existing exports (`MODELS`, `PRINTER_TYPES`, `QUERIES`, `buildQuery`, `DOTS_PER_MM`, `buildPrintJob`, `buildPhomemoJob`) stay.

### Print queue (`src/core/printQueue.js`)
```js
export class PrintQueue extends EventTarget {
  constructor({ transport, store, getPlanFor })  // getPlanFor(job) -> plan (rebuilt from job.raster after reload)
  async init()                   // load persisted jobs; resumes automatically when transport connects
  async enqueue({ label, raster, rowBytes, height, type, concentration, feedDots, meta }) // -> job
  async cancel(id); async reprint(id); async clearDone();
  get jobs()                     // [{ id, label, status, progress, createdAt, meta, error? }]
}
// status: 'queued' | 'sending' | 'paused' (link lost, will resume) | 'done' | 'failed' | 'cancelled'
// events: 'change' {jobs}, 'job' {job}
```
Resume semantics: progress is tracked per **acknowledged row**. On reconnect the
queue sends a recovery sequence then continues from the first un-acked row
(see conn brief for the parser-state problem and strategy). Persist after every
stripe so a reload resumes too. Jobs older than e.g. 30 min that never started
should not suddenly print at a random later moment — mark them 'failed (stale)'
unless the user explicitly re-sends.

### Keep-alive (`src/core/keepAlive.js`)
```js
export function startKeepAlive({ onVisible }) // wake lock (re-acquired on visible), navigator.locks hold, returns stop()
export function keepAliveStatus()             // { wakeLock: bool, webLock: bool }
```

### Render (`src/render.js`, `src/core/layout.js`)
```js
renderText(text, printWidth, opts)  // existing signature kept; output must be ink-box centred on both axes
renderCalibration(printWidth, opts) // tear-gap calibration slip (numbered ticks)
// layout.js (pure):
computePageMargins({ contentLenPx, pageLenPx?, padPct, tearGapDots, feedDots }) -> { leadBlankRows, trailBlankRows, feedDots }
```
Paper-path compensation: the tear bar sits `tearGapDots` ahead of the print
head, so the blank paper between head and tear bar becomes the *top* of the
next slip, and the last printed row needs `≥ tearGapDots` of feed to clear the
tear bar. Output must look centred **on the torn slip**, not on the canvas.

### Relay (`src/relay/client.js`, `worker/`)
```js
export class RelayClient extends EventTarget {
  constructor({ baseUrl, store })
  async join({ room, secret, role })  // role: 'printer' | 'sender'
  async send(content)                 // sender: { kind:'text', text } | { kind:'image', png: dataURL } ; persisted outbox; -> id
  async ack(id, status)               // printer: 'received' | 'printing' | 'printed' | 'failed'
  leave()
}
// events: 'status' {state:'offline'|'connecting'|'online', peers:{printer:bool,sender:n}}, 'job' {id, content}, 'ack' {id, status}
```
The printing phone owns render/print settings; senders send *content only*.
Delivery is at-least-once with idempotent job ids (printer dedupes).

## Settings keys
Persisted in `localStorage` under a single JSON key `periprint.settings.v2`
(UI owns the schema; migrate old individual keys once).
