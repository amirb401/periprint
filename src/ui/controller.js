// App controller: owns the live state (printer link, battery, relay link,
// queue jobs) and every action the screens can trigger. Screens subscribe to
// `change` events: detail.what = 'printer' | 'relay' | 'jobs' | 'remote' | 'check'.
import { settings, tuning, iphoneTuning, IOS_KEYS } from './settings.js';
import { log } from './diagnostics.js';
import { describeError } from '../transport/webBluetooth.js';
import { isBluefy } from './platform.js';
import { buzz } from './haptics.js';
import { composeSlip, toJob, imageFromDataUrl, printWidth, modelSpec, contentLabel, cardText, slipThumb, thumbSideways } from './compose.js';
import { startSilentAudio, stopSilentAudio, silentAudioActive } from './silentAudio.js';

const REMOTE_KEY = 'periprint.remote.v1';

export class Controller extends EventTarget {
  constructor(engine) {
    super();
    this.engine = engine;
    this.printer = { state: engine.transport.state || 'idle', name: engine.transport.deviceName, attempt: 0, battery: null, known: false, lostAt: 0 };
    this.relay = { state: 'off', peers: { printer: false }, room: '' };
    this.check = { paper: false, testPrinted: false, readyAt: 0 };
    this.remoteJobs = load(REMOTE_KEY, []);
    this._relaySeen = new Set();
    this._relayGen = 0;
    this._relayClients = new Set();
    this._relayAcked = new Map(); // queue job id -> { relayId, last }
    this._jobStatus = new Map();
    this._sending = false;
    this._wireTransport();
    this._wireQueue();
    this._wireSettings();
  }

  emit(what) { this.dispatchEvent(new CustomEvent('change', { detail: { what } })); }
  get s() { return settings.all(); }
  get type() { return this.engine.protocol.PRINTER_TYPES[settings.get('printerType')] || this.engine.protocol.PRINTER_TYPES.peripage; }
  get jobs() { return this.engine.queue.jobs; }

  // ───────────── boot ─────────────
  async start() {
    this.applyTuning();
    this.engine.keepAlive.persist?.().then((ok) => log('app', `persistent storage ${ok ? 'granted' : 'not granted'}`));
    if (this.engine.caps.store === 'memory' || this.engine.caps.queue === 'fallback') {
      this.memoryOnly = true;
      const why = this.engine.caps.storeReason;
      this.memoryReason = `Storage unavailable${why ? ` (${why})` : ''}: held jobs are lost if the page reloads`;
      log('app', `queued jobs are kept in memory only and won’t survive a reload${why ? ` (${why})` : ''}`, 'warn');
    }
    if (settings.get('keepAwake')) this.setKeepAwake(true);
    if (settings.get('role') !== 'remote') {
      try {
        const known = await this.engine.transport.restore?.();
        this.printer.known = !!known;
        if (known) {
          this.printer.name = this.engine.transport.deviceName;
          log('printer', `remembered ${this.printer.name || 'printer'}; reconnecting`);
          this.emit('printer');
          this.engine.transport.connect().catch((e) => log('printer', `auto-connect failed: ${describeError(e)}`, 'warn'));
        }
      } catch (e) { log('printer', `restore failed: ${describeError(e)}`, 'warn'); }
    }
    if (settings.get('relayRoom') && settings.get('relaySecret')) this.relayJoin().catch(() => {});
    // Silent audio can only start after a user gesture.
    const arm = () => { if (settings.get('silentAudio')) this.setSilentAudio(true); };
    document.addEventListener('pointerdown', arm, { once: true });
  }

  // ───────────── printer link ─────────────
  _wireTransport() {
    const t = this.engine.transport;
    t.addEventListener('iolog', (e) => log('ble', e.detail?.msg || ''));
    t.addEventListener('connectstep', (e) => { const d = e.detail || {}; log('ble', `${d.step} (+${d.ms} ms)${d.extra ? `: ${d.extra}` : ''}`); });
    t.addEventListener('connectfailed', (e) => log('printer', `reconnect attempt failed: ${describeError(e.detail?.error)}`, 'warn'));
    t.addEventListener('state', (e) => {
      const { state, attempt } = e.detail || {};
      this.printer.state = state;
      this.printer.attempt = attempt || 0;
      if (state === 'reconnecting' && attempt && attempt !== this._loggedAttempt) log('printer', `reconnecting, attempt ${attempt}`);
      this._loggedAttempt = state === 'reconnecting' ? attempt : 0;
      this.emit('printer');
    });
    t.addEventListener('connected', (e) => {
      const name = e.detail?.name || t.deviceName;
      this.printer.state = 'connected';
      this.printer.name = name;
      this.printer.known = true;
      if (this.printer.lostAt) {
        log('printer', `link back after ${((Date.now() - this.printer.lostAt) / 1000).toFixed(1)} s`);
        buzz('back');
        this.printer.lostAt = 0;
      } else log('printer', `connected to ${name || 'printer'}`);
      this._detectType(name);
      this.applyTuning();
      this._afterConnect();
      this.emit('printer');
    });
    t.addEventListener('mtu', (e) => {
      this.printer.maxChunk = e.detail?.maxChunk;
      log('printer', `link limits writes to ${e.detail?.maxChunk} bytes per chunk`, 'warn');
    });
    t.addEventListener('keepalive', (e) => {
      const r = e.detail?.reply;
      if (r?.length >= 2 && this.type.queries) {
        const pct = Math.max(0, Math.min(100, r[1]));
        if (pct !== this.printer.battery) { this.printer.battery = pct; this.emit('printer'); }
      }
    });
    t.addEventListener('disconnected', (e) => {
      const reason = e.detail?.reason || 'unknown';
      if (reason === 'user') {
        log('printer', 'disconnected by you');
      } else {
        this.printer.lostAt = this.printer.lostAt || Date.now();
        log('printer', `link lost (${reason})`, 'warn');
        buzz('lost');
      }
      this.printer.state = t.state || (reason === 'user' ? 'idle' : 'reconnecting');
      this.emit('printer');
    });
  }

