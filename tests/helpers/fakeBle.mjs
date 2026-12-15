// Test doubles: a byte-level model of the printer's command parser, and a fake
// navigator.bluetooth whose link can be dropped at arbitrary byte offsets.

// ---------------------------------------------------------------- printer
// Parses the PeriPage/ESC-POS subset we emit. Printed raster rows go to
// `rows` (Uint8Array each, in paper order); anything an idle parser can't
// interpret is recorded in `garbage` (on real hardware it could print text).
export class FakePrinter {
  constructor({ keepStateOnDrop = true, battery = 77 } = {}) {
    this.keepStateOnDrop = keepStateOnDrop;
    this.battery = battery;
    this.reset();
  }
  reset() {
    this.rows = [];
    this.garbage = [];
    this.events = [];
    this.feedDots = 0;
    this.received = 0;
    this.onReply = null;
    this._clearParser();
  }
  _clearParser() {
    this.buf = [];
    this.img = null; // { rowBytes, remaining, row: [] }
  }
  // BLE link dropped (the module is a UART bridge; MCU may or may not reset).
  linkDropped() { if (!this.keepStateOnDrop) this._clearParser(); }
  // Power cycle: parser definitely reset (paper slip-back isn't modelled).
  powerCycle() { this._clearParser(); this.events.push('boot'); }

  write(bytes) {
    for (const b of bytes) this._byte(b);
    this.received += bytes.length;
  }

  _byte(b) {
    if (this.img) {
      const im = this.img;
      im.row.push(b);
      im.remaining--;
      if (im.row.length === im.rowBytes) { this.rows.push(Uint8Array.from(im.row)); im.row = []; }
      if (im.remaining === 0) { this.img = null; this.events.push('image-end'); }
      return;
    }
    const buf = this.buf;
    buf.push(b);
    const need = (n) => buf.length >= n;
    const done = (ev) => { this.events.push(ev); this.buf = []; };
    if (buf[0] === 0x00 && buf.length === 1) { this.buf = []; return; } // NULs ignored when idle
    if (buf[0] === 0x10) {
      if (!need(2)) return;
      if (buf[1] !== 0xff) return this._junk();
      if (!need(4)) return;
      const op = (buf[2] << 8) | buf[3];
      if (op === 0xfe01) { if (need(16)) done('reset'); return; }
      if (op === 0x1000) { if (need(5)) done(`conc:${buf[4]}`); return; }
      if (buf[2] === 0x12) { if (need(5)) done(`power:${(buf[3] << 8) | buf[4]}`); return; }
      if (op === 0x50f1) { done('query:battery'); this._reply(Uint8Array.of(0x00, this.battery)); return; }
      done(`query:${op.toString(16)}`); this._reply(Uint8Array.of(0x41)); return;
    }
    if (buf[0] === 0x1b) {
      if (!need(2)) return;
      if (buf[1] === 0x40) { done('init'); return; }
      if (buf[1] === 0x4a) { if (need(3)) { this.feedDots += buf[2]; done(`feed:${buf[2]}`); } return; }
      return this._junk();
    }
    if (buf[0] === 0x1d) {
      if (!need(4)) return;
      if (buf[1] !== 0x76 || buf[2] !== 0x30) return this._junk();
      if (!need(8)) return;
      const rowBytes = buf[4] | (buf[5] << 8);
      const h = buf[6] | (buf[7] << 8);
      this.buf = [];
      this.events.push(`image:${rowBytes}x${h}`);
      if (rowBytes * h > 0) this.img = { rowBytes, remaining: rowBytes * h, row: [] };
      return;
    }
    this._junk();
  }
  _junk() { this.garbage.push(...this.buf); this.buf = []; }
  _reply(bytes) { this.onReply?.(bytes); }

  rasterBytes() {
    const out = new Uint8Array(this.rows.reduce((n, r) => n + r.length, 0));
    let o = 0;
    for (const r of this.rows) { out.set(r, o); o += r.length; }
    return out;
  }
}

