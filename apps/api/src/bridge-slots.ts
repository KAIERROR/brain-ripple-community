import type { Context, MiddlewareHandler } from 'hono';
import { errorBody } from './http.ts';

/** A request at or under this size is not counted, except a batch of knowledge changes. */
const largeRequestBytes = 256 * 1024;
export const bridgeSlotLimits = {
  /** Requests of any size of one Bridge to all routes together, batches of changes included; GET and HEAD are not
   *  counted. Only when BRIDGE_REQUEST_LIMIT is on (server-options.ts). */
  requests: 32,
  /** Batches of knowledge changes of one Bridge. It sends them one by one (apps/bridge kb-sync.ts); 2 because after a
   *  lost connection the service may still be handling the last one. */
  changes: 2,
  /** Large requests of one Bridge to every other route. */
  large: 4,
  /** Large requests of all Bridges of one person together, batches of changes included. */
  owner: 6,
  /** Large requests of all Bridges together. A batch of changes counts here and for its owner only when it is large. */
  all: 16,
  /** How long the content of one large request may take to arrive. A Bridge itself gives up after 10 to 30 seconds. */
  largeBodyMs: 60_000,
} as const;
/** A slot is free again as soon as one request ends. The Bridge waits this long or its own backoff, whichever is longer. */
const retryAfterSeconds = 1;

/** The server never reads the body of a GET or HEAD. */
const hasContent = ({ req }: Context) => req.method !== 'GET' && req.method !== 'HEAD';

/** True without a usable content-length too: such a request can be any size. */
function isLarge(c: Context) {
  if (!hasContent(c)) return false;
  const { req } = c;
  const length = req.header('content-length');
  return length === undefined || req.header('transfer-encoding') !== undefined || !(Number(length) <= largeRequestBytes);
}

/** Ends the body with an error when it is not complete `ms` after its first read. What the route does before that read
 *  and after the last byte does not count. */
function timeBody(c: Context, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timed = { late: false, stop: () => { clearTimeout(timer); } };
  const source = c.req.raw.body?.getReader();
  if (!source) return timed;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      timer ??= setTimeout(() => {
        timed.late = true;
        controller.error(new Error('The request content did not arrive in time.'));
      }, ms);
      try {
        const { done, value } = await source.read();
        // After a late end both calls throw; the stream keeps its first error.
        if (!done) { controller.enqueue(value); return; }
        timed.stop();
        controller.close();
      } catch (error) {
        timed.stop();
        throw error;
      }
    },
    async cancel(reason: unknown) {
      timed.stop();
      await source.cancel(reason);
    },
  }, { highWaterMark: 0 });
  c.req.raw = new Request(c.req.raw, { body, duplex: 'half' } as RequestInit);
  return timed;
}

interface BridgeOfRequest { bridgeId: string; session: { userId: string } }

/** `limitRequests` switches `limits.requests` on; the other limits always apply. */
export function bridgeSlots(limits: Record<keyof typeof bridgeSlotLimits, number> = bridgeSlotLimits, limitRequests = false) {
  const held = new Map<string, number>();
  const add = (key: string, by: 1 | -1) => {
    const count = (held.get(key) ?? 0) + by;
    if (count > 0) held.set(key, count);
    else held.delete(key);
  };
  const slots = (kind: 'changes' | 'large'): MiddlewareHandler<{ Variables: { bridge: BridgeOfRequest } }> =>
    async (c, next) => {
      const large = isLarge(c);
      const { bridgeId, session } = c.get('bridge');
      const wanted: [key: string, limit: number][] = [];
      if (large || kind === 'changes') wanted.push([kind + ':' + bridgeId, limits[kind]]);
      if (large) wanted.push(['owner:' + session.userId, limits.owner], ['all', limits.all]);
      const ofAnySize = 'requests:' + bridgeId;
      if (limitRequests && hasContent(c)) wanted.push([ofAnySize, limits.requests]);
      const full = wanted.find(([key, limit]) => (held.get(key) ?? 0) >= limit);
      if (full) {
        // Connection: close for the same reason as a 413 (http.ts closeAfterTooLarge): the body is still on its way.
        const message = full[0] === ofAnySize ? '同時處理的請求太多，請稍後再試。' : '同時處理的大型請求太多，請稍後再試。';
        return c.json(errorBody('RATE_LIMITED', message), 429,
          { 'retry-after': String(retryAfterSeconds), connection: 'close' });
      }
      for (const [key] of wanted) add(key, 1);
      const body = large ? timeBody(c, limits.largeBodyMs) : undefined;
      // Also after an error in the route, after a connection lost while its body was read and after a late body.
      try { await next(); } finally {
        body?.stop();
        for (const [key] of wanted) add(key, -1);
      }
      // Connection: close ends the connection once this answer is sent; the rest of the content is not read.
      if (body?.late) c.res = c.json(errorBody('BAD_REQUEST', '請求內容沒有在時限內送完。'), 408, { connection: 'close' });
    };
  return { changes: slots('changes'), large: slots('large') };
}

