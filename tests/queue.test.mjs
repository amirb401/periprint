import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { BleTransport } from '../src/transport/webBluetooth.js';
import { PrintQueue, RECOVERY_STRATEGIES, RECOVERY_STRATEGY_INFO } from '../src/core/printQueue.js';
import { MemoryStore, createStore } from '../src/core/store.js';
import { startKeepAlive, stopKeepAlive, keepAliveStatus } from '../src/core/keepAlive.js';
import { buildJobPlan } from '../src/protocol.js';
import { FakeDevice, FakePrinter, fakeBluetooth, fakeStorage, waitFor, FAST_TUNING, makeRaster } from './helpers/fakeBle.mjs';

const RB = 8;          // bytes per row (small rows keep tests fast; framing is identical)
const H = 100;         // rows
const SR = 16;         // stripe rows → 7 stripes of 24 + 128 bytes

// Dispose every rig after each test even if it failed, so a stuck reconnect
// loop can never keep the test process alive.
const live = [];
afterEach(() => { for (const x of live.splice(0)) x.dispose(); });

async function rig({ keepState = true, recovery = 'fill', store = new MemoryStore(), dev, connect = true, queueOpts = {} } = {}) {
  dev ||= new FakeDevice({ printer: new FakePrinter({ keepStateOnDrop: keepState }) });
  const t = new BleTransport({ bluetooth: fakeBluetooth([dev]), storage: fakeStorage(), document: null });
  t.setTuning(FAST_TUNING);
  const q = new PrintQueue({ transport: t, store, recovery, stripeRows: SR, retryDelayMs: 1, probeTimeoutMs: 60, ...queueOpts });
  live.push(q, t);
  await q.init();
  await t.requestDevice({});
  if (connect) await t.connect();
  const recoveries = [];
  q.addEventListener('recovery', (e) => recoveries.push(e.detail));
  return { t, q, dev, store, printer: dev.printer, recoveries };
}

const statusOf = (q, id) => q.jobs.find((j) => j.id === id)?.status;
const waitStatus = (q, id, status, timeout = 6000) =>
  waitFor(() => statusOf(q, id) === status, { timeout, what: `job ${status} (is ${statusOf(q, id)})` });
const enqueue = (q, raster, extra = {}) => q.enqueue({ label: 't', raster, rowBytes: RB, height: H, type: 'peripage', feedDots: 60, ...extra });
const done = (...xs) => xs.forEach((x) => x?.dispose?.());

function lcg(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32); }
function dropOffsets(seed, n, max) {
  const r = lcg(seed);
  return Array.from({ length: n }, () => 1 + Math.floor(r() * max)).sort((a, b) => a - b)
    .filter((v, i, a) => i === 0 || v - a[i - 1] > 25); // each drop needs at least one fresh chunk in between
}
const totalBytes = (raster) => buildJobPlan('peripage', raster, RB, H, { stripeRows: SR }).toBytes().length;

// Is `needle` (rows) a subsequence of `hay` (rows)?
function rowsSubsequence(hay, needle) {
  let i = 0;
  for (const row of hay) {
    if (i < needle.length && Buffer.compare(Buffer.from(row), Buffer.from(needle[i])) === 0) i++;
  }
  return i === needle.length;
}
const rowsOf = (raster) => Array.from({ length: H }, (_, y) => raster.subarray(y * RB, (y + 1) * RB));

test('happy path: job prints byte-perfect, events fire, status done', async () => {
  const { t, q, printer } = await rig();
  const raster = makeRaster(RB, H, 1);
  const statuses = [];
  q.addEventListener('job', (e) => statuses.push(e.detail.job.status));
  const job = await enqueue(q, raster, { meta: { from: 'test' } });
  await waitStatus(q, job.id, 'done');
  assert.deepEqual(printer.rasterBytes(), raster);
  assert.equal(printer.garbage.length, 0);
  assert.equal(printer.feedDots, 60);
  assert.deepEqual(statuses, ['queued', 'sending', 'done']);
  const snap = q.jobs[0];
  assert.equal(snap.progress, 1);
  assert.deepEqual(snap.meta, { from: 'test' });
  done(q, t);
});

