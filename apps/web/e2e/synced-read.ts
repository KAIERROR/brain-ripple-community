import { expect } from '@playwright/test';
import type { APIResponse, Page } from '@playwright/test';
import { retryDelay } from '@brain-ripple/bridge-mock/transport';

const syncing = (status: number, body: string) => {
  if (status !== 503) return false;
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; retryable?: unknown } } | null;
    return parsed?.error?.code === 'UNAVAILABLE' && parsed.error.retryable === true;
  } catch {
    return false;
  }
};

export async function readSynced(page: Page, path: string, timeout = 10_000): Promise<unknown> {
  let status = 0;
  let body = '';
  try {
    await expect.poll(async () => {
      const response = await page.request.get(path);
      status = response.status();
      body = await response.text();
      return syncing(status, body) ? 'still syncing' : 'answered';
    }, { timeout }).toBe('answered');
  } catch (problem) {
    if (status === 0) throw problem; // never answered (the request itself failed): keep Playwright's own error
    throw new Error(`GET ${path} still answered ${String(status)} after ${String(timeout)} ms (permission sync did not finish): ${body}`,
      { cause: problem });
  }
  if (status !== 200) throw new Error(`GET ${path} answered ${String(status)}: ${body}`);
  return JSON.parse(body) as unknown;
}

const realClock = {
  now: () => Date.now(),
  wait: (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); }),
};

/** A Brain Bridge call (packages/contracts/src/bridge.ts): on a retryable 503 it keeps the task and sends the same call
 * again, with the pauses the Bridge itself makes. Returns the first other answer, or the last 503 when the time is up,
 * so the caller's status check shows it. */
export async function asBridge<Answer extends Pick<APIResponse, 'status' | 'text'>>(
  call: () => Promise<Answer>, timeout = 10_000, clock = realClock,
): Promise<Answer> {
  const until = clock.now() + timeout;
  for (let attempt = 0; ; attempt++) {
    const response = await call();
    const left = until - clock.now();
    if (left <= 0 || !syncing(response.status(), await response.text())) return response;
    await clock.wait(Math.min(retryDelay(attempt), left));
  }
}