  _detectType(name) {
    if (!name) return;
    for (const [key, t] of Object.entries(this.engine.protocol.PRINTER_TYPES)) {
      if (t.namePrefixes?.some((p) => name.startsWith(p))) {
        if (key !== settings.get('printerType')) {
          log('printer', `detected ${t.label}; switching printer type`);
          settings.set('printerType', key);
          const models = t.models || [];
          if (models.length && !models.includes(settings.get('model'))) settings.set('model', models[0]);
        }
        return;
      }
    }
  }

  _afterConnect() {
    const t = this.engine.transport;
    const type = this.type;
    this.detectModel().catch((e) => log('printer', `model detection failed: ${e.message}`, 'warn'));
    // Keep-alive doubles as the battery poll: its reply is the battery query.
    if (type.keepAliveQuery) {
      t.setKeepAlive?.({ intervalMs: 20000, query: type.keepAliveQuery });
      [400, 2000].forEach((d) => setTimeout(() => this.refreshBattery(), d));
    } else {
      t.setKeepAlive?.({ intervalMs: 0 });
      this.printer.battery = null;
    }
    const mins = Number(settings.get('powerOffMinutes')) || 0;
    if (mins > 0 && type.powerTimeout && this.engine.protocol.buildPowerTimeout) {
      t.ask(this.engine.protocol.buildPowerTimeout(mins)).then(
        () => log('printer', mins >= 65520 ? 'printer auto power-off disabled' : `printer auto power-off set to ${mins} min`),
        () => log('printer', 'could not set auto power-off', 'warn'),
      );
    }
  }

  // Ask the printer for its firmware ("V1.12_304dpi") and pick the model from
  // the dpi. Manual override (modelAuto off) keeps the user's model.
  async detectModel() {
    const P = this.engine.protocol, t = this.engine.transport;
    const typeKey = settings.get('printerType');
    let fw = null;
    if (this.type.queries && P.parseFirmware) {
      const r = await t.ask(P.buildQuery('firmware'));
      fw = P.parseFirmware(r);
      const raw = r?.length ? new TextDecoder('ascii').decode(r).replace(/[^\x20-\x7e]/g, '').trim() : '';
      if (raw) settings.set('firmware', raw);
    }
    const m = P.modelFor ? P.modelFor(typeKey, fw || {}) : null;
    if (!m) return null;
    settings.set('detectedModel', m);
    log('printer', `detected ${m}${fw?.dpi ? ` (${fw.dpi} dpi, firmware ${fw.version || '?'})` : ''}`);
    if (settings.get('modelAuto') && m !== settings.get('model')) {
      log('printer', `switching model ${settings.get('model')} → ${m}`);
      this.setModel(m, { auto: true });
    }
    return m;
  }

  // Change model; adjusts the default tear gap and re-plans held jobs.
  setModel(m, { auto = false } = {}) {
    const patch = { model: m };
    if (!auto) patch.modelAuto = false;
    if (!settings.get('tearGapCalibrated')) {
      const dpm = this.engine.protocol.MODELS[m]?.dpm || 8;
      patch.tearGapMm = dpm >= 12 ? 8 : 10; // 304 dpi units tear closer to the head
    }
    settings.patch(patch);
  }