test('fill strategy: random link drops anywhere → completes, printer reconstructs the full raster', async () => {
  for (let seed = 1; seed <= 12; seed++) {
    const raster = makeRaster(RB, H, seed);
    const { t, q, dev, printer, recoveries } = await rig({ recovery: 'fill' });
    dev.dropAt = dropOffsets(seed, 1 + (seed % 4), totalBytes(raster));
    const drops = dev.dropAt.length;
    const job = await enqueue(q, raster);
    await waitStatus(q, job.id, 'done');
    assert.deepEqual(printer.rasterBytes(), raster, `seed ${seed}`);
    assert.equal(printer.garbage.length, 0, `seed ${seed} garbage`);
    assert.ok(printer.feedDots >= 60);
    assert.equal(dev.disconnectCount, drops, `seed ${seed} drops`);
    assert.ok(recoveries.length <= drops);
    done(q, t);
  }
});

test('restartStripe, parser RESET on reconnect → byte-perfect', async () => {
  for (let seed = 1; seed <= 8; seed++) {
    const raster = makeRaster(RB, H, seed);
    const { t, q, dev, printer } = await rig({ recovery: 'restartStripe', keepState: false });
    dev.dropAt = dropOffsets(seed * 7, 3, totalBytes(raster));
    const job = await enqueue(q, raster);
    await waitStatus(q, job.id, 'done');
    assert.deepEqual(printer.rasterBytes(), raster, `seed ${seed}`);
    assert.equal(printer.garbage.length, 0);
    done(q, t);
  }
});

test('restartStripe, parser KEPT state → nothing lost (gap rows only), never garbage', async () => {
  for (let seed = 1; seed <= 8; seed++) {
    const raster = makeRaster(RB, H, seed);
    const { t, q, dev, printer } = await rig({ recovery: 'restartStripe', keepState: true });
    dev.dropAt = dropOffsets(seed * 13, 3, totalBytes(raster));
    const job = await enqueue(q, raster);
    await waitStatus(q, job.id, 'done');
    assert.ok(rowsSubsequence(printer.rows, rowsOf(raster)), `seed ${seed}: every row printed in order`);
    assert.equal(printer.garbage.length, 0);
    done(q, t);
  }
});

test('fill with parser RESET (the risk case) is detectably wrong — documents the trade-off', async () => {
  let bad = 0;
  for (let seed = 1; seed <= 6; seed++) {
    const raster = makeRaster(RB, H, seed);
    const { t, q, dev, printer } = await rig({ recovery: 'fill', keepState: false });
    // drop in the middle of stripe 2's row data
    dev.dropAt = [21 + 2 * (24 + SR * RB) + 24 + 40 + seed * 3];
    const job = await enqueue(q, raster);
    await waitStatus(q, job.id, 'done');
    const same = Buffer.compare(Buffer.from(printer.rasterBytes()), Buffer.from(raster)) === 0;
    if (!same || printer.garbage.length) bad++;
    done(q, t);
  }
  assert.equal(bad, 6);
});

test('probe strategy: exact in the reset world, ≤4 corrupted bytes per drop in the kept world', async () => {
  for (const keepState of [false, true]) {
    for (let seed = 1; seed <= 5; seed++) {
      const raster = makeRaster(RB, H, seed);
      const { t, q, dev, printer, recoveries } = await rig({ recovery: 'probe', keepState });
      dev.dropAt = [21 + (seed % 5) * (24 + SR * RB) + 24 + 50]; // mid-rows of some stripe
      const job = await enqueue(q, raster);
      await waitStatus(q, job.id, 'done');
      const got = printer.rasterBytes();
      assert.equal(recoveries[0]?.parserIdle, !keepState, `keep=${keepState} seed ${seed} detection`);
      if (!keepState) {
        assert.deepEqual(got, raster);
      } else {
        assert.equal(got.length, raster.length);
        let diff = 0;
        for (let i = 0; i < raster.length; i++) if (got[i] !== raster[i]) diff++;
        assert.ok(diff <= 4, `diff ${diff}`);
      }
      assert.equal(printer.garbage.length, 0);
      done(q, t);
    }
  }
});

