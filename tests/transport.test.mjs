import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BleTransport, WebBluetoothTransport, LAST_DEVICE_KEY } from '../src/transport/webBluetooth.js';
import { FakeDevice, FakePrinter, fakeBluetooth, fakeStorage, waitFor, FAST_TUNING } from './helpers/fakeBle.mjs';

function setup({ devices, storage = fakeStorage() } = {}) {
  devices ||= [new FakeDevice()];
  const t = new BleTransport({ bluetooth: fakeBluetooth(devices), storage, document: null });
  t.setTuning(FAST_TUNING);
  const states = [];
  t.addEventListener('state', (e) => states.push(e.detail.state));
  return { t, dev: devices[0], devices, storage, states };
}

test('legacy alias and unsupported state', () => {
  assert.equal(WebBluetoothTransport, BleTransport);
  const t = new BleTransport({ bluetooth: null, storage: null, document: null });
  assert.equal(t.state, 'unsupported');
  assert.equal(t.connected, false);
});

test('connect → connected, remembers device id, write delivers all bytes', async () => {
  const { t, dev, storage, states } = setup();
  await t.requestDevice({});
  await t.connect();
  assert.equal(t.state, 'connected');
  assert.ok(t.connected);
  assert.equal(t.path, 'uart');
  assert.equal(storage.getItem(LAST_DEVICE_KEY), dev.id);
  assert.deepEqual(states.slice(0, 2), ['connecting', 'connected']);
  const data = Uint8Array.from({ length: 103 }, (_, i) => i);
  const prog = [];
  await t.write(data, { onProgress: (s, n) => prog.push([s, n]) });
  assert.deepEqual(Buffer.concat(dev.writeLog), Buffer.from(data));
  assert.ok(dev.writeLog.every((c) => c.length <= 20));
  assert.deepEqual(prog.at(-1), [103, 103]);
  t.dispose();
});

test('drop mid-write rejects DISCONNECTED with exact sentBytes, then auto-reconnects', async () => {
  const { t, dev } = setup();
  await t.requestDevice({});
  await t.connect();
  dev.dropAt = [65]; // chunk 61..80 would cross 65 → not delivered
  const err = await t.write(new Uint8Array(200)).catch((e) => e);
  assert.equal(err.code, 'DISCONNECTED');
  assert.equal(err.sentBytes, 60);
  assert.equal(dev.printer.received, 60);
  await waitFor(() => t.connected, { what: 'reconnect' });
  assert.equal(dev.connectCount, 2);
  // gattserverdisconnected listener never stacks
  assert.equal(dev.listenerCount('gattserverdisconnected'), 1);
  t.dispose();
});

test('keeps retrying forever while the printer is off; user disconnect() disarms', async () => {
  const { t, dev } = setup();
  await t.requestDevice({});
  await t.connect();
  dev.available = false;
  dev._drop();
  await waitFor(() => dev.connectCount >= 6, { what: 'several retries' });
  assert.equal(t.state, 'reconnecting');
  dev.available = true;
  await waitFor(() => t.connected, { what: 'reconnected once printer is back' });
  await t.disconnect();
  assert.equal(t.state, 'idle');
  dev.gatt.connected = false; // nothing should try again now
  const n = dev.connectCount;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(dev.connectCount, n);
  t.dispose();
});

test('hung gatt.connect() times out and is retried', async () => {
  const { t, dev } = setup();
  await t.requestDevice({});
  dev.hangConnects = 1;
  await t.connect();
  assert.ok(t.connected);
  assert.equal(dev.connectCount, 2);
  t.dispose();
});

test('restore() prefers the remembered device id over known[0]', async () => {
  const a = new FakeDevice({ id: 'A', name: 'PeriPage_A' });
  const b = new FakeDevice({ id: 'B', name: 'PeriPage_B' });
  const { t } = setup({ devices: [a, b], storage: fakeStorage({ [LAST_DEVICE_KEY]: 'B' }) });
  assert.equal(await t.restore(), true);
  assert.equal(t.device, b);
  // restoring repeatedly never stacks listeners
  await t.restore(); await t.restore();
  assert.equal(b.listenerCount('gattserverdisconnected'), 1);
  assert.equal(a.listenerCount('gattserverdisconnected'), 0);
  t.dispose();
});

test('restore() with no remembered id picks a unique name match', async () => {
  const a = new FakeDevice({ id: 'A', name: 'Headphones' });
  const b = new FakeDevice({ id: 'B', name: 'T02' });
  const { t } = setup({ devices: [a, b] });
  assert.equal(await t.restore(), true);
  assert.equal(t.device, b);
  t.dispose();
});

test('ask() and write() never interleave (single-flight mutex)', async () => {
  const { t, dev } = setup();
  await t.requestDevice({});
  await t.connect();
  t.setTuning({ writeDelay: 1 });
  const big = new Uint8Array(400).fill(0x00);
  const w = t.write(big);
  const a = t.ask(Uint8Array.of(0x10, 0xff, 0x50, 0xf1), 300);
  const [, reply] = await Promise.all([w, a]);
  assert.deepEqual([...reply], [0x00, 77]);
  const flat = Buffer.concat(dev.writeLog);
  assert.equal(flat.length, 404);
  assert.ok(flat.subarray(0, 400).every((b) => b === 0), 'write bytes contiguous');
  assert.equal(flat.subarray(400).toString('hex'), '10ff50f1');
  t.dispose();
});

