import { expect } from '@playwright/test';
import type { APIResponse, Page } from '@playwright/test';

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

/** A Brain Bridge call (packages/contracts/src/bridge.ts): on a retryable 503 it keeps the task and sends the same call
 * again. Returns the first other answer, or the last 503 when the time is up, so the caller's status check shows it. */
export async function asBridge(call: () => Promise<APIResponse>, timeout = 10_000): Promise<APIResponse> {
  const until = Date.now() + timeout;
  for (;;) {
    const response = await call();
    if (!syncing(response.status(), await response.text()) || Date.now() >= until) return response;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