test('restartJob: zero-closes the block, ejects the partial, then reprints everything', async () => {
  const raster = makeRaster(RB, H, 3);
  const { t, q, dev, printer } = await rig({ recovery: 'restartJob' });
  dev.dropAt = [500];
  const job = await enqueue(q, raster);
  await waitStatus(q, job.id, 'done');
  const tail = printer.rows.slice(-H);
  assert.deepEqual(Buffer.concat(tail.map((r) => Buffer.from(r))), Buffer.from(raster));
  assert.equal(printer.feedDots, 120); // eject + final feed
  assert.equal(printer.garbage.length, 0);
  done(q, t);
});

test('reload mid-stripe: new transport + queue on the same store resume exactly (fill)', async () => {
  const store = new MemoryStore();
  const raster = makeRaster(RB, H, 9);
  const dev = new FakeDevice({ printer: new FakePrinter({ keepStateOnDrop: true }) });
  const a = await rig({ store, dev });
  dev.dropAt = [21 + 152 + 87]; // 80 bytes into stripe 1
  dev.available = false; // stays down → page "reloads" while the job is paused mid-stripe
  const job = await enqueue(a.q, raster);
  await waitStatus(a.q, job.id, 'paused');
  const j = store.journalGet();
  assert.equal(j.kind, 'stripe');
  assert.ok(j.sent > 0 && j.sent < j.total);
  done(a.q, a.t); // page is gone

  dev.available = true;
  const b = await rig({ store, dev, connect: false });
  assert.equal(statusOf(b.q, job.id), 'paused');
  await b.t.connect();
  await waitStatus(b.q, job.id, 'done');
  assert.deepEqual(dev.printer.rasterBytes(), raster);
  assert.equal(dev.printer.garbage.length, 0);
  assert.equal(store.journalGet(), null);
  done(b.q, b.t);
});

test('jobs persisted as "sending" (page killed) come back paused and finish', async () => {
  const store = new MemoryStore();
  const raster = makeRaster(RB, H, 4);
  const now = Date.now();
  await store.putRaster('j1', raster);
  await store.putJob({ id: 'j1', label: 'x', status: 'sending', type: 'peripage', rowBytes: RB, height: H,
    concentration: 1, feedDots: 60, stripeRows: SR, meta: {}, createdAt: now, queuedAt: now, updatedAt: now,
    startedAt: now, finishedAt: null, ackedRow: 0, progress: 0, attempts: 0, error: null });
  const { t, q, printer } = await rig({ store });
  await waitStatus(q, 'j1', 'done');
  assert.deepEqual(printer.rasterBytes(), raster);
  done(q, t);
});

test('cancel mid-job closes the open raster block; the next job prints cleanly', async () => {
  const { t, q, dev, printer } = await rig();
  dev.writeLatency = 1;
  const r1 = makeRaster(RB, H, 21);
  const r2 = makeRaster(RB, H, 22);
  const j1 = await enqueue(q, r1);
  await waitFor(() => printer.received > 250, { what: 'some progress' });
  assert.equal(await q.cancel(j1.id), true);
  await waitStatus(q, j1.id, 'cancelled');
  await waitFor(() => !printer.img && printer.buf.length === 0, { what: 'parser idle' });
  const j2 = await enqueue(q, r2);
  await waitStatus(q, j2.id, 'done');
  const tail = printer.rows.slice(-H);
  assert.deepEqual(Buffer.concat(tail.map((r) => Buffer.from(r))), Buffer.from(r2));
  assert.equal(printer.garbage.length, 0);
  done(q, t);
});

test('cancel a queued job while disconnected → never prints', async () => {
  const { t, q, printer } = await rig({ connect: false });
  const j = await enqueue(q, makeRaster(RB, H, 2));
  assert.equal(statusOf(q, j.id), 'queued');
  await q.cancel(j.id);
  await t.connect();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(statusOf(q, j.id), 'cancelled');
  assert.equal(printer.received, 0);
  done(q, t);
});