// ---------------------------------------------------------------- BLE
const UART_SVC = '49535343-fe7d-4ae5-8fa9-9fafd205e455';
const UART_WRITE = '49535343-8841-43f4-a8d4-ecbe34729bb3';
const UART_NOTIFY = '49535343-1e4d-4bd9-ba61-23c647249616';
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeChar extends EventTarget {
  constructor(dev, gen, uuid, properties) {
    super();
    this._dev = dev;
    this._gen = gen;
    this.uuid = uuid;
    this.properties = properties;
    this.value = null;
  }
  _alive() { return this._dev.gatt.connected && this._dev._gen === this._gen; }
  async startNotifications() {
    if (!this._alive()) throw new Error('GATT Server is disconnected.');
    this._dev._notifying = this;
    return this;
  }
  writeValueWithResponse(chunk) { return this._dev._write(this, chunk, true); }
  writeValueWithoutResponse(chunk) { return this._dev._write(this, chunk, false); }
  writeValue(chunk) { return this._dev._write(this, chunk, true); }
}

export class FakeDevice extends EventTarget {
  constructor({ id = 'dev-1', name = 'PeriPage_TEST_BLE', printer = new FakePrinter(), bluefyStyle = false } = {}) {
    super();
    this.bluefyStyle = bluefyStyle; // also expose FF00 with short UUID strings, like Bluefy
    this.id = id;
    this.name = name;
    this.printer = printer;
    printer.onReply = (bytes) => this._notify(bytes);
    this._gen = 0;
    this._notifying = null;
    this._listeners = new Map();
    // ---- knobs ----
    this.available = true;        // printer on & in range
    this.hangConnects = 0;        // next N gatt.connect() calls never settle
    this.connectDelay = 1;
    this.writeLatency = 0;
    this.dropAt = [];             // ascending cumulative delivered-byte offsets to drop the link at
    this.ackLost = false;         // when dropping: deliver the chunk but reject its write
    this.writeLog = [];           // every delivered chunk (Uint8Array)
    this.methodLog = [];          // 'rsp' | 'nrsp' per accepted write call
    this.maxPayload = Infinity;   // larger writes reject "Invalid Attribute Value Length"
    this.lengthErrors = 0;
    // >0: write-without-response resolves as soon as the OS-queue backlog is
    // <= this many chunks; delivery happens later (1 chunk/ms). On a drop the
    // queued chunks are lost although their promises resolved → the
    // transport's sentBytes OVER-counts, like real no-response writes.
    this.wwrBacklog = 0;
    this._pending = [];
    this._pumping = false;
    this.connectCount = 0;
    this.disconnectCount = 0;
    const dev = this;
    this.gatt = {
      connected: false,
      device: dev,
      connect() { return dev._connect(); },
      disconnect() { dev._drop('local'); },
    };
  }
  addEventListener(type, fn, o) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
    super.addEventListener(type, fn, o);
  }
  removeEventListener(type, fn, o) {
    this._listeners.get(type)?.delete(fn);
    super.removeEventListener(type, fn, o);
  }
  listenerCount(type) { return this._listeners.get(type)?.size ?? 0; }

  async _connect() {
    this.connectCount++;
    if (this.hangConnects > 0) { this.hangConnects--; return new Promise(() => {}); }
    await tick(this.connectDelay);
    if (!this.available) throw new Error('Bluetooth Device is no longer in range.');
    this._gen++;
    this.gatt.connected = true;
    const gen = this._gen;
    const dev = this;
    const svc = {
      uuid: UART_SVC,
      async getCharacteristics() {
        return [
          new FakeChar(dev, gen, UART_WRITE, { write: true, writeWithoutResponse: true }),
          new FakeChar(dev, gen, UART_NOTIFY, { notify: true }),
        ];
      },
    };
    const ff00 = {
      uuid: 'ff00',
      async getCharacteristics() {
        return [
          new FakeChar(dev, gen, 'ff01', { notify: true }),
          new FakeChar(dev, gen, 'ff02', { write: true, writeWithoutResponse: true }),
          new FakeChar(dev, gen, 'ff03', { notify: true }),
        ];
      },
    };
    const services = dev.bluefyStyle ? [ff00, svc] : [svc];
    return {
      device: dev,
      connected: true,
      async getPrimaryServices() { if (dev._gen !== gen) throw new Error('stale'); return services; },
      async getPrimaryService() { return svc; },
    };
  }

  // Simulate a link loss from the printer side (or local disconnect()).
  _drop(why = 'remote') {
    if (!this.gatt.connected) return;
    this.gatt.connected = false;
    this._gen++;
    this._notifying = null;
    this.disconnectCount++;
    this._pending = [];
    this.printer.linkDropped();
    setTimeout(() => this.dispatchEvent(new Event('gattserverdisconnected')), 0);
  }

  async _write(ch, chunk, withResponse) {
    const gone = () => new Error('GATT Server is disconnected. Cannot perform GATT operations.');
    if (!ch._alive()) throw gone();
    if (chunk.byteLength > this.maxPayload) {
      this.lengthErrors++;
      throw new Error('Invalid Attribute Value Length');
    }
    this.methodLog.push(withResponse ? 'rsp' : 'nrsp');
    const bytes = Uint8Array.from(chunk);
    if (!withResponse && this.wwrBacklog > 0) {
      this._pending.push(bytes);
      this._pump();
      while (this._pending.length > this.wwrBacklog) {
        await tick(1);
        if (!ch._alive()) throw gone();
      }
      return undefined; // "resolved" — not necessarily delivered
    }
    while (this._pending.length) { await tick(1); if (!ch._alive()) throw gone(); } // keep order
    if (this.writeLatency) await tick(this.writeLatency);
    if (!ch._alive()) throw gone();
    if (!this._deliver(bytes)) throw gone();
    return undefined;
  }

  // Hand bytes to the printer; returns false if this chunk triggered a drop.
  _deliver(bytes) {
    if (this.dropAt.length && this.printer.received + bytes.length > this.dropAt[0]) {
      this.dropAt.shift();
      if (this.ackLost) { this.printer.write(bytes); this.writeLog.push(bytes); }
      this._drop('remote');
      return false;
    }
    this.printer.write(bytes);
    this.writeLog.push(bytes);
    return true;
  }

  async _pump() {
    if (this._pumping) return;
    this._pumping = true;
    while (this._pending.length) {
      await tick(1);
      const b = this._pending.shift();
      if (b && this.gatt.connected) this._deliver(b);
    }
    this._pumping = false;
  }

  _notify(bytes) {
    const ch = this._notifying;
    if (!ch) return;
    setTimeout(() => {
      if (this._notifying !== ch) return;
      ch.value = new DataView(Uint8Array.from(bytes).buffer);
      ch.dispatchEvent(new Event('characteristicvaluechanged'));
    }, 2);
  }
}

export function fakeBluetooth(devices) {
  return {
    async requestDevice() { return devices[0]; },
    async getDevices() { return devices.slice(); },
  };
}

export function fakeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    _map: m,
  };
}

export async function waitFor(cond, { timeout = 4000, step = 5, what = 'condition' } = {}) {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await tick(step);
  }
}

export const FAST_TUNING = {
  chunkSize: 20, withResponse: true, writeDelay: 0, settleMs: 0,
  connectTimeoutMs: 100, discoverTimeoutMs: 500, chunkTimeoutMs: 500,
  backoffBaseMs: 2, backoffCapMs: 20,
};

// Deterministic pseudo-random raster with no all-zero rows, so missing or
// shifted rows are always detectable.
export function makeRaster(rowBytes, height, seed = 1) {
  const r = new Uint8Array(rowBytes * height);
  let s = seed >>> 0 || 1;
  for (let i = 0; i < r.length; i++) {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    r[i] = s & 0xff;
  }
  for (let y = 0; y < height; y++) r[y * rowBytes] |= 0x80;
  return r;
}
