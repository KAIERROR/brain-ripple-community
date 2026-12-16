import type { Context, MiddlewareHandler } from 'hono';
import { errorBody } from './http.ts';

/** A request at or under this size is not counted, except a batch of knowledge changes. */
const largeRequestBytes = 256 * 1024;
export const bridgeSlotLimits = {
  /** Batches of knowledge changes of one Bridge. It sends them one by one (apps/bridge kb-sync.ts); 2 because after a
   *  lost connection the service may still be handling the last one. */
  changes: 2,
  /** Large requests of one Bridge to every other route. */
  large: 4,
  /** Large requests of all Bridges together: one person may pair many Bridges. A batch of changes counts here too, but
   *  only when it is large. */
  all: 16,
} as const;
/** A slot is free again as soon as one request ends. The Bridge waits this long or its own backoff, whichever is longer. */
const retryAfterSeconds = 1;

/** True without a usable content-length too: such a request can be any size. The server never reads a GET's body. */
function isLarge({ req }: Context) {
  if (req.method === 'GET' || req.method === 'HEAD') return false;
  const length = req.header('content-length');
  return length === undefined || req.header('transfer-encoding') !== undefined || !(Number(length) <= largeRequestBytes);
}

export function bridgeSlots(limits: { changes: number; large: number; all: number } = bridgeSlotLimits) {
  const held = new Map<string, number>();
  const add = (key: string, by: 1 | -1) => {
    const count = (held.get(key) ?? 0) + by;
    if (count > 0) held.set(key, count);
    else held.delete(key);
  };
  const slots = (kind: 'changes' | 'large'): MiddlewareHandler<{ Variables: { bridge: { bridgeId: string } } }> =>
    async (c, next) => {
      const large = isLarge(c);
      const wanted: [key: string, limit: number][] = [];
      if (large || kind === 'changes') wanted.push([kind + ':' + c.get('bridge').bridgeId, limits[kind]]);
      if (large) wanted.push(['all', limits.all]);
      if (wanted.some(([key, limit]) => (held.get(key) ?? 0) >= limit)) {
        // Connection: close for the same reason as a 413 (http.ts closeAfterTooLarge): the body is still on its way.
        return c.json(errorBody('RATE_LIMITED', '同時處理的大型請求太多，請稍後再試。'), 429,
          { 'retry-after': String(retryAfterSeconds), connection: 'close' });
      }
      for (const [key] of wanted) add(key, 1);
      // Also after an error in the route and after a connection lost while its body was read.
      try { await next(); } finally { for (const [key] of wanted) add(key, -1); }
    };
  return { changes: slots('changes'), large: slots('large') };
}