test('stale: a never-started job older than staleMs fails instead of printing late; reprint works', async () => {
  const { t, q, printer } = await rig({ connect: false, queueOpts: { staleMs: 30 } });
  const raster = makeRaster(RB, H, 5);
  const j = await enqueue(q, raster);
  await new Promise((r) => setTimeout(r, 60));
  await t.connect();
  await waitStatus(q, j.id, 'failed');
  assert.match(q.jobs[0].error, /stale/);
  assert.equal(printer.received, 0);
  q.staleMs = 60_000;
  await q.reprint(j.id);
  await waitStatus(q, j.id, 'done');
  assert.deepEqual(printer.rasterBytes(), raster);
  assert.equal(await q.clearDone(), 1);
  assert.equal(q.jobs.length, 0);
  done(q, t);
});

test('no interleaving: battery asks hammered during a print never corrupt raster', async () => {
  const { t, q, dev, printer } = await rig();
  dev.writeLatency = 1;
  const raster = makeRaster(RB, H, 31);
  const job = await enqueue(q, raster);
  const replies = [];
  let stop = false;
  const hammer = (async () => {
    while (!stop) {
      replies.push(await t.ask(Uint8Array.of(0x10, 0xff, 0x50, 0xf1), 100).catch(() => null));
      await new Promise((r) => setTimeout(r, 3));
    }
  })();
  await waitStatus(q, job.id, 'done');
  stop = true;
  await hammer;
  assert.deepEqual(printer.rasterBytes(), raster);
  assert.equal(printer.garbage.length, 0);
  assert.ok(replies.filter((r) => r?.[1] === 77).length >= 1);
  done(q, t);
});

test('several queued jobs print in order across drops', async () => {
  const { t, q, dev, printer } = await rig();
  const rs = [makeRaster(RB, H, 41), makeRaster(RB, H, 42), makeRaster(RB, H, 43)];
  dev.dropAt = [400, 1500, 2600];
  const jobs = [];
  for (const r of rs) jobs.push(await enqueue(q, r));
  for (const j of jobs) await waitStatus(q, j.id, 'done');
  const all = Buffer.concat(rs.map((r) => Buffer.from(r)));
  assert.deepEqual(Buffer.from(printer.rasterBytes()), all);
  done(q, t);
});

test('a job whose plan cannot be built fails without blocking the queue', async () => {
  const { t, q, printer } = await rig();
  const bad = await q.enqueue({ raster: new Uint8Array(10), rowBytes: RB, height: 2, type: 'nope' });
  const good = await enqueue(q, makeRaster(RB, H, 6));
  await waitStatus(q, good.id, 'done');
  assert.equal(statusOf(q, bad.id), 'failed');
  assert.equal(printer.rows.length, H);
  done(q, t);
});

test('change events are throttled', async () => {
  const { t, q, dev } = await rig({ queueOpts: { changeThrottleMs: 50 } });
  dev.writeLatency = 1;
  let n = 0;
  q.addEventListener('change', () => n++);
  const job = await enqueue(q, makeRaster(RB, H, 7));
  await waitStatus(q, job.id, 'done');
  const chunks = dev.writeLog.length;
  assert.ok(n > 2 && n < chunks / 2, `change fired ${n}× for ${chunks} chunks`);
  done(q, t);
});

