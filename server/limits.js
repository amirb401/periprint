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
      const e = keys.get(key) || { hits: [], windowMs };
      e.windowMs = windowMs;
      e.hits = e.hits.filter((h) => h > t - windowMs);
      if (e.hits.length >= max) {
        if (!keys.has(key)) keys.set(key, e);
        return false;
      }
      e.hits.push(t);
      keys.set(key, e);
      return true;
    },
    size() { return keys.size; },
  };
}