  // Re-render jobs that haven't started printing for the current model/type.
  async retargetHeld(reason = 'printer settings changed') {
    const q = this.engine.queue;
    if (!q.retarget) return 0;
    const s = this.s;
    const W = modelSpec(this.engine, s).W;
    const res = await q.retarget(async (job) => {
      const src = job.meta?.src;
      if (!src) return null;
      let built;
      if (src.special) built = this._special(src.special, s);
      else {
        const content = await contentFromSrc(src.content, W);
        if (!content) return null;
        const snap = { ...s, ...src.settings, model: s.model, printerType: s.printerType, rowScale: s.rowScale, tearGapMm: s.tearGapMm, modelAuto: s.modelAuto };
        const slip = composeSlip(content, snap, this.engine);
        if (!slip) return null;
        built = { slip, settings: snap };
      }
      const j = toJob(built.slip, built.settings || s, this.engine, job.meta, built.yScale != null ? { yScale: built.yScale } : {});
      return { type: j.type, rowBytes: j.rowBytes, height: j.height, raster: j.raster, feedDots: j.feedDots, concentration: j.concentration };
    });
    const n = typeof res === 'number' ? res : Array.isArray(res) ? res.length : 0;
    if (n) log('job', `re-planned ${n} held ${n === 1 ? 'job' : 'jobs'} (${reason})`);
    return n;
  }

  async refreshBattery(throwOnFail = false) {
    const t = this.engine.transport;
    if (!t.connected || !this.type.queries) return;
    try {
      const r = await t.ask(this.engine.protocol.buildQuery('battery'));
      if (r?.length >= 2) {
        const pct = Math.max(0, Math.min(100, r[1]));
        if (pct !== this.printer.battery) { this.printer.battery = pct; this.emit('printer'); }
      } else if (throwOnFail) throw new Error('no battery reply');
    } catch (e) { if (throwOnFail) throw e; }
  }

  // iPhone and Android keep separate transport settings: Android uses the
  // proven speed presets, iPhone (Bluefy) uses the ios* settings only.
  applyTuning() {
    this.engine.transport.setTuning?.(isBluefy ? iphoneTuning() : tuning());
  }

  // iPhone diagnostics: send a tiny job straight to the printer (bypasses the
  // queue) to bisect where printing breaks. 'feed' = 3 bytes (paper moves?),
  // 'line' = one 8-row black bar in the classic format, 'lineApp' = the same
  // bar in the official-app format.
  async printerTest(kind) {
    const P = this.engine.protocol;
    const t = this.engine.transport;
    if (t.state !== 'connected') throw new Error('Connect the printer first');
    const rb = modelSpec(this.engine, this.s).rowBytes || 72;
    const rows = 8;
    const bar = new Uint8Array(rb * rows).fill(0xff);
    let bytes;
    if (kind === 'feed') bytes = P.buildFeed(120);
    else if (kind === 'lineApp') bytes = P.buildAppJobPlan(bar, rb, rows, { concentration: 1, feedDots: 120 }).toBytes();
    else bytes = P.buildPrintJob(bar, rb, rows, { concentration: 1, feed: 120 });
    log('test', `printer test "${kind}": sending ${bytes.length} B`);
    const t0 = Date.now();
    await t.write(bytes);
    log('test', `printer test "${kind}": sent in ${Date.now() - t0} ms — did paper move / a black bar print?`);
  }

  filters() {
    const namePrefixes = [], services = [];
    for (const t of Object.values(this.engine.protocol.PRINTER_TYPES)) {
      for (const p of t.namePrefixes || []) if (!namePrefixes.includes(p)) namePrefixes.push(p);
      for (const s of t.services || []) if (!services.includes(s)) services.push(s);
    }
    return { namePrefixes, services };
  }

  // Must run inside a user gesture (opens the Bluetooth chooser when needed).
  async connectPrinter({ acceptAll = false } = {}) {
    const t = this.engine.transport;
    if (!this.engine.bluetoothSupported) throw new Error('This browser has no Web Bluetooth.');
    try {
      if (acceptAll || !this.printer.known) {
        // Bluefy's chooser doesn't redraw a name-filtered list while it's open
        // (devices only flash up as it closes); its all-devices list works.
        // Bluefy: name filters don't redraw while the chooser is open, and the
        // printer doesn't advertise its service UUIDs (a service filter finds
        // nothing), so open the all-devices list there.
        await t.requestDevice({ acceptAll: acceptAll || isBluefy, ...this.filters() });
        this.printer.known = true;
        this.printer.name = t.deviceName;
      }
      await t.connect();
    } catch (e) {
      if (e?.name === 'NotFoundError') { log('printer', 'chooser closed without picking a printer'); return false; }
      if (t.autoReconnect && (t.state === 'reconnecting' || t.state === 'connecting')) {
        log('printer', `printer not answering yet (${describeError(e)}); still trying`, 'warn');
        return 'retrying';
      }
      const why = describeError(e);
      log('printer', `connect failed: ${why}`, 'error');
      this.printer.state = t.state || 'idle';
      this.emit('printer');
      throw e instanceof Error && e.message ? e : new Error(why);
    }
    return true;
  }

  async disconnectPrinter() { await this.engine.transport.disconnect({ stayOff: true }); this.printer.lostAt = 0; this.emit('printer'); }

