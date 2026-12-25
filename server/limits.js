// In-memory sliding-window rate limiter, keyed by string.

const SWEEP_EVERY_MS = 60_000;

export function createLimiter(now = Date.now) {
  const keys = new Map(); // key -> { hits: ascending timestamps, windowMs }
  let lastSweep = now();

  function sweep(t) {
    lastSweep = t;
    for (const [k, e] of keys) {
      e.hits = e.hits.filter((h) => h > t - e.windowMs);
      if (!e.hits.length) keys.delete(k);
    }
  }

  return {
    hit(key, max, windowMs) {
      const t = now();
      if (t - lastSweep >= SWEEP_EVERY_MS) sweep(t);
      const prev = keys.get(key);
      const live = prev ? prev.hits.filter((h) => h > t - windowMs) : [];
      if (live.length >= max) {
        if (prev) { prev.hits = live; prev.windowMs = windowMs; }
        return false;
      }
      live.push(t);
      keys.set(key, { hits: live, windowMs });
      return true;
    },
    // The key's hits within windowMs, recording nothing. Like the sweep, it prunes with the
    // key's own window (from its last hit), never the caller's: a shorter windowMs drops no
    // hit that hit() still counts, and a longer one sees only what a sweep would leave. The
    // key goes once nothing is left within its own window.
    count(key, windowMs) {
      const e = keys.get(key);
      if (!e) return 0;
      const t = now();
      e.hits = e.hits.filter((h) => h > t - e.windowMs);
      if (!e.hits.length) {
        keys.delete(key);
        return 0;
      }
      return e.hits.filter((h) => h > t - windowMs).length;
    },
    size() { return keys.size; },
  };
}
