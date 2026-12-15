// Tiny persistence layer: IndexedDB when available, in-memory otherwise.
//
// Three areas, same API on both backends:
//   jobs    — print-queue job records (plain objects, keyed by `id`, no raster)
//   rasters — the 1-bit raster of each job (Uint8Array, keyed by job id), kept
//             apart so frequent progress writes don't rewrite kilobytes of pixels
//   kv      — generic key/value (for anyone who needs a durable outbox etc.)
// plus a *synchronous* "journal" slot (localStorage-backed, memory fallback) the
// print queue uses to record exactly how many bytes of the in-flight message
// were acknowledged. It must be synchronous so the very last acknowledged chunk
// is on disk even if the page is reloaded/killed a millisecond later.
//
// Usage:
//   const store = createStore();          // sync; opens lazily, falls back to memory
//   const store = await openStore();      // same, but resolves once ready
//   const store = new MemoryStore();      // tests / no persistence
//
// Every method except journal* is async. All values are structured-cloned, so
// callers can keep mutating their own objects.

const DB_VERSION = 1;
const JOURNAL_KEY = 'periprint.queue.journal';

const clone = (v) => (v === undefined ? undefined : typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v))); // iOS < 15.4 has no structuredClone

function safeLocalStorage() {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return null;
    const k = '__periprint_probe__';
    ls.setItem(k, '1');
    ls.removeItem(k);
    return ls;
  } catch { return null; }
}

// Synchronous journal slot over a Storage-like object (or memory).
function makeJournal(storage, key = JOURNAL_KEY) {
  let mem = null;
  return {
    journalGet() {
      if (storage) {
        try { const s = storage.getItem(key); return s ? JSON.parse(s) : null; } catch { /* fall through */ }
      }
      return mem ? clone(mem) : null;
    },
    journalSet(obj) {
      mem = clone(obj);
      if (storage) { try { storage.setItem(key, JSON.stringify(obj)); } catch { /* quota/private mode */ } }
    },
    journalClear() {
      mem = null;
      if (storage) { try { storage.removeItem(key); } catch { /* ignore */ } }
    },
  };
}

export class MemoryStore {
  // `storage` (optional) backs the journal, e.g. a fake localStorage in tests
  // to simulate a reload; default keeps it in memory.
  constructor({ storage = null } = {}) {
    this.kind = 'memory';
    this._jobs = new Map();
    this._rasters = new Map();
    this._kv = new Map();
    Object.assign(this, makeJournal(storage));
  }
  get ready() { return Promise.resolve(this); }
  async listJobs() { return [...this._jobs.values()].map(clone); }
  async getJob(id) { return clone(this._jobs.get(id)) ?? null; }
  async putJob(job) { this._jobs.set(job.id, clone(job)); }
  async deleteJob(id) { this._jobs.delete(id); this._rasters.delete(id); }
  async putRaster(id, raster) { this._rasters.set(id, new Uint8Array(raster)); }
  async getRaster(id) { const r = this._rasters.get(id); return r ? new Uint8Array(r) : null; }
  async get(key) { return clone(this._kv.get(key)); }
  async set(key, value) { this._kv.set(key, clone(value)); }
  async delete(key) { this._kv.delete(key); }
  async keys(prefix = '') { return [...this._kv.keys()].filter((k) => String(k).startsWith(prefix)); }
}

const req = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