test('no-response writes OVER-count sentBytes: slack zeros keep restartStripe clean', async () => {
  for (const [slack, expectClean] of [[480, true], [0, false]]) {
    let clean = 0;
    for (let seed = 1; seed <= 2; seed++) {
      const raster = makeRaster(RB, H, seed);
      const { t, q, dev, printer } = await rig({ recovery: 'restartStripe', keepState: true, queueOpts: { fillSlackBytes: slack } });
      t.setTuning({ withResponse: false });
      dev.wwrBacklog = 3; // up to 3 "resolved" chunks may be lost on a drop
      dev.dropAt = [21 + seed * (24 + SR * RB) + 24 + 40];
      const job = await enqueue(q, raster);
      await waitStatus(q, job.id, 'done');
      await waitFor(() => !dev._pending.length && !dev._pumping, { what: 'OS queue flushed' });
      if (printer.garbage.length === 0 && rowsSubsequence(printer.rows, rowsOf(raster))) clean++;
      if (slack) assert.ok(dev.methodLog.includes('rsp'), 'recovery writes were acknowledged');
      done(q, t);
      live.length = 0;
    }
    if (expectClean) assert.equal(clean, 2, 'with slack every run is clean');
    else assert.ok(clean < 2, 'without slack the over-count corrupts output (proves the test bites)');
  }
});

test('fill + slack survives no-response over-count too', async () => {
  const raster = makeRaster(RB, H, 77);
  const { t, q, dev, printer } = await rig({ recovery: 'fill', keepState: true });
  t.setTuning({ withResponse: false });
  dev.wwrBacklog = 3;
  dev.dropAt = [21 + 2 * (24 + SR * RB) + 24 + 60];
  const job = await enqueue(q, raster);
  await waitStatus(q, job.id, 'done');
  await waitFor(() => !dev._pending.length && !dev._pumping, { what: 'OS queue flushed' });
  assert.equal(printer.garbage.length, 0);
  assert.ok(rowsSubsequence(printer.rows, rowsOf(raster).filter((_, y) => y < 32 || y >= 48)), 'rows outside the hit stripe intact');
  done(q, t);
});

test('retarget re-plans held jobs (ackedRow 0) for the detected printer type', async () => {
  const { t, q, printer } = await rig({ connect: false });
  const raster = makeRaster(RB, H, 8);
  const j = await q.enqueue({ raster, rowBytes: RB, height: H, type: 'phomemoT02' });
  const n = await q.retarget((job) => (job.type === 'peripage' ? null : { type: 'peripage', concentration: 2 }));
  assert.equal(n, 1);
  assert.equal(q.jobs[0].type, 'peripage');
  await t.connect();
  await waitStatus(q, j.id, 'done');
  assert.ok(printer.events.includes('reset') && printer.events.includes('conc:2'));
  assert.ok(!printer.events.includes('init'));
  assert.deepEqual(printer.rasterBytes(), raster);
  assert.equal(await q.retarget(() => ({ type: 'phomemoT02' })), 0); // done jobs are left alone
  done(q, t);
});

test('store: IndexedDB open that never settles falls back to memory with a reason', async () => {
  const hung = { open: () => ({}) }; // request whose callbacks never fire
  let reason = null;
  const s = createStore({ indexedDB: hung, storage: null, openTimeoutMs: 20, onFallback: (r) => { reason = r; } });
  assert.equal(s.kind, 'opening');
  await s.ready;
  assert.equal(s.kind, 'memory');
  assert.match(s.fallbackReason, /timed out/);
  assert.equal(reason, s.fallbackReason);
  await s.putJob({ id: 'a', x: 1 });
  assert.deepEqual(await s.listJobs(), [{ id: 'a', x: 1 }]);
  const none = createStore({ indexedDB: null, storage: null });
  await none.ready;
  assert.equal(none.kind, 'memory');
  assert.match(none.fallbackReason, /not available/);
});

test('keepAlive: stop() then immediate start() re-acquires the web lock', async () => {
  const requests = [];
  const locks = {
    request(name, cb) {
      requests.push(name);
      return new Promise((res) => setTimeout(() => Promise.resolve(cb()).then(res), 1));
    },
  };
  const had = Object.getOwnPropertyDescriptor(globalThis.navigator, 'locks');
  Object.defineProperty(globalThis.navigator, 'locks', { value: locks, configurable: true });
  try {
    startKeepAlive({ wakeLock: false });
    await waitFor(() => keepAliveStatus().webLock, { what: 'lock 1' });
    stopKeepAlive();
    assert.equal(keepAliveStatus().webLock, false);
    startKeepAlive({ wakeLock: false });
    assert.equal(requests.length, 2);
    await waitFor(() => keepAliveStatus().webLock, { what: 'lock 2' });
    await new Promise((r) => setTimeout(r, 10)); // old lock's .finally runs now
    assert.equal(keepAliveStatus().webLock, true, 'old release must not clobber the new lock');
    stopKeepAlive();
  } finally {
    if (had) Object.defineProperty(globalThis.navigator, 'locks', had);
    else delete globalThis.navigator.locks;
  }
});

