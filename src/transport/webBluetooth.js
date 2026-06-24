// Web Bluetooth transport for PeriPage BLE printers.
//
// Discovered GATT layout (PERIPAGE_235C_BLE):
//   Path 1 (primary)  Transparent UART  service 49535343-fe7d-...
//                       write  49535343-8841-43f4-a8d4-ecbe34729bb3
//                       notify 49535343-1e4d-4bd9-ba61-23c647249616
//   Path 2 (fallback) Native            service 0xff00
//                       write  0xff02, notify 0xff01
//
// Web Bluetooth is BLE-only, requires HTTPS (or localhost) and a user gesture
// to open the chooser.

const UART = {
  service: '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  write:   '49535343-8841-43f4-a8d4-ecbe34729bb3',
  notify:  '49535343-1e4d-4bd9-ba61-23c647249616',
};
const NATIVE = { service: 0xff00, write: 0xff02, notify: 0xff01 };

const NAME_PREFIXES = ['PeriPage', 'PERIPAGE', 'Peripage', 'PeriPager'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Normalise a 16-bit number or a string UUID to the canonical 128-bit form.
const canon = (u) =>
  typeof u === 'number'
    ? `0000${u.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`
    : String(u).toLowerCase();

export class WebBluetoothTransport extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.writeChar = null;
    this.notifyChars = [];
    this.path = null;
    this._rx = [];            // bytes received since last clearRx()
    // Reliable defaults: 20-byte chunks fit the default BLE ATT MTU (23) so no
    // "invalid attribute length"; acknowledged writes so nothing drops; a small
    // delay paces things so the printer's buffer never overflows. Tunable live
    // from the Setup tab — only raise chunk size if a larger MTU is negotiated.
    this.chunkSize = 20;      // bytes per BLE write (MTU-safe)
    this.withResponse = true; // acknowledged writes — nothing gets silently dropped
    this.writeDelay = 10;     // ms between chunks — keeps under the printer's draw rate
  }

  get connected() {
    return !!(this.device && this.device.gatt && this.device.gatt.connected);
  }

  // Pick a device. acceptAll=true is a troubleshooting escape hatch for printers
  // whose advertised name doesn't match the known prefixes. `filter` lets the
  // caller narrow the chooser per printer type ({ namePrefixes, services });
  // it defaults to the PeriPage name prefixes.
  async requestDevice(acceptAll = false, filter = {}) {
    const optionalServices = [UART.service, NATIVE.service];
    const namePrefixes = filter.namePrefixes || NAME_PREFIXES;
    const services = filter.services || [];
    const filters = [
      ...namePrefixes.map((namePrefix) => ({ namePrefix })),
      ...services.map((s) => ({ services: [s] })),
    ];
    const options = acceptAll
      ? { acceptAllDevices: true, optionalServices }
      : { filters, optionalServices };
    this.device = await navigator.bluetooth.requestDevice(options);
    this.device.addEventListener('gattserverdisconnected', () => {
      this._emit('disconnected');
    });
    return this.device;
  }

  // Reconnect to an already-permitted device without re-prompting (if supported).
  async tryReuseDevice() {
    if (!navigator.bluetooth.getDevices) return false;
    const known = await navigator.bluetooth.getDevices();
    if (known.length) {
      this.device = known[0];
      this.device.addEventListener('gattserverdisconnected', () => this._emit('disconnected'));
      return true;
    }
    return false;
  }

  async connect() {
    if (!this.device) throw new Error('No device selected — call requestDevice() first.');
    const server = await this.device.gatt.connect();

    this.writeChar = null;
    this.notifyChars = [];
    this._rx = [];

    // Discover every accessible service (UART + FF00 are in optionalServices).
    let services = [];
    try { services = await server.getPrimaryServices(); } catch { /* fall back below */ }
    if (!services.length) {
      for (const uuid of [UART.service, NATIVE.service]) {
        try { services.push(await server.getPrimaryService(uuid)); } catch { /* skip */ }
      }
    }

    // Collect writable candidates, and subscribe to ALL notify characteristics
    // so we never miss a reply regardless of which channel the printer uses.
    const writers = [];
    for (const svc of services) {
      let chars = [];
      try { chars = await svc.getCharacteristics(); } catch { continue; }
      for (const ch of chars) {
        const p = ch.properties;
        if (p.write || p.writeWithoutResponse) writers.push(ch);
        if (p.notify || p.indicate) {
          try {
            await ch.startNotifications();
            ch.addEventListener('characteristicvaluechanged', (e) => {
              const bytes = new Uint8Array(e.target.value.buffer);
              this._rx.push(bytes);
              this._emit('rx', { bytes });
            });
            this.notifyChars.push(ch);
          } catch { /* not subscribable */ }
        }
      }
    }

    // Prefer the Transparent UART write char, then native FF02, then anything writable.
    const byUuid = (u) => writers.find((c) => canon(c.uuid) === canon(u));
    this.writeChar = byUuid(UART.write) || byUuid(NATIVE.write) || writers[0] || null;
    if (!this.writeChar) throw new Error('Connected, but no writable characteristic was found.');

    this.path = canon(this.writeChar.uuid) === canon(UART.write) ? 'uart'
      : canon(this.writeChar.uuid) === canon(NATIVE.write) ? 'native' : 'other';

    // If the characteristic can't do no-response writes, fall back to with-response.
    const props = this.writeChar.properties;
    if (!props.writeWithoutResponse && props.write) this.withResponse = true;

    this._emit('connected', { name: this.device.name, path: this.path, notify: this.notifyChars.length });
    return this.path;
  }

  disconnect() {
    if (this.connected) this.device.gatt.disconnect();
  }

  async _writeChunk(chunk) {
    if (this.withResponse && this.writeChar.writeValueWithResponse) {
      return this.writeChar.writeValueWithResponse(chunk);
    }
    if (this.writeChar.writeValueWithoutResponse) {
      return this.writeChar.writeValueWithoutResponse(chunk);
    }
    return this.writeChar.writeValue(chunk);
  }

  // Send raw bytes, chunked for BLE. onProgress(sent, total) fires per chunk.
  // Retries transient GATT errors (common on the Windows BLE stack) as long as
  // the link is still up — only a real disconnect aborts the job.
  async write(bytes, onProgress) {
    if (!this.writeChar) throw new Error('Not connected.');
    const total = bytes.length;
    let off = 0;
    while (off < total) {
      const chunk = bytes.subarray(off, Math.min(off + this.chunkSize, total));
      let sent = false;
      for (let attempt = 1; !sent; attempt++) {
        try { await this._writeChunk(chunk); sent = true; }
        catch (e) {
          // Chunk bigger than the negotiated ATT MTU ("invalid attribute length"):
          // permanently drop to the MTU-safe 20 bytes and re-slice from here. Lets
          // a "fast" larger-chunk setting auto-recover on stacks stuck at MTU 23.
          if (/length|attribute/i.test(e.message || '') && this.chunkSize > 20) {
            this.chunkSize = 20;
            break;
          }
          if (!this.connected || attempt >= 5) throw e;
          await sleep(50 * attempt); // back off, let the OS write queue drain
        }
      }
      if (!sent) continue; // re-slice the same offset with the reduced chunk size
      off += chunk.length;
      if (this.writeDelay) await sleep(this.writeDelay); // pace so the printer keeps up
      if (onProgress) onProgress(Math.min(off, total), total);
    }
  }

  clearRx() { this._rx = []; }

  // Send a query and wait up to `timeout` ms for a notify reply.
  async ask(bytes, timeout = 1200) {
    this.clearRx();
    await this.write(bytes);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (this._rx.length) { await sleep(120); break; } // let trailing packets arrive
      await sleep(40);
    }
    const total = this._rx.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of this._rx) { out.set(c, o); o += c.length; }
    return out;
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}

export const isWebBluetoothSupported = () =>
  typeof navigator !== 'undefined' && !!navigator.bluetooth;