class IdbStore {
  constructor(db, storage) {
    this.kind = 'indexeddb';
    this._db = db;
    Object.assign(this, makeJournal(storage));
  }
  _tx(stores, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction(stores, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      Promise.resolve(fn(tx)).then((r) => { result = r; }, reject);
    });
  }
  listJobs() { return this._tx('jobs', 'readonly', (tx) => req(tx.objectStore('jobs').getAll())); }
  async getJob(id) { return (await this._tx('jobs', 'readonly', (tx) => req(tx.objectStore('jobs').get(id)))) ?? null; }
  putJob(job) { return this._tx('jobs', 'readwrite', (tx) => { tx.objectStore('jobs').put(job); }); }
  deleteJob(id) {
    return this._tx(['jobs', 'rasters'], 'readwrite', (tx) => {
      tx.objectStore('jobs').delete(id);
      tx.objectStore('rasters').delete(id);
    });
  }
  putRaster(id, raster) {
    return this._tx('rasters', 'readwrite', (tx) => { tx.objectStore('rasters').put(new Uint8Array(raster), id); });
  }
  async getRaster(id) {
    const r = await this._tx('rasters', 'readonly', (tx) => req(tx.objectStore('rasters').get(id)));
    if (!r) return null;
    if (r instanceof Uint8Array) return r;
    if (typeof Blob !== 'undefined' && r instanceof Blob) return new Uint8Array(await r.arrayBuffer());
    return new Uint8Array(r);
  }
  get(key) { return this._tx('kv', 'readonly', (tx) => req(tx.objectStore('kv').get(key))); }
  set(key, value) { return this._tx('kv', 'readwrite', (tx) => { tx.objectStore('kv').put(value, key); }); }
  delete(key) { return this._tx('kv', 'readwrite', (tx) => { tx.objectStore('kv').delete(key); }); }
  async keys(prefix = '') {
    const all = await this._tx('kv', 'readonly', (tx) => req(tx.objectStore('kv').getAllKeys()));
    return all.filter((k) => String(k).startsWith(prefix));
  }
}

// Some browsers/profiles leave idb.open() pending forever (no success, no
// error, no blocked). Race it with `timeoutMs`; if it opens late anyway the
// connection is closed so it can't block future upgrades.
function openIdb(idb, name, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const t = timeoutMs ? setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`IndexedDB open timed out after ${timeoutMs} ms`));
    }, timeoutMs) : null;
    const ok = (db) => {
      if (settled) { try { db.close(); } catch { /* ignore */ } return; }
      settled = true; clearTimeout(t); resolve(db);
    };
    const fail = (e) => { if (settled) return; settled = true; clearTimeout(t); reject(e); };
    let r;
    try { r = idb.open(name, DB_VERSION); } catch (e) { fail(e); return; }
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('rasters')) db.createObjectStore('rasters');
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error || new Error('IndexedDB open failed'));
    r.onblocked = () => fail(new Error('IndexedDB open blocked'));
  });
}

// Sync factory: returns a store immediately; methods wait for the backend to
// open. If IndexedDB is missing, fails, or doesn't open within openTimeoutMs,
// uses memory (the app still prints — jobs just won't survive a reload).
// `store.kind` is 'opening' | 'indexeddb' | 'memory'; when 'memory',
// `store.fallbackReason` says why. `onFallback(reason)` is called once if so.
export function createStore({ name = 'periprint', indexedDB = globalThis.indexedDB, storage, openTimeoutMs = 3000, onFallback } = {}) {
  const ls = storage === undefined ? safeLocalStorage() : storage;
  let backend = null;
  let fallbackReason = null;
  const ready = (async () => {
    if (indexedDB) {
      try { backend = new IdbStore(await openIdb(indexedDB, name, openTimeoutMs), ls); return backend; } catch (e) {
        fallbackReason = e?.message || String(e);
      }
    } else {
      fallbackReason = 'IndexedDB not available';
    }
    backend = new MemoryStore({ storage: ls });
    try { onFallback?.(fallbackReason); } catch { /* ignore */ }
    return backend;
  })();
  const journal = makeJournal(ls); // same key/backing as the backend's journal
  const call = (m) => async (...a) => (await ready)[m](...a);
  return {
    get kind() { return backend ? backend.kind : 'opening'; },
    get fallbackReason() { return fallbackReason; },
    ready,
    listJobs: call('listJobs'),
    getJob: call('getJob'),
    putJob: call('putJob'),
    deleteJob: call('deleteJob'),
    putRaster: call('putRaster'),
    getRaster: call('getRaster'),
    get: call('get'),
    set: call('set'),
    delete: call('delete'),
    keys: call('keys'),
    ...journal,
  };
}

export async function openStore(opts) {
  const s = createStore(opts);
  await s.ready;
  return s;
}
