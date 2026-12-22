import { expect, test } from '@playwright/test';
import type { APIResponse, Page } from '@playwright/test';
import { serverEvent } from '@brain-ripple/contracts/realtime';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

// What a test waits for instead of a fixed time (page.waitForTimeout is not allowed in e2e, see scripts/eslint-rules.mjs).

/**
 * Sends again till the answer is not a 429 (the rate limits the suite shares), every `every` ms, at most `patience`
 * ms; the last answer either way. The first 429 gives the test `extra` ms more.
 */
export async function untilNotBusy(send: () => Promise<APIResponse>, every: number, patience: number, extra: number) {
  let response = await send();
  if (response.status() !== 429) return response;
  test.info().setTimeout(test.info().timeout + extra);
  await expect.poll(async () => { response = await send(); return response.status(); }, { intervals: [every], timeout: patience })
    .not.toBe(429).catch(() => undefined);
  return response;
}

/** POSTs, waiting out the per-person limits (429) every 2 s for at most 70 s; the wait is added to the test's limit. */
export const postWaiting = (page: Page, path: string, data: unknown) =>
  untilNotBusy(() => page.request.post(path, { data }), 2000, 70_000, 75_000);

/**
 * `ms` go by on the page's own clock, counted from now. Only for a rule that is itself about time, such as a question
 * that takes no press in its first half second (stop-work.tsx QUESTION_SETTLES_MS) or a gap between two reads: call it
 * once what starts that time has happened in the page (after pageSettled), so the time counted here is never shorter
 * than the rule's.
 */
export async function clockPasses(page: Page, ms: number) {
  const from = await page.evaluate(() => performance.now());
  await page.waitForFunction(([start, span]) => performance.now() - start >= span, [from, ms] as const, { polling: 50 });
}

/**
 * The page has done what was already waiting: the press or event it just took, the render and the frames after it, and
 * a read it makes after that is back, so a request any of them sent has reached the routes and the request listeners.
 * For a test that nothing more was sent or changed.
 */
export async function pageSettled(page: Page) {
  await page.evaluate(() => new Promise<void>(done => {
    requestAnimationFrame(() => { requestAnimationFrame(() => { setTimeout(done, 0); }); });
  }));
  await page.evaluate(async () => { await fetch('/api/me'); });
}

/** Every realtime event a page's sockets received. Call before the page opens its connection (before it signs in). */
const events = new WeakMap<Page, ServerEvent[]>();
export function recordEvents(page: Page) {
  const seen: ServerEvent[] = [];
  events.set(page, seen);
  page.on('websocket', socket => {
    socket.on('framereceived', frame => {
      let payload: unknown;
      try { payload = JSON.parse(String(frame.payload)); } catch { return; }
      const event = serverEvent.safeParse(payload);
      if (event.success) seen.push(event.data);
    });
  });
}

/** The page's socket has the event of that new message, and the page has handled it (see pageSettled). */
export async function messageArrived(page: Page, messageId: string) {
  await expect.poll(() => (events.get(page) ?? []).some(event => event.type === 'message.created' && event.message.id === messageId),
    { timeout: 10_000 }).toBe(true);
  await pageSettled(page);
}

/** stop-work.tsx QUESTION_SETTLES_MS: a press this soon after a question shows does not answer it. */
export const questionSettlesMs = 500;
/**
 * The question on the screen now takes a press: call it once the question is visible. The page notes the time a
 * question shows in an effect after it is drawn, so the half second is counted from after the page has settled.
 */
export async function questionSettled(page: Page) {
  await pageSettled(page);
  await clockPasses(page, questionSettlesMs);
}
