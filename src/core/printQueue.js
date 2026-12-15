// Persisted print queue with resume-on-reconnect.
//
// One job prints at a time, inside transport.exclusive() so nothing (battery
// polls, keep-alive) can interleave with its bytes. A job is sent as
//   preamble → stripe 0 → stripe 1 → … → postamble
// where each stripe is a self-contained `GS v 0` block (protocol.buildJobPlan).
// Progress is tracked per acknowledged stripe (job.ackedRow, persisted after
// every stripe) plus a synchronous byte-level *journal* of the message in
// flight ({jobId, kind, from, count, total, sent}) updated after every
// acknowledged BLE chunk. The journal is what makes exact resume possible
// after a link drop, a page reload or the tab being killed.
//
// ─── The parser-state problem & recovery strategies ────────────────────────
// If the link drops in the middle of a stripe, the printer MCU may still be
// inside the `GS v 0` block waiting for K = total - sent more bytes. The BLE
// module is a transparent UART bridge in front of the MCU, so the MCU parser
// most likely KEEPS that state across a BLE reconnect — but that is
// unverified. Anything we send next is interpreted in one of two worlds:
//   (A) parser kept state  → the next K bytes are swallowed as raster data
//   (B) parser was reset   → the next bytes are parsed as commands/text
// `queue.recovery` picks what to send before resuming (always followed by
// the preamble and then the normal stripe loop):
//
//  'fill' — NOT RECOMMENDED: send the K real remaining bytes of the stripe.
//     Hardware (A6+, no-response writes, host-side link cut): left a clean
//     ~5 mm gap — bytes in flight were lost, so `sent` over-counted.
//     A: seamless, pixel-perfect output.                       ← best case
//     B: those K raster bytes hit an idle parser: any byte that looks like a
//        command/printable char may print garbage, and the rest of that stripe
//        (≤ stripeRows rows) is missing.
//     Followed by `fillSlackBytes` zeros (see "sentBytes accuracy" below).
//
//  'restartStripe' (default; visually seamless on A6+ hardware with 480 B
//     slack + step-back) — send K + fillSlackBytes zero bytes, then re-send from the
//     first row that was fully delivered before the drop (row-level).
//     A: zeros close the block as blank rows → a white gap of up to
//        stripeRows rows, then the missing rows continue (nothing lost, but a
//        visible gap).
//     B: NULs are ignored by an idle parser → seamless.
//     Never prints garbage (given the NUL assumption below). After an
//     unacknowledged (no-response) write it resumes fillSlackBytes earlier,
//     because `sent` may over-count; some rows may then print twice.
//
//  'restartJob' — K + slack zero bytes, feed the partial slip out, reprint.
//     Always a clean full slip, at the cost of a wasted partial one.
//
//  'probe' — experimental, PeriPage only (falls back to 'fill'): after the
//     reconnect, send the battery query and look at the answer.
//       reply    → parser idle (world B) → resume from the first fully
//                  delivered row, nothing else needed → seamless.
//       no reply → parser mid-block (world A) → the 4 query bytes were eaten
//                  as raster (a ≤32-px speck in one row); 'fill' the rest.
//     Detects the world at runtime instead of guessing; costs one speck in A.
//
// Smaller stripes (stripeRows, default 48) bound the damage of any strategy to
// one stripe.
//
// ─── Printer reboot vs link drop ───────────────────────────────────────────
// All of the above assumes the paper didn't move. If the printer was power-
// cycled, the stepper loses holding torque and the paper slides back ~1–2 mm,
// so resumed rows overlap the printed ink (verified on A6+ hardware: unusable
// slip). There is no query that reveals a reboot (peripage-python exposes no
// read-back of the power timeout or uptime), so it is inferred from how long
// the printer was unreachable: transport.lastReconnect.unreachableMs (time from
// link loss to the start of the connect attempt that succeeded), or — after a
// page reload, when the transport has no history — the time since the last
// acknowledged chunk / the job's pause. >= rebootAfterMs (default 4000) ⇒
// reboot. A host-side drop with the printer on reconnects in well under that.
// False positives (Android needing several slow connect attempts, a throttled
// background tab) only cost a reprint; `detectReboot(info)` can override.
// With onReboot = 'reprint' (default) the queue closes any open block (zeros +
// slack), re-sends the preamble, feeds rebootFeedDots (default: job.feedDots
// or 200) so the damaged partial slip can be torn off, and restarts the job
// from row 0 (job.reprinted = true, attempts++). 'resume' uses the normal
// strategy anyway.
//
// Interrupted non-raster messages (preamble/postamble) and interrupted stripes
// of jobs that were cancelled/failed are always closed with K + slack zero
// bytes (safe in both worlds), then the preamble is re-sent.
//
// ─── sentBytes accuracy & slack ────────────────────────────────────────────
// K = total - sent is only exact if `sent` is. With acknowledged writes it can
// UNDER-count by ≤ one chunk (delivered, ack lost). With write-WITHOUT-response
// a "resolved" chunk may still have been sitting in the OS queue when the link
// died, so `sent` can OVER-count by several chunks: the printer then needs
// MORE than K bytes to close its block, and would swallow our next reset /
// GS v 0 header as image data — corrupting everything after it.
// Mitigation: every block-closing write is followed by `fillSlackBytes`
// (default 480 = 10 rows of a 48-byte head) extra 0x00 bytes. If the block
// still needed them they become blank pixels; if it was already closed they
// reach an idle parser. ASSUMPTION (to verify on hardware): an idle
// PeriPage/ESC-POS parser ignores 0x00 (NUL) bytes. Under-counting is
// harmless for the zero strategies (extra NULs) and, for 'fill', shifts the
// rest of one stripe by ≤ one chunk.
// In addition, `recoveryWithResponse` (default true) makes all recovery writes
// acknowledged, so the bytes sent *during* recovery are counted exactly even
// when the speed preset uses write-without-response.

