import { isIP } from 'node:net';
import type { MiddlewareHandler } from 'hono';
import { errorBody } from './http.ts';
import type { RateLimiter } from './rate-limit.ts';

/**
 * Where a request comes from: the address the proxy in front of the API saw. Caddy, as it comes, drops an
 * X-Forwarded-For sent by the client and writes the address of the connection; nothing else may reach the API's port.
 * Only the last entry is read, the one the nearest proxy wrote, and no other header a client could send.
 * An IPv6 source is its /64: one customer holds all of it and could otherwise use a new address for every request.
 * Without a usable address (no proxy: local and CI) everybody shares one count.
 */
export function sourceOf(headers: Headers): string {
  const address = (headers.get('x-forwarded-for')?.split(',').at(-1) ?? '').trim().replace(/%.*$/, '');
  const version = isIP(address);
  if (version === 0) return 'unknown';
  if (version === 4) return address;
  // The URL parser gives the one short form of an IPv6 address.
  const short = new URL('http://[' + address + ']/').hostname.slice(1, -1);
  const list = (part: string) => part === '' ? [] : part.split(':');
  const gap = short.indexOf('::');
  const before = list(gap < 0 ? short : short.slice(0, gap));
  const after = gap < 0 ? [] : list(short.slice(gap + 2));
  const zeros = Array.from({ length: 8 - before.length - after.length }, () => '0');
  const network = [...before, ...zeros, ...after].slice(0, 4);
  // ::1 and IPv4 written as IPv6 (::ffff:…) are all in 0:0:0:0::/64, so there the whole address counts.
  return network.every((group) => group === '0') ? short : network.join(':') + '::/64';
}

/** 429 with Retry-After: the whole window, after which a source that stopped is certainly let in again. */
export function tooManyFromSource(): Response {
  return Response.json(errorBody('RATE_LIMITED', '這個網路位址的請求太多，請一分鐘後再試。'),
    { status: 429, headers: { 'Retry-After': '60' } });
}

/** Counts every request. Mount it before anything that reads the body or the database. */
export function limitBySource(limiter: RateLimiter): MiddlewareHandler {
  return async (c, next) => {
    if (!limiter.take(sourceOf(c.req.raw.headers))) return tooManyFromSource();
    await next();
  };
}

/**
 * Counts only the Bridge tokens that turn out wrong. A token this process has already seen to be right (or issued) is
 * never held back, whatever else comes from its source; any other token needs a free slot before the database is asked,
 * and gets it back when it is right. So over the limit a wrong token costs no query, also when many come at once, and
 * the Bridges next to it go on. This is no cache of sign-ins: the database checks every token that is let through.
 */
export class BridgeTokenGate {
  readonly #limiter: RateLimiter;
  /** HMACs of right tokens, never the tokens. One per paired Bridge: only the database's answer or a pairing adds one. */
  readonly #known = new Set<string>();

  constructor(limiter: RateLimiter) { this.#limiter = limiter; }

  /** How the token got in; null: the source has no slot left and the token is not a known one. */
  enter(source: string, hash: string): 'known' | 'slot' | null {
    if (this.#known.has(hash)) return 'known';
    return this.#limiter.take(source) ? 'slot' : null;
  }

  /** The database knows the token. `entry`: what enter() said for this request (two may come in with one new token). */
  accepted(source: string, hash: string, entry: 'known' | 'slot') {
    this.#known.add(hash);
    if (entry === 'slot') this.#limiter.undo(source);
  }

  /** The database does not know the token (any more: a revoked Bridge). From now on it needs a slot like any other. */
  refused(hash: string) { this.#known.delete(hash); }

  /** A token just issued by a pairing. */
  remember(hash: string) { this.#known.add(hash); }
}

/** One slot that was taken. giveBack() frees this slot and no other; false when it is no longer held. */
export interface UpgradeSlot { giveBack(): boolean }

/** Slots for WebSocket upgrades per bucket: take one before the handshake; null when the bucket has none left. */
export interface UpgradeSlots { take(bucket: string): UpgradeSlot | null }

/**
 * The realtime gateway's default: 60 slots a minute per bucket. A source has two buckets, so 120 in all.
 * `held`: the slots of each bucket; a test passes its own map to see which buckets are left.
 */
export function upgradeSlots(
  limit = 60, windowMs = 60_000, now: () => number = Date.now, held = new Map<string, { at: number }[]>(),
): UpgradeSlots {
  let swept = 0;
  return {
    take(bucket) {
      const current = now();
      const slots = (held.get(bucket) ?? []).filter(({ at }) => current - at < windowMs);
      held.set(bucket, slots);
      if (slots.length >= limit) return null;
      const slot = { at: current };
      slots.push(slot);
      if (held.size > 10_000 && Math.abs(current - swept) >= 1000) {
        swept = current;
        for (const [stale, all] of held) if (all.every(({ at }) => current - at >= windowMs)) held.delete(stale);
      }
      return {
        giveBack() {
          const still = held.get(bucket) ?? [];
          const index = still.indexOf(slot);
          if (index < 0) return false;
          if (now() - slot.at >= windowMs) return false;
          still.splice(index, 1);
          if (still.length === 0) held.delete(bucket);
          return true;
        },
      };
    },
  };
}

