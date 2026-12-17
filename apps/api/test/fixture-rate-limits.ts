import { defaultRateLimits } from '../src/chat.ts';
import type { RateBucket } from '../src/chat.ts';
import type { RateLimiter } from '../src/rate-limit.ts';

export const fixtureRateFactor = 10;

/**
 * `factor` times one bucket's production limit, in its window: `factor` production limiters, each taking what the ones
 * before it refused. A production limiter records only what it accepts, so in any window they accept factor × limit
 * between them, and refuse only when all are full.
 */
function wider(bucket: RateBucket, factor: number): RateLimiter {
  const limiters = Array.from({ length: factor }, () => defaultRateLimits()[bucket]);
  return {
    take: (key) => limiters.some((limiter) => limiter.take(key)),
    undo: (key) => limiters.some((limiter) => limiter.undo(key)),
  };
}

/**
 * The fixture's rateLimits. strict(key) — key as the routes build it, `tenant:user` — says whether the person keeps
 * the production limits. Each read of a bucket is a new limiter, as in createApp, where each route group calls
 * defaultRateLimits() and so counts on its own.
 */
export function fixtureRateLimits(strict: (key: string) => boolean, factor = fixtureRateFactor): Record<RateBucket, RateLimiter> {
  const limiter = (bucket: RateBucket): RateLimiter => {
    const production = defaultRateLimits()[bucket];
    const relaxed = wider(bucket, factor);
    const of = (key: string) => strict(key) ? production : relaxed;
    return { take: (key) => of(key).take(key), undo: (key) => of(key).undo(key) };
  };
  const buckets = Object.keys(defaultRateLimits()) as RateBucket[];
  return Object.defineProperties({}, Object.fromEntries(buckets.map((bucket) =>
    [bucket, { enumerable: true, get: () => limiter(bucket) }]))) as Record<RateBucket, RateLimiter>;
}

/** The user id in a limiter key (`tenant:user`). */
export const userOfKey = (key: string) => key.slice(key.indexOf(':') + 1);