  async forgetPrinter() {
    const t = this.engine.transport;
    if (t.forgetDevice) await t.forgetDevice(); else await t.disconnect();
    this.printer = { ...this.printer, known: false, name: null, battery: null, lostAt: 0, state: t.state || 'idle' };
    log('printer', 'printer forgotten');
    this.emit('printer');
  }

  async detectInfo() {
    const t = this.engine.transport;
    const out = { 'Advertised name': t.deviceName || '(unknown)', 'Transport': this.engine.caps.transport };
    if (!t.connected) { out.Status = 'Not connected'; return out; }
    if (!this.type.queries) { out.Note = `${this.type.label} doesn't answer info queries.`; return out; }
    const dec = new TextDecoder('ascii', { fatal: false });
    const hex = (u) => Array.from(u).map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const labels = { name: 'Name', firmware: 'Firmware', serial: 'Serial' };
    try {
      for (const key of Object.keys(labels)) {
        const r = await t.ask(this.engine.protocol.buildQuery(key));
        out[labels[key]] = r.length ? `${dec.decode(r).replace(/[^\x20-\x7e]/g, '').trim()}  [${hex(r)}]` : '(no reply)';
      }
      const b = await t.ask(this.engine.protocol.buildQuery('battery'));
      out.Battery = b.length >= 2 ? `${b[1]}%` : '(no reply)';
      if (b.length >= 2) { this.printer.battery = b[1]; this.emit('printer'); }
    } catch (e) { out.Error = e.message; }
    log('printer', `detect info: ${Object.entries(out).map(([k, v]) => `${k}=${String(v).split('  [')[0]}`).join(', ')}`);
    return out;
  }

  // ───────────── queue ─────────────
  _wireQueue() {
    const q = this.engine.queue;
    q.addEventListener('job', (e) => {
      const job = e.detail?.job;
      if (!job) return;
      const prev = this._jobStatus.get(job.id);
      if (prev !== job.status) {
        this._jobStatus.set(job.id, job.status);
        const pct = Math.round(normProgress(job.progress) * 100);
        const what = `"${(job.label || 'job').slice(0, 24)}"`;
        if (job.status === 'paused') log('job', `${what} holding at ${pct}% — will resume`, 'warn');
        else if (job.status === 'sending' && prev === 'paused') log('job', `${what} resuming from ${pct}%`);
        else if (job.status === 'failed') { log('job', `${what} failed: ${job.error || 'unknown'}`, 'error'); buzz('failed'); }
        else if (job.status === 'done') { log('job', `${what} printed`); buzz('printed'); if (job.meta?.test) { this.check.testPrinted = true; this.emit('check'); } }
        else log('job', `${what} ${job.status}`);
        this._relayFollow(job);
      }
    });
    q.addEventListener('recovery', (e) => {
      const d = e.detail || {};
      if (d.kind === 'reboot' && d.action === 'reprint') {
        log('job', `printer restarted (unreachable ${Math.round((d.unreachableMs || 0) / 1000)} s): pushed out the partial slip, reprinting from the start`, 'warn');
        buzz('failed');
      } else if (d.action === 'discard-stale' || d.action === 'gave-up') {
        log('job', d.action === 'gave-up' ? 'gave up finishing an interrupted strip (it kept dropping the link); continuing clean' : 'printer restarted since a print was cut off: discarded the stale recovery');
      } else if (d.kind) log('job', `recovered after ${d.kind === 'reboot' ? 'printer restart' : 'link drop'} (${d.action || d.strategy || 'resume'})`);
    });
    q.addEventListener('change', () => this.emit('jobs'));
  }

  // Enqueue on THIS phone (printer role, or a test/calibration print).
  async enqueueContent(content, meta = {}) {
    const s = this.s;
    const slip = composeSlip(content, s, this.engine);
    if (!slip) throw new Error('Nothing to print');
    const src = { content: srcFromContent(content), settings: lookSnapshot(s) };
    const thumb = slipThumb(slip.preview, { sideways: thumbSideways(content, s), R: this.engine.render });
    const job = await this.engine.queue.enqueue(toJob(slip, s, this.engine, { kind: content.kind, src, thumb, ...meta }));
    log('job', `queued "${slip.label.slice(0, 24)}"${this.engine.transport.connected ? '' : ' (printer not connected — holding)'}`);
    return job;
  }

  async enqueueCanvas(canvas, label, feedDots, meta = {}, opts = {}) {
    const s = this.s;
    const job = await this.engine.queue.enqueue(toJob({ print: canvas, label, feedDots }, s, this.engine, meta, opts));
    log('job', `queued ${label}`);
    return job;
  }

