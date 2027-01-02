import { setTimeout as delay } from 'node:timers/promises';

interface RetryPolicy {
  maxRetries: number;
  maxDelayMs: number;
  maxTotalDelayMs?: number;
  stopOnLongRetryAfter?: boolean;
}

export function retryAfter(response: Response): string | null {
  return response.status === 429 ? response.headers.get('retry-after') : null;
}

/**
 * Sends a request again, up to the policy's retry and wait limits, while the service asks to wait. The service did
 * not read that request, so it is safe to repeat. Any other answer goes back as it is, also a 429 without Retry-After
 * (waiting does not help there); a timeout or a lost connection throws, because the service may have done the work.
 * `send` builds a new request each time, so each one has its own time limit. Aborting `signal` ends the wait at once.
 */
export async function sendAgain(send: () => Promise<Response>, signal: AbortSignal, policy: RetryPolicy) {
  let waitedMs = 0;
  let sent = await send();
  for (let again = 0; again < policy.maxRetries; again += 1) {
    const requested = retryAfter(sent);
    if (requested === null) break;
    const askedMs = Number(requested) * 1000 || 0;
    if (policy.stopOnLongRetryAfter && askedMs > policy.maxDelayMs) break;
    const backoffMs = Math.min(5000, 1000 * 2 ** again);
    const waitMs = Math.min(policy.maxDelayMs, Math.max(backoffMs, askedMs));
    const nextTotalMs = waitedMs + waitMs;
    if (nextTotalMs > (policy.maxTotalDelayMs ?? Infinity)) break;

    await sent.body?.cancel();
    await delay(waitMs, undefined, { signal });
    waitedMs = nextTotalMs;
    sent = await send();
  }
  return sent;
}