import { PRINTER_TYPES, buildFeed } from '../protocol.js';
import { MemoryStore } from './store.js';

// Metadata per strategy. RECOVERY_STRATEGIES stays an array of names (so
// `.includes(name)` keeps working) and also carries the metadata by name:
// RECOVERY_STRATEGIES.fill.recommended === false.
export const RECOVERY_STRATEGY_INFO = Object.freeze({
  restartStripe: Object.freeze({ recommended: true, note: 'zero-closes the block, resends from the last certainly-delivered row; seamless on PeriPage A6+' }),
  fill: Object.freeze({ recommended: false, note: 'loses bytes in flight on PeriPage — leaves a gap' }),
  restartJob: Object.freeze({ recommended: false, note: 'always a clean full slip, but wastes the partial one' }),
  probe: Object.freeze({ recommended: false, note: 'experimental: detects parser state with a battery query, then fills (inherits fill\'s gap risk)' }),
});
export const RECOVERY_STRATEGIES = Object.freeze(Object.assign(Object.keys(RECOVERY_STRATEGY_INFO), RECOVERY_STRATEGY_INFO));
export const REBOOT_POLICIES = ['reprint', 'resume'];

const ACTIVE = new Set(['queued', 'sending', 'paused']);
const TERMINAL = new Set(['done', 'failed', 'cancelled']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const newId = () => globalThis.crypto?.randomUUID?.()
  ?? `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function defaultGetPlanFor(job) {
  const t = PRINTER_TYPES[job.type];
  if (!t?.buildPlan) throw new Error(`Unknown printer type: ${job.type}`);
  return t.buildPlan(job.raster, job.rowBytes, job.height, {
    concentration: job.concentration,
    feedDots: job.feedDots,
    stripeRows: job.stripeRows,
  });
}

function abortError() {
  const e = new Error('Job cancelled');
  e.name = 'AbortError';
  e.code = 'ABORTED';
  return e;
}

export class PrintQueue extends EventTarget {
  constructor({
    transport,
    store = new MemoryStore(),
    getPlanFor = defaultGetPlanFor,
    recovery = 'restartStripe',
    stripeRows = 48,
    staleMs = 30 * 60 * 1000,      // never-started jobs older than this → failed (stale)
    pausedStaleMs = null,          // started-but-paused jobs idle this long → failed (default = staleMs)
    maxAttempts = 3,               // non-disconnect errors before 'failed'
    retryDelayMs = 1000,
    changeThrottleMs = 150,
    persistEveryMs = 1000,
    probeTimeoutMs = 1500,
    fillSlackBytes = 480,          // extra NULs after any block-closing write (see above)
    recoveryWithResponse = true,   // acknowledged writes while recovering
    onReboot = 'reprint',          // 'reprint' | 'resume' when the printer was power-cycled
    rebootAfterMs = 4000,          // unreachable at least this long ⇒ treat as reboot
    rebootFeedDots = null,         // feed before the reprint; null = job.feedDots || 200
    detectReboot = null,           // optional (info) => boolean | undefined override
  } = {}) {
    super();
    if (!transport) throw new Error('PrintQueue needs a transport');
    this.transport = transport;
    this.store = store;
    this.getPlanFor = getPlanFor;
    this.recovery = recovery;
    this.stripeRows = stripeRows;
    this.staleMs = staleMs;
    this.pausedStaleMs = pausedStaleMs;
    this.maxAttempts = maxAttempts;
    this.retryDelayMs = retryDelayMs;
    this.changeThrottleMs = changeThrottleMs;
    this.persistEveryMs = persistEveryMs;
    this.probeTimeoutMs = probeTimeoutMs;
    this.fillSlackBytes = fillSlackBytes;
    this.recoveryWithResponse = recoveryWithResponse;
    this.onReboot = onReboot;
    this.rebootAfterMs = rebootAfterMs;
    this.rebootFeedDots = rebootFeedDots;
    this.detectReboot = detectReboot;
    this._reconnectCheckPending = false;
    this._linkInfo = null;

    this._jobs = [];
    this._rasters = new Map();
    this._plans = new Map();
    this._journal = null;
    this._active = null;
    this._starting = null;         // job picked by the loop, before _active is set
    this._gate = Promise.resolve(); // retarget() holds this so no job starts mid-replan
    this._running = false;
    this._dirty = false;
    this._initP = null;
    this._chTimer = null;
    this._lastChange = 0;
    this._sweepTimer = null;
    this._onConnected = () => this._kick();
  }

  get recovery() { return this._recovery; }
  get onReboot() { return this._onReboot; }
  set onReboot(v) {
    if (!REBOOT_POLICIES.includes(v)) throw new Error(`onReboot must be one of ${REBOOT_POLICIES.join(', ')}`);
    this._onReboot = v;
  }
  set recovery(v) {
    if (!RECOVERY_STRATEGIES.includes(v)) throw new Error(`recovery must be one of ${RECOVERY_STRATEGIES.join(', ')}`);
    this._recovery = v;
  }

  get jobs() { return this._jobs.map((j) => this._snap(j)); }

  // ------------------------------------------------------------------ public
  init() {
    if (this._initP) return this._initP;
    this._initP = (async () => {
      let recs = [];
      try { recs = await this.store.listJobs(); } catch (e) { console.warn('[queue] load failed', e); }
      this._jobs = recs.sort((a, b) => (a.queuedAt ?? a.createdAt) - (b.queuedAt ?? b.createdAt));
      for (const j of this._jobs) {
        if (j.status === 'sending') { j.status = 'paused'; this._persist(j); } // page died mid-send
      }
      try { this._journal = this.store.journalGet(); } catch { this._journal = null; }
      this.transport.addEventListener('connected', this._onConnected);
      this.transport.setReadyHook?.(async (io) => { await this._initP; await this._onReconnect(io); });
      // Already connected (hook missed this connection, e.g. queue created
      // late): do the reboot check at the first job start instead.
      if (this.transport.connected) this._reconnectCheckPending = true;
      this._sweepTimer = setInterval(() => { if (this._sweepStale()) this._emitChange(true); }, 15000);
      this._sweepTimer?.unref?.();
      this._sweepStale();
      this._emitChange(true);
    })();
    this._initP.then(() => this._kick());
    return this._initP;
  }

  async enqueue({ label = '', raster, rowBytes, height, type = 'peripage', concentration = 1, feedDots = 60, meta = {}, stripeRows } = {}) {
    await this.init();
    if (!(raster instanceof Uint8Array)) throw new TypeError('raster must be a Uint8Array');
    if (!(rowBytes > 0) || !(height > 0)) throw new RangeError('rowBytes and height must be > 0');
    const now = Date.now();
    const job = {
      id: newId(),
      label,
      status: 'queued',
      type,
      rowBytes,
      height,
      concentration,
      feedDots,
      stripeRows: stripeRows ?? this.stripeRows,
      meta,
      createdAt: now,
      queuedAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      ackedRow: 0,
      progress: 0,
      attempts: 0,
      error: null,
      ejectFirst: false,
    };
    this._rasters.set(job.id, raster);
    try {
      await this.store.putRaster(job.id, raster);
      await this.store.putJob(job);
    } catch (e) { console.warn('[queue] persist failed (job kept in memory)', e); }
    this._jobs.push(job);
    this._emitJob(job);
    this._emitChange(true);
    this._kick();
    return this._snap(job);
  }

  async cancel(id) {
    await this.init();
    const job = this._find(id);
    if (!job || TERMINAL.has(job.status)) return false;
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    job.updatedAt = job.finishedAt;
    this._orphanJournal(id);
    const active = this._active?.job === job;
    if (active) this._active.ctl.abort();
    await this._persist(job);
    this._dropCaches(job);
    this._emitJob(job);
    this._emitChange(true);
    // Not mid-print but its stripe was interrupted: close the printer's pending
    // block now (when connected) rather than at the next job.
    if (!active && !this._running && this._journal?.orphan && this.transport.connected) {
      this.transport.exclusive((io) => this._recover(io)).catch(() => {});
    }
    return true;
  }

  // Re-send a finished/failed/cancelled job from the start (fresh stale clock).
  async reprint(id) {
    await this.init();
    const job = this._find(id);
    if (!job) return null;
    if (ACTIVE.has(job.status)) return this._snap(job);
    if (!this._rasters.has(id)) {
      const r = await this.store.getRaster(id);
      if (!r) throw new Error('Raster for this job is no longer stored');
      this._rasters.set(id, r);
    }
    this._orphanJournal(id);
    this._plans.delete(id);
    const now = Date.now();
    Object.assign(job, {
      status: 'queued', ackedRow: 0, progress: 0, attempts: 0, error: null,
      startedAt: null, finishedAt: null, queuedAt: now, updatedAt: now, ejectFirst: false,
    });
    await this._persist(job);
    this._emitJob(job);
    this._emitChange(true);
    this._kick();
    return this._snap(job);
  }

  async clearDone() {
    await this.init();
    const gone = this._jobs.filter((j) => TERMINAL.has(j.status));
    this._jobs = this._jobs.filter((j) => !TERMINAL.has(j.status));
    for (const j of gone) {
      this._dropCaches(j);
      this._rasters.delete(j.id);
      try { await this.store.deleteJob(j.id); } catch { /* ignore */ }
    }
    this._emitChange(true);
    return gone.length;
  }

  // Re-plan jobs that have not printed anything yet (ackedRow === 0, not the
  // one currently starting/printing, no interrupted stripe), e.g. after the
  // printer type/model was detected on connect. fn({ ...job, raster }) returns
  // null to leave a job alone, or a patch with any of: type, rowBytes, height,
  // raster (Uint8Array), concentration, feedDots, stripeRows, label, meta.
  // Resolves to the number of jobs changed. No job starts while this runs.
  async retarget(fn) {
    await this.init();
    let release;
    const prev = this._gate;
    this._gate = new Promise((r) => { release = r; });
    await prev;
    let n = 0;
    try {
      const eligible = (job) => ACTIVE.has(job.status) && job.ackedRow === 0
        && this._active?.job !== job && this._starting !== job && this._journal?.jobId !== job.id;
      for (const job of this._jobs) {
        if (!eligible(job)) continue;
        const raster = this._rasters.get(job.id) ?? await this.store.getRaster(job.id);
        const patch = await fn({ ...job, raster });
        if (!patch || !eligible(job)) continue;
        for (const k of ['type', 'rowBytes', 'height', 'concentration', 'feedDots', 'stripeRows', 'label', 'meta']) {
          if (k in patch) job[k] = patch[k];
        }
        if (patch.raster) {
          if (!(patch.raster instanceof Uint8Array)) throw new TypeError('raster must be a Uint8Array');
          this._rasters.set(job.id, patch.raster);
          try { await this.store.putRaster(job.id, patch.raster); } catch (e) { console.warn('[queue] persist failed', e); }
        }
        this._plans.delete(job.id);
        job.progress = 0;
        job.updatedAt = Date.now();
        await this._persist(job);
        n++;
      }
    } finally {
      release();
    }
    if (n) this._emitChange(true);
    return n;
  }

  // Replace the planner (job → plan). Cached plans of jobs that have not
  // printed anything are dropped so they get re-planned with the new one.
  setPlanner(getPlanFor) {
    this.getPlanFor = getPlanFor || defaultGetPlanFor;
    for (const job of this._jobs) {
      if (job.ackedRow === 0 && this._active?.job !== job && this._journal?.jobId !== job.id) this._plans.delete(job.id);
    }
  }

  dispose() {
    this.transport.removeEventListener('connected', this._onConnected);
    this.transport.setReadyHook?.(null);
    clearInterval(this._sweepTimer);
    clearTimeout(this._chTimer);
    this._active?.ctl.abort();
  }

  // ------------------------------------------------------------------ loop
  _kick() {
    if (!this._initP) return;
    this._dirty = true;
    if (!this._running) this._loop();
  }

  async _loop() {
    this._running = true;
    try {
      await this._initP;
      while (this._dirty) {
        this._dirty = false;
        await this._gate;
        if (this._sweepStale()) this._emitChange(true);
        const job = this._nextJob();
        if (!job || !this.transport.connected) break; // 'connected' event re-kicks
        this._starting = job;
        let outcome;
        try { outcome = await this._runJob(job); } finally { this._starting = null; }
        if (outcome === 'retry') { await sleep(this.retryDelayMs * job.attempts); this._dirty = true; }
        else if (outcome !== 'paused') this._dirty = true; // next job
        // 'paused': only continue if a reconnect already re-kicked us
      }
    } catch (e) {
      console.error('[queue] loop crashed', e);
    } finally {
      this._running = false;
    }
  }

  _nextJob() {
    let best = null;
    for (const j of this._jobs) {
      if (ACTIVE.has(j.status) && (!best || j.queuedAt < best.queuedAt)) best = j;
    }
    return best;
  }

  async _runJob(job) {
    let plan;
    try { plan = await this._planFor(job); } catch (e) { this._fail(job, `Cannot build job: ${e.message}`); return 'next'; }
    const ctl = new AbortController();
    this._active = { job, ctl };
    job.status = 'sending';
    job.startedAt ||= Date.now();
    job.updatedAt = Date.now();
    await this._persist(job);
    this._emitJob(job);
    this._emitChange(true);
    try {
      await this.transport.exclusive(async (io) => {
        try {
          if (this._reconnectCheckPending) await this._onReconnect(io);
          else await this._recover(io);           // pay any parser debt first
          if (job.status !== 'sending') return;    // finished/cancelled during recovery
          await this._send(io, job, plan, 'pre', plan.preamble);
          if (job.ejectFirst) {                    // restartJob: push the partial slip out
            await this._send(io, job, plan, 'post', plan.postamble);
            job.ejectFirst = false;
            this._clearJournal();
          }
          while (job.ackedRow < job.height) {
            if (ctl.signal.aborted) throw abortError();
            const from = job.ackedRow;
            const count = Math.min(plan.stripeRows, job.height - from);
            await this._send(io, job, plan, 'stripe', plan.encodeStripe(from, count), from, count);
            job.ackedRow = from + count;
            job.progress = job.ackedRow / job.height;
            job.updatedAt = Date.now();
            await this._persist(job);   // journal (sent === total) covers a reload until this lands
            this._clearJournal();
            this._emitChange();
          }
          await this._send(io, job, plan, 'post', plan.postamble);
          job.status = 'done';
          job.progress = 1;
          job.finishedAt = job.updatedAt = Date.now();
          await this._persist(job);
          this._clearJournal();
        } catch (e) {
          // Cancelled mid-stripe while still connected: close the printer's
          // open block now, before anyone else can get at the link.
          if ((e?.code === 'ABORTED' || job.status === 'cancelled') && io.connected) {
            this._orphanJournal(job.id);
            try { await this._recover(io); } catch { /* next connect/job retries */ }
          }
          throw e;
        }
      });
      if (job.status === 'done') {
        this._dropCaches(job);
        this._emitJob(job);
        this._emitChange(true);
      }
      return 'next';
    } catch (e) {
      return this._handleRunError(job, e);
    } finally {
      this._active = null;
    }
  }

  _handleRunError(job, e) {
    if (job.status === 'cancelled' || e?.code === 'ABORTED') return 'next';
    if (e?.code === 'DISCONNECTED') {
      job.status = 'paused';
      job.updatedAt = Date.now();
      this._persist(job);
      this._emitJob(job);
      this._emitChange(true);
      return 'paused';
    }
    job.attempts++;
    job.error = e?.message || String(e);
    if (job.attempts >= this.maxAttempts) { this._fail(job, job.error); return 'next'; }
    job.status = 'queued';
    job.updatedAt = Date.now();
    this._persist(job);
    this._emitJob(job);
    this._emitChange(true);
    return 'retry';
  }

  _fail(job, msg) {
    job.status = 'failed';
    job.error = msg;
    job.finishedAt = job.updatedAt = Date.now();
    this._orphanJournal(job.id);
    this._persist(job);
    this._dropCaches(job);
    this._emitJob(job);
    this._emitChange(true);
  }

  // Send one message with byte-level journaling.
  async _send(io, job, plan, kind, bytes, from = null, count = null) {
    if (!bytes.length) return;
    const j = { jobId: job.id, kind, from, count, total: bytes.length, sent: 0 };
    // Unacknowledged writes can over-count `sent`; recovery then assumes fewer
    // rows arrived (see rowsDone in _recover).
    if (this.transport.withResponse === false) j.unacked = true;
    this._setJournal(j);
    let lastPersist = Date.now();
    try {
      await io.write(bytes, {
        signal: this._active?.ctl.signal,
        onProgress: (sent) => {
          j.sent = sent;
          this._setJournal(j);
          if (kind === 'stripe') {
            const rows = clamp(Math.floor((sent - plan.headerLength) / job.rowBytes), 0, count);
            job.progress = (from + rows) / job.height;
            job.updatedAt = Date.now();
            if (job.updatedAt - lastPersist >= this.persistEveryMs) { lastPersist = job.updatedAt; this._persist(job); }
            this._emitChange();
          }
        },
      });
    } catch (e) {
      if (Number.isFinite(e?.sentBytes)) j.sent = Math.max(j.sent, Math.min(j.total, e.sentBytes));
      this._setJournal(j);
      throw e;
    }
  }

  async _writeTracked(io, j, bytes) {
    if (!bytes.length) return;
    const base = j.sent;
    const opts = { onProgress: (s) => { j.sent = base + s; this._setJournal(j); } };
    if (this.recoveryWithResponse) opts.withResponse = true;
    try {
      await io.write(bytes, opts);
    } catch (e) {
      if (Number.isFinite(e?.sentBytes)) j.sent = Math.max(j.sent, base + e.sentBytes);
      this._setJournal(j);
      throw e;
    }
  }

  // Bring the printer's parser back to a known-idle state and fix up the
  // interrupted job's ackedRow according to the strategy. Idempotent and
  // itself resumable (the journal advances as recovery bytes are acked).
  // Job whose ink is already on the paper and not finished (if any).
  _partialJob() {
    const j = this._journal;
    return this._jobs.find((job) => ACTIVE.has(job.status) && job.startedAt
      && (job.ackedRow > 0 || (j && !j.orphan && j.jobId === job.id && j.kind === 'stripe'))) || null;
  }

  _assessLink(job) {
    let unreachableMs = this.transport.lastReconnect?.unreachableMs;
    let source = 'transport';
    if (unreachableMs == null) { // no outage seen by this page (reload / late queue)
      const since = this._journal?.at ?? job?.updatedAt ?? null;
      unreachableMs = since != null ? Math.max(0, Date.now() - since) : null;
      source = since != null ? 'journal' : 'unknown';
    }
    let reboot = unreachableMs != null && unreachableMs >= this.rebootAfterMs;
    if (this.detectReboot) {
      try {
        const o = this.detectReboot({ unreachableMs, source, jobId: job?.id ?? null });
        if (typeof o === 'boolean') reboot = o;
      } catch (e) { console.warn('[queue] detectReboot threw', e); }
    }
    return { kind: reboot ? 'reboot' : 'linkDrop', unreachableMs };
  }

  // Runs on every (re)connect (transport ready hook), before anything else can
  // reach the printer. Decides reboot vs link drop for a partially printed job.
  async _onReconnect(io) {
    this._reconnectCheckPending = false;
    const job = this._partialJob();
    if (!job && !this._journal) return;
    const link = this._assessLink(job);
    this._linkInfo = link;
    // An interrupted block with no job left to finish (cancelled), after the
    // printer restarted or a long gap: the printer's parser is idle again, so
    // the closing zeros are pointless. Seen on iPhone: 2.3 KB of stale zeros
    // on every connect knocked the printer off the link each time.
    if (this._journal && (!job || this._journal.orphan) && link.kind === 'reboot') {
      this._clearJournal();
      this._emitRecovery({ jobId: job?.id ?? null, strategy: 'none', action: 'discard-stale' });
      if (!job) return;
    }
    // A recovery that keeps killing the link must not block every connection.
    // (Only with no job to finish: with a live job the bytes matter, and the
    // reboot rule above covers a printer that restarted.)
    if (!job && (this._recoverFails || 0) >= 2 && this._journal) {
      this._clearJournal();
      this._recoverFails = 0;
      this._emitRecovery({ jobId: null, strategy: 'none', action: 'gave-up' });
      return;
    }
    try {
      if (job && link.kind === 'reboot' && this._onReboot === 'reprint') {
        await this._rebootReprint(io, job, link);
        return;
      }
      if (job && !this._journal) this._emitRecovery({ jobId: job.id, strategy: 'none', action: 'resume' });
      await this._recover(io);
      this._recoverFails = 0;
    } catch (e) {
      this._recoverFails = (this._recoverFails || 0) + 1;
      throw e;
    } finally {
      this._linkInfo = null;
    }
  }

  async _rebootReprint(io, job, link) {
    const plan = await this._planFor(job);
    // 1. Close any open block (a reboot almost surely reset the parser; the
    //    zeros are harmless NULs then, and correct if it somehow didn't).
    const j = this._journal;
    if (j) {
      // A reboot reset the parser: nothing is open, so skip the zeros.
      this._clearJournal();
    }
    // 2. Mark the job for a fresh start *before* feeding, so a drop during the
    //    feed doesn't trigger a second reprint decision.
    if (!job.reprinted || job.ackedRow > 0) {
      job.ackedRow = 0;
      job.progress = 0;
      job.ejectFirst = false;
      job.reprinted = true;
      job.attempts++;
      job.updatedAt = Date.now();
      await this._persist(job);
    }
    // 3. Preamble + feed so the damaged partial slip clears the tear bar.
    //    Journaled as an orphan message: if interrupted it is zero-closed.
    const dots = this.rebootFeedDots ?? (job.feedDots || 200);
    const bytes = new Uint8Array([...plan.preamble, ...buildFeed(dots)]);
    const fj = { jobId: job.id, kind: 'eject', from: null, count: null, total: bytes.length, sent: 0, orphan: true };
    this._setJournal(fj);
    await this._writeTracked(io, fj, bytes);
    this._clearJournal();
    this._emitRecovery({ jobId: job.id, strategy: 'reprint', action: 'reprint', feedDots: dots });
    this._emitJob(job);
    this._emitChange(true);
  }

  // K zeros to close the block + slack for an over-counted `sent`. Once a
  // recovery has started (j.strategy / j.zeroClose set) j.sent may run past
  // j.total (slack is tracked too), so K is clamped at 0 and slack re-sent.
  _closingZeros(j) {
    return new Uint8Array(Math.max(0, j.total - j.sent) + Math.max(0, this.fillSlackBytes | 0));
  }

  async _recover(io) {
    const j = this._journal;
    if (!j) return;
    const K = j.total - j.sent;
    const job = this._find(j.jobId);
    const live = !!job && !j.orphan && ACTIVE.has(job.status);

    if (K <= 0 && !j.strategy && !j.zeroClose) { // fully delivered; only bookkeeping was lost
      if (live && j.kind === 'stripe') job.ackedRow = Math.max(job.ackedRow, j.from + j.count);
      if (live && j.kind === 'post' && !job.ejectFirst) {
        job.status = 'done'; job.progress = 1; job.finishedAt = Date.now();
        this._emitJob(job);
      }
      if (live) await this._persist(job);
      this._clearJournal();
      return;
    }

    if (!live || j.kind !== 'stripe') {
      if (!j.zeroClose) { j.zeroClose = true; this._setJournal(j); }
      await this._writeTracked(io, j, this._closingZeros(j));
      this._clearJournal();
      this._emitRecovery({ jobId: j.jobId, strategy: 'zero-close', message: j.kind, missingBytes: K });
      return;
    }

    const plan = await this._planFor(job);
    if (!j.strategy) { j.strategy = this._recovery; j.dataSent = j.sent; this._setJournal(j); }
    let strategy = j.strategy;
    // Rows certainly delivered. If the interrupted write was without response,
    // `sent` may over-count by up to fillSlackBytes (same bound the slack
    // assumes), so back off by that much: re-sending a few rows is better than
    // silently skipping rows the printer never got.
    const margin = j.unacked ? Math.max(0, this.fillSlackBytes | 0) : 0;
    const rowsDone = clamp(Math.floor((j.dataSent - margin - plan.headerLength) / job.rowBytes), 0, j.count);
    let stripe = null;
    if (strategy === 'fill' || strategy === 'probe') {
      stripe = plan.encodeStripe(j.from, j.count);
      if (stripe.length !== j.total) { // plan changed shape since the drop — can't fill exactly
        strategy = j.strategy = 'restartStripe';
        this._setJournal(j);
      }
    }
    const info = { jobId: job.id, strategy, message: 'stripe', missingBytes: K, fromRow: j.from, rowsDone };

    if (strategy === 'probe') {
      if (!plan.probe) {
        strategy = 'fill';
      } else if (!j.probed) {
        let reply;
        try {
          reply = await io.ask(plan.probe, this.probeTimeoutMs);
        } catch (e) {
          // Probe bytes may or may not have reached the parser: only zeros are
          // safe in both worlds now.
          if ((e?.sentBytes ?? 0) > 0) { j.strategy = 'restartStripe'; j.probed = true; this._setJournal(j); }
          throw e;
        }
        j.probed = true;
        if (reply.length) { // world B: parser idle → plain resume from the first undelivered row
          info.parserIdle = true;
          job.ackedRow = j.from + rowsDone;
          return this._finishRecovery(job, info);
        }
        j.sent = Math.min(j.total, j.sent + plan.probe.length); // world A: 4 bytes eaten as raster
        info.parserIdle = false;
        this._setJournal(j);
      }
      strategy = 'fill';
    }

    if (strategy === 'fill') {
      if (j.sent < j.total) await this._writeTracked(io, j, stripe.subarray(j.sent));
      if (this.fillSlackBytes > 0) await this._writeTracked(io, j, new Uint8Array(this.fillSlackBytes));
      job.ackedRow = j.from + j.count;
    } else if (strategy === 'restartStripe') {
      await this._writeTracked(io, j, this._closingZeros(j));
      job.ackedRow = j.from + rowsDone;
    } else { // restartJob
      await this._writeTracked(io, j, this._closingZeros(j));
      job.ackedRow = 0;
      job.ejectFirst = true;
    }
    return this._finishRecovery(job, info);
  }

  async _finishRecovery(job, info) {
    job.progress = job.ackedRow / job.height;
    job.updatedAt = Date.now();
    await this._persist(job);
    this._clearJournal();
    this._emitRecovery(info);
    this._emitChange(true);
  }

  // ------------------------------------------------------------------ stale
  _sweepStale() {
    const now = Date.now();
    const pausedMs = this.pausedStaleMs ?? this.staleMs;
    let changed = false;
    for (const job of this._jobs) {
      if (this._active?.job === job || !ACTIVE.has(job.status)) continue;
      const neverStarted = !job.startedAt;
      if (neverStarted && this.staleMs > 0 && now - job.queuedAt > this.staleMs) {
        this._fail(job, 'stale: not printed in time — re-send it explicitly');
        changed = true;
      } else if (!neverStarted && pausedMs > 0 && now - job.updatedAt > pausedMs) {
        this._fail(job, 'stale: link was down too long — re-send it explicitly');
        changed = true;
      }
    }
    return changed;
  }

  // ------------------------------------------------------------------ helpers
  _find(id) { return this._jobs.find((j) => j.id === id) || null; }

  async _planFor(job) {
    let plan = this._plans.get(job.id);
    if (plan) return plan;
    let raster = this._rasters.get(job.id);
    if (!raster) {
      raster = await this.store.getRaster(job.id);
      if (!raster) throw new Error('raster missing from store');
      this._rasters.set(job.id, raster);
    }
    plan = await this.getPlanFor({ ...job, raster });
    if (plan.headerLength == null) plan.headerLength = 0;
    this._plans.set(job.id, plan);
    return plan;
  }

  _dropCaches(job) {
    this._plans.delete(job.id);
    this._rasters.delete(job.id); // stays in the store for reprint()
  }

  _setJournal(j) {
    j.at = Date.now();
    this._journal = j;
    try { this.store.journalSet(j); } catch { /* ignore */ }
  }

  _clearJournal() {
    this._journal = null;
    try { this.store.journalClear(); } catch { /* ignore */ }
  }

  _orphanJournal(jobId) {
    if (this._journal && this._journal.jobId === jobId && !this._journal.orphan) {
      this._journal.orphan = true;
      this._setJournal(this._journal);
    }
  }

  async _persist(job) {
    try { await this.store.putJob({ ...job }); } catch (e) { console.warn('[queue] persist failed', e); }
  }

  _snap(j) {
    return {
      id: j.id,
      label: j.label,
      status: j.status,
      progress: j.status === 'done' ? 1 : (j.progress ?? j.ackedRow / j.height),
      createdAt: j.createdAt,
      queuedAt: j.queuedAt,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
      meta: j.meta,
      type: j.type,
      height: j.height,
      ackedRow: j.ackedRow,
      attempts: j.attempts,
      reprinted: !!j.reprinted,
      ...(j.error ? { error: j.error } : {}),
    };
  }

  _emitJob(job) { this.dispatchEvent(new CustomEvent('job', { detail: { job: this._snap(job) } })); }

  // detail: { kind: 'linkDrop'|'reboot'|undefined (no reconnect involved),
  //          unreachableMs, jobId, strategy, message?, action?, ... }
  _emitRecovery(info) {
    const detail = { ...(this._linkInfo || {}), ...info };
    this.dispatchEvent(new CustomEvent('recovery', { detail }));
  }

  _emitChange(immediate = false) {
    const fire = () => {
      this._chTimer = null;
      this._lastChange = Date.now();
      this.dispatchEvent(new CustomEvent('change', { detail: { jobs: this.jobs } }));
    };
    if (immediate) { clearTimeout(this._chTimer); fire(); return; }
    if (this._chTimer) return;
    const wait = Math.max(0, this.changeThrottleMs - (Date.now() - this._lastChange));
    this._chTimer = setTimeout(fire, wait);
  }
}