  // Built-in slips (test page, calibrations, feed). Re-buildable for retarget.
  _special(kind, s = this.s) {
    const { W, dpm } = modelSpec(this.engine, s);
    const R = this.engine.render;
    if (kind === 'test') {
      return { slip: { print: R.renderTestPattern(W), label: 'Test page', feedDots: Math.round(Math.max(s.feedMm, s.tearGapMm + 5) * dpm) } };
    }
    if (kind === 'calibration') {
      const maxMm = this.engine.layout?.CALIBRATION?.maxMm || 40;
      const c = R.renderCalibration ? R.renderCalibration(W, { maxMm, dotsPerMm: dpm }) : fallbackCalibration(W, maxMm, dpm);
      return { slip: { print: c, label: 'Calibration slip', feedDots: 0 } };
    }
    if (kind === 'proportion') {
      const t = proportionTest(R, W, dpm);
      return { slip: { print: t.canvas, label: 'Proportion test', feedDots: Math.round((s.tearGapMm + 5) * dpm) }, yScale: 1, options: t.options };
    }
    if (kind === 'feed') {
      const c = document.createElement('canvas');
      c.width = W; c.height = 8;
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      return { slip: { print: c, label: 'Feed paper', feedDots: Math.round((s.tearGapMm + 5) * dpm) } };
    }
    throw new Error(`unknown slip ${kind}`);
  }

  async _enqueueSpecial(kind, meta = {}) {
    const b = this._special(kind);
    const job = await this.enqueueCanvas(b.slip.print, b.slip.label, b.slip.feedDots, { ...meta, src: { special: kind } }, b.yScale != null ? { yScale: b.yScale } : {});
    if (job) job.options = b.options;
    return job;
  }

  // The Send button. Guards against double-sends.
  async send(content) {
    if (this._sending) return null;
    this._sending = true;
    try {
      let r;
      if (settings.get('role') === 'remote') r = await this._sendRemote(content);
      else r = await this.enqueueContent(content, { source: 'local' });
      buzz('sent');
      return r;
    } finally {
      setTimeout(() => { this._sending = false; }, 700);
    }
  }

  reprint(id) { return this.engine.queue.reprint(id); }
  cancel(id) { return this.engine.queue.cancel(id); }
  // Cancel every job that hasn't finished (queued, sending, holding).
  async cancelAll() {
    const live = this.jobs.filter((j) => ['queued', 'sending', 'paused'].includes(j.status));
    for (const j of live) { try { await this.engine.queue.cancel(j.id); } catch { /* already gone */ } }
    if (live.length) log('job', `cancelled ${live.length} unfinished job${live.length > 1 ? 's' : ''}`);
    return live.length;
  }
  clearDone() { return this.engine.queue.clearDone(); }

  printTest() { return this._enqueueSpecial('test', { test: true }); }
  printCalibration() { return this._enqueueSpecial('calibration', { calibration: true }); }
  feedClear() { return this._enqueueSpecial('feed', { feed: true }); }
  // Printed with yScale 1; returns the A–D options ({label, rowScale}).
  printProportionTest() { return this._enqueueSpecial('proportion', { proportion: true }); }
  proportionOptions() { return proportionTest(null, 64, 8).options; }

  // ───────────── relay ─────────────
  relayRole() { return settings.get('role') === 'remote' ? 'sender' : 'printer'; }

  // One join at a time: every call bumps a generation token, tears down the
  // previous client synchronously, and drops results that come back stale.
  async relayJoin() {
    const gen = ++this._relayGen;
    this._closeRelayClients();
    const R = this.engine.relay;
    if (!R) { this.relay = { state: 'unavailable', peers: { printer: false }, room: '' }; this.emit('relay'); return; }
    const room = settings.get('relayRoom'), secret = settings.get('relaySecret');
    if (!room || !secret) { this.relay = { state: 'off', peers: { printer: false }, room: '' }; this.emit('relay'); return; }
    const url = settings.get('relayUrl') || undefined;
    this.relay = { state: 'connecting', peers: { printer: false }, room };
    this.emit('relay');
    if (R.available) {
      let ok = false;
      try { ok = await R.available(url); } catch { ok = false; }
      if (gen !== this._relayGen) return;
      if (!ok) {
        log('relay', 'relay unavailable on this host; retrying in 15 s', 'warn');
        this.relay = { state: 'unavailable', peers: { printer: false }, room, error: 'Relay unavailable on this host' };
        this.emit('relay');
        this._relayRetry = setTimeout(() => { if (gen === this._relayGen) this.relayJoin(); }, 15000);
        return;
      }
    }
    const c = R.create(url);
    this._relayClients.add(c);
    this.relayClient = c;
    const live = () => gen === this._relayGen && this.relayClient === c;
    let lastState = '';
    c.addEventListener('status', (e) => {
      if (!live()) return;
      const { state, peers, error } = e.detail || {};
      const wasPrinter = this.relay.peers?.printer;
      this.relay = { ...this.relay, state, peers: peers || this.relay.peers, error };
      if (state !== lastState) { log('relay', `relay ${state}${error ? ` (${error})` : ''}`); lastState = state; }
      if (this.relayRole() === 'sender' && peers && wasPrinter !== peers.printer) log('relay', peers.printer ? 'printer phone online' : 'printer phone offline', peers.printer ? 'info' : 'warn');
      this.emit('relay');
    });
    c.addEventListener('error', (e) => {
      if (!live()) return;
      const code = e.detail?.code;
      if (code === 'bad_secret' || code === 'bad_hello') { this.relay = { ...this.relay, state: 'offline', rejected: code }; this.emit('relay'); }
      log('relay', `relay error: ${e.detail?.message || code}`, 'error');
    });
    c.addEventListener('job', (e) => { if (live()) this._onRelayJob(e.detail); });
    c.addEventListener('ack', (e) => { if (live()) this._onRelayAck(e.detail); });
    try {
      await c.join({ room, secret, role: this.relayRole() });
    } catch (e) {
      if (!live()) return;
      const rejected = e.code === 'bad_secret' || e.code === 'bad_hello' ? e.code : null;
      log('relay', rejected ? 'pairing code rejected; pair again' : `join failed: ${e.message}`, 'error');
      this.relay = { ...this.relay, state: 'offline', error: e.message, rejected };
      this.emit('relay');
    }
  }

