// Go (Goo, 11q.co) integration: watch a spectator's Goo page and print what
// they searched / deleted / autofilled the moment it arrives.
//
// 11q.co sends no CORS headers, so the browser can't call it directly. Every
// request goes through our own Worker at /go/<source>/<gooId> (worker/index.js),
// which forwards to the matching 11q.co endpoint and stores nothing.
//
// Pure module (no DOM): GoWatcher takes an injectable fetch so it's unit-tested.

export const GO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// key -> { label, pro, sig (field whose change means "something new arrived"),
//          settle (wait for one identical poll before printing: values that the
//          server enriches a moment later, e.g. a celebrity's birthday), fields }
export const GO_SOURCES = {
  last: {
    label: 'Last search', pro: false, sig: 'query', settle: false,
    fields: [
      { key: 'query', label: 'Full search' },
      { key: 'first-word', label: 'First word' },
      { key: 'last-word', label: 'Last word' },
    ],
  },
  'last-deleted': {
    label: 'Last deleted (typed, then deleted)', pro: true, sig: 'last-deleted', settle: false,
    fields: [{ key: 'last-deleted', label: 'Deleted text' }],
  },
  'last-bd': {
    label: 'Celebrity birthday (searched)', pro: true, sig: 'query', settle: true,
    fields: [
      { key: 'bdOrQuery', label: 'Birthday (or the search if none found)' },
      { key: 'bd', label: 'Birthday only (DD/MM/YYYY)' },
      { key: 'daysalive', label: 'Days alive ("20,089 days")' },
      { key: 'daysAliveNumOrQuery', label: 'Days alive number (or the search)' },
      { key: 'combined', label: 'Name + birthday + days alive' },
      { key: 'query', label: 'The search itself' },
    ],
  },
  'last-deleted-bd': {
    label: 'Celebrity birthday (deleted)', pro: true, sig: 'query', settle: true,
    fields: [
      { key: 'bdOrQuery', label: 'Birthday (or the deleted text if none found)' },
      { key: 'bd', label: 'Birthday only (DD/MM/YYYY)' },
      { key: 'daysalive', label: 'Days alive ("19,105 days")' },
      { key: 'daysAliveNumOrQuery', label: 'Days alive number (or the deleted text)' },
      { key: 'combined', label: 'Name + birthday + days alive' },
      { key: 'query', label: 'The deleted text itself' },
    ],
  },
  autofill: {
    label: 'Autofill details', pro: true, sig: 'clean', settle: true,
    fields: [
      { key: 'Name', label: 'Full name' },
      { key: 'First', label: 'First name' },
      { key: 'Last', label: 'Last name' },
      { key: 'Bday', label: 'Birthday (DD/MM/YYYY)' },
      { key: 'StarSign', label: 'Star sign' },
      { key: 'DaysAlive', label: 'Days alive' },
      { key: 'Email', label: 'Email' },
      { key: 'Tel', label: 'Phone' },
      { key: 'Address', label: 'Address' },
      { key: 'Country', label: 'Country' },
      { key: 'clean', label: 'Everything (comma-separated)' },
    ],
  },
};

export const sourceFor = (key) => GO_SOURCES[key] || GO_SOURCES.last;
export const fieldsFor = (key) => sourceFor(key).fields;
export const defaultFieldFor = (key) => fieldsFor(key)[0].key;
export const validField = (source, field) => fieldsFor(source).some((f) => f.key === field);

export function goUrl(base, source, gooId) {
  const b = String(base || '').replace(/\/+$/, '');
  return `${b}/go/${encodeURIComponent(source)}/${encodeURIComponent(gooId)}`;
}

// Same URL plus a cache-buster, so no cache (an old service worker, a proxy) can
// ever replay a stale answer.
export function goFetchUrl(base, source, gooId, t = Date.now()) {
  return `${goUrl(base, source, gooId)}?t=${t}`;
}

const str = (v) => (v == null ? '' : String(v)).trim();

// Turn one API response into { sig, value, error, fatal }.
// "No last query for 12" is a normal empty state, not an error.
export function readGo(source, json, field) {
  const src = sourceFor(source);
  if (!json || typeof json !== 'object') return { sig: '', value: '', error: 'Bad response from Go', fatal: false };
  if (json.error || json.status === 'error') {
    const msg = str(json.error || json.message);
    if (/^no last/i.test(msg)) return { sig: '', value: '', error: '', fatal: false };
    if (msg === 'go_redirected') return { sig: '', value: '', error: 'Go refused the request from PeriPrint’s server (redirected it)', fatal: true };
    if (msg === 'go_gateway_missing' || msg === 'go_gateway_refused') return { sig: '', value: '', error: 'PeriPrint’s Go connection isn’t set up on this site yet', fatal: true };
    if (msg === 'go_challenged') return { sig: '', value: '', error: 'Go is busy', fatal: false, net: true };
    if (msg === 'go_gateway_unreachable' || msg === 'go_unreachable' || msg === 'gateway_busy') return { sig: '', value: '', error: 'Go connection unreachable', fatal: false, net: true };
    const fatal = /pro status|invalid goo_id/i.test(msg);
    return { sig: '', value: '', error: fatal && /pro/i.test(msg) ? 'This Goo ID isn’t PRO (or the ID is wrong)' : msg || 'Go returned an error', fatal };
  }
  return { sig: str(json[src.sig]), value: str(json[field || defaultFieldFor(source)]), error: '', fatal: false };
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