test('RECOVERY_STRATEGIES: array of names + metadata; fill not recommended; default restartStripe', () => {
  assert.ok(RECOVERY_STRATEGIES.includes('fill') && RECOVERY_STRATEGIES.includes('restartStripe'));
  assert.equal(RECOVERY_STRATEGIES.length, 4);
  assert.equal(RECOVERY_STRATEGIES.fill.recommended, false);
  assert.match(RECOVERY_STRATEGIES.fill.note, /gap/);
  assert.equal(RECOVERY_STRATEGY_INFO.restartStripe.recommended, true);
  const q = new PrintQueue({ transport: new EventTarget() });
  assert.equal(q.recovery, 'restartStripe');
  assert.equal(q.onReboot, 'reprint');
  assert.throws(() => { q.onReboot = 'pray'; });
});

// Drop mid-job, keep the printer unreachable for `offMs` (optionally power-cycling it).
async function outage(dev, q, jobId, { offMs, reboot }) {
  dev.available = false;
  await waitStatus(q, jobId, 'paused');
  if (reboot) dev.printer.powerCycle();
  await new Promise((r) => setTimeout(r, offMs));
  dev.available = true;
}

test('printer reboot (long outage) → close block, eject partial slip, reprint from row 0', async () => {
  const raster = makeRaster(RB, H, 51);
  const { t, q, dev, printer, recoveries } = await rig({ recovery: 'restartStripe', queueOpts: { rebootAfterMs: 150 } });
  dev.dropAt = [21 + 3 * (24 + SR * RB) + 24 + 40];
  const job = await enqueue(q, raster);
  await outage(dev, q, job.id, { offMs: 250, reboot: true });
  await waitStatus(q, job.id, 'done');
  const r = recoveries.find((x) => x.kind === 'reboot');
  assert.ok(r, JSON.stringify(recoveries));
  assert.equal(r.action, 'reprint');
  assert.ok(r.unreachableMs >= 150);
  const snap = q.jobs[0];
  assert.equal(snap.reprinted, true);
  assert.equal(snap.attempts, 1);
  // after the boot: eject feed, then the whole job again, then its feed
  const boot = printer.events.lastIndexOf('boot');
  const after = printer.events.slice(boot);
  assert.ok(after.indexOf('feed:60') < after.indexOf('image:8x16'), after.join(' '));
  assert.deepEqual(Buffer.concat(printer.rows.slice(-H).map((x) => Buffer.from(x))), Buffer.from(raster));
  assert.equal(printer.feedDots, 120);
  assert.equal(printer.garbage.length, 0);
  done(q, t);
});

test('plain link drop (printer stayed on) → linkDrop, resumed in place, not reprinted', async () => {
  const raster = makeRaster(RB, H, 52);
  const { t, q, dev, printer, recoveries } = await rig({ recovery: 'restartStripe', queueOpts: { rebootAfterMs: 2000 } });
  dev.dropAt = [21 + 3 * (24 + SR * RB) + 24 + 40];
  const job = await enqueue(q, raster);
  await waitStatus(q, job.id, 'done');
  assert.equal(recoveries[0].kind, 'linkDrop');
  assert.ok(recoveries[0].unreachableMs < 2000);
  assert.equal(recoveries[0].strategy, 'restartStripe');
  assert.equal(q.jobs[0].reprinted, false);
  assert.ok(rowsSubsequence(printer.rows, rowsOf(raster)));
  assert.equal(printer.rows.length < 2 * H, true);
  assert.equal(printer.feedDots, 60);
  done(q, t);
});

