export interface RateLimiter {
  /** Returns false when the key has used its quota for the current window. */
  take(key: string): boolean;
  /** Gives the key's newest slot back, for a request that turns out not to count. False when it holds none. */
  undo(key: string): boolean;
}

export function slidingWindowLimiter(limit = 20, windowMs = 10_000, now: () => number = Date.now): RateLimiter {
  const hits = new Map<string, number[]>();
  let swept = 0;
  return {
    take(key) {
      const current = now();
      const recent = (hits.get(key) ?? []).filter((time) => current - time < windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return false;
      }
      recent.push(current);
      hits.set(key, recent);
      if (hits.size > 10_000 && Math.abs(current - swept) >= 1000) {
        swept = current;
        for (const [stale, times] of hits) if (times.every((time) => current - time >= windowMs)) hits.delete(stale);
      }
      return true;
    },
    undo(key) {
      const times = hits.get(key);
      if (times?.pop() === undefined) return false;
      if (times.length === 0) hits.delete(key);
      return true;
    },
  };
}