  _closeRelayClients() {
    clearTimeout(this._relayRetry);
    this._relayRetry = null;
    for (const c of this._relayClients) { try { c.leave?.(); } catch { /* already closed */ } }
    this._relayClients.clear();
    this.relayClient = null;
  }

  relayLeave() {
    this._relayGen++;
    this._closeRelayClients();
    this.relay = { state: 'off', peers: { printer: false }, room: '' };
    this.emit('relay');
  }

  // Pairing / server / role changes re-join exactly once, however many keys
  // changed in the same tick.
  _scheduleRelaySync() {
    if (this._relaySyncQueued) return;
    this._relaySyncQueued = true;
    queueMicrotask(() => {
      this._relaySyncQueued = false;
      if (settings.get('relayRoom') && settings.get('relaySecret')) this.relayJoin().catch(() => {});
      else if (this._relayClients.size || this.relay.state !== 'off') this.relayLeave();
    });
  }

  createPairing() {
    const R = this.engine.relay;
    settings.patch({ relayRoom: R.makeRoomCode(), relaySecret: R.makeSecret() });
    log('relay', 'created a new pairing');
  }

  pairingLink() {
    const R = this.engine.relay;
    const room = settings.get('relayRoom'), secret = settings.get('relaySecret');
    if (!R || !room || !secret) return '';
    try { return R.makePairingLink({ room, secret, role: 'sender' }); } catch { return ''; }
  }

  parsePairing(str) { return this.engine.relay?.parsePairingLink?.(str) || null; }

  async _onRelayJob({ id, content } = {}) {
    if (!id || this._relaySeen.has(id)) return; // duplicate delivery this session
    this._relaySeen.add(id);
    // Redelivered after a reconnect/reload: if the queue already has it, just
    // re-report its state instead of printing it twice.
    const existing = this.jobs.find((j) => j.meta?.relayId === id);
    if (existing) {
      this._relayAcked.delete(existing.id);
      this._relayFollow(existing);
      return;
    }
    log('relay', `received a prediction from the remote (${content?.kind})`);
    try {
      let c;
      if (content?.kind === 'image' && content.png) {
        c = { kind: 'image', canvas: await imageFromDataUrl(content.png, printWidth(this.engine, this.s).W) };
      } else if (content?.kind === 'strokes') c = strokesContent(content);
      else if (content?.card) c = { kind: 'card', rank: content.card.rank, suit: content.card.suit };
      else c = { kind: 'text', text: String(content?.text ?? '') };
      const job = await this.enqueueContent(c, { source: 'remote', relayId: id });
      this._relayAcked.set(job.id, { relayId: id, last: 'received' });
      buzz('sent');
      this.relayClient?.ack(id, 'received').catch(() => {});
    } catch (e) {
      log('relay', `could not print remote job: ${e.message}`, 'error');
      this.relayClient?.ack(id, 'failed', e.message).catch(() => {});
    }
  }

  _relayFollow(job) {
    const rid = job.meta?.relayId;
    if (!rid || !this.relayClient) return;
    const rec = this._relayAcked.get(job.id) || { relayId: rid, last: 'received' };
    const map = { sending: 'printing', done: 'printed', failed: 'failed', cancelled: 'failed' };
    const next = map[job.status];
    if (!next || rec.last === next) return;
    rec.last = next;
    this._relayAcked.set(job.id, rec);
    this.relayClient.ack(rid, next, job.status === 'cancelled' ? 'cancelled on printer phone' : job.error).catch(() => {});
  }