test("onReboot 'resume' keeps the normal strategy even after a reboot", async () => {
  const raster = makeRaster(RB, H, 53);
  const { t, q, dev, printer, recoveries } = await rig({ recovery: 'restartStripe', keepState: false, queueOpts: { rebootAfterMs: 150, onReboot: 'resume' } });
  dev.dropAt = [21 + 2 * (24 + SR * RB) + 24 + 40];
  const job = await enqueue(q, raster);
  await outage(dev, q, job.id, { offMs: 250, reboot: true });
  await waitStatus(q, job.id, 'done');
  assert.equal(recoveries[0].kind, 'reboot');
  assert.equal(recoveries[0].strategy, 'restartStripe');
  assert.equal(q.jobs[0].reprinted, false);
  assert.deepEqual(printer.rasterBytes(), raster);
  done(q, t);
});

test('reboot between stripes (no open block) still reprints', async () => {
  const raster = makeRaster(RB, H, 54);
  const { t, q, dev, printer, recoveries } = await rig({ queueOpts: { rebootAfterMs: 150 } });
  dev.dropAt = [21 + 2 * (24 + SR * RB) + 5]; // inside stripe 2's reset → ackedRow 32
  const job = await enqueue(q, raster);
  await outage(dev, q, job.id, { offMs: 250, reboot: true });
  await waitStatus(q, job.id, 'done');
  assert.equal(recoveries.find((x) => x.kind === 'reboot')?.action, 'reprint');
  assert.deepEqual(Buffer.concat(printer.rows.slice(-H).map((x) => Buffer.from(x))), Buffer.from(raster));
  done(q, t);
});

test('reload during a long outage: reboot inferred from the journal age → reprint', async () => {
  const store = new MemoryStore();
  const raster = makeRaster(RB, H, 55);
  const dev = new FakeDevice({ printer: new FakePrinter({ keepStateOnDrop: true }) });
  const a = await rig({ store, dev, queueOpts: { rebootAfterMs: 150 } });
  dev.dropAt = [21 + 152 + 87];
  dev.available = false;
  const job = await enqueue(a.q, raster);
  await waitStatus(a.q, job.id, 'paused');
  done(a.q, a.t);
  dev.printer.powerCycle();
  await new Promise((r) => setTimeout(r, 250));
  dev.available = true;
  const b = await rig({ store, dev, connect: false, queueOpts: { rebootAfterMs: 150 } });
  await b.t.connect();
  await waitStatus(b.q, job.id, 'done');
  const r = b.recoveries.find((x) => x.kind === 'reboot');
  assert.equal(r?.action, 'reprint');
  assert.equal(b.q.jobs[0].reprinted, true);
  assert.deepEqual(Buffer.concat(dev.printer.rows.slice(-H).map((x) => Buffer.from(x))), Buffer.from(raster));
  done(b.q, b.t);
});

test('custom planner (app framing) is used by the queue: single block + end command on the wire', async () => {
  const getPlanFor = (job) => buildJobPlan('peripage', job.raster, job.rowBytes, job.height,
    { concentration: job.concentration, feedDots: job.feedDots, stripeRows: job.stripeRows, framing: 'app' });
  const { t, q, dev } = await rig({ queueOpts: { getPlanFor, fillSlackBytes: 0 } });
  const raster = makeRaster(RB, H, 3);
  const job = await enqueue(q, raster);
  await waitStatus(q, job.id, 'done');
  const wire = Buffer.concat(dev.writeLog.map((c) => Buffer.from(c)));
  const expected = Buffer.from(buildJobPlan('peripage', raster, RB, H, { framing: 'app', concentration: 1, feedDots: 60 }).toBytes());
  assert.ok(wire.includes(expected.subarray(0, 9)), 'starts with 10ff100001 10fffe01');
  assert.ok(wire.includes(Buffer.concat([Buffer.from([0x1d, 0x76, 0x30, 0x00, RB, 0, H, 0]), Buffer.from(raster)])), 'one GS v 0 block with the whole raster');
  assert.equal(wire.subarray(wire.length - 4).toString('hex'), '10fffe45');
  done(q, t);
});
