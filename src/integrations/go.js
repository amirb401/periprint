// Go (Goo, 11q.co) integration: watch a spectator's Goo page and print what
// they searched / deleted / autofilled the moment it arrives.
//
// 11q.co sends no CORS headers, so the browser can't call it directly. Every
// request goes through our own Worker at /go/<source>/<gooId> (worker/index.js),
// which forwards to the matching 11q.co endpoint and stores nothing.
//
// Pure module (no DOM): GoWatcher takes an injectable fetch so it's unit-tested.

import { GO_ID_RE, GO_SOURCES, sourceFor, fieldsFor, defaultFieldFor, validField, readGo } from './goSources.js';

export { GO_ID_RE, GO_SOURCES, sourceFor, fieldsFor, defaultFieldFor, validField, readGo };

export function goUrl(base, source, gooId) {
  const b = String(base || '').replace(/\/+$/, '');
  return `${b}/go/${encodeURIComponent(source)}/${encodeURIComponent(gooId)}`;
}

// Same URL plus a cache-buster, so no cache (an old service worker, a proxy) can
// ever replay a stale answer.
export function goFetchUrl(base, source, gooId, t = Date.now()) {
  return `${goUrl(base, source, gooId)}?t=${t}`;
}

// Arm → snapshot what's there now → poll → first new value → onFire(text) → disarm.
// Events (onState): { state: 'idle'|'arming'|'armed'|'fired'|'error', detail }.
export class GoWatcher {
  constructor({ fetchFn = (...a) => fetch(...a), base = '', pollMs = 1000, timeoutMs = 6000, now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t) } = {}) {
    this.fetchFn = fetchFn;
    this.base = base;
    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.state = 'idle';
    this.detail = '';
    this.gen = 0;
    this.timer = null;
    this.onState = null;
    this.onFire = null;
  }

  _set(state, detail = '') {
    this.state = state;
    this.detail = detail;
    this.onState?.({ state, detail });
  }

  async fetchOnce(source, gooId, field) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ctrl ? this.setTimer(() => ctrl.abort(), this.timeoutMs) : null;
    try {
      const res = await this.fetchFn(goFetchUrl(this.base, source, gooId, this.now()), { cache: 'no-store', signal: ctrl?.signal });
      const type = String(res.headers?.get?.('content-type') || '');
      if (/text\/html/i.test(type)) {
        // The site answered with the app page: this deployment has no /go proxy.
        return { sig: '', value: '', error: 'This PeriPrint site has no Go connection (open the main PeriPrint link, not dev)', fatal: true };
      }
      let json = null;
      try { json = await res.json(); } catch { /* non-JSON */ }
      if (!json && !res.ok) return { sig: '', value: '', error: `Go unreachable (HTTP ${res.status})`, fatal: false, net: true };
      return readGo(source, json, field);
    } catch (e) {
      return { sig: '', value: '', error: e?.name === 'AbortError' ? 'Go timed out' : 'No connection to Go', fatal: false, net: true };
    } finally {
      if (t) this.clearTimer(t);
    }
  }

  get armed() { return this.state === 'arming' || this.state === 'armed'; }

  async arm({ gooId, source = 'last', field } = {}) {
    if (!GO_ID_RE.test(String(gooId || ''))) { this._set('error', 'Enter your Goo ID first'); return false; }
    this.disarm(true);
    const gen = ++this.gen;
    const cfg = { gooId: String(gooId), source: GO_SOURCES[source] ? source : 'last', field };
    if (!validField(cfg.source, cfg.field)) cfg.field = defaultFieldFor(cfg.source);
    this.cfg = cfg;
    this._set('arming', 'Reading what’s there now…');
    // Baseline: retry briefly on network errors, so a flaky venue Wi-Fi doesn't
    // turn an old search into a "new" one.
    let base = null;
    for (let i = 0; i < 3 && gen === this.gen; i++) {
      base = await this.fetchOnce(cfg.source, cfg.gooId, cfg.field);
      if (!base.net) break;
    }
    if (gen !== this.gen) return false;
    if (base.fatal) { this._set('error', base.error); return false; }
    if (base.net) { this._set('error', `${base.error}. Not armed.`); return false; }
    this.baseline = base.sig;
    this.pending = null; // { sig, value } waiting to settle
    this.errors = 0;
    this._set('armed', 'Waiting for a new one…');
    this._schedule(gen);
    return true;
  }

  disarm(silent = false) {
    this.gen++;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    if (!silent) this._set('idle');
  }

  _schedule(gen) {
    const backoff = this.errors ? Math.min(8000, this.pollMs * 2 ** Math.min(3, this.errors)) : this.pollMs;
    this.timer = this.setTimer(() => this._tick(gen), backoff);
  }

  async _tick(gen) {
    if (gen !== this.gen) return;
    const { source, gooId, field } = this.cfg;
    const r = await this.fetchOnce(source, gooId, field);
    if (gen !== this.gen) return;
    if (r.fatal) { this.gen++; this._set('error', r.error); return; }
    if (r.error) {
      this.errors++;
      this._set('armed', `${r.error}. Still watching…`);
      this._schedule(gen);
      return;
    }
    if (this.errors) { this.errors = 0; this._set('armed', 'Waiting for a new one…'); }
    const fresh = r.sig && r.sig !== this.baseline && r.value;
    if (!fresh) { this.pending = null; this._schedule(gen); return; }
    const settle = sourceFor(source).settle;
    if (settle && !(this.pending && this.pending.sig === r.sig && this.pending.value === r.value)) {
      this.pending = { sig: r.sig, value: r.value };
      this._schedule(gen);
      return;
    }
    this.gen++; // one shot
    this.timer = null;
    this._set('fired', r.value);
    try { await this.onFire?.(r.value, { source, field }); } catch (e) { this._set('error', `Couldn’t print: ${e?.message || e}`); }
  }
}