test('keep-alive: repeated probe failures force a reconnect', async () => {
  const { t, dev } = setup();
  await t.requestDevice({});
  await t.connect();
  t.probeRetryMs = 10;
  let calls = 0;
  t.setKeepAlive({ intervalMs: 10, maxFailures: 2, timeoutMs: 50, probe: async () => { calls++; throw new Error('no reply'); } });
  const disc = new Promise((r) => t.addEventListener('disconnected', (e) => r(e.detail.reason), { once: true }));
  // drive ticks by hand instead of waiting for the 1 s interval
  for (let i = 0; i < 2; i++) {
    t._lastProbeAt = 0; t._lastIoAt = 0;
    t._keepAliveTick();
    await waitFor(() => !t._probing);
  }
  assert.equal(await disc, 'keepalive');
  assert.ok(calls >= 2);
  await waitFor(() => t.connected, { what: 'reconnect after stale' });
  assert.equal(dev.connectCount, 2);
  t.dispose();
});

test('keep-alive query emits the reply (battery)', async () => {
  const { t } = setup();
  await t.requestDevice({});
  await t.connect();
  t.setKeepAlive({ intervalMs: 1, query: Uint8Array.of(0x10, 0xff, 0x50, 0xf1) });
  const got = new Promise((r) => t.addEventListener('keepalive', (e) => r(e.detail.reply), { once: true }));
  t._lastProbeAt = 0; t._lastIoAt = 0;
  t._keepAliveTick();
  assert.deepEqual([...(await got)], [0, 77]);
  t.dispose();
});

test('write honours AbortSignal with sentBytes', async () => {
  const { t } = setup();
  await t.requestDevice({});
  await t.connect();
  const ctl = new AbortController();
  const p = t.write(new Uint8Array(1000), { signal: ctl.signal, onProgress: (s) => { if (s >= 100) ctl.abort(); } });
  const e = await p.catch((x) => x);
  assert.equal(e.code, 'ABORTED');
  assert.equal(e.sentBytes, 100);
  t.dispose();
});

test('ready hook runs before "connected" with the lock held', async () => {
  const { t, dev } = setup();
  await t.requestDevice({});
  const order = [];
  t.setReadyHook(async (io) => { order.push('hook'); await io.write(Uint8Array.of(1, 2, 3)); });
  t.addEventListener('connected', () => order.push('connected'));
  await t.connect();
  assert.deepEqual(order, ['hook', 'connected']);
  assert.equal(dev.printer.received, 3);
  t.dispose();
});

test('printer parser keeps or resets state per FakePrinter option (sanity)', () => {
  const p = new FakePrinter({ keepStateOnDrop: false });
  p.write(Uint8Array.of(0x1d, 0x76, 0x30, 0x00, 1, 0, 2, 0, 0xff));
  p.linkDropped();
  p.write(Uint8Array.of(0x00));
  assert.equal(p.rows.length, 1); // first row only; second never completes
});

test('MTU fallback works for write-WITHOUT-response, is sticky and never loops', async () => {
  const { t, dev } = setup();
  await t.requestDevice({});
  await t.connect();
  dev.maxPayload = 20; // real A6+: OS MTU 136, but >20 B → "Invalid Attribute Value Length"
  t.setTuning({ withResponse: false, chunkSize: 180 });
  const data = Uint8Array.from({ length: 777 }, (_, i) => i & 0xff);
  await t.write(data);
  assert.deepEqual(Buffer.concat(dev.writeLog), Buffer.from(data));
  assert.equal(dev.lengthErrors, 1);
  assert.equal(t.maxChunk, 20);
  assert.ok(dev.methodLog.every((m) => m === 'nrsp'));
  t.setTuning({ chunkSize: 180 }); // a preset re-applies the big chunk size…
  await t.write(data);
  assert.equal(dev.lengthErrors, 1); // …but the learned cap holds: no new errors
  // a length error at <=20 bytes goes through the bounded retry, then rejects
  dev.maxPayload = 5;
  const e = await t.write(new Uint8Array(40)).catch((x) => x);
  assert.match(e.message, /Invalid Attribute Value Length/);
  assert.equal(dev.lengthErrors, 6); // 5 attempts + the one above, no loop
  t.dispose();
});

test('per-write withResponse override', async () => {
  const { t, dev } = setup();
  await t.requestDevice({});
  await t.connect();
  t.setTuning({ withResponse: false });
  await t.write(new Uint8Array(30));
  await t.write(new Uint8Array(30), { withResponse: true });
  assert.deepEqual(dev.methodLog, ['nrsp', 'nrsp', 'rsp', 'rsp']);
  t.dispose();
});

test('lastReconnect.unreachableMs measures the outage (printer off vs quick drop)', async () => {
  const { t, dev } = setup();
  await t.requestDevice({});
  await t.connect();
  assert.equal(t.lastReconnect.unreachableMs, null); // first connect: no outage
  const detail = () => new Promise((r) => t.addEventListener('connected', (e) => r(e.detail), { once: true }));
  let next = detail();
  dev._drop();
  assert.ok((await next).unreachableMs < 100, 'quick drop');
  next = detail();
  dev.available = false;
  dev._drop();
  setTimeout(() => { dev.available = true; }, 200);
  const d = await next;
  assert.ok(d.unreachableMs >= 150, `outage measured: ${d.unreachableMs}`);
  assert.equal(t.lastReconnect.unreachableMs, d.unreachableMs);
  t.dispose();
});

test('short UUID strings (Bluefy) still match: native path picks FF02', async () => {
  const { t, dev } = setup({ devices: [new FakeDevice({ bluefyStyle: true })] });
  t.setTuning({ writePath: 'native' });
  await t.requestDevice({});
  await t.connect();
  assert.equal(t.path, 'native');
  assert.equal(String(t.writeChar.uuid), 'ff02');
  t.dispose();
  const s2 = setup({ devices: [new FakeDevice({ bluefyStyle: true })] });
  await s2.t.requestDevice({});
  await s2.t.connect();
  assert.equal(s2.t.path, 'uart'); // auto keeps UART first
  s2.t.dispose();
});