  async _sendRemote(content) {
    if (!this.relayClient) throw new Error('Not paired with a printer phone yet');
    let payload;
    if (content.kind === 'image') payload = { kind: 'image', png: content.canvas.toDataURL('image/png') };
    else if (content.kind === 'strokes') payload = strokesContent(content);
    else if (content.kind === 'card') payload = { kind: 'text', text: cardText(content), card: { rank: content.rank, suit: content.suit } };
    else payload = { kind: 'text', text: content.text.trim() };
    const id = await this.relayClient.send(payload);
    // What it will look like (this phone's look settings, A6 width), for practice.
    let thumb = '';
    try { const s = { ...this.s, model: 'A6' }; const r = composeSlip(content, s, this.engine); if (r) thumb = slipThumb(r.preview, { sideways: thumbSideways(content, s), R: this.engine.render, maxPx: 240 }); } catch { /* label only */ }
    this._upsertRemote(id, { label: contentLabel(content), thumb, status: this.remoteJobs.find((j) => j.id === id)?.status || 'pending', at: Date.now() });
    log('relay', `sent "${contentLabel(content).slice(0, 24)}" to the printer phone`);
    return { id };
  }

  _onRelayAck({ id, status } = {}) {
    if (!id) return;
    const j = this.remoteJobs.find((x) => x.id === id);
    if (j && j.status === status) return;
    this._upsertRemote(id, { status });
    if (status === 'printed') { buzz('printed'); log('relay', 'printer phone: printed'); }
    else if (status === 'failed') { buzz('failed'); log('relay', 'printer phone: failed', 'error'); }
    else if (status !== 'pending') log('relay', `printer phone: ${status}`);
  }

  _upsertRemote(id, patch) {
    const i = this.remoteJobs.findIndex((j) => j.id === id);
    if (i >= 0) this.remoteJobs[i] = { ...this.remoteJobs[i], ...patch };
    else this.remoteJobs.push({ id, label: '', status: 'pending', at: Date.now(), ...patch });
    this.remoteJobs = this.remoteJobs.slice(-30);
    save(REMOTE_KEY, this.remoteJobs);
    this.emit('remote');
  }

  clearRemoteDone() {
    this.remoteJobs = this.remoteJobs.filter((j) => !['printed', 'failed'].includes(j.status));
    save(REMOTE_KEY, this.remoteJobs);
    this.emit('remote');
  }

  // ───────────── keep-alive ─────────────
  setKeepAwake(on) {
    if (on && !this._stopKa) {
      try {
        this._stopKa = this.engine.keepAlive.start({ onVisible: () => this.engine.transport.restore && this.printer.state === 'reconnecting' && null });
      } catch (e) { log('app', `keep-awake failed: ${e.message}`, 'warn'); }
      log('app', 'keep screen awake on');
    } else if (!on && this._stopKa) {
      try { this._stopKa(); } catch {}
      this._stopKa = null;
      log('app', 'keep screen awake off');
    }
    setTimeout(() => this.emit('check'), 300);
  }
  keepAwakeStatus() { return this.engine.keepAlive.status?.() || {}; }

  // Must be called from a tap when turning on (autoplay rules).
  async setSilentAudio(on) {
    const ka = this.engine.keepAlive;
    try {
      if (on) await (ka.startAudio ? ka.startAudio() : startSilentAudio());
      else (ka.stopAudio || stopSilentAudio)();
      log('app', `background audio ${on ? 'on' : 'off'}`);
    } catch (e) {
      log('app', `background audio refused (${e.message}); it starts on your next tap`, 'warn');
      if (on) document.addEventListener('pointerdown', () => this.setSilentAudio(settings.get('silentAudio')), { once: true });
    }
    this.emit('check');
  }
  silentAudioActive() { return this.keepAwakeStatus().audio ?? silentAudioActive(); }

  _wireSettings() {
    settings.on(isBluefy ? IOS_KEYS : ['speedPreset', 'withResponse', 'chunkSize', 'writeDelay'], () => this.applyTuning());
    // A model/type/proportion change re-plans held jobs once per tick.
    let rt = false;
    settings.on(['model', 'printerType', 'rowScale'], (k) => {
      if (rt) return; rt = true;
      queueMicrotask(() => { rt = false; this.retargetHeld(`${k} changed`).catch((e) => log('job', `re-plan failed: ${e.message}`, 'warn')); });
    });
    settings.on('keepAwake', (k, v) => this.setKeepAwake(v));
    settings.on('silentAudio', (k, v) => this.setSilentAudio(v));
    settings.on('role', (k, v) => {
      if (v === 'remote' && this.engine.transport.state !== 'idle') {
        log('printer', 'this phone is now a Remote; releasing the printer');
        this.engine.transport.disconnect();
      }
      if (settings.get('relayRoom')) this._scheduleRelaySync();
    });
    settings.on(['relayRoom', 'relaySecret', 'relayUrl'], () => this._scheduleRelaySync());
  }
}

