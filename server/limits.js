// In-memory sliding-window rate limiter, keyed by string.

export function createLimiter(now = Date.now) {
  const hits = new Map(); // key -> ascending array of hit timestamps

  return {
    hit(key, max, windowMs) {
      const t = now();
      const recent = (hits.get(key) || []).filter((h) => h > t - windowMs);
      if (recent.length >= max) {
        if (recent.length) hits.set(key, recent); else hits.delete(key);
        return false;
      }
      recent.push(t);
      hits.set(key, recent);
      return true;
    },
  };
}
