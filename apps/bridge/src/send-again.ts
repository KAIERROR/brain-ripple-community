import { setTimeout as delay } from 'node:timers/promises';

/**
 * Sends a request again, at most `times` more, while the service asks to wait: a 429 with Retry-After. The service did
 * not read that request, so it is safe to repeat. Any other answer goes back as it is, also a 429 without Retry-After
 * (waiting does not help there); a timeout or a lost connection throws, because the service may have done the work.
 * `send` builds a new request each time, so each one has its own time limit. Aborting `signal` ends the wait at once.
 */
export async function sendAgain(send: () => Promise<Response>, signal: AbortSignal, times: number) {
  let sent = await send();
  for (let again = 0; sent.status === 429 && sent.headers.has('retry-after') && again < times; again += 1) {
    await sent.body?.cancel();
    const asked = Number(sent.headers.get('retry-after')) * 1000 || 0;
    await delay(Math.min(5000, Math.max(1000 * 2 ** again, asked)), undefined, { signal });
    sent = await send();
  }
  return sent;
}