export const normProgress = (p) => { const n = Number(p) || 0; return n > 1 ? Math.min(1, n / 100) : Math.max(0, n); };

function load(key, dflt) { try { return JSON.parse(localStorage.getItem(key) || 'null') ?? dflt; } catch { return dflt; } }
function save(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* ignore */ } }

// Job source, kept in job.meta.src so a held job can be re-rendered.
function srcFromContent(c) {
  if (c.kind === 'image') return { kind: 'image', png: c.canvas.toDataURL('image/png') };
  if (c.kind === 'strokes') return strokesContent(c);
  if (c.kind === 'card') return { kind: 'card', rank: c.rank, suit: c.suit };
  return { kind: 'text', text: c.text };
}
// Pocket Writing content, keeping only known fields (also validates relay input).
function strokesContent(c) {
  const nums = (a) => (Array.isArray(a) ? a : []).map(Number).filter(Number.isFinite);
  const letters = (Array.isArray(c.letters) ? c.letters : []).map((l) => (l?.space ? { space: true }
    : Array.isArray(l?.strokes) ? { strokes: l.strokes.map(nums) } : { pts: nums(l?.pts) }));
  return { kind: 'strokes', dir: c.dir === 'rtl' ? 'rtl' : 'ltr', size: c.size === 'written' ? 'written' : 'even', letters };
}
async function contentFromSrc(src, W) {
  if (!src) return null;
  if (src.kind === 'image' && src.png) return { kind: 'image', canvas: await imageFromDataUrl(src.png, W) };
  if (src.kind === 'strokes') return strokesContent(src);
  if (src.kind === 'card') return { kind: 'card', rank: src.rank, suit: src.suit };
  if (src.kind === 'text') return { kind: 'text', text: src.text };
  return null;
}
const LOOK_KEYS = ['style', 'sizePct', 'strokePct', 'scatter', 'tiltDeg', 'font', 'textWeight', 'faint', 'faintPct', 'jitter', 'jitterPct', 'handwriting', 'orientation', 'dynamicLength', 'pageMm', 'fixedCm', 'padPct', 'feedMm', 'concentration', 'brush'];
function lookSnapshot(s) { const o = {}; for (const k of LOOK_KEYS) o[k] = s[k]; return o; }

// Proportion test: four circles, each pre-squashed for a candidate rows-per-px.
// Printed with yScale 1; the one that comes out round names the rowScale.
// Uses render.renderProportionTest when it exists ({canvas, options} or canvas).
const PROPORTION_CANDIDATES = [
  { label: 'A', rowScale: 0.5 },
  { label: 'B', rowScale: 0.67 },
  { label: 'C', rowScale: 0.75 },
  { label: 'D', rowScale: 1 },
];
function proportionTest(R, W, dpm) {
  if (R?.renderProportionTest) {
    try {
      const c = R.renderProportionTest(W, { scales: PROPORTION_CANDIDATES.map((o) => o.rowScale) });
      if (c) return { canvas: c, options: PROPORTION_CANDIDATES };
    } catch { /* fall back */ }
  }
  if (!R) return { canvas: null, options: PROPORTION_CANDIDATES };
  // 2×2 grid keeps the slip short (each raster row can be 1/6 mm at yScale 1).
  const d = Math.min(Math.floor(W / 2) - 40, 14 * dpm);
  const cellW = W / 2, cellH = d + 50;
  const c = document.createElement('canvas');
  c.width = W; c.height = cellH * 2 + 20;
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.fillStyle = '#000'; x.strokeStyle = '#000'; x.lineWidth = Math.max(3, dpm / 2);
  x.font = `bold ${Math.round(d * 0.28)}px Arial`; x.textBaseline = 'top';
  PROPORTION_CANDIDATES.forEach((o, i) => {
    const cx = (i % 2) * cellW + cellW / 2, top = 10 + Math.floor(i / 2) * cellH;
    x.fillText(o.label, (i % 2) * cellW + 6, top);
    x.beginPath();
    x.ellipse(cx + 10, top + cellH / 2, d / 2, (d / 2) * o.rowScale, 0, 0, Math.PI * 2);
    x.stroke();
  });
  return { canvas: c, options: PROPORTION_CANDIDATES };
}

// Minimal ruler if render.js has no renderCalibration (labels = mm from the end).
function fallbackCalibration(W, maxMm, dpm = 8) {
  const H = maxMm * dpm + 60;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, W, H); x.fillStyle = '#000';
  x.font = 'bold 22px Arial'; x.textBaseline = 'alphabetic';
  for (let mm = 0; mm <= maxMm; mm++) {
    const y = H - 1 - mm * dpm;
    x.fillRect(0, y - 1, mm % 5 ? 30 : 60, 2);
    if (mm % 2 === 0) x.fillText(String(mm), 70 + (mm % 4 ? 120 : 0), y - 3);
  }
  return c;
}
